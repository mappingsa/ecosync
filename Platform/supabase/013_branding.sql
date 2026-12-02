-- 013: each organisation's own logo, shown beside the EcoSync mark in the app
-- (and later on its shared client maps). Owners set it on the Team page.
-- Safe to run more than once.
--
-- logo_path is either an image that ships with the app ("/fpe_logo.png") or
-- a file in the public 'branding' bucket ("<org_id>/logo-<time>.png").
-- Logos are public (they appear on sign-in and shared pages); only owners
-- can upload or replace their organisation's.

alter table public.organisations add column if not exists logo_path text;

insert into storage.buckets (id, name, public)
values ('branding', 'branding', true)
on conflict (id) do update set public = true;

drop policy if exists branding_write on storage.objects;
drop policy if exists branding_update on storage.objects;
drop policy if exists branding_delete on storage.objects;
create policy branding_write on storage.objects for insert with check (
  bucket_id = 'branding' and public.has_role(((storage.foldername(name))[1])::uuid, 'owner'));
create policy branding_update on storage.objects for update using (
  bucket_id = 'branding' and public.has_role(((storage.foldername(name))[1])::uuid, 'owner'));
create policy branding_delete on storage.objects for delete using (
  bucket_id = 'branding' and public.has_role(((storage.foldername(name))[1])::uuid, 'owner'));

-- FPE starts with the logo the reports already use
update public.organisations set logo_path = '/fpe_logo.png'
where name = 'FieldPoint Environmental' and logo_path is null;
