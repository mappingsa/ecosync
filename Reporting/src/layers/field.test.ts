import { test } from "node:test";
import assert from "node:assert/strict";
import { bearing, compass, fixQuality, fmtDistance, metres, nearestPoint, nearestSites } from "./field";
import type { Site } from "./sites";

const site = (id: string, geometry: any): Site => ({
  id, layer_id: "L", attrs: {}, geometry, gnss: null, source: "app", created_at: "", created_by: null, updated_at: "", updated_by: null,
  last_visit_id: null, last_visited_at: null, last_date_approx: null, last_attrs: {}, last_treatments: [], last_by: null, visit_count: 0, photo_count: 0,
});

test("distance and direction", () => {
  const berri: [number, number] = [140.6, -34.28];
  const north = [140.6, -34.27] as [number, number]; // 0.01° of latitude ≈ 1.11 km
  assert.ok(Math.abs(metres(berri, north) - 1112) < 5);
  assert.equal(compass(bearing(berri, north)), "N");
  assert.equal(compass(bearing(berri, [140.61, -34.28])), "E");
  assert.equal(compass(bearing(berri, [140.59, -34.29])), "SW");
  assert.equal(fmtDistance(0.4), "here");
  assert.equal(fmtDistance(84.6), "85 m");
  assert.equal(fmtDistance(1234), "1.2 km");
  assert.equal(fmtDistance(25400), "25 km");
  assert.deepEqual([fixQuality(3).word, fixQuality(10).word, fixQuality(30).ok], ["good", "fair", false]);
});

test("nearest: points, the nearest bit of a line, and inside an area", () => {
  const me: [number, number] = [140.6, -34.28];
  const line = { type: "LineString", coordinates: [[140.59, -34.279], [140.61, -34.279]] };
  const q = nearestPoint(me, line as any);
  assert.ok(Math.abs(q[0] - 140.6) < 1e-6, "straight up to the line, not to an end");
  const area = { type: "Polygon", coordinates: [[[140.599, -34.281], [140.601, -34.281], [140.601, -34.279], [140.599, -34.279], [140.599, -34.281]]] };
  assert.deepEqual(nearestPoint(me, area as any), me);
  const list = nearestSites([
    site("far", { type: "Point", coordinates: [140.7, -34.28] }),
    site("line", line),
    site("area", area),
    site("none", null),
  ], me, 2);
  assert.deepEqual(list.map((n) => n.site.id), ["area", "line"]);
  assert.equal(list[0].m, 0);
  assert.ok(Math.abs(list[1].m - 111) < 2);
});
