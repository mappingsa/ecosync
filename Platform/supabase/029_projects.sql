-- 029: projects - one container per piece of work (2026-004 EP Boxthorn, 2026-007
-- Mosquito Riverland Councils, ...), matching the project numbers already on jobs and
-- the Drive project folders.
--
--   projects               number, name, client, description
--   jobs.project_no        (from 019) which project a job belongs to: its EcoSyncField
--                          records show in that project, and under "All work"
--   layers.project_id      a site layer belongs to one project (null = every project)
--   reference_layers.project_id   the same for imported reference layers
--
-- Also: site layers can show a pick list as the symbol's shape ("shape_by"), so Mosquito
-- Sites shows larval sites as circles and traps as squares, coloured by risk.
-- Safe to run more than once.

create table if not exists public.projects (
  id          uuid primary key default gen_random_uuid(),
  org_id      uuid not null references public.organisations(id) on delete cascade,
  project_no  text not null check (project_no ~ '^\d{4}-\d{3}$'),
  name        text not null,
  client_id   uuid references public.clients(id) on delete set null,
  description text,
  active      boolean not null default true,
  created_at  timestamptz not null default now(),
  unique (org_id, project_no)
);

alter table public.layers add column if not exists project_id uuid references public.projects(id) on delete set null;
alter table public.reference_layers add column if not exists project_id uuid references public.projects(id) on delete set null;

alter table public.projects enable row level security;
drop policy if exists projects_read on public.projects;
drop policy if exists projects_add on public.projects;
drop policy if exists projects_change on public.projects;
drop policy if exists projects_remove on public.projects;
create policy projects_read on public.projects for select using (public.has_role(org_id, 'viewer'));
create policy projects_add on public.projects for insert with check (public.has_role(org_id, 'editor'));
create policy projects_change on public.projects for update using (public.has_role(org_id, 'editor')) with check (public.has_role(org_id, 'editor'));
create policy projects_remove on public.projects for delete using (public.has_role(org_id, 'owner'));
grant select, insert, update, delete on public.projects to authenticated;

-- A project for every project number already on a job, named after its first job's title
insert into public.projects (org_id, project_no, name)
select distinct on (j.org_id, j.project_no) j.org_id, j.project_no, coalesce(nullif(j.title, ''), j.job_number)
from public.jobs j
where j.project_no is not null
order by j.org_id, j.project_no, j.job_number
on conflict (org_id, project_no) do nothing;

-- 2026-007 Mosquito Riverland Councils, holding the Mosquito Sites layer
do $$
declare
  org uuid;
  p uuid;
begin
  select id into org from public.organisations where name = 'FieldPoint Environmental';
  if org is null then return; end if;
  insert into public.projects (org_id, project_no, name, description)
  values (org, '2026-007', 'Mosquito Riverland Councils',
          'Mosquito larval sites and adult traps for Renmark Paringa, Berri Barmera and Loxton Waikerie councils.')
  on conflict (org_id, project_no) do update set name = excluded.name, description = coalesce(projects.description, excluded.description)
  returning id into p;

  update public.layers set project_id = p where org_id = org and name = 'Mosquito Sites' and project_id is null;

  -- traps as squares, larval sites as circles; still coloured by risk
  update public.layers
     set style = style || '{"shape_by": "type"}'::jsonb,
         fields = (
           select jsonb_agg(case when f ->> 'key' = 'type' then jsonb_set(f, '{options}', (
                    select jsonb_agg(o || jsonb_build_object('shape', case o ->> 'value' when 'Trap' then 'square' else 'circle' end))
                    from jsonb_array_elements(f -> 'options') o)) else f end)
           from jsonb_array_elements(fields) f)
   where org_id = org and name = 'Mosquito Sites';
end $$;

select p.project_no, p.name,
       (select count(*) from public.jobs j where j.org_id = p.org_id and j.project_no = p.project_no) as jobs,
       (select count(*) from public.layers l where l.project_id = p.id) as layers
from public.projects p order by p.project_no;
