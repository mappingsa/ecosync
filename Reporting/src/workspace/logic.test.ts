import { test } from "node:test";
import assert from "node:assert/strict";
import type { Feature, TargetRow } from "../data/types";
import { applyFilters, facets, measure, NO_FILTERS, sortRows, toCsv, toGeoJson, toRow, totals, type Item } from "./logic";

const targets: TargetRow[] = [{ species: "African Boxthorn", control_method: "Cut and swab", colour: "#2E7D32" }];
const pt = (id: string, job: string | null, species: string, method: string | null, t: number, acc: number | null = 0.8): Item => ({
  layer: "points",
  f: { type: "Feature", geometry: { type: "Point", coordinates: [136.1, -34.2] },
    properties: { id, Job_Number: job, weed_species: species, control_type: method, treatment_time: t, gps_accuracy_m: acc } },
});
// ~100 m square near Berri
const sq: Feature = { type: "Feature", properties: { id: "a1", Job_Number: "EP-C489.5", weed_species: "Gazania", control_type: "Spot Spray", treatment_time: 5 },
  geometry: { type: "Polygon", coordinates: [[[140.6, -34.3], [140.601087, -34.3], [140.601087, -34.300901], [140.6, -34.300901], [140.6, -34.3]]] } };
const track: Item = { layer: "tracks", f: { type: "Feature", properties: { id: "t1", Job_Number: "DEW-NP", treatment_time: 1 },
  geometry: { type: "MultiLineString", coordinates: [[[140.6, -34.3], [140.6, -34.31]]] } } };

const items: Item[] = [
  pt("p1", "EP-C489.5", "African Boxthorn", null, 3),       // method from targets
  pt("p2", "EP-C489.5", "African Boxthorn", "Spot Spray", 1, null),
  pt("p3", null, "Gazania", "Spot Spray", 2),
  { layer: "polygons", f: sq },
  track,
];

test("facets count jobs over every layer, species and methods over treatments only", () => {
  const f = facets(items, targets);
  assert.deepEqual(f.jobs, [["(no job)", 1], ["DEW-NP", 1], ["EP-C489.5", 3]]);
  assert.deepEqual(f.species, [["African Boxthorn", 2], ["Gazania", 2]]);
  assert.deepEqual(f.methods, [["Cut and swab", 1], ["Spot Spray", 3]]);
});

test("filters combine; the track stays whatever species is picked", () => {
  assert.equal(applyFilters(items, NO_FILTERS, targets).length, 5);
  const box = applyFilters(items, { ...NO_FILTERS, species: ["African Boxthorn"] }, targets);
  assert.deepEqual(box.map((i) => i.f.properties.id), ["p1", "p2", "t1"]);
  const cut = applyFilters(items, { jobs: ["EP-C489.5"], species: [], methods: ["Cut and swab"] }, targets);
  assert.deepEqual(cut.map((i) => i.f.properties.id), ["p1"]);
  assert.deepEqual(applyFilters(items, { ...NO_FILTERS, jobs: ["(no job)"] }, targets).map((i) => i.f.properties.id), ["p3"]);
});

test("table rows sort both ways with blanks last", () => {
  const rows = items.map((i) => toRow(i, targets));
  assert.deepEqual(sortRows(rows, "time", true).map((r) => r.key), ["points:p2", "tracks:t1", "points:p3", "points:p1", "polygons:a1"]);
  assert.deepEqual(sortRows(rows, "accuracy", false).map((r) => r.key).slice(-3), ["points:p2", "polygons:a1", "tracks:t1"]);
  assert.equal(rows[3].size! > 9_800 && rows[3].size! < 10_200, true);   // the 1 ha square
  assert.equal(rows[4].species, "");                                     // tracks have no species
});

test("totals", () => {
  const t = totals(items);
  assert.equal(t.points, 3);
  assert.equal(t.areas, 1);
  assert.ok(Math.abs(t.areaM2 - 10_000) < 200);
  assert.equal(t.tracks, 1);
  assert.ok(Math.abs(t.trackM - 1109) < 10);   // 0.01 degree of latitude
});

test("measuring a line and a closed shape", () => {
  assert.deepEqual(measure([]), { lengthM: 0, areaM2: null });
  const two = measure([[140.6, -34.3], [140.6, -34.31]]);
  assert.ok(Math.abs(two.lengthM - 1109) < 10);
  assert.equal(two.areaM2, null);
  const sqm = measure([[140.6, -34.3], [140.601087, -34.3], [140.601087, -34.300901], [140.6, -34.300901]]);
  assert.ok(Math.abs(sqm.areaM2! - 10_000) < 200);
});

