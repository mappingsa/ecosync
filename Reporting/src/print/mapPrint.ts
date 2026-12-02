// Making a PDF map in the browser: draw the current view off-screen at print
// resolution, gather the legend and summary, and lay out the page (layout.ts).

import maplibregl from "maplibre-gl";
import { CONFIG } from "../config";
import type { WorkspaceLayer } from "../data/platform";
import type { Feature, Geometry, TargetRow } from "../data/types";
import { labelImage, shapeImage } from "../workspace/WorkspaceMap";
import { legend, shapeLegend, siteColour, siteLabel, siteShape, siteSize, type Site, type SiteLayer } from "../layers/sites";
import { colourKey } from "../report/colours";
import { methodOf, speciesOf } from "../report/stats";
import type { ImageBytes } from "../report/pdf";
import { fmtArea, fmtLength, totals, type Item } from "../workspace/logic";
import { buildMapPdf, framePx, type MapLegendRow, type PaperSize } from "./mapPdf";
import { DEFAULT_PURPOSE, elPx, longDate, mapEl, renderLayoutPdf, standardDisclaimer, type Layout } from "./layout";

export const TRACK_COLOUR = "#00E5FF";
const SHAPE: Record<WorkspaceLayer, MapLegendRow["shape"]> = { points: "point", lines: "line", polygons: "polygon", tracks: "track" };
const ORDER: WorkspaceLayer[] = ["polygons", "lines", "points"];

export interface PrintRef {
  name: string;
  colour: string;
  features: Feature[];
}

/** Legend rows: one per species + method + kind of record, most used first within each kind. */
export function legendRows(items: Item[], targets: TargetRow[], colours: Map<string, string>, refs: PrintRef[] = [], sites: PrintSites[] = []): MapLegendRow[] {
  const rows = new Map<string, MapLegendRow>();
  let tracks = 0;
  for (const it of items) {
    if (it.layer === "tracks") { tracks++; continue; }
    const species = speciesOf(it.f.properties), method = methodOf(it.f.properties, targets);
    const k = `${it.layer}|${colourKey(species, method)}`;
    const r = rows.get(k) ?? { label: species || "(no species)", detail: method, colour: colours.get(colourKey(species, method)) ?? "#888888", shape: SHAPE[it.layer], count: 0 };
    r.count!++;
    rows.set(k, r);
  }
  const out = [...rows.entries()]
    .sort(([a, x], [b, y]) => ORDER.indexOf(b.split("|")[0] as WorkspaceLayer) - ORDER.indexOf(a.split("|")[0] as WorkspaceLayer) || `${x.label} ${x.detail}`.localeCompare(`${y.label} ${y.detail}`))
    .map(([, r]) => r);
  if (tracks) out.push({ label: "Vehicle track", colour: TRACK_COLOUR, shape: "track", count: tracks });
  for (const s of sites) out.push(...s.legend);
  for (const r of refs) {
    const poly = r.features.some((f) => /Polygon/.test(f.geometry?.type ?? ""));
    const line = r.features.some((f) => /LineString/.test(f.geometry?.type ?? ""));
    out.push({ label: r.name, colour: r.colour, shape: poly ? "polygon" : line ? "line" : "point" });
  }
  return out;
}

/** "Work shown" lines for the summary box. */
export function summaryRows(items: Item[], sites: PrintSites[] = []): [string, string][] {
  const t = totals(items);
  const out: [string, string][] = [];
  for (const x of sites) out.push([x.name, `${x.draw.length.toLocaleString("en-AU")} site${x.draw.length === 1 ? "" : "s"}`]);
  if (t.points) out.push(["Points treated", t.points.toLocaleString("en-AU")]);
  if (t.areas) out.push(["Area treated", `${fmtArea(t.areaM2)} (${t.areas.toLocaleString("en-AU")})`]);
  if (t.lines) out.push(["Lines treated", `${fmtLength(t.lengthM)} (${t.lines.toLocaleString("en-AU")})`]);
  if (t.tracks) out.push(["Distance tracked", fmtLength(t.trackM)]);
  return out;
}

