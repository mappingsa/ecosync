-- EcoSync Data Platform - survey records on the map (run after 023).
-- SQL Editor > New query > paste all of this > Run. Safe to run again.
--
-- report_surveys: every survey record (pest animals, tree health, vegetation, weed
-- observations, and the general Survey effort / Fence lines) with its survey, activity,
-- species and value, ready for the map - like report_points does for treatments.
-- Sensitive species stay blurred to about 1 km for viewers, as in survey_records_shared.

create or replace view public.report_surveys with (security_invoker = true) as
select r.id, r.org_id, r.job_id,
       r.surveyed_at                                       as treated_at,
       j.job_number                                        as "Job_Number",
       (extract(epoch from r.surveyed_at) * 1000)::bigint  as treatment_time,
       case when r.survey_type_id is null and r.activity_id is not null then 'General'
            else coalesce(t.name, r.survey_type) end       as survey,
       coalesce(t.purpose, 'survey')                       as purpose,
       a.grp                                               as activity_group,
       a.name                                              as activity,
       coalesce(a.record_type, 'observation')              as record_type,
       s.name                                              as species,
       s.colour                                            as species_colour,
       r.species_id, r.count, r.value, a.value_label, a.value_unit, r.value_text, r.notes, r.source,
       b.blurred                                           as location_blurred,
       case when b.blurred then null else r.accuracy_m end as gps_accuracy_m,
       st_asgeojson(case when b.blurred then ST_SnapToGrid(ST_Centroid(r.geom), 0.01) else r.geom end, 7)::json as geometry
from public.survey_records r
cross join lateral (select public.blur_location(r.org_id, r.species_id) as blurred) b
left join public.survey_types t      on t.id = r.survey_type_id
left join public.survey_activities a on a.id = r.activity_id
left join public.species s           on s.id = r.species_id
left join public.jobs j              on j.id = r.job_id;

grant select on public.report_surveys to authenticated;
revoke all on public.report_surveys from anon;

create index if not exists survey_records_time_idx on public.survey_records (surveyed_at);
