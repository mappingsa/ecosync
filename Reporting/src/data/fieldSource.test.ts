import { test } from "node:test";
import assert from "node:assert/strict";
import { FieldSource } from "./fieldSource";
import { isOffline, memoryKV, memoryOutbox, OfflineError, withPending } from "./offline";
import { PlatformAuthError } from "./platformAuth";

/** A pretend database: switch `net.up` off for "no signal"; `net.refuse` makes it say no to a table. */
function fakeDb() {
  const net = { up: true, refuse: "" as string, calls: [] as { method: string; path: string; body: any; prefer?: string }[] };
  const sites: any[] = [{ id: "s1", layer_id: "L", attrs: { site: "R1" }, geometry: { type: "Point", coordinates: [140, -34] }, last_visited_at: null, visit_count: 0, photo_count: 0 }];
  (globalThis as any).fetch = async (url: string, init: any = {}) => {
    if (!net.up) throw new TypeError("Failed to fetch");
    const u = new URL(url);
    const path = u.pathname.replace("/rest/v1/", "");
    const method = init.method ?? "GET";
    const body = init.body && typeof init.body === "string" ? JSON.parse(init.body) : init.body;
    net.calls.push({ method, path: path + u.search, body, prefer: init.headers?.Prefer });
    const json = (j: unknown, status = 200) => new Response(JSON.stringify(j), { status });
    if (net.refuse && path.startsWith(net.refuse) && method !== "GET") return json({ message: "new row violates row-level security policy" }, 403);
    if (path === "members") return json([{ org_id: "o", role: "editor", project_ids: null }]);
    if (path === "layer_sites") return json(u.searchParams.get("offset") === "0" || !u.searchParams.get("offset") ? sites : []);
    if (path === "layer_visits" && method === "GET") return json([]);
    if (path === "layers") return json(u.searchParams.get("offset") && u.searchParams.get("offset") !== "0" ? [] : [{ id: "L", name: "Mosquito Sites" }]);
    if (path.startsWith("/storage/v1/object/sign")) return json([]);
    if (method === "POST" || method === "PATCH") return new Response(null, { status: 201 });
    return json([]);
  };
  return { net, sites };
}

const make = () => new FieldSource(async () => "t", "u1", { kv: memoryKV(), box: memoryOutbox() }, false);

test("offline: what counts as no signal", () => {
  assert.ok(isOffline(new OfflineError()));
  assert.ok(isOffline(new PlatformAuthError("No connection", 0)));
  assert.ok(!isOffline(new PlatformAuthError("Invalid Refresh Token", 400)));
  assert.ok(!isOffline(new Error("EcoSync database: new row violates row-level security policy")));
  assert.ok(!isOffline(new TypeError("x is undefined")), "a bug isn't mistaken for no signal");
});

test("online: a visit goes straight to the database, with an ID made on the phone, safe to resend", async () => {
  const { net } = fakeDb();
  const src = make();
  const id = await src.addVisit("L", "s1", { visited_at: "2026-11-30T00:00:00Z", attrs: { risk: "High" }, treatments: [] });
  const post = net.calls.find((c) => c.method === "POST" && c.path.startsWith("layer_visits"))!;
  assert.equal(post.body.id, id);
  assert.match(post.path, /on_conflict=id/);
  assert.match(post.prefer!, /resolution=ignore-duplicates/);
  assert.equal(src.status.waiting.length, 0);
});

test("offline: sites and visits wait on the phone, show on the map, and go in order when the signal is back", async () => {
  const { net } = fakeDb();
  const src = make();
  await src.siteLayers(); // read once with signal: kept on the phone
  await src.sites("L");
  net.up = false;
  assert.equal((await src.siteLayers())[0].name, "Mosquito Sites");
  const sid = await src.saveSite("L", null, { type: "Point", coordinates: [140.1, -34.1] }, { site: "NEW-1" });
  const vid = await src.addVisit("L", sid, { visited_at: "2026-11-30T01:00:00Z", attrs: { risk: "Low" }, treatments: [] });
  await src.addSitePhoto(sid, vid, new Blob(["jpg"], { type: "image/jpeg" }), "p.jpg");
  await src.addVisit("L", "s1", { visited_at: "2026-11-30T02:00:00Z", attrs: { risk: "High" }, treatments: [] });
  await src.flush(); // no signal: nothing goes
  assert.equal(src.status.waiting.length, 4);
  assert.equal(src.status.summary, "1 site, 2 visits, 1 photo");
  const shown = await src.sites("L");
  const mine = shown.find((s) => s.id === sid)!;
  assert.equal(mine.attrs.site, "NEW-1");
  assert.ok(mine.pending);
  assert.equal(mine.visit_count, 1);
  assert.equal(mine.photo_count, 1);
  assert.equal(shown.find((s) => s.id === "s1")!.last_attrs.risk, "High");
  assert.deepEqual((await src.siteVisits(sid)).map((v) => [v.id, v.pending]), [[vid, true]]);
  // signal back
  net.up = true;
  net.calls.length = 0;
  await src.flush();
  assert.equal(src.status.waiting.length, 0);
  assert.equal(src.status.sent, 1);
  const order = net.calls.filter((c) => c.method === "POST").map((c) => c.path.split("?")[0]);
  assert.deepEqual(order, ["layer_features", "layer_visits", `/storage/v1/object/attachments/o/sites/${sid}/${order[2].split("/").pop()}`, "layer_photos", "layer_visits"]);
  assert.equal(net.calls.find((c) => c.path.startsWith("layer_features"))!.body.id, sid);
  assert.match(net.calls.find((c) => c.path.startsWith("layer_features"))!.body.geom, /^SRID=4326;POINT\(140.1 -34.1\)$/);
});

