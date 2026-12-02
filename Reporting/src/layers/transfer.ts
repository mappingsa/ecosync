// Getting site layers in and out:
//   - a file (Shapefile, KML, GPX, GeoJSON, CSV) -> a new editable layer, its fields guessed from the columns
//   - a layer -> Shapefile (zip, with the visits as a related table), GeoJSON, KML, CSV

import type { Attributes, Feature, Geometry, Position } from "../data/types";
import type { ImportLayer } from "../workspace/importers/formats";
import { dbfNames, numberShape, PRJ_WGS84, textWidth, writeDbf, writeShp, type DbfField, type DbfValue } from "../workspace/importers/shpwrite";
import { zip } from "../workspace/importers/zip";
import {
  displayValue, keyFromLabel, siteColour, siteLabel, treatmentText, visitWhen,
  type FieldDef, type FieldOption, type LayerDraft, type Site, type SiteLayer, type Values, type Visit,
} from "./sites";

export type Kind = "point" | "line" | "polygon";

export function kindOf(g: Geometry | null): Kind | null {
  if (!g) return null;
  if (g.type === "Point") return "point";
  if (g.type === "LineString" || g.type === "MultiLineString") return "line";
  return "polygon";
}

const KIND_WORD: Record<Kind, string> = { point: "points", line: "lines", polygon: "areas" };

/** An editable layer holds one kind of shape: a file with points and areas becomes two layers. */
export function splitByKind(l: ImportLayer): { kind: Kind; name: string; features: Feature[] }[] {
  const by = new Map<Kind, Feature[]>();
  for (const f of l.features) {
    const k = kindOf(f.geometry);
    if (!k) continue;
    if (!by.has(k)) by.set(k, []);
    by.get(k)!.push(f);
  }
  return [...by.entries()].map(([kind, features]) => ({ kind, features, name: by.size > 1 ? `${l.name} (${KIND_WORD[kind]})` : l.name }));
}

// --- guessing fields from the file's columns ------------------------------------------

/** Columns that are bookkeeping from the program that made the file, not information about the site. */
const SKIP = /^(objectid|fid|ogc_fid|shape_?(leng|length|area)|shape__(length|area)|globalid|guid|created_(user|date)|last_edited_(user|date)|creationdate|creator|editdate|editor|_.*)$/i;
const ID_COL = /^(globalid|guid)$/i;
const NAME_COL = /^(name|site|site_?(id|code|name|no)|code|id|label|title|ref)$/i;
const PALETTE = ["#42A5F5", "#66BB6A", "#FFA726", "#AB47BC", "#EF5350", "#26A69A", "#FFCA28", "#8D6E63", "#5C6BC0", "#EC407A", "#C0CA33", "#29B6F6"];
const CHOICE_MAX = 12;

const isoDate = /^\d{4}-\d{2}-\d{2}$/;
const isoTime = /^\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}/;
const auDate = /^(\d{1,2})\/(\d{1,2})\/(\d{4})$/;
const empty = (v: unknown) => v == null || (typeof v === "string" && v.trim() === "");

/** "7/3/2025" -> "2025-03-07"; ISO dates pass through. */
function dateValue(v: unknown): string | null {
  const s = String(v).trim();
  if (isoDate.test(s)) return s;
  if (isoTime.test(s)) return s.slice(0, 10);
  const m = auDate.exec(s);
  if (m) return `${m[3]}-${m[2].padStart(2, "0")}-${m[1].padStart(2, "0")}`;
  return null;
}

function numberValue(v: unknown): number | null {
  if (typeof v === "number") return Number.isFinite(v) ? v : null;
  const s = String(v).trim().replace(/,/g, "");
  return /^-?\d+(\.\d+)?$/.test(s) ? Number(s) : null;
}

