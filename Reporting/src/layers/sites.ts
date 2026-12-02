/**
 * Site layers (027_site_layers.sql): any dataset with its own fields - sites you
 * go back to (mosquito larval sites and traps, bait stations, photo points), each
 * with a history of visits. Pure helpers here; the database calls are in
 * data/platform.ts and the screens in SiteCard.tsx.
 */
import type { Geometry } from "../data/types";

export type FieldType = "text" | "longtext" | "number" | "integer" | "date" | "datetime" | "choice" | "treatments" | "photos";

export type Shape = "circle" | "square" | "triangle" | "diamond";
export const SHAPES: Shape[] = ["circle", "square", "triangle", "diamond"];

export interface FieldOption { value: string; label?: string; colour?: string; shape?: Shape; /** symbol size for this value, 1 = normal */ size?: number; /** on the Shape by field: always draw these sites this colour, whatever Colour by is */ pin?: string }

export interface FieldDef {
  key: string;
  label: string;
  type: FieldType;
  required?: boolean;
  options?: FieldOption[];
  min?: number;
  max?: number;
  unit?: string;
  /** treatments: which products to offer (products.category) */
  category?: string;
}

export interface SiteLayer {
  id: string;
  name: string;
  geometry_type: "point" | "line" | "polygon";
  description: string | null;
  fields: FieldDef[];
  visit_fields: FieldDef[];
  label_field: string | null;
  style: { colour_by?: string; shape_by?: string; size?: number; none_colour?: string };
  job_id: string | null;
  /** 029_projects.sql: the project it belongs to (null = every project) */
  project_id?: string | null;
}

export interface Project {
  id: string;
  project_no: string;
  name: string;
  description: string | null;
  client_id: string | null;
  active: boolean;
}

/** "2026-007 Mosquito Riverland Councils" */
export const projectTitle = (p: Pick<Project, "project_no" | "name">) => `${p.project_no} ${p.name}`;

/** Is a layer in the project? Layers on no project show in every project. */
export const inProject = (layerProject: string | null | undefined, project: string | null) => !project || !layerProject || layerProject === project;

export interface Product {
  id: string;
  name: string;
  category: string | null;
  unit: "count" | "g" | "kg" | "mL" | "L";
  active_ingredient: string | null;
  apvma_number: string | null;
  rate_notes: string | null;
  active: boolean;
}

export interface Treatment {
  product_id?: string | null;
  product: string;
  /** null: used, amount not recorded */
  amount: number | null;
  unit: string;
}

export type Values = Record<string, unknown>;

export interface Site {
  id: string;
  layer_id: string;
  attrs: Values;
  geometry: Geometry | null;
  gnss: Geometry | null;
  source: string;
  created_at: string;
  created_by: string | null;
  updated_at: string;
  updated_by: string | null;
  last_visit_id: string | null;
  last_visited_at: string | null;
  last_date_approx: boolean | null;
  last_attrs: Values;
  last_treatments: Treatment[];
  last_by: string | null;
  visit_count: number;
  photo_count: number;
  /** changes made on this phone are still waiting to be sent */
  pending?: boolean;
}

export interface Visit {
  id: string;
  feature_id: string;
  visited_at: string | null;
  date_approx: boolean;
  attrs: Values;
  treatments: Treatment[];
  source: string;
  created_by: string | null;
  updated_at: string;
  updated_by: string | null;
  /** recorded on this phone, still waiting to be sent */
  pending?: boolean;
}

export interface SitePhoto {
  id: string;
  feature_id: string;
  visit_id: string | null;
  name: string;
  url: string;
  caption: string | null;
  created_at: string;
  created_by: string | null;
  /** taken on this phone, still waiting to be sent */
  pending?: boolean;
}

export const NO_VALUE_COLOUR = "#9E9E9E";
const PALETTE = ["#42A5F5", "#EF5350", "#66BB6A", "#FFCA28", "#AB47BC", "#26A69A", "#FFA726", "#8D6E63", "#EC407A", "#7E57C2"];

/** Map key of a site: "site:<id>". */
export const siteKey = (id: string) => `site:${id}`;
export const isSiteKey = (k: string | null | undefined): boolean => !!k && k.startsWith("site:");
export const siteIdOf = (k: string) => k.slice(5);

/** Every field that can colour the map: the site's and the visits' pick lists. */
export function colourFields(layer: SiteLayer): FieldDef[] {
  return [...layer.fields, ...layer.visit_fields].filter((f) => f.type === "choice");
}

