-- Remove result email tracking, run reconciliation, and the unused pre-review budget check.
alter table public.technical_design_jobs
  drop constraint design_email_sent_requires_message,
  drop column result_email,
  drop column email_sent_at;

drop function public.reconcile_technical_design_run(uuid, text, integer);
drop function public.check_budget_for_dispatch(uuid, text, bigint, bigint);
