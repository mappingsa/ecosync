import { test } from "node:test";
import assert from "node:assert/strict";
import type { Feature } from "../data/types";
import { geomToEwkt } from "../workspace/importers";
import { readDbf, readShapefile } from "../workspace/importers/shapefile";
import { dbfNames } from "../workspace/importers/shpwrite";
import { unzip } from "../workspace/importers/zip";
import type { Site, SiteLayer, Visit } from "./sites";
import { draftFromFile, guessField, layerGeoJson, layerKml, layerShapefileZip, prepareImport, sitesCsvFull, splitByKind, visitsCsv } from "./transfer";

const pt = (x: number, y: number, props: Record<string, unknown>): Feature => ({ type: "Feature", geometry: { type: "Point", coordinates: [x, y] }, properties: props as never });

test("import: field types guessed from the columns", () => {
  assert.equal(guessField("Count", [1, 2, 3, null], []).type, "integer");
  assert.equal(guessField("Depth", ["1.5", "2", ""], []).type, "number");
  assert.equal(guessField("Code", ["007", "012", "013"], []).type, "text"); // leading zeros: a code, not a number
  assert.equal(guessField("Visited", ["2025-03-07", "7/3/2025"], []).type, "date");
  assert.equal(guessField("Logged", ["2025-03-07T09:30:00Z", "2025-03-08T10:00:00Z"], []).type, "datetime");
  assert.equal(guessField("Logged", ["2025-03-07T00:00:00Z", "2025-03-08T00:00:00Z"], []).type, "date");
  const ty = guessField("Type", ["Trap", "Larvae", "Trap", "Larvae", "Trap"], []);
  assert.equal(ty.type, "choice");
  assert.deepEqual(ty.options!.map((o) => o.value), ["Larvae", "Trap"]);
  assert.equal(guessField("Wet", [true, false, true], []).type, "choice");
  assert.equal(guessField("Notes", ["x".repeat(200)], []).type, "longtext");
  assert.equal(guessField("Name", ["A", "B", "A"], []).type, "text"); // names stay text even if they repeat
  assert.equal(guessField("Site_Code", [], ["site_code"]).key, "site_code_2");
});

test("import: a file becomes a layer draft, then rows to save", () => {
  const feats = [
    pt(140.1, -34.1, { OBJECTID: 1, GlobalID: "{A}", Name: "T1", Type: "Trap", Depth: "0.5", Visited: "7/3/2025", Wet: "Yes" }),
    pt(140.2, -34.2, { OBJECTID: 2, GlobalID: "{B}", Name: "T2", Type: "Trap", Depth: 1, Visited: null, Wet: "No" }),
    pt(140.3, -34.3, { OBJECTID: 3, GlobalID: "{C}", Name: "L1", Type: "Larvae", Depth: "", Visited: "2025-03-09", Wet: "no" }),
  ];
  const d = draftFromFile("Bait stations.shp", "point", feats);
  assert.equal(d.name, "Bait stations");
  assert.deepEqual(d.fields.map((f) => [f.key, f.type]), [["name", "text"], ["type", "choice"], ["depth", "number"], ["visited", "date"], ["wet", "choice"]]);
  assert.equal(d.label_field, "name");
  assert.equal(d.style.colour_by, "type");
  assert.deepEqual(d.visit_fields, []);
  // someone renames a field and changes Wet to text before saving: values still come from the right column
  const edited = { ...d, fields: d.fields.map((f) => (f.key === "depth" ? { ...f, label: "Water depth", key: "water_depth" } : f.key === "wet" ? { ...f, type: "text" as const, options: undefined } : f)) };
  const { draft, rows, skipped } = prepareImport(edited, feats, geomToEwkt);
  assert.equal(skipped, 0);
  assert.equal(rows.length, 3);
  assert.deepEqual(rows[0], { attrs: { name: "T1", type: "Trap", water_depth: 0.5, visited: "2025-03-07", wet: "Yes" }, ewkt: "SRID=4326;POINT(140.1 -34.1)", source_ref: "{A}" });
  assert.deepEqual(rows[1].attrs, { name: "T2", type: "Trap", water_depth: 1, wet: "No" });
  assert.equal(rows[2].attrs.depth, undefined);
  assert.ok(draft.fields.every((f) => !("source" in f)), "the import-only column names aren't saved");
});

test("import: pick lists gain values the list doesn't have; duplicate IDs aren't used", () => {
  const feats = [pt(1, 1, { Kind: "A", GlobalID: "x" }), pt(2, 2, { Kind: "A", GlobalID: "x" }), pt(3, 3, { Kind: "B", GlobalID: "y" })];
  const d = draftFromFile("k", "point", feats);
  const cut = { ...d, fields: d.fields.map((f) => ({ ...f, options: f.options?.filter((o) => o.value === "A") })) };
  const { draft, rows } = prepareImport(cut, feats, geomToEwkt);
  assert.deepEqual(draft.fields[0].options!.map((o) => o.value), ["A", "B"]);
  assert.ok(rows.every((r) => r.source_ref === null));
});

