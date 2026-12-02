-- 027: site layers - EcoSync as a field GIS for any dataset, not just EcoSyncField.
--
--   products         treatment products (e.g. ProLink XR Briquets) with their unit,
--                    APVMA number and label rate notes
--   layers           a layer of sites with its own fields: text, number, date,
--                    pick lists (with colours), photos, product treatments
--   layer_features   the sites: location + the site's own fields (attrs)
--   layer_visits     every visit to a site: when, the visit fields, treatments
--   layer_photos     photos of a site or a visit (files in the 'attachments' bucket,
--                    under <org_id>/sites/<site id>/...)
--   layer_sites      view: each site with its latest visit, for the map
--
-- Then the Mosquito Sites layer and the three mosquito products are set up for
-- FieldPoint Environmental. 028_mosquito_import.sql loads the sites.
-- Viewers see, editors add and change, owners change a layer's fields.
-- Nothing is deleted from the map: sites are retired and visits hidden, so the
-- history stays. Safe to run more than once.

-- ---------------------------------------------------------------------------
-- Tables
-- ---------------------------------------------------------------------------

create table if not exists public.products (
  id                uuid primary key default gen_random_uuid(),
  org_id            uuid not null references public.organisations(id) on delete cascade,
  name              text not null,
  category          text,                     -- e.g. mosquito; a layer's treatment field lists its category
  unit              text not null check (unit in ('count', 'g', 'kg', 'mL', 'L')),
  active_ingredient text,
  apvma_number      text,
  rate_notes        text,
  active            boolean not null default true,
  sort              integer not null default 0,
  created_at        timestamptz not null default now(),
  unique (org_id, name)
);

create table if not exists public.layers (
  id             uuid primary key default gen_random_uuid(),
  org_id         uuid not null references public.organisations(id) on delete cascade,
  name           text not null,
  geometry_type  text not null default 'point' check (geometry_type in ('point', 'line', 'polygon')),
  description    text,
  -- field definitions, see the note at the end of this file
  fields         jsonb not null default '[]'::jsonb,
  visit_fields   jsonb not null default '[]'::jsonb,
  label_field    text,                        -- shown as the site's name (e.g. 'site')
  style          jsonb not null default '{}'::jsonb,   -- {"colour_by": "risk"}
  job_id         uuid references public.jobs(id) on delete set null,
  active         boolean not null default true,
  sort           integer not null default 0,
  created_at     timestamptz not null default now(),
  updated_at     timestamptz not null default now(),
  unique (org_id, name)
);

create table if not exists public.layer_features (
  id          uuid primary key default gen_random_uuid(),
  org_id      uuid not null references public.organisations(id) on delete cascade,
  layer_id    uuid not null references public.layers(id) on delete cascade,
  geom        geometry(Geometry, 4326) not null,
  gnss_geom   geometry(Point, 4326),          -- where a GNSS receiver put it, if it was recorded
  attrs       jsonb not null default '{}'::jsonb,
  source      text not null default 'app',    -- app | arcgis
  source_ref  text,                           -- e.g. the ArcGIS GlobalID, so a re-import updates
  created_at  timestamptz not null default now(),
  created_by  text,
  updated_at  timestamptz not null default now(),
  updated_by  text,
  retired_at  timestamptz,                    -- off the map, kept for the record
  retired_why text
);
create unique index if not exists layer_features_ref on public.layer_features (layer_id, source_ref) where source_ref is not null;
create index if not exists layer_features_layer on public.layer_features (layer_id);
create index if not exists layer_features_geom on public.layer_features using gist (geom);

create table if not exists public.layer_visits (
  id          uuid primary key default gen_random_uuid(),
  org_id      uuid not null references public.organisations(id) on delete cascade,
  layer_id    uuid not null references public.layers(id) on delete cascade,
  feature_id  uuid not null references public.layer_features(id) on delete cascade,
  visited_at  timestamptz,                     -- null: imported with no date at all
  date_approx boolean not null default false, -- imported: the date is the last edit, not a recorded visit time
  attrs       jsonb not null default '{}'::jsonb,
  -- [{"product_id": "...", "product": "ProLink XR Briquets", "amount": 3, "unit": "count"}]
  -- amount null = used but the amount wasn't recorded
  treatments  jsonb not null default '[]'::jsonb,
  source      text not null default 'app',
  source_ref  text,
  created_at  timestamptz not null default now(),
  created_by  text,
  updated_at  timestamptz not null default now(),
  updated_by  text,
  deleted_at  timestamptz
);
create unique index if not exists layer_visits_ref on public.layer_visits (feature_id, source_ref) where source_ref is not null;
create index if not exists layer_visits_feature on public.layer_visits (feature_id, visited_at desc);
alter table public.layer_visits alter column visited_at drop not null;

