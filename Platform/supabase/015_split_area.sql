-- 015: split a spray area in two (or more) with a line drawn across it.
-- Safe to run more than once.
--
-- split_area(area, cut): cut = the drawn line as EWKT, crossing the area
-- from outside to outside. The first piece stays as the original record; each
-- other piece becomes a new record with the same job, species, method, time
-- and notes. Returns the new records' ids. Runs with the signed-in person's
-- own permissions (editors and owners), like merge_records.

create or replace function public.split_area(area uuid, cut text)
returns uuid[] language plpgsql security invoker set search_path = public, extensions as $$
declare
  g geometry;
  blade geometry;
  pieces geometry;
  n int;
  nid uuid;
  made uuid[] := '{}';
begin
  select geom into g from public.treatment_areas where id = area and deleted_at is null;
  if g is null then raise exception 'That area is no longer on the map'; end if;

  blade := st_linemerge(st_geomfromewkt(cut));
  if geometrytype(blade) not in ('LINESTRING', 'MULTILINESTRING') then raise exception 'Draw a line to cut along'; end if;

  pieces := st_collectionextract(st_split(st_makevalid(g), blade), 3);
  n := st_numgeometries(pieces);
  if n < 2 then
    raise exception 'The line has to cross the area completely - start and finish it outside the area';
  end if;

  update public.treatment_areas set geom = st_multi(st_geometryn(pieces, 1)) where id = area;
  if not found then raise exception 'Not split: your role may not allow editing'; end if;

  for i in 2 .. n loop
    insert into public.treatment_areas (org_id, job_id, species_id, method_id, unit_id, treated_at, accuracy_m, run_id,
                                        capture_mode, quantity, notes, source, geom)
      select org_id, job_id, species_id, method_id, unit_id, treated_at, accuracy_m, run_id,
             'drawn', quantity, notes, 'app', st_multi(st_geometryn(pieces, i))
      from public.treatment_areas where id = area
      returning id into nid;
    made := made || nid;
  end loop;
  return made;
end $$;

revoke all on function public.split_area(uuid, text) from public, anon;
grant execute on function public.split_area(uuid, text) to authenticated;