/** The field type that best fits a column's values. */
export function guessField(name: string, values: unknown[], taken: string[]): FieldDef & { source: string } {
  const vals = values.filter((v) => !empty(v));
  const label = name.replace(/_/g, " ").replace(/\s+/g, " ").trim() || name;
  const base = { key: keyFromLabel(label, taken), label, source: name };
  if (!vals.length) return { ...base, type: "text" };
  if (vals.every((v) => typeof v === "boolean" || /^(true|false|yes|no|y|n)$/i.test(String(v)))) {
    return { ...base, type: "choice", options: [{ value: "Yes", colour: PALETTE[1] }, { value: "No", colour: "#9E9E9E" }] };
  }
  // numbers, unless they're codes with leading zeros ("007")
  if (vals.every((v) => numberValue(v) != null) && !vals.some((v) => typeof v === "string" && /^-?0\d/.test(v.trim()))) {
    return { ...base, type: vals.every((v) => Number.isInteger(numberValue(v))) ? "integer" : "number" };
  }
  if (vals.every((v) => dateValue(v) != null)) {
    const timed = vals.some((v) => isoTime.test(String(v).trim()) && !/[T ]00:00(:00(\.0+)?)?(Z|[+-]00:?00)?$/.test(String(v).trim()));
    return { ...base, type: timed ? "datetime" : "date" };
  }
  const strs = vals.map((v) => String(v).trim());
  const distinct = [...new Set(strs)];
  const longest = Math.max(...strs.map((s) => s.length));
  if (distinct.length <= CHOICE_MAX && distinct.length < strs.length && longest <= 40 && !NAME_COL.test(name)) {
    const options: FieldOption[] = distinct.sort((a, b) => a.localeCompare(b, "en-AU", { numeric: true }))
      .map((value, i) => ({ value, colour: PALETTE[i % PALETTE.length] }));
    return { ...base, type: "choice", options };
  }
  return { ...base, type: longest > 120 ? "longtext" : "text" };
}

/** A layer draft for a file's features: its fields from the columns, its shape, its name. */
export function draftFromFile(name: string, kind: Kind, features: Feature[]): LayerDraft {
  const cols: string[] = [];
  for (const f of features) for (const k of Object.keys(f.properties ?? {})) if (!cols.includes(k) && !SKIP.test(k)) cols.push(k);
  const taken: string[] = [];
  const fields = cols.map((c) => {
    const f = guessField(c, features.map((x) => x.properties?.[c]), taken);
    taken.push(f.key);
    return f;
  });
  if (!fields.length) fields.push({ key: "name", label: "Name", type: "text", source: "" });
  const nameField = fields.find((f) => NAME_COL.test(f.source) && (f.type === "text" || f.type === "integer"))
    ?? fields.find((f) => f.type === "text");
  const choice = fields.find((f) => f.type === "choice" && (f.options?.length ?? 0) >= 2);
  return {
    name: name.replace(/\.[a-z0-9]+$/i, "").trim().slice(0, 80) || "Imported layer",
    geometry_type: kind,
    description: "",
    fields,
    visit_fields: [],
    label_field: nameField?.key ?? null,
    style: choice ? { colour_by: choice.key } : {},
  };
}

/** One field's value from the file, in the form the field stores. */
function convert(f: FieldDef, v: unknown): unknown {
  if (empty(v)) return undefined;
  switch (f.type) {
    case "integer": { const n = numberValue(v); return n == null ? undefined : Math.round(n); }
    case "number": return numberValue(v) ?? undefined;
    case "date": return dateValue(v) ?? undefined;
    case "datetime": {
      const d = dateValue(v) && !isoTime.test(String(v).trim()) ? `${dateValue(v)}T00:00:00` : String(v).trim();
      const t = new Date(d);
      return Number.isNaN(t.getTime()) ? undefined : t.toISOString();
    }
    case "choice":
      if (typeof v === "boolean") return v ? "Yes" : "No";
      if (/^(true|y|yes)$/i.test(String(v)) && f.options?.some((o) => o.value === "Yes")) return "Yes";
      if (/^(false|n|no)$/i.test(String(v)) && f.options?.some((o) => o.value === "No")) return "No";
      return String(v).trim();
    case "treatments": case "photos": return undefined;
    default: return String(v);
  }
}