create table if not exists public.layer_photos (
  id           uuid primary key default gen_random_uuid(),
  org_id       uuid not null references public.organisations(id) on delete cascade,
  feature_id   uuid not null references public.layer_features(id) on delete cascade,
  visit_id     uuid references public.layer_visits(id) on delete set null,
  storage_path text not null,                -- 'attachments' bucket: <org_id>/sites/<feature_id>/<file>
  name         text not null,
  content_type text,
  size_bytes   bigint,
  caption      text,
  created_at   timestamptz not null default now(),
  created_by   text
);
create index if not exists layer_photos_feature on public.layer_photos (feature_id);

-- ---------------------------------------------------------------------------
-- Who changed what: the signed-in person's email, set by the database
-- ---------------------------------------------------------------------------

create or replace function public.stamp_site_edit()
returns trigger language plpgsql as $$
declare who text := nullif(coalesce(auth.jwt() ->> 'email', ''), '');
begin
  if tg_op = 'INSERT' then
    new.created_by := coalesce(new.created_by, who);
    new.updated_by := coalesce(new.updated_by, new.created_by);
  else
    new.updated_at := now();
    new.updated_by := coalesce(who, new.updated_by);
    new.created_at := old.created_at;
    new.created_by := old.created_by;
  end if;
  return new;
end $$;

create or replace function public.stamp_photo()
returns trigger language plpgsql as $$
begin
  new.created_by := coalesce(new.created_by, nullif(coalesce(auth.jwt() ->> 'email', ''), ''));
  return new;
end $$;

drop trigger if exists layer_features_stamp on public.layer_features;
create trigger layer_features_stamp before insert or update on public.layer_features
  for each row execute function public.stamp_site_edit();
drop trigger if exists layer_visits_stamp on public.layer_visits;
create trigger layer_visits_stamp before insert or update on public.layer_visits
  for each row execute function public.stamp_site_edit();
drop trigger if exists layer_photos_stamp on public.layer_photos;
create trigger layer_photos_stamp before insert on public.layer_photos
  for each row execute function public.stamp_photo();
drop trigger if exists layers_touch on public.layers;
create trigger layers_touch before update on public.layers
  for each row execute function public.touch_updated_at();

-- A visit or photo must belong to a site of the same organisation and layer.
create or replace function public.check_site_child()
returns trigger language plpgsql as $$
declare f record;
begin
  select org_id, layer_id into f from public.layer_features where id = new.feature_id;
  if f is null or f.org_id <> new.org_id then raise exception 'That site is not in your organisation'; end if;
  if tg_table_name = 'layer_visits' and f.layer_id <> new.layer_id then raise exception 'That site is on another layer'; end if;
  return new;
end $$;
drop trigger if exists layer_visits_check on public.layer_visits;
create trigger layer_visits_check before insert or update on public.layer_visits
  for each row execute function public.check_site_child();
drop trigger if exists layer_photos_check on public.layer_photos;
create trigger layer_photos_check before insert or update on public.layer_photos
  for each row execute function public.check_site_child();

-- ---------------------------------------------------------------------------
-- Row-level security
-- ---------------------------------------------------------------------------

alter table public.products enable row level security;
alter table public.layers enable row level security;
alter table public.layer_features enable row level security;
alter table public.layer_visits enable row level security;
alter table public.layer_photos enable row level security;

-- A viewer limited to some jobs sees a layer only if it's on one of them (or on no job).
create or replace function public.can_see_layer(layer uuid)
returns boolean language sql stable security definer set search_path = public as $$
  select exists (
    select 1 from public.layers l
    where l.id = layer and public.has_role(l.org_id, 'viewer')
      and (l.job_id is null or public.can_see_job(l.org_id, l.job_id))
  );
$$;

do $$
declare t text;
begin
  foreach t in array array['products', 'layers', 'layer_features', 'layer_visits', 'layer_photos'] loop
    execute format('drop policy if exists %I on public.%I', t || '_read', t);
    execute format('drop policy if exists %I on public.%I', t || '_add', t);
    execute format('drop policy if exists %I on public.%I', t || '_change', t);
    execute format('drop policy if exists %I on public.%I', t || '_remove', t);
  end loop;
end $$;

create policy products_read on public.products for select using (public.has_role(org_id, 'viewer'));
create policy products_add on public.products for insert with check (public.has_role(org_id, 'editor'));
create policy products_change on public.products for update using (public.has_role(org_id, 'editor')) with check (public.has_role(org_id, 'editor'));

