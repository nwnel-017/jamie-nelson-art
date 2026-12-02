-- Keep one durable spending balance and unresolved hold for each design update.
create table public.design_budgets (
  design_request_id uuid primary key references public.design_requests(id) on delete cascade,
  spent_nano bigint not null default 0 check (spent_nano >= 0),
  stages jsonb not null default '{}',
  status text not null default 'running' check (status in ('running', 'stopped')),
  stop_reason text,
  reservation jsonb,
  worker jsonb
);
alter table public.design_budgets enable row level security;
revoke all on public.design_budgets from public, anon, authenticated, service_role;
grant select on public.design_budgets to service_role;

create schema if not exists private;

create function private.lock_owned_budget(p_id uuid, p_owner text, p_require_running_job boolean, out b public.design_budgets, out failure text)
returns record language plpgsql set search_path = '' as $$
begin
  -- The backend supplies the authenticated owner, never a caller-provided identity.
  perform 1 from public.design_requests where id = p_id and canva_user_id = p_owner;
  if not found then failure := 'not_found'; return; end if;
  if p_require_running_job then
    perform 1 from public.technical_design_jobs where design_request_id = p_id and status = 'running' for update;
    if not found then failure := 'inactive_job'; return; end if;
  end if;
  insert into public.design_budgets(design_request_id) values (p_id) on conflict do nothing;
  select * into b from public.design_budgets where design_request_id = p_id for update;
end;
$$;
revoke all on function private.lock_owned_budget(uuid, text, boolean) from public, anon, authenticated, service_role;

create function private.check_budget_affordability(p_spent bigint, p_allowance bigint, p_model text, p_image_count bigint, p_max_output_tokens bigint, p_require_full_output boolean, out cap bigint, out input_bound bigint, out input_rate bigint, out cached_rate bigint, out output_rate bigint, out stop_reason text)
returns record language plpgsql set search_path = '' as $$
begin
  if p_allowance is null or p_allowance <= 0 or p_allowance > 9007199254740991 then
    stop_reason := 'invalid_configuration';
    return;
  end if;
  if p_model = 'gpt-4.1-2025-04-14' then
    input_bound := 1047576; input_rate := 2000; cached_rate := 500; output_rate := 8000;
  elsif p_model in ('gpt-5.4', 'gpt-5.4-2026-03-05') then
    -- Reserve long-context pricing even when the current input is short.
    input_bound := 1050000; input_rate := 5000; cached_rate := 500; output_rate := 22500;
  else
    stop_reason := 'unsupported_provider';
    return;
  end if;
  -- Cover image billing independently of the text context and include rounding.
  if coalesce(p_image_count, 0) not between 0 and 1500 then
    stop_reason := 'unsupported_provider';
    return;
  end if;
  input_bound := input_bound + coalesce(p_image_count, 0) *
    case when p_model = 'gpt-4.1-2025-04-14' then 1445 else 12001 end;
  cap := least(8192, coalesce(p_max_output_tokens, 8192), floor((p_allowance - p_spent - input_bound * input_rate)::numeric / output_rate)::bigint);
  if cap < 16 or (
    p_require_full_output and
    cap < p_max_output_tokens
  ) then
    stop_reason := 'insufficient_funds';
    return;
  end if;
end;
$$;
revoke all on function private.check_budget_affordability(bigint, bigint, text, bigint, bigint, boolean) from public, anon, authenticated, service_role;

create function public.reserve_budget(p_id uuid, p_owner text, p_request_id text, p_stage text, p_allowance bigint, p_model text default 'gpt-4.1-2025-04-14', p_image_count bigint default 0, p_max_output_tokens bigint default 8192, p_require_full_output boolean default false, p_worker_scope text default null)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare
  b public.design_budgets;
  locked record;
  quote record;