test("once something is waiting, new changes queue behind it (order kept)", async () => {
  const { net } = fakeDb();
  const src = make();
  net.up = false;
  await src.addVisit("L", "s1", { visited_at: "2026-11-30T01:00:00Z", attrs: {}, treatments: [] });
  net.up = true;
  net.calls.length = 0;
  // the queue is flushed in the background; this one must not overtake it
  await src.addVisit("L", "s1", { visited_at: "2026-11-30T02:00:00Z", attrs: {}, treatments: [] });
  await src.flush();
  const visits = net.calls.filter((c) => c.method === "POST" && c.path.startsWith("layer_visits")).map((c) => c.body.visited_at);
  assert.deepEqual(visits, ["2026-11-30T01:00:00Z", "2026-11-30T02:00:00Z"]);
});

test("the database saying no: reported straight away online; put aside (with its reason) when sending later", async () => {
  const { net } = fakeDb();
  const src = make();
  net.refuse = "layer_visits";
  await assert.rejects(src.addVisit("L", "s1", { visited_at: "2026-11-30T01:00:00Z", attrs: {}, treatments: [] }), /row-level security/);
  assert.equal(src.status.waiting.length, 0);
  net.up = false;
  await src.addVisit("L", "s1", { visited_at: "2026-11-30T01:00:00Z", attrs: {}, treatments: [] });
  await src.saveSite("L", "s1", null, { site: "R1 renamed" });
  net.up = true;
  await src.flush();
  assert.equal(src.status.failed.length, 1);
  assert.match(src.status.failed[0].error!, /row-level security/);
  assert.equal(src.status.waiting.length, 0, "the site change behind it still went");
  net.refuse = "";
  await src.retryFailed();
  assert.equal(src.status.failed.length, 0);
  // and discarding
  net.up = false;
  await src.addVisit("L", "s1", { visited_at: "2026-11-30T03:00:00Z", attrs: {}, treatments: [] });
  await src.discard(src.status.waiting[0].seq!);
  assert.equal(src.status.waiting.length, 0);
});

test("a visit still waiting can be changed or hidden on the phone", async () => {
  const { net } = fakeDb();
  const src = make();
  net.up = false;
  const id = await src.addVisit("L", "s1", { visited_at: "2026-11-30T01:00:00Z", attrs: { risk: "Low" }, treatments: [] });
  await src.updateVisit(id, { attrs: { risk: "High" } });
  assert.equal((await src.siteVisits("s1"))[0].attrs.risk, "High");
  assert.equal(src.status.waiting.length, 1);
  await src.hideVisit(id);
  assert.equal(src.status.waiting.length, 0);
});

test("no signal with nothing kept: a clear error, not an empty layer", async () => {
  const { net } = fakeDb();
  const src = make();
  net.up = false;
  await assert.rejects(src.sites("L"), /No connection/);
  assert.deepEqual(await src.siteVisits("s1"), []);
  assert.deepEqual(await src.products(), []);
});

test("withPending: an edit to a site waiting to be added changes it in place", () => {
  const ops: any[] = [
    { kind: "site", id: "n", layer_id: "L", geometry: { type: "Point", coordinates: [1, 1] }, attrs: { a: 1 }, user: "u", at: 0 },
    { kind: "site-edit", id: "n", layer_id: "L", geometry: { type: "Point", coordinates: [2, 2] }, attrs: null, user: "u", at: 1 },
    { kind: "site", id: "other", layer_id: "M", geometry: { type: "Point", coordinates: [1, 1] }, attrs: {}, user: "u", at: 0 },
  ];
  const out = withPending("L", [], ops);
  assert.equal(out.length, 1);
  assert.deepEqual(out[0].geometry, { type: "Point", coordinates: [2, 2] });
  assert.deepEqual(out[0].attrs, { a: 1 });
});
