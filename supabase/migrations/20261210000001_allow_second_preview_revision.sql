-- Allow a second automated revision before handing feedback to the developer.
create or replace function public.submit_preview_feedback(p_design_id uuid, p_repository_sha text, p_feedback text)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare
  first_build public.technical_design_jobs;
  latest public.technical_design_jobs;
  revision_limit constant integer := 2;
  manual_reason text;
  job_id uuid;
begin
  if p_feedback is not null and (p_feedback !~ '[^[:space:]]' or char_length(p_feedback) > 4000) then
    return jsonb_build_object('state', 'invalid');
  end if;

  -- Serialize feedback with job reservations on this design.
  perform 1 from public.design_requests where id = p_design_id for update;
  select job.* into first_build from public.technical_design_jobs job
    where job.revision = 0 and job.status = 'completed' and job.published_head_sha is not null
      and job.design_analysis_id = (
        select id from public.design_analyses
          where design_request_id = p_design_id and status = 'completed'
          order by version desc limit 1
      );
  if not found then return jsonb_build_object('state', 'unavailable'); end if;

  select * into latest from public.technical_design_jobs
    where design_analysis_id = first_build.design_analysis_id order by revision desc limit 1;
  if latest.revision > 0 then
    -- A revision whose run never finished becomes failed (same timeout as the job service).
    select * into latest from jsonb_populate_record(
      null::public.technical_design_jobs, public.expire_technical_design_job(latest.id, 120));
    if latest.status in ('dispatching', 'queued', 'running') then
      return jsonb_build_object('state', 'received');
    end if;
  end if;
  if p_feedback is null then
    return jsonb_build_object('state', case when latest.status = 'failed' then 'manual_review' else 'available' end);
  end if;

  if latest.revision >= revision_limit then
    manual_reason := 'Automated revision limit reached.';
  elsif not exists (
    select 1 from public.design_budgets where design_request_id = p_design_id
      and status = 'running' and reservation is null and allowance_tokens > spent_tokens
  ) then
    manual_reason := 'The design update budget is unavailable.';
  end if;

  insert into public.technical_design_jobs(
    design_request_id, design_analysis_id, repository_sha, prompt_version, model,
    revision, feedback, status, error, finished_at
  ) values (
    p_design_id, first_build.design_analysis_id, p_repository_sha, first_build.prompt_version, first_build.model,
    latest.revision + 1, p_feedback,
    case when manual_reason is null then 'dispatching' else 'failed' end,
    manual_reason, case when manual_reason is not null then now() end
  ) returning id into job_id;
  if manual_reason is not null then return jsonb_build_object('state', 'manual_review'); end if;
  return jsonb_build_object('state', 'created', 'job_id', job_id);
exception when unique_violation then
  return jsonb_build_object('state', 'received');
end; $$;

notify pgrst, 'reload schema';
