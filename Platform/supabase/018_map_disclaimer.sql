-- 018: a map disclaimer for each organisation. Safe to run more than once.
--
-- Owners set it on the Team page. It's printed on every PDF map (quick Print,
-- the layout designer, and clients' own downloads) and shown on client web maps.
-- Empty means the app's standard wording is used.

alter table public.organisations add column if not exists map_disclaimer text
  check (map_disclaimer is null or length(map_disclaimer) <= 1200);

-- FPE's own wording. {compiled}, {ref} and {purpose} fill in for each map;
-- owners can change it any time on the Team page.
update public.organisations set map_disclaimer = $d$Produced by FieldPoint Environmental (FPE) · Monash SA 5342 · www.fieldpointenvironmental.com.au
Compiled {compiled} · Map reference {ref} · Purpose: {purpose}
Coordinates WGS 84 (within about 0.5 m of GDA2020) · Web Mercator projection
FieldPoint Environmental has taken reasonable care in preparing this map for the purpose stated. Its accuracy and completeness depend on the source data and the scale at which it is displayed. Users should check its suitability before using it for another purpose. To the extent permitted by law, FPE and its employees accept no liability for loss or damage arising from use of the map outside its stated purpose.$d$
where name = 'FieldPoint Environmental' and map_disclaimer is null;

-- Client maps: the same as 016, now also sending the organisation's disclaimer.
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
