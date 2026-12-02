-- 030: project access - a team member can be limited to one or more projects, e.g. a
-- contractor on 2026-007 Mosquito Riverland Councils only. Run after 029.
-- Safe to run more than once.
--
-- members.project_ids / invites.project_ids: null = every project (as now).
-- Someone limited to projects:
--   - sees only those projects, the jobs in them (and those jobs' records, reports
--     and photos), and the site layers and reference layers in them
--   - as an editor, adds and edits sites, visits and photos on those projects'
--     layers - nothing else (no job sheets, client links, imports or lists)
--   - is never an organisation-wide editor or owner, so every existing
--     "editor"/"owner" rule already shuts them out of everything else
--   - can't be an owner (owners always see everything)
-- Layers that aren't in any project are not shown to people limited to projects.

alter table public.members add column if not exists project_ids uuid[];
alter table public.invites add column if not exists project_ids uuid[];

-- My project limit in an organisation (null = none).
create or replace function public.my_project_ids(org uuid)
returns uuid[] language sql stable security definer set search_path = public as $$
  select m.project_ids from public.members m where m.org_id = org and m.user_id = auth.uid();
$$;

-- Role checks: someone limited to projects counts as a viewer organisation-wide.
create or replace function public.has_role(org uuid, min_role public.member_role)
returns boolean language sql stable security definer set search_path = public as $$
  select exists (
    select 1 from public.members m
    where m.org_id = org and m.user_id = auth.uid()
      and case min_role
            when 'viewer' then true
            when 'editor' then m.role in ('owner', 'editor') and m.project_ids is null
            when 'owner'  then m.role = 'owner' and m.project_ids is null
          end
  );
$$;

-- Jobs: viewers may be limited to jobs (as before); anyone may be limited to projects.
create or replace function public.can_see_job(org uuid, job uuid)
returns boolean language sql stable security definer set search_path = public as $$
  select exists (
    select 1 from public.members m
    where m.org_id = org and m.user_id = auth.uid()
      and (m.role <> 'viewer' or m.job_ids is null or job = any (m.job_ids))
      and (m.project_ids is null or exists (
            select 1 from public.jobs j join public.projects p on p.org_id = j.org_id and p.project_no = j.project_no
            where j.id = job and p.id = any (m.project_ids)))
  );
$$;

-- Projects, site layers and reference layers
create or replace function public.can_see_project(org uuid, project uuid)
returns boolean language sql stable security definer set search_path = public as $$
  select exists (
    select 1 from public.members m
    where m.org_id = org and m.user_id = auth.uid()
      and (m.project_ids is null or project = any (m.project_ids))
  );
$$;

create or replace function public.can_see_layer(layer uuid)
returns boolean language sql stable security definer set search_path = public as $$
  select exists (
    select 1 from public.layers l join public.members m on m.org_id = l.org_id and m.user_id = auth.uid()
    where l.id = layer
      and (l.job_id is null or public.can_see_job(l.org_id, l.job_id))
      and (m.project_ids is null or l.project_id = any (m.project_ids))
  );
$$;

-- Add and change sites, visits and photos: organisation editors on every layer;
-- editors limited to projects on those projects' layers.
create or replace function public.can_edit_layer(layer uuid)
returns boolean language sql stable security definer set search_path = public as $$
  select exists (
    select 1 from public.layers l join public.members m on m.org_id = l.org_id and m.user_id = auth.uid()
    where l.id = layer and m.role in ('owner', 'editor')
      and (m.project_ids is null or l.project_id = any (m.project_ids))
  );
$$;

create or replace function public.can_edit_site(site uuid)
returns boolean language sql stable security definer set search_path = public as $$
  select exists (select 1 from public.layer_features f where f.id = site and public.can_edit_layer(f.layer_id));
$$;

create or replace function public.can_see_ref_layer(org uuid, project uuid)
returns boolean language sql stable security definer set search_path = public as $$
  select exists (
    select 1 from public.members m
    where m.org_id = org and m.user_id = auth.uid()
      and (m.project_ids is null or project = any (m.project_ids))
  );
$$;

drop policy if exists projects_read on public.projects;
create policy projects_read on public.projects for select using (public.can_see_project(org_id, id));

drop policy if exists reference_layers_read on public.reference_layers;
create policy reference_layers_read on public.reference_layers for select using (public.can_see_ref_layer(org_id, project_id));
drop policy if exists reference_features_read on public.reference_features;
create policy reference_features_read on public.reference_features for select
  using (exists (select 1 from public.reference_layers l where l.id = layer_id and public.can_see_ref_layer(l.org_id, l.project_id)));

drop policy if exists layer_features_add on public.layer_features;
drop policy if exists layer_features_change on public.layer_features;
create policy layer_features_add on public.layer_features for insert with check (public.can_edit_layer(layer_id));
create policy layer_features_change on public.layer_features for update using (public.can_edit_layer(layer_id)) with check (public.can_edit_layer(layer_id));

drop policy if exists layer_visits_add on public.layer_visits;
drop policy if exists layer_visits_change on public.layer_visits;
create policy layer_visits_add on public.layer_visits for insert with check (public.can_edit_layer(layer_id));
create policy layer_visits_change on public.layer_visits for update using (public.can_edit_layer(layer_id)) with check (public.can_edit_layer(layer_id));

drop policy if exists layer_photos_add on public.layer_photos;
drop policy if exists layer_photos_change on public.layer_photos;
drop policy if exists layer_photos_remove on public.layer_photos;
create policy layer_photos_add on public.layer_photos for insert with check (public.can_edit_site(feature_id));
create policy layer_photos_change on public.layer_photos for update using (public.can_edit_site(feature_id)) with check (public.can_edit_site(feature_id));
create policy layer_photos_remove on public.layer_photos for delete using (public.can_edit_site(feature_id));