export function findField(layer: SiteLayer, key: string): { def: FieldDef; onVisit: boolean } | null {
  const s = layer.fields.find((f) => f.key === key);
  if (s) return { def: s, onVisit: false };
  const v = layer.visit_fields.find((f) => f.key === key);
  return v ? { def: v, onVisit: true } : null;
}

/** A field's current value: the site's own, or from its latest visit. */
export function currentValue(layer: SiteLayer, site: Site, key: string): unknown {
  const f = findField(layer, key);
  if (!f) return undefined;
  return f.onVisit ? site.last_attrs?.[key] : site.attrs?.[key];
}

/** The site's name, e.g. R1L1. */
/** A pick list value as people read it ("RPC" -> "Renmark Paringa Council"). */
export function optionLabel(f: FieldDef, value: string): string {
  return f.options?.find((o) => o.value === value)?.label ?? value;
}

export function siteLabel(layer: SiteLayer, site: Site): string {
  const v = layer.label_field ? site.attrs?.[layer.label_field] : null;
  return v == null || v === "" ? "(unnamed site)" : String(v);
}

function optionColour(def: FieldDef, value: unknown, none = NO_VALUE_COLOUR): string {
  if (value == null || value === "") return none;
  const opts = def.options ?? [];
  const i = opts.findIndex((o) => o.value === value);
  if (i < 0) return none;
  return opts[i].pin ?? opts[i].colour ?? PALETTE[i % PALETTE.length];
}

/** The colour a site is drawn in, by the layer's colour-by field. */
export function siteColour(layer: SiteLayer, site: Site, colourBy: string | null): string {
  const pin = pinnedColour(layer, site);
  if (pin) return pin;
  if (!colourBy) return PALETTE[0];
  const f = findField(layer, colourBy);
  if (!f) return PALETTE[0];
  return optionColour(f.def, currentValue(layer, site, colourBy), layer.style?.none_colour ?? NO_VALUE_COLOUR);
}

/** A fixed colour from the site's Shape by value (e.g. every adult trap orange), if one is set. */
export function pinnedColour(layer: SiteLayer, site: Site): string | null {
  const k = layer.style?.shape_by;
  if (!k) return null;
  const f = findField(layer, k);
  const v = currentValue(layer, site, k);
  return f?.def.options?.find((o) => o.value === v)?.pin ?? null;
}

/** The shape a site is drawn as, by the layer's shape-by field (options without a shape take the next free one). */
export function siteShape(layer: SiteLayer, site: Site, shapeBy: string | null | undefined): Shape {
  if (!shapeBy) return "circle";
  const f = findField(layer, shapeBy);
  if (!f) return "circle";
  const v = currentValue(layer, site, shapeBy);
  const opts = f.def.options ?? [];
  const i = opts.findIndex((o) => o.value === v);
  if (i < 0) return "circle";
  return opts[i].shape ?? SHAPES[i % SHAPES.length];
}

/** Legend rows for the shape-by field: label, value, shape, how many sites. */
export function shapeLegend(layer: SiteLayer, sites: Site[], shapeBy: string | null | undefined): { label: string; value: string; shape: Shape; n: number; pin?: string }[] {
  const f = shapeBy ? findField(layer, shapeBy) : null;
  if (!f) return [];
  const counts = new Map<string, number>();
  for (const s of sites) {
    const v = currentValue(layer, s, shapeBy!);
    const k = v == null || v === "" ? "" : String(v);
    counts.set(k, (counts.get(k) ?? 0) + 1);
  }
  const rows: { label: string; value: string; shape: Shape; n: number; pin?: string }[] = (f.def.options ?? []).map((o, i) => ({ label: o.label ?? o.value, value: o.value, shape: o.shape ?? SHAPES[i % SHAPES.length], n: counts.get(o.value) ?? 0, pin: o.pin }));
  const missing = [...counts.entries()].filter(([k]) => !(f.def.options ?? []).some((o) => o.value === k)).reduce((a, [, n]) => a + n, 0);
  if (missing) rows.push({ label: "Not recorded", value: "", shape: "circle", n: missing });
  return rows;
}

