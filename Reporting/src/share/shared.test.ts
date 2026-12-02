import { test } from "node:test";
import assert from "node:assert/strict";
import { describeRange, shareStatus, toItems, tokenFromPath, type SharedPayload } from "./shared";

test("map links: only /map/<long token> opens a shared map", () => {
  assert.equal(tokenFromPath("/map/Xcz58CROsK92MKD6HByweLJf"), "Xcz58CROsK92MKD6HByweLJf");
  assert.equal(tokenFromPath("/map/Xcz58CROsK92MKD6HByweLJf/"), "Xcz58CROsK92MKD6HByweLJf");
  assert.equal(tokenFromPath("/map/a-b_c-d_e-f_g-h_i-j_k-"), "a-b_c-d_e-f_g-h_i-j_k-");
  assert.equal(tokenFromPath("/"), null);
  assert.equal(tokenFromPath("/map/short"), null);
  assert.equal(tokenFromPath("/map/Xcz58CROsK92MKD6HByweLJf/extra"), null);
  assert.equal(tokenFromPath("/map/Xcz58CROsK92MKD6HBy<script>"), null);
});

test("link status: turned off beats expired; no expiry stays live", () => {
  const now = Date.parse("2026-11-23T00:00:00Z");
  assert.equal(shareStatus({ revoked_at: null, expires_at: null }, now), "live");
  assert.equal(shareStatus({ revoked_at: null, expires_at: "2026-12-01T00:00:00Z" }, now), "live");
  assert.equal(shareStatus({ revoked_at: null, expires_at: "2026-11-22T00:00:00Z" }, now), "expired");
  assert.equal(shareStatus({ revoked_at: "2026-11-01T00:00:00Z", expires_at: "2026-11-22T00:00:00Z" }, now), "off");
});

test("date wording uses local days, and the end date is the last day included", () => {
  const tz = "Australia/Adelaide";
  assert.equal(describeRange(null, null, tz), "All dates");
  assert.equal(describeRange("2026-10-31T13:30:00Z", null, tz), "1 Nov 2026 onwards"); // midnight 1 Nov in Adelaide
  assert.equal(describeRange("2026-10-31T13:30:00Z", "2026-11-23T13:30:00Z", tz), "1 Nov 2026 – 23 Nov 2026");
  assert.equal(describeRange("2026-11-19T13:30:00Z", "2026-11-20T13:30:00Z", tz), "20 Nov 2026");
  assert.equal(describeRange(null, "2026-11-20T13:30:00Z", tz), "Up to 20 Nov 2026");
});

test("a shared map becomes workspace records with its colour rules", () => {
  const pt = (id: string, geometry: any = { type: "Point", coordinates: [140, -34] }) => ({ type: "Feature" as const, geometry, properties: { id } });
  const p: SharedPayload = {
    title: "t", message: null, from: null, to: null, show_notes: false, allow_download: false, generated_at: "", org: null, jobs: [],
    species: [{ id: "s1", name: "African Boxthorn", colour: "#E53935", default_method_id: "m2" }],
    methods: [{ id: "m1", name: "Spot Spray" }, { id: "m2", name: "Cut and swab" }],
    overrides: [{ species_id: "s1", method_id: "m1", colour: "#00FF00" }],
    features: { points: [pt("a"), pt("gone", null)], lines: [], polygons: [pt("c", { type: "MultiPolygon", coordinates: [] })], tracks: [pt("t")] } as any,
  };
  const { items, targets } = toItems(p);
  assert.deepEqual(items.map((i) => `${i.layer}:${i.f.properties.id}`), ["points:a", "polygons:c", "tracks:t"]);
  assert.deepEqual(targets, [
    { species: "African Boxthorn", control_method: "Cut and swab", colour: "#E53935" },
    { species: "African Boxthorn", control_method: "Spot Spray", colour: "#00FF00" },
  ]);
});
