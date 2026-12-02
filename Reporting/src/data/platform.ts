// The EcoSync Data Platform DataSource (Supabase: Postgres + PostGIS, Sydney).
// Like arcgis.ts, the ONLY file that knows this backend's REST API. Spray
// records are read through the report_* views (007_reporting_app.sql), which
// give the same field names as the ArcGIS layers, so the report code is
// unchanged. Everything goes through the signed-in person's own row-level
// security: they see and change only what their role allows.

import type { SharedMapInput, SharedMapRow } from "../share/shared";
import type { Layout } from "../print/layout";
import type { LayerDraft, Product, Project, Site, SiteLayer, SitePhoto, Treatment, Values, Visit } from "../layers/sites";
import { CONFIG, siteOrigin } from "../config";
import type { AttachmentInfo, Attributes, DataSource, Feature, Geometry, Job, Lookups, RecordId, TargetRow } from "./types";
import { joinList, splitList, toRecord, type DailyRecord } from "./dailySchema";
import { isOffline, OfflineError } from "./offline";
import { geomToEwkt } from "../workspace/importers";

export class PlatformError extends Error {}

const VIEWS = { points: "report_points", lines: "report_lines", polygons: "report_areas", tracks: "report_tracks" } as const;

/** The layers the map workspace can show. */
export type WorkspaceLayer = keyof typeof VIEWS;
/** The layers that can be drawn and edited (tracks come from the unit only). */
export type EditableLayer = "points" | "lines" | "polygons";
const TABLES: Record<EditableLayer, string> = { points: "treatment_points", lines: "treatment_lines", polygons: "treatment_areas" };

export type Role = "owner" | "editor" | "viewer";

export interface OrgInfo {
  id: string;
  name: string;
  logoUrl: string | null;
  disclaimer: string | null; // for printed and client maps; null = the standard wording
}

/** "/fpe_logo.png" ships with the app; anything else is in the public 'branding' bucket. */
export const logoUrl = (path: string | null | undefined) =>
  !path ? null : path.startsWith("/") ? path : `${CONFIG.platform.url}/storage/v1/object/public/branding/${path}`;

export interface UnitRow {
  id: string;
  serial: string;
  name: string | null;
  firmware: string | null;
  last_sync_at: string | null;
  active: boolean;
  key_prefix: string | null; // first characters of its current key; null = no key yet
  key_made_at: string | null;
}
const UNIT_COLS = "id,serial,name,firmware,last_sync_at,active,key_prefix,key_made_at";

/** Where EcoSyncField units send records and download their lists (unit-sync function). */
export const unitSyncUrl = () => `${CONFIG.platform.url}/functions/v1/unit-sync`;

export interface TeamMember {
  user_id: string;
  email: string;
  role: Role;
  job_ids: string[] | null;
  /** 030: limited to these projects (null = every project) */
  project_ids?: string[] | null;
  joined: string;
  last_sign_in: string | null;
  accepted: boolean;
}

export interface RefLayer {
  id: string;
  name: string;
  colour: string;
  feature_count: number;
  projection: string | null;
  source_file: string | null;
  created_at: string;
  /** 029_projects.sql: null = every project */
  project_id?: string | null;
}

/** The pick lists for the edit form, with ids. */
export interface Domains {
  jobs: { id: string; job_number: string; active: boolean }[];
  species: { id: string; name: string; default_method_id: string | null; active: boolean }[];
  methods: { id: string; name: string; active: boolean }[];
}

/** What the edit form changes. Leave a key out to keep it. */
export interface FeatureValues {
  job_id?: string | null;
  species_id?: string | null;
  method_id?: string | null;
  treated_at?: string; // ISO
  notes?: string | null;
  geom?: string; // EWKT
}
const PAGE = 1000; // the most Supabase returns per request
const SIGN_SECONDS = 6 * 3600; // file links stay valid this long

/** A table or view that a database update hasn't added yet. */
const notThereYet = (e: unknown) => /PGRST205|42P01|does not exist|Could not find the table|404/i.test(String((e as any)?.message ?? e));
const SIGNATURE = /^signature.*\.png$/i; // same rules as issueReport.ts
const PDF = /\.pdf$/i;

const norm = (s: unknown) => String(s ?? "").replace(/\s+/g, " ").trim().toUpperCase();
const txt = (v: unknown) => (v == null ? "" : String(v));
const orNull = (s: string | null | undefined) => (s && s.trim() ? s : null);

export function safeName(name: string): string {
  return name.replace(/[^A-Za-z0-9._-]+/g, "_").replace(/^_+|_+$/g, "") || "file";
}

export function guessType(name: string): string {
  const ext = name.toLowerCase().split(".").pop();
  return ({ jpg: "image/jpeg", jpeg: "image/jpeg", png: "image/png", pdf: "application/pdf" } as Record<string, string>)[ext ?? ""]
    ?? "application/octet-stream";
}

export function attachmentKind(name: string): "photo" | "signature" | "report" {
  return SIGNATURE.test(name) ? "signature" : PDF.test(name) ? "report" : "photo";
}

interface JobRef {
  id: string;
  job_number: string;
  aliases: string[] | null;
}

/** Database job sheet row -> the app's DailyRecord. */
export function rowToRecord(row: any, jobNumber: string): DailyRecord {
  return toRecord({
    ...row,
    job_number: jobNumber,
    entity: row.letterhead ?? "",
    operators: joinList(row.operators ?? []),
    equipment: joinList(row.equipment ?? []),
    chemicals: joinList(row.chemicals ?? []),
    updated_by: "", // a user id here, not a name
  }, row.id);
}

/** DailyRecord -> database columns (without org, job, id). */
export function recordToRow(r: DailyRecord): Record<string, unknown> {
  const num = (v: number | null) => (v == null || !Number.isFinite(v) ? null : v);
  return {
    record_date: r.record_date,
    letterhead: orNull(r.entity?.trim().toUpperCase()),
    start_time: orNull(r.start_time), end_time: orNull(r.end_time),
    operators: splitList(r.operators), equipment: splitList(r.equipment), chemicals: splitList(r.chemicals),
    tank_total_l: num(r.tank_total_l),
    start_temp_c: num(r.start_temp_c), start_rh_pct: num(r.start_rh_pct), start_wind_kmh: num(r.start_wind_kmh),
    start_wind_dir: orNull(r.start_wind_dir), start_delta_t: num(r.start_delta_t),
    end_temp_c: num(r.end_temp_c), end_rh_pct: num(r.end_rh_pct), end_wind_kmh: num(r.end_wind_kmh),
    end_wind_dir: orNull(r.end_wind_dir), end_delta_t: num(r.end_delta_t),
    weather_source: orNull(r.weather_source),
    observations: orNull(r.observations), flag_issues: orNull(r.flag_issues),
    status: r.status === "issued" ? "issued" : "draft",
  };
}

