-- EcoSync Data Platform - survey activities for EcoSyncField (run after 021).
-- SQL Editor > New query > paste all of this > Run. Safe to run again.
--
-- A survey (Pest animals, Tree health, Vegetation) has a list of activities, each
-- recorded as a point, line or polygon: "Rabbit - Active warren", "Red fox - Bait laid",
-- "Crown condition - Moderate dieback". On the unit you pick the survey, then the
-- species and activity, from drop-downs; the records land in survey_records.
-- General lines (no survey, no species) are offered in every mode, weed control
-- included: Fence line, and Survey effort line - the roads and tracks surveyed,
-- as landscape boards record survey effort.
-- Lists come from EcoSyncField_Survey_Activities.xlsx (24 Nov 2026). Add or switch
-- off activities here later; the unit picks them up on its next list download.

-- 1. Activities ---------------------------------------------------------------
create table if not exists public.survey_activities (
  id             uuid primary key default gen_random_uuid(),
  org_id         uuid not null references public.organisations(id) on delete cascade,
  survey_type_id uuid references public.survey_types(id) on delete cascade,  -- null: a general line, in every mode
  grp            text,                     -- "Crown condition" in "Crown condition - Healthy"
  name           text not null check (length(trim(name)) between 1 and 120),
  record_type    text not null default 'observation' check (record_type in ('observation', 'treatment')),
  geometry       text not null check (geometry in ('point', 'line', 'polygon', 'point_or_polygon')),
  -- which species goes with it:
  --   fixed    the activity belongs to one species (Rabbit - Active warren)
  --   pick     the operator picks one, from species of species_kinds (tree DBH)
  --   optional may pick one (survey effort route), or none
  --   none     no species (ground cover, survey area boundary)
  species_rule   text not null default 'none' check (species_rule in ('fixed', 'pick', 'optional', 'none')),
  species_id     uuid references public.species(id) on delete cascade,
  species_kinds  text[] not null default '{}',
  -- a value typed in with the record (DBH 34 cm, cover 40 %, plot ID)
  value_type     text check (value_type in ('number', 'text')),
  value_label    text,
  value_unit     text,
  sort           integer not null default 0,
  active         boolean not null default true,
  check ((species_rule = 'fixed') = (species_id is not null))
);
alter table public.survey_activities alter column survey_type_id drop not null;
drop index if exists public.survey_activities_uniq;
create unique index survey_activities_uniq
  on public.survey_activities (org_id, coalesce(survey_type_id, '00000000-0000-0000-0000-000000000000'::uuid),
                               coalesce(species_id, '00000000-0000-0000-0000-000000000000'::uuid), coalesce(grp, ''), name);

alter table public.survey_activities enable row level security;
drop policy if exists survey_activities_read on public.survey_activities;
drop policy if exists survey_activities_write on public.survey_activities;
create policy survey_activities_read on public.survey_activities for select using (public.has_role(org_id, 'viewer'));
create policy survey_activities_write on public.survey_activities for all
  using (public.has_role(org_id, 'owner')) with check (public.has_role(org_id, 'owner'));

-- 2. Survey records from units --------------------------------------------------
alter table public.survey_records add column if not exists activity_id uuid references public.survey_activities(id) on delete restrict;
alter table public.survey_records add column if not exists unit_id uuid references public.units(id) on delete set null;
alter table public.survey_records add column if not exists value numeric;
alter table public.survey_records add column if not exists value_text text;
alter table public.survey_records add column if not exists notes text;
create index if not exists survey_records_activity_idx on public.survey_records (org_id, activity_id, surveyed_at);

-- the shared view gains the new columns (sensitive species still blurred)
drop view if exists public.survey_records_shared;
create view public.survey_records_shared with (security_invoker = true) as
  select r.id, r.org_id, r.job_id, r.survey_type_id, r.activity_id, r.species_id, r.count, r.value, r.value_text,
         r.surveyed_at, r.data, r.notes,
         case when public.blur_location(r.org_id, r.species_id)
              then ST_SnapToGrid(ST_Centroid(r.geom), 0.01) else r.geom end as geom,
         public.blur_location(r.org_id, r.species_id) as location_blurred,
         case when public.blur_location(r.org_id, r.species_id) then null else r.accuracy_m end as accuracy_m
  from public.survey_records r;