-- Issued maps register: people limited to projects see only those projects' maps.
drop policy if exists map_issues_read on public.map_issues;
create policy map_issues_read on public.map_issues for select using (
  public.has_role(org_id, 'viewer')
  and (public.my_project_ids(org_id) is null
       or exists (select 1 from public.projects p where p.org_id = map_issues.org_id and p.project_no = map_issues.project_no
                  and p.id = any (public.my_project_ids(map_issues.org_id)))));

-- ---------------------------------------------------------------------------
-- Files. Everyone else as before; someone limited to projects may read and add
-- only site photos (<org>/sites/<site>/...) on their projects' layers, files of
-- their projects' daily records, and map PDFs they issued themselves.
-- ---------------------------------------------------------------------------

create or replace function public.can_use_file(bucket text, path text, writing boolean)
returns boolean language plpgsql stable security definer set search_path = public as $$
declare
  parts text[] := string_to_array(path, '/');
  org uuid;
  lim uuid[];
  site uuid;
begin
  begin
    org := parts[1]::uuid;
  exception when others then
    return false;
  end;
  if not public.has_role(org, 'viewer') then return false; end if;
  lim := public.my_project_ids(org);
  if lim is null then
    -- not limited: the rules from 001 / 020
    if bucket = 'maps' then return true; end if; -- 020: anyone in the organisation can print and read maps
    return case when writing then public.has_role(org, 'editor') else true end;
  end if;
  if bucket = 'maps' then
    return writing or exists (select 1 from public.map_issues mi where mi.org_id = org and mi.pdf_path = path and mi.issued_by = auth.uid());
  end if;
  if parts[2] = 'sites' and array_length(parts, 1) >= 4 then
    begin
      site := parts[3]::uuid;
    exception when others then
      return false;
    end;
    return case when writing then public.can_edit_site(site)
                else exists (select 1 from public.layer_features f where f.id = site and public.can_see_layer(f.layer_id)) end;
  end if;
  -- daily record files (<org>/<record id>/...): read only, if the record's job is in their projects
  if not writing and array_length(parts, 1) >= 3 then
    begin
      return exists (select 1 from public.daily_records d where d.id = parts[2]::uuid and public.can_see_job(d.org_id, d.job_id));
    exception when others then
      return false;
    end;
  end if;
  return false;
end $$;

drop policy if exists attachments_files_read on storage.objects;
drop policy if exists attachments_files_write on storage.objects;
drop policy if exists attachments_files_delete on storage.objects;
create policy attachments_files_read on storage.objects for select using (bucket_id = 'attachments' and public.can_use_file('attachments', name, false));
create policy attachments_files_write on storage.objects for insert with check (bucket_id = 'attachments' and public.can_use_file('attachments', name, true));
create policy attachments_files_delete on storage.objects for delete using (bucket_id = 'attachments' and public.can_use_file('attachments', name, true));

drop policy if exists maps_files_read on storage.objects;
drop policy if exists maps_files_write on storage.objects;
create policy maps_files_read on storage.objects for select using (bucket_id = 'maps' and public.can_use_file('maps', name, false));
create policy maps_files_write on storage.objects for insert with check (bucket_id = 'maps' and public.can_use_file('maps', name, true));
-- (maps_files_delete from 020 stays: owners only)

-- ---------------------------------------------------------------------------
-- The team: owners can't be limited; invites carry the limit across
-- ---------------------------------------------------------------------------

create or replace function public.guard_members()
returns trigger language plpgsql as $$
declare
  org uuid := coalesce(old.org_id, new.org_id);
begin
  if tg_op = 'UPDATE' and new.role <> 'viewer' then
    new.job_ids := null; -- job limits are for viewers only
  end if;
  if tg_op = 'UPDATE' and new.role = 'owner' then
    new.project_ids := null; -- owners see everything
  end if;
  if tg_op = 'UPDATE' and new.project_ids = '{}' then
    new.project_ids := null;
  end if;
  if old.role = 'owner' and (tg_op = 'DELETE' or new.role <> 'owner')
     and exists (select 1 from public.organisations where id = org)
     and not exists (select 1 from public.members where org_id = org and role = 'owner' and user_id <> old.user_id) then
    raise exception 'An organisation needs at least one owner. Make someone else an owner first.';
  end if;
  return case when tg_op = 'DELETE' then old else new end;
end $$;

create or replace function public.accept_invites()
returns trigger language plpgsql security definer set search_path = public as $$
begin
  insert into public.members (org_id, user_id, role, job_ids, project_ids)
    select i.org_id, new.id, i.role, i.job_ids, case when i.role = 'owner' then null else i.project_ids end
    from public.invites i
    where lower(i.email) = lower(new.email)
  on conflict (org_id, user_id) do nothing;
  delete from public.invites where lower(email) = lower(new.email);
  return new;
end $$;

drop function if exists public.team_members(uuid);
create function public.team_members(org uuid)
returns table (user_id uuid, email text, role public.member_role, job_ids uuid[], project_ids uuid[], joined timestamptz,
               last_sign_in timestamptz, accepted boolean)
language plpgsql stable security definer set search_path = public as $$
begin
  if not public.has_role(org, 'owner') then
    raise exception 'Only owners can see the team list';
  end if;
  return query
    select m.user_id, u.email::text, m.role, m.job_ids, m.project_ids, m.created_at, u.last_sign_in_at,
           (u.email_confirmed_at is not null or u.last_sign_in_at is not null)
    from public.members m join auth.users u on u.id = m.user_id
    where m.org_id = org
    order by m.role, lower(u.email);
end $$;
revoke all on function public.team_members(uuid) from public, anon;
grant execute on function public.team_members(uuid) to authenticated;