/**
 * Colours per species and method, in the shape of the old Targets table: one
 * row per species with its usual method first (methodOf() takes the first
 * method listed when a record has none), then a row for each method with its
 * own colour (Boxthorn sprayed = red).
 */
export function buildTargets(species: any[], methods: any[], overrides: any[]): TargetRow[] {
  const methodName = new Map(methods.map((m) => [m.id, m.name as string]));
  const out: TargetRow[] = [];
  for (const s of species) {
    const own = overrides.filter((o) => o.species_id === s.id);
    const def = s.default_method_id as string | null;
    const defColour = own.find((o) => o.method_id === def)?.colour ?? s.colour;
    out.push({ species: s.name, control_method: def ? methodName.get(def) ?? "" : "", colour: defColour });
    for (const o of own) {
      if (o.method_id !== def && methodName.has(o.method_id)) {
        out.push({ species: s.name, control_method: methodName.get(o.method_id)!, colour: o.colour });
      }
    }
  }
  return out;
}

export class PlatformSource implements DataSource {
  private jobsP: Promise<JobRef[]> | null = null;
  private urls = new Map<string, string>(); // attachment id -> signed link

  constructor(private token: () => Promise<string>, private userId: string) {}

  // --- plumbing ------------------------------------------------------------

  private async call(path: string, init: { method?: string; body?: unknown; raw?: Blob; prefer?: string; type?: string; upsert?: boolean } = {}): Promise<any> {
    const h: Record<string, string> = {
      apikey: CONFIG.platform.publishableKey,
      Authorization: `Bearer ${await this.token()}`,
    };
    if (init.prefer) h.Prefer = init.prefer;
    if (init.upsert) h["x-upsert"] = "true";
    let body: BodyInit | undefined;
    if (init.raw) {
      body = init.raw;
      h["Content-Type"] = init.type || "application/octet-stream";
    } else if (init.body !== undefined) {
      body = JSON.stringify(init.body);
      h["Content-Type"] = "application/json";
    }
    let r: Response;
    try {
      r = await fetch(`${CONFIG.platform.url}${path}`, { method: init.method ?? "GET", headers: h, body });
    } catch {
      throw new OfflineError(); // no signal: the caller can keep the change for later
    }
    const text = await r.text();
    let j: any = null;
    try { j = text ? JSON.parse(text) : null; } catch { j = text; }
    if (!r.ok) {
      const msg = (j && (j.message || j.error_description || j.error || j.msg)) || `${r.status} ${r.statusText}`;
      throw new PlatformError(`EcoSync database: ${msg}`);
    }
    return j;
  }

  private rest(table: string, params: Record<string, string>, init: Parameters<PlatformSource["call"]>[1] = {}) {
    return this.call(`/rest/v1/${table}?${new URLSearchParams(params)}`, init);
  }

  /** Every row, a page at a time. */
  private async all(table: string, params: Record<string, string>): Promise<any[]> {
    const out: any[] = [];
    for (;;) {
      const page: any[] = await this.rest(table, { ...params, limit: String(PAGE), offset: String(out.length) });
      out.push(...page);
      if (page.length < PAGE) return out;
    }
  }

  private memberP: Promise<{ org_id: string; role: Role; project_ids?: string[] | null }> | null = null;

  private member(): Promise<{ org_id: string; role: Role; project_ids?: string[] | null }> {
    // project_ids arrives with 030_project_access.sql; before that, ask without it
    const kept = `ecosync.member.${this.userId}`;
    this.memberP ??= this.rest("members", { select: "org_id,role,project_ids", user_id: `eq.${this.userId}` })
      .catch((e) => (isOffline(e) ? Promise.reject(e) : this.rest("members", { select: "org_id,role", user_id: `eq.${this.userId}` })))
      .then((rows: any[]) => {
        try { if (rows.length) localStorage.setItem(kept, JSON.stringify(rows[0])); } catch { /* private mode */ }
        return rows;
      }, (e) => {
        // in the field with no signal: who they were last time
        const last = (() => { try { return JSON.parse(localStorage.getItem(kept) || "null"); } catch { return null; } })();
        if (last && isOffline(e)) return [last];
        throw e;
      })
      .then((rows: any[]) => {
      if (!rows.length) {
        throw new PlatformError("Your account isn't in an organisation yet. Ask the owner to invite your email (see 007_reporting_app.sql).");
      }
      return rows[0];
    });
    this.memberP.catch(() => (this.memberP = null));
    return this.memberP;
  }

  private org(): Promise<string> {
    return this.member().then((m) => m.org_id);
  }

  /** owner / editor / viewer in this organisation. */
  async myRole(): Promise<Role> {
    return (await this.member()).role;
  }

  /** The projects this person is limited to (030), or null for every project. */
  async myProjectLimit(): Promise<string[] | null> {
    const p = (await this.member()).project_ids;
    return p && p.length ? p : null;
  }

  private jobs(): Promise<JobRef[]> {
    this.jobsP ??= this.all("jobs", { select: "id,job_number,aliases" });
    this.jobsP.catch(() => (this.jobsP = null));
    return this.jobsP;
  }

  private async job(jobNumber: string): Promise<JobRef | null> {
    const k = norm(jobNumber);
    return (await this.jobs()).find((j) => norm(j.job_number) === k || (j.aliases ?? []).some((a) => norm(a) === k)) ?? null;
  }

  // --- lookups and spray records -------------------------------------------

