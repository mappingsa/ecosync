"""Make 028_mosquito_import.sql from the ArcGIS export of the Mosquito Sites layer.

Clean-up (agreed with Jayme 29 Nov 2026):
- 'test' row left out
- sites at 0,0 left out (no location)
- R2L1 and REN-004: the older copy is retired (kept, off the map)
- 'OLD - REN-001' and 'old BER-002' retired (old positions of moved traps)
- R5L2, R5L3, R4L10, R4L11: both copies kept; the older (or, on a tie, the higher
  OBJECTID) is renamed <code>-B
Each site gets one visit from its current values, dated Time_Stamp, else EditDate
(marked date_approx). Sites with no visit values get no visit.
Treatment: Briquets as a count; Pellets and ProSand in grams, amount not recorded
in the old data, so null.
"""
import json, re, sys
import pandas as pd

SRC, COMBINED, OUT = sys.argv[1], sys.argv[2], sys.argv[3]
o = pd.read_excel(SRC)
c = pd.read_excel(COMBINED)[['GlobalID', 'Type']].rename(columns={'Type': 'Type_c'})
o = o.merge(c, on='GlobalID', how='left')
o['Type'] = o['Type'].fillna(o['Type_c'])

report = []
skip, retire, rename = set(), {}, {}
for _, r in o.iterrows():
    s = str(r.Site).strip()
    if s.lower() == 'test':
        skip.add(r.GlobalID); report.append(f'left out: "{s}" (test row)')
    elif (r.Latitude == 0 or r.Longitude == 0 or pd.isna(r.Latitude)):
        skip.add(r.GlobalID); report.append(f'left out: {s} (no location, 0,0)')
    elif re.match(r'^\s*old\b', s, re.I):
        retire[r.GlobalID] = 'Old position of a moved trap'

o['site_key'] = o.Site.astype(str).str.strip()
live = o[~o.GlobalID.isin(skip) & ~o.GlobalID.isin(retire)]
for code, g in live.groupby('site_key'):
    if len(g) < 2: continue
    g = g.sort_values(['EditDate', 'OBJECTID'], ascending=[False, True])  # OBJECTID isn't unique in this combined export; GlobalID is
    newer, older = g.iloc[0], g.iloc[1]
    if code in ('R2L1', 'REN-004'):
        retire[older.GlobalID] = f'Duplicate of {code} (older copy)'
    else:
        rename[older.GlobalID] = f'{code}-B'
for gid, why in retire.items():
    report.append(f'retired: {o.loc[o.GlobalID == gid, "site_key"].iloc[0]} ({gid}) - {why}')
for gid, new in rename.items():
    report.append(f'renamed: {o.loc[o.GlobalID == gid, "site_key"].iloc[0]} ({gid}) -> {new}')

def nz(v):
    if v is None or (isinstance(v, float) and pd.isna(v)) or v is pd.NaT: return None
    if isinstance(v, str):
        v = re.sub(r'\s+', ' ', v).strip()
        return v or None
    return v

def ts(v):
    v = nz(v)
    return None if v is None or pd.isna(v) else pd.Timestamp(v).tz_localize('UTC').isoformat()

def treatments(r):
    t = (nz(r.Treatment) or '').lower()
    amt = nz(r.Treatment_Amount)
    text = f"{amt or ''} {nz(r.Comment) or ''}".lower()
    out = []
    briq = None
    if amt is not None:
        m = re.search(r'(\d+)\s*briq', str(amt).lower()) or (re.fullmatch(r'\s*(\d+)\s*', str(amt)) if t == 'briquet' else None)
        if m: briq = int(m.group(1))
    if t == 'briquet' or briq or re.search(r'\bbriq', str(amt or '').lower()):
        if briq != 0: out.append({'product': 'ProLink XR Briquets', 'amount': briq, 'unit': 'count'})
    if t == 'pellets' or re.search(r'pellet', text):
        out.append({'product': 'ProLink Pellets', 'amount': None, 'unit': 'g'})
    if re.search(r'\bsand\b', text):
        out.append({'product': 'ProLink ProSand', 'amount': None, 'unit': 'g'})
    return out

sites, visits = [], []
for _, r in o.iterrows():
    if r.GlobalID in skip: continue
    code = rename.get(r.GlobalID, r.site_key)
    attrs = {k: v for k, v in {
        'site': code, 'lga': nz(r.LGA), 'type': nz(r.Type), 'description': nz(r.Descriptio),
    }.items() if v is not None}
    gnss = None
    if nz(r.esrignss_latitude) and nz(r.esrignss_longitude) and r.esrignss_latitude != 0:
        gnss = f'POINT({r.esrignss_longitude:.8f} {r.esrignss_latitude:.8f})'
    sites.append(dict(
        ref=r.GlobalID, attrs=attrs, geom=f'POINT({r.Longitude:.8f} {r.Latitude:.8f})', gnss=gnss,
        created_at=ts(r.CreationDate), created_by=nz(r.Creator), updated_at=ts(r.EditDate), updated_by=nz(r.Editor),
        retired=retire.get(r.GlobalID)))
    va = {k: v for k, v in {
        'activity': nz(r.Activity), 'water': nz(r.Water), 'risk': nz(r.Risk),
        'mosquito_count': None if nz(r.Mosquito_Count) is None else int(r.Mosquito_Count),
        'comment': nz(r.Comment),
    }.items() if v is not None}
    tr = treatments(r)
    amt_text = nz(r.Treatment_Amount)
    if amt_text and not re.fullmatch(r'\d+', str(amt_text)):
        va['treatment_note'] = f'ArcGIS amount: {amt_text}'
    when, approx = ts(r.Time_Stamp), False
    if when is None: when, approx = ts(r.EditDate) or ts(r.CreationDate), True
    if va or tr:
        visits.append(dict(ref=r.GlobalID, at=when, approx=approx, attrs=va, tr=tr, by=nz(r.Editor)))

