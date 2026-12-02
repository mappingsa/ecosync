-- 014: merge two spray lines or two spray areas into one (map workspace).
-- Safe to run more than once.
--
-- merge_records('lines' | 'areas', keep, other): the first record takes the
-- combined shape - areas properly dissolved (shared edges removed), lines
-- joined where they meet - and the second is hidden (deleted_at), exactly as
-- the Delete button does. Runs with the signed-in person's own permissions,
-- so only editors and owners of that organisation can do it, and the
-- hourly ArcGIS import leaves both records alone afterwards.

create or replace function public.merge_records(layer text, keep uuid, other uuid)
returns void language plpgsql security invoker set search_path = public, extensions as $$
declare
  tbl text;
  n int;
  orgs int;
  g geometry;
begin
  tbl := case layer when 'lines' then 'treatment_lines' when 'areas' then 'treatment_areas' end;
  if tbl is null then raise exception 'Only lines or areas can be merged'; end if;
  if keep = other then raise exception 'Choose a different record to merge with'; end if;

  execute format('select count(*), count(distinct org_id), st_union(geom) from public.%I where id in ($1, $2) and deleted_at is null', tbl)
    into n, orgs, g using keep, other;
  if n <> 2 then raise exception 'Both records must still be on the map'; end if;
  if orgs <> 1 then raise exception 'Those records belong to different organisations'; end if;

  if layer = 'areas' then
    g := st_multi(st_collectionextract(st_makevalid(g), 3));
    if st_isempty(g) then raise exception 'The merged area came out empty'; end if;
  else
    g := st_multi(st_linemerge(st_collectionextract(g, 2)));
  end if;

  execute format('update public.%I set geom = $1 where id = $2', tbl) using g, keep;
  get diagnostics n = row_count;
  if n <> 1 then raise exception 'Not merged: your role may not allow editing'; end if;
  execute format('update public.%I set deleted_at = now() where id = $1', tbl) using other;
end $$;

revoke all on function public.merge_records(text, uuid, uuid) from public, anon;
grant execute on function public.merge_records(text, uuid, uuid) to authenticated;
