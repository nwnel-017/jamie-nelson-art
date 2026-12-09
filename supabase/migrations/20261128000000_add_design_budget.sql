-- Keep one durable token allowance and unresolved hold for each design update.
create table public.design_budgets (
  design_request_id uuid primary key references public.design_requests(id) on delete cascade,
  allowance_tokens bigint check (allowance_tokens between 1 and 9007199254740991),
  spent_tokens bigint not null default 0 check (spent_tokens >= 0 and spent_tokens <= allowance_tokens),
  stages jsonb not null default '{}',
  status text not null default 'running' check (status in ('running', 'stopped')),
  stop_reason text,
  reservation jsonb,
  worker jsonb,
  check (allowance_tokens is not null or status = 'stopped')
);
alter table public.design_budgets enable row level security;
revoke all on public.design_budgets from public, anon, authenticated, service_role;
grant select on public.design_budgets to service_role;

create schema if not exists private;

create function private.lock_owned_budget(p_id uuid, p_owner text, p_require_running_job boolean, p_allowance bigint default null, p_stop_reason text default null, out b public.design_budgets, out failure text)
returns record language plpgsql set search_path = '' as $$
begin
  -- The backend supplies the authenticated owner, never a caller-provided identity.
  perform 1 from public.design_requests where id = p_id and canva_user_id = p_owner;
  if not found then failure := 'not_found'; return; end if;
  if p_require_running_job then
    perform 1 from public.technical_design_jobs where design_request_id = p_id and status = 'running' for update;
    if not found then failure := 'inactive_job'; return; end if;
  end if;
  if p_allowance is not null or p_stop_reason is not null then
    if p_allowance between 1 and 9007199254740991 then
      insert into public.design_budgets(design_request_id, allowance_tokens)
      values (p_id, p_allowance) on conflict do nothing;
    else
      insert into public.design_budgets(design_request_id, status, stop_reason)
      values (p_id, 'stopped', coalesce(p_stop_reason, 'invalid_configuration')) on conflict do nothing;
    end if;
  end if;
  select * into b from public.design_budgets where design_request_id = p_id for update;
end;
$$;
revoke all on function private.lock_owned_budget(uuid, text, boolean, bigint, text) from public, anon, authenticated, service_role;

create function public.reserve_budget(p_id uuid, p_owner text, p_request_id text, p_stage text, p_allowance bigint, p_input_bound bigint, p_max_output_tokens bigint, p_require_full_output boolean default false, p_worker_scope text default null)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare
  b public.design_budgets;
  locked record;
  output_cap bigint;
begin
  select * into locked
  from private.lock_owned_budget(p_id, p_owner, p_stage = 'implementation', coalesce(p_allowance, 0)) locked;
  if locked.failure is not null then return jsonb_build_object('state', locked.failure); end if;
  b := locked.b;

  if b.status = 'stopped' then return jsonb_build_object('state', 'stopped'); end if;
  if b.reservation is not null then return jsonb_build_object('state', 'busy'); end if;
  if p_input_bound is null or p_input_bound <= 0 or p_max_output_tokens is null or p_max_output_tokens <= 0 then
    update public.design_budgets set status = 'stopped', stop_reason = 'invalid_configuration' where design_request_id = p_id;
    return jsonb_build_object('state', 'stopped');
  end if;
  output_cap := least(p_max_output_tokens, b.allowance_tokens - b.spent_tokens - p_input_bound);
  if output_cap < (case when p_require_full_output then p_max_output_tokens else 16 end) then
    update public.design_budgets set status = 'stopped', stop_reason = 'insufficient_tokens' where design_request_id = p_id;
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
    'amount_tokens', p_input_bound + output_cap,
    'input_bound', p_input_bound, 'max_output_tokens', output_cap
  ) where design_request_id = p_id;
  return jsonb_build_object('state', 'reserved', 'max_output_tokens', output_cap);
end;
$$;
revoke all on function public.reserve_budget(uuid, text, text, text, bigint, bigint, bigint, boolean, text) from public, anon, authenticated, service_role;
grant execute on function public.reserve_budget(uuid, text, text, text, bigint, bigint, bigint, boolean, text) to service_role;

