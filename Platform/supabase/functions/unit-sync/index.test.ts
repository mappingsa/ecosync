// Run: npx tsx --test index.test.ts  (fake Supabase)
import { test } from "node:test";
import assert from "node:assert/strict";
import { handle, sha256hex, when, recordRow } from "./index.ts";

const env = (k: string) => ({ SUPABASE_URL: "https://db.test", SUPABASE_SERVICE_ROLE_KEY: "sb_secret_x" } as Record<string, string>)[k];
const KEY = "esu_abcdefghijklmnopqrstuvwxyz0123456789";
const J1 = "11111111-1111-4111-8111-111111111111", J_OLD = "22222222-2222-4222-8222-222222222222", J_OTHER = "33333333-3333-4333-8333-333333333333";
const S1 = "44444444-4444-4444-8444-444444444444", S_OLD = "77777777-7777-4777-8777-777777777777", M1 = "55555555-5555-4555-8555-555555555555", M2 = "66666666-6666-4666-8666-666666666666";
const FOX = "88888888-8888-4888-8888-888888888888", GUM = "99999999-9999-4999-8999-999999999999";
const PEST = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa", TREE = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb", EMPTY = "cccccccc-cccc-4ccc-8ccc-cccccccccccc";
const A_DEN = "d0000000-0000-4000-8000-000000000001", A_ROUTE = "d0000000-0000-4000-8000-000000000002";
const A_DBH = "d0000000-0000-4000-8000-000000000003", A_COVER = "d0000000-0000-4000-8000-000000000004", A_OLD = "d0000000-0000-4000-8000-000000000005";
const act = (o: any) => ({ grp: null, record_type: "observation", species_rule: "none", species_id: null, species_kinds: [], value_type: null, value_label: null, value_unit: null, ...o });
const A_FENCE = "d0000000-0000-4000-8000-000000000006", A_WOBS = "d0000000-0000-4000-8000-000000000007";
const WEEDS = "eeeeeeee-0000-4eee-8eee-eeeeeeeeeeee";
const ACTS = [
  act({ id: A_WOBS, survey_type_id: WEEDS, name: "Weed observation", geometry: "point_or_polygon", species_rule: "pick", species_kinds: ["weed"] }),
  act({ id: A_FENCE, survey_type_id: null, name: "Fence line", geometry: "line" }),
  act({ id: A_DEN, survey_type_id: PEST, name: "Active den", geometry: "point", species_rule: "fixed", species_id: FOX }),
  act({ id: A_ROUTE, survey_type_id: PEST, name: "Survey effort route", geometry: "line", species_rule: "optional", species_kinds: ["pest"] }),
  act({ id: A_DBH, survey_type_id: TREE, grp: "Tree measurements", name: "Trunk diameter at breast height (cm)", geometry: "point",
        species_rule: "pick", species_kinds: ["native", "threatened", "other"], value_type: "number", value_label: "Diameter", value_unit: "cm" }),
  act({ id: A_COVER, survey_type_id: TREE, name: "Canopy cover (%)", geometry: "point_or_polygon", value_type: "number", value_label: "Cover", value_unit: "%" }),
];
type Call = { method: string; path: string; q: URLSearchParams; body: any; prefer?: string };

