-- EcoSync Data Platform - client map links: switch the "How to use this map" box on or off (run after 024).
-- SQL Editor > New query > paste all of this > Run. Safe to run again.
--
-- The box opens the first time someone opens a client map link. It's on for every link
-- unless switched off for that link on the Client maps page. shared_map() is the same
-- as in 018_map_disclaimer.sql, with show_intro added to what it returns.

alter table public.shared_maps add column if not exists show_intro boolean not null default true;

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
      'tracks',   (select coalesce(json_agg(feature order by treated_at), '[]') from f where layer = 'tracks'))
  ) into out;
  return out;
end $$;
revoke all on function public.shared_map(text) from public;
grant execute on function public.shared_map(text) to anon, authenticated;
