-- 016: shared client maps. Safe to run more than once.
--
-- An owner or editor picks some jobs (and optionally a date range and layers)
-- and gets a private link such as https://ecosync.fieldpointenvironmental.com.au/map/<token>.
-- Anyone with the link sees a read-only map of just those records: no sign-in,
-- nothing from other jobs, no photos, and notes only if the sharer allows it.
-- Links can be turned off at any time and can be given an expiry date.
--
-- How it stays safe:
--   * the token is 24 random characters (144 bits) made by the database, never
--     chosen by a person, and it can't be changed afterwards;
--   * the public can't read shared_maps or any spray table; the only door is
--     shared_map(token), which returns the records the link allows and nothing
--     else (same organisation, chosen jobs, chosen dates and layers, not deleted).

create table if not exists public.shared_maps (
  id             uuid primary key default gen_random_uuid(),
  org_id         uuid not null references public.organisations(id) on delete cascade,
  token          text not null unique,
  title          text not null check (length(trim(title)) between 1 and 120),
  message        text check (length(message) <= 1000),
  job_ids        uuid[] not null check (cardinality(job_ids) between 1 and 200),
  from_at        timestamptz,          -- null = from the start
  to_at          timestamptz,          -- null = keeps showing new records as they come in
  layers         text[] not null default '{points,lines,polygons}'
                 check (cardinality(layers) > 0 and layers <@ array['points', 'lines', 'polygons', 'tracks']),
  show_notes     boolean not null default false,
  allow_download boolean not null default false,
  expires_at     timestamptz,
  revoked_at     timestamptz,
  view_count     integer not null default 0,
  last_viewed_at timestamptz,
  created_by     uuid,
  created_at     timestamptz not null default now()
);

-- The database makes the token; nobody can pick or change it, or move a link
-- to another organisation. Jobs must belong to the link's organisation.
create or replace function public.guard_shared_maps()
returns trigger language plpgsql set search_path = public, extensions as $$
begin
  if tg_op = 'INSERT' then
    new.token := translate(encode(gen_random_bytes(18), 'base64'), '+/', '-_');
    new.created_by := auth.uid();
    new.created_at := now();
    new.view_count := 0;
    new.last_viewed_at := null;
  else
    new.token := old.token;
    new.org_id := old.org_id;
    new.created_by := old.created_by;
    new.created_at := old.created_at;
  end if;
  if (tg_op = 'INSERT' or new.job_ids is distinct from old.job_ids)
     and exists (select 1 from unnest(new.job_ids) x
                 where not exists (select 1 from public.jobs j where j.id = x and j.org_id = new.org_id)) then
    raise exception 'Pick jobs from your own organisation';
  end if;
  return new;
end $$;

drop trigger if exists guard_shared_maps on public.shared_maps;
create trigger guard_shared_maps before insert or update on public.shared_maps
  for each row execute function public.guard_shared_maps();

alter table public.shared_maps enable row level security;
drop policy if exists shared_maps_read on public.shared_maps;
drop policy if exists shared_maps_write on public.shared_maps;
create policy shared_maps_read on public.shared_maps for select using (public.has_role(org_id, 'editor'));
create policy shared_maps_write on public.shared_maps for all
  using (public.has_role(org_id, 'editor')) with check (public.has_role(org_id, 'editor'));
grant select, insert, update, delete on public.shared_maps to authenticated;
revoke all on public.shared_maps from anon;

-- The records one link allows (internal; not callable from outside).
create or replace function public.shared_records(s public.shared_maps)
returns table (layer text, id uuid, job_id uuid, species_id uuid, method_id uuid,
               treated_at timestamptz, accuracy_m numeric, quantity numeric, notes text, geom geometry)
