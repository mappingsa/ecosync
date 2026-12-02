// The map workspace's logic, kept apart from the screen so it can be tested:
// filters, the attribute table, measuring, and downloads.

import type { Feature, TargetRow } from "../data/types";
import type { WorkspaceLayer } from "../data/platform";
import { areaM2, attr, bounds, lengthM, methodOf, speciesOf } from "../report/stats";
import { numberShape, PRJ_WGS84, textWidth, writeDbf, writeShp, type DbfField, type DbfValue, type ShpKind } from "./importers/shpwrite";
import { zip } from "./importers/zip";

export interface Item {
  layer: WorkspaceLayer;
  f: Feature;
}

export interface Filters {
  jobs: string[]; // empty = all
  species: string[];
  methods: string[];
}

export const NO_FILTERS: Filters = { jobs: [], species: [], methods: [] };

export const LAYER_NAMES: Record<WorkspaceLayer, string> = {
  points: "Points", lines: "Lines", polygons: "Areas", tracks: "Track",
};

/** Tracks have a job but no species or method. */
const treated = (l: WorkspaceLayer) => l !== "tracks";

export const jobOf = (it: Item) => String(attr(it.f.properties, "Job_Number") ?? "").trim() || "(no job)";
export const keyOf = (it: Item) => `${it.layer}:${String(attr(it.f.properties, "id") ?? "")}`;

export type Facet = [value: string, count: number][];

/** The values present in the loaded records, with how many of each, for the filter lists. */
export function facets(items: Item[], targets: TargetRow[]): { jobs: Facet; species: Facet; methods: Facet } {
  const count = (vals: string[]): Facet => {
    const m = new Map<string, number>();
    for (const v of vals) m.set(v, (m.get(v) ?? 0) + 1);
    return [...m.entries()].sort((a, b) => a[0].localeCompare(b[0]));
  };
  const t = items.filter((i) => treated(i.layer));
  return {
    jobs: count(items.map(jobOf)),
    species: count(t.map((i) => speciesOf(i.f.properties))),
    methods: count(t.map((i) => methodOf(i.f.properties, targets))),
  };
}

export function applyFilters(items: Item[], fl: Filters, targets: TargetRow[]): Item[] {
  const jobs = new Set(fl.jobs), species = new Set(fl.species), methods = new Set(fl.methods);
  return items.filter((i) => {
    if (jobs.size && !jobs.has(jobOf(i))) return false;
    if (!treated(i.layer)) return true; // the track stays as context whatever species is picked
    if (species.size && !species.has(speciesOf(i.f.properties))) return false;
    if (methods.size && !methods.has(methodOf(i.f.properties, targets))) return false;
    return true;
  });
}

// --- attribute table ------------------------------------------------------------

export interface Row {
  key: string;
  layer: WorkspaceLayer;
  job: string;
  species: string;
  method: string;
  time: number; // epoch ms
  accuracy: number | null;
  size: number | null; // metres for lines and tracks, square metres for areas
}

export function toRow(it: Item, targets: TargetRow[]): Row {
  const p = it.f.properties;
  const acc = Number(attr(p, "gps_accuracy_m"));
  return {
    key: keyOf(it),
    layer: it.layer,
    job: jobOf(it),
    species: treated(it.layer) ? speciesOf(p) : "",
    method: treated(it.layer) ? methodOf(p, targets) : "",
    time: Number(attr(p, "treatment_time") ?? 0),
    accuracy: attr(p, "gps_accuracy_m") == null || !Number.isFinite(acc) ? null : acc,
    size: it.layer === "polygons" ? areaM2(it.f) : it.layer === "lines" || it.layer === "tracks" ? lengthM(it.f) : null,
  };
}

export type SortKey = keyof Omit<Row, "key">;

