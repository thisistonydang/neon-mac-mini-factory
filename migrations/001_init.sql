-- neon-mac-mini-factory: initial schema.
--
-- Trust model:
--   * The Neon Function (trusted) connects as the project owner and has full access.
--   * The Mac mini worker (untrusted sandbox) connects as factory_worker. It can't
--     touch tables directly. It can only read the dashboard view and call the
--     functions at the bottom of this file, which check that it holds the job's lease.

-- Settings ------------------------------------------------------------------

create table settings (
  id            boolean primary key default true check (id),  -- exactly one row
  paused        boolean not null default false,                -- kill switch: no new claims
  max_running   int     not null default 3 check (max_running between 0 and 20),
  lease_seconds int     not null default 90 check (lease_seconds between 30 and 600),
  max_job_minutes int   not null default 30 check (max_job_minutes between 1 and 120),
  max_result_bytes int  not null default 2000000,
  updated_at    timestamptz not null default now()
);
insert into settings default values;

-- Jobs ----------------------------------------------------------------------

create table jobs (
  key           text primary key,          -- e.g. issue:12, review:4@abc1234, task:<uuid>
  kind          text not null check (kind in ('change', 'review')),
  source        text not null check (source in ('mcp', 'issue', 'pull')),
  status        text not null default 'queued'
                check (status in ('queued', 'running', 'finished', 'publishing', 'done', 'failed', 'cancelled')),
  title         text not null,
  prompt        text not null,
  ref           text not null,             -- git ref or commit to check out
  data          jsonb not null default '{}',  -- e.g. {"issue": 12} or {"pull": 4, "sha": "..."}
  harness       text not null default 'pi' check (harness in ('pi', 'claude', 'codex')),
  model         text,

  attempts      int not null default 0,
  max_attempts  int not null default 2 check (max_attempts between 1 and 5),
  claimed_by    text,
  lease_until   timestamptz,
  started_at    timestamptz,
  finished_at   timestamptz,

  result        jsonb,                     -- what the worker hands back: diff, summary, reviews
  result_url    text,                      -- what the Function published: PR or comment URL
  error         text,
  log_tail      text,

  created_at    timestamptz not null default now(),
  updated_at    timestamptz not null default now()
);

create index jobs_queue_idx  on jobs (created_at) where status = 'queued';
create index jobs_status_idx on jobs (status, updated_at desc);

create function touch_updated_at() returns trigger language plpgsql as $$
begin
  new.updated_at := now();
  return new;
end $$;

create trigger jobs_touch before update on jobs
  for each row execute function touch_updated_at();
create trigger settings_touch before update on settings
  for each row execute function touch_updated_at();

-- Events (append-only decision log) -----------------------------------------

create table events (
  id       bigint generated always as identity primary key,
  job_key  text references jobs (key) on delete cascade,
  kind     text not null,                  -- e.g. job_created, claimed, finished, pr_opened, failed
  actor    text not null,                  -- 'function' or the worker's id
  body     jsonb not null default '{}',    -- the inputs the decision was based on
  at       timestamptz not null default now()
);

create index events_job_idx on events (job_key, at);

create function events_append_only() returns trigger language plpgsql as $$
begin
  raise exception 'events is append-only';
end $$;

create trigger events_no_update before update or delete on events
  for each row execute function events_append_only();

-- Worker role ---------------------------------------------------------------
-- Created without login. A later setup step gives it a password and LOGIN, and
-- the connection string goes only to the Mac mini.

create role factory_worker nologin;
grant usage on schema public to factory_worker;

create view jobs_dashboard as
  select key, kind, source, status, title, harness, model, attempts, claimed_by,
         lease_until, started_at, finished_at, result_url, error, created_at, updated_at
  from jobs
  where status in ('queued', 'running', 'finished', 'publishing')
     or updated_at > now() - interval '24 hours';

grant select on jobs_dashboard to factory_worker;

-- Worker API ----------------------------------------------------------------
-- security definer: these run as the owner, so the worker needs no table grants.
-- Each one pins search_path so a caller can't swap in its own objects.

-- Claim the oldest queued job, or a running job whose lease ran out.
-- Returns no row when paused, at the running cap, or when nothing is waiting.
create function claim_job(p_worker text)
returns setof jobs
language plpgsql security definer set search_path = public, pg_temp as $$
declare
  s settings;
  running int;
  j jobs;