  async lookups(): Promise<Lookups> {
    const [jobs, species, methods, overrides, clients, lists] = await Promise.all([
      this.all("jobs", { select: "job_number,title,letterhead,property_address,owner_contact,default_equipment,default_chemicals,aliases,active,notes,clients(code)", order: "job_number" }),
      this.all("species", { select: "id,name,colour,default_method_id", active: "eq.true", order: "name" }),
      this.all("control_methods", { select: "id,name" }),
      this.all("species_method_colours", { select: "species_id,method_id,colour" }),
      this.all("clients", { select: "code,name" }),
      this.all("list_values", { select: "list,value", active: "eq.true", order: "list,value" }),
    ]);
    this.jobsP = null; // pick up new jobs on "Reload tables"
    const listMap = new Map<string, string[]>();
    for (const r of lists) listMap.set(r.list, [...(listMap.get(r.list) ?? []), r.value]);
    return {
      jobs: jobs.map((j): Job => ({
        job_number: txt(j.job_number),
        client_code: txt(j.clients?.code),
        entity: txt(j.letterhead),
        report_type: "",
        report_title: txt(j.title),
        property_address: txt(j.property_address),
        owner_contact: txt(j.owner_contact),
        default_equipment: txt(j.default_equipment),
        default_chemicals: txt(j.default_chemicals),
        targets: "",
        active: j.active ? "yes" : "no",
        notes: txt(j.notes),
        logo: "",
        aliases: joinList(j.aliases ?? []),
      })),
      targets: buildTargets(species, methods, overrides),
      clients: new Map(clients.map((c) => [txt(c.code).toUpperCase(), txt(c.name)])),
      lists: listMap,
      missing: [],
    };
  }

  async dayFeatures(layer: "points" | "polygons" | "lines", t0: number, t1: number): Promise<Feature[]> {
    return this.rangeFeatures(layer, t0, t1);
  }

  /** Every record on a layer with a time in [t0, t1) - any length of time, tracks included. */
  async rangeFeatures(layer: WorkspaceLayer, t0: number, t1: number): Promise<Feature[]> {
    const rows = await this.all(VIEWS[layer], {
      select: "*",
      and: `(treated_at.gte.${new Date(t0).toISOString()},treated_at.lt.${new Date(t1).toISOString()})`,
      order: "treated_at,id",
    });
    return rows.map(({ geometry, ...properties }) => ({
      type: "Feature" as const,
      geometry: (geometry ?? null) as Geometry | null,
      properties: properties as Attributes,
    }));
  }

  /**
   * Survey records (pest animals, tree health, vegetation, weed observations, general
   * lines) with a time in [t0, t1), from report_surveys (024_survey_map.sql). Before 024
   * is run there are none to show, so the map carries on without them.
   */
  async surveyFeatures(t0: number, t1: number): Promise<Feature[]> {
    let rows: any[];
    try {
      rows = await this.all("report_surveys", {
        select: "*",
        and: `(treated_at.gte.${new Date(t0).toISOString()},treated_at.lt.${new Date(t1).toISOString()})`,
        order: "treated_at,id",
      });
    } catch (e: any) {
      if (/report_surveys|PGRST205|42P01|does not exist|404/i.test(String(e?.message ?? e))) return [];
      throw e;
    }
    return rows.map(({ geometry, ...properties }) => ({
      type: "Feature" as const,
      geometry: (geometry ?? null) as Geometry | null,
      properties: properties as Attributes,
    }));
  }

  // --- editing ------------------------------------------------------------

  async domains(): Promise<Domains> {
    const [jobs, species, methods] = await Promise.all([
      this.all("jobs", { select: "id,job_number,active", order: "job_number" }),
      this.all("species", { select: "id,name,default_method_id,active", order: "name" }),
      this.all("control_methods", { select: "id,name,active", order: "name" }),
    ]);
    return { jobs, species, methods };
  }

  /** One record as the map shows it (after a save), or null if it's gone. */
  async featureById(layer: EditableLayer, id: string): Promise<Feature | null> {
    const rows = await this.rest(VIEWS[layer], { select: "*", id: `eq.${id}` });
    if (!rows.length) return null;
    const { geometry, ...properties } = rows[0];
    return { type: "Feature", geometry: geometry ?? null, properties };
  }

  /** A record drawn in the workspace. Returns its id. */
  async createFeature(layer: EditableLayer, v: FeatureValues & { geom: string; treated_at: string }): Promise<string> {
    const rows = await this.rest(TABLES[layer], { select: "id" }, {
      method: "POST",
      prefer: "return=representation",
      body: { ...v, org_id: await this.org(), source: "app", capture_mode: "drawn" },
    });
    if (!rows?.length) throw new PlatformError("Not saved: your role may not allow adding records.");
    return rows[0].id;
  }

  /** Change a record. From then on the ArcGIS import leaves it alone (009_editing.sql). */
  async updateFeature(layer: EditableLayer, id: string, v: FeatureValues): Promise<void> {
    const rows = await this.rest(TABLES[layer], { id: `eq.${id}`, select: "id" }, { method: "PATCH", body: v, prefer: "return=representation" });
    if (!rows?.length) throw new PlatformError("Not saved: the record wasn't found or your role doesn't allow editing.");
  }

  /** Two lines or two areas become one (dissolved in the database); the second is hidden. */
  async mergeRecords(layer: "lines" | "polygons", keep: string, other: string): Promise<void> {
    await this.rest("rpc/merge_records", {}, { method: "POST", body: { layer: layer === "polygons" ? "areas" : "lines", keep, other } });
  }

  /** Cut an area with a line (EWKT) drawn across it; returns the new pieces' ids (015_split_area.sql). */
  async splitArea(id: string, cut: string): Promise<string[]> {
    return (await this.rest("rpc/split_area", {}, { method: "POST", body: { area: id, cut } })) ?? [];
  }

  /** Hides a record (kept in the database, so the import can't bring it back). */
  async deleteFeature(layer: EditableLayer, id: string): Promise<void> {
    await this.updateFeature(layer, id, { deleted_at: new Date().toISOString() } as FeatureValues);
  }

  // --- the organisation and its logo (013_branding.sql) --------------------

  /** Name and logo of the signed-in person's organisation. */
  async myOrg(): Promise<OrgInfo> {
    const id = await this.org();
    // map_disclaimer arrives with 018_map_disclaimer.sql; work without it until then
    const rows = await this.rest("organisations", { id: `eq.${id}`, select: "id,name,logo_path,map_disclaimer" })
      .catch(() => this.rest("organisations", { id: `eq.${id}`, select: "id,name,logo_path" }));
    const r = rows[0] ?? { id, name: "", logo_path: null };
    return { id, name: r.name ?? "", logoUrl: logoUrl(r.logo_path), disclaimer: r.map_disclaimer ?? null };
  }