function server(o: { active?: boolean } = {}) {
  const calls: Call[] = [];
  globalThis.fetch = (async (input: string, init: any = {}) => {
    const u = new URL(input);
    const c: Call = { method: init.method ?? "GET", path: u.pathname, q: u.searchParams, body: init.body ? JSON.parse(init.body) : null, prefer: init.headers?.Prefer };
    calls.push(c);
    const json = (x: unknown, status = 200) => new Response(x === undefined ? "" : JSON.stringify(x), { status });
    if (c.path === "/rest/v1/units" && c.method === "GET") {
      const ok = c.q.get("key_hash") === `eq.${await sha256hex(KEY)}`;
      return json(ok ? [{ id: "u3", org_id: "fpe", serial: "FPE_EcoSync_003", name: "Unit 003", active: o.active ?? true }] : []);
    }
    if (c.path === "/rest/v1/jobs" && c.q.get("active")) return json([{ id: J1, job_number: "EP-C489.5", title: "Kimba", property_address: "Kimba Rd", client_id: "c-ep" }]);
    if (c.path === "/rest/v1/clients") return json([{ id: "c-ep", region: "Eyre Peninsula" }]);
    if (c.path === "/rest/v1/jobs") return json(c.q.get("id")?.includes(J_OLD) ? [{ id: J_OLD }] : []); // finished job, same org
    if (c.path === "/rest/v1/species" && c.q.get("id")) return json(c.q.get("id")!.includes(S_OLD) ? [{ id: S_OLD, default_method_id: M2 }] : []);
    if (c.path === "/rest/v1/species") return json([{ id: S1, name: "African boxthorn", kind: "weed", default_method_id: M1, regions: ["Eyre Peninsula", "Riverland"] },
      { id: FOX, name: "Red fox", kind: "pest", default_method_id: null }, { id: GUM, name: "River red gum", kind: "native", default_method_id: null }]);
    if (c.path === "/rest/v1/survey_types") return json([{ id: PEST, name: "Pest animals", purpose: "survey" }, { id: TREE, name: "Tree health", purpose: "survey" },
      { id: EMPTY, name: "Empty", purpose: "survey" }, { id: WEEDS, name: "Weeds", purpose: "weeds" }]);
    if (c.path === "/rest/v1/survey_activities" && c.q.get("id")) return json(c.q.get("id")!.includes(A_OLD)
      ? [{ id: A_OLD, survey_type_id: PEST, geometry: "point", species_rule: "none", species_id: null, species_kinds: [], value_type: null }] : []);
    if (c.path === "/rest/v1/survey_activities") return json(ACTS);
    if (c.path === "/rest/v1/control_methods" && c.q.get("id")) return json([]);
    if (c.path === "/rest/v1/control_methods") return json([{ id: M1, name: "Cut and swab" }, { id: M2, name: "Spot spray" }]);
    return json(undefined, 201);
  }) as typeof fetch;
  return calls;
}
const send = (method: string, body?: object, key = KEY) => handle(new Request("https://db.test/functions/v1/unit-sync", {
  method, headers: { "x-unit-key": key, "content-type": "application/json" }, body: body ? JSON.stringify(body) : undefined,
}), env);
const T = Date.UTC(2026, 10, 20, 1, 30);

test("needs a known, switched-on unit key", async () => {
  server();
  assert.equal((await send("GET", undefined, "")).status, 401);
  assert.equal((await send("GET", undefined, "esu_notarealkeyatallxxxxxxxx")).status, 401);
  server({ active: false });
  assert.equal((await send("GET")).status, 403);
});

test("GET gives the drop-down lists and a version", async () => {
  server();
  const r = await (await send("GET")).json();
  assert.equal(r.unit.serial, "FPE_EcoSync_003");
  assert.deepEqual(r.jobs, [{ id: J1, number: "EP-C489.5", title: null, site: "Kimba Rd", region: "Eyre Peninsula" }], "the job list is numbers only, with the board's region");
  assert.deepEqual(r.species, [{ id: S1, name: "African boxthorn", method: M1, regions: ["Eyre Peninsula", "Riverland"] }], "weed lists hold weeds only");
  assert.equal(r.methods.length, 2);
  assert.match(r.version, /^[0-9a-f]{12}$/);
  assert.equal((await (await send("GET")).json()).version, r.version, "same lists, same version");
});

test("POST saves points, lines, areas and tracks, safely repeatable", async () => {
  const calls = server();
  const r = await (await send("POST", {
    firmware: "2.4.0",
    points: [
      { id: "p1", job: J1, species: S1, at: T, lon: 136.1, lat: -33.1, acc: 0.4, mode: "point", run: "r7" },
      { id: "p2", job: J1, species: null, species_text: "Wild turnip", method: M2, at: new Date(T).toISOString(), lon: 136.2, lat: -33.2 },
    ],
    lines: [{ id: "l1", job: J1, species: S1, method: M2, at: T, coords: [[136, -33], [136.001, -33.001]] }],
    areas: [{ id: "a1", job: J1, species: S1, at: T, rings: [[[136, -33], [136.001, -33], [136.001, -33.001]]] }],
    tracks: [{ run: "r7", job: J1, points: [[136, -33, T + 60000], [136.001, -33, T]] }],
  })).json();
  assert.deepEqual(r.saved, { points: 2, lines: 1, areas: 1, tracks: 1, surveys: 0 });
  assert.deepEqual(r.rejected, []);

  const pts = calls.find((c) => c.path === "/rest/v1/treatment_points")!;
  assert.equal(pts.q.get("on_conflict"), "org_id,source,source_ref");
  assert.match(pts.prefer!, /ignore-duplicates/);
  assert.equal(pts.body[0].source_ref, "FPE_EcoSync_003:p1");
  assert.equal(pts.body[0].org_id, "fpe");
  assert.equal(pts.body[0].unit_id, "u3");
  assert.equal(pts.body[0].method_id, M1, "species' usual method when none chosen");
  assert.equal(pts.body[0].geom, "SRID=4326;POINT(136.1 -33.1)");
  assert.equal(pts.body[1].species_id, null);
  assert.equal(pts.body[1].notes, "Species not in list: Wild turnip");

  const area = calls.find((c) => c.path === "/rest/v1/treatment_areas")!;
  assert.equal(area.body[0].geom, "SRID=4326;MULTIPOLYGON(((136 -33,136.001 -33,136.001 -33.001,136 -33)))", "ring closed");

  const tr = calls.find((c) => c.path === "/rest/v1/rpc/unit_track_append")!;
  assert.equal(tr.body.ref, "FPE_EcoSync_003:track:r7");
  assert.equal(tr.body.piece, "SRID=4326;LINESTRING(136.001 -33,136 -33)", "sorted by time");
  assert.equal(tr.body.t0, new Date(T).toISOString());

  const u = calls.find((c) => c.path === "/rest/v1/units" && c.method === "PATCH")!;
  assert.equal(u.body.firmware, "2.4.0");
  assert.ok(u.body.last_sync_at);
});