export interface ImportRow { attrs: Values; ewkt: string; source_ref: string | null }

/**
 * The rows to save for a layer made from a file, and the layer as it'll be saved:
 * pick lists gain any values in the file that aren't in them yet, and the
 * import-only `source` (which column a field came from) is dropped.
 */
export function prepareImport(d: LayerDraft, features: Feature[], toEwkt: (g: Geometry) => string): { draft: LayerDraft; rows: ImportRow[]; skipped: number } {
  const from = d.fields.filter((f: FieldDef & { source?: string }) => f.source) as (FieldDef & { source: string })[];
  // a GlobalID column, if every feature has a different one, so the same file imported again can be matched
  const idCol = features.length ? Object.keys(features[0].properties ?? {}).find((k) => ID_COL.test(k)) : undefined;
  const ids = idCol ? features.map((f) => f.properties?.[idCol]) : [];
  const useIds = !!idCol && ids.every((x) => !empty(x)) && new Set(ids.map(String)).size === ids.length;
  const kind = d.geometry_type;
  const rows: ImportRow[] = [];
  let skipped = 0;
  const extra = new Map<string, Set<string>>(); // pick list values not in the list yet
  features.forEach((f, i) => {
    if (!f.geometry || kindOf(f.geometry) !== kind) { skipped++; return; }
    const attrs: Values = {};
    for (const fd of from) {
      const v = convert(fd, f.properties?.[fd.source]);
      if (v === undefined) continue;
      attrs[fd.key] = v;
      if (fd.type === "choice" && !fd.options?.some((o) => o.value === v)) {
        if (!extra.has(fd.key)) extra.set(fd.key, new Set());
        extra.get(fd.key)!.add(String(v));
      }
    }
    rows.push({ attrs, ewkt: toEwkt(f.geometry), source_ref: useIds ? String(ids[i]) : null });
  });
  const clean = (fs: FieldDef[]) => fs.map((f) => {
    const { source: _s, ...rest } = f as FieldDef & { source?: string };
    const more = extra.get(f.key);
    if (!more) return rest;
    const have = rest.options ?? [];
    return { ...rest, options: [...have, ...[...more].map((value, i) => ({ value, colour: PALETTE[(have.length + i) % PALETTE.length] }))] };
  });
  return { draft: { ...d, fields: clean(d.fields), visit_fields: clean(d.visit_fields) }, rows, skipped };
}

// --- exporting ------------------------------------------------------------------------

const ADL = "Australia/Adelaide";

