-- Keep artist feedback and its revision on the original design change.
alter table public.technical_design_jobs
  drop constraint technical_design_jobs_design_analysis_id_key,
  add column revision integer not null default 0 check (revision >= 0),
  add column preview_job_id uuid unique references public.technical_design_jobs(id) on delete cascade,
  add column feedback text check (char_length(btrim(feedback)) between 1 and 4000),
  add column feedback_scope text check (feedback_scope in ('in_scope', 'out_of_scope', 'unclear', 'unavailable')),
  add constraint technical_design_jobs_draft_revision unique (design_analysis_id, revision),
  add constraint technical_design_jobs_feedback_pair check (
    (revision = 0 and preview_job_id is null and feedback is null and feedback_scope is null)
    or (revision > 0 and preview_job_id is not null and feedback is not null)
  );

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

create function public.submit_preview_feedback(p_design_id uuid, p_head text, p_feedback text)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare
  preview public.technical_design_jobs;
  revision_job public.technical_design_jobs;
  revision_limit constant integer := 1;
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

create function public.record_preview_feedback_scope(
  p_job_id uuid, p_run_id text, p_run_attempt integer, p_scope text
)
returns boolean language sql security definer set search_path = '' as $$
  with decision as (
    update public.technical_design_jobs
      set feedback_scope = p_scope,
        status = case when p_scope = 'in_scope' then 'running' else 'failed' end,
        finished_at = case when p_scope <> 'in_scope' then now() end,
        error = case p_scope
          when 'out_of_scope' then 'Feedback is outside the approved requirements.'
          when 'unclear' then 'Feedback needs clarification against the approved requirements.'
          when 'unavailable' then 'The feedback scope could not be verified.'
        end
      where id = p_job_id and preview_job_id is not null
        and github_run_id = p_run_id and github_run_attempt = p_run_attempt
        and status = 'running' and feedback_scope is null
        and p_scope in ('in_scope', 'out_of_scope', 'unclear', 'unavailable')
      returning id
  )
  select exists (select 1 from decision)
    or exists (
      select 1 from public.technical_design_jobs where id = p_job_id
        and github_run_id = p_run_id and github_run_attempt = p_run_attempt and feedback_scope = p_scope
    );
$$;

create or replace function public.record_technical_design_publication(
  p_job_id uuid, p_run_id text, p_run_attempt integer, p_pr_number bigint, p_head_sha text
)
returns boolean language sql security definer set search_path = '' as $$
  with publication as (
    update public.technical_design_jobs job
      set published_pr_number = p_pr_number, published_head_sha = p_head_sha
      where job.id = p_job_id and job.status = 'running'
        and job.github_run_id = p_run_id and job.github_run_attempt = p_run_attempt
        and p_pr_number is not null and p_head_sha is not null
        and (job.published_pr_number is null or (
          job.published_pr_number = p_pr_number and job.published_head_sha = p_head_sha
        ))
        and (job.preview_job_id is null or (
          job.feedback_scope = 'in_scope' and p_head_sha <> job.repository_sha and exists (
            select 1 from public.technical_design_jobs preview
              where preview.id = job.preview_job_id and preview.published_pr_number = p_pr_number
          )
        ))
      returning id
  )
  select exists (select 1 from publication);
$$;

revoke all on function public.submit_preview_feedback(uuid,text,text), public.record_preview_feedback_scope(uuid,text,integer,text)
  from public, anon, authenticated;
grant execute on function public.submit_preview_feedback(uuid,text,text), public.record_preview_feedback_scope(uuid,text,integer,text)
  to service_role;
notify pgrst, 'reload schema';
