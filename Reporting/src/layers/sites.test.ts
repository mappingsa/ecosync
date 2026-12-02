import { test } from "node:test";
import assert from "node:assert/strict";
import {
  cleanValues, colourFields, currentValue, displayValue, filterSites, legend, nearestSite, searchSites, siteColour, siteIdOf,
  siteKey, siteLabel, sitesCsv, treatmentText, validate, visitWhen, NO_VALUE_COLOUR, type Site, type SiteLayer,
} from "./sites";

const layer: SiteLayer = {
  id: "L", name: "Mosquito Sites", geometry_type: "point", description: null, label_field: "site", style: { colour_by: "risk" }, job_id: null,
  fields: [
    { key: "site", label: "Site", type: "text", required: true },
    { key: "lga", label: "Council", type: "choice", required: true, options: [{ value: "RPC", label: "Renmark Paringa Council", colour: "#42A5F5" }, { value: "BBC", label: "Berri Barmera Council" }] },
    { key: "description", label: "Description", type: "longtext" },
  ],
  visit_fields: [
    { key: "risk", label: "Risk", type: "choice", options: [{ value: "Low", colour: "#66BB6A" }, { value: "Medium", colour: "#FFCA28" }, { value: "High", colour: "#EF5350" }] },
    { key: "mosquito_count", label: "Mosquito count", type: "integer", min: 0 },
    { key: "treatments", label: "Treatment", type: "treatments", category: "mosquito" },
    { key: "comment", label: "Comment", type: "longtext" },
    { key: "photos", label: "Photos", type: "photos" },
  ],
};

const site = (id: string, attrs: Record<string, unknown>, last: Record<string, unknown> = {}, xy: [number, number] = [140.7, -34.2]): Site => ({
  id, layer_id: "L", attrs, geometry: { type: "Point", coordinates: xy }, gnss: null, source: "arcgis",
  created_at: "", created_by: null, updated_at: "", updated_by: null,
  last_visit_id: Object.keys(last).length ? `v${id}` : null, last_visited_at: Object.keys(last).length ? "2026-11-24T01:13:26Z" : null,
  last_date_approx: false, last_attrs: last, last_treatments: [], last_by: null, visit_count: Object.keys(last).length ? 1 : 0, photo_count: 0,
});

const a = site("a", { site: "R1L65", lga: "RPC", description: "Stormwater outlets, reeds" }, { risk: "High", comment: "Pooling water" });
const b = site("b", { site: "B4L12", lga: "BBC" }, { risk: "Low" }, [140.6, -34.28]);
const c = site("c", { site: "L1L2", lga: "LWC" }, {}, [140.5, -34.3]);

test("keys and labels", () => {
  assert.equal(siteKey("abc"), "site:abc");
  assert.equal(siteIdOf("site:abc"), "abc");
  assert.equal(siteLabel(layer, a), "R1L65");
  assert.equal(siteLabel(layer, site("x", {})), "(unnamed site)");
  assert.deepEqual(colourFields(layer).map((f) => f.key), ["lga", "risk"]);
});

test("current values come from the site or its latest visit", () => {
  assert.equal(currentValue(layer, a, "lga"), "RPC");
  assert.equal(currentValue(layer, a, "risk"), "High");
  assert.equal(currentValue(layer, c, "risk"), undefined);
  assert.equal(currentValue(layer, a, "nope"), undefined);
});

test("colours and legend", () => {
  assert.equal(siteColour(layer, a, "risk"), "#EF5350");
  assert.equal(siteColour(layer, c, "risk"), NO_VALUE_COLOUR);
  assert.equal(siteColour(layer, b, "lga"), "#EF5350"); // second option, no colour set: from the palette
  assert.equal(siteColour(layer, c, "lga"), NO_VALUE_COLOUR); // LWC isn't on this test list
  const rows = legend(layer, [a, b, c], "risk");
  assert.deepEqual(rows.map((r) => [r.label, r.n]), [["Low", 1], ["Medium", 0], ["High", 1], ["Not recorded", 1]]);
  const byLga = legend(layer, [a, b, c], "lga");
  assert.deepEqual(byLga.map((r) => [r.label, r.n]), [["Renmark Paringa Council", 1], ["Berri Barmera Council", 1], ["LWC", 1]]);
  assert.deepEqual(legend(layer, [a, b], null), [{ label: "Mosquito Sites", value: "", colour: "#42A5F5", n: 2 }]);
});

