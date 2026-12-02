-- EcoSync Data Platform - the weed list, regions, and weed observations (run after 022).
-- SQL Editor > New query > paste all of this > Run. Safe to run again.
--
-- 1. The 50 weeds on the Master weed list (EcoSyncField_Survey_Activities.xlsx, 24 Nov
--    2026), each with the landscape regions it's a priority in. Weeds already in EcoSync
--    are matched whatever their capitals ("African Boxthorn" = "African boxthorn"): they
--    take the list's spelling and keep their colour, method and records; the old spelling
--    stays as an alias, so ArcGIS imports still match.
-- 2. Each client (landscape board) has a region, so a unit can show the weeds of the
--    job's region first.
-- 3. Weeds, like pests, are recorded as Observations (seen, mapped - no treatment) or
--    Treatments (as now: species and method). Observations go in survey_records under
--    the "Weeds" survey, which the unit shows inside weed control, not as a survey of its own.

alter table public.species add column if not exists regions text[] not null default '{}';
alter table public.clients add column if not exists region text;

-- What a survey type is for: an ordinary survey, or the observation half of weed control
alter table public.survey_types add column if not exists purpose text not null default 'survey';
alter table public.survey_types drop constraint if exists survey_types_purpose_check;
alter table public.survey_types add constraint survey_types_purpose_check check (purpose in ('survey', 'weeds'));

