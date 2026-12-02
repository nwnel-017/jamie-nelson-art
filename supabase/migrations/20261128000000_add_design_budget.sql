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

create or replace function public.design_budget_action(p_id uuid, p_owner text, p_action text, p_payload jsonb default '{}')
returns jsonb language plpgsql security definer set search_path = '' as $$
declare
  b public.design_budgets;
  cap bigint;
  allowance bigint;
  used_input bigint;
  cached bigint;
  used_output bigint;
  charge bigint;
  stage text;
  totals jsonb;
  model text;
  input_bound bigint;
  input_rate bigint;
  cached_rate bigint;
  output_rate bigint;
begin
  -- The backend supplies the authenticated owner, never a caller-provided identity.
  perform 1 from public.design_requests where id = p_id and canva_user_id = p_owner;
  if not found then return jsonb_build_object('state', 'not_found'); end if;
  if p_action = 'reserve' and p_payload->>'stage' = 'implementation' then
    perform 1 from public.technical_design_jobs where design_request_id = p_id and status = 'running' for update;
    if not found then return jsonb_build_object('state', 'inactive_job'); end if;
  end if;
  insert into public.design_budgets(design_request_id) values (p_id) on conflict do nothing;
  select * into b from public.design_budgets where design_request_id = p_id for update;
  if p_action = 'inspect' then return to_jsonb(b); end if;
  if p_action in ('reserve', 'worker_authorize', 'dispatch') then
    if b.status = 'stopped' then return jsonb_build_object('state', 'stopped'); end if;
    if b.reservation is not null then return jsonb_build_object('state', 'busy'); end if;
    allowance := (p_payload->>'allowance')::bigint;
    if allowance is null or allowance <= 0 or allowance > 9007199254740991 then
      update public.design_budgets set status = 'stopped', stop_reason = 'invalid_configuration' where design_request_id = p_id;
      return jsonb_build_object('state', 'stopped');
    end if;
    model := coalesce(p_payload->>'model', 'gpt-4.1-2025-04-14');
    if model = 'gpt-4.1-2025-04-14' then
      input_bound := 1047576; input_rate := 2000; cached_rate := 500; output_rate := 8000;
    elsif model in ('gpt-5.4', 'gpt-5.4-2026-03-05') then
      -- Reserve long-context pricing even when the current input is short.
      input_bound := 1050000; input_rate := 5000; cached_rate := 500; output_rate := 22500;
    else
      update public.design_budgets set status = 'stopped', stop_reason = 'unsupported_provider' where design_request_id = p_id;
      return jsonb_build_object('state', 'stopped');
    end if;
    -- Cover image billing independently of the text context and include rounding.
    if coalesce((p_payload->>'image_count')::bigint, 0) not between 0 and 1500 then
      update public.design_budgets set status = 'stopped', stop_reason = 'unsupported_provider' where design_request_id = p_id;
      return jsonb_build_object('state', 'stopped');
    end if;
    input_bound := input_bound + coalesce((p_payload->>'image_count')::bigint, 0) *
      case when model = 'gpt-4.1-2025-04-14' then 1445 else 12001 end;
    cap := least(8192, coalesce((p_payload->>'max_output_tokens')::bigint, 8192), floor((allowance - b.spent_nano - input_bound * input_rate)::numeric / output_rate)::bigint);
    if cap < 16 or (
      p_payload->'require_full_output' = 'true'::jsonb and
      cap < (p_payload->>'max_output_tokens')::bigint
    ) then
      update public.design_budgets set status = 'stopped', stop_reason = 'insufficient_funds' where design_request_id = p_id;
      return jsonb_build_object('state', 'stopped');
    end if;
  end if;
  if p_action = 'dispatch' then return to_jsonb(b); end if;
  if p_action in ('worker_authorize', 'worker_complete', 'worker_inspect') then
    if b.status <> 'running' then return jsonb_build_object('state', 'stopped'); end if;
    if p_action = 'worker_authorize' then
      if not (b.stages ? 'implementation') then
        update public.design_budgets set status = 'stopped', stop_reason = 'missing_implementation_usage' where design_request_id = p_id;
        return jsonb_build_object('state', 'stopped');
      end if;
      if b.reservation is not null then return jsonb_build_object('state', 'busy'); end if;
      if b.worker->>'scope' = p_payload->>'scope' then return to_jsonb(b); end if;
      if b.worker is not null and (not (b.worker->>'complete')::boolean or
        (p_payload->>'run_id')::bigint < (b.worker->>'run_id')::bigint or
        ((p_payload->>'run_id') = b.worker->>'run_id' and not (b.worker->>'stage' = 'verification' and p_payload->>'stage' = 'repair'))) then
        return jsonb_build_object('state', 'conflict');
      end if;
      update public.design_budgets set worker = p_payload || jsonb_build_object('complete', false, 'calls', 0) where design_request_id = p_id returning * into b;
      return to_jsonb(b);
    end if;
    if b.worker->>'scope' is distinct from p_payload->>'scope' then return jsonb_build_object('state', 'conflict'); end if;
    if p_action = 'worker_inspect' then return to_jsonb(b); end if;
    if b.reservation is not null or coalesce((b.worker->>'calls')::bigint, 0) = 0 then
      update public.design_budgets set status = 'stopped', stop_reason = 'missing_worker_usage' where design_request_id = p_id;
      return jsonb_build_object('state', 'stopped');
    end if;
    update public.design_budgets set worker = b.worker || '{"complete":true}'::jsonb where design_request_id = p_id returning * into b;
    return to_jsonb(b);
  end if;
  if p_action = 'reserve' or p_action = 'stop' then
    if b.status = 'stopped' then return jsonb_build_object('state', 'stopped'); end if;
    if b.reservation is not null then return jsonb_build_object('state', 'busy'); end if;
    if p_action = 'stop' then
      update public.design_budgets set status = 'stopped', stop_reason = p_payload->>'reason' where design_request_id = p_id;
      return jsonb_build_object('state', 'stopped');
    end if;
    if p_payload->>'stage' in ('verification', 'repair') and
      (b.worker->>'scope' is distinct from p_payload->>'worker_scope' or b.worker->>'stage' is distinct from p_payload->>'stage' or coalesce((b.worker->>'complete')::boolean, true)) then
      return jsonb_build_object('state', 'conflict');
    end if;
    allowance := (p_payload->>'allowance')::bigint;
    stage := p_payload->>'stage';
    if allowance is null or allowance <= 0 or allowance > 9007199254740991 or stage is null or stage not in ('analysis', 'clarification', 'implementation', 'verification', 'repair') or coalesce(p_payload->>'request_id', '') = '' then
      raise exception 'Invalid budget admission';
    end if;
    update public.design_budgets set reservation = jsonb_build_object(
      'request_id', p_payload->>'request_id', 'stage', stage,
      'amount_nano', input_bound * input_rate + cap * output_rate,
      'model', model, 'tier', 'default',
      'input_bound', input_bound, 'max_output_tokens', cap,
      'input_rate_nano', input_rate, 'cached_rate_nano', cached_rate, 'output_rate_nano', output_rate
    ) where design_request_id = p_id;
    return jsonb_build_object('state', 'reserved', 'max_output_tokens', cap);
  end if;
  if b.reservation is null or b.reservation->>'request_id' is distinct from p_payload->>'request_id' then
    return jsonb_build_object('state', 'stale');
  end if;
  if p_action = 'uncertain' then
    update public.design_budgets set status = 'stopped', stop_reason = 'unknown_usage' where design_request_id = p_id;
    return jsonb_build_object('state', 'stopped');
  end if;
  if p_action <> 'settle' then raise exception 'Unknown budget action'; end if;
  if b.status = 'stopped' then return jsonb_build_object('state', 'stopped'); end if;
  used_input := (p_payload->>'input_tokens')::bigint;
  cached := (p_payload->>'cached_tokens')::bigint;
  used_output := (p_payload->>'output_tokens')::bigint;
  if used_input is null or cached is null or used_output is null or used_input < 0 or cached < 0 or cached > used_input or used_input > (b.reservation->>'input_bound')::bigint or used_output < 0 or used_output > (b.reservation->>'max_output_tokens')::bigint then
    update public.design_budgets set status = 'stopped', stop_reason = 'invalid_usage' where design_request_id = p_id;
    return jsonb_build_object('state', 'stopped');
  end if;
  if b.reservation->>'model' in ('gpt-5.4', 'gpt-5.4-2026-03-05') and used_input <= 272000 then
    b.reservation := b.reservation || jsonb_build_object('input_rate_nano', 2500, 'cached_rate_nano', 250, 'output_rate_nano', 15000);
  end if;
  charge := (used_input - cached) * (b.reservation->>'input_rate_nano')::bigint + cached * (b.reservation->>'cached_rate_nano')::bigint + used_output * (b.reservation->>'output_rate_nano')::bigint;
  if charge > (b.reservation->>'amount_nano')::bigint then
    update public.design_budgets set status = 'stopped', stop_reason = 'out_of_bound_usage' where design_request_id = p_id;
    return jsonb_build_object('state', 'stopped');
  end if;
  stage := b.reservation->>'stage';
  totals := coalesce(b.stages->stage, '{}');
  totals := jsonb_build_object(
    'requests', coalesce((totals->>'requests')::bigint, 0) + 1,
    'input_tokens', coalesce((totals->>'input_tokens')::bigint, 0) + used_input,
    'cached_tokens', coalesce((totals->>'cached_tokens')::bigint, 0) + cached,
    'output_tokens', coalesce((totals->>'output_tokens')::bigint, 0) + used_output,
    'spent_nano', coalesce((totals->>'spent_nano')::bigint, 0) + charge
  );
  if stage in ('verification', 'repair') then
    b.worker := b.worker || jsonb_build_object('calls', coalesce((b.worker->>'calls')::bigint, 0) + 1);
  end if;
  update public.design_budgets set worker = b.worker, spent_nano = b.spent_nano + charge, stages = jsonb_set(b.stages, array[stage], totals), reservation = null where design_request_id = p_id;
  return jsonb_build_object('state', 'settled');
end;
$$;
revoke all on function public.design_budget_action(uuid, text, text, jsonb) from public, anon, authenticated;
grant execute on function public.design_budget_action(uuid, text, text, jsonb) to service_role;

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
