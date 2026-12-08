-- Mark a design job failed when its GitHub run never finished, so it cannot stay in progress forever.
create function public.expire_technical_design_job(p_job_id uuid, p_timeout_minutes integer)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare job public.technical_design_jobs;
begin
  select * into job from public.technical_design_jobs where id = p_job_id for update;
  if not found then return null; end if;
  if (job.status in ('dispatching', 'queued') and job.created_at < now() - make_interval(mins => p_timeout_minutes))
    or (job.status = 'running' and job.started_at < now() - make_interval(mins => p_timeout_minutes)) then
    update public.technical_design_jobs
      set status = 'failed', error = 'GitHub workflow did not finish in time.', finished_at = now()
      where id = job.id returning * into job;
  end if;
  return to_jsonb(job);
end; $$;

revoke all on function public.expire_technical_design_job(uuid, integer) from public, anon, authenticated;
grant execute on function public.expire_technical_design_job(uuid, integer) to service_role;