  /** Owners: the organisation's map disclaimer (null = the standard wording). */
  async setOrgDisclaimer(text: string | null): Promise<void> {
    const id = await this.org();
    const rows = await this.rest("organisations", { id: `eq.${id}`, select: "id" }, {
      method: "PATCH", body: { map_disclaimer: text?.trim() || null }, prefer: "return=representation",
    });
    if (!rows?.length) throw new PlatformError("Not changed: only owners can change the disclaimer.");
  }

  /** Owners: replace the organisation's logo (PNG, JPG or SVG, up to 1 MB). */
  async setOrgLogo(file: File | null): Promise<void> {
    const id = await this.org();
    let path: string | null = null;
    if (file) {
      if (file.size > 1024 * 1024) throw new PlatformError("That image is over 1 MB - use a smaller logo file.");
      if (!/^image\/(png|jpeg|svg\+xml|webp)$/.test(file.type)) throw new PlatformError("Use a PNG, JPG, SVG or WebP image.");
      const ext = file.type === "image/svg+xml" ? "svg" : file.type === "image/jpeg" ? "jpg" : file.type.split("/")[1];
      path = `${id}/logo-${Date.now()}.${ext}`;
      await this.call(`/storage/v1/object/branding/${path}`, { method: "POST", raw: file, type: file.type });
    }
    const rows = await this.rest("organisations", { id: `eq.${id}`, select: "id" }, { method: "PATCH", body: { logo_path: path }, prefer: "return=representation" });
    if (!rows?.length) throw new PlatformError("Not changed: only owners can change the logo.");
  }

  // --- the team (012_team.sql, team-invite function) ----------------------

  async teamMembers(): Promise<TeamMember[]> {
    return this.rest("rpc/team_members", {}, { method: "POST", body: { org: await this.org() } });
  }

  async setMember(userId: string, v: { role?: Role; job_ids?: string[] | null; project_ids?: string[] | null }): Promise<void> {
    const rows = await this.rest("members", { org_id: `eq.${await this.org()}`, user_id: `eq.${userId}`, select: "user_id" },
      { method: "PATCH", body: v, prefer: "return=representation" });
    if (!rows?.length) throw new PlatformError("Not changed: only owners can change the team.");
  }

  async removeMember(userId: string): Promise<void> {
    await this.rest("members", { org_id: `eq.${await this.org()}`, user_id: `eq.${userId}` }, { method: "DELETE" });
  }

  /** Invite by email (or add someone who already has an account). Returns what happened. */
  async invite(email: string, role: Role, jobIds: string[] | null, action: "invite" | "resend" = "invite", projectIds: string[] | null = null): Promise<"invited" | "added" | "resent" | "reset-sent"> {
    const r = await fetch(`${CONFIG.platform.url}/functions/v1/team-invite`, {
      method: "POST",
      headers: { apikey: CONFIG.platform.publishableKey, Authorization: `Bearer ${await this.token()}`, "Content-Type": "application/json" },
      body: JSON.stringify({ org_id: await this.org(), email, role, job_ids: jobIds, project_ids: projectIds, action, redirect_to: siteOrigin() }),
    });
    const j = await r.json().catch(() => ({}));
    if (!r.ok) throw new PlatformError(j.error || `The invite didn't go through (${r.status}).`);
    return j.status;
  }

  // --- EcoSyncField units (021_units.sql, unit-sync function) -------------

  async units(): Promise<UnitRow[]> {
    // the key columns arrive with 021; until then, list without them
    const org = `eq.${await this.org()}`;
    return this.rest("units", { org_id: org, select: UNIT_COLS, order: "serial" })
      .catch(() => this.rest("units", { org_id: org, select: "id,serial,name,firmware,last_sync_at", order: "serial" })
        .then((rows: any[]) => rows.map((r) => ({ ...r, active: true, key_prefix: null, key_made_at: null }))));
  }

  /** Owners: register a unit by its serial (as on its label and admin page). */
  async addUnit(serial: string, name: string | null): Promise<UnitRow> {
    const rows = await this.rest("units", { select: UNIT_COLS }, {
      method: "POST", body: { org_id: await this.org(), serial: serial.trim(), name: name?.trim() || null }, prefer: "return=representation",
    }).catch((e) => {
      throw /duplicate|unique|23505/i.test(String(e?.message)) ? new PlatformError(`${serial.trim()} is already registered.`) : e;
    });
    if (!rows?.length) throw new PlatformError("Not added: only owners can register units.");
    return rows[0];
  }

  async updateUnit(id: string, v: { name?: string | null; active?: boolean }): Promise<void> {
    const rows = await this.rest("units", { id: `eq.${id}`, select: "id" }, { method: "PATCH", body: v, prefer: "return=representation" });
    if (!rows?.length) throw new PlatformError("Not changed: only owners can change units.");
  }

  /** Owners: a new key for the unit. Shown once - the old key stops working straight away. */
  async newUnitKey(id: string): Promise<string> {
    return this.rest("rpc/unit_new_key", {}, { method: "POST", body: { unit: id } });
  }

  // --- reference layers (011_reference_layers.sql) -------------------------

  async refLayers(): Promise<RefLayer[]> {
    return this.all("reference_layers", { select: "*", order: "name" }); // * : project_id once 029 is run
  }

  /** A layer's features, each with its database id as properties._id. */
  async refFeatures(layerId: string): Promise<Feature[]> {
    const rows = await this.all("reference_features_json", { select: "id,props,geometry", layer_id: `eq.${layerId}`, order: "id" });
    return rows.map((r) => ({ type: "Feature" as const, geometry: r.geometry ?? null, properties: { ...(r.props ?? {}), _id: r.id } }));
  }