const haversine = (a: maplibregl.LngLat, b: maplibregl.LngLat) => {
  const R = 6371008.8, r = Math.PI / 180;
  const dLat = (b.lat - a.lat) * r, dLng = (b.lng - a.lng) * r;
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(a.lat * r) * Math.cos(b.lat * r) * Math.sin(dLng / 2) ** 2;
  return 2 * R * Math.asin(Math.sqrt(h));
};

export type Bounds = [number, number, number, number]; // west, south, east, north
/** What a printed map shows: a box to fit, or a centre and zoom (for a frame drawn at 96 CSS px per inch). */
export type PrintView = { bounds: Bounds } | { center: [number, number]; zoom: number };

/** A site layer on a printed map: its symbols as on the Map tab, and its legend rows. */
export interface PrintSites {
  name: string;
  draw: { colour: string; shape?: string; size?: number; label?: string; geometry: Geometry }[];
  legend: MapLegendRow[];
}

/**
 * A site layer as a printed map shows it: each site's symbol as on the Map tab (the
 * legend's hidden groups already left out of `sites`), and legend rows for the
 * colours (Colour by) and shapes (Shape by).
 */
export function printSites(layer: SiteLayer, sites: Site[], colourBy: string | null, labels = false): PrintSites {
  const shapeBy = layer.style?.shape_by ?? null;
  const kind: MapLegendRow["shape"] = layer.geometry_type === "line" ? "line" : layer.geometry_type === "polygon" ? "polygon" : "point";
  const field = (k: string | null) => [...layer.fields, ...layer.visit_fields].find((f) => f.key === k);
  const legendRows: MapLegendRow[] = [];
  const colours = colourBy ? legend(layer, sites, colourBy).filter((r) => r.n) : [];
  if (colours.length) {
    for (const r of colours) legendRows.push({ label: r.label, detail: `${field(colourBy)?.label ?? ""} · ${layer.name}`, colour: r.colour, shape: kind, count: r.n });
  } else {
    legendRows.push({ label: layer.name, colour: sites[0] ? siteColour(layer, sites[0], colourBy) : "#42A5F5", shape: kind, count: sites.length });
  }
  if (kind === "point" && shapeBy && shapeBy !== colourBy) {
    const SHAPE: Record<string, MapLegendRow["shape"]> = { circle: "point", square: "square", triangle: "triangle", diamond: "diamond" };
    for (const r of shapeLegend(layer, sites, shapeBy).filter((x) => x.n)) {
      legendRows.push({ label: r.label, detail: field(shapeBy)?.label, colour: r.pin ?? "#9E9E9E", shape: SHAPE[r.shape] ?? "point", count: r.n });
    }
  }
  return {
    name: layer.name,
    draw: sites.filter((x) => x.geometry).map((x) => ({
      colour: siteColour(layer, x, colourBy), shape: siteShape(layer, x, shapeBy), size: siteSize(layer, x, colourBy),
      label: labels ? siteLabel(layer, x) : undefined, geometry: x.geometry!,
    })),
    legend: legendRows,
  };
}

/** The records and reference layers to draw, and how. */
export interface PrintData {
  items: Item[];
  targets: TargetRow[];
  colours: Map<string, string>;
  basemap: "imagery" | "streets";
  refs?: PrintRef[];
  sites?: PrintSites[];
}

export function printStyle(basemap: "imagery" | "streets", withBase = true): maplibregl.StyleSpecification {
  if (!withBase) return { version: 8, sources: {}, layers: [{ id: "bg", type: "background", paint: { "background-color": "#eef0ec" } }] };
  return {
    version: 8,
    sources: {
      base: basemap === "imagery"
        ? { type: "raster", tiles: [CONFIG.basemap.tiles], tileSize: 256, maxzoom: CONFIG.basemap.maxzoom }
        : { type: "raster", tiles: ["https://tile.openstreetmap.org/{z}/{x}/{y}.png"], tileSize: 256, maxzoom: 19 },
    },
    layers: [{ id: "base", type: "raster", source: "base" }],
  };
}