create policy layers_read on public.layers for select using (public.can_see_layer(id));
create policy layers_add on public.layers for insert with check (public.has_role(org_id, 'owner'));
create policy layers_change on public.layers for update using (public.has_role(org_id, 'owner')) with check (public.has_role(org_id, 'owner'));
create policy layers_remove on public.layers for delete using (public.has_role(org_id, 'owner'));

create policy layer_features_read on public.layer_features for select using (public.can_see_layer(layer_id));
create policy layer_features_add on public.layer_features for insert with check (public.has_role(org_id, 'editor'));
create policy layer_features_change on public.layer_features for update using (public.has_role(org_id, 'editor')) with check (public.has_role(org_id, 'editor'));

create policy layer_visits_read on public.layer_visits for select using (public.can_see_layer(layer_id));
create policy layer_visits_add on public.layer_visits for insert with check (public.has_role(org_id, 'editor'));
create policy layer_visits_change on public.layer_visits for update using (public.has_role(org_id, 'editor')) with check (public.has_role(org_id, 'editor'));

create policy layer_photos_read on public.layer_photos for select
  using (exists (select 1 from public.layer_features f where f.id = feature_id and public.can_see_layer(f.layer_id)));
create policy layer_photos_add on public.layer_photos for insert with check (public.has_role(org_id, 'editor'));
create policy layer_photos_change on public.layer_photos for update using (public.has_role(org_id, 'editor')) with check (public.has_role(org_id, 'editor'));
create policy layer_photos_remove on public.layer_photos for delete using (public.has_role(org_id, 'editor'));

grant select, insert, update on public.products, public.layers, public.layer_features, public.layer_visits, public.layer_photos to authenticated;
grant delete on public.layers, public.layer_photos to authenticated;

-- ---------------------------------------------------------------------------
-- What the map reads: each site with its latest visit
-- ---------------------------------------------------------------------------

create or replace view public.layer_sites with (security_invoker = true) as
select f.id, f.org_id, f.layer_id, f.attrs, f.source, f.source_ref,
       f.created_at, f.created_by, f.updated_at, f.updated_by,
       st_asgeojson(f.geom, 7)::json as geometry,
       st_asgeojson(f.gnss_geom, 7)::json as gnss,
       v.id as last_visit_id, v.visited_at as last_visited_at, v.date_approx as last_date_approx,
       coalesce(v.attrs, '{}'::jsonb) as last_attrs, coalesce(v.treatments, '[]'::jsonb) as last_treatments,
       v.updated_by as last_by,
       (select count(*) from public.layer_visits x where x.feature_id = f.id and x.deleted_at is null) as visit_count,
       (select count(*) from public.layer_photos p where p.feature_id = f.id) as photo_count
from public.layer_features f
left join lateral (
  select * from public.layer_visits x
  where x.feature_id = f.id and x.deleted_at is null
  order by x.visited_at desc nulls last, x.created_at desc
  limit 1
) v on true
where f.retired_at is null;
grant select on public.layer_sites to authenticated;

-- A site's location as GeoJSON-in, so the app can send {"type":"Point",...}
create or replace function public.site_geom(g json)
returns geometry language sql immutable as $$ select st_setsrid(st_geomfromgeojson(g::text), 4326) $$;

-- Add or move a site. Returns its id. (security invoker: the row policies decide.)
create or replace function public.save_site(p_layer uuid, p_site uuid, p_geometry json, p_attrs jsonb)
returns uuid language plpgsql as $$
declare
  org uuid;
  out_id uuid;
begin
  select l.org_id into org from public.layers l where l.id = p_layer;
  if org is null then raise exception 'Layer not found'; end if;
  if p_site is null then
    insert into public.layer_features (org_id, layer_id, geom, attrs)
    values (org, p_layer, public.site_geom(p_geometry), coalesce(p_attrs, '{}'::jsonb))
    returning id into out_id;
  else
    update public.layer_features f
       set geom = coalesce(public.site_geom(p_geometry), f.geom),
           attrs = coalesce(p_attrs, f.attrs)
     where f.id = p_site and f.layer_id = p_layer
    returning f.id into out_id;
    if out_id is null then raise exception 'Not saved: the site was not found or your role does not allow editing'; end if;
  end if;
  return out_id;
end $$;
grant execute on function public.save_site(uuid, uuid, json, jsonb) to authenticated;

-- ---------------------------------------------------------------------------
-- FieldPoint Environmental: mosquito products and the Mosquito Sites layer
-- ---------------------------------------------------------------------------