  /** Save an imported file as a shared layer. Returns the new layer's id. */
  async createRefLayer(
    meta: { name: string; colour: string; source_file: string; projection: string },
    features: { props: Attributes; ewkt: string }[],
    progress?: (done: number) => void,
  ): Promise<string> {
    const org = await this.org();
    const rows = await this.rest("reference_layers", { select: "id" }, {
      method: "POST", prefer: "return=representation", body: { ...meta, org_id: org, feature_count: features.length },
    });
    if (!rows?.length) throw new PlatformError("Not saved: your role may not allow adding layers.");
    const id: string = rows[0].id;
    try {
      for (let i = 0; i < features.length; i += 500) {
        await this.rest("reference_features", {}, {
          method: "POST", prefer: "return=minimal",
          body: features.slice(i, i + 500).map((f) => ({ layer_id: id, org_id: org, props: f.props, geom: f.ewkt })),
        });
        progress?.(Math.min(features.length, i + 500));
      }
    } catch (e) {
      await this.rest("reference_layers", { id: `eq.${id}` }, { method: "DELETE" }).catch(() => undefined); // no half-saved layers
      throw e;
    }
    return id;
  }

  async updateRefLayer(id: string, v: { name?: string; colour?: string }): Promise<void> {
    await this.rest("reference_layers", { id: `eq.${id}` }, { method: "PATCH", body: v });
  }

  async deleteRefLayer(id: string): Promise<void> {
    await this.rest("reference_layers", { id: `eq.${id}` }, { method: "DELETE" });
  }

  // --- map numbers and the register (019_map_register.sql) ----------------------

  /** Record a map in the register; returns its reference (the next 2026-004-M03, or `typedRef` as given). */
  async issueMapRef(m: { jobs: string[]; title: string; paper: string; compiled: string | null; typedRef?: string | null }): Promise<string> {
    return this.rest("rpc/issue_map_ref", {}, {
      method: "POST",
      body: { org: await this.org(), map_jobs: m.jobs, map_title: m.title, map_paper: m.paper, map_compiled: m.compiled, typed_ref: m.typedRef || null },
    });
  }

  /**
   * Like issueMapRef, but also returns the register row's id so the PDF can be
   * kept with it (020_map_pdfs.sql). Before 020 is run, the id is null.
   */
  async issueMap(m: { jobs: string[]; title: string; paper: string; compiled: string | null; typedRef?: string | null }): Promise<{ id: string | null; ref: string }> {
    const body = { org: await this.org(), map_jobs: m.jobs, map_title: m.title, map_paper: m.paper, map_compiled: m.compiled, typed_ref: m.typedRef || null };
    try {
      const r = await this.rest("rpc/issue_map", {}, { method: "POST", body });
      return { id: r?.id ?? null, ref: r.ref };
    } catch (e: any) {
      if (!/issue_map|404|PGRST202/.test(String(e?.message ?? e))) throw e;
      return { id: null, ref: await this.issueMapRef(m) };
    }
  }

  /** Keep the issued PDF with its register entry. */
  async uploadMapPdf(issueId: string, bytes: Uint8Array): Promise<void> {
    const path = `${await this.org()}/${issueId}.pdf`;
    await this.call(`/storage/v1/object/maps/${path}`, { method: "POST", raw: new Blob([bytes as BlobPart], { type: "application/pdf" }), type: "application/pdf" });
    await this.rest("rpc/attach_map_pdf", {}, { method: "POST", body: { issue: issueId, path } });
  }

  /** A short-lived link to download an issued PDF. */
  async mapPdfUrl(path: string): Promise<string> {
    const r: any = await this.call(`/storage/v1/object/sign/maps/${path}`, { method: "POST", body: { expiresIn: 600 } });
    const link: string = r.signedURL ?? r.signedUrl;
    return `${CONFIG.platform.url}/storage/v1${link.startsWith("/") ? "" : "/"}${link}`;
  }

  async mapIssues(): Promise<MapIssue[]> {
    return this.all("map_issues", { select: "*", order: "issued_at.desc" });
  }

  async updateMapIssue(id: string, v: { sent_to?: string | null; notes?: string | null }): Promise<void> {
    const rows = await this.rest("map_issues", { id: `eq.${id}`, select: "id" }, { method: "PATCH", prefer: "return=representation", body: v });
    if (!rows?.length) throw new PlatformError("Not saved: your role may not allow changing the register.");
  }

  // --- jobs (the Jobs page) ----------------------------------------------------

  async jobRows(): Promise<JobRow[]> {
    const cols = "id,job_number,client_id,letterhead,title,property_address,owner_contact,default_equipment,default_chemicals,aliases,active,notes";
    // project_no arrives with 019_map_register.sql
    return this.all("jobs", { select: `${cols},project_no`, order: "job_number" })
      .catch(() => this.all("jobs", { select: cols, order: "job_number" }));
  }

  async clientList(): Promise<{ id: string; code: string; name: string }[]> {
    return this.all("clients", { select: "id,code,name", order: "code" });
  }

  /** Add a job (id null) or change one. Renaming keeps the old number as an alias, so imports still match it. */
  async saveJob(id: string | null, v: Partial<JobRow>, old?: JobRow): Promise<JobRow> {
    const body: Record<string, unknown> = { ...v };
    delete body.id;
    if (old && v.job_number && v.job_number !== old.job_number) {
      body.aliases = [...new Set([...(old.aliases ?? []), old.job_number])].filter((a) => a !== v.job_number);
    }
    if (body.project_no === "") body.project_no = null;
    const rows = id
      ? await this.rest("jobs", { id: `eq.${id}`, select: "*" }, { method: "PATCH", prefer: "return=representation", body })
      : await this.rest("jobs", { select: "*" }, { method: "POST", prefer: "return=representation", body: { ...body, org_id: await this.org() } });
    if (!rows?.length) throw new PlatformError("Not saved: your role may not allow changing jobs.");
    return rows[0];
  }

  // --- saved map layouts (017_map_layouts.sql) -----------------------------

  async mapLayouts(): Promise<SavedLayout[]> {
    return this.all("map_layouts", { select: "id,name,layout,updated_at", order: "name.asc" });
  }

  /** Save under a name; a layout with the same name is replaced. */
  async saveMapLayout(name: string, layout: Layout): Promise<SavedLayout> {
    const rows = await this.rest("map_layouts", { on_conflict: "org_id,name", select: "id,name,layout,updated_at" }, {
      method: "POST", prefer: "return=representation,resolution=merge-duplicates", body: { org_id: await this.org(), name: name.trim(), layout },
    });
    if (!rows?.length) throw new PlatformError("Not saved: your role may not allow saving layouts.");
    return rows[0];
  }