/** "2026-11-30T09:15" in Adelaide time, for files (sorts properly, reads plainly). */
function localIso(iso: string | null, timeZone = ADL): string {
  if (!iso) return "";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return "";
  const p = Object.fromEntries(new Intl.DateTimeFormat("en-AU", { timeZone, year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", hourCycle: "h23" })
    .formatToParts(d).map((x) => [x.type, x.value]));
  return `${p.year}-${p.month}-${p.day}T${p.hour}:${p.minute}`;
}
const localDate = (iso: string | null) => localIso(iso).slice(0, 10);

/** A field's value as a plain value for a file: choices as their stored value, dates as ISO, products as text. */
function plain(f: FieldDef, v: unknown): string | number | null {
  if (v == null || v === "") return null;
  if (f.type === "treatments") return Array.isArray(v) && v.length ? (v as Parameters<typeof treatmentText>[0][]).map(treatmentText).join("; ") : null;
  if (f.type === "photos") return Array.isArray(v) ? v.length : null;
  if (f.type === "integer" || f.type === "number") { const n = Number(v); return Number.isFinite(n) ? n : null; }
  if (f.type === "datetime") return localIso(String(v));
  if (f.type === "date") return String(v).slice(0, 10);
  return String(v);
}

const exportable = (fs: FieldDef[]) => fs.filter((f) => f.type !== "photos");

/** Visits by site, newest first. */
function bySite(visits: Visit[]): Map<string, Visit[]> {
  const m = new Map<string, Visit[]>();
  for (const v of visits) {
    if (!m.has(v.feature_id)) m.set(v.feature_id, []);
    m.get(v.feature_id)!.push(v);
  }
  for (const list of m.values()) list.sort((a, b) => (b.visited_at ?? "").localeCompare(a.visited_at ?? ""));
  return m;
}

/** GeoJSON: every site with its fields, and its visits (newest first) as a list on each site. */
export function layerGeoJson(layer: SiteLayer, sites: Site[], visits: Visit[]): string {
  const vs = bySite(visits);
  const features = sites.filter((s) => s.geometry).map((s) => {
    const props: Attributes = { site_id: s.id };
    for (const f of exportable(layer.fields)) props[f.key] = plain(f, s.attrs?.[f.key]) as never;
    if (layer.visit_fields.length) {
      props.visits = (vs.get(s.id) ?? []).map((v) => {
        const o: Record<string, unknown> = { visit_id: v.id, visited_at: v.visited_at ? localIso(v.visited_at) : null, date_approx: v.date_approx };
        for (const f of exportable(layer.visit_fields)) o[f.key] = plain(f, f.type === "treatments" ? v.treatments : v.attrs?.[f.key]);
        o.recorded_by = v.created_by ?? null;
        return o;
      }) as never;
    }
    return { type: "Feature", geometry: s.geometry, properties: props };
  });
  return JSON.stringify({
    type: "FeatureCollection",
    name: layer.name,
    // field names -> labels, so the file explains itself
    fields: Object.fromEntries([...exportable(layer.fields), ...exportable(layer.visit_fields)].map((f) => [f.key, f.label])),
    features,
  });
}

const csvCell = (v: unknown) => {
  const t = v == null ? "" : String(v);
  return /[",\n\r]/.test(t) ? `"${t.replace(/"/g, '""')}"` : t;
};
const csv = (head: string[], rows: unknown[][]) => [head.map(csvCell).join(","), ...rows.map((r) => r.map(csvCell).join(","))].join("\r\n");

/** WKT for lines and areas in a CSV (points get Longitude / Latitude columns instead). */
function wkt(g: Geometry | null): string {
  if (!g) return "";
  const pt = (p: Position) => `${+p[0].toFixed(7)} ${+p[1].toFixed(7)}`;
  const path = (r: Position[]) => `(${r.map(pt).join(", ")})`;
  switch (g.type) {
    case "Point": return `POINT (${pt(g.coordinates)})`;
    case "LineString": return `LINESTRING ${path(g.coordinates)}`;
    case "MultiLineString": return `MULTILINESTRING (${g.coordinates.map(path).join(", ")})`;
    case "Polygon": return `POLYGON (${g.coordinates.map(path).join(", ")})`;
    case "MultiPolygon": return `MULTIPOLYGON (${g.coordinates.map((p) => `(${p.map(path).join(", ")})`).join(", ")})`;
  }
}

/** Sites CSV: the site fields (as people read them), where it is, and its latest visit. */
export function sitesCsvFull(layer: SiteLayer, sites: Site[]): string {
  const pts = layer.geometry_type === "point";
  const sf = exportable(layer.fields), vf = exportable(layer.visit_fields);
  const head = ["Site ID", ...sf.map((f) => f.label), ...(pts ? ["Longitude", "Latitude"] : ["WKT"]),
    ...(layer.visit_fields.length ? ["Last visit", ...vf.map((f) => `Last ${f.label.toLowerCase()}`), "Visits"] : []), "Photos"];
  const rows = sites.map((s) => [
    s.id,
    ...sf.map((f) => displayValue(f, s.attrs?.[f.key])),
    ...(pts
      ? s.geometry?.type === "Point" ? [+s.geometry.coordinates[0].toFixed(7), +s.geometry.coordinates[1].toFixed(7)] : ["", ""]
      : [wkt(s.geometry)]),
    ...(layer.visit_fields.length
      ? [s.last_visited_at ? visitWhen({ visited_at: s.last_visited_at, date_approx: !!s.last_date_approx }) : "",
        ...vf.map((f) => displayValue(f, f.type === "treatments" ? s.last_treatments : s.last_attrs?.[f.key])), s.visit_count]
      : []),
    s.photo_count,
  ]);
  return csv(head, rows);
}

/** Visits CSV: one row per visit, joined to the sites by Site ID. */
export function visitsCsv(layer: SiteLayer, sites: Site[], visits: Visit[]): string {
  const name = new Map(sites.map((s) => [s.id, siteLabel(layer, s)]));
  const vf = exportable(layer.visit_fields);
  const head = ["Site ID", "Site", "Visit ID", "Date", "Date approximate", ...vf.map((f) => f.label), "Recorded by"];
  const list = [...visits].filter((v) => name.has(v.feature_id))
    .sort((a, b) => (name.get(a.feature_id) ?? "").localeCompare(name.get(b.feature_id) ?? "", "en-AU", { numeric: true }) || (b.visited_at ?? "").localeCompare(a.visited_at ?? ""));
  const rows = list.map((v) => [
    v.feature_id, name.get(v.feature_id), v.id, localIso(v.visited_at).replace("T", " "), v.visited_at ? (v.date_approx ? "Yes" : "No") : "",
    ...vf.map((f) => displayValue(f, f.type === "treatments" ? v.treatments : v.attrs?.[f.key])), v.created_by ?? "",
  ]);
  return csv(head, rows);
}

// KML -------------------------------------------------------------------------------

const xml = (s: unknown) => String(s ?? "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
/** "#FFA726" -> KML's aabbggrr */
const kmlColour = (hex: string, alpha = "ff") => {
  const h = hex.replace("#", "").padEnd(6, "0").slice(0, 6);
  return `${alpha}${h.slice(4, 6)}${h.slice(2, 4)}${h.slice(0, 2)}`.toLowerCase();
};
const kmlCoords = (r: Position[]) => r.map((p) => `${+p[0].toFixed(7)},${+p[1].toFixed(7)},0`).join(" ");

function kmlGeometry(g: Geometry): string {
  switch (g.type) {
    case "Point": return `<Point><coordinates>${kmlCoords([g.coordinates])}</coordinates></Point>`;
    case "LineString": return `<LineString><tessellate>1</tessellate><coordinates>${kmlCoords(g.coordinates)}</coordinates></LineString>`;
    case "MultiLineString": return `<MultiGeometry>${g.coordinates.map((l) => kmlGeometry({ type: "LineString", coordinates: l })).join("")}</MultiGeometry>`;
    case "Polygon": return `<Polygon>${g.coordinates.map((r, i) => `<${i ? "innerBoundaryIs" : "outerBoundaryIs"}><LinearRing><coordinates>${kmlCoords(r)}</coordinates></LinearRing></${i ? "innerBoundaryIs" : "outerBoundaryIs"}>`).join("")}</Polygon>`;
    case "MultiPolygon": return `<MultiGeometry>${g.coordinates.map((p) => kmlGeometry({ type: "Polygon", coordinates: p })).join("")}</MultiGeometry>`;
  }
}

/** KML for Google Earth: each site coloured as on the map, its fields, and its visit history in the pop-up. */
export function layerKml(layer: SiteLayer, sites: Site[], visits: Visit[], colourBy: string | null): string {
  const vs = bySite(visits);
  const sf = exportable(layer.fields), vf = exportable(layer.visit_fields);
  const styles = new Map<string, string>();
  const styleId = (c: string) => {
    const id = `c${c.replace("#", "").toLowerCase()}`;
    if (!styles.has(id)) {
      styles.set(id, `<Style id="${id}"><IconStyle><color>${kmlColour(c)}</color><scale>0.9</scale><Icon><href>https://maps.google.com/mapfiles/kml/shapes/placemark_circle.png</href></Icon></IconStyle>`
        + `<LineStyle><color>${kmlColour(c)}</color><width>3</width></LineStyle><PolyStyle><color>${kmlColour(c, "66")}</color></PolyStyle></Style>`);
    }
    return id;
  };
  const marks = sites.filter((s) => s.geometry).map((s) => {
    const sv = vs.get(s.id) ?? [];
    const table = sv.length
      ? `<table border="1" cellpadding="3" style="border-collapse:collapse"><tr><th>Date</th>${vf.map((f) => `<th>${xml(f.label)}</th>`).join("")}</tr>`
        + sv.map((v) => `<tr><td>${xml(visitWhen(v))}</td>${vf.map((f) => `<td>${xml(displayValue(f, f.type === "treatments" ? v.treatments : v.attrs?.[f.key]))}</td>`).join("")}</tr>`).join("")
        + "</table>"
      : "";
    const desc = sf.map((f) => `<b>${xml(f.label)}:</b> ${xml(displayValue(f, s.attrs?.[f.key]))}`).join("<br>") + (table ? `<br><br><b>Visits</b><br>${table}` : "");
    const data = [["site_id", "Site ID", s.id], ...sf.map((f) => [f.key, f.label, displayValue(f, s.attrs?.[f.key])])]
      .map(([k, l, v]) => `<Data name="${xml(k)}"><displayName>${xml(l)}</displayName><value>${xml(v)}</value></Data>`).join("");
    return `<Placemark><name>${xml(siteLabel(layer, s))}</name><styleUrl>#${styleId(siteColour(layer, s, colourBy))}</styleUrl>`
      + `<description><![CDATA[${desc}]]></description><ExtendedData>${data}</ExtendedData>${kmlGeometry(s.geometry!)}</Placemark>`;
  });
  return `<?xml version="1.0" encoding="UTF-8"?>\n<kml xmlns="http://www.opengis.net/kml/2.2"><Document><name>${xml(layer.name)}</name>`
    + `${[...styles.values()].join("")}${marks.join("\n")}</Document></kml>`;
}

// Shapefile ----------------------------------------------------------------------------

/** DBF columns for some fields: name, type and width from the values. */
function dbfColumns(fields: FieldDef[], values: DbfValue[][], taken: string[]): { cols: DbfField[]; names: string[] } {
  const names = dbfNames(fields.map((f) => f.label), taken);
  const cols = fields.map((f, i): DbfField => {
    const col = values.map((r) => r[i]);
    if (f.type === "integer" || f.type === "number") return { name: names[i], type: "N", ...numberShape(col, f.type === "integer") };
    if (f.type === "date") return { name: names[i], type: "D", width: 8 };
    return { name: names[i], type: "C", width: textWidth(col) };
  });
  return { cols, names };
}

const safeFile = (s: string) => s.replace(/[^\w\-]+/g, "_").replace(/^_+|_+$/g, "") || "layer";

/**
 * A zipped Shapefile of the sites, plus the visits as a table that joins on SITE_ID
 * (visits.dbf for ArcGIS / QGIS, visits.csv for Excel), and a note of what each column is.
 */
export function layerShapefileZip(layer: SiteLayer, sites: Site[], visits: Visit[]): Uint8Array {
  const base = safeFile(layer.name);
  const sf = exportable(layer.fields);
  const hasVisits = layer.visit_fields.length > 0;
  // sites
  const siteVals = sites.map((s) => sf.map((f) => plain(f, s.attrs?.[f.key])));
  const { cols: siteCols, names: siteNames } = dbfColumns(sf, siteVals, ["SITE_ID", "LAST_VISIT", "VISITS", "PHOTOS"]);
  const fixed: DbfField[] = [{ name: "SITE_ID", type: "C", width: 36 }];
  const tail: DbfField[] = [
    ...(hasVisits ? [{ name: "LAST_VISIT", type: "C" as const, width: 16 }, { name: "VISITS", type: "N" as const, width: 6, decimals: 0 }] : []),
    { name: "PHOTOS", type: "N", width: 6, decimals: 0 },
  ];
  const siteRows: DbfValue[][] = sites.map((s, i) => [
    s.id, ...siteVals[i],
    ...(hasVisits ? [localIso(s.last_visited_at), s.visit_count ?? 0] : []),
    s.photo_count ?? 0,
  ]);
  const { shp, shx } = writeShp(layer.geometry_type, sites.map((s) => s.geometry));
  const files: [string, Uint8Array | string][] = [
    [`${base}.shp`, shp], [`${base}.shx`, shx], [`${base}.dbf`, writeDbf([...fixed, ...siteCols, ...tail], siteRows)],
    [`${base}.prj`, PRJ_WGS84], [`${base}.cpg`, "UTF-8"],
  ];
  // visits
  const notes: string[] = [`${layer.name} - exported ${localIso(new Date().toISOString()).replace("T", " ")} (Adelaide time)`, "",
    `${base}.shp: the sites (${sites.length}). Coordinates are longitude / latitude (WGS84 / GDA2020, within 2 m).`, "",
    "Columns:", "  SITE_ID     the site's ID in EcoSync", ...sf.map((f, i) => `  ${siteNames[i].padEnd(11)} ${f.label}`)];
  if (hasVisits) {
    notes.push("  LAST_VISIT  date and time of the latest visit", "  VISITS      how many visits", "  PHOTOS      how many photos");
    const vf = exportable(layer.visit_fields);
    const known = new Set(sites.map((s) => s.id));
    const vl = visits.filter((v) => known.has(v.feature_id)).sort((a, b) => a.feature_id.localeCompare(b.feature_id) || (b.visited_at ?? "").localeCompare(a.visited_at ?? ""));
    const vVals = vl.map((v) => vf.map((f) => plain(f, f.type === "treatments" ? v.treatments : v.attrs?.[f.key])));
    const { cols: vCols, names: vNames } = dbfColumns(vf, vVals, ["SITE_ID", "VISIT_ID", "VISIT_DATE", "VISIT_TIME", "DATE_APPRX", "BY"]);
    const vHead: DbfField[] = [
      { name: "SITE_ID", type: "C", width: 36 }, { name: "VISIT_ID", type: "C", width: 36 },
      { name: "VISIT_DATE", type: "D", width: 8 }, { name: "VISIT_TIME", type: "C", width: 16 }, { name: "DATE_APPRX", type: "L", width: 1 },
    ];
    const by: DbfField = { name: "BY", type: "C", width: textWidth(vl.map((v) => v.created_by)) };
    const vRows: DbfValue[][] = vl.map((v, i) => [v.feature_id, v.id, localDate(v.visited_at) || null, localIso(v.visited_at), v.visited_at ? v.date_approx : null, ...vVals[i], v.created_by]);
    files.push([`${base}_visits.dbf`, writeDbf([...vHead, ...vCols, by], vRows)], [`${base}_visits.cpg`, "UTF-8"],
      [`${base}_visits.csv`, visitsCsv(layer, sites, visits)]);
    notes.push("", `${base}_visits.dbf (and .csv): every visit (${vl.length}), newest first for each site.`,
      `  Join it to ${base}.shp on SITE_ID (ArcGIS: Add Join or Relate; QGIS: Joins).`, "", "Columns:",
      "  SITE_ID     the site it belongs to", "  VISIT_ID    the visit's ID in EcoSync", "  VISIT_DATE  date", "  VISIT_TIME  date and time (Adelaide)",
      "  DATE_APPRX  T = the date is approximate (imported from the last edit date)",
      ...vf.map((f, i) => `  ${vNames[i].padEnd(11)} ${f.label}`), "  BY          who recorded it");
  } else notes.push("  PHOTOS      how many photos");
  const choices = [...layer.fields, ...layer.visit_fields].filter((f) => f.type === "choice" && f.options?.some((o) => o.label && o.label !== o.value));
  if (choices.length) {
    notes.push("", "Pick list values (stored value = shown as):");
    for (const f of choices) notes.push(`  ${f.label}: ${(f.options ?? []).map((o) => `${o.value} = ${o.label ?? o.value}`).join("; ")}`);
  }
  files.push([`${base}_README.txt`, notes.join("\r\n")]);
  return zip(files);
}