begin
  select * into locked
  from private.lock_owned_budget(p_id, p_owner, p_stage = 'implementation') locked;
  if locked.failure is not null then return jsonb_build_object('state', locked.failure); end if;
  b := locked.b;

  if b.status = 'stopped' then return jsonb_build_object('state', 'stopped'); end if;
  if b.reservation is not null then return jsonb_build_object('state', 'busy'); end if;
  select * into quote from private.check_budget_affordability(
    b.spent_nano, p_allowance, coalesce(p_model, 'gpt-4.1-2025-04-14'), p_image_count, p_max_output_tokens, p_require_full_output
  );
  if quote.stop_reason is not null then
    update public.design_budgets set status = 'stopped', stop_reason = quote.stop_reason where design_request_id = p_id;
    return jsonb_build_object('state', 'stopped');
  end if;
  if p_stage in ('verification', 'repair') and
    (b.worker->>'scope' is distinct from p_worker_scope or b.worker->>'stage' is distinct from p_stage or coalesce((b.worker->>'complete')::boolean, true)) then
    return jsonb_build_object('state', 'conflict');
  end if;
  if p_stage is null or p_stage not in ('analysis', 'clarification', 'implementation', 'verification', 'repair') or coalesce(p_request_id, '') = '' then
    raise exception 'Invalid budget admission';
  end if;
  update public.design_budgets set reservation = jsonb_build_object(
    'request_id', p_request_id, 'stage', p_stage,
    'amount_nano', quote.input_bound * quote.input_rate + quote.cap * quote.output_rate,
    'model', coalesce(p_model, 'gpt-4.1-2025-04-14'), 'tier', 'default',
    'input_bound', quote.input_bound, 'max_output_tokens', quote.cap,
    'input_rate_nano', quote.input_rate, 'cached_rate_nano', quote.cached_rate, 'output_rate_nano', quote.output_rate
  ) where design_request_id = p_id;
  return jsonb_build_object('state', 'reserved', 'max_output_tokens', quote.cap);
end;
$$;
revoke all on function public.reserve_budget(uuid, text, text, text, bigint, text, bigint, bigint, boolean, text) from public, anon, authenticated, service_role;
grant execute on function public.reserve_budget(uuid, text, text, text, bigint, text, bigint, bigint, boolean, text) to service_role;

create function public.settle_budget(p_id uuid, p_owner text, p_request_id text, p_input_tokens bigint, p_cached_tokens bigint, p_output_tokens bigint)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare
  b public.design_budgets;
  locked record;
  charge bigint;
  stage text;
  totals jsonb;
begin
  select * into locked
  from private.lock_owned_budget(p_id, p_owner, false) locked;
  if locked.failure is not null then return jsonb_build_object('state', locked.failure); end if;
  b := locked.b;

  if b.reservation is null or b.reservation->>'request_id' is distinct from p_request_id then
    return jsonb_build_object('state', 'stale');
  end if;
  if b.status = 'stopped' then return jsonb_build_object('state', 'stopped'); end if;
  if p_input_tokens is null or p_cached_tokens is null or p_output_tokens is null or p_input_tokens < 0 or p_cached_tokens < 0 or p_cached_tokens > p_input_tokens or p_input_tokens > (b.reservation->>'input_bound')::bigint or p_output_tokens < 0 or p_output_tokens > (b.reservation->>'max_output_tokens')::bigint then
    update public.design_budgets set status = 'stopped', stop_reason = 'invalid_usage' where design_request_id = p_id;
    return jsonb_build_object('state', 'stopped');
  end if;
  if b.reservation->>'model' in ('gpt-5.4', 'gpt-5.4-2026-03-05') and p_input_tokens <= 272000 then
    b.reservation := b.reservation || jsonb_build_object('input_rate_nano', 2500, 'cached_rate_nano', 250, 'output_rate_nano', 15000);
  end if;
  charge := (p_input_tokens - p_cached_tokens) * (b.reservation->>'input_rate_nano')::bigint + p_cached_tokens * (b.reservation->>'cached_rate_nano')::bigint + p_output_tokens * (b.reservation->>'output_rate_nano')::bigint;
  if charge > (b.reservation->>'amount_nano')::bigint then
    update public.design_budgets set status = 'stopped', stop_reason = 'out_of_bound_usage' where design_request_id = p_id;
    return jsonb_build_object('state', 'stopped');
  end if;
  stage := b.reservation->>'stage';
  totals := coalesce(b.stages->stage, '{}');
  totals := jsonb_build_object(
    'requests', coalesce((totals->>'requests')::bigint, 0) + 1,
    'input_tokens', coalesce((totals->>'input_tokens')::bigint, 0) + p_input_tokens,
    'cached_tokens', coalesce((totals->>'cached_tokens')::bigint, 0) + p_cached_tokens,
    'output_tokens', coalesce((totals->>'output_tokens')::bigint, 0) + p_output_tokens,
    'spent_nano', coalesce((totals->>'spent_nano')::bigint, 0) + charge
  );
  if stage in ('verification', 'repair') then
    b.worker := b.worker || jsonb_build_object('calls', coalesce((b.worker->>'calls')::bigint, 0) + 1);
  end if;
  update public.design_budgets set worker = b.worker, spent_nano = b.spent_nano + charge, stages = jsonb_set(b.stages, array[stage], totals), reservation = null where design_request_id = p_id;
  return jsonb_build_object('state', 'settled');