test("treatments and display", () => {
  assert.equal(treatmentText({ product: "ProLink XR Briquets", amount: 3, unit: "count" }), "ProLink XR Briquets × 3");
  assert.equal(treatmentText({ product: "ProLink Pellets", amount: 150, unit: "g" }), "ProLink Pellets 150 g");
  assert.equal(treatmentText({ product: "ProLink ProSand", amount: null, unit: "g" }), "ProLink ProSand (amount not recorded)");
  assert.equal(displayValue(layer.fields[1], "RPC"), "Renmark Paringa Council");
  assert.equal(displayValue(layer.visit_fields[1], 1200), "1,200");
  assert.equal(displayValue(layer.visit_fields[2], [{ product: "ProLink XR Briquets", amount: 2, unit: "count" }, { product: "ProLink Pellets", amount: null, unit: "g" }]),
    "ProLink XR Briquets × 2; ProLink Pellets (amount not recorded)");
  assert.equal(displayValue(layer.fields[0], ""), "");
  assert.equal(visitWhen({ visited_at: null, date_approx: true }), "Date not recorded");
  assert.match(visitWhen({ visited_at: "2026-11-24T01:13:26Z", date_approx: false }), /24 Nov 2026/);
  assert.match(visitWhen({ visited_at: "2023-08-30T02:38:09Z", date_approx: true }), /30 Aug 2023 \(approx\.\)/);
});

test("validation", () => {
  assert.deepEqual(validate(layer.fields, { site: "", lga: "RPC" }), { site: "Required" });
  assert.deepEqual(validate(layer.fields, { site: "X", lga: "NOPE" }), { lga: "Not on the list" });
  assert.deepEqual(validate(layer.visit_fields, { mosquito_count: "2.5" }), { mosquito_count: "Whole numbers only" });
  assert.deepEqual(validate(layer.visit_fields, { mosquito_count: -1 }), { mosquito_count: "At least 0" });
  assert.deepEqual(validate(layer.visit_fields, { treatments: [{ product: "ProLink XR Briquets", amount: 1.5, unit: "count" }] }), { treatments: "Row 1: whole numbers only" });
  assert.deepEqual(validate(layer.visit_fields, { treatments: [{ product: "", amount: 1, unit: "g" }] }), { treatments: "Row 1: pick a product" });
  assert.deepEqual(validate(layer.visit_fields, { risk: "High", mosquito_count: "3", treatments: [{ product: "ProLink Pellets", amount: 150, unit: "g" }] }), {});
});

test("cleaning a form for saving", () => {
  const r = cleanValues(layer.visit_fields, {
    risk: "High", mosquito_count: "3", comment: "  wet  ", photos: ["x"],
    treatments: [{ product: "ProLink Pellets", amount: "150", unit: "g" }, { product: "", amount: 1, unit: "count" }, { product: "ProLink ProSand", amount: "", unit: "g" }],
  });
  assert.deepEqual(r.attrs, { risk: "High", mosquito_count: 3, comment: "wet" });
  assert.deepEqual(r.treatments, [{ product: "ProLink Pellets", amount: 150, unit: "g" }, { product: "ProLink ProSand", amount: null, unit: "g" }]);
});

test("search, filter, nearest, csv", () => {
  assert.deepEqual(searchSites(layer, [a, b, c], "reeds").map((s) => s.id), ["a"]);
  assert.deepEqual(searchSites(layer, [a, b, c], "b4l").map((s) => s.id), ["b"]);
  assert.equal(searchSites(layer, [a, b], " ").length, 2);
  assert.deepEqual(filterSites(layer, [a, b, c], "risk", ["High", ""]).map((s) => s.id), ["a", "c"]);
  assert.equal(filterSites(layer, [a, b, c], "risk", []).length, 3);
  const n = nearestSite([a, b, c], [140.6005, -34.2801]);
  assert.equal(n?.site.id, "b");
  assert.ok(n!.m > 40 && n!.m < 55); // 0.0005° east, 0.0001° south: about 47 m
  const csv = sitesCsv(layer, [a]).split("\n");
  assert.equal(csv[0], "Site,Council,Description,Longitude,Latitude,Last visit,Risk,Mosquito count,Treatment,Comment,Visits,Photos");
  assert.match(csv[1], /^R1L65,Renmark Paringa Council,"Stormwater outlets, reeds",140.7,-34.2,.*,High,,,Pooling water,1,0$/);
});