export function sortRows(rows: Row[], key: SortKey, asc: boolean): Row[] {
  const dir = asc ? 1 : -1;
  return [...rows].sort((a, b) => {
    const x = a[key], y = b[key];
    if (x == null && y == null) return 0;
    if (x == null) return 1; // blanks last either way
    if (y == null) return -1;
    return (typeof x === "number" && typeof y === "number" ? x - y : String(x).localeCompare(String(y))) * dir;
  });
}

// --- totals and measuring --------------------------------------------------------

export function totals(items: Item[]) {
  let points = 0, lines = 0, lengthMSum = 0, areas = 0, areaSum = 0, tracks = 0, trackM = 0;
  for (const i of items) {
    if (i.layer === "points") points++;
    else if (i.layer === "lines") { lines++; lengthMSum += lengthM(i.f); }
    else if (i.layer === "polygons") { areas++; areaSum += areaM2(i.f); }
    else { tracks++; trackM += lengthM(i.f); }
  }
  return { points, lines, lengthM: lengthMSum, areas, areaM2: areaSum, tracks, trackM };
}

/** Length of a drawn line, and area if it is closed into a shape (3+ points). */
export function measure(coords: [number, number][]): { lengthM: number; areaM2: number | null } {
  const line: Feature = { type: "Feature", properties: {}, geometry: { type: "LineString", coordinates: coords } };
  const ring = coords.length >= 3 ? [...coords, coords[0]] : null;
  return {
    lengthM: coords.length >= 2 ? lengthM(line) : 0,
    areaM2: ring ? areaM2({ type: "Feature", properties: {}, geometry: { type: "Polygon", coordinates: [ring] } }) : null,
  };
}

export const fmtLength = (m: number) => (m >= 1000 ? `${(m / 1000).toFixed(2)} km` : `${m.toFixed(0)} m`);
export const fmtArea = (m2: number) => (m2 >= 10000 ? `${(m2 / 10000).toFixed(2)} ha` : `${m2.toFixed(0)} m²`);

// --- downloads ---------------------------------------------------------------------

const localTime = (ms: number, timeZone: string) =>
  ms ? new Intl.DateTimeFormat("en-CA", {
    timeZone, year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", second: "2-digit", hour12: false,
  }).format(new Date(ms)).replace(", ", " ") : "";