test("CSV: local time, quoting, middle of an area", () => {
  const withComma = pt("p9", "EP-C489.5", "Boxthorn, African", "Spot Spray", Date.UTC(2026, 10, 18, 0, 0, 0));
  const csv = toCsv([withComma, { layer: "polygons", f: sq }], targets, "Australia/Adelaide").split("\r\n");
  assert.equal(csv[0], "layer,job,species,method,time_local,accuracy_m,length_m,area_m2,lon,lat,id");
  assert.equal(csv[1], 'Points,EP-C489.5,"Boxthorn, African",Spot Spray,2026-11-18 10:30:00,0.8,,,136.1000000,-34.2000000,p9');
  assert.match(csv[2], /^Areas,EP-C489\.5,Gazania,Spot Spray,.*,\d+\.\d,140\.6005435,-34\.3004505,a1$/);
});

test("GeoJSON keeps the shapes and tidy properties", () => {
  const g = JSON.parse(toGeoJson(items, targets, "Australia/Adelaide"));
  assert.equal(g.features.length, 5);
  assert.equal(g.features[0].properties.method, "Cut and swab");
  assert.equal(g.features[4].properties.layer, "Track");
  assert.equal(g.features[4].properties.species, null);
  assert.ok(g.features[3].properties.area_m2 > 9_800);
});

test("Shapefile zip: one per kind of record, readable by the importer", async () => {
  const { toShapefileZip } = await import("./logic");
  const { unzip } = await import("./importers/zip");
  const { readShapefile } = await import("./importers/shapefile");
  const files = await unzip(toShapefileZip(items, targets, "Australia/Adelaide", "ecosync_x"));
  const names = [...files.keys()];
  for (const k of ["points", "areas", "tracks"]) assert.ok(names.includes(`ecosync_x_${k}.shp`), k);
  assert.ok(names.includes("ecosync_x_README.txt"));
  const pts = readShapefile("p", files.get("ecosync_x_points.shp")!, files.get("ecosync_x_points.dbf"), undefined, "UTF-8");
  assert.equal(pts.features.length, items.filter((i) => i.layer === "points").length);
  assert.equal(pts.features[0].properties.METHOD, "Cut and swab");
  assert.equal(typeof pts.features[0].properties.ACCURACY_M, "number");
  const ar = readShapefile("a", files.get("ecosync_x_areas.shp")!, files.get("ecosync_x_areas.dbf"));
  assert.equal(ar.features[0].geometry?.type, "Polygon");
  assert.ok((ar.features[0].properties.AREA_M2 as number) > 9_800);
  assert.ok(Math.abs((ar.features[0].properties.AREA_HA as number) - (ar.features[0].properties.AREA_M2 as number) / 10000) < 1e-3);
  const tr = readShapefile("t", files.get("ecosync_x_tracks.shp")!, files.get("ecosync_x_tracks.dbf"));
  assert.ok((tr.features[0].properties.LENGTH_M as number) > 1000);
});

test("KML: folders per kind, coloured", async () => {
  const { toKml } = await import("./logic");
  const k = toKml(items, targets, "Australia/Adelaide", "x", (it) => (it.layer === "tracks" ? "#00E5FF" : "#2E7D32"));
  assert.match(k, /<Folder><name>Points \(\d+\)<\/name>/);
  assert.match(k, /<Folder><name>Track \(1\)<\/name>/);
  assert.match(k, /<color>ff327d2e<\/color>/);
  assert.match(k, /African Boxthorn - Cut and swab/);
});

test("scale, coordinates and coordinate search", async () => {
  const { scaleDenominator, fmtScale, fmtCoord, parseLatLon } = await import("./logic");
  assert.ok(Math.abs(scaleDenominator(0, 0) - 295_829_000) < 5000); // MapLibre zoom 0: the world is 512 px wide
  assert.equal(fmtScale(1234.5), "1:1,200");
  assert.equal(fmtScale(512), "1:512");
  assert.equal(fmtCoord([140.6, -34.3]), "34.30000° S, 140.60000° E");
  assert.deepEqual(parseLatLon("-34.30, 140.60"), [140.6, -34.3]);
  assert.deepEqual(parseLatLon("34.3 S 140.6 E"), [140.6, -34.3]);
  assert.deepEqual(parseLatLon("140.6 -34.3"), [140.6, -34.3]);
  assert.equal(parseLatLon("EP-C489.5"), null);
  assert.equal(parseLatLon("200, 300"), null);
});

test("heat map: points count 1, areas by size (capped), tracks left out", async () => {
  const { heatPoints } = await import("./logic");
  const big: Item = { layer: "polygons", f: { type: "Feature", properties: {}, geometry: { type: "Polygon", coordinates: [[[140, -34], [140.1, -34], [140.1, -34.1], [140, -34.1], [140, -34]]] } } };
  const h = heatPoints([items[0], { layer: "polygons", f: sq }, big, track]);
  assert.equal(h.length, 3);
  assert.equal(h[0].properties.w, 1);
  assert.ok(Math.abs(h[1].properties.w - 21) < 0.5, `1 ha area weighs about 21: ${h[1].properties.w}`);
  assert.equal(h[2].properties.w, 40);
  assert.ok(Math.abs(h[1].geometry.coordinates[0] - 140.6005435) < 1e-6);
});