end;
$$;
revoke all on function public.settle_budget(uuid, text, text, bigint, bigint, bigint) from public, anon, authenticated, service_role;
grant execute on function public.settle_budget(uuid, text, text, bigint, bigint, bigint) to service_role;

create function public.mark_budget_usage_uncertain(p_id uuid, p_owner text, p_request_id text)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare
  b public.design_budgets;
  locked record;
begin
  select * into locked
  from private.lock_owned_budget(p_id, p_owner, false) locked;
  if locked.failure is not null then return jsonb_build_object('state', locked.failure); end if;
  b := locked.b;

  if b.reservation is null or b.reservation->>'request_id' is distinct from p_request_id then
    return jsonb_build_object('state', 'stale');
  end if;
  update public.design_budgets set status = 'stopped', stop_reason = 'unknown_usage' where design_request_id = p_id;
  return jsonb_build_object('state', 'stopped');
end;
$$;
revoke all on function public.mark_budget_usage_uncertain(uuid, text, text) from public, anon, authenticated, service_role;
grant execute on function public.mark_budget_usage_uncertain(uuid, text, text) to service_role;

create function public.stop_budget(p_id uuid, p_owner text, p_reason text)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare
  b public.design_budgets;
  locked record;
begin
  select * into locked
  from private.lock_owned_budget(p_id, p_owner, false) locked;
  if locked.failure is not null then return jsonb_build_object('state', locked.failure); end if;
  b := locked.b;

  if b.status = 'stopped' then return jsonb_build_object('state', 'stopped'); end if;
  if b.reservation is not null then return jsonb_build_object('state', 'busy'); end if;
  update public.design_budgets set status = 'stopped', stop_reason = p_reason where design_request_id = p_id;
  return jsonb_build_object('state', 'stopped');
end;
$$;
revoke all on function public.stop_budget(uuid, text, text) from public, anon, authenticated, service_role;
grant execute on function public.stop_budget(uuid, text, text) to service_role;

create function public.inspect_budget(p_id uuid, p_owner text)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare
  b public.design_budgets;
  locked record;
begin
  select * into locked
  from private.lock_owned_budget(p_id, p_owner, false) locked;
  if locked.failure is not null then return jsonb_build_object('state', locked.failure); end if;
  b := locked.b;

  return to_jsonb(b);
end;
$$;
revoke all on function public.inspect_budget(uuid, text) from public, anon, authenticated, service_role;
grant execute on function public.inspect_budget(uuid, text) to service_role;

create function public.check_budget_for_dispatch(p_id uuid, p_owner text, p_allowance bigint, p_model text default 'gpt-4.1-2025-04-14')
returns jsonb language plpgsql security definer set search_path = '' as $$
declare
  b public.design_budgets;
  locked record;
  quote record;
begin
  select * into locked
  from private.lock_owned_budget(p_id, p_owner, false) locked;
  if locked.failure is not null then return jsonb_build_object('state', locked.failure); end if;
  b := locked.b;

  if b.status = 'stopped' then return jsonb_build_object('state', 'stopped'); end if;
  if b.reservation is not null then return jsonb_build_object('state', 'busy'); end if;
  select * into quote from private.check_budget_affordability(
    b.spent_nano, p_allowance, coalesce(p_model, 'gpt-4.1-2025-04-14'), 0, 8192, false
  );
  if quote.stop_reason is not null then
    update public.design_budgets set status = 'stopped', stop_reason = quote.stop_reason where design_request_id = p_id;
    return jsonb_build_object('state', 'stopped');
  end if;
  return to_jsonb(b);
end;
$$;
revoke all on function public.check_budget_for_dispatch(uuid, text, bigint, text) from public, anon, authenticated, service_role;
grant execute on function public.check_budget_for_dispatch(uuid, text, bigint, text) to service_role;

create function public.authorize_budget_worker(p_id uuid, p_owner text, p_scope text, p_run_id text, p_stage text, p_head text, p_allowance bigint, p_model text default 'gpt-4.1-2025-04-14')
returns jsonb language plpgsql security definer set search_path = '' as $$
declare
  b public.design_budgets;
  locked record;
  quote record;