/** The spray records and reference layers, styled as on the Map tab. Also used by the layout designer's live map. */
export function addPrintLayers(map: maplibregl.Map, d: PrintData, rect?: Bounds | null) {
  const fc = (layer: WorkspaceLayer) => ({
    type: "FeatureCollection" as const,
    features: d.items.filter((i) => i.layer === layer && i.f.geometry).map((i) => ({
      type: "Feature" as const, geometry: i.f.geometry,
      properties: { _colour: layer === "tracks" ? TRACK_COLOUR : d.colours.get(colourKey(speciesOf(i.f.properties), methodOf(i.f.properties, d.targets))) ?? "#888888" },
    })),
  });
  const refs = {
    type: "FeatureCollection" as const,
    features: (d.refs ?? []).flatMap((r) => r.features.filter((f) => f.geometry).map((f) => ({ type: "Feature" as const, geometry: f.geometry, properties: { _colour: r.colour } }))),
  };
  map.addSource("ref", { type: "geojson", data: refs as any });
  for (const l of ["polygons", "lines", "tracks", "points"] as WorkspaceLayer[]) map.addSource(l, { type: "geojson", data: fc(l) as any });
  map.addLayer({ id: "ref-fill", type: "fill", source: "ref", filter: ["in", ["geometry-type"], ["literal", ["Polygon", "MultiPolygon"]]], paint: { "fill-color": ["get", "_colour"], "fill-opacity": 0.12 } });
  map.addLayer({ id: "ref-line", type: "line", source: "ref", filter: ["!=", ["geometry-type"], "Point"], paint: { "line-color": ["get", "_colour"], "line-width": 2 } });
  map.addLayer({ id: "ref-pt", type: "circle", source: "ref", filter: ["==", ["geometry-type"], "Point"], paint: { "circle-radius": 4, "circle-color": ["get", "_colour"], "circle-stroke-color": "#fff", "circle-stroke-width": 1 } });
  map.addLayer({ id: "poly-fill", type: "fill", source: "polygons", paint: { "fill-color": ["get", "_colour"], "fill-opacity": 0.35 } });
  map.addLayer({ id: "poly-edge", type: "line", source: "polygons", paint: { "line-color": ["get", "_colour"], "line-width": 2 } });
  map.addLayer({ id: "tracks", type: "line", source: "tracks", paint: { "line-color": TRACK_COLOUR, "line-width": 2, "line-dasharray": [2, 2] } });
  map.addLayer({ id: "lines", type: "line", source: "lines", paint: { "line-color": ["get", "_colour"], "line-width": 3 } });
  map.addLayer({
    id: "points", type: "circle", source: "points",
    paint: { "circle-color": ["get", "_colour"], "circle-stroke-color": "#000", "circle-stroke-width": 1, "circle-radius": ["interpolate", ["linear"], ["zoom"], 8, 2.5, 14, 4.5, 18, 7] },
  });
  // site layers (e.g. mosquito sites), with the shapes, colours, sizes and labels set on the Map tab
  if (d.sites?.length) {
    const sites = {
      type: "FeatureCollection" as const,
      features: d.sites.flatMap((s) => s.draw.map((x) => ({
        type: "Feature" as const, geometry: x.geometry,
        properties: { _colour: x.colour, _shape: x.shape ?? "circle", _size: x.size ?? 1, ...(x.label ? { _label: x.label } : {}) },
      }))),
    };
    map.on("styleimagemissing", (e: any) => {
      const m = /^st:(\w+):(#[0-9a-fA-F]{3,8})$/.exec(String(e.id));
      if (m && !map.hasImage(e.id)) map.addImage(e.id, shapeImage(m[1], m[2]), { pixelRatio: 2 });
      const t = /^lb:(.+)$/s.exec(String(e.id));
      if (t && !map.hasImage(e.id)) map.addImage(e.id, labelImage(t[1]), { pixelRatio: 2 });
    });
    map.addSource("sites", { type: "geojson", data: sites as any });
    map.addLayer({ id: "site-fill", type: "fill", source: "sites", filter: ["in", ["geometry-type"], ["literal", ["Polygon", "MultiPolygon"]]], paint: { "fill-color": ["get", "_colour"], "fill-opacity": 0.3 } });
    map.addLayer({ id: "site-line", type: "line", source: "sites", filter: ["!=", ["geometry-type"], "Point"], paint: { "line-color": ["get", "_colour"], "line-width": ["*", 2.5, ["get", "_size"]] } });
    map.addLayer({
      id: "site-pt", type: "symbol", source: "sites", filter: ["==", ["geometry-type"], "Point"],
      layout: { "icon-image": ["concat", "st:", ["get", "_shape"], ":", ["get", "_colour"]], "icon-size": ["*", 0.75, ["get", "_size"]], "icon-allow-overlap": true, "icon-ignore-placement": true },
    });
    map.addLayer({
      id: "site-label", type: "symbol", source: "sites", filter: ["has", "_label"],
      layout: { "icon-image": ["concat", "lb:", ["get", "_label"]], "icon-anchor": "left", "icon-offset": [14, 0], "icon-size": 0.85, "icon-padding": 1 },
    });
  }
  // locator maps: the main map's extent as a red box
  map.addSource("rect", { type: "geojson", data: rectFeature(rect) as any });
  map.addLayer({ id: "rect", type: "line", source: "rect", paint: { "line-color": "#E53935", "line-width": 2.5 } });
}

export function rectFeature(r?: Bounds | null) {
  if (!r) return { type: "FeatureCollection", features: [] };
  const [w, s, e, n] = r;
  return { type: "Feature", properties: {}, geometry: { type: "Polygon", coordinates: [[[w, s], [e, s], [e, n], [w, n], [w, s]]] } };
}

/**
 * A map for a PDF: `wPx` x `hPx` CSS pixels (the frame at 96 per inch), drawn at
 * `pixelRatio` times that (about 290 dpi, less for very big frames). Returns a
 * JPEG, the ground metres per CSS pixel measured on the drawn map (so the scale
 * bar is exact), and the view it ended up showing.
 */
export async function renderMap(o: PrintData & {
  wPx: number;
  hPx: number;
  view: PrintView;
  rect?: Bounds | null;
  pixelRatio?: number;
  withBase?: boolean;
}): Promise<{ image: ImageBytes; metresPerPx: number; basemapShown: boolean; center: [number, number]; zoom: number; bounds: Bounds }> {
  const withBase = o.withBase ?? true;
  const div = document.createElement("div");
  div.style.cssText = `position:fixed;left:-20000px;top:0;width:${o.wPx}px;height:${o.hPx}px;`;
  document.body.appendChild(div);
  const map = new maplibregl.Map({
    container: div,
    style: printStyle(o.basemap, withBase),
    interactive: false,
    attributionControl: false,
    pixelRatio: o.pixelRatio ?? Math.min(3, 3600 / Math.max(o.wPx, o.hPx)),
    canvasContextAttributes: { preserveDrawingBuffer: true },
    preserveDrawingBuffer: true,
    fadeDuration: 0,
  } as any);
  try {
    await new Promise<void>((ok) => map.once("load", () => ok()));
    addPrintLayers(map, o, o.rect);
    if ("bounds" in o.view) map.fitBounds(o.view.bounds, { padding: 0, maxZoom: 20, duration: 0 });
    else map.jumpTo({ center: o.view.center, zoom: o.view.zoom });
    await new Promise<void>((ok) => map.once("idle", () => ok()));
    const blob = await new Promise<Blob | null>((ok) => map.getCanvas().toBlob(ok, "image/jpeg", 0.9));
    if (!blob) throw new Error("The map could not be drawn.");
    const c = map.getCenter(), mid = map.project(c);
    const metresPerPx = haversine(map.unproject([mid.x - 50, mid.y]), map.unproject([mid.x + 50, mid.y])) / 100;
    const b = map.getBounds();
    return {
      image: { bytes: new Uint8Array(await blob.arrayBuffer()), type: "jpg" }, metresPerPx, basemapShown: withBase,
      center: [c.lng, c.lat], zoom: map.getZoom(), bounds: [b.getWest(), b.getSouth(), b.getEast(), b.getNorth()],
    };
  } catch (e) {
    if (withBase) return renderMap({ ...o, withBase: false }); // imagery refused: still give them a map
    throw e;
  } finally {
    map.remove();
    div.remove();
  }
}

/** The quick PDF's map, for a paper size's standard frame. */
export async function renderPrintMap(o: PrintData & { paper: PaperSize; bounds: Bounds }) {
  const px = framePx(o.paper);
  return renderMap({ ...o, wPx: px.w, hPx: px.h, view: { bounds: o.bounds } });
}

/** Any image the browser can show (PNG, JPEG, SVG, WebP) as PNG bytes for the PDF. */
export async function imageBytes(url: string | null | undefined, maxPx = 600): Promise<(ImageBytes & { aspect: number }) | null> {
  if (!url) return null;
  try {
    const img = new Image();
    img.crossOrigin = "anonymous";
    img.src = url;
    await img.decode();
    const k = Math.min(1, maxPx / Math.max(img.naturalWidth || maxPx, img.naturalHeight || maxPx));
    const c = document.createElement("canvas");
    c.width = Math.max(1, Math.round((img.naturalWidth || maxPx) * k));
    c.height = Math.max(1, Math.round((img.naturalHeight || maxPx) * k));
    c.getContext("2d")!.drawImage(img, 0, 0, c.width, c.height);
    const blob = await new Promise<Blob | null>((ok) => c.toBlob(ok, "image/png"));
    return blob ? { bytes: new Uint8Array(await blob.arrayBuffer()), type: "png", aspect: c.width / c.height } : null;
  } catch {
    return null; // a missing logo shouldn't stop the map
  }
}

export function saveFile(name: string, bytes: Uint8Array, type = "application/pdf") {
  const url = URL.createObjectURL(new Blob([bytes as BlobPart], { type }));
  const a = Object.assign(document.createElement("a"), { href: url, download: name });
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 2000);
}

