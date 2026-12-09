-- Charge unknown Claude usage at the admitted cap without recording a successful call.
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

notify pgrst, 'reload schema';
