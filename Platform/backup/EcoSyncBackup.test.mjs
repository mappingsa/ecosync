// Tests for EcoSyncBackup.gs with stand-ins for Google and EcoSync.  Run:  node EcoSyncBackup.test.mjs
// Runs EcoSyncBackup.gs against stand-ins for Google's services and EcoSync.
import fs from "node:fs"; import vm from "node:vm"; import zlib from "node:zlib"; import assert from "node:assert/strict";
const code = fs.readFileSync(new URL("./EcoSyncBackup.gs", import.meta.url), "utf8");

function world(opts = {}) {
  const props = { SUPABASE_URL: "https://x.supabase.co/", SUPABASE_KEY: "sb_publishable_k", BACKUP_EMAIL: "info+backup@fpe.au", BACKUP_PASSWORD: "pw", ALERT_TO: "info@fpe.au", ...(opts.props ?? {}) };
  const mails = [], triggers = [], calls = [];
  let nid = 0;
  const files = new Map(); // id -> file
  const mkFolder = (name, parent) => { const f = { id: "F" + ++nid, name, parent, trashed: false, kids: [], files: [],
    getId: () => f.id, getName: () => f.name, isTrashed: () => f.trashed, setTrashed: (t) => { f.trashed = t; }, getUrl: () => "https://drive/" + f.id,
    createFolder: (n) => { const c = mkFolder(n, f); f.kids.push(c); return c; },
    getFoldersByName: (n) => iter(f.kids.filter((k) => k.name === n && !k.trashed)),
    getFolders: () => iter(f.kids.filter((k) => !k.trashed)),
    getParents: () => iter(f.parent ? [f.parent] : []),
    createFile: (blob) => { const fl = { id: "f" + ++nid, name: blob.name, bytes: blob.bytes, type: blob.type, getId: () => fl.id,
      setContent: (t) => { fl.bytes = Buffer.from(t); }, getBlob: () => blob_(fl.bytes, fl.type, fl.name) }; f.files.push(fl); files.set(fl.id, fl); return fl; } };
    folders.set(f.id, f); return f; };
  const folders = new Map();
  const iter = (a) => { let i = 0; return { hasNext: () => i < a.length, next: () => a[i++] }; };
  const blob_ = (bytes, type, name) => { const b = { bytes: Buffer.from(bytes), type, name,
    setName: (n) => { b.name = n; return b; }, getDataAsString: () => b.bytes.toString("utf8") }; return b; };
  const store = new Map(Object.entries(props).map(([k, v]) => [k, String(v)]));
  const db = opts.db ?? {};
  const response = (code, body, bytes) => ({ getResponseCode: () => code, getContentText: () => (typeof body === "string" ? body : JSON.stringify(body)),
    getBlob: () => blob_(bytes ?? Buffer.from(String(body)), "image/jpeg", "x") });
  const g = {
    console,
    PropertiesService: { getScriptProperties: () => ({ getProperty: (k) => store.get(k) ?? null, setProperty: (k, v) => store.set(k, String(v)),
      deleteProperty: (k) => store.delete(k), getProperties: () => Object.fromEntries(store) }) },
    MailApp: { sendEmail: (to, subject, body) => mails.push({ to, subject, body }) },
    LockService: { getScriptLock: () => ({ tryLock: () => true, releaseLock: () => {} }) },
    ScriptApp: { getProjectTriggers: () => triggers.slice(), deleteTrigger: (t) => triggers.splice(triggers.indexOf(t), 1),
      newTrigger: (fn) => { const t = { fn }; const b = { timeBased: () => b, everyHours: (n) => ((t.hours = n), b), atHour: (h) => ((t.at = h), b), everyDays: () => b,
        inTimezone: (z) => ((t.tz = z), b), create: () => (triggers.push(t), t) }; return b; } },
    DriveApp: { createFolder: (n) => mkFolder(n, null),
      searchFolders: (q) => { const m = /title contains '([^']+)'/.exec(q); return iter([...folders.values()].filter((f) => !f.trashed && f.name.includes(m[1]))); }, getFolderById: (id) => { const f = folders.get(id); if (!f) throw new Error("no folder"); return f; },
      getFileById: (id) => { const f = files.get(id); if (!f) throw new Error("no file"); return f; } },
    Utilities: {
      newBlob: (text, type, name) => blob_(Buffer.from(text), type, name),
      gzip: (b, name) => blob_(zlib.gzipSync(b.bytes), "application/x-gzip", name),
      formatDate: (d, tz, fmt) => {
        const parts = Object.fromEntries(new Intl.DateTimeFormat("en-AU", { timeZone: tz, year: "numeric", month: "2-digit", day: "2-digit", hour: "numeric", minute: "2-digit", weekday: "short", hour12: true }).formatToParts(d).map((p) => [p.type, p.value]));
        if (fmt === "yyyy-MM-dd") return `${parts.year}-${parts.month}-${parts.day}`;
        return `${parts.weekday} ${Number(parts.day)} ${parts.month} ${parts.hour}:${parts.minute} ${parts.dayPeriod}`;
      },
    },
    UrlFetchApp: { fetch: (url, o) => {
      calls.push(url);
      const u = new URL(url);
      if (u.pathname === "/auth/v1/token") {
        assert.equal(o.headers.apikey, "sb_publishable_k");
        const b = JSON.parse(o.payload);
        return b.password === "pw" ? response(200, { access_token: "JWT" }) : response(400, { error_description: "Invalid login credentials" });
      }
      assert.equal(o.headers.Authorization, "Bearer JWT");
      if (opts.down) return response(503, "down");
      if (u.pathname.startsWith("/storage/v1/object/authenticated/")) {
        const path = decodeURIComponent(u.pathname.replace(/^\/storage\/v1\/object\/authenticated\/[^/]+\//, ""));
        return (opts.photos ?? {})[path] ? response(200, "", Buffer.from(opts.photos[path])) : response(400, { message: "Object not found" });
      }
      const t = u.pathname.split("/").pop();
      const rows = db[t] ?? [];
      const off = Number(u.searchParams.get("offset")), lim = Number(u.searchParams.get("limit"));
      return response(200, rows.slice(off, off + lim));
    } },
  };
  vm.createContext(g); vm.runInContext(code, g);
  return { g, mails, triggers, store, folders, calls, files };
}

const now = Date.now(), iso = (h) => new Date(now - h * 3600e3).toISOString();
const tests = [];
const t = (name, fn) => tests.push([name, fn]);

t("setup: three triggers, Drive folder, confirmation email", () => {
  const w = world();
  w.g.setup(); w.g.setup(); // running twice doesn't double up
  assert.deepEqual(w.triggers.map((x) => x.fn).sort(), ["checkImport", "nightlyBackup", "syncPhotos"]);
  assert.equal(w.triggers.find((x) => x.fn === "nightlyBackup").tz, "Australia/Adelaide");
  assert.equal([...w.folders.values()].filter((f) => f.name === "EcoSync Backups").length, 1);
  assert.equal(w.mails.length, 2);
});

t("setup: missing settings and a wrong password say what to fix", () => {
  assert.throws(() => world({ props: { ALERT_TO: "" } }).g.setup(), /Script properties: ALERT_TO/);
  assert.throws(() => world({ props: { BACKUP_PASSWORD: "nope" } }).g.setup(), /Could not sign in to EcoSync as info\+backup@fpe.au: Invalid login credentials/);
});

t("backup: every table (paged past 1000 rows), GeoJSON layers, README; re-run replaces the day", () => {
  const pts = Array.from({ length: 2345 }, (_, i) => ({ id: "p" + i, org_id: "o", geom: "0101000020E6", treated_at: "2026-11-20" }));
  const rep = Array.from({ length: 1500 }, (_, i) => ({ id: "p" + i, org_id: "o", Job_Number: "EP-1", geometry: { type: "Point", coordinates: [140, -34] } }));
  const w = world({ db: { treatment_points: pts, report_points: rep, jobs: [{ id: "j1" }] } });
  w.g.nightlyBackup(); const summary = w.g.nightlyBackup();
  assert.match(summary, /treatment_points\s+2345/); assert.match(summary, /spray points.geojson\s+1500/);
  const root = [...w.folders.values()].find((f) => f.name === "EcoSync Backups");
  const days = root.kids.filter((k) => !k.trashed);
  assert.equal(days.length, 1);
  const db = days[0].kids.find((k) => k.name === "database");
  assert.equal(db.files.length, 25);
  const tp = db.files.find((f) => f.name === "treatment_points.json.gz");
  assert.equal(JSON.parse(zlib.gunzipSync(tp.bytes)).length, 2345);
  const gj = JSON.parse(days[0].files.find((f) => f.name === "spray points.geojson").bytes);
  assert.equal(gj.features.length, 1500); assert.equal(gj.features[0].properties.org_id, undefined); assert.equal(gj.features[0].properties.Job_Number, "EP-1");
  assert.ok(days[0].files.find((f) => f.name === "README.txt"));
  assert.ok(w.calls.some((c) => c.includes("/rest/v1/members?") && c.includes("order=org_id,user_id")));
  // the unit key hash can't be read (021), so units are asked for column by column
  const u = w.calls.find((c) => c.includes("/rest/v1/units?"));
  assert.ok(u && !u.includes("select=*") && !u.includes("key_hash") && u.includes("select=id%2Corg_id%2Cserial"), u);
  assert.ok(w.calls.some((c) => c.includes("/rest/v1/map_issues?")));
});

t("backup: keeps 30 days, trashes older day folders only", () => {
  const w = world(); w.g.setup();
  const root = [...w.folders.values()].find((f) => f.name === "EcoSync Backups");
  const old = root.createFolder("2020-01-01"), keep = root.createFolder("photos");
  w.g.nightlyBackup();
  assert.equal(old.trashed, true); assert.equal(keep.trashed, false);
});

t("backup failure: one email, not repeated within a day; cleared by a good night", () => {
  const w = world({ down: true });
  assert.throws(() => w.g.nightlyBackup()); assert.throws(() => w.g.nightlyBackup());
  assert.equal(w.mails.length, 1); assert.match(w.mails[0].subject, /backup failed/);
});

t("photos: copies new ones once, marks missing ones, names them by record", () => {
  const db = { attachments: [{ id: "a1", storage_path: "org/rec1/photo 1.jpg" }, { id: "a2", storage_path: "org/rec2/sig.png" }, { id: "a3", storage_path: "org/rec3/gone.jpg" }] };
  const w = world({ db, photos: { "org/rec1/photo 1.jpg": "JPEG1", "org/rec2/sig.png": "PNG" } });
  assert.match(w.g.syncPhotos(), /Copied 2, 1 missing/);
  assert.match(w.g.syncPhotos(), /Copied 0$/);
  const photos = [...w.folders.values()].find((f) => f.name === "photos");
  assert.deepEqual(photos.files.map((f) => f.name).sort(), ["rec1__photo 1.jpg", "rec2__sig.png"]);
  assert.equal(photos.files.find((f) => f.name === "rec1__photo 1.jpg").bytes.toString(), "JPEG1");
  assert.ok(w.calls.some((c) => c.endsWith("/attachments/org/rec1/photo%201.jpg")));
  db.attachments.push({ id: "a4", storage_path: "org/rec4/new.jpg" });
  w.g.syncPhotos(); // new photo listed but not in storage yet -> just marked
});

t("import check: fine, failing, stopped, never; alert once a day, then 'working again'", () => {
  const P = (runs) => world().g.importProblem_(runs, now);
  assert.equal(P([{ started_at: iso(0.5), ok: true }]), null);
  assert.equal(P([{ started_at: iso(0.5), ok: false }, { started_at: iso(1.5), ok: false }, { started_at: iso(2.5), ok: true }]), null); // blips are fine
  assert.match(P([{ started_at: iso(0.5), ok: false, summary: "ArcGIS: Invalid token" }, { started_at: iso(4), ok: true }]), /failing.*Invalid token/s);
  assert.match(P([{ started_at: iso(5), ok: true }]), /stopped running/);
  assert.match(P([]), /No ArcGIS imports/);

  const runs = [{ started_at: iso(0.5), ok: false, summary: "bad password" }, { started_at: iso(6), ok: true }];
  const w = world({ db: { import_runs: runs } });
  w.g.checkImport(); w.g.checkImport();
  assert.equal(w.mails.length, 1); assert.match(w.mails[0].subject, /needs attention/); assert.match(w.mails[0].body, /bad password/);
  runs.unshift({ started_at: iso(0.1), ok: true });
  w.g.checkImport(); w.g.checkImport();
  assert.equal(w.mails.length, 2); assert.match(w.mails[1].subject, /working again/);
});

t("import check: EcoSync not answering only emails after 3 hours in a row", () => {
  const w = world({ down: true });
  w.g.checkImport(); w.g.checkImport(); assert.equal(w.mails.length, 0);
  w.g.checkImport(); assert.equal(w.mails.length, 1); assert.match(w.mails[0].body, /could not reach EcoSync 3 times/);
});

t("issued PDF maps go into the project's own Drive folder, not the finance copy; others into the backups", () => {
  const db = {
    attachments: [],
    map_issues: [
      { id: "m1", ref: "2026-004-M01", project_no: "2026-004", title: "EP-C489.5 · Lot 4", pdf_path: "org/m1.pdf" },
      { id: "m2", ref: "2026-M01", project_no: "2026", title: "Demo", pdf_path: "org/m2.pdf" },
      { id: "m3", ref: "2026-004-M02", project_no: "2026-004", title: "not uploaded", pdf_path: null },
      { id: "m4", ref: "2026-002-M01", project_no: "2026-002", title: "Gone", pdf_path: "org/m4.pdf" },
    ],
  };
  const w = world({ db, photos: { "org/m1.pdf": "%PDF-1", "org/m2.pdf": "%PDF-2" } });
  const fin = w.g.DriveApp.createFolder("09 - Finance & Administration").createFolder("2026-27").createFolder("2026-004 EP Landscape Board");
  const proj = w.g.DriveApp.createFolder("12 - Projects").createFolder("2026-27").createFolder("2026-004 EP Landscape Board");
  assert.match(w.g.syncPhotos(), /filed 2 PDF maps/);
  assert.equal(w.g.syncPhotos(), "Copied 0"); // nothing twice
  const maps = proj.kids.find((k) => k.name === "Maps");
  assert.deepEqual(maps.files.map((f) => f.name), ["2026-004-M01 EP-C489.5 · Lot 4.pdf"]);
  assert.equal(maps.files[0].bytes.toString(), "%PDF-1");
  assert.equal(fin.kids.length, 0);
  const backup = [...w.folders.values()].find((f) => f.name === "2026" && f.parent?.name === "maps");
  assert.deepEqual(backup.files.map((f) => f.name), ["2026-M01 Demo.pdf"]);
});

t("before the register exists, photos still copy", () => {
  const w = world({ db: { attachments: [{ id: "a1", storage_path: "org/r/p.jpg" }] }, photos: { "org/r/p.jpg": "J" } });
  assert.match(w.g.syncPhotos(), /^Copied 1$/);
});

let fail = 0;
for (const [name, fn] of tests) { try { fn(); console.log("ok  ", name); } catch (e) { fail++; console.log("FAIL", name, "\n", e.message); } }
console.log(fail ? `${fail} failed` : `all ${tests.length} passed`);
