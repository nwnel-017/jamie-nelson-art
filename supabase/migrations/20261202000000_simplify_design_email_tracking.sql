-- Track only when each job's result email was delivered; stop storing the email itself.
alter table public.technical_design_jobs
  drop constraint design_email_sent_requires_message,
  drop column result_email;

alter table public.technical_design_jobs
  rename column email_sent_at to emailed_at;
