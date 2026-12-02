import { test } from "node:test";
import assert from "node:assert/strict";
import { fmtProduct, roundSummary, summaryCsv } from "./summary";
import type { Site, SiteLayer, Visit } from "./sites";

const layer: SiteLayer = {
  id: "L", name: "Mosquito Sites", geometry_type: "point", description: null, label_field: "site", style: {}, job_id: null,
  fields: [
    { key: "site", label: "Site", type: "text" },
    { key: "lga", label: "Council", type: "choice", options: [{ value: "RPC", label: "Renmark Paringa Council" }, { value: "BBC", label: "Berri Barmera Council" }] },
    { key: "type", label: "Type", type: "choice", options: [{ value: "Larvae", label: "Larval site" }, { value: "Trap", label: "Adult trap" }] },
  ],
  visit_fields: [
    { key: "risk", label: "Risk", type: "choice", options: [{ value: "High" }, { value: "Medium" }, { value: "Low" }] },
    { key: "mosquito_count", label: "Mosquito count", type: "integer" },
    { key: "treatments", label: "Treatment", type: "treatments" },
  ],
};
const site = (id: string, attrs: Record<string, unknown>): Site => ({
  id, layer_id: "L", attrs, geometry: { type: "Point", coordinates: [140, -34] }, gnss: null, source: "app", created_at: "", created_by: null, updated_at: "", updated_by: null,
  last_visit_id: null, last_visited_at: null, last_date_approx: null, last_attrs: {}, last_treatments: [], last_by: null, visit_count: 0, photo_count: 0,
});
const visit = (id: string, f: string, at: string, attrs: Record<string, unknown>, treatments: any[] = []): Visit => ({
  id, feature_id: f, visited_at: at, date_approx: false, attrs, treatments, source: "app", created_by: null, updated_at: "", updated_by: null,
});

const sites = [
  site("a", { site: "R2", lga: "RPC", type: "Larvae" }),
  site("b", { site: "R10", lga: "RPC", type: "Larvae" }),
  site("c", { site: "R1", lga: "RPC", type: "Trap" }),
  site("d", { site: "B1", lga: "BBC", type: "Larvae" }),
];
const visits = [
  visit("v1", "a", "2026-12-02T00:00:00Z", { risk: "Low", mosquito_count: 0 }),
  visit("v2", "a", "2026-12-09T00:00:00Z", { risk: "High", mosquito_count: 40 }, [{ product: "ProLink XR Briquets", amount: 3, unit: "count" }, { product: "ProLink Pellets", amount: null, unit: "g" }]),
  visit("v3", "b", "2026-12-03T00:00:00Z", { risk: "Medium", mosquito_count: 5 }, [{ product: "ProLink XR Briquets", amount: 2, unit: "count" }]),
  visit("v4", "c", "2026-11-20T00:00:00Z", { risk: "High" }), // before the round
  visit("v5", "d", "2026-12-05T00:00:00Z", { risk: "Low" }),
];

test("round summary: one section per council, latest visit in the dates", () => {
  const g = roundSummary(layer, sites, visits, { groupBy: "lga", values: [], from: "2026-12-01T00:00:00Z", to: "2026-12-15T00:00:00Z" });
  assert.deepEqual(g.map((x) => [x.label, x.sites, x.visited, x.inspections]), [["Renmark Paringa Council", 3, 2, 3], ["Berri Barmera Council", 1, 1, 1]]);
  const rpc = g[0];
  assert.deepEqual(rpc.rows.map((r) => r.name), ["R1", "R2", "R10"], "sorted as people count");
  assert.deepEqual(rpc.notVisited.map((r) => r.name), ["R1"]);
  assert.deepEqual(rpc.tallies[0].rows.map((t) => [t.label, t.n]), [["High", 1], ["Medium", 1]], "latest visit per site, not every visit");
  assert.deepEqual(rpc.numbers.map((n) => [n.field.key, n.total, n.max, n.sitesOver0]), [["mosquito_count", 45, 40, 2]]);
  assert.deepEqual(rpc.products.map((p) => [p.product, p.total, p.uses, p.unrecorded]), [["ProLink Pellets", 0, 1, 1], ["ProLink XR Briquets", 5, 2, 0]]);
  assert.equal(fmtProduct(rpc.products[1]), "5");
  assert.equal(fmtProduct(rpc.products[0]), "1 use with no amount");
});

test("round summary: chosen councils only; CSV", () => {
  const g = roundSummary(layer, sites, visits, { groupBy: "lga", values: ["BBC"], from: null, to: null });
  assert.equal(g.length, 1);
  assert.equal(g[0].rows[0].last?.id, "v5");
  const one = roundSummary(layer, sites, visits, { groupBy: null, values: [], from: null, to: null });
  assert.equal(one[0].label, "Mosquito Sites");
  assert.equal(one[0].sites, 4);
  const csv = summaryCsv(layer, roundSummary(layer, sites, visits, { groupBy: "lga", values: ["RPC"], from: "2026-12-01T00:00:00Z", to: null })).split("\r\n");
  assert.equal(csv[0], "Group,Site,Council,Type,Visits in dates,Latest visit,Risk,Mosquito count,Treatment");
  assert.match(csv[1], /^Renmark Paringa Council,R1,Renmark Paringa Council,Adult trap,0,not visited,,,$/);
  assert.match(csv[2], /^Renmark Paringa Council,R2,.*,2,.*,High,40,ProLink XR Briquets × 3; ProLink Pellets/);
});