create function public.settle_budget(p_id uuid, p_owner text, p_request_id text, p_input_tokens bigint, p_cached_tokens bigint, p_output_tokens bigint)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare
  b public.design_budgets;
  locked record;
  used_tokens bigint;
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
  used_tokens := p_input_tokens + p_output_tokens;
  stage := b.reservation->>'stage';
  totals := coalesce(b.stages->stage, '{}');
  totals := jsonb_build_object(
    'requests', coalesce((totals->>'requests')::bigint, 0) + 1,
    'input_tokens', coalesce((totals->>'input_tokens')::bigint, 0) + p_input_tokens,
    'cached_tokens', coalesce((totals->>'cached_tokens')::bigint, 0) + p_cached_tokens,
    'output_tokens', coalesce((totals->>'output_tokens')::bigint, 0) + p_output_tokens,
    'spent_tokens', coalesce((totals->>'spent_tokens')::bigint, 0) + used_tokens
  );
  if stage in ('verification', 'repair') then
    b.worker := b.worker || jsonb_build_object('calls', coalesce((b.worker->>'calls')::bigint, 0) + 1);
  end if;
  update public.design_budgets set worker = b.worker, spent_tokens = b.spent_tokens + used_tokens, stages = jsonb_set(b.stages, array[stage], totals), reservation = null where design_request_id = p_id;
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
  from private.lock_owned_budget(p_id, p_owner, false, null, coalesce(p_reason, 'invalid_configuration')) locked;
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

  if b.design_request_id is null then
    return jsonb_build_object(
      'design_request_id', p_id, 'allowance_tokens', null, 'spent_tokens', 0,
      'stages', '{}'::jsonb, 'status', 'running', 'stop_reason', null, 'reservation', null, 'worker', null
    );
  end if;
  return to_jsonb(b);
end;
$$;
revoke all on function public.inspect_budget(uuid, text) from public, anon, authenticated, service_role;
grant execute on function public.inspect_budget(uuid, text) to service_role;

create function private.budget_admission_stop(p_remaining bigint, p_input_bound bigint)
returns text language sql set search_path = '' as $$
  select case
    when p_input_bound is null or p_input_bound <= 0 then 'invalid_configuration'
    when p_remaining - p_input_bound < 16 then 'insufficient_tokens'
  end;
$$;
revoke all on function private.budget_admission_stop(bigint, bigint) from public, anon, authenticated, service_role;

create function public.check_budget_for_dispatch(p_id uuid, p_owner text, p_allowance bigint, p_input_bound bigint)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare
  b public.design_budgets;
  locked record;
  reason text;
begin
  select * into locked
  from private.lock_owned_budget(p_id, p_owner, false, coalesce(p_allowance, 0)) locked;
  if locked.failure is not null then return jsonb_build_object('state', locked.failure); end if;
  b := locked.b;

  if b.status = 'stopped' then return jsonb_build_object('state', 'stopped'); end if;
  if b.reservation is not null then return jsonb_build_object('state', 'busy'); end if;
  reason := private.budget_admission_stop(b.allowance_tokens - b.spent_tokens, p_input_bound);
  if reason is not null then
    update public.design_budgets set status = 'stopped', stop_reason = reason where design_request_id = p_id;
    return jsonb_build_object('state', 'stopped');
  end if;
  return to_jsonb(b);
end;
$$;
revoke all on function public.check_budget_for_dispatch(uuid, text, bigint, bigint) from public, anon, authenticated, service_role;
grant execute on function public.check_budget_for_dispatch(uuid, text, bigint, bigint) to service_role;

create function public.authorize_budget_worker(p_id uuid, p_owner text, p_scope text, p_run_id text, p_stage text, p_head text, p_allowance bigint, p_input_bound bigint)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare
  b public.design_budgets;
  locked record;
  reason text;
begin
  select * into locked
  from private.lock_owned_budget(p_id, p_owner, false, coalesce(p_allowance, 0)) locked;
  if locked.failure is not null then return jsonb_build_object('state', locked.failure); end if;
  b := locked.b;

  if b.status = 'stopped' then return jsonb_build_object('state', 'stopped'); end if;
  if b.reservation is not null then return jsonb_build_object('state', 'busy'); end if;
  reason := private.budget_admission_stop(b.allowance_tokens - b.spent_tokens, p_input_bound);
  if reason is not null then
    update public.design_budgets set status = 'stopped', stop_reason = reason where design_request_id = p_id;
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
    'complete', false, 'calls', 0
  ) where design_request_id = p_id returning * into b;
  return to_jsonb(b);
end;
$$;
revoke all on function public.authorize_budget_worker(uuid, text, text, text, text, text, bigint, bigint) from public, anon, authenticated, service_role;
grant execute on function public.authorize_budget_worker(uuid, text, text, text, text, text, bigint, bigint) to service_role;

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