export const safeFileName = (s: string) => s.replace(/·/g, "-").replace(/[^\w.,()\- ]+/g, "_").replace(/\s+/g, " ").trim().slice(0, 80) || "map";

/** Everything at once: draw, lay out, download. */
const creditsFor = (basemap: "imagery" | "streets", shown: boolean) =>
  !shown ? "Basemap unavailable when printed" : basemap === "imagery" ? CONFIG.basemap.attribution : "Map data © OpenStreetMap contributors";
const nowText = () => new Date().toLocaleString("en-AU", { timeZone: CONFIG.timeZone, dateStyle: "medium", timeStyle: "short" });

/** The words around a map: shared by the quick PDF and the layout designer. */
export interface PrintTexts {
  title: string;
  subtitle: string;
  orgLogoUrl: string | null;
  orgName: string;
  jobs: string[];
  note?: string | null;
  disclaimer?: string | null; // the organisation's own wording; empty = the standard wording
  ref?: string | null; // map reference; empty = the job numbers
  compiled?: string | null; // yyyy-mm-dd; empty = today
  purpose?: string | null;
  mainJobs?: string[]; // job numbers, most records first (picks the project for map numbers)
}

const todayIso = () => new Intl.DateTimeFormat("en-CA", { timeZone: CONFIG.timeZone }).format(new Date());
/** The per-map details the disclaimer fills in. */
export function mapDetails(t: PrintTexts) {
  return {
    compiled: longDate(t.compiled || todayIso()),
    ref: t.ref?.trim() || t.jobs.map((j) => j.split(" · ")[0]).join(", ") || "-",
    purpose: t.purpose?.trim() || DEFAULT_PURPOSE,
  };
}

