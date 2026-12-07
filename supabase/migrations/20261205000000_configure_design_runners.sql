-- Store the selected implementation runner when reserving a design job.
alter table public.technical_design_jobs
  add column implementation_runner text not null default 'codex' check (implementation_runner in ('codex', 'claude-code'));

drop function public.reserve_technical_design_job(uuid, text, text, text, text);
create function public.reserve_technical_design_job(p_request_id uuid, p_user_id text, p_repository_sha text, p_prompt_version text, p_model text, p_implementation_runner text default 'codex')
returns jsonb language plpgsql security definer set search_path = '' as $$
declare request public.design_requests; draft public.design_analyses; job public.technical_design_jobs;
begin
  select * into request from public.design_requests where id = p_request_id and canva_user_id = p_user_id for update;
  if not found then return jsonb_build_object('state', 'not_found'); end if;
  select * into draft from public.design_analyses where design_request_id = request.id and status = 'completed' order by version desc limit 1;
  if request.analysis_status <> 'completed' or not coalesce(draft.ready, false) then
    return jsonb_build_object('state', 'not_ready');
  end if;
  select * into job from public.technical_design_jobs where design_analysis_id = draft.id;
  if found then return jsonb_build_object('state', 'existing', 'job', to_jsonb(job)); end if;
  insert into public.technical_design_jobs(design_request_id, design_analysis_id, repository_sha, prompt_version, model, implementation_runner)
    values (request.id, draft.id, p_repository_sha, p_prompt_version, p_model, p_implementation_runner) returning * into job;
  return jsonb_build_object('state', 'created', 'job', to_jsonb(job));
end; $$;

revoke all on function public.reserve_technical_design_job(uuid, text, text, text, text, text) from public, anon, authenticated;
grant execute on function public.reserve_technical_design_job(uuid, text, text, text, text, text) to service_role;