-- 3. FieldPoint Environmental's lists ---------------------------------------------
do $$
declare org uuid;
begin
  select id into org from public.organisations where name = 'FieldPoint Environmental';
  if org is null then return; end if;

  insert into public.species (org_id, name, kind, scientific_name, colour) values
    (org, 'Rabbit',     'pest', 'Oryctolagus cuniculus', '#8C6D46'),
    (org, 'Red fox',    'pest', 'Vulpes vulpes',         '#E8590C'),
    (org, 'Feral deer', 'pest', null,                    '#6F4E37'),
    (org, 'Feral pig',  'pest', 'Sus scrofa',            '#D6336C'),
    (org, 'Feral goat', 'pest', 'Capra hircus',          '#7048E8'),
    (org, 'Feral cat',  'pest', 'Felis catus',           '#495057')
  on conflict (org_id, name) do nothing;

  insert into public.survey_types (org_id, name, geometry) values
    (org, 'Pest animals', 'any'), (org, 'Tree health', 'any'), (org, 'Vegetation', 'any')
  on conflict (org_id, name) do update set geometry = 'any', active = true;

  insert into public.survey_activities (org_id, survey_type_id, species_id, grp, name, record_type, geometry,
                                        species_rule, species_kinds, value_type, value_label, value_unit, sort)
  select org, t.id, s.id, a.grp, a.name, a.record_type, a.geometry, a.species_rule, a.species_kinds::text[],
         a.value_type, a.value_label, a.value_unit, a.sort
  from (values
    ('Pest animals', 'Rabbit', null, 'Live sighting', 'observation', 'point', 'fixed', '{}', null, null, null, 1),
    ('Pest animals', 'Rabbit', null, 'Active warren', 'observation', 'point', 'fixed', '{}', null, null, null, 2),
    ('Pest animals', 'Rabbit', null, 'Inactive warren', 'observation', 'point', 'fixed', '{}', null, null, null, 3),
    ('Pest animals', 'Rabbit', null, 'Warren activity unknown', 'observation', 'point', 'fixed', '{}', null, null, null, 4),
    ('Pest animals', 'Rabbit', null, 'Dung heap', 'observation', 'point', 'fixed', '{}', null, null, null, 5),
    ('Pest animals', 'Rabbit', null, 'Diggings', 'observation', 'point', 'fixed', '{}', null, null, null, 6),
    ('Pest animals', 'Rabbit', null, 'Warren fumigated', 'treatment', 'point', 'fixed', '{}', null, null, null, 7),
    ('Pest animals', 'Rabbit', null, 'Warren ripped', 'treatment', 'point', 'fixed', '{}', null, null, null, 8),
    ('Pest animals', 'Rabbit', null, 'Bait trail', 'treatment', 'line', 'fixed', '{}', null, null, null, 9),
    ('Pest animals', 'Rabbit', null, 'Ripping route', 'treatment', 'line', 'fixed', '{}', null, null, null, 10),
    ('Pest animals', 'Red fox', null, 'Live sighting', 'observation', 'point', 'fixed', '{}', null, null, null, 11),
    ('Pest animals', 'Red fox', null, 'Camera detection', 'observation', 'point', 'fixed', '{}', null, null, null, 12),
    ('Pest animals', 'Red fox', null, 'Active den', 'observation', 'point', 'fixed', '{}', null, null, null, 13),
    ('Pest animals', 'Red fox', null, 'Inactive den', 'observation', 'point', 'fixed', '{}', null, null, null, 14),
    ('Pest animals', 'Red fox', null, 'Den activity unknown', 'observation', 'point', 'fixed', '{}', null, null, null, 15),
    ('Pest animals', 'Red fox', null, 'Tracks', 'observation', 'point', 'fixed', '{}', null, null, null, 16),
    ('Pest animals', 'Red fox', null, 'Scats', 'observation', 'point', 'fixed', '{}', null, null, null, 17),
    ('Pest animals', 'Red fox', null, 'Bait laid', 'treatment', 'point', 'fixed', '{}', null, null, null, 18),
    ('Pest animals', 'Red fox', null, 'Bait replaced', 'treatment', 'point', 'fixed', '{}', null, null, null, 19),
    ('Pest animals', 'Red fox', null, 'Bait removed', 'treatment', 'point', 'fixed', '{}', null, null, null, 20),
    ('Pest animals', 'Red fox', null, 'Trap set', 'treatment', 'point', 'fixed', '{}', null, null, null, 21),
    ('Pest animals', 'Feral deer', null, 'Live sighting', 'observation', 'point', 'fixed', '{}', null, null, null, 22),
    ('Pest animals', 'Feral deer', null, 'Camera detection', 'observation', 'point', 'fixed', '{}', null, null, null, 23),
    ('Pest animals', 'Feral deer', null, 'Hoofprints', 'observation', 'point', 'fixed', '{}', null, null, null, 24),
    ('Pest animals', 'Feral deer', null, 'Pellet group', 'observation', 'point', 'fixed', '{}', null, null, null, 25),
    ('Pest animals', 'Feral deer', null, 'Antler rub', 'observation', 'point', 'fixed', '{}', null, null, null, 26),
    ('Pest animals', 'Feral deer', null, 'Cast antler', 'observation', 'point', 'fixed', '{}', null, null, null, 27),
    ('Pest animals', 'Feral deer', null, 'Wallow', 'observation', 'point', 'fixed', '{}', null, null, null, 28),
    ('Pest animals', 'Feral deer', null, 'Ground cull location', 'treatment', 'point', 'fixed', '{}', null, null, null, 29),
    ('Pest animals', 'Feral deer', null, 'Aerial cull location', 'treatment', 'point', 'fixed', '{}', null, null, null, 30),
    ('Pest animals', 'Feral deer', null, 'Ground cull route', 'treatment', 'line', 'fixed', '{}', null, null, null, 31),
    ('Pest animals', 'Feral deer', null, 'Aerial cull flight path', 'treatment', 'line', 'fixed', '{}', null, null, null, 32),
    ('Pest animals', 'Feral pig', null, 'Live sighting', 'observation', 'point', 'fixed', '{}', null, null, null, 33),
    ('Pest animals', 'Feral pig', null, 'Camera detection', 'observation', 'point', 'fixed', '{}', null, null, null, 34),
    ('Pest animals', 'Feral pig', null, 'Hoofprints', 'observation', 'point', 'fixed', '{}', null, null, null, 35),
    ('Pest animals', 'Feral pig', null, 'Fresh rooting', 'observation', 'point', 'fixed', '{}', null, null, null, 36),
    ('Pest animals', 'Feral pig', null, 'Wallow', 'observation', 'point', 'fixed', '{}', null, null, null, 37),
    ('Pest animals', 'Feral pig', null, 'Mud rub on tree', 'observation', 'point', 'fixed', '{}', null, null, null, 38),
    ('Pest animals', 'Feral pig', null, 'Trap set', 'treatment', 'point', 'fixed', '{}', null, null, null, 39),
    ('Pest animals', 'Feral pig', null, 'Trapping pen activated', 'treatment', 'point', 'fixed', '{}', null, null, null, 40),
    ('Pest animals', 'Feral pig', null, 'Bait laid at a fixed site', 'treatment', 'point', 'fixed', '{}', null, null, null, 41),
    ('Pest animals', 'Feral goat', null, 'Live sighting', 'observation', 'point', 'fixed', '{}', null, null, null, 42),
    ('Pest animals', 'Feral goat', null, 'Camera detection', 'observation', 'point', 'fixed', '{}', null, null, null, 43),
    ('Pest animals', 'Feral goat', null, 'Hoofprints', 'observation', 'point', 'fixed', '{}', null, null, null, 44),
    ('Pest animals', 'Feral goat', null, 'Droppings', 'observation', 'point', 'fixed', '{}', null, null, null, 45),
    ('Pest animals', 'Feral goat', null, 'Muster yard location', 'treatment', 'point', 'fixed', '{}', null, null, null, 46),
    ('Pest animals', 'Feral goat', null, 'Ground cull location', 'treatment', 'point', 'fixed', '{}', null, null, null, 47),
    ('Pest animals', 'Feral goat', null, 'Aerial cull location', 'treatment', 'point', 'fixed', '{}', null, null, null, 48),
    ('Pest animals', 'Feral goat', null, 'Mustering route', 'treatment', 'line', 'fixed', '{}', null, null, null, 49),
    ('Pest animals', 'Feral goat', null, 'Ground cull route', 'treatment', 'line', 'fixed', '{}', null, null, null, 50),
    ('Pest animals', 'Feral goat', null, 'Aerial cull flight path', 'treatment', 'line', 'fixed', '{}', null, null, null, 51),
    ('Pest animals', 'Feral cat', null, 'Live sighting', 'observation', 'point', 'fixed', '{}', null, null, null, 52),
    ('Pest animals', 'Feral cat', null, 'Camera detection', 'observation', 'point', 'fixed', '{}', null, null, null, 53),
    ('Pest animals', 'Feral cat', null, 'Tracks', 'observation', 'point', 'fixed', '{}', null, null, null, 54),
    ('Pest animals', 'Feral cat', null, 'Scats', 'observation', 'point', 'fixed', '{}', null, null, null, 55),
    ('Pest animals', 'Feral cat', null, 'Cage trap set', 'treatment', 'point', 'fixed', '{}', null, null, null, 56),
    ('Pest animals', 'Feral cat', null, 'Cage trap checked', 'treatment', 'point', 'fixed', '{}', null, null, null, 57),
    ('Pest animals', 'Feral cat', null, 'Cat captured', 'treatment', 'point', 'fixed', '{}', null, null, null, 58),
    ('Tree health', null, 'Tree status', 'Alive', 'observation', 'point', 'pick', '{native,threatened,other}', null, null, null, 59),
    ('Tree health', null, 'Tree status', 'Dead standing', 'observation', 'point', 'pick', '{native,threatened,other}', null, null, null, 60),
    ('Tree health', null, 'Tree status', 'Dead fallen', 'observation', 'point', 'pick', '{native,threatened,other}', null, null, null, 61),
    ('Tree health', null, 'Tree status', 'Uncertain', 'observation', 'point', 'pick', '{native,threatened,other}', null, null, null, 62),
    ('Tree health', null, 'Crown condition', 'Healthy', 'observation', 'point', 'pick', '{native,threatened,other}', null, null, null, 63),
    ('Tree health', null, 'Crown condition', 'Slight dieback', 'observation', 'point', 'pick', '{native,threatened,other}', null, null, null, 64),
    ('Tree health', null, 'Crown condition', 'Moderate dieback', 'observation', 'point', 'pick', '{native,threatened,other}', null, null, null, 65),
    ('Tree health', null, 'Crown condition', 'Severe dieback', 'observation', 'point', 'pick', '{native,threatened,other}', null, null, null, 66),
    ('Tree health', null, 'Foliage condition', 'Yellowing', 'observation', 'point', 'pick', '{native,threatened,other}', null, null, null, 67),
    ('Tree health', null, 'Foliage condition', 'Browning', 'observation', 'point', 'pick', '{native,threatened,other}', null, null, null, 68),
    ('Tree health', null, 'Foliage condition', 'Leaf loss', 'observation', 'point', 'pick', '{native,threatened,other}', null, null, null, 69),
    ('Tree health', null, 'Foliage condition', 'Insect damage', 'observation', 'point', 'pick', '{native,threatened,other}', null, null, null, 70),
    ('Tree health', null, 'New growth', 'Canopy regrowth', 'observation', 'point', 'pick', '{native,threatened,other}', null, null, null, 71),
    ('Tree health', null, 'New growth', 'Shoots on trunk or branches', 'observation', 'point', 'pick', '{native,threatened,other}', null, null, null, 72),
    ('Tree health', null, 'New growth', 'Basal shoots', 'observation', 'point', 'pick', '{native,threatened,other}', null, null, null, 73),
    ('Tree health', null, 'Trunk or limb damage', 'Bark loss', 'observation', 'point', 'pick', '{native,threatened,other}', null, null, null, 74),
    ('Tree health', null, 'Trunk or limb damage', 'Trunk split', 'observation', 'point', 'pick', '{native,threatened,other}', null, null, null, 75),
    ('Tree health', null, 'Trunk or limb damage', 'Broken limb', 'observation', 'point', 'pick', '{native,threatened,other}', null, null, null, 76),
    ('Tree health', null, 'Trunk or limb damage', 'Fire scar', 'observation', 'point', 'pick', '{native,threatened,other}', null, null, null, 77),
    ('Tree health', null, 'Tree measurements', 'Trunk diameter at breast height (cm)', 'observation', 'point', 'pick', '{native,threatened,other}', 'number', 'Diameter', 'cm', 78),
    ('Tree health', null, 'Tree measurements', 'Tree height (m)', 'observation', 'point', 'pick', '{native,threatened,other}', 'number', 'Height', 'm', 79),
    ('Tree health', null, 'Photo monitoring', 'Establish photo point', 'observation', 'point', 'pick', '{native,threatened,other}', null, null, null, 80),
    ('Tree health', null, 'Photo monitoring', 'Repeat photo', 'observation', 'point', 'pick', '{native,threatened,other}', null, null, null, 81),
    ('Tree health', null, null, 'Tree survey transect', 'observation', 'line', 'none', '{}', null, null, null, 82),
    ('Vegetation', null, null, 'Individual plant sighting', 'observation', 'point', 'pick', '{native,threatened,weed,other}', null, null, null, 83),
    ('Vegetation', null, null, 'Representative patch location', 'observation', 'point', 'pick', '{native,threatened,weed,other}', null, null, null, 84),
    ('Vegetation', null, 'Growth stage', 'Seedling', 'observation', 'point', 'pick', '{native,threatened,weed,other}', null, null, null, 85),
    ('Vegetation', null, 'Growth stage', 'Juvenile', 'observation', 'point', 'pick', '{native,threatened,weed,other}', null, null, null, 86),
    ('Vegetation', null, 'Growth stage', 'Mature', 'observation', 'point', 'pick', '{native,threatened,weed,other}', null, null, null, 87),
    ('Vegetation', null, 'Reproductive stage', 'Buds', 'observation', 'point', 'pick', '{native,threatened,weed,other}', null, null, null, 88),
    ('Vegetation', null, 'Reproductive stage', 'Flowers', 'observation', 'point', 'pick', '{native,threatened,weed,other}', null, null, null, 89),
    ('Vegetation', null, 'Reproductive stage', 'Fruit', 'observation', 'point', 'pick', '{native,threatened,weed,other}', null, null, null, 90),
    ('Vegetation', null, 'Reproductive stage', 'Seed', 'observation', 'point', 'pick', '{native,threatened,weed,other}', null, null, null, 91),
    ('Vegetation', null, null, 'Species patch extent', 'observation', 'polygon', 'pick', '{native,threatened,weed,other}', null, null, null, 92),
    ('Vegetation', null, null, 'Species extent along a roadside, creek bank or transect', 'observation', 'line', 'pick', '{native,threatened,weed,other}', null, null, null, 93),
    ('Vegetation', null, 'Quadrat centre', 'Record Plot ID and plot dimensions', 'observation', 'point', 'none', '{}', 'text', 'Plot ID and dimensions', null, 94),
    ('Vegetation', null, 'Quadrat boundary', 'Record Plot ID and plot dimensions', 'observation', 'polygon', 'none', '{}', 'text', 'Plot ID and dimensions', null, 95),
    ('Vegetation', null, 'Quadrat assessment', 'Plant count', 'observation', 'point_or_polygon', 'pick', '{native,threatened,weed,other}', 'number', 'Count', 'plants', 96),
    ('Vegetation', null, 'Quadrat assessment', 'Estimated species cover (%)', 'observation', 'point_or_polygon', 'pick', '{native,threatened,weed,other}', 'number', 'Cover', '%', 97),
    ('Vegetation', null, null, 'Vegetation community extent', 'observation', 'polygon', 'none', '{}', null, null, null, 98),
    ('Vegetation', null, null, 'Revegetation area', 'observation', 'polygon', 'none', '{}', null, null, null, 99),
    ('Vegetation', null, null, 'Natural regeneration area', 'observation', 'polygon', 'none', '{}', null, null, null, 100),
    ('Vegetation', null, null, 'Canopy cover (%)', 'observation', 'point_or_polygon', 'none', '{}', 'number', 'Cover', '%', 101),
    ('Vegetation', null, null, 'Shrub layer cover (%)', 'observation', 'point_or_polygon', 'none', '{}', 'number', 'Cover', '%', 102),
    ('Vegetation', null, null, 'Ground layer cover (%)', 'observation', 'point_or_polygon', 'none', '{}', 'number', 'Cover', '%', 103),
    ('Vegetation', null, 'Ground cover (%)', 'Live vegetation', 'observation', 'point_or_polygon', 'none', '{}', 'number', 'Cover', '%', 104),
    ('Vegetation', null, 'Ground cover (%)', 'Litter', 'observation', 'point_or_polygon', 'none', '{}', 'number', 'Cover', '%', 105),
    ('Vegetation', null, 'Ground cover (%)', 'Bare ground', 'observation', 'point_or_polygon', 'none', '{}', 'number', 'Cover', '%', 106),
    ('Vegetation', null, 'Ground cover (%)', 'Rock', 'observation', 'point_or_polygon', 'none', '{}', 'number', 'Cover', '%', 107),
    ('Vegetation', null, 'Disturbance location', 'Grazing', 'observation', 'point', 'none', '{}', null, null, null, 108),
    ('Vegetation', null, 'Disturbance location', 'Trampling', 'observation', 'point', 'none', '{}', null, null, null, 109),
    ('Vegetation', null, 'Disturbance location', 'Erosion', 'observation', 'point', 'none', '{}', null, null, null, 110),
    ('Vegetation', null, 'Disturbance location', 'Vehicle damage', 'observation', 'point', 'none', '{}', null, null, null, 111),
    ('Vegetation', null, null, 'Establish photo point', 'observation', 'point', 'none', '{}', null, null, null, 112),
    ('Vegetation', null, null, 'Repeat photo', 'observation', 'point', 'none', '{}', null, null, null, 113),
    ('Vegetation', null, 'Disturbance extent', 'Grazing', 'observation', 'polygon', 'none', '{}', null, null, null, 114),
    ('Vegetation', null, 'Disturbance extent', 'Trampling', 'observation', 'polygon', 'none', '{}', null, null, null, 115),
    ('Vegetation', null, 'Disturbance extent', 'Erosion', 'observation', 'polygon', 'none', '{}', null, null, null, 116),
    ('Vegetation', null, 'Disturbance extent', 'Vehicle damage', 'observation', 'polygon', 'none', '{}', null, null, null, 117),
    ('Vegetation', null, null, 'Survey area boundary', 'observation', 'polygon', 'none', '{}', null, null, null, 118),
    ('Vegetation', null, null, 'Vegetation transect', 'observation', 'line', 'none', '{}', null, null, null, 119)
  ) as a(survey, species, grp, name, record_type, geometry, species_rule, species_kinds, value_type, value_label, value_unit, sort)
  join public.survey_types t on t.org_id = org and t.name = a.survey
  left join public.species s on s.org_id = org and s.name = a.species
  where a.species is null or s.id is not null
  on conflict do nothing;

  -- General lines, in every mode (Jayme, 24 Nov 2026)
  insert into public.survey_activities (org_id, survey_type_id, name, record_type, geometry, species_rule, sort) values
    (org, null, 'Survey effort line', 'observation', 'line', 'none', 1),
    (org, null, 'Fence line',         'observation', 'line', 'none', 2)
  on conflict do nothing;
  -- replaced by the general Survey effort line (kept, switched off, if it was already loaded)
  update public.survey_activities set active = false
   where org_id = org and survey_type_id is not null and name = 'Survey effort route';
end $$;

-- What was added: General 2, Pest animals 58, Tree health 24, Vegetation 37
select coalesce(t.name, 'General (every mode)') as survey, count(*) as activities
from public.survey_activities a left join public.survey_types t on t.id = a.survey_type_id
where a.active
group by t.name order by t.name nulls first;
