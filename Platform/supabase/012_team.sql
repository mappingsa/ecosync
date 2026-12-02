-- 012: the Team page - owners see and manage who's in the organisation.
-- Safe to run more than once.
--
-- 1. team_members(org): everyone in the organisation with their email and
--    whether they've signed in yet. Owners only.
-- 2. A guard: an organisation always keeps at least one owner.
-- 3. job limits only apply to viewers; changing someone to editor or owner
--    clears them.
-- 4. user_id_by_email(): for the team-invite function (service key only), to
--    add someone who already has an EcoSync account without a new invite.

alter table public.invites add column if not exists invited_by uuid default auth.uid();

create or replace function public.team_members(org uuid)
returns table (user_id uuid, email text, role public.member_role, job_ids uuid[], joined timestamptz,
               last_sign_in timestamptz, accepted boolean)
language plpgsql stable security definer set search_path = public as $$
begin
  if not public.has_role(org, 'owner') then
    raise exception 'Only owners can see the team list';
  end if;
  return query
    select m.user_id, u.email::text, m.role, m.job_ids, m.created_at, u.last_sign_in_at,
           (u.email_confirmed_at is not null or u.last_sign_in_at is not null)
    from public.members m join auth.users u on u.id = m.user_id
    where m.org_id = org
    order by m.role, lower(u.email);
end $$;
revoke all on function public.team_members(uuid) from public, anon;
grant execute on function public.team_members(uuid) to authenticated;

create or replace function public.guard_members()
returns trigger language plpgsql as $$
declare
  org uuid := coalesce(old.org_id, new.org_id);
begin
  if tg_op = 'UPDATE' and new.role <> 'viewer' then
    new.job_ids := null; -- limits are for viewers only
  end if;
  if old.role = 'owner' and (tg_op = 'DELETE' or new.role <> 'owner')
     and exists (select 1 from public.organisations where id = org) -- not the organisation itself being deleted
     and not exists (select 1 from public.members where org_id = org and role = 'owner' and user_id <> old.user_id) then
    raise exception 'An organisation needs at least one owner. Make someone else an owner first.';
  end if;
  return case when tg_op = 'DELETE' then old else new end;
end $$;

drop trigger if exists members_guard on public.members;
create trigger members_guard before update or delete on public.members
  for each row execute function public.guard_members();

create or replace function public.user_id_by_email(e text)
returns uuid language sql stable security definer set search_path = '' as $$
  select id from auth.users where lower(email) = lower(trim(e)) limit 1;
$$;
revoke all on function public.user_id_by_email(text) from public, anon, authenticated;
grant execute on function public.user_id_by_email(text) to service_role;