do $$
declare
  org uuid;
  job uuid;
begin
  select id into org from public.organisations where name = 'FieldPoint Environmental';
  if org is null then raise notice 'FieldPoint Environmental not found: mosquito layer not set up'; return; end if;
  select id into job from public.jobs where org_id = org and job_number = '2026-007';

  insert into public.products (org_id, name, category, unit, active_ingredient, apvma_number, rate_notes, sort) values
    (org, 'ProLink XR Briquets', 'mosquito', 'count', '(S)-methoprene 18 g/kg', null,
     '1 briquet per 20 m² (standard); 1 per 10 m² if deep or larval counts are high. Rainwater tanks: 1 per 5,000 L, re-treat every 6-12 months.', 1),
    (org, 'ProLink Pellets', 'mosquito', 'g', '(S)-methoprene 40 g/kg', '58064',
     '3 kg/ha: temporary water, shallow (<30 cm), clean, low larval counts. 4 kg/ha: permanent or deep water, rich in organic matter, high counts, or Culex sitiens. Small areas: 1 pellet per L or m² (3 months), 3 per L or m² (6 months). Not in areas grazed by livestock.', 2),
    (org, 'ProLink ProSand', 'mosquito', 'g', '(S)-methoprene 4 g/kg', '58061', 'Use as directed on the product label.', 3)
  on conflict (org_id, name) do update
    set category = excluded.category, unit = excluded.unit, active_ingredient = excluded.active_ingredient,
        apvma_number = excluded.apvma_number, rate_notes = excluded.rate_notes, sort = excluded.sort;

  insert into public.layers (org_id, name, geometry_type, description, label_field, style, job_id, fields, visit_fields)
  values (org, 'Mosquito Sites', 'point',
    'Larval sites and adult traps for the Riverland councils (Renmark Paringa, Berri Barmera, Loxton Waikerie).',
    'site', '{"colour_by": "risk"}'::jsonb, job,
    $f$[
      {"key": "site", "label": "Site", "type": "text", "required": true},
      {"key": "lga", "label": "Council", "type": "choice", "required": true, "options": [
        {"value": "RPC", "label": "Renmark Paringa Council", "colour": "#42A5F5"},
        {"value": "BBC", "label": "Berri Barmera Council", "colour": "#AB47BC"},
        {"value": "LWC", "label": "Loxton Waikerie Council", "colour": "#26A69A"}]},
      {"key": "type", "label": "Type", "type": "choice", "options": [
        {"value": "Larvae", "label": "Larval site", "colour": "#29B6F6"},
        {"value": "Trap", "label": "Adult trap", "colour": "#FFA726"}]},
      {"key": "description", "label": "Description", "type": "longtext"}
    ]$f$::jsonb,
    $v$[
      {"key": "activity", "label": "Activity", "type": "choice", "options": [
        {"value": "Active", "label": "Active", "colour": "#EF5350"},
        {"value": "Not Active", "label": "Not active", "colour": "#9E9E9E"}]},
      {"key": "water", "label": "Water present", "type": "choice", "options": [
        {"value": "Yes", "label": "Yes", "colour": "#29B6F6"},
        {"value": "No", "label": "No", "colour": "#BCAAA4"}]},
      {"key": "risk", "label": "Risk", "type": "choice", "options": [
        {"value": "Low", "label": "Low", "colour": "#66BB6A"},
        {"value": "Medium", "label": "Medium", "colour": "#FFCA28"},
        {"value": "High", "label": "High", "colour": "#EF5350"}]},
      {"key": "mosquito_count", "label": "Mosquito count", "type": "integer", "min": 0},
      {"key": "treatments", "label": "Treatment", "type": "treatments", "category": "mosquito"},
      {"key": "comment", "label": "Comment", "type": "longtext"},
      {"key": "photos", "label": "Photos", "type": "photos"}
    ]$v$::jsonb)
  on conflict (org_id, name) do update
    set description = excluded.description, label_field = excluded.label_field,
        fields = excluded.fields, visit_fields = excluded.visit_fields,
        job_id = coalesce(layers.job_id, excluded.job_id),
        style = case when layers.style = '{}'::jsonb then excluded.style else layers.style end;
end $$;

-- Field definitions (layers.fields and layers.visit_fields), one object per field:
--   key       name in attrs (letters, numbers, _)
--   label     what people see
--   type      text | longtext | number | integer | date | datetime | choice |
--             treatments (products of "category", with amounts) | photos
--   required  true = must be filled in
--   options   for choice: [{value, label, colour}]
--   min, max, unit   for numbers
