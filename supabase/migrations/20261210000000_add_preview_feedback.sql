-- Store artist preview feedback as numbered revision jobs on the same draft.
alter table public.technical_design_jobs
  drop constraint technical_design_jobs_design_analysis_id_key,
  add column revision integer not null default 0 check (revision >= 0),
  add column feedback text check (char_length(btrim(feedback)) between 1 and 4000),
  add constraint technical_design_jobs_draft_revision unique (design_analysis_id, revision),
  add constraint technical_design_jobs_feedback_pair check ((revision = 0) = (feedback is null));

create or replace function public.reserve_technical_design_job(p_request_id uuid, p_user_id text, p_repository_sha text, p_prompt_version text, p_model text)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare request public.design_requests; draft public.design_analyses; job public.technical_design_jobs;
begin
  select * into request from public.design_requests where id = p_request_id and canva_user_id = p_user_id for update;
  if not found then return jsonb_build_object('state', 'not_found'); end if;
  select * into draft from public.design_analyses where design_request_id = request.id and status = 'completed' order by version desc limit 1;
  if request.analysis_status <> 'completed' or not coalesce(draft.ready, false) then
    return jsonb_build_object('state', 'not_ready');
  end if;
  select * into job from public.technical_design_jobs where design_analysis_id = draft.id and revision = 0;
  if found then return jsonb_build_object('state', 'existing', 'job', to_jsonb(job)); end if;
  insert into public.technical_design_jobs(design_request_id, design_analysis_id, repository_sha, prompt_version, model)
    values (request.id, draft.id, p_repository_sha, p_prompt_version, p_model) returning * into job;
  return jsonb_build_object('state', 'created', 'job', to_jsonb(job));
end; $$;

create function public.submit_preview_feedback(p_design_id uuid, p_repository_sha text, p_feedback text)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare
  first_build public.technical_design_jobs;
  latest public.technical_design_jobs;
  revision_limit constant integer := 1;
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

revoke all on function public.submit_preview_feedback(uuid,text,text) from public, anon, authenticated;
grant execute on function public.submit_preview_feedback(uuid,text,text) to service_role;
notify pgrst, 'reload schema';