def q(v): return 'null' if v is None else "'" + str(v).replace("'", "''") + "'"
def j(v): return q(json.dumps(v, ensure_ascii=False)) + '::jsonb'

site_rows = ',\n    '.join(
    f"({q(s['ref'])}, {j(s['attrs'])}, {q(s['geom'])}, {q(s['gnss'])}, {q(s['created_at'])}::timestamptz, {q(s['created_by'])}, "
    f"{q(s['updated_at'])}::timestamptz, {q(s['updated_by'])}, {q(s['retired'])})" for s in sites)
visit_rows = ',\n    '.join(
    f"({q(v['ref'])}, {q(v['at'])}::timestamptz, {str(v['approx']).lower()}, {j(v['attrs'])}, {j(v['tr'])}, {q(v['by'])})" for v in visits)

n_live = sum(1 for s in sites if not s['retired'])
sql = f"""-- 028: Mosquito Sites - import from the ArcGIS layer (export of 29 Nov 2026). Run after 027.
-- SQL Editor > New query > paste all of this > Run. Safe to run again: sites are matched
-- on their ArcGIS GlobalID, so a later export updates them instead of adding copies,
-- and a site or visit already changed in EcoSync is left alone.
--
-- {n_live} sites on the map, {len(retire)} retired (kept, off the map), {len(skip)} left out, {len(visits)} visits.
--
-- Clean-up:
{chr(10).join('--   ' + x for x in report)}
--
-- Each site gets one visit from its current ArcGIS values, dated Time_Stamp where it
-- was recorded, otherwise the last edit date (marked "date approximate"). The Loxton
-- Waikerie sites from the older layer have no dates at all; their visit is "date not recorded".
-- Pellet and ProSand amounts weren't recorded in ArcGIS, so they come in as "amount
-- not recorded"; anything typed in Treatment_Amount that wasn't a plain number is kept
-- in the visit as a note.

do $$
declare
  org uuid;
  lyr uuid;
  pid jsonb;
  n int;
begin
  select id into org from public.organisations where name = 'FieldPoint Environmental';
  select id into lyr from public.layers where org_id = org and name = 'Mosquito Sites';
  if lyr is null then raise exception 'Run 027_site_layers.sql first'; end if;
  select jsonb_object_agg(name, id) into pid from public.products where org_id = org and category = 'mosquito';

  create temp table s_in (ref text, attrs jsonb, geom text, gnss text, created_at timestamptz, created_by text,
                          updated_at timestamptz, updated_by text, retired text) on commit drop;
  insert into s_in values
    {site_rows};

  -- new sites; sites still as imported get the latest ArcGIS values
  insert into public.layer_features (org_id, layer_id, geom, gnss_geom, attrs, source, source_ref,
                                     created_at, created_by, updated_at, updated_by, retired_at, retired_why)
  select org, lyr, st_setsrid(st_geomfromtext(s.geom), 4326), st_setsrid(st_geomfromtext(s.gnss), 4326), s.attrs,
         'arcgis', s.ref, coalesce(s.created_at, now()), s.created_by, coalesce(s.updated_at, now()), s.updated_by,
         case when s.retired is not null then now() end, s.retired
  from s_in s
  on conflict (layer_id, source_ref) where source_ref is not null do update
    set geom = excluded.geom, gnss_geom = excluded.gnss_geom, attrs = excluded.attrs, updated_by = excluded.updated_by,
        retired_at = coalesce(layer_features.retired_at, excluded.retired_at), retired_why = coalesce(layer_features.retired_why, excluded.retired_why)
    where layer_features.source = 'arcgis' and position('@' in coalesce(layer_features.updated_by, '')) = 0; -- not yet edited in EcoSync (EcoSync edits are stamped with an email)
  get diagnostics n = row_count;
  raise notice 'Mosquito sites added or updated: %', n;

  create temp table v_in (ref text, at timestamptz, approx boolean, attrs jsonb, tr jsonb, by text) on commit drop;
  insert into v_in values
    {visit_rows};

  insert into public.layer_visits (org_id, layer_id, feature_id, visited_at, date_approx, attrs, treatments,
                                   source, source_ref, created_by, updated_by)
  select org, lyr, f.id, v.at, v.approx, v.attrs,
         coalesce((select jsonb_agg(t || jsonb_build_object('product_id', pid -> (t ->> 'product'))) from jsonb_array_elements(v.tr) t), '[]'::jsonb),
         'arcgis', 'arcgis:' || coalesce(to_char(v.at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS'), 'undated'), v.by, v.by
  from v_in v join public.layer_features f on f.layer_id = lyr and f.source_ref = v.ref
  on conflict (feature_id, source_ref) where source_ref is not null do nothing;
  get diagnostics n = row_count;
  raise notice 'Mosquito visits added: %', n;
end $$;

select count(*) filter (where retired_at is null) as sites_on_map,
       count(*) filter (where retired_at is not null) as retired,
       (select count(*) from public.layer_visits v join public.layers l on l.id = v.layer_id where l.name = 'Mosquito Sites') as visits
from public.layer_features f join public.layers l on l.id = f.layer_id where l.name = 'Mosquito Sites';
"""
open(OUT, 'w').write(sql)
print('\n'.join(report))
print('sites', len(sites), 'live', n_live, 'retired', len(retire), 'skipped', len(skip), 'visits', len(visits),
      'with treatments', sum(1 for v in visits if v['tr']), 'approx dates', sum(1 for v in visits if v['approx']))