begin
  select * into locked
  from private.lock_owned_budget(p_id, p_owner, false) locked;
  if locked.failure is not null then return jsonb_build_object('state', locked.failure); end if;
  b := locked.b;

  if b.status = 'stopped' then return jsonb_build_object('state', 'stopped'); end if;
  if b.reservation is not null then return jsonb_build_object('state', 'busy'); end if;
  select * into quote from private.check_budget_affordability(
    b.spent_nano, p_allowance, coalesce(p_model, 'gpt-4.1-2025-04-14'), 0, 8192, false
  );
  if quote.stop_reason is not null then
    update public.design_budgets set status = 'stopped', stop_reason = quote.stop_reason where design_request_id = p_id;
    return jsonb_build_object('state', 'stopped');
  end if;
  if not (b.stages ? 'implementation') then
    update public.design_budgets set status = 'stopped', stop_reason = 'missing_implementation_usage' where design_request_id = p_id;
    return jsonb_build_object('state', 'stopped');
  end if;
  if b.worker->>'scope' = p_scope then return to_jsonb(b); end if;
  if b.worker is not null and (not (b.worker->>'complete')::boolean or
    p_run_id::bigint < (b.worker->>'run_id')::bigint or
    (p_run_id = b.worker->>'run_id' and not (b.worker->>'stage' = 'verification' and p_stage = 'repair'))) then
    return jsonb_build_object('state', 'conflict');
  end if;
  update public.design_budgets set worker = jsonb_build_object(
    'scope', p_scope, 'run_id', p_run_id, 'stage', p_stage, 'head', p_head,
    'allowance', p_allowance, 'model', p_model, 'complete', false, 'calls', 0
  ) where design_request_id = p_id returning * into b;
  return to_jsonb(b);
end;
$$;
revoke all on function public.authorize_budget_worker(uuid, text, text, text, text, text, bigint, text) from public, anon, authenticated, service_role;
grant execute on function public.authorize_budget_worker(uuid, text, text, text, text, text, bigint, text) to service_role;

create function public.inspect_budget_worker(p_id uuid, p_owner text, p_scope text)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare
  b public.design_budgets;
  locked record;
begin
  select * into locked
  from private.lock_owned_budget(p_id, p_owner, false) locked;
  if locked.failure is not null then return jsonb_build_object('state', locked.failure); end if;
  b := locked.b;

  if b.status <> 'running' then return jsonb_build_object('state', 'stopped'); end if;
  if b.worker->>'scope' is distinct from p_scope then return jsonb_build_object('state', 'conflict'); end if;
  return to_jsonb(b);
end;
$$;
revoke all on function public.inspect_budget_worker(uuid, text, text) from public, anon, authenticated, service_role;
grant execute on function public.inspect_budget_worker(uuid, text, text) to service_role;

create function public.complete_budget_worker(p_id uuid, p_owner text, p_scope text)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare
  b public.design_budgets;
  locked record;
begin
  select * into locked
  from private.lock_owned_budget(p_id, p_owner, false) locked;
  if locked.failure is not null then return jsonb_build_object('state', locked.failure); end if;
  b := locked.b;

  if b.status <> 'running' then return jsonb_build_object('state', 'stopped'); end if;
  if b.worker->>'scope' is distinct from p_scope then return jsonb_build_object('state', 'conflict'); end if;
  if b.reservation is not null or coalesce((b.worker->>'calls')::bigint, 0) = 0 then
    update public.design_budgets set status = 'stopped', stop_reason = 'missing_worker_usage' where design_request_id = p_id;
    return jsonb_build_object('state', 'stopped');
  end if;
  update public.design_budgets set worker = b.worker || '{"complete":true}'::jsonb where design_request_id = p_id returning * into b;
  return to_jsonb(b);
end;
$$;
revoke all on function public.complete_budget_worker(uuid, text, text) from public, anon, authenticated, service_role;
grant execute on function public.complete_budget_worker(uuid, text, text) to service_role;

-- A workflow exit code cannot complete a stopped or unsettled update.
create or replace function public.finish_technical_design_job(p_job_id uuid, p_run_id text, p_run_attempt integer)
returns boolean language plpgsql security definer set search_path = '' as $$
declare job public.technical_design_jobs; budget public.design_budgets;
begin
  select * into job from public.technical_design_jobs where id = p_job_id for update;
  if not found or job.github_run_id is distinct from p_run_id or job.github_run_attempt is distinct from p_run_attempt then return false; end if;
  select * into budget from public.design_budgets where design_request_id = job.design_request_id for update;
  if not found or budget.status <> 'running' or budget.reservation is not null or not (budget.stages ? 'implementation') then return false; end if;
  if job.status = 'completed' then return true; end if;
  if job.status <> 'running' then return false; end if;
  update public.technical_design_jobs set status = 'completed', finished_at = now() where id = job.id;
  return true;
end; $$;