  async deleteMapLayout(id: string): Promise<void> {
    await this.rest("map_layouts", { id: `eq.${id}` }, { method: "DELETE" });
  }

  // --- shared client maps (016_shared_maps.sql) -----------------------------

  async sharedMaps(): Promise<SharedMapRow[]> {
    return this.all("shared_maps", { select: "*", order: "created_at.desc" });
  }

  async createSharedMap(v: SharedMapInput): Promise<SharedMapRow> {
    const rows = await this.rest("shared_maps", { select: "*" }, {
      method: "POST", prefer: "return=representation", body: { ...v, org_id: await this.org() },
    });
    if (!rows?.length) throw new PlatformError("Not saved: your role may not allow sharing maps.");
    return rows[0];
  }

  async updateSharedMap(id: string, v: Partial<SharedMapInput> & { revoked_at?: string | null }): Promise<SharedMapRow> {
    const rows = await this.rest("shared_maps", { id: `eq.${id}`, select: "*" }, { method: "PATCH", prefer: "return=representation", body: v });
    if (!rows?.length) throw new PlatformError("Not saved: your role may not allow sharing maps.");
    return rows[0];
  }

  async deleteSharedMap(id: string): Promise<void> {
    await this.rest("shared_maps", { id: `eq.${id}` }, { method: "DELETE" });
  }

  // --- the hourly ArcGIS import (010_cloud_import.sql) ---------------------

  /** The most recent import run, or null before the first. */
  async lastImport(): Promise<{ at: number; ok: boolean; summary: string } | null> {
    const rows = await this.rest("import_runs", { select: "started_at,ok,summary", order: "started_at.desc", limit: "1" });
    return rows.length ? { at: Date.parse(rows[0].started_at), ok: rows[0].ok, summary: rows[0].summary ?? "" } : null;
  }

  /** Start an import now (owners and editors); records arrive in about a minute. */
  async importNow(): Promise<void> {
    await this.rest("rpc/run_arcgis_import_now", {}, { method: "POST", body: {} });
  }

  /** Form 1 stays in Survey123: no Form 1 records here. */
  async jobSheets(): Promise<Attributes[]> {
    return [];
  }

  // --- job sheets ----------------------------------------------------------

  async hasDailyRecords(): Promise<boolean> {
    return true; // the table is part of the platform
  }

  async setupDailyRecords(): Promise<void> {}

  async dailyRecord(jobNumber: string, date: string): Promise<DailyRecord | null> {
    const j = await this.job(jobNumber);
    if (!j) return null;
    const rows = await this.rest("daily_records", { select: "*", job_id: `eq.${j.id}`, record_date: `eq.${date}` });
    return rows.length ? rowToRecord(rows[0], j.job_number) : null;
  }

  async saveDailyRecord(r: DailyRecord): Promise<RecordId> {
    const j = await this.job(r.job_number);
    if (!j) throw new PlatformError(`Job ${r.job_number} isn't in the EcoSync database yet - add it there first.`);
    // source "app": saved here, so the ArcGIS import leaves this sheet alone from now on.
    const row = { ...recordToRow(r), org_id: await this.org(), job_id: j.id, source: "app", updated_by: this.userId || null };
    const saved: any[] = typeof r.objectId === "string"
      ? await this.rest("daily_records", { id: `eq.${r.objectId}`, select: "id" }, { method: "PATCH", body: row, prefer: "return=representation" })
      : await this.rest("daily_records", { on_conflict: "org_id,job_id,record_date", select: "id" },
          { method: "POST", body: row, prefer: "resolution=merge-duplicates,return=representation" });
    if (!saved?.length) throw new PlatformError("Save failed: the database did not return the job sheet (check your role is editor or owner).");
    return saved[0].id as string;
  }

  // --- photos, signature, PDFs ---------------------------------------------

  async attachments(recordId: RecordId): Promise<AttachmentInfo[]> {
    const rows = await this.all("attachments", {
      select: "id,name,content_type,size_bytes,storage_path",
      daily_record_id: `eq.${recordId}`,
      order: "created_at,name",
    });
    if (rows.length) {
      const signed: any[] = await this.call("/storage/v1/object/sign/attachments", {
        method: "POST",
        body: { expiresIn: SIGN_SECONDS, paths: rows.map((r) => r.storage_path) },
      });
      const byPath = new Map(signed.filter((s) => s.signedURL).map((s) => [s.path, s.signedURL as string]));
      for (const r of rows) {
        const link = byPath.get(r.storage_path);
        if (link) this.urls.set(r.id, `${CONFIG.platform.url}/storage/v1${link.startsWith("/") ? "" : "/"}${link}`);
      }
    }
    return rows.map((r) => ({
      id: r.id as string,
      name: txt(r.name),
      contentType: r.content_type || guessType(txt(r.name)),
      size: Number(r.size_bytes ?? 0),
    }));
  }

  attachmentUrl(_recordId: RecordId, attachmentId: RecordId): string {
    return this.urls.get(String(attachmentId)) ?? "";
  }

  async addAttachment(recordId: RecordId, file: Blob, name: string): Promise<void> {
    const org = await this.org();
    const path = `${org}/${recordId}/${Date.now()}_${safeName(name)}`;
    const type = file.type || guessType(name);
    await this.call(`/storage/v1/object/attachments/${encodeURI(path)}`, { method: "POST", raw: file, type });
    try {
      await this.rest("attachments", {}, {
        method: "POST",
        prefer: "return=minimal",
        body: { org_id: org, daily_record_id: recordId, kind: attachmentKind(name), storage_path: path, name, content_type: type, size_bytes: file.size },
      });
    } catch (e) {
      await this.removeFiles([path]).catch(() => undefined); // don't leave an orphan file
      throw e;
    }
  }

  async deleteAttachments(_recordId: RecordId, attachmentIds: RecordId[]): Promise<void> {
    if (attachmentIds.length === 0) return;
    const ids = `in.(${attachmentIds.join(",")})`;
    const rows: any[] = await this.rest("attachments", { select: "id,storage_path", id: ids });
    await this.removeFiles(rows.map((r) => r.storage_path));
    await this.rest("attachments", { id: ids }, { method: "DELETE" });
    for (const id of attachmentIds) this.urls.delete(String(id));
  }

  // --- site layers: sites, visits and photos (027_site_layers.sql) ---------

