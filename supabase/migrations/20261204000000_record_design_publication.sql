-- Keep the published Design pull request and commit on its implementation job.
alter table public.technical_design_jobs
  add column published_pr_number bigint check (published_pr_number > 0),
  add column published_head_sha text check (published_head_sha ~ '^[0-9a-f]{40}$'),
  add constraint technical_design_jobs_publication_pair check (
    (published_pr_number is null) = (published_head_sha is null)
  );

create function public.record_technical_design_publication(
  p_job_id uuid, p_run_id text, p_run_attempt integer, p_pr_number bigint, p_head_sha text
)
returns boolean language sql security definer set search_path = '' as $$
  with publication as (
    update public.technical_design_jobs
      set published_pr_number = p_pr_number, published_head_sha = p_head_sha
      where id = p_job_id and status = 'running'
        and github_run_id = p_run_id and github_run_attempt = p_run_attempt
        and p_pr_number is not null and p_head_sha is not null
        and (published_pr_number is null or (
          published_pr_number = p_pr_number and published_head_sha = p_head_sha
        ))
      returning id
  )
  select exists (select 1 from publication);
$$;

revoke all on function public.record_technical_design_publication(uuid,text,integer,bigint,text) from public, anon, authenticated;
grant execute on function public.record_technical_design_publication(uuid,text,integer,bigint,text) to service_role;