test("refuses IDs from other organisations, but takes finished jobs and retired species from its own", async () => {
  const calls = server();
  const r = await (await send("POST", {
    points: [
      { id: "ok", job: J_OLD, at: T, lon: 136, lat: -33 },
      { id: "ok2", species: S_OLD, at: T, lon: 136, lat: -33 },
      { id: "x1", job: J_OTHER, at: T, lon: 136, lat: -33 },
      { id: "x2", species: "not-a-uuid", at: T, lon: 136, lat: -33 },
      { id: "x3", at: T, lon: 500, lat: -33 },
      { id: "x4", at: "yesterday", lon: 136, lat: -33 },
    ],
    tracks: [{ run: "r1", points: [[136, -33, T]] }],
  })).json();
  assert.equal(r.saved.points, 2);
  assert.equal(calls.find((c) => c.path === "/rest/v1/treatment_points")!.body[1].method_id, M2, "a species taken off the list keeps its usual method");
  assert.deepEqual(r.rejected.map((x: any) => x.id), ["x1", "x2", "x3", "x4", "r1"]);
  assert.ok(!calls.some((c) => c.path === "/rest/v1/rpc/unit_track_append"));
});

test("bad bodies are refused", async () => {
  server();
  assert.equal((await send("POST", { points: "nope" })).status, 400);
  assert.equal((await send("POST", { points: Array(2001).fill({}) })).status, 413);
  assert.equal((await send("DELETE")).status, 405);
});

test("times", () => {
  assert.equal(when(T), new Date(T).toISOString());
  assert.equal(when("2026-11-20T11:00:00+10:30"), "2026-11-20T00:30:00.000Z");
  assert.equal(when("2026-11-20 11:00"), null, "no time zone");
  assert.equal(when(Date.UTC(2019, 0, 1)), null);
  assert.equal(when(Date.now() + 3 * 864e5), null);
});

test("lines need two points", () => {
  const unit = { id: "u", org_id: "o", serial: "S", name: null, active: true };
  const l = { jobs: new Set<string>(), species: new Map(), methods: new Set<string>() };
  assert.ok(recordRow("lines", { id: 1, at: T, coords: [[1, 1]] }, unit, l).why);
  assert.equal(recordRow("lines", { id: 1, at: T, coords: [[1, 1], [2, 2]] }, unit, l).row.source_ref, "S:1");
});

test("GET gives the surveys, their activities and the species to pick from", async () => {
  const calls = server();
  const r = await (await send("GET")).json();
  assert.ok(calls.some((c) => c.path === "/rest/v1/control_methods" && c.q.get("applies_to") === "eq.weed"), "no baiting, trapping or Observation in weed methods");
  assert.deepEqual(r.weed_observations.map((a: any) => [a.name, a.shape, a.pick, a.kinds]), [["Weed observation", "point_or_area", "required", ["weed"]]]);
  assert.deepEqual(r.surveys.map((x: any) => x.name), ["Pest animals", "Tree health"], "a survey with no activities is left out, and Weeds sits in weed control");
  const [den, route] = r.surveys[0].activities;
  assert.deepEqual(den, { id: A_DEN, group: null, name: "Active den", type: "observation", shape: "point", species: FOX, pick: null, kinds: [], value: null });
  assert.equal(route.shape, "line"); assert.equal(route.pick, "optional"); assert.deepEqual(route.kinds, ["pest"]);
  const [dbh, cover] = r.surveys[1].activities;
  assert.equal(dbh.group, "Tree measurements"); assert.equal(dbh.pick, "required");
  assert.deepEqual(dbh.value, { type: "number", label: "Diameter", unit: "cm" });
  assert.equal(cover.shape, "point_or_area");
  assert.deepEqual(r.general, [{ id: A_FENCE, group: null, name: "Fence line", type: "observation", shape: "line", species: null, pick: null, kinds: [], value: null }],
    "general lines sit outside the surveys");
  assert.deepEqual(r.survey_species.map((x: any) => x.kind), ["weed", "pest", "native"]);
  assert.equal(r._acts, undefined, "nothing internal leaks into the reply");
});

