-- Remove result email tracking and run reconciliation; workflows now email the artist directly.
alter table public.technical_design_jobs
  drop constraint design_email_sent_requires_message,
  drop column result_email,
  drop column email_sent_at;

drop function public.reconcile_technical_design_run(uuid, text, integer);
