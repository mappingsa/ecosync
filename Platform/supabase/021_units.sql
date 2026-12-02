-- 021: EcoSyncField units sending straight to the platform. Safe to run more than once.
--
-- Each unit has its own key. The unit-sync Edge Function looks the unit up by
-- the key's SHA-256 hash (the key itself is never stored), downloads the job /
-- species / method lists to the unit, and saves the records it sends.
-- Owners register units and make keys on the Team page.

alter table public.units add column if not exists active boolean not null default true;
alter table public.units add column if not exists key_prefix text;        -- first characters, to tell keys apart
alter table public.units add column if not exists key_made_at timestamptz;
alter table public.units add column if not exists created_at timestamptz not null default now();

-- units: everyone in the organisation can see them and owners change them (001 sets
-- that up). The key hash is never readable from the app: reading is column by column.
revoke select on public.units from authenticated, anon;
grant select (id, org_id, serial, name, firmware, last_sync_at, active, key_prefix, key_made_at, created_at) on public.units to authenticated;

-- Owners: a new key for a unit. The key is returned once; only its hash is kept.
create or replace function public.unit_new_key(unit uuid)
returns text language plpgsql security definer set search_path = public, extensions as $$
declare u public.units; k text;
begin
  select * into u from public.units where id = unit;
  if not found or not public.has_role(u.org_id, 'owner') then raise exception 'Only an owner can make unit keys'; end if;
  k := 'esu_' || translate(encode(gen_random_bytes(24), 'base64'), '+/', '-_');
  update public.units set key_hash = encode(digest(k, 'sha256'), 'hex'), key_prefix = left(k, 8), key_made_at = now() where id = unit;
  return k;
end $$;
revoke all on function public.unit_new_key(uuid) from public, anon;
grant execute on function public.unit_new_key(uuid) to authenticated;

-- Tracks arrive in pieces as the unit drives; each piece joins its run's line.
-- Only the unit-sync function (service role) calls this.
create or replace function public.unit_track_append(
  org uuid, unit uuid, job uuid, ref text, piece text, t0 timestamptz, t1 timestamptz
) returns void language plpgsql security definer set search_path = public, extensions as $$
declare g geometry;
begin
  g := st_multi(st_force2d(st_geomfromewkt(piece)));
  insert into public.tracks (org_id, job_id, unit_id, started_at, ended_at, source, source_ref, geom)
  values (org, job, unit, t0, t1, 'unit', ref, g)
  on conflict (org_id, source, source_ref) do update
    -- union drops a piece sent twice (reply lost, unit retried); linemerge joins pieces end to end
    set geom = st_multi(st_linemerge(st_unaryunion(st_collectionextract(st_collect(public.tracks.geom, excluded.geom), 2)))),
        started_at = least(public.tracks.started_at, excluded.started_at),
        ended_at = greatest(public.tracks.ended_at, excluded.ended_at),
        job_id = coalesce(public.tracks.job_id, excluded.job_id);
end $$;
revoke all on function public.unit_track_append(uuid, uuid, uuid, text, text, timestamptz, timestamptz) from public, anon, authenticated;

-- FPE's units
insert into public.units (org_id, serial, name)
select o.id, s.serial, s.name
from public.organisations o
cross join (values ('FPE_EcoSync_001', 'Unit 001'), ('FPE_EcoSync_002', 'Unit 002 (EP trial)'), ('FPE_EcoSync_003', 'Unit 003')) as s(serial, name)
where o.name = 'FieldPoint Environmental'
on conflict (serial) do nothing;