test("POST saves survey records and checks them against their activity", async () => {
  const calls = server();
  const pt = { at: T, lon: 136.1, lat: -33.1, acc: 0.7 };
  const r = await (await send("POST", { surveys: [
    { id: "s1", activity: A_DEN, species: GUM, ...pt, count: 2 },               // fixed: the fox, whatever is sent
    { id: "s2", activity: A_ROUTE, at: T, coords: [[136, -33], [136.01, -33]] },  // optional species left out
    { id: "s3", activity: A_DBH, species: GUM, value: 48.5, ...pt, job: J1 },
    { id: "s4", activity: A_COVER, value: 40, at: T, rings: [[[136, -33], [136.001, -33], [136.001, -33.001]]] },
    { id: "s5", activity: A_OLD, ...pt },                                         // switched off since download
    { id: "s7", activity: A_WOBS, species: S1, at: T, rings: [[[136, -33], [136.001, -33], [136.001, -33.001]]] }, // a boxthorn patch seen
    { id: "s6", activity: A_FENCE, species: FOX, at: T, coords: [[136, -33], [136.01, -33]] }, // general line: no species kept
    { id: "x1", activity: A_DBH, ...pt },                                         // needs a species
    { id: "x2", activity: A_DBH, species: FOX, ...pt },                           // a fox isn't a tree
    { id: "x3", activity: A_DEN, at: T, coords: [[136, -33], [136.01, -33]] },    // a den is a point
    { id: "x4", activity: A_COVER, value: "lots", ...pt },
    { id: "x5", activity: "eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee", ...pt },
    { id: "x6", activity: A_DBH, species: "ffffffff-ffff-4fff-8fff-ffffffffffff", ...pt },
  ] })).json();
  assert.equal(r.saved.surveys, 7);
  assert.deepEqual(r.rejected.map((x: any) => [x.id, x.why]), [
    ["x1", "this activity needs a species"],
    ["x2", "species isn't one of this activity's kinds (native, threatened, other)"],
    ["x3", "this activity is recorded as a point"],
    ["x4", "value must be a number"],
    ["x5", "activity not found in this organisation"],
    ["x6", "species not found in this organisation"],
  ]);
  const ins = calls.find((c) => c.path === "/rest/v1/survey_records")!;
  assert.equal(ins.q.get("on_conflict"), "org_id,source,source_ref");
  const [den, route, dbh, cover, old, wobs, fence] = ins.body;
  assert.equal(wobs.species_id, S1); assert.equal(wobs.survey_type_id, WEEDS); assert.match(wobs.geom, /MULTIPOLYGON/);
  assert.equal(fence.survey_type_id, null); assert.equal(fence.species_id, null); assert.equal(fence.activity_id, A_FENCE);
  assert.equal(den.species_id, FOX); assert.equal(den.count, 2); assert.equal(den.survey_type_id, PEST); assert.equal(den.source_ref, "FPE_EcoSync_003:s1");
  assert.equal(route.species_id, null); assert.match(route.geom, /^SRID=4326;MULTILINESTRING/);
  assert.equal(dbh.species_id, GUM); assert.equal(dbh.value, 48.5); assert.equal(dbh.job_id, J1); assert.equal(dbh.activity_id, A_DBH);
  assert.match(cover.geom, /^SRID=4326;MULTIPOLYGON/); assert.equal(cover.value, 40);
  assert.equal(old.activity_id, A_OLD);
});

test("an older platform without surveys still serves the weed lists", async () => {
  server();
  const orig = globalThis.fetch;
  globalThis.fetch = (async (input: string, init?: any) => (/survey_/.test(input) ? new Response('{"message":"relation does not exist"}', { status: 404 }) : orig(input, init))) as typeof fetch;
  const r = await (await send("GET")).json();
  assert.equal(r.ok, true); assert.deepEqual(r.surveys, []); assert.deepEqual(r.general, []); assert.deepEqual(r.weed_observations, []); assert.deepEqual(r.survey_species, []);
});