test("import: mixed files split into one layer per shape", () => {
  const parts = splitByKind({
    name: "Mixed", projection: "", warnings: [], features: [
      pt(1, 1, {}), { type: "Feature", geometry: { type: "Polygon", coordinates: [[[0, 0], [1, 0], [1, 1], [0, 0]]] }, properties: {} }, pt(2, 2, {}),
    ],
  });
  assert.deepEqual(parts.map((p) => [p.name, p.kind, p.features.length]), [["Mixed (points)", "point", 2], ["Mixed (areas)", "polygon", 1]]);
  const { rows, skipped } = prepareImport(draftFromFile("Mixed", "point", parts[0].features), [...parts[0].features, ...parts[1].features], geomToEwkt);
  assert.equal(rows.length, 2);
  assert.equal(skipped, 1);
});

// --- export ---

const layer: SiteLayer = {
  id: "L", name: "Mosquito Sites", geometry_type: "point", description: null, label_field: "site", style: { colour_by: "risk" }, job_id: null,
  fields: [
    { key: "site", label: "Site", type: "text" },
    { key: "type", label: "Type", type: "choice", options: [{ value: "Larvae", label: "Larval site" }, { value: "Trap", label: "Adult trap", colour: "#FFA726" }] },
    { key: "water_present", label: "Water present", type: "text" },
    { key: "water_present_long", label: "Water present (long)", type: "text" },
  ],
  visit_fields: [
    { key: "risk", label: "Risk", type: "choice", options: [{ value: "High", colour: "#EF5350" }] },
    { key: "count", label: "Mosquito count", type: "integer" },
    { key: "treatments", label: "Treatment", type: "treatments" },
    { key: "photos", label: "Photos", type: "photos" },
  ],
};
const site = (id: string, attrs: Record<string, unknown>, xy: [number, number]): Site => ({
  id, layer_id: "L", attrs, geometry: { type: "Point", coordinates: xy }, gnss: null, source: "app", created_at: "", created_by: null, updated_at: "", updated_by: null,
  last_visit_id: null, last_visited_at: "2026-11-24T01:13:26Z", last_date_approx: false, last_attrs: { risk: "High", count: 4 }, last_treatments: [], last_by: null, visit_count: 2, photo_count: 1,
});
const sites = [site("s1", { site: "R1L65", type: "Larvae", water_present: "Yes, ‘deep’ – reeds" }, [140.7, -34.2]), site("s2", { site: "REN-001", type: "Trap" }, [140.75, -34.18])];
const visit = (id: string, f: string, at: string | null, attrs: Record<string, unknown>, approx = false): Visit => ({
  id, feature_id: f, visited_at: at, date_approx: approx, attrs, treatments: id === "v1" ? [{ product: "ProLink XR Briquets", amount: 3, unit: "count" }] : [], source: "app", created_by: "jayme@x", updated_at: "", updated_by: null,
});
const visits = [visit("v2", "s1", "2026-10-01T00:30:00Z", { risk: "High" }, true), visit("v1", "s1", "2026-11-24T01:13:26Z", { risk: "High", count: 4 }), visit("v3", "s2", null, {})];

test("export: Shapefile zip with a visits table, readable by the importer", async () => {
  const files = await unzip(layerShapefileZip(layer, sites, visits));
  assert.deepEqual([...files.keys()].sort(), [
    "Mosquito_Sites.cpg", "Mosquito_Sites.dbf", "Mosquito_Sites.prj", "Mosquito_Sites.shp", "Mosquito_Sites.shx",
    "Mosquito_Sites_README.txt", "Mosquito_Sites_visits.cpg", "Mosquito_Sites_visits.csv", "Mosquito_Sites_visits.dbf"]);
  const td = new TextDecoder();
  const l = readShapefile("x", files.get("Mosquito_Sites.shp")!, files.get("Mosquito_Sites.dbf"), td.decode(files.get("Mosquito_Sites.prj")), "UTF-8");
  assert.equal(l.features.length, 2);
  assert.deepEqual(l.features[0].geometry, { type: "Point", coordinates: [140.7, -34.2] });
  const p = l.features[0].properties;
  assert.equal(p.SITE_ID, "s1");
  assert.equal(p.SITE, "R1L65");
  assert.equal(p.TYPE, "Larvae");
  assert.equal(p.WATER_PRES, "Yes, ‘deep’ – reeds"); // UTF-8 kept
  assert.ok("WATER_PR_2" in p);
  assert.equal(p.LAST_VISIT, "2026-11-24T11:43");
  assert.equal(p.VISITS, 2);
  const v = readDbf(files.get("Mosquito_Sites_visits.dbf")!, "UTF-8");
  assert.equal(v.length, 3);
  assert.deepEqual(v.map((r) => [r.SITE_ID, r.VISIT_ID, r.VISIT_DATE, r.RISK || null, r.MOSQUITO_C, r.TREATMENT || null, r.DATE_APPRX]), [
    ["s1", "v1", "2026-11-24", "High", 4, "ProLink XR Briquets × 3", false],
    ["s1", "v2", "2026-10-01", "High", null, null, true],
    ["s2", "v3", null, null, null, null, null],
  ]);
  const readme = td.decode(files.get("Mosquito_Sites_README.txt"));
  assert.match(readme, /Join it to Mosquito_Sites\.shp on SITE_ID/);
  assert.match(readme, /Larvae = Larval site/);
});