test("shapes and projects", async () => {
  const { siteShape, shapeLegend, inProject, projectTitle } = await import("./sites");
  const l2: SiteLayer = { ...layer, style: { colour_by: "risk", shape_by: "type" }, fields: [...layer.fields, { key: "type", label: "Type", type: "choice", options: [{ value: "Larvae", label: "Larval site", shape: "circle" }, { value: "Trap", label: "Adult trap", shape: "square" }] }] };
  const t = site("t", { site: "REN-001", lga: "RPC", type: "Trap" });
  const lv = site("l", { site: "R1L1", lga: "RPC", type: "Larvae" });
  const n = site("n", { site: "B4L27", lga: "BBC" });
  assert.equal(siteShape(l2, t, "type"), "square");
  assert.equal(siteShape(l2, lv, "type"), "circle");
  assert.equal(siteShape(l2, n, "type"), "circle");
  assert.equal(siteShape(l2, t, null), "circle");
  assert.deepEqual(shapeLegend(l2, [t, lv, n, lv], "type").map((r) => [r.label, r.shape, r.n]), [["Larval site", "circle", 2], ["Adult trap", "square", 1], ["Not recorded", "circle", 1]]);
  assert.deepEqual(shapeLegend(l2, [t], null), []);
  assert.equal(inProject(null, "p1"), true);
  assert.equal(inProject("p1", null), true);
  assert.equal(inProject("p1", "p1"), true);
  assert.equal(inProject("p2", "p1"), false);
  assert.equal(projectTitle({ project_no: "2026-007", name: "Mosquito Riverland Councils" }), "2026-007 Mosquito Riverland Councils");
});

test("building a layer", async () => {
  const { keyFromLabel, compatibleTypes, layerProblems, newField, hasVisits } = await import("./sites");
  assert.equal(keyFromLabel("Mosquito count", []), "mosquito_count");
  assert.equal(keyFromLabel("Mosquito count", ["mosquito_count"]), "mosquito_count_2");
  assert.equal(keyFromLabel("2nd visit?", []), "f_2nd_visit");
  assert.equal(keyFromLabel("Café área", []), "cafe_area");
  assert.equal(keyFromLabel("!!!", []), "field");
  assert.deepEqual(compatibleTypes("integer"), ["integer", "number"]);
  assert.deepEqual(compatibleTypes("choice"), ["choice"]);
  const ok = { name: "Bait stations", geometry_type: "point" as const, description: "", fields: [newField("text", "Station", [])], visit_fields: [newField("choice", "Bait taken", [])], label_field: "station", style: { colour_by: "bait_taken" } };
  assert.deepEqual(layerProblems(ok, ["Mosquito Sites"]), []);
  assert.deepEqual(layerProblems({ ...ok, name: "mosquito sites" }, ["Mosquito Sites"]), ["There's already a layer called mosquito sites."]);
  assert.deepEqual(layerProblems({ ...ok, fields: [] }, []), ["Add at least one field for the sites, e.g. a name or code.", "The field used as the site name has been removed - pick another."]);
  const dupe = { ...ok, visit_fields: [{ ...ok.visit_fields[0], options: [{ value: "Yes" }, { value: "yes" }] }] };
  assert.deepEqual(layerProblems(dupe, []), ["Bait taken: the same choice is listed twice."]);
  assert.deepEqual(layerProblems({ ...ok, style: { colour_by: "station" } }, []), ["Colour or shape is set by a field that's no longer a pick list - pick another."]);
  assert.equal(hasVisits(ok), true);
  assert.equal(hasVisits({ visit_fields: [] }), false);
});

test("new fields are named from their final label", async () => {
  const { finaliseKeys } = await import("./sites");
  const d = {
    name: "Bait stations", geometry_type: "point" as const, description: "",
    fields: [{ key: "name", label: "Name", type: "text" as const }, { key: "new_pick_list", label: "Bait type", type: "choice" as const, options: [{ value: "A" }] }],
    visit_fields: [{ key: "new_pick_list_2", label: "Bait taken", type: "choice" as const, options: [{ value: "Yes" }] }, { key: "x", label: "Name", type: "text" as const }],
    label_field: "name", style: { colour_by: "new_pick_list_2", shape_by: "new_pick_list" },
  };
  const out = finaliseKeys(d, new Set(["name"]));
  assert.deepEqual(out.fields.map((f) => f.key), ["name", "bait_type"]);
  assert.deepEqual(out.visit_fields.map((f) => f.key), ["bait_taken", "name_2"]);
  assert.deepEqual(out.style, { colour_by: "bait_taken", shape_by: "bait_type" });
  assert.equal(out.label_field, "name");
});