export const disclaimerFor = (t: Pick<PrintTexts, "disclaimer" | "orgName">) => t.disclaimer?.trim() || standardDisclaimer(t.orgName);

/**
 * Quick PDF: the standard layout of what's on screen. `getRef` (optional) is asked
 * for the map reference once the map has been drawn, so a drawing that fails
 * doesn't use up a number. Returns the reference used.
 */
export async function downloadMapPdf(o: PrintData & PrintTexts & { paper: PaperSize; bounds: Bounds; getRef?: () => Promise<string>; onBytes?: (b: Uint8Array) => void }): Promise<string> {
  const [map, orgLogo, ecoSyncLogo] = await Promise.all([renderPrintMap(o), imageBytes(o.orgLogoUrl), imageBytes("/icon-192.png", 200)]);
  if (o.getRef) o = { ...o, ref: await o.getRef() };
  const bytes = await buildMapPdf({
    paper: o.paper,
    title: o.title,
    subtitle: o.subtitle,
    map: map.image,
    metresPerPx: map.metresPerPx,
    orgLogo,
    orgLogoAspect: orgLogo?.aspect ?? null,
    ecoSyncLogo,
    legend: legendRows(o.items, o.targets, o.colours, o.refs, o.sites),
    summary: summaryRows(o.items, o.sites),
    jobs: o.jobs,
    note: o.note,
    disclaimer: disclaimerFor(o),
    ...mapDetails(o),
    credits: creditsFor(o.basemap, map.basemapShown),
    org: o.orgName,
    date: nowText(),
  });
  const ref = mapDetails(o).ref;
  o.onBytes?.(bytes);
  saveFile(`${o.ref ? `${safeFileName(o.ref)} ` : ""}${safeFileName(o.title)} - ${o.paper}.pdf`, bytes);
  return ref;
}