/** Legend rows for the colour-by field: label, colour, how many sites. Values not in the list come last. */
export function legend(layer: SiteLayer, sites: Site[], colourBy: string | null): { label: string; value: string; colour: string; n: number }[] {
  const f = colourBy ? findField(layer, colourBy) : null;
  const none = layer.style?.none_colour ?? NO_VALUE_COLOUR;
  if (!f) return [{ label: layer.name, value: "", colour: PALETTE[0], n: sites.length }];
  const counts = new Map<string, number>();
  const pinOn = colourBy !== layer.style?.shape_by; // when colouring by the shape field itself, the pins are the colours
  for (const s of sites) {
    if (pinOn && pinnedColour(layer, s)) continue;
    const v = currentValue(layer, s, colourBy!);
    const k = v == null || v === "" ? "" : String(v);
    counts.set(k, (counts.get(k) ?? 0) + 1);
  }
  const rows = (f.def.options ?? []).map((o) => ({ label: o.label ?? o.value, value: o.value, colour: optionColour(f.def, o.value, none), n: counts.get(o.value) ?? 0 }));
  const known = new Set((f.def.options ?? []).map((o) => o.value));
  for (const [k, n] of counts) {
    if (k !== "" && !known.has(k)) rows.push({ label: k, value: k, colour: none, n });
  }
  if (counts.get("")) rows.push({ label: "Not recorded", value: "", colour: none, n: counts.get("")! });
  return rows;
}

const UNIT_TEXT: Record<string, string> = { count: "", g: " g", kg: " kg", mL: " mL", L: " L" };

/** "ProLink XR Briquets × 3", "ProLink Pellets 150 g", "ProLink Pellets (amount not recorded)". */
export function treatmentText(t: Treatment): string {
  if (t.amount == null) return `${t.product} (amount not recorded)`;
  return t.unit === "count" ? `${t.product} × ${t.amount}` : `${t.product} ${t.amount}${UNIT_TEXT[t.unit] ?? ` ${t.unit}`}`;
}

/** A value as people read it: an option's label, a number with its unit, a date. */
export function displayValue(def: FieldDef, v: unknown, timeZone = "Australia/Adelaide"): string {
  if (v == null || v === "") return "";
  switch (def.type) {
    case "choice":
      return def.options?.find((o) => o.value === v)?.label ?? String(v);
    case "number":
    case "integer":
      return `${Number(v).toLocaleString("en-AU")}${def.unit ? ` ${def.unit}` : ""}`;
    case "date":
      return new Date(`${String(v).slice(0, 10)}T12:00:00Z`).toLocaleDateString("en-AU", { day: "numeric", month: "short", year: "numeric", timeZone: "UTC" });
    case "datetime":
      return new Date(String(v)).toLocaleString("en-AU", { timeZone, dateStyle: "medium", timeStyle: "short" });
    case "treatments":
      return Array.isArray(v) ? (v as Treatment[]).map(treatmentText).join("; ") : "";
    default:
      return String(v);
  }
}

/** When a visit was, as people read it. */
export function visitWhen(v: { visited_at: string | null; date_approx: boolean }, timeZone = "Australia/Adelaide"): string {
  if (!v.visited_at) return "Date not recorded";
  const d = new Date(v.visited_at);
  if (v.date_approx) return `${d.toLocaleDateString("en-AU", { timeZone, day: "numeric", month: "short", year: "numeric" })} (approx.)`;
  return d.toLocaleString("en-AU", { timeZone, dateStyle: "medium", timeStyle: "short" });
}

/** Problems with a form, field by field (empty = fine to save). */
export function validate(fields: FieldDef[], v: Values): Record<string, string> {
  const out: Record<string, string> = {};
  for (const f of fields) {
    const x = v[f.key];
    const empty = x == null || x === "" || (Array.isArray(x) && x.length === 0);
    if (f.required && empty && f.type !== "photos") { out[f.key] = "Required"; continue; }
    if (empty) continue;
    if (f.type === "number" || f.type === "integer") {
      const n = Number(x);
      if (!Number.isFinite(n)) out[f.key] = "Not a number";
      else if (f.type === "integer" && !Number.isInteger(n)) out[f.key] = "Whole numbers only";
      else if (f.min != null && n < f.min) out[f.key] = `At least ${f.min}`;
      else if (f.max != null && n > f.max) out[f.key] = `At most ${f.max}`;
    }
    if (f.type === "choice" && f.options?.length && !f.options.some((o) => o.value === x)) out[f.key] = "Not on the list";
    if (f.type === "treatments" && Array.isArray(x)) {
      (x as Treatment[]).forEach((t, i) => {
        if (!t.product) out[f.key] = `Row ${i + 1}: pick a product`;
        else if (t.amount != null && (!Number.isFinite(Number(t.amount)) || Number(t.amount) < 0)) out[f.key] = `Row ${i + 1}: amount must be 0 or more`;
        else if (t.unit === "count" && t.amount != null && !Number.isInteger(Number(t.amount))) out[f.key] = `Row ${i + 1}: whole numbers only`;
      });
    }
  }
  return out;
}