test("symbols: colour, shape and size changes", async () => {
  const { applySymbology, symbologyEmpty, siteColour, siteShape, legend } = await import("./sites");
  const l2: SiteLayer = { ...layer, style: { colour_by: "risk", shape_by: "type" }, fields: [...layer.fields, { key: "type", label: "Type", type: "choice", options: [{ value: "Larvae", shape: "circle" }, { value: "Trap", shape: "square" }] }] };
  const trap = site("t", { site: "REN-001", type: "Trap" });
  assert.equal(siteColour(l2, trap, "risk"), "#9E9E9E");
  assert.equal(symbologyEmpty({}), true);
  assert.equal(applySymbology(l2, null), l2);
  const s2 = applySymbology(l2, { none: "#212121", colours: { "risk:High": "#000000" }, shapes: { "type:Trap": "triangle" }, size: 1.6 });
  assert.equal(siteColour(s2, trap, "risk"), "#212121");
  assert.equal(siteColour(s2, a, "risk"), "#000000");
  assert.equal(siteShape(s2, trap, "type"), "triangle");
  assert.equal(s2.style.size, 1.6);
  assert.deepEqual(legend(s2, [trap, a], "risk").map((r) => [r.value, r.colour, r.n]), [["Low", "#66BB6A", 0], ["Medium", "#FFCA28", 0], ["High", "#000000", 1], ["", "#212121", 1]]);
  // the saved layer isn't changed
  assert.equal(siteShape(l2, trap, "type"), "square");
});

test("symbols: size per value, and colour by the shape field", async () => {
  const { applySymbology, siteColour, siteSize, optionSize, symbologyEmpty } = await import("./sites");
  const l2: SiteLayer = { ...layer, style: { colour_by: "risk", shape_by: "type" }, fields: [...layer.fields, { key: "type", label: "Type", type: "choice", options: [{ value: "Larvae", shape: "circle" }, { value: "Trap", shape: "square" }] }] };
  const trap = site("t", { site: "REN-001", type: "Trap" });
  const larv = site("l", { site: "R1L1", type: "Larvae" });
  assert.equal(siteSize(l2, trap, "risk"), 1);
  assert.equal(symbologyEmpty({ sizes: { "type:Trap": 1.6 } }), false);
  const s2 = applySymbology(l2, { sizes: { "type:Trap": 1.6 }, colours: { "type:Trap": "#EF5350" }, size: 1.3 });
  assert.equal(optionSize(s2, "type", "Trap"), 1.6);
  assert.equal(optionSize(s2, "type", "Larvae"), 1);
  assert.ok(Math.abs(siteSize(s2, trap, "risk") - 1.3 * 1.6) < 1e-9);
  assert.equal(siteSize(s2, larv, "risk"), 1.3);
  // colouring by Type picks up the trap colour; size isn't counted twice when Colour by = Shape by
  assert.equal(siteColour(s2, trap, "type"), "#EF5350");
  assert.ok(Math.abs(siteSize(s2, trap, "type") - 1.3 * 1.6) < 1e-9);
  // back to normal size drops the setting
  assert.equal(applySymbology(s2, { sizes: { "type:Trap": 1 } }).fields.find((f) => f.key === "type")!.options![1].size, undefined);
});

test("symbols: a fixed colour for traps stays whatever Colour by is", async () => {
  const { applySymbology, siteColour, legend, shapeLegend, filterSites } = await import("./sites");
  const l2: SiteLayer = { ...layer, style: { colour_by: "risk", shape_by: "type" }, fields: [...layer.fields, { key: "type", label: "Type", type: "choice", options: [{ value: "Larvae", shape: "circle" }, { value: "Trap", shape: "square" }] }] };
  const trap = site("t", { site: "REN-001", type: "Trap" });
  const larv = site("l", { site: "R1L1", type: "Larvae" });
  const s2 = applySymbology(l2, { pins: { "type:Trap": "#FFA726" } });
  assert.equal(siteColour(s2, trap, "risk"), "#FFA726");
  assert.equal(siteColour(s2, trap, null), "#FFA726");
  assert.notEqual(siteColour(s2, larv, "risk"), "#FFA726");
  // traps leave the Risk legend ("Not recorded") and show their colour in the Type legend
  assert.equal(legend(s2, [trap, larv], "risk").find((r) => r.value === "")?.n, 1);
  assert.equal(shapeLegend(s2, [trap, larv], "type").find((r) => r.value === "Trap")?.pin, "#FFA726");
  // hiding "Not recorded" risk doesn't hide the traps
  assert.deepEqual(filterSites(s2, [trap, larv], "risk", ["High"]).map((s) => s.id), ["t"]);
  // colouring by Type shows the fixed colour too; taking it off goes back
  assert.equal(siteColour(s2, trap, "type"), "#FFA726");
  assert.equal(siteColour(applySymbology(s2, { pins: { "type:Trap": null } }), trap, "risk"), "#9E9E9E");
});