  /** Site layers this person can see. Before 027 is run there are none. */
  async siteLayers(): Promise<SiteLayer[]> {
    try {
      return await this.all("layers", { select: "*", active: "eq.true", order: "sort,name" }); // * : project_id once 029 is run
    } catch (e) {
      if (notThereYet(e)) return [];
      throw e;
    }
  }

  // --- projects (029_projects.sql) ------------------------------------------

  /** Projects, by number. Before 029 is run there are none. */
  async projects(): Promise<Project[]> {
    try {
      return await this.all("projects", { select: "id,project_no,name,description,client_id,active", order: "project_no" });
    } catch (e) {
      if (notThereYet(e)) return [];
      throw e;
    }
  }

  /** Which project each job is on: job number -> project number. */
  async jobProjects(): Promise<Map<string, string>> {
    const rows = await this.all("jobs", { select: "job_number,project_no" }).catch((e) => { if (isOffline(e)) throw e; return [] as any[]; });
    return new Map(rows.filter((r) => r.project_no).map((r) => [String(r.job_number).trim(), String(r.project_no)]));
  }

  async createProject(v: { project_no: string; name: string; description?: string | null }): Promise<Project> {
    const rows = await this.rest("projects", { select: "id,project_no,name,description,client_id,active" }, {
      method: "POST", prefer: "return=representation", body: { ...v, org_id: await this.org() },
    });
    if (!rows?.length) throw new PlatformError("Not saved: your role may not allow adding projects.");
    return rows[0];
  }

  async updateProject(id: string, v: Partial<Pick<Project, "name" | "description" | "client_id" | "active">>): Promise<Project> {
    const rows = await this.rest("projects", { id: `eq.${id}`, select: "id,project_no,name,description,client_id,active" }, { method: "PATCH", prefer: "return=representation", body: v });
    if (!rows?.length) throw new PlatformError("Not saved: your role may not allow changing projects.");
    return rows[0];
  }

  /** Every site layer, switched off ones too (Projects page). */
  async allSiteLayers(): Promise<(SiteLayer & { active: boolean })[]> {
    try {
      return await this.all("layers", { select: "*", order: "sort,name" });
    } catch (e) {
      if (notThereYet(e)) return [];
      throw e;
    }
  }

  /** A new site layer (owners). */
  async createLayer(d: LayerDraft, projectId: string | null): Promise<SiteLayer> {
    const rows = await this.rest("layers", { select: "*" }, {
      method: "POST", prefer: "return=representation",
      body: { ...d, name: d.name.trim(), description: d.description.trim() || null, org_id: await this.org(), project_id: projectId },
    });
    if (!rows?.length) throw new PlatformError("Not saved: only owners can add layers.");
    return rows[0];
  }

  /** Change a site layer's name, fields or style (owners). */
  async updateLayer(id: string, v: Partial<LayerDraft> & { active?: boolean }): Promise<SiteLayer> {
    const body: Record<string, unknown> = { ...v };
    if (typeof v.name === "string") body.name = v.name.trim();
    if (typeof v.description === "string") body.description = v.description.trim() || null;
    const rows = await this.rest("layers", { id: `eq.${id}`, select: "*" }, { method: "PATCH", prefer: "return=representation", body });
    if (!rows?.length) throw new PlatformError("Not saved: only owners can change layers.");
    return rows[0];
  }

  /** Put a site layer or reference layer in a project (null = every project). */
  async setLayerProject(kind: "site" | "reference", id: string, projectId: string | null): Promise<void> {
    await this.rest(kind === "site" ? "layers" : "reference_layers", { id: `eq.${id}` }, { method: "PATCH", body: { project_id: projectId } });
  }

  /** Treatment products (all of them; inactive ones only show on old visits). */
  async products(): Promise<Product[]> {
    try {
      return await this.all("products", { select: "id,name,category,unit,active_ingredient,apvma_number,rate_notes,active", order: "sort,name" });
    } catch (e) {
      if (notThereYet(e)) return [];
      throw e;
    }
  }

  /** Every visit on a layer (not hidden ones), for exporting. */
  async layerVisits(layerId: string): Promise<Visit[]> {
    return this.all("layer_visits", {
      select: "id,feature_id,visited_at,date_approx,attrs,treatments,source,created_by,updated_at,updated_by",
      layer_id: `eq.${layerId}`,
      deleted_at: "is.null",
      order: "feature_id,visited_at.desc.nullslast,id",
    });
  }

  /**
   * A new layer made from a file (owners): the layer, then its sites in batches.
   * If the sites can't all be saved, the layer is taken away again, so there's no half-made layer.
   */
  async createLayerFromFile(
    d: LayerDraft, projectId: string | null,
    rows: { attrs: Values; ewkt: string; source_ref: string | null }[],
    progress?: (done: number) => void,
  ): Promise<SiteLayer> {
    const layer = await this.createLayer(d, projectId);
    const org = await this.org();
    try {
      for (let i = 0; i < rows.length; i += 500) {
        await this.rest("layer_features", {}, {
          method: "POST", prefer: "return=minimal",
          body: rows.slice(i, i + 500).map((r) => ({ org_id: org, layer_id: layer.id, geom: r.ewkt, attrs: r.attrs, source: "import", source_ref: r.source_ref })),
        });
        progress?.(Math.min(rows.length, i + 500));
      }
    } catch (e) {
      await this.rest("layers", { id: `eq.${layer.id}` }, { method: "DELETE" }).catch(() => undefined);
      throw e;
    }
    return layer;
  }

  /** A layer's sites, each with its latest visit. */
  async sites(layerId: string): Promise<Site[]> {
    return this.all("layer_sites", { select: "*", layer_id: `eq.${layerId}`, order: "id" });
  }

  async site(id: string): Promise<Site | null> {
    const rows = await this.rest("layer_sites", { select: "*", id: `eq.${id}` });
    return rows?.[0] ?? null;
  }

  /** A site's visits, newest first (undated imported visits last). */
  async siteVisits(featureId: string): Promise<Visit[]> {
    return this.all("layer_visits", {
      select: "id,feature_id,visited_at,date_approx,attrs,treatments,source,created_by,updated_at,updated_by",
      feature_id: `eq.${featureId}`,
      deleted_at: "is.null",
      order: "visited_at.desc.nullslast,created_at.desc",
    });
  }