/**
 * What to save from a form: numbers as numbers, blanks left out, treatments without
 * empty rows. Treatments and photos are kept apart (visits store treatments in their
 * own column; photos are files).
 */
export function cleanValues(fields: FieldDef[], v: Values): { attrs: Values; treatments: Treatment[] } {
  const attrs: Values = {};
  let treatments: Treatment[] = [];
  for (const f of fields) {
    const x = v[f.key];
    if (f.type === "photos") continue;
    if (f.type === "treatments") {
      treatments = (Array.isArray(x) ? (x as Treatment[]) : [])
        .filter((t) => t && t.product)
        .map((t) => ({ ...t, amount: t.amount == null || (t.amount as unknown) === "" ? null : Number(t.amount) }));
      continue;
    }
    if (x == null || x === "") continue;
    attrs[f.key] = f.type === "number" || f.type === "integer" ? Number(x) : typeof x === "string" ? x.trim() : x;
  }
  return { attrs, treatments };
}

/** Sites whose name or any text field contains q (case-insensitive). */
export function searchSites(layer: SiteLayer, sites: Site[], q: string): Site[] {
  const k = q.trim().toLowerCase();
  if (!k) return sites;
  const keys = layer.fields.filter((f) => f.type === "text" || f.type === "longtext" || f.type === "choice").map((f) => f.key);
  return sites.filter((s) => keys.some((key) => String(s.attrs?.[key] ?? "").toLowerCase().includes(k)));
}

/** Only sites whose value for `key` is one of `values` (none picked = all). "" matches "not recorded". */
export function filterSites(layer: SiteLayer, sites: Site[], key: string | null, values: string[]): Site[] {
  if (!key || values.length === 0) return sites;
  const set = new Set(values);
  const pinOn = key !== layer.style?.shape_by; // sites with a fixed colour aren't in the Colour by legend, so its filter leaves them alone
  return sites.filter((s) => {
    if (pinOn && pinnedColour(layer, s)) return true;
    const v = currentValue(layer, s, key);
    return set.has(v == null || v === "" ? "" : String(v));
  });
}

/** The nearest site to a point (lon, lat), and how far away it is in metres. */
export function nearestSite(sites: Site[], p: [number, number]): { site: Site; m: number } | null {
  let best: { site: Site; m: number } | null = null;
  const kx = 111320 * Math.cos((p[1] * Math.PI) / 180), ky = 110540;
  for (const s of sites) {
    const g = s.geometry;
    if (!g || g.type !== "Point") continue;
    const [x, y] = g.coordinates as number[];
    const m = Math.hypot((x - p[0]) * kx, (y - p[1]) * ky);
    if (!best || m < best.m) best = { site: s, m };
  }
  return best;
}

