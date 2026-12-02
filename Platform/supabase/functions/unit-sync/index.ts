// EcoSyncField units talking to the platform. Supabase Edge Function "unit-sync".
// Deploy with "Verify JWT" OFF: units sign in with their own key, not a user login.
//
//   Header on every request:   x-unit-key: esu_...   (made on the Team page; one per unit)
//
//   GET  /functions/v1/unit-sync         the lists for the unit's drop-downs:
//        { unit, version, jobs[], species[], methods[] }
//   POST /functions/v1/unit-sync         records the unit has logged:
//        { firmware?, points[], lines[], areas[], tracks[] }   ->  { ok, saved, rejected[], version }
//
// The full contract (fields, retries, examples) is in claude/ecosync_unit_sync_spec.md.
// A unit can only add records to its own organisation. It can't read records,
// change or delete anything, or see another organisation's lists.
// Sending the same record twice (same id) is harmless: the second copy is ignored.

type Env = (k: string) => string | undefined;
type Unit = { id: string; org_id: string; serial: string; name: string | null; active: boolean };

const MAX_ITEMS = 2000; // per request
const BATCH = 500;

const cors = {
  "access-control-allow-origin": "*",
  "access-control-allow-headers": "x-unit-key, content-type",
  "access-control-allow-methods": "GET, POST, OPTIONS",
};
const reply = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json", ...cors } });