const csvCell = (v: unknown) => {
  const s = v == null ? "" : String(v);
  return /[",\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
};

/** One row per record; lon/lat is the point, or the middle of a line or area. */
export function toCsv(items: Item[], targets: TargetRow[], timeZone: string): string {
  const head = ["layer", "job", "species", "method", "time_local", "accuracy_m", "length_m", "area_m2", "lon", "lat", "id"];
  const lines = [head.join(",")];
  for (const it of items) {
    const r = toRow(it, targets);
    const b = bounds([it.f]);
    lines.push([
      LAYER_NAMES[it.layer], r.job, r.species, r.method, localTime(r.time, timeZone), r.accuracy,
      it.layer === "lines" || it.layer === "tracks" ? r.size?.toFixed(1) : "",
      it.layer === "polygons" ? r.size?.toFixed(1) : "",
      b ? ((b[0] + b[2]) / 2).toFixed(7) : "", b ? ((b[1] + b[3]) / 2).toFixed(7) : "",
      attr(it.f.properties, "id"),
    ].map(csvCell).join(","));
  }
  return lines.join("\r\n") + "\r\n";
}

export function toGeoJson(items: Item[], targets: TargetRow[], timeZone: string): string {
  return JSON.stringify({
    type: "FeatureCollection",
    features: items.filter((i) => i.f.geometry).map((it) => {
      const r = toRow(it, targets);
      return {
        type: "Feature",
        geometry: it.f.geometry,
        properties: {
          layer: LAYER_NAMES[it.layer], job: r.job, species: r.species || null, method: r.method || null,
          time_local: localTime(r.time, timeZone), accuracy_m: r.accuracy,
          ...(it.layer === "polygons" ? { area_m2: Number(r.size?.toFixed(1)) } : {}),
          ...(it.layer === "lines" || it.layer === "tracks" ? { length_m: Number(r.size?.toFixed(1)) } : {}),
          id: attr(it.f.properties, "id") ?? null,
        },
      };
    }),
  });
}

// --- status bar and search -----------------------------------------------------------

/** Map scale 1:N at a latitude and zoom (Web Mercator, 96 dpi screen). */
export function scaleDenominator(lat: number, zoom: number): number {
  // MapLibre's zoom levels use 512-pixel tiles (half the 256-pixel convention)
  const metresPerPixel = (78271.51696 * Math.cos((lat * Math.PI) / 180)) / 2 ** zoom;
  return metresPerPixel * (96 / 0.0254);
}

export const fmtScale = (n: number) => `1:${Math.round(n > 1000 ? n / 100 : n) * (n > 1000 ? 100 : 1)}`.replace(/\B(?=(\d{3})+(?!\d))/g, ",");

export const fmtCoord = ([lon, lat]: [number, number]) =>
  `${Math.abs(lat).toFixed(5)}° ${lat < 0 ? "S" : "N"}, ${Math.abs(lon).toFixed(5)}° ${lon < 0 ? "W" : "E"}`;

/**
 * "-34.30, 140.60", "34.3 S 140.6 E", "140.6 -34.3" -> [lon, lat]. Australian
 * data, so a pair is read whichever way round makes a sensible lat / lon.
 */
export function parseLatLon(text: string): [number, number] | null {
  const t = text.trim().toUpperCase();
  const m = t.match(/^(-?\d+(?:\.\d+)?)\s*°?\s*([NS])?\s*[,\s]\s*(-?\d+(?:\.\d+)?)\s*°?\s*([EW])?$/);
  if (!m) return null;
  let a = Number(m[1]), b = Number(m[3]);
  if (m[2] === "S") a = -Math.abs(a);
  if (m[2] === "N") a = Math.abs(a);
  if (m[4] === "W") b = -Math.abs(b);
  if (m[4] === "E") b = Math.abs(b);
  const ok = (lat: number, lon: number) => Math.abs(lat) <= 90 && Math.abs(lon) <= 180;
  if (Math.abs(a) <= 90 && ok(a, b) && !(Math.abs(b) <= 90 && Math.abs(a) > 90)) return [b, a]; // lat, lon
  if (ok(b, a)) return [a, b];                                                                     // lon, lat
  return null;
}

// --- heat map -------------------------------------------------------------------------

/**
 * One weighted point per spray record for the heat map: a spot spray counts 1;
 * lines and areas count for more the bigger they are (capped, so one huge
 * area doesn't drown everything else). Tracks aren't spray, so they're left out.
 */
export function heatPoints(items: Item[]): { type: "Feature"; geometry: { type: "Point"; coordinates: [number, number] }; properties: { w: number } }[] {
  const out = [];
  for (const it of items) {
    if (it.layer === "tracks" || !it.f.geometry) continue;
    let at: [number, number], w: number;
    if (it.f.geometry.type === "Point") {
      at = it.f.geometry.coordinates;
      w = 1;
    } else {
      const b = bounds([it.f]);
      if (!b) continue;
      at = [(b[0] + b[2]) / 2, (b[1] + b[3]) / 2];
      w = it.layer === "polygons" ? Math.min(40, 1 + areaM2(it.f) / 500) : Math.min(20, 1 + lengthM(it.f) / 50);
    }
    out.push({ type: "Feature" as const, geometry: { type: "Point" as const, coordinates: at }, properties: { w: Math.round(w * 100) / 100 } });
  }
  return out;
}

// --- survey records (pest animals, tree health, vegetation, weed observations) ---------

/** Survey records come from report_surveys; their keys start "sv:". */
export const svKey = (f: Feature) => `sv:${String(attr(f.properties, "id") ?? "")}`;
const prop = (f: Feature, k: string) => {
  const v = f.properties[k];
  return v == null || v === "" ? null : String(v);
};
export const svJob = (f: Feature) => prop(f, "Job_Number")?.trim() || "(no job)";
/** "Pest animals", "Tree health", "Weed observations", "General lines"... */
export const svSurvey = (f: Feature) => (prop(f, "purpose") === "weeds" ? "Weed observations" : prop(f, "survey") === "General" ? "General lines" : prop(f, "survey") ?? "Survey");
/** "Crown condition – Moderate dieback", "Active warren". */
export const svActivity = (f: Feature) => [prop(f, "activity_group"), prop(f, "activity")].filter(Boolean).join(" – ") || "(no activity)";
export const svSpecies = (f: Feature) => prop(f, "species");
/** "48.5 cm", "40 %", "Q12 10x10 m", or null. */
export function svValue(f: Feature): string | null {
  const v = f.properties.value, t = prop(f, "value_text");
  if (v != null && v !== "" && Number.isFinite(Number(v))) {
    const u = prop(f, "value_unit");
    return `${Number(v)}${u ? (u === "%" ? " %" : ` ${u}`) : ""}`;
  }
  return t;
}
/** The species' colour; general lines white; anything else without a species amber. */
export const svColour = (f: Feature) => prop(f, "species_colour") ?? (svSurvey(f) === "General lines" ? "#FFFFFF" : "#FFB300");

export interface SurveyFilters {
  surveys: string[]; // empty = all
  activities: string[];
}
export const NO_SURVEY_FILTERS: SurveyFilters = { surveys: [], activities: [] };

const countFacet = (vals: string[]): Facet => {
  const m = new Map<string, number>();
  for (const v of vals) m.set(v, (m.get(v) ?? 0) + 1);
  return [...m.entries()].sort((a, b) => a[0].localeCompare(b[0]));
};

/** Surveys present, and the activities - only those of the picked surveys, when some are picked. */
export function surveyFacets(svs: Feature[], sf: SurveyFilters): { surveys: Facet; activities: Facet; species: Facet; jobs: Facet } {
  const inSurvey = sf.surveys.length ? svs.filter((f) => sf.surveys.includes(svSurvey(f))) : svs;
  return {
    surveys: countFacet(svs.map(svSurvey)),
    activities: countFacet(inSurvey.map(svActivity)),
    species: countFacet(svs.map(svSpecies).filter((s): s is string => !!s)),
    jobs: countFacet(svs.map(svJob)),
  };
}

/**
 * The job and species filters apply to survey records too. A record with no species
 * (a survey effort line, ground cover) stays as context when species are picked, like tracks.
 * The method filter is for treatments, so it hides every survey record.
 */
export function applySurveyFilters(svs: Feature[], fl: Filters, sf: SurveyFilters): Feature[] {
  if (fl.methods.length) return [];
  const jobs = new Set(fl.jobs), species = new Set(fl.species), surveys = new Set(sf.surveys), acts = new Set(sf.activities);
  return svs.filter((f) => {
    if (jobs.size && !jobs.has(svJob(f))) return false;
    const sp = svSpecies(f);
    if (species.size && sp && !species.has(sp)) return false;
    if (surveys.size && !surveys.has(svSurvey(f))) return false;
    if (acts.size && !acts.has(svActivity(f))) return false;
    return true;
  });
}

/** Two facets added together (treatments and surveys share the Job and Species lists). */
export function mergeFacets(a: Facet, b: Facet): Facet {
  const m = new Map(a);
  for (const [k, n] of b) m.set(k, (m.get(k) ?? 0) + n);
  return [...m.entries()].sort((x, y) => x[0].localeCompare(y[0]));
}

// Shapefile and KML -------------------------------------------------------------------

const SHP_SETS: { layer: WorkspaceLayer; suffix: string; kind: ShpKind }[] = [
  { layer: "points", suffix: "points", kind: "point" },
  { layer: "lines", suffix: "lines", kind: "line" },
  { layer: "polygons", suffix: "areas", kind: "polygon" },
  { layer: "tracks", suffix: "tracks", kind: "line" },
];

/**
 * A zip with one Shapefile per kind of record (points, lines, areas, tracks: a Shapefile
 * holds one shape type), in longitude / latitude, and a README of the columns.
 */
export function toShapefileZip(items: Item[], targets: TargetRow[], timeZone: string, base: string): Uint8Array {
  const files: [string, Uint8Array | string][] = [];
  const notes = [`EcoSync spray records - ${base}`, `Exported ${localTime(Date.now(), timeZone)} (${timeZone} time). Coordinates are longitude / latitude (WGS84 / GDA2020, within 2 m).`, ""];
  for (const set of SHP_SETS) {
    const its = items.filter((i) => i.layer === set.layer && i.f.geometry);
    if (!its.length) continue;
    const rows = its.map((it) => toRow(it, targets));
    const sized = set.layer === "polygons" ? "AREA" : set.layer === "points" ? null : "LENGTH";
    const values: DbfValue[][] = its.map((it, k) => {
      const r = rows[k];
      const t = localTime(r.time, timeZone);
      return [
        r.job, r.species || null, r.method || null, t.slice(0, 10) || null, t || null, r.accuracy,
        ...(sized === "AREA" ? [r.size == null ? null : +r.size.toFixed(1), r.size == null ? null : +(r.size / 10000).toFixed(4)] : sized ? [r.size == null ? null : +r.size.toFixed(1)] : []),
        attr(it.f.properties, "id") == null ? null : String(attr(it.f.properties, "id")),
      ];
    });
    const col = (i: number) => values.map((v) => v[i]);
    const fields: DbfField[] = [
      { name: "JOB", type: "C", width: textWidth(col(0)) },
      { name: "SPECIES", type: "C", width: textWidth(col(1)) },
      { name: "METHOD", type: "C", width: textWidth(col(2)) },
      { name: "DATE", type: "D", width: 8 },
      { name: "TIME_LOCAL", type: "C", width: 19 },
      { name: "ACCURACY_M", type: "N", ...numberShape(col(5), false) },
      ...(sized === "AREA"
        ? [{ name: "AREA_M2", type: "N" as const, width: 14, decimals: 1 }, { name: "AREA_HA", type: "N" as const, width: 14, decimals: 4 }]
        : sized ? [{ name: "LENGTH_M", type: "N" as const, width: 14, decimals: 1 }] : []),
      { name: "ID", type: "C", width: textWidth(values.map((v) => v[v.length - 1])) },
    ];
    const name = `${base}_${set.suffix}`;
    const { shp, shx } = writeShp(set.kind, its.map((i) => i.f.geometry));
    files.push([`${name}.shp`, shp], [`${name}.shx`, shx], [`${name}.dbf`, writeDbf(fields, values)], [`${name}.prj`, PRJ_WGS84], [`${name}.cpg`, "UTF-8"]);
    notes.push(`${name}.shp: ${its.length.toLocaleString()} ${LAYER_NAMES[set.layer].toLowerCase()}`);
  }
  notes.push("", "Columns:", "  JOB         job number", "  SPECIES     target species", "  METHOD      treatment method",
    "  DATE        date of treatment", "  TIME_LOCAL  date and time of treatment (local)", "  ACCURACY_M  GPS accuracy (m) when recorded",
    "  LENGTH_M    length (lines and tracks)", "  AREA_M2     area in square metres (areas)", "  AREA_HA     area in hectares (areas)", "  ID          the record's ID");
  files.push([`${base}_README.txt`, notes.join("\r\n")]);
  return zip(files);
}

const kx = (s: unknown) => String(s ?? "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
const kColour = (hex: string, alpha = "ff") => {
  const h = hex.replace("#", "").padEnd(6, "0").slice(0, 6);
  return `${alpha}${h.slice(4, 6)}${h.slice(2, 4)}${h.slice(0, 2)}`.toLowerCase();
};
const kCoords = (r: number[][]) => r.map((p) => `${+p[0].toFixed(7)},${+p[1].toFixed(7)},0`).join(" ");
function kGeom(g: NonNullable<Feature["geometry"]>): string {
  switch (g.type) {
    case "Point": return `<Point><coordinates>${kCoords([g.coordinates])}</coordinates></Point>`;
    case "LineString": return `<LineString><tessellate>1</tessellate><coordinates>${kCoords(g.coordinates)}</coordinates></LineString>`;
    case "MultiLineString": return `<MultiGeometry>${g.coordinates.map((l) => kGeom({ type: "LineString", coordinates: l })).join("")}</MultiGeometry>`;
    case "Polygon": return `<Polygon>${g.coordinates.map((r, i) => { const t = i ? "innerBoundaryIs" : "outerBoundaryIs"; return `<${t}><LinearRing><coordinates>${kCoords(r)}</coordinates></LinearRing></${t}>`; }).join("")}</Polygon>`;
    case "MultiPolygon": return `<MultiGeometry>${g.coordinates.map((p) => kGeom({ type: "Polygon", coordinates: p })).join("")}</MultiGeometry>`;
  }
}

/** KML for Google Earth: a folder per kind of record, coloured as on the map (species and method). */
export function toKml(items: Item[], targets: TargetRow[], timeZone: string, title: string, colourOf: (it: Item) => string): string {
  const styles = new Map<string, string>();
  const style = (c: string) => {
    const id = `c${c.replace("#", "").toLowerCase()}`;
    if (!styles.has(id)) styles.set(id, `<Style id="${id}"><IconStyle><color>${kColour(c)}</color><scale>0.8</scale><Icon><href>https://maps.google.com/mapfiles/kml/shapes/placemark_circle.png</href></Icon></IconStyle><LineStyle><color>${kColour(c)}</color><width>3</width></LineStyle><PolyStyle><color>${kColour(c, "66")}</color></PolyStyle></Style>`);
    return id;
  };
  const folders = SHP_SETS.map((set) => {
    const its = items.filter((i) => i.layer === set.layer && i.f.geometry);
    if (!its.length) return "";
    const marks = its.map((it) => {
      const r = toRow(it, targets);
      const rows: [string, unknown][] = [
        ["Job", r.job], ["Species", r.species], ["Method", r.method], ["Time", localTime(r.time, timeZone)],
        ["GPS accuracy (m)", r.accuracy],
        ...(it.layer === "polygons" && r.size != null ? [["Area", fmtArea(r.size)] as [string, unknown]] : []),
        ...((it.layer === "lines" || it.layer === "tracks") && r.size != null ? [["Length", fmtLength(r.size)] as [string, unknown]] : []),
      ];
      const desc = rows.filter(([, v]) => v != null && v !== "").map(([k, v]) => `<b>${kx(k)}:</b> ${kx(v)}`).join("<br>");
      const data = rows.map(([k, v]) => `<Data name="${kx(k)}"><value>${kx(v)}</value></Data>`).join("");
      const name = it.layer === "tracks" ? `Track ${localTime(r.time, timeZone).slice(0, 16)}` : [r.species, r.method].filter(Boolean).join(" - ") || LAYER_NAMES[it.layer];
      return `<Placemark><name>${kx(name)}</name><styleUrl>#${style(colourOf(it))}</styleUrl><description><![CDATA[${desc}]]></description><ExtendedData>${data}</ExtendedData>${kGeom(it.f.geometry!)}</Placemark>`;
    });
    return `<Folder><name>${kx(LAYER_NAMES[set.layer])} (${its.length})</name>${marks.join("\n")}</Folder>`;
  }).join("\n");
  return `<?xml version="1.0" encoding="UTF-8"?>\n<kml xmlns="http://www.opengis.net/kml/2.2"><Document><name>${kx(title)}</name>${[...styles.values()].join("")}\n${folders}</Document></kml>`;
}