language sql stable security definer set search_path = public, extensions as $$
  select 'points', t.id, t.job_id, t.species_id, t.method_id, t.treated_at, t.accuracy_m, t.quantity, t.notes, t.geom::geometry
  from public.treatment_points t
  where 'points' = any (s.layers) and t.org_id = s.org_id and t.deleted_at is null and t.job_id = any (s.job_ids)
    and (s.from_at is null or t.treated_at >= s.from_at) and (s.to_at is null or t.treated_at < s.to_at)
  union all
  select 'lines', t.id, t.job_id, t.species_id, t.method_id, t.treated_at, t.accuracy_m, t.quantity, t.notes, t.geom::geometry
  from public.treatment_lines t
  where 'lines' = any (s.layers) and t.org_id = s.org_id and t.deleted_at is null and t.job_id = any (s.job_ids)
    and (s.from_at is null or t.treated_at >= s.from_at) and (s.to_at is null or t.treated_at < s.to_at)
  union all
  select 'polygons', t.id, t.job_id, t.species_id, t.method_id, t.treated_at, t.accuracy_m, t.quantity, t.notes, t.geom::geometry
  from public.treatment_areas t
  where 'polygons' = any (s.layers) and t.org_id = s.org_id and t.deleted_at is null and t.job_id = any (s.job_ids)
    and (s.from_at is null or t.treated_at >= s.from_at) and (s.to_at is null or t.treated_at < s.to_at)
  union all
  select 'tracks', t.id, t.job_id, null, null, t.started_at, null, null, null, t.geom::geometry
  from public.tracks t
  where 'tracks' = any (s.layers) and t.org_id = s.org_id and t.job_id = any (s.job_ids)
    and (s.from_at is null or t.started_at >= s.from_at) and (s.to_at is null or t.started_at < s.to_at)
$$;
revoke all on function public.shared_records(public.shared_maps) from public, anon, authenticated;

-- The one public door: everything a shared map page needs, for a valid link.
create or replace function public.shared_map(t text)
returns json language plpgsql security definer set search_path = public, extensions as $$
declare
  s public.shared_maps;
  out json;
begin
  select * into s from public.shared_maps where token = t;
  if not found or s.revoked_at is not null or (s.expires_at is not null and s.expires_at <= now()) then
    raise exception 'This map link has expired or been turned off. Ask whoever sent it for a new one.'
      using errcode = 'P0002';
  end if;
  update public.shared_maps set view_count = view_count + 1, last_viewed_at = now() where id = s.id;

  with r as (select * from public.shared_records(s)),
  f as (
    select r.layer, r.treated_at, json_build_object(
      'type', 'Feature',
      'geometry', st_asgeojson(r.geom, 7)::json,
      'properties', json_strip_nulls(json_build_object(
        'id', r.id,
        'Job_Number', j.job_number,
        'weed_species', sp.name,
        'control_type', m.name,
        'treatment_time', (extract(epoch from r.treated_at) * 1000)::bigint,
        'gps_accuracy_m', r.accuracy_m,
        'quantity', r.quantity,
        'notes', case when s.show_notes then nullif(trim(r.notes), '') end))) as feature
    from r
    left join public.jobs j on j.id = r.job_id
    left join public.species sp on sp.id = r.species_id
    left join public.control_methods m on m.id = r.method_id
  ),
  used_species as (select distinct species_id as id from r where species_id is not null),
  used_methods as (
    select method_id as id from r where method_id is not null
    union select default_method_id from public.species where id in (select id from used_species) and default_method_id is not null
  )
  select json_build_object(
    'title', s.title,
    'message', s.message,
    'from', s.from_at,
    'to', s.to_at,
    'show_notes', s.show_notes,
    'allow_download', s.allow_download,
    'generated_at', now(),
    'org', (select json_build_object('name', o.name, 'logo_path', o.logo_path) from public.organisations o where o.id = s.org_id),
    'jobs', (select coalesce(json_agg(json_build_object('job_number', j.job_number, 'title', j.title, 'address', j.property_address)
                                      order by j.job_number), '[]')
             from public.jobs j where j.org_id = s.org_id and j.id = any (s.job_ids)),
    'species', (select coalesce(json_agg(json_build_object('id', x.id, 'name', x.name, 'colour', x.colour,
                                                           'default_method_id', x.default_method_id) order by x.name), '[]')
                from public.species x where x.id in (select id from used_species)),
    'methods', (select coalesce(json_agg(json_build_object('id', x.id, 'name', x.name)), '[]')
                from public.control_methods x where x.id in (select id from used_methods)),
    'overrides', (select coalesce(json_agg(json_build_object('species_id', x.species_id, 'method_id', x.method_id, 'colour', x.colour)), '[]')
                  from public.species_method_colours x
                  where x.species_id in (select id from used_species) and x.method_id in (select id from used_methods)),
    'features', json_build_object(
      'points',   (select coalesce(json_agg(feature order by treated_at), '[]') from f where layer = 'points'),
      'lines',    (select coalesce(json_agg(feature order by treated_at), '[]') from f where layer = 'lines'),
      'polygons', (select coalesce(json_agg(feature order by treated_at), '[]') from f where layer = 'polygons'),
      'tracks',   (select coalesce(json_agg(feature order by treated_at), '[]') from f where layer = 'tracks'))
  ) into out;
  return out;
end $$;
revoke all on function public.shared_map(text) from public;
grant execute on function public.shared_map(text) to anon, authenticated;