  /** A site's photos with links to show them. */
  async sitePhotos(featureId: string): Promise<SitePhoto[]> {
    const rows = await this.all("layer_photos", {
      select: "id,feature_id,visit_id,name,caption,storage_path,created_at,created_by",
      feature_id: `eq.${featureId}`,
      order: "created_at.desc",
    });
    if (!rows.length) return [];
    const signed: any[] = await this.call("/storage/v1/object/sign/attachments", {
      method: "POST",
      body: { expiresIn: SIGN_SECONDS, paths: rows.map((r) => r.storage_path) },
    });
    const byPath = new Map(signed.filter((s) => s.signedURL).map((s) => [s.path, s.signedURL as string]));
    return rows.map((r) => {
      const link = byPath.get(r.storage_path) ?? "";
      const { storage_path: _p, ...rest } = r;
      return { ...rest, url: link ? `${CONFIG.platform.url}/storage/v1${link.startsWith("/") ? "" : "/"}${link}` : "" };
    });
  }

  /** Add a site (id null) or change one: its location (null = leave), its fields (null = leave). Returns its id. */
  async saveSite(layerId: string, id: string | null, geometry: Geometry | null, attrs: Values | null): Promise<string> {
    return this.rest("rpc/save_site", {}, { method: "POST", body: { p_layer: layerId, p_site: id, p_geometry: geometry, p_attrs: attrs } });
  }

  /**
   * A new site with an ID made on the phone, so sending it again (after the signal
   * dropped mid-send) can't make a second copy.
   */
  async insertSite(id: string, layerId: string, geometry: Geometry, attrs: Values): Promise<void> {
    await this.rest("layer_features", { on_conflict: "id" }, {
      method: "POST", prefer: "resolution=ignore-duplicates,return=minimal",
      body: { id, org_id: await this.org(), layer_id: layerId, geom: geomToEwkt(geometry), attrs },
    });
  }

  /** Take a site off the map. It's kept, with its visits and photos. */
  async retireSite(id: string, why: string): Promise<void> {
    const rows = await this.rest("layer_features", { id: `eq.${id}`, select: "id" }, {
      method: "PATCH", prefer: "return=representation", body: { retired_at: new Date().toISOString(), retired_why: why || "Retired" },
    });
    if (!rows?.length) throw new PlatformError("Not saved: your role may not allow editing sites.");
  }

  /** Record a visit. Returns its id. */
  async addVisit(layerId: string, featureId: string, v: { visited_at: string; attrs: Values; treatments: Treatment[] }, id?: string): Promise<string> {
    if (id) {
      // an ID made on the phone: safe to send twice
      await this.rest("layer_visits", { on_conflict: "id" }, {
        method: "POST", prefer: "resolution=ignore-duplicates,return=minimal",
        body: { id, org_id: await this.org(), layer_id: layerId, feature_id: featureId, ...v, source: "app" },
      });
      return id;
    }
    const rows = await this.rest("layer_visits", { select: "id" }, {
      method: "POST", prefer: "return=representation",
      body: { org_id: await this.org(), layer_id: layerId, feature_id: featureId, ...v, source: "app" },
    });
    if (!rows?.length) throw new PlatformError("Not saved: your role may not allow recording visits.");
    return rows[0].id;
  }

  async updateVisit(id: string, v: { visited_at?: string; attrs?: Values; treatments?: Treatment[] }): Promise<void> {
    const body: Record<string, unknown> = { ...v };
    if (v.visited_at) body.date_approx = false; // a date someone has set is no longer approximate
    const rows = await this.rest("layer_visits", { id: `eq.${id}`, select: "id" }, { method: "PATCH", prefer: "return=representation", body });
    if (!rows?.length) throw new PlatformError("Not saved: the visit wasn't found or your role doesn't allow editing.");
  }

  /** Hide a visit entered by mistake (kept in the database). */
  async hideVisit(id: string): Promise<void> {
    await this.updateVisit(id, { deleted_at: new Date().toISOString() } as never);
  }

  async addSitePhoto(featureId: string, visitId: string | null, file: Blob, name: string, id?: string): Promise<void> {
    const org = await this.org();
    // with an ID made on the phone the file name is fixed, so a resend overwrites rather than duplicates
    const path = `${org}/sites/${featureId}/${id ?? Date.now()}_${safeName(name)}`;
    const type = file.type || guessType(name);
    await this.call(`/storage/v1/object/attachments/${encodeURI(path)}`, { method: "POST", raw: file, type, upsert: !!id });
    try {
      await this.rest("layer_photos", id ? { on_conflict: "id" } : {}, {
        method: "POST", prefer: id ? "resolution=ignore-duplicates,return=minimal" : "return=minimal",
        body: { ...(id ? { id } : {}), org_id: org, feature_id: featureId, visit_id: visitId, storage_path: path, name, content_type: type, size_bytes: file.size },
      });
    } catch (e) {
      if (!id && !isOffline(e)) await this.removeFiles([path]).catch(() => undefined);
      throw e;
    }
  }

  async deleteSitePhoto(id: string): Promise<void> {
    const rows: any[] = await this.rest("layer_photos", { select: "id,storage_path", id: `eq.${id}` });
    if (!rows.length) return;
    await this.removeFiles(rows.map((r) => r.storage_path));
    await this.rest("layer_photos", { id: `eq.${id}` }, { method: "DELETE" });
  }

  private async removeFiles(paths: string[]): Promise<void> {
    if (paths.length) await this.call("/storage/v1/object/attachments", { method: "DELETE", body: { prefixes: paths } });
  }
}

export interface SavedLayout {
  id: string;
  name: string;
  layout: Layout;
  updated_at: string;
}

export interface MapIssue {
  id: string;
  ref: string;
  project_no: string | null;
  seq: number | null;
  title: string;
  jobs: string[];
  paper: string | null;
  compiled: string | null;
  issued_by_email: string | null;
  issued_at: string;
  sent_to: string | null;
  notes: string | null;
  pdf_path?: string | null;
}

export interface JobRow {
  id: string;
  job_number: string;
  client_id: string | null;
  letterhead: string | null;
  title: string | null;
  property_address: string | null;
  owner_contact: string | null;
  default_equipment: string | null;
  default_chemicals: string | null;
  aliases: string[];
  active: boolean;
  notes: string | null;
  project_no?: string | null;
}