test("export: areas and lines as Shapefiles (outer rings clockwise)", async () => {
  const sq = [[0, 0], [1, 0], [1, 1], [0, 1], [0, 0]]; // anticlockwise, as GeoJSON has it
  const area: SiteLayer = { ...layer, geometry_type: "polygon", visit_fields: [] };
  const s = { ...sites[0], geometry: { type: "Polygon" as const, coordinates: [sq] } };
  const files = await unzip(layerShapefileZip(area, [s], []));
  assert.ok(!files.has("Mosquito_Sites_visits.dbf"));
  const shp = files.get("Mosquito_Sites.shp")!;
  const dv = new DataView(shp.buffer, shp.byteOffset);
  assert.equal(dv.getInt32(32, true), 5);
  // first point after the header, record header, type, box, counts, part index: 100 + 8 + 44 + 4
  const xs = [0, 1, 2, 3].map((i) => [dv.getFloat64(156 + i * 16, true), dv.getFloat64(164 + i * 16, true)]);
  assert.deepEqual(xs, [[0, 0], [0, 1], [1, 1], [1, 0]]); // clockwise
  const back = readShapefile("x", shp, files.get("Mosquito_Sites.dbf"));
  assert.equal(back.features[0].geometry?.type, "Polygon");
  const line: SiteLayer = { ...layer, geometry_type: "line", visit_fields: [] };
  const ls = { ...sites[0], geometry: { type: "LineString" as const, coordinates: [[0, 0], [1, 1], [2, 0]] } };
  const lf = await unzip(layerShapefileZip(line, [ls], []));
  assert.deepEqual(readShapefile("x", lf.get("Mosquito_Sites.shp")!).features[0].geometry, { type: "LineString", coordinates: [[0, 0], [1, 1], [2, 0]] });
});

test("export: GeoJSON, KML and CSVs", () => {
  const gj = JSON.parse(layerGeoJson(layer, sites, visits));
  assert.equal(gj.features.length, 2);
  assert.equal(gj.features[0].properties.site, "R1L65");
  assert.deepEqual(gj.features[0].properties.visits.map((v: any) => [v.visit_id, v.visited_at, v.count, v.treatments]), [["v1", "2026-11-24T11:43", 4, "ProLink XR Briquets × 3"], ["v2", "2026-10-01T10:00", null, null]]);
  assert.equal(gj.fields.water_present, "Water present");
  const kml = layerKml(layer, sites, visits, "risk");
  assert.match(kml, /<name>R1L65<\/name>/);
  assert.match(kml, /<coordinates>140.7,-34.2,0<\/coordinates>/);
  assert.match(kml, /<color>ff5053ef<\/color>/); // High risk red, as aabbggrr
  assert.match(kml, /Adult trap/);
  const sc = sitesCsvFull(layer, sites).split("\r\n");
  assert.equal(sc[0], "Site ID,Site,Type,Water present,Water present (long),Longitude,Latitude,Last visit,Last risk,Last mosquito count,Last treatment,Visits,Photos");
  assert.match(sc[1], /^s1,R1L65,Larval site,/);
  const vc = visitsCsv(layer, sites, visits).split("\r\n");
  assert.equal(vc[0], "Site ID,Site,Visit ID,Date,Date approximate,Risk,Mosquito count,Treatment,Recorded by");
  assert.equal(vc[1], "s1,R1L65,v1,2026-11-24 11:43,No,High,4,ProLink XR Briquets × 3,jayme@x");
  assert.equal(vc[3], "s2,REN-001,v3,,,,,,jayme@x");
});

test("export: DBF column names", () => {
  assert.deepEqual(dbfNames(["Site", "Water present", "Water present (long)", "1st count", "Café"]), ["SITE", "WATER_PRES", "WATER_PR_2", "F_1ST_COUN", "CAFE"]);
});
