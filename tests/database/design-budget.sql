-- Run against a disposable database with design_requests and the budget migration.
\set ON_ERROR_STOP on
begin;
insert into public.design_requests(id, canva_user_id, design_image, instructions, requirements, ambiguities, clarifying_questions)
values ('00000000-0000-4000-8000-000000000043', 'budget-test', 'https://example.com/image.png', 'test', '[]', '[]', '[]');
do $$
declare result jsonb;
begin
  result := public.reserve_budget('00000000-0000-4000-8000-000000000043', 'budget-test', p_allowance => 2706, p_input_bound => 1000, p_max_output_tokens => 2000, p_request_id => 'first', p_stage => 'analysis');
  assert result->>'state' = 'reserved', result::text;
  assert (result->>'max_output_tokens')::int = 1706, result::text;
  result := public.reserve_budget('00000000-0000-4000-8000-000000000043', 'budget-test', p_allowance => 2706, p_input_bound => 1000, p_max_output_tokens => 2000, p_request_id => 'overlap', p_stage => 'analysis');
  assert result->>'state' = 'busy', result::text;
  result := public.inspect_budget('00000000-0000-4000-8000-000000000043', 'wrong-owner');
  assert result->>'state' = 'not_found';
  result := public.settle_budget('00000000-0000-4000-8000-000000000043', 'budget-test', p_request_id => 'first', p_input_tokens => 1000, p_cached_tokens => 500, p_output_tokens => 100);
  assert result->>'state' = 'settled', result::text;
  result := public.inspect_budget('00000000-0000-4000-8000-000000000043', 'budget-test');
  assert (result->>'spent_tokens')::bigint = 1100, result::text;
  assert result->'reservation' = 'null'::jsonb;
  result := public.reserve_budget('00000000-0000-4000-8000-000000000043', 'budget-test', p_allowance => 8000, p_input_bound => 1000, p_max_output_tokens => 2000, p_request_id => 'second', p_stage => 'clarification');
  assert (result->>'max_output_tokens')::int = 606, result::text;
  result := public.settle_budget('00000000-0000-4000-8000-000000000043', 'budget-test', p_request_id => 'first', p_input_tokens => 1000, p_cached_tokens => 500, p_output_tokens => 100);
  assert result->>'state' = 'stale';
  result := public.mark_budget_usage_uncertain('00000000-0000-4000-8000-000000000043', 'budget-test', p_request_id => 'first');
  assert result->>'state' = 'stale';
  result := public.inspect_budget('00000000-0000-4000-8000-000000000043', 'budget-test');
  assert result->>'status' = 'running';
  assert (result->>'allowance_tokens')::bigint = 2706;
  assert (result->>'spent_tokens')::bigint = 1100;
  assert result->'reservation'->>'request_id' = 'second';
  assert (result->'reservation'->>'amount_tokens')::bigint = 1606;
  result := public.mark_budget_usage_uncertain('00000000-0000-4000-8000-000000000043', 'budget-test', p_request_id => 'second');
  assert result->>'state' = 'stopped';
  result := public.inspect_budget('00000000-0000-4000-8000-000000000043', 'budget-test');
  assert result->'reservation'->>'request_id' = 'second';
  assert result->>'stop_reason' = 'unknown_usage';
end $$;
rollback;
