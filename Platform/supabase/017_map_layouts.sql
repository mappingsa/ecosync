-- 017: saved map layouts (templates) for the layout designer. Safe to run more than once.
--
-- A layout is the page: paper size, orientation and where each element sits.
-- It doesn't hold any records or map position, so one template suits any job.
-- Everyone in the organisation can use them; owners and editors can save,
-- rename and delete them.

create table if not exists public.map_layouts (
  id          uuid primary key default gen_random_uuid(),
  org_id      uuid not null references public.organisations(id) on delete cascade,
  name        text not null check (length(trim(name)) between 1 and 80),
  layout      jsonb not null check (jsonb_typeof(layout) = 'object' and coalesce(jsonb_typeof(layout -> 'elements'), '') = 'array'),
  created_by  uuid default auth.uid(),
  updated_at  timestamptz not null default now(),
  unique (org_id, name)
);

create or replace function public.touch_map_layouts()
returns trigger language plpgsql as $$
begin
  new.updated_at := now();
  if tg_op = 'UPDATE' then
    new.org_id := old.org_id;
    new.created_by := old.created_by;
  end if;
  return new;
end $$;

drop trigger if exists touch_map_layouts on public.map_layouts;
create trigger touch_map_layouts before insert or update on public.map_layouts
  for each row execute function public.touch_map_layouts();

alter table public.map_layouts enable row level security;
drop policy if exists map_layouts_read on public.map_layouts;
drop policy if exists map_layouts_write on public.map_layouts;
create policy map_layouts_read on public.map_layouts for select using (public.has_role(org_id, 'viewer'));
create policy map_layouts_write on public.map_layouts for all
  using (public.has_role(org_id, 'editor')) with check (public.has_role(org_id, 'editor'));
grant select, insert, update, delete on public.map_layouts to authenticated;
revoke all on public.map_layouts from anon;