do $$
declare org uuid; w record; hit uuid; old text;
begin
  select id into org from public.organisations where name = 'FieldPoint Environmental';
  if org is null then return; end if;

  -- regions of the boards (DEW is its own region)
  update public.clients c set region = v.region
  from (values ('EP', 'Eyre Peninsula'), ('AW', 'Alinytjara Wiluṟara'), ('RM', 'Riverland'),
               ('DEW', 'DEW'), ('SAAL', 'SA Arid Lands (SAAL)')) as v(code, region)
  where c.org_id = org and c.code = v.code and c.region is null;

  for w in select * from (values
    ('African boxthorn', array['Alinytjara Wiluṟara', 'DEW', 'Eyre Peninsula', 'Riverland', 'SA Arid Lands (SAAL)']::text[], '#C81C1C'),
    ('African lovegrass', array['Eyre Peninsula', 'Riverland']::text[], '#1C4EC8'),
    ('African rue', array['SA Arid Lands (SAAL)']::text[], '#81C81C'),
    ('Aleppo pine', array['Eyre Peninsula']::text[], '#C81CB3'),
    ('Athel pine', array['Alinytjara Wiluṟara', 'SA Arid Lands (SAAL)']::text[], '#1CC8AC'),
    ('Bathurst burr', array['Eyre Peninsula', 'SA Arid Lands (SAAL)']::text[], '#C8791C'),
    ('Bifora', array['Eyre Peninsula']::text[], '#471CC8'),
    ('Blackberry', array['Eyre Peninsula']::text[], '#24C81C'),
    ('Bladder campion', array['Eyre Peninsula']::text[], '#C81C56'),
    ('Boneseed', array['DEW', 'Eyre Peninsula', 'Riverland']::text[], '#1C88C8'),
    ('Bridal creeper', array['Eyre Peninsula']::text[], '#BAC81C'),
    ('Bridal veil', array['Eyre Peninsula']::text[], '#A41CC8'),
    ('Buffel grass', array['Alinytjara Wiluṟara', 'Eyre Peninsula', 'SA Arid Lands (SAAL)']::text[], '#1CC872'),
    ('Californian burr', array['DEW']::text[], '#C8401C'),
    ('Calomba daisy', array['SA Arid Lands (SAAL)']::text[], '#1C2BC8'),
    ('Caltrop', array['Eyre Peninsula', 'Riverland']::text[], '#5DC81C'),
    ('Carrion flower', array['Eyre Peninsula', 'SA Arid Lands (SAAL)']::text[], '#C81C8F'),
    ('Castor oil plant', array['Riverland']::text[], '#1CC2C8'),
    ('Cholla (Cylindropuntia spp.)', array['DEW', 'Riverland']::text[], '#C89D1C'),
    ('Coolatai grass', array['DEW', 'Riverland']::text[], '#6B1CC8'),
    ('Creeping knapweed', array['Eyre Peninsula']::text[], '#1CC838'),
    ('Cutleaf mignonette', array['Eyre Peninsula']::text[], '#C81C32'),
    ('Dog rose', array['Eyre Peninsula']::text[], '#1C64C8'),
    ('False caper', array['Eyre Peninsula']::text[], '#97C81C'),
    ('Fountain grass', array['DEW', 'Eyre Peninsula', 'Riverland', 'SA Arid Lands (SAAL)']::text[], '#C81CC8'),
    ('Gazania', array['Eyre Peninsula']::text[], '#1CC896'),
    ('Golden dodder', array['DEW', 'Riverland']::text[], '#C8631C'),
    ('Gorse', array['Eyre Peninsula']::text[], '#311CC8'),
    ('Horehound', array['Alinytjara Wiluṟara', 'Eyre Peninsula']::text[], '#39C81C'),
    ('Innocent weed', array['Eyre Peninsula', 'SA Arid Lands (SAAL)']::text[], '#C81C6C'),
    ('Italian buckthorn', array['Eyre Peninsula']::text[], '#1C9EC8'),
    ('Khaki weed', array['Eyre Peninsula', 'Riverland', 'SA Arid Lands (SAAL)']::text[], '#C8C01C'),
    ('Lincoln weed', array['Eyre Peninsula']::text[], '#8E1CC8'),
    ('Mesquite', array['SA Arid Lands (SAAL)']::text[], '#1CC85C'),
    ('Noogoora burr', array['DEW', 'Riverland', 'SA Arid Lands (SAAL)']::text[], '#C82A1C'),
    ('Opuntioid cacti (group unspecified)', array['Alinytjara Wiluṟara']::text[], '#1C41C8'),
    ('Parkinsonia', array['SA Arid Lands (SAAL)']::text[], '#73C81C'),
    ('Prickly acacia', array['SA Arid Lands (SAAL)']::text[], '#C81CA5'),
    ('Prickly pear (Opuntia spp.)', array['DEW', 'Eyre Peninsula', 'Riverland']::text[], '#1CC8B9'),
    ('Prickly pear (Opuntia stricta)', array['SA Arid Lands (SAAL)']::text[], '#C8871C'),
    ('Salvation Jane', array['Eyre Peninsula']::text[], '#551CC8'),
    ('Silverleaf nightshade', array['Alinytjara Wiluṟara', 'Eyre Peninsula']::text[], '#1CC822'),
    ('Skeleton weed', array['Eyre Peninsula']::text[], '#C81C48'),
    ('Three-corner jack', array['Eyre Peninsula', 'Riverland']::text[], '#1C7AC8'),
    ('Three-horned bedstraw', array['Eyre Peninsula']::text[], '#ADC81C'),
    ('Wheel cactus', array['SA Arid Lands (SAAL)']::text[], '#B21CC8'),
    ('White weeping broom', array['Eyre Peninsula']::text[], '#1CC880'),
    ('Wild olive', array['Eyre Peninsula']::text[], '#C84D1C'),
    ('Yellow burrweed', array['Eyre Peninsula']::text[], '#1C1DC8'),
    ('Yellow water lily', array['DEW', 'Riverland']::text[], '#4FC81C')
  ) as t(name, regions, colour) loop
    select id, name into hit, old from public.species
     where org_id = org and lower(name) = lower(w.name) order by (name = w.name) desc limit 1;
    if hit is null then
      insert into public.species (org_id, name, kind, regions, colour) values (org, w.name, 'weed', w.regions, w.colour);
    else
      update public.species
         set name = w.name,
             regions = (select array(select distinct unnest(regions || w.regions) order by 1)),
             aliases = case when old <> w.name and not (old = any(aliases)) then aliases || old else aliases end
       where id = hit;
    end if;
  end loop;

  -- an earlier copy of this file called DEW's region "DEW – SA River Murray Basin"
  update public.species set regions = array_replace(regions, 'DEW – SA River Murray Basin', 'DEW')
   where org_id = org and 'DEW – SA River Murray Basin' = any(regions);
  update public.clients set region = 'DEW' where org_id = org and region = 'DEW – SA River Murray Basin';

  -- Weed observations: a species and a point or polygon. Treatments stay as they are.
  insert into public.survey_types (org_id, name, geometry, purpose) values (org, 'Weeds', 'any', 'weeds')
  on conflict (org_id, name) do update set purpose = 'weeds', active = true;
  insert into public.survey_activities (org_id, survey_type_id, name, record_type, geometry, species_rule, species_kinds, sort)
  select org, t.id, 'Weed observation', 'observation', 'point_or_polygon', 'pick', '{weed}', 1
  from public.survey_types t where t.org_id = org and t.name = 'Weeds'
  on conflict do nothing;
end $$;

-- Check: 50 or more weeds, and the clients' regions
select count(*) filter (where kind = 'weed') as weeds,
       count(*) filter (where kind = 'weed' and regions <> '{}') as weeds_with_regions
from public.species where org_id = (select id from public.organisations where name = 'FieldPoint Environmental');
select code, name, region from public.clients order by code;