/** Layout designer: draw its map(s) and fill in the page. */
export async function layoutPdf(layout: Layout, d: PrintData, view: PrintView, t: PrintTexts, getRef?: () => Promise<string>): Promise<{ bytes: Uint8Array; ref: string }> {
  const mEl = mapEl(layout);
  const insetEl = layout.elements.find((e) => e.kind === "inset");
  const [orgLogo, ecoSyncLogo] = await Promise.all([imageBytes(t.orgLogoUrl), imageBytes("/icon-192.png", 200)]);
  const main = mEl ? await renderMap({ ...d, wPx: elPx(mEl).w, hPx: elPx(mEl).h, view }) : null;
  let inset: ImageBytes | null = null;
  if (insetEl && main) {
    const px = elPx(insetEl);
    const r = await renderMap({
      ...d, wPx: px.w, hPx: px.h, rect: main.bounds, pixelRatio: 2,
      view: { center: main.center, zoom: Math.max(1, main.zoom - (insetEl.zoomOut ?? 4)) },
    });
    inset = r.image;
  }
  if (getRef) t = { ...t, ref: await getRef() };
  const bytes = await renderLayoutPdf(layout, {
    title: t.title, subtitle: t.subtitle, org: t.orgName, date: nowText(), note: t.note, disclaimer: disclaimerFor(t), ...mapDetails(t),
    credits: creditsFor(d.basemap, main?.basemapShown ?? true),
    map: main ? { image: main.image, metresPerPx: main.metresPerPx } : null,
    inset, orgLogo, ecoSyncLogo,
    legend: legendRows(d.items, d.targets, d.colours, d.refs, d.sites),
    summary: summaryRows(d.items, d.sites),
    jobs: t.jobs,
  });
  return { bytes, ref: mapDetails(t).ref };
}
