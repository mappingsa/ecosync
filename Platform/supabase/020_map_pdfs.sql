-- 020: keep a copy of each issued PDF map. Safe to run more than once. Needs 019.
--
-- The PDF goes in the private 'maps' bucket at <org_id>/<map_issue_id>.pdf and
-- the register row points to it, so the exact file a client was sent can be
-- downloaded again. The backup script also files it into the project's Drive folder.

insert into storage.buckets (id, name, public) values ('maps', 'maps', false)
on conflict (id) do nothing;

drop policy if exists maps_files_read on storage.objects;
drop policy if exists maps_files_write on storage.objects;
drop policy if exists maps_files_delete on storage.objects;
create policy maps_files_read on storage.objects for select using (
  bucket_id = 'maps' and public.has_role(((storage.foldername(name))[1])::uuid, 'viewer'));
create policy maps_files_write on storage.objects for insert with check (  -- anyone who can print
  bucket_id = 'maps' and public.has_role(((storage.foldername(name))[1])::uuid, 'viewer'));
create policy maps_files_delete on storage.objects for delete using (
  bucket_id = 'maps' and public.has_role(((storage.foldername(name))[1])::uuid, 'owner'));

alter table public.map_issues add column if not exists pdf_path text;

-- Like issue_map_ref, but also returns the register row's id (for attaching the PDF).
create or replace function public.issue_map(
  org uuid, map_jobs text[], map_title text, map_paper text, map_compiled date, typed_ref text default null
) returns json language plpgsql security invoker set search_path = public as $$
declare r text; i uuid;
begin
  r := public.issue_map_ref(org, map_jobs, map_title, map_paper, map_compiled, typed_ref);
  select id into i from public.map_issues
   where org_id = org and ref = r and issued_by is not distinct from auth.uid()
   order by issued_at desc limit 1;
  return json_build_object('id', i, 'ref', r);
end $$;
revoke all on function public.issue_map(uuid, text[], text, text, date, text) from public, anon;
grant execute on function public.issue_map(uuid, text[], text, text, date, text) to authenticated;

-- The person who issued a map attaches its PDF, once.
create or replace function public.attach_map_pdf(issue uuid, path text)
returns void language plpgsql security definer set search_path = public as $$
begin
  update public.map_issues set pdf_path = path
   where id = issue and pdf_path is null and issued_by = auth.uid()
     and path = org_id::text || '/' || id::text || '.pdf';
  if not found then raise exception 'That map''s PDF can''t be attached'; end if;
end $$;
revoke all on function public.attach_map_pdf(uuid, text) from public, anon;
grant execute on function public.attach_map_pdf(uuid, text) to authenticated;
