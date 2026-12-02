-- EcoSync Data Platform - client map links for site layers, e.g. one per council (run after 030).
-- SQL Editor > New query > paste all of this > Run. Safe to run again.
--
-- A client map link can now show a site layer (such as Mosquito Sites), optionally
-- only the sites with certain values in one field (Council = RPC), instead of or as
-- well as spray records on jobs. The link's dates limit which visits it shows (and
-- so each site's "latest visit"); with no dates, all visits.
--
-- What a council sees: the sites (not retired), their fields, each site's latest
-- visit and, if "visit history" is on, every visit in the dates. Not shown: who
-- recorded anything (staff emails), photos, retired sites, hidden visits, and the
-- long-text fields (comments, descriptions) unless the link's "Show notes" is on.
--
-- shared_map() is the same as in 025_share_intro.sql, with 'sites' added.

alter table public.shared_maps add column if not exists site_layer_id uuid references public.layers(id) on delete cascade;
alter table public.shared_maps add column if not exists site_field text;
alter table public.shared_maps add column if not exists site_values text[];
alter table public.shared_maps add column if not exists show_history boolean not null default true;

-- Jobs are optional now, as long as there's a site layer.
alter table public.shared_maps drop constraint if exists shared_maps_job_ids_check;
alter table public.shared_maps add constraint shared_maps_job_ids_check
  check (cardinality(job_ids) <= 200 and (cardinality(job_ids) >= 1 or site_layer_id is not null));
alter table public.shared_maps drop constraint if exists shared_maps_site_filter_check;
alter table public.shared_maps add constraint shared_maps_site_filter_check
  check ((site_field is null or site_field ~ '^[a-z0-9_]{1,60}$')
         and (site_field is null) = (site_values is null)
         and (site_values is null or cardinality(site_values) between 1 and 50));

-- As 016, and the site layer must be the link's own organisation's too.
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
  if new.site_layer_id is not null
     and not exists (select 1 from public.layers l where l.id = new.site_layer_id and l.org_id = new.org_id) then
    raise exception 'Pick a layer from your own organisation';
  end if;
  return new;
end $$;

-- The sites a link shows, with their latest visit in the link's dates (internal).
create or replace function public.shared_sites(s public.shared_maps)
returns json language sql stable security definer set search_path = public, extensions as $$
  with l as (
    select l.*,
           -- long-text fields (comments, descriptions) are left out unless the link shows notes
           case when s.show_notes then '{}'::text[] else
             (select coalesce(array_agg(f->>'key'), '{}') from jsonb_array_elements(l.fields) f where f->>'type' = 'longtext') end as hide_site,
           case when s.show_notes then '{}'::text[] else
             (select coalesce(array_agg(f->>'key'), '{}') from jsonb_array_elements(l.visit_fields) f where f->>'type' = 'longtext') end as hide_visit
    from public.layers l where l.id = s.site_layer_id and l.org_id = s.org_id
  ),
  sites as (
    select f.* from public.layer_features f, l
    where f.layer_id = l.id and f.org_id = s.org_id and f.retired_at is null
      and (s.site_field is null or f.attrs->>s.site_field = any (s.site_values))
  ),
  visits as (
    select v.* from public.layer_visits v join sites f on f.id = v.feature_id
    where v.deleted_at is null
      and (s.from_at is null or v.visited_at >= s.from_at)
      and (s.to_at is null or v.visited_at < s.to_at)
  )
  select json_build_object(
    'layer', (select json_build_object('id', l.id, 'name', l.name, 'geometry_type', l.geometry_type,
                                       'fields', (select coalesce(jsonb_agg(f), '[]') from jsonb_array_elements(l.fields) f where not (f->>'key' = any (l.hide_site)) and f->>'type' <> 'photos'),
                                       'visit_fields', (select coalesce(jsonb_agg(f), '[]') from jsonb_array_elements(l.visit_fields) f where not (f->>'key' = any (l.hide_visit)) and f->>'type' <> 'photos'),
                                       'label_field', l.label_field, 'style', l.style) from l),
    'filter', case when s.site_field is null then null else json_build_object('field', s.site_field, 'values', s.site_values) end,
    'features', (
      select coalesce(json_agg(json_build_object(
        'id', f.id,
        'attrs', f.attrs - (select hide_site from l),
        'geometry', st_asgeojson(f.geom, 7)::json,
        'last_visit_id', lv.id, 'last_visited_at', lv.visited_at, 'last_date_approx', lv.date_approx,
        'last_attrs', coalesce(lv.attrs, '{}'::jsonb) - (select hide_visit from l),
        'last_treatments', coalesce(lv.treatments, '[]'::jsonb),
        'visit_count', (select count(*) from visits x where x.feature_id = f.id)
      ) order by f.attrs->>(select label_field from l)), '[]')
      from sites f
      left join lateral (
        select * from visits x where x.feature_id = f.id order by x.visited_at desc nulls last, x.created_at desc limit 1
      ) lv on true
    ),
    'visits', case when s.show_history then (
      select coalesce(json_agg(json_build_object(
        'id', v.id, 'feature_id', v.feature_id, 'visited_at', v.visited_at, 'date_approx', v.date_approx,
        'attrs', v.attrs - (select hide_visit from l), 'treatments', v.treatments
      ) order by v.feature_id, v.visited_at desc nulls last), '[]') from visits v
    ) else '[]'::json end
  )
  where exists (select 1 from l)
$$;
revoke all on function public.shared_sites(public.shared_maps) from public, anon, authenticated;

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
    'show_intro', s.show_intro,
    'generated_at', now(),
    'org', (select json_build_object('name', o.name, 'logo_path', o.logo_path, 'disclaimer', o.map_disclaimer) from public.organisations o where o.id = s.org_id),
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
      'tracks',   (select coalesce(json_agg(feature order by treated_at), '[]') from f where layer = 'tracks')),
    'sites', case when s.site_layer_id is null then null else public.shared_sites(s) end
  ) into out;
  return out;
end $$;
revoke all on function public.shared_map(text) from public;
grant execute on function public.shared_map(text) to anon, authenticated;
