-- Allow a second automated revision before handing feedback to the developer.
create or replace function public.submit_preview_feedback(p_design_id uuid, p_head text, p_feedback text)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare
  preview public.technical_design_jobs;
  revision_job public.technical_design_jobs;
  revision_limit constant integer := 2;
  manual_reason text;
begin
  if p_feedback is not null and (p_feedback !~ '[^[:space:]]' or char_length(p_feedback) > 4000) then
    return jsonb_build_object('state', 'invalid');
  end if;

  -- Serialize feedback reservations with initial job reservations on this design.
  perform 1 from public.design_requests where id = p_design_id for update;
  select job.* into preview from public.technical_design_jobs job
    join public.design_analyses draft on draft.id = job.design_analysis_id
    where job.design_request_id = p_design_id and job.published_head_sha is not null
      and job.status = 'completed' and job.result_email->>'outcome' = 'ready'
    order by draft.version desc, job.revision desc limit 1;
  if not found or preview.published_head_sha is distinct from p_head or exists (
      select 1 from public.technical_design_jobs job
        join public.design_analyses draft on draft.id = job.design_analysis_id
        join public.design_analyses published_draft on published_draft.id = preview.design_analysis_id
        where job.design_request_id = p_design_id and draft.version > published_draft.version
    ) then
    return jsonb_build_object('state', 'stale');
  end if;

  select * into revision_job from public.technical_design_jobs where preview_job_id = preview.id;
  if found then
    return jsonb_build_object('state', case
      when revision_job.status = 'failed' or revision_job.result_email->>'outcome' = 'failure'
        -- An unconfirmed dispatch that never started needs a developer.
        or (revision_job.status = 'dispatching' and revision_job.created_at < now() - interval '1 hour')
        then 'manual_review' else 'received' end);
  end if;
  if p_feedback is null then
    return jsonb_build_object('state', 'available', 'pr_number', preview.published_pr_number);
  end if;

  if preview.revision >= revision_limit then
    manual_reason := 'Automated revision limit reached.';
  elsif not exists (
    select 1 from public.design_budgets where design_request_id = p_design_id
      and status = 'running' and reservation is null and allowance_tokens > spent_tokens
  ) then
    manual_reason := 'The design update budget is unavailable.';
  end if;

  insert into public.technical_design_jobs(
    design_request_id, design_analysis_id, repository_sha, prompt_version, model,
    preview_job_id, revision, feedback, status, error, finished_at
  ) values (
    p_design_id, preview.design_analysis_id, p_head, preview.prompt_version, preview.model,
    preview.id, preview.revision + 1, p_feedback,
    case when manual_reason is null then 'dispatching' else 'failed' end,
    manual_reason, case when manual_reason is not null then now() end
  ) returning * into revision_job;
  if manual_reason is not null then return jsonb_build_object('state', 'manual_review'); end if;
  return jsonb_build_object('state', 'created', 'job_id', revision_job.id);
end; $$;
