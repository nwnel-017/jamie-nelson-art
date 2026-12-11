-- Record who discarded a design and prevent new work from racing cleanup.
alter table public.design_requests
  add column discarded_at timestamptz,
  add column discarded_by uuid,
  add constraint design_requests_discard_pair check ((discarded_at is null) = (discarded_by is null));

create function public.get_design_publication(p_design_id uuid)
returns table (pr_number bigint, head text, design_image text, discarded_at timestamptz, revision_active boolean)
language sql stable set search_path = '' as $$
  select job.published_pr_number, job.published_head_sha, request.design_image, request.discarded_at,
    exists (
      select 1 from public.technical_design_jobs active
        where active.design_request_id = request.id and active.status in ('dispatching', 'queued', 'running')
          and coalesce(active.started_at, active.created_at) >= now() - interval '120 minutes'
    )
    from public.design_requests request
    join public.technical_design_jobs job on job.design_request_id = request.id
    where request.id = p_design_id and job.published_pr_number is not null
    order by job.created_at desc, job.revision desc, job.id desc
    limit 1;
$$;

create function public.begin_design_discard(p_design_id uuid, p_head text, p_artist_id uuid)
returns text language plpgsql security definer set search_path = '' as $$
declare
  request public.design_requests;
  active_job record;
begin
  select * into request from public.design_requests where id = p_design_id for update;
  if not found then return 'unavailable'; end if;
  if request.discarded_at is not null then return 'discarded'; end if;

  for active_job in
    select id from public.technical_design_jobs
      where design_request_id = p_design_id and status in ('dispatching', 'queued', 'running')
  loop
    if public.expire_technical_design_job(active_job.id, 120)->>'status' in ('dispatching', 'queued', 'running') then
      return 'busy';
    end if;
  end loop;

  if not exists (select 1 from public.get_design_publication(p_design_id) where head = p_head) then
    return 'unavailable';
  end if;

  update public.design_requests set discarded_at = now(), discarded_by = p_artist_id
    where id = p_design_id;
  return 'recorded';
end; $$;

revoke all on function public.get_design_publication(uuid) from public, anon, authenticated;
grant execute on function public.get_design_publication(uuid) to service_role;
revoke all on function public.begin_design_discard(uuid,text,uuid) from public, anon, authenticated;
grant execute on function public.begin_design_discard(uuid,text,uuid) to service_role;

create or replace function public.reserve_technical_design_job(p_request_id uuid, p_user_id text, p_repository_sha text, p_prompt_version text, p_model text)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare request public.design_requests; draft public.design_analyses; job public.technical_design_jobs;
begin
  select * into request from public.design_requests where id = p_request_id and canva_user_id = p_user_id for update;
  if not found then return jsonb_build_object('state', 'not_found'); end if;
  if request.discarded_at is not null then return jsonb_build_object('state', 'discarded'); end if;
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

create or replace function public.submit_preview_feedback(p_design_id uuid, p_repository_sha text, p_feedback text)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare
  discard_time timestamptz;
  first_build public.technical_design_jobs;
  latest public.technical_design_jobs;
  revision_limit constant integer := 2;
  manual_reason text;
  job_id uuid;
begin
  -- Serialize feedback with job reservations on this design.
  select discarded_at into discard_time from public.design_requests where id = p_design_id for update;
  if discard_time is not null then return jsonb_build_object('state', 'discarded'); end if;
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
end; $$;

notify pgrst, 'reload schema';