begin
  if coalesce(trim(p_worker), '') = '' then
    raise exception 'worker id is required';
  end if;

  -- One claim at a time across all workers, so the cap holds.
  perform pg_advisory_xact_lock(hashtext('neon-mac-mini-factory:claim'));

  select * into s from settings;
  if s.paused then
    return;
  end if;

  -- Jobs whose lease ran out and have no attempts left are failed.
  with expired as (
    update jobs
       set status = 'failed', error = 'lease expired after last attempt',
           claimed_by = null, lease_until = null, finished_at = now()
     where status = 'running' and lease_until < now() and attempts >= max_attempts
    returning key, claimed_by
  )
  insert into events (job_key, kind, actor, body)
  select key, 'failed', 'database', jsonb_build_object('reason', 'lease_expired') from expired;

  select count(*) into running
    from jobs where status = 'running' and lease_until >= now();
  if running >= s.max_running then
    return;
  end if;

  select * into j
    from jobs
   where (status = 'queued')
      or (status = 'running' and lease_until < now() and attempts < max_attempts)
   order by created_at
   limit 1
   for update skip locked;

  if not found then
    return;
  end if;

  update jobs
     set status = 'running', claimed_by = p_worker, attempts = attempts + 1,
         lease_until = now() + make_interval(secs => s.lease_seconds),
         started_at = now(), error = null
   where key = j.key
  returning * into j;

  insert into events (job_key, kind, actor, body)
  values (j.key, 'claimed', p_worker, jsonb_build_object('attempt', j.attempts));

  return next j;
end $$;

-- Extend the lease. Returns false if the worker no longer holds the job,
-- for example because it was cancelled or ran past the time limit.
create function renew_lease(p_worker text, p_key text, p_log_tail text default null)
returns boolean
language plpgsql security definer set search_path = public, pg_temp as $$
declare
  s settings;
begin
  select * into s from settings;
  update jobs
     set lease_until = now() + make_interval(secs => s.lease_seconds),
         log_tail = coalesce(right(p_log_tail, 8000), log_tail)
   where key = p_key and claimed_by = p_worker and status = 'running'
     and started_at > now() - make_interval(mins => s.max_job_minutes);
  return found;
end $$;

-- Hand back the result. The Function checks and publishes it on its next tick.
create function finish_job(p_worker text, p_key text, p_result jsonb, p_log_tail text default null)
returns boolean
language plpgsql security definer set search_path = public, pg_temp as $$
declare
  s settings;
begin
  select * into s from settings;
  if p_result is null or jsonb_typeof(p_result) <> 'object' then
    raise exception 'result must be a JSON object';
  end if;
  if octet_length(p_result::text) > s.max_result_bytes then
    raise exception 'result is larger than % bytes', s.max_result_bytes;
  end if;

  update jobs
     set status = 'finished', result = p_result, finished_at = now(),
         lease_until = null, log_tail = coalesce(right(p_log_tail, 8000), log_tail)
   where key = p_key and claimed_by = p_worker and status = 'running';
  if not found then
    return false;
  end if;

  insert into events (job_key, kind, actor, body)
  values (p_key, 'finished', p_worker, jsonb_build_object('bytes', octet_length(p_result::text)));
  return true;
end $$;

-- Report a failure. The job goes back to the queue if it has attempts left.
create function fail_job(p_worker text, p_key text, p_error text, p_log_tail text default null)
returns boolean
language plpgsql security definer set search_path = public, pg_temp as $$
declare
  j jobs;
begin
  update jobs
     set status = case when attempts >= max_attempts then 'failed' else 'queued' end,
         error = left(p_error, 4000), claimed_by = null, lease_until = null,
         finished_at = case when attempts >= max_attempts then now() end,
         log_tail = coalesce(right(p_log_tail, 8000), log_tail)
   where key = p_key and claimed_by = p_worker and status = 'running'
  returning * into j;
  if not found then
    return false;
  end if;

  insert into events (job_key, kind, actor, body)
  values (p_key, case when j.status = 'failed' then 'failed' else 'retry_queued' end, p_worker,
          jsonb_build_object('error', left(p_error, 500), 'attempt', j.attempts));
  return true;
end $$;

revoke all on function claim_job(text) from public;
revoke all on function renew_lease(text, text, text) from public;
revoke all on function finish_job(text, text, jsonb, text) from public;
revoke all on function fail_job(text, text, text, text) from public;
grant execute on function claim_job(text) to factory_worker;
grant execute on function renew_lease(text, text, text) to factory_worker;
grant execute on function finish_job(text, text, jsonb, text) to factory_worker;
grant execute on function fail_job(text, text, text, text) to factory_worker;