/** Spreadsheet rows: the site's fields, then its latest visit. */
export function sitesCsv(layer: SiteLayer, sites: Site[]): string {
  const cols: [string, (s: Site) => unknown][] = [
    ...layer.fields.map((f): [string, (s: Site) => unknown] => [f.label, (s) => displayValue(f, s.attrs?.[f.key])]),
    ["Longitude", (s) => (s.geometry?.type === "Point" ? (s.geometry.coordinates as number[])[0] : "")],
    ["Latitude", (s) => (s.geometry?.type === "Point" ? (s.geometry.coordinates as number[])[1] : "")],
    ["Last visit", (s) => (s.last_visited_at ? visitWhen({ visited_at: s.last_visited_at, date_approx: !!s.last_date_approx }) : "")],
    ...layer.visit_fields.filter((f) => f.type !== "photos").map((f): [string, (s: Site) => unknown] => [
      f.label, (s) => (f.type === "treatments" ? displayValue(f, s.last_treatments) : displayValue(f, s.last_attrs?.[f.key])),
    ]),
    ["Visits", (s) => s.visit_count],
    ["Photos", (s) => s.photo_count],
  ];
  const cell = (v: unknown) => {
    const t = v == null ? "" : String(v);
    return /[",\n]/.test(t) ? `"${t.replace(/"/g, '""')}"` : t;
  };
  return [cols.map(([h]) => cell(h)).join(","), ...sites.map((s) => cols.map(([, f]) => cell(f(s))).join(","))].join("\n");
}

// ---------------------------------------------------------------------------
// Building a layer: its fields (like a feature class's schema)
// ---------------------------------------------------------------------------

export const FIELD_TYPES: { type: FieldType; label: string }[] = [
  { type: "text", label: "Text" },
  { type: "longtext", label: "Long text (notes)" },
  { type: "choice", label: "Pick list" },
  { type: "integer", label: "Whole number" },
  { type: "number", label: "Number (decimals)" },
  { type: "date", label: "Date" },
  { type: "datetime", label: "Date and time" },
  { type: "treatments", label: "Products used (with amounts)" },
  { type: "photos", label: "Photos" },
];

/** A field's storage name from its label: "Mosquito count" -> "mosquito_count", unique among `taken`. */
export function keyFromLabel(label: string, taken: string[]): string {
  let base = label.toLowerCase().normalize("NFKD").replace(/[^\w\s]/g, "").trim().replace(/\s+/g, "_").replace(/^(\d)/, "f_$1").slice(0, 40) || "field";
  if (!/^[a-z_]/.test(base)) base = `f_${base}`;
  let k = base, n = 2;
  while (taken.includes(k)) k = `${base}_${n++}`;
  return k;
}

/** Field types a saved field can change to without spoiling its values. */
export function compatibleTypes(t: FieldType): FieldType[] {
  if (t === "text" || t === "longtext") return ["text", "longtext", "choice"];
  if (t === "integer") return ["integer", "number"];
  if (t === "date") return ["date", "datetime"];
  return [t];
}

export interface LayerDraft {
  name: string;
  geometry_type: "point" | "line" | "polygon";
  description: string;
  fields: FieldDef[];
  visit_fields: FieldDef[];
  label_field: string | null;
  style: { colour_by?: string; shape_by?: string };
}

/** Plain-English problems with a layer before it's saved (empty = fine). */
export function layerProblems(d: LayerDraft, otherNames: string[]): string[] {
  const out: string[] = [];
  if (!d.name.trim()) out.push("Give the layer a name.");
  else if (otherNames.some((n) => n.toLowerCase() === d.name.trim().toLowerCase())) out.push(`There's already a layer called ${d.name.trim()}.`);
  if (!d.fields.length) out.push("Add at least one field for the sites, e.g. a name or code.");
  const all = [...d.fields, ...d.visit_fields];
  const keys = new Set<string>();
  for (const f of all) {
    if (!f.label.trim()) out.push("Every field needs a name.");
    if (keys.has(f.key)) out.push(`Two fields are stored as "${f.key}" - rename one.`);
    keys.add(f.key);
    if (f.type === "choice") {
      const vals = (f.options ?? []).map((o) => o.value.trim());
      if (!vals.length || vals.some((v) => !v)) out.push(`${f.label || "A pick list"}: every choice needs a value.`);
      else if (new Set(vals.map((v) => v.toLowerCase())).size !== vals.length) out.push(`${f.label}: the same choice is listed twice.`);
    }
    if ((f.type === "number" || f.type === "integer") && f.min != null && f.max != null && f.min > f.max) out.push(`${f.label}: the lowest allowed is above the highest.`);
  }
  if (d.label_field && !d.fields.some((f) => f.key === d.label_field)) out.push("The field used as the site name has been removed - pick another.");
  for (const k of [d.style.colour_by, d.style.shape_by]) {
    if (k && !all.some((f) => f.key === k && f.type === "choice")) out.push("Colour or shape is set by a field that's no longer a pick list - pick another.");
  }
  return [...new Set(out)];
}

/** A blank field of a type, with a key not in `taken`. */
export function newField(type: FieldType, label: string, taken: string[]): FieldDef {
  const f: FieldDef = { key: keyFromLabel(label, taken), label, type };
  if (type === "choice") f.options = [{ value: "Yes" }, { value: "No" }];
  if (type === "treatments") f.category = "";
  return f;
}

/** Does the layer keep a history of visits? (A layer with no visit fields is just sites.) */
export const hasVisits = (l: Pick<SiteLayer, "visit_fields">) => l.visit_fields.length > 0;

/**
 * New fields get their storage name from their final label ("Bait type" -> bait_type),
 * not the placeholder they were added with. Saved fields keep theirs. References to a
 * renamed key (site name, colour by, shape by) follow it.
 */
export function finaliseKeys(d: LayerDraft, saved: Set<string>): LayerDraft {
  const taken = [...d.fields, ...d.visit_fields].filter((f) => saved.has(f.key)).map((f) => f.key);
  const map = new Map<string, string>();
  const fix = (fs: FieldDef[]) => fs.map((f) => {
    if (saved.has(f.key)) return f;
    const k = keyFromLabel(f.label, taken);
    taken.push(k);
    map.set(f.key, k);
    return { ...f, key: k };
  });
  const fields = fix(d.fields), visit_fields = fix(d.visit_fields);
  const re = (k: string | null | undefined) => (k ? map.get(k) ?? k : k);
  return {
    ...d, fields, visit_fields, label_field: re(d.label_field) ?? null,
    style: { ...d.style, colour_by: re(d.style.colour_by) ?? undefined, shape_by: re(d.style.shape_by) ?? undefined },
  };
}

// ---------------------------------------------------------------------------
// Symbols: change a value's colour or shape, and the layer's symbol size
// ---------------------------------------------------------------------------

/** Someone's changes to how a layer looks (kept on their device, or saved for everyone by an owner). */
export interface Symbology {
  /** "<field key>:<value>" -> colour */
  colours?: Record<string, string>;
  /** "<field key>:<value>" -> shape */
  shapes?: Record<string, Shape>;
  /** colour for "not recorded" */
  none?: string;
  /** symbol size, 1 = normal */
  size?: number;
  /** "<field key>:<value>" -> size for that value */
  sizes?: Record<string, number>;
  /** "<shape-by key>:<value>" -> fixed colour, or null to take it off */
  pins?: Record<string, string | null>;
}

export const SYMBOL_COLOURS = ["#EF5350", "#EC407A", "#AB47BC", "#5C6BC0", "#42A5F5", "#29B6F6", "#26A69A", "#66BB6A", "#C0CA33", "#FFCA28", "#FFA726", "#8D6E63", "#FFFFFF", "#212121", "#9E9E9E"];
export const SIZES = [0.7, 1, 1.3, 1.6, 2];

export const symbologyEmpty = (s?: Symbology | null) =>
  !s || (!Object.keys(s.colours ?? {}).length && !Object.keys(s.shapes ?? {}).length && !Object.keys(s.sizes ?? {}).length && !Object.keys(s.pins ?? {}).length && s.none == null && s.size == null);

const pinOf = (pins: Record<string, string | null> | undefined, key: string, saved: string | undefined): { pin?: string } => {
  const z = pins && key in pins ? pins[key] : saved;
  return z ? { pin: z } : {};
};

const sizeOf = (changed: number | undefined, saved: number | undefined): { size?: number } => {
  const z = changed ?? saved;
  return z == null || z === 1 ? {} : { size: z };
};

/** How big a site's symbol is: the layer size times the size set for its Shape by value and its Colour by value. */
export function siteSize(layer: SiteLayer, site: Site, colourBy: string | null | undefined): number {
  const base = layer.style?.size ?? 1;
  const keys = [...new Set([layer.style?.shape_by, colourBy].filter((k): k is string => !!k))];
  let z = base;
  for (const k of keys) {
    const f = findField(layer, k);
    const v = currentValue(layer, site, k);
    const o = f?.def.options?.find((x) => x.value === v);
    if (o?.size) z *= o.size;
  }
  return z;
}

/** The size set for one value of a field (1 = normal). */
export function optionSize(layer: SiteLayer, fieldKey: string | null | undefined, value: string): number {
  if (!fieldKey) return 1;
  return findField(layer, fieldKey)?.def.options?.find((o) => o.value === value)?.size ?? 1;
}

/** The layer as it looks with someone's symbol changes applied. */
export function applySymbology(layer: SiteLayer, sym?: Symbology | null): SiteLayer {
  if (symbologyEmpty(sym)) return layer;
  const fix = (fs: FieldDef[]) => fs.map((f) => f.type !== "choice" ? f : {
    ...f,
    options: (f.options ?? []).map(({ size, pin, ...o }) => ({
      ...o,
      ...pinOf(sym!.pins, `${f.key}:${o.value}`, pin),
      colour: sym!.colours?.[`${f.key}:${o.value}`] ?? o.colour,
      shape: sym!.shapes?.[`${f.key}:${o.value}`] ?? o.shape,
      ...(sizeOf(sym!.sizes?.[`${f.key}:${o.value}`], size)),
    })),
  });
  return {
    ...layer,
    fields: fix(layer.fields),
    visit_fields: fix(layer.visit_fields),
    style: { ...layer.style, size: sym!.size ?? layer.style?.size, none_colour: sym!.none ?? layer.style?.none_colour },
  };
}
