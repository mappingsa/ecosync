-- 019: map numbers and the map register. Safe to run more than once.
--
-- Each job can belong to a project (the Drive folder number, e.g. 2026-004).
-- When a PDF map is made, issue_map_ref() hands out the next number in that
-- project - 2026-004-M01, 2026-004-M02 ... - and records it in map_issues, the
-- register of every map issued. Maps whose jobs have no project are numbered
-- by financial year instead: 2026-M01, 2026-M02 ...
-- Numbers never repeat or skip, even when two people print at once.

alter table public.jobs add column if not exists project_no text
  check (project_no is null or project_no ~ '^\d{4}-\d{3}$');

-- FPE's projects (12 - Projects\2026-27)
update public.jobs set project_no = '2026-004' where project_no is null and job_number like 'EP-%';
update public.jobs set project_no = '2026-005' where project_no is null and job_number = 'AW-LB';
update public.jobs set project_no = '2026-003' where project_no is null and (job_number = 'RM-LB' or job_number like 'RM-%');
update public.jobs set project_no = '2026-002' where project_no is null and job_number = 'DEW-NP';

create table if not exists public.map_issues (
  id           uuid primary key default gen_random_uuid(),
  org_id       uuid not null references public.organisations(id) on delete cascade,
  ref          text not null check (length(trim(ref)) between 1 and 40),
  project_no   text,                       -- '2026-004', or '2026' for a year-numbered map; null for a typed-in reference
  seq          integer,                    -- the M number within the project or year; null for typed-in references
  title        text not null default '',
  jobs         text[] not null default '{}',
  paper        text,                       -- "A4 landscape"
  compiled     date,
  issued_by    uuid default auth.uid(),
  issued_by_email text default coalesce(auth.jwt() ->> 'email', ''),
  issued_at    timestamptz not null default now(),
  sent_to      text check (sent_to is null or length(sent_to) <= 200),
  notes        text check (notes is null or length(notes) <= 1000)
);
create index if not exists map_issues_org_time on public.map_issues (org_id, issued_at desc);
create unique index if not exists map_issues_numbered on public.map_issues (org_id, project_no, seq) where seq is not null;

-- Who issued it and when can't be changed afterwards; only the delivery notes can.
create or replace function public.guard_map_issues()
returns trigger language plpgsql as $$
begin
  new.org_id := old.org_id; new.ref := old.ref; new.project_no := old.project_no; new.seq := old.seq;
  new.issued_by := old.issued_by; new.issued_by_email := old.issued_by_email; new.issued_at := old.issued_at;
  return new;
end $$;
drop trigger if exists guard_map_issues on public.map_issues;
create trigger guard_map_issues before update on public.map_issues
  for each row execute function public.guard_map_issues();

alter table public.map_issues enable row level security;
drop policy if exists map_issues_read on public.map_issues;
drop policy if exists map_issues_add on public.map_issues;
drop policy if exists map_issues_edit on public.map_issues;
drop policy if exists map_issues_remove on public.map_issues;
create policy map_issues_read on public.map_issues for select using (public.has_role(org_id, 'viewer'));
create policy map_issues_add on public.map_issues for insert with check (public.has_role(org_id, 'viewer')); -- anyone who can print
create policy map_issues_edit on public.map_issues for update using (public.has_role(org_id, 'editor')) with check (public.has_role(org_id, 'editor'));
create policy map_issues_remove on public.map_issues for delete using (public.has_role(org_id, 'owner'));
grant select, insert, update, delete on public.map_issues to authenticated;
revoke all on public.map_issues from anon;

/**
 * Record a map in the register and return its reference.
 *   typed_ref given: that reference is used as it is (no number taken).
 *   otherwise: the next M number in the project of the first job that has one,
 *   or in the financial year (July-June) of `compiled` when none do.
 */
create or replace function public.issue_map_ref(
  org uuid, map_jobs text[], map_title text, map_paper text, map_compiled date, typed_ref text default null
) returns text language plpgsql security invoker set search_path = public as $$
declare
  proj text; yr int; next_seq int; out_ref text;
begin
  if not public.has_role(org, 'viewer') then raise exception 'Not a member of that organisation'; end if;
  if nullif(trim(typed_ref), '') is not null then
    insert into public.map_issues (org_id, ref, title, jobs, paper, compiled)
      values (org, trim(typed_ref), coalesce(map_title, ''), coalesce(map_jobs, '{}'), map_paper, map_compiled);
    return trim(typed_ref);
  end if;

  select j.project_no into proj
  from unnest(coalesce(map_jobs, '{}')) with ordinality as m(job, n)
  join public.jobs j on j.org_id = org and lower(j.job_number) = lower(m.job)
  where j.project_no is not null
  order by m.n limit 1;

  -- one number at a time per project (or year), so two people printing at once can't get the same one
  if proj is null then
    perform pg_advisory_xact_lock(hashtext(org::text || 'year'));
    yr := extract(year from coalesce(map_compiled, current_date))::int;
    if extract(month from coalesce(map_compiled, current_date)) < 7 then yr := yr - 1; end if;
    proj := yr::text; -- year-numbered maps are filed under the year, e.g. '2026'
    select coalesce(max(seq), 0) + 1 into next_seq from public.map_issues
      where org_id = org and project_no = proj and seq is not null;
    out_ref := proj || '-M' || lpad(next_seq::text, 2, '0');
  else
    perform pg_advisory_xact_lock(hashtext(org::text || proj));
    select coalesce(max(seq), 0) + 1 into next_seq from public.map_issues
      where org_id = org and project_no = proj and seq is not null;
    out_ref := proj || '-M' || lpad(next_seq::text, 2, '0');
  end if;

  insert into public.map_issues (org_id, ref, project_no, seq, title, jobs, paper, compiled)
    values (org, out_ref, proj, next_seq, coalesce(map_title, ''), coalesce(map_jobs, '{}'), map_paper, map_compiled);
  return out_ref;
end $$;
revoke all on function public.issue_map_ref(uuid, text[], text, text, date, text) from public, anon;
grant execute on function public.issue_map_ref(uuid, text[], text, text, date, text) to authenticated;
