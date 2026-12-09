-- Enforce Claude output floors and charge unknown usage without recording a successful call.
create function public.charge_failed_budget_call(p_id uuid, p_owner text, p_request_id text)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare
  b public.design_budgets;
  locked record;
begin
  select * into locked from private.lock_owned_budget(p_id, p_owner, false) locked;
  if locked.failure is not null then return jsonb_build_object('state', locked.failure); end if;
  b := locked.b;
  if b.reservation is null or b.reservation->>'request_id' is distinct from p_request_id then
    return jsonb_build_object('state', 'stale');
  end if;

  update public.design_budgets
  set spent_tokens = b.spent_tokens + (b.reservation->>'amount_tokens')::bigint, reservation = null
  where design_request_id = p_id;
  return jsonb_build_object('state', 'settled');
end;
$$;

revoke all on function public.charge_failed_budget_call(uuid, text, text) from public, anon, authenticated, service_role;
grant execute on function public.charge_failed_budget_call(uuid, text, text) to service_role;

drop function if exists public.reserve_budget(uuid, text, text, text, bigint, bigint, bigint, boolean, text);
create function public.reserve_budget(p_id uuid, p_owner text, p_request_id text, p_stage text, p_allowance bigint, p_input_bound bigint, p_max_output_tokens bigint, p_require_full_output boolean default false, p_worker_scope text default null, p_min_output_tokens bigint default 16)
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
  if output_cap < (case when p_require_full_output then p_max_output_tokens else greatest(16, p_min_output_tokens) end) then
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
revoke all on function public.reserve_budget(uuid, text, text, text, bigint, bigint, bigint, boolean, text, bigint) from public, anon, authenticated, service_role;
grant execute on function public.reserve_budget(uuid, text, text, text, bigint, bigint, bigint, boolean, text, bigint) to service_role;

notify pgrst, 'reload schema';
