-- neon-mac-mini-factory: automatic review fixes.
--
-- When a review of a factory pull request has a blocking finding, the Function queues
-- a fix job that commits to the same pull request. Fix jobs are ordinary change jobs
-- with keys like fix:2@b47c025 (automatic) or fix:2@c123456 (from a /factory fix
-- comment), so no new tables are needed.

alter table settings
  add column auto_fix boolean not null default true,
  add column max_fix_rounds int not null default 2 check (max_fix_rounds between 0 and 5);

-- Finds a pull request's fix jobs quickly.
create index jobs_pull_idx on jobs (((data->>'pull')::int)) where data ? 'pull';