export async function sha256hex(s: string): Promise<string> {
  const d = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(s));
  return [...new Uint8Array(d)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

// --- the database, with the service key (never leaves this function) ---------------

function db(env: Env) {
  const url = env("SUPABASE_URL")!, key = env("SUPABASE_SERVICE_ROLE_KEY")!;
  const h = (extra: Record<string, string> = {}) => ({ apikey: key, Authorization: `Bearer ${key}`, "content-type": "application/json", ...extra });
  async function call(path: string, init: RequestInit) {
    const r = await fetch(`${url}${path}`, init);
    const text = await r.text();
    const body = text ? JSON.parse(text) : null;
    if (!r.ok) throw new Error(`${path.split("?")[0]}: ${r.status} ${body?.message ?? text}`);
    return body;
  }
  return {
    get: (table: string, q: Record<string, string>) => call(`/rest/v1/${table}?${new URLSearchParams(q)}`, { headers: h() }),
    /** Insert; rows already there (same org, source, source_ref) are left as they are. */
    insert: (table: string, rows: unknown[]) =>
      call(`/rest/v1/${table}?${new URLSearchParams({ on_conflict: "org_id,source,source_ref" })}`, {
        method: "POST", headers: h({ Prefer: "resolution=ignore-duplicates,return=minimal" }), body: JSON.stringify(rows),
      }),
    patch: (table: string, q: Record<string, string>, body: unknown) =>
      call(`/rest/v1/${table}?${new URLSearchParams(q)}`, { method: "PATCH", headers: h({ Prefer: "return=minimal" }), body: JSON.stringify(body) }),
    rpc: (fn: string, body: unknown) => call(`/rest/v1/rpc/${fn}`, { method: "POST", headers: h(), body: JSON.stringify(body) }),
  };
}

// --- checking what a unit sends ------------------------------------------------------

const isUuid = (v: unknown) => typeof v === "string" && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(v);
const okLonLat = (p: unknown): p is [number, number] =>
  Array.isArray(p) && p.length >= 2 && Number.isFinite(p[0]) && Number.isFinite(p[1]) && Math.abs(p[0]) <= 180 && Math.abs(p[1]) <= 90;
const fmt = (n: number) => +n.toFixed(8);
const pt = (p: number[]) => `${fmt(p[0])} ${fmt(p[1])}`;

/** A time as ISO: epoch milliseconds or an ISO string with a time zone. Not before 2020, not more than a day ahead. */
export function when(v: unknown): string | null {
  const ms = typeof v === "number" ? v : typeof v === "string" && /T.*(Z|[+-]\d\d:?\d\d)$/.test(v) ? Date.parse(v) : NaN;
  if (!Number.isFinite(ms) || ms < Date.UTC(2020, 0, 1) || ms > Date.now() + 864e5) return null;
  return new Date(ms).toISOString();
}

export interface Lists { jobs: Set<string>; species: Map<string, string | null>; methods: Set<string> }
type Rejected = { kind: string; id: unknown; why: string };

const GEOM_WHY = { points: "lon/lat missing or out of range", lines: "coords need 2+ [lon, lat]", areas: "rings need 3+ [lon, lat]" };

/** A record's shape as EWKT: points use lon/lat, lines coords, areas rings. Null if it doesn't make sense. */
export function geomOf(kind: "points" | "lines" | "areas", r: any): string | null {
  if (kind === "points") return okLonLat([r?.lon, r?.lat]) ? `SRID=4326;POINT(${pt([r.lon, r.lat])})` : null;
  if (kind === "lines") {
    return Array.isArray(r?.coords) && r.coords.length >= 2 && r.coords.every(okLonLat) ? `SRID=4326;MULTILINESTRING((${r.coords.map(pt).join(",")}))` : null;
  }
  const rings: number[][][] | null = Array.isArray(r?.rings) && r.rings.length ? r.rings : null;
  if (!rings || !rings.every((g) => Array.isArray(g) && g.length >= 3 && g.every(okLonLat))) return null;
  const closed = rings.map((g) => (g[0][0] === g[g.length - 1][0] && g[0][1] === g[g.length - 1][1] ? g : [...g, g[0]]));
  return closed.every((g) => g.length >= 4) ? `SRID=4326;MULTIPOLYGON(((${closed.map((g) => g.map(pt).join(",")).join("),(")})))` : null;
}

// --- survey records (022_survey_activities.sql) ----------------------------------------

export interface Activity {
  id: string; survey_type_id: string; geometry: "point" | "line" | "polygon" | "point_or_polygon";
  species_rule: "fixed" | "pick" | "optional" | "none"; species_id: string | null; species_kinds: string[];
  value_type: "number" | "text" | null;
}
export interface SurveyLists { jobs: Set<string>; activities: Map<string, Activity>; species: Map<string, string> /* id -> kind */ }

/** One survey record into a survey_records row, or the reason it can't be saved. */
export function surveyRow(r: any, unit: Unit, l: SurveyLists): { row?: any; why?: string } {
  if (typeof r?.id !== "string" && typeof r?.id !== "number") return { why: "id missing" };
  const id = String(r.id).slice(0, 80);
  const at = when(r.at);
  if (!at) return { why: "at missing or not a sensible time" };
  const a = l.activities.get(r.activity);
  if (!a) return { why: "activity not found in this organisation" };
  if (r.job != null && !l.jobs.has(r.job)) return { why: "job not found in this organisation" };

  // the shape the activity is recorded as
  const kind = r.rings != null ? "areas" : r.coords != null ? "lines" : "points";
  const allowed = { point: ["points"], line: ["lines"], polygon: ["areas"], point_or_polygon: ["points", "areas"] }[a.geometry];
  if (!allowed.includes(kind)) return { why: `this activity is recorded as a ${a.geometry.replace(/_/g, " ")}` };
  const geom = geomOf(kind, r);
  if (!geom) return { why: GEOM_WHY[kind] };

  // the species that goes with it
  let species: string | null = null;
  if (a.species_rule === "fixed") species = a.species_id;
  else if (a.species_rule === "pick" || a.species_rule === "optional") {
    if (r.species != null) {
      const k = l.species.get(r.species);
      if (!k) return { why: "species not found in this organisation" };
      if (a.species_kinds.length && !a.species_kinds.includes(k)) return { why: `species isn't one of this activity's kinds (${a.species_kinds.join(", ")})` };
      species = r.species;
    }
    if (a.species_rule === "pick" && !species && !(typeof r.species_text === "string" && r.species_text.trim())) return { why: "this activity needs a species" };
  }

  const num = (v: unknown) => (typeof v === "number" && Number.isFinite(v) ? v : null);
  if (r.value != null && a.value_type === "number" && num(r.value) == null) return { why: "value must be a number" };
  const other = typeof r.species_text === "string" && r.species_text.trim() && !species ? r.species_text.trim().slice(0, 80) : null;
  const notes = [other ? `Species not in list: ${other}` : null, typeof r.notes === "string" ? r.notes.trim().slice(0, 500) : null].filter(Boolean).join(" · ") || null;
  return {
    row: {
      org_id: unit.org_id, unit_id: unit.id, job_id: r.job ?? null, survey_type_id: a.survey_type_id, activity_id: a.id,
      species_id: species, surveyed_at: at, accuracy_m: num(r.acc), count: Number.isInteger(r.count) ? r.count : null,
      value: a.value_type === "number" ? num(r.value) : null,
      value_text: a.value_type === "text" && typeof r.value === "string" ? r.value.trim().slice(0, 200) || null : null,
      notes, source: "unit", source_ref: `${unit.serial}:${id}`, geom,
    },
  };
}

/** One record into a table row, or the reason it can't be saved. */
export function recordRow(kind: "points" | "lines" | "areas", r: any, unit: Unit, lists: Lists): { row?: any; why?: string } {
  if (typeof r?.id !== "string" && typeof r?.id !== "number") return { why: "id missing" };
  const id = String(r.id).slice(0, 80);
  const at = when(r.at);
  if (!at) return { why: "at missing or not a sensible time" };
  if (r.job != null && !lists.jobs.has(r.job)) return { why: "job not found in this organisation" };
  if (r.species != null && !lists.species.has(r.species)) return { why: "species not found in this organisation" };
  if (r.method != null && !lists.methods.has(r.method)) return { why: "method not found in this organisation" };

  const geom = geomOf(kind, r);
  if (!geom) return { why: GEOM_WHY[kind] };

  const other = typeof r.species_text === "string" && r.species_text.trim() ? r.species_text.trim().slice(0, 80) : null;
  const notes = [other ? `Species not in list: ${other}` : null, typeof r.notes === "string" ? r.notes.trim().slice(0, 500) : null].filter(Boolean).join(" · ") || null;
  const num = (v: unknown) => (typeof v === "number" && Number.isFinite(v) ? v : null);
  return {
    row: {
      org_id: unit.org_id, unit_id: unit.id, job_id: r.job ?? null, species_id: r.species ?? null,
      // no method chosen: the species' usual one
      method_id: r.method ?? (r.species ? lists.species.get(r.species) ?? null : null),
      treated_at: at, accuracy_m: num(r.acc), quantity: num(r.qty),
      run_id: r.run == null ? null : String(r.run).slice(0, 40), capture_mode: typeof r.mode === "string" ? r.mode.slice(0, 20) : null,
      notes, source: "unit", source_ref: `${unit.serial}:${id}`, geom,
    },
  };
}

// --- the two requests ------------------------------------------------------------------

async function lists(d: ReturnType<typeof db>, unit: Unit) {
  const q = { org_id: `eq.${unit.org_id}` };
  // newer columns first; the plainer select keeps an older database working
  const either = (table: string, query: Record<string, string>, select: string, older: string) =>
    d.get(table, { ...query, select }).catch(() => d.get(table, { ...query, select: older }));
  const [jobs, clients, allSpecies, methods, types, acts] = await Promise.all([
    d.get("jobs", { ...q, active: "is.true", select: "id,job_number,title,property_address,client_id", order: "job_number" }),
    d.get("clients", { ...q, select: "id,region" }).catch(() => []), // region arrives with 023
    either("species", { ...q, active: "is.true", order: "name" }, "id,name,kind,default_method_id,regions", "id,name,kind,default_method_id"),
    // weed methods only: no baiting or trapping, and no "Observation" - weeds seen go in as observations
    d.get("control_methods", { ...q, active: "is.true", applies_to: "eq.weed", select: "id,name", order: "name" }),
    either("survey_types", { ...q, active: "is.true", order: "name" }, "id,name,purpose", "id,name").catch(() => []), // before 022
    d.get("survey_activities", { ...q, active: "is.true", order: "sort,name",
      select: "id,survey_type_id,grp,name,record_type,geometry,species_rule,species_id,species_kinds,value_type,value_label,value_unit" }).catch(() => []),
  ]);
  const species = allSpecies.filter((s: any) => (s.kind ?? "weed") === "weed"); // weed control lists weeds only
  const SHAPE = { point: "point", line: "line", polygon: "area", point_or_polygon: "point_or_area" } as const;
  const activity = (a: any) => ({
    id: a.id, group: a.grp ?? null, name: a.name, type: a.record_type, shape: SHAPE[a.geometry as keyof typeof SHAPE],
    species: a.species_rule === "fixed" ? a.species_id : null,
    pick: a.species_rule === "pick" ? "required" : a.species_rule === "optional" ? "optional" : null,
    kinds: a.species_rule === "pick" || a.species_rule === "optional" ? a.species_kinds : [],
    value: a.value_type ? { type: a.value_type, label: a.value_label ?? null, unit: a.value_unit ?? null } : null,
  });
  // only surveys that have something to record; the "weeds" one belongs to weed control
  const surveys = types
    .filter((t: any) => (t.purpose ?? "survey") === "survey")
    .map((t: any) => ({ id: t.id, name: t.name, activities: acts.filter((a: any) => a.survey_type_id === t.id).map(activity) }))
    .filter((t: any) => t.activities.length);
  const weedTypes = new Set(types.filter((t: any) => t.purpose === "weeds").map((t: any) => t.id));
  const weed_observations = acts.filter((a: any) => weedTypes.has(a.survey_type_id)).map(activity);
  const regionOf = new Map(clients.map((c: any) => [c.id, c.region ?? null]));
  // General lines (Fence line, Survey effort line): no survey, no species, offered in every mode
  const general = acts.filter((a: any) => !a.survey_type_id).map(activity);
  const body = {
    // The unit's job list shows the job number only (Jayme, 24 Nov 2026). title stays in
    // the reply, always null, so firmware that reads it still works.
    // region: the client's (landscape board's), so the unit can list that region's weeds first
    jobs: jobs.map((j: any) => ({ id: j.id, number: j.job_number, title: null, site: j.property_address || null, region: regionOf.get(j.client_id) ?? null })),
    species: species.map((s: any) => ({ id: s.id, name: s.name, method: s.default_method_id ?? null, regions: s.regions ?? [] })),
    methods: methods.map((m: any) => ({ id: m.id, name: m.name })),
    // Surveys: pick the survey, then the activity (and a species when it asks for one).
    // Weed control records Treatments (species + method, as above) or Observations (these)
    weed_observations,
    general,
    surveys,
    survey_species: surveys.length || weed_observations.length ? allSpecies.map((s: any) => ({ id: s.id, name: s.name, kind: s.kind ?? "weed" })) : [],
  };
  // changes whenever a list changes, so a unit knows when to download them again
  const version = (await sha256hex(JSON.stringify(body))).slice(0, 12);
  return { version, ...body, _acts: acts as any[], _species: allSpecies as any[] };
}

export async function handle(req: Request, env: Env): Promise<Response> {
  if (req.method === "OPTIONS") return new Response(null, { headers: cors });
  if (req.method !== "GET" && req.method !== "POST") return reply({ ok: false, error: "Use GET for the lists or POST to send records" }, 405);
  const key = req.headers.get("x-unit-key") ?? "";
  if (!/^esu_[A-Za-z0-9_-]{20,}$/.test(key)) return reply({ ok: false, error: "x-unit-key header missing or not a unit key" }, 401);

  const d = db(env);
  const found: Unit[] = await d.get("units", { key_hash: `eq.${await sha256hex(key)}`, select: "id,org_id,serial,name,active" });
  const unit = found[0];
  if (!unit) return reply({ ok: false, error: "Unknown unit key - make a new one on the Team page" }, 401);
  if (!unit.active) return reply({ ok: false, error: "This unit is turned off on the Team page" }, 403);

  const l = await lists(d, unit);
  const { _acts, _species, ...listsBody } = l;
  if (req.method === "GET") return reply({ ok: true, unit: { serial: unit.serial, name: unit.name }, ...listsBody });

  let body: any;
  try { body = await req.json(); } catch { return reply({ ok: false, error: "Body isn't JSON" }, 400); }
  const groups = { points: body?.points ?? [], lines: body?.lines ?? [], areas: body?.areas ?? [], tracks: body?.tracks ?? [], surveys: body?.surveys ?? [] };
  if (Object.values(groups).some((g) => !Array.isArray(g))) return reply({ ok: false, error: "points, lines, areas, tracks and surveys must be lists" }, 400);
  if (Object.values(groups).reduce((n, g) => n + g.length, 0) > MAX_ITEMS) return reply({ ok: false, error: `At most ${MAX_ITEMS} items per request - send the rest in another` }, 413);

  const known: Lists = {
    jobs: new Set(l.jobs.map((j) => j.id)),
    species: new Map(l.species.map((s) => [s.id, s.method])),
    methods: new Set(l.methods.map((m) => m.id)),
  };
  // A job, species or method taken off the lists since the unit downloaded them still
  // takes records already logged against it - as long as it's this organisation's.
  const ids = (k: string) => [...new Set([...groups.points, ...groups.lines, ...groups.areas, ...groups.tracks, ...groups.surveys].map((r: any) => r?.[k]).filter(isUuid))] as string[];
  const surveyKnown: SurveyLists = {
    jobs: known.jobs,
    activities: new Map(_acts.map((a: any) => [a.id, a])),
    species: new Map(_species.map((s: any) => [s.id, s.kind ?? "weed"])),
  };
  // the weed lists only hold weeds, but a weed record may name any of the organisation's species
  for (const s of _species) if (!known.species.has(s.id)) known.species.set(s.id, s.default_method_id ?? null);
  const late = async (k: string, table: string, has: (id: string) => boolean, add: (row: any) => void, select = "id") => {
    const missing = ids(k).filter((id) => !has(id));
    if (missing.length) for (const r of await d.get(table, { org_id: `eq.${unit.org_id}`, id: `in.(${missing.join(",")})`, select })) add(r);
  };
  await Promise.all([
    late("job", "jobs", (id) => known.jobs.has(id), (r) => known.jobs.add(r.id)),
    late("species", "species", (id) => known.species.has(id), (r) => {
      known.species.set(r.id, r.default_method_id ?? null);
      surveyKnown.species.set(r.id, r.kind ?? "weed");
    }, "id,kind,default_method_id"),
    late("method", "control_methods", (id) => known.methods.has(id), (r) => known.methods.add(r.id)),
    late("activity", "survey_activities", (id) => surveyKnown.activities.has(id), (r) => surveyKnown.activities.set(r.id, r),
      "id,survey_type_id,geometry,species_rule,species_id,species_kinds,value_type"),
  ]);

  const rejected: Rejected[] = [];
  const saved: Record<string, number> = { points: 0, lines: 0, areas: 0, tracks: 0, surveys: 0 };
  const TABLE = { points: "treatment_points", lines: "treatment_lines", areas: "treatment_areas" } as const;
  for (const kind of ["points", "lines", "areas"] as const) {
    const rows: any[] = [];
    for (const r of groups[kind]) {
      const { row, why } = recordRow(kind, r, unit, known);
      if (row) rows.push(row); else rejected.push({ kind, id: r?.id ?? null, why: why! });
    }
    for (let i = 0; i < rows.length; i += BATCH) await d.insert(TABLE[kind], rows.slice(i, i + BATCH));
    saved[kind] = rows.length;
  }

  const srows: any[] = [];
  for (const r of groups.surveys) {
    const { row, why } = surveyRow(r, unit, surveyKnown);
    if (row) srows.push(row); else rejected.push({ kind: "surveys", id: r?.id ?? null, why: why! });
  }
  for (let i = 0; i < srows.length; i += BATCH) await d.insert("survey_records", srows.slice(i, i + BATCH));
  saved.surveys = srows.length;

  for (const t of groups.tracks) {
    const pts = Array.isArray(t?.points) ? t.points.filter((p: any) => okLonLat(p) && when(p[2])) : [];
    if (t?.run == null || pts.length < 2) { rejected.push({ kind: "tracks", id: t?.run ?? null, why: "run and 2+ [lon, lat, time] points needed" }); continue; }
    if (t.job != null && !known.jobs.has(t.job)) { rejected.push({ kind: "tracks", id: t.run, why: "job not found in this organisation" }); continue; }
    pts.sort((a: number[], b: number[]) => a[2] - b[2]);
    await d.rpc("unit_track_append", {
      org: unit.org_id, unit: unit.id, job: t.job ?? null, ref: `${unit.serial}:track:${String(t.run).slice(0, 40)}`,
      piece: `SRID=4326;LINESTRING(${pts.map(pt).join(",")})`, t0: when(pts[0][2]), t1: when(pts[pts.length - 1][2]),
    });
    saved.tracks++;
  }

  await d.patch("units", { id: `eq.${unit.id}` }, {
    last_sync_at: new Date().toISOString(),
    ...(typeof body.firmware === "string" ? { firmware: body.firmware.slice(0, 40) } : {}),
  });
  return reply({ ok: true, saved, rejected, version: l.version });
}

const deno = (globalThis as any).Deno;
if (deno?.serve) deno.serve((req: Request) => handle(req, (k) => deno.env.get(k)).catch((e) => reply({ ok: false, error: String(e?.message ?? e) }, 500)));
