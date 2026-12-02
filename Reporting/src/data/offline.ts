// Working with no signal, in the field.
//
// - Things read from the database (layers, sites, visits, projects...) are kept on
//   the phone, so the map still works offline.
// - New sites, visits and photos are kept in an "outbox" on the phone when they
//   can't be sent, and sent in order when the signal comes back. Each has an ID
//   made on the phone, so sending one twice (the signal dropped half way) can't
//   make a second copy.
//
// Both live in IndexedDB (photos included). Where there's no IndexedDB (tests),
// they live in memory.

import type { Site, Treatment, Values, Visit, SitePhoto } from "../layers/sites";
import type { Geometry } from "./types";

/** The database couldn't be reached (no signal, or it's down). */
export class OfflineError extends Error {
  constructor(message = "No connection to the EcoSync database.") { super(message); this.name = "OfflineError"; }
}

/** Was this a "couldn't reach it" failure, rather than the database saying no? */
export function isOffline(e: unknown): boolean {
  // (a plain TypeError isn't counted: that would hide a bug as "waiting to send")
  if (e instanceof OfflineError) return true;
  const any = e as { name?: string; status?: number } | null;
  if (any?.name === "OfflineError") return true;
  return any?.name === "PlatformAuthError" && any.status === 0;
}

// --- storage -----------------------------------------------------------------------

export interface KV {
  get<T>(key: string): Promise<T | undefined>;
  set(key: string, value: unknown): Promise<void>;
  del(key: string): Promise<void>;
}

/** A change waiting to be sent. `seq` orders them; `error` is the database's reason, if it said no. */
export type Op = { seq?: number; user: string; at: number; error?: string } & (
  | { kind: "site"; id: string; layer_id: string; geometry: Geometry; attrs: Values }
  | { kind: "site-edit"; id: string; layer_id: string; geometry: Geometry | null; attrs: Values | null }
  | { kind: "visit"; id: string; layer_id: string; feature_id: string; visited_at: string; attrs: Values; treatments: Treatment[] }
  | { kind: "photo"; id: string; feature_id: string; visit_id: string | null; name: string; blob: Blob }
);

export interface OutboxStore {
  all(): Promise<Op[]>;
  add(op: Op): Promise<number>;
  put(op: Op): Promise<void>;
  remove(seq: number): Promise<void>;
}

const DB_NAME = "ecosync-offline";

function openDb(): Promise<IDBDatabase> {
  return new Promise((ok, fail) => {
    const r = indexedDB.open(DB_NAME, 1);
    r.onupgradeneeded = () => {
      const db = r.result;
      if (!db.objectStoreNames.contains("kv")) db.createObjectStore("kv");
      if (!db.objectStoreNames.contains("outbox")) db.createObjectStore("outbox", { keyPath: "seq", autoIncrement: true });
    };
    r.onsuccess = () => ok(r.result);
    r.onerror = () => fail(r.error);
  });
}

let dbP: Promise<IDBDatabase> | null = null;
const db = () => (dbP ??= openDb());

function req<T>(store: "kv" | "outbox", mode: IDBTransactionMode, run: (s: IDBObjectStore) => IDBRequest): Promise<T> {
  return db().then((d) => new Promise<T>((ok, fail) => {
    const t = d.transaction(store, mode);
    const r = run(t.objectStore(store));
    t.oncomplete = () => ok(r.result as T);
    t.onerror = () => fail(t.error);
    t.onabort = () => fail(t.error);
  }));
}

const hasIdb = () => typeof indexedDB !== "undefined";

export function makeKV(): KV {
  if (!hasIdb()) return memoryKV();
  return {
    get: (k) => req("kv", "readonly", (s) => s.get(k)),
    set: async (k, v) => { await req("kv", "readwrite", (s) => s.put(v, k)); },
    del: async (k) => { await req("kv", "readwrite", (s) => s.delete(k)); },
  };
}

export function makeOutbox(): OutboxStore {
  if (!hasIdb()) return memoryOutbox();
  return {
    all: () => req<Op[]>("outbox", "readonly", (s) => s.getAll()).then((ops) => ops.sort((a, b) => (a.seq ?? 0) - (b.seq ?? 0))),
    add: (op) => req<number>("outbox", "readwrite", (s) => s.add(op)),
    put: async (op) => { await req("outbox", "readwrite", (s) => s.put(op)); },
    remove: async (seq) => { await req("outbox", "readwrite", (s) => s.delete(seq)); },
  };
}

export function memoryKV(): KV {
  const m = new Map<string, unknown>();
  return {
    get: async <T,>(k: string) => structuredClone(m.get(k)) as T | undefined,
    set: async (k, v) => { m.set(k, structuredClone(v)); },
    del: async (k) => { m.delete(k); },
  };
}

export function memoryOutbox(): OutboxStore {
  const m = new Map<number, Op>();
  let n = 0;
  return {
    all: async () => [...m.values()].sort((a, b) => a.seq! - b.seq!),
    add: async (op) => { const seq = ++n; m.set(seq, { ...op, seq }); return seq; },
    put: async (op) => { m.set(op.seq!, op); },
    remove: async (seq) => { m.delete(seq); },
  };
}

// --- what the map shows while changes are waiting ------------------------------------

/** A layer's sites with the changes still on the phone applied. Sites with changes waiting are marked `pending`. */
export function withPending(layerId: string, sites: Site[], ops: Op[]): Site[] {
  const out = new Map(sites.map((s) => [s.id, { ...s }]));
  for (const op of ops) {
    if (op.kind === "site" && op.layer_id === layerId) {
      out.set(op.id, {
        id: op.id, layer_id: layerId, attrs: op.attrs, geometry: op.geometry, gnss: null, source: "app",
        created_at: new Date(op.at).toISOString(), created_by: null, updated_at: new Date(op.at).toISOString(), updated_by: null,
        last_visit_id: null, last_visited_at: null, last_date_approx: null, last_attrs: {}, last_treatments: [], last_by: null,
        visit_count: 0, photo_count: 0, pending: true,
      });
    } else if (op.kind === "site-edit" && op.layer_id === layerId) {
      const s = out.get(op.id);
      if (s) {
        if (op.geometry) s.geometry = op.geometry;
        if (op.attrs) s.attrs = op.attrs;
        s.pending = true;
      }
    } else if (op.kind === "visit" && op.layer_id === layerId) {
      const s = out.get(op.feature_id);
      if (s) {
        if (!s.last_visited_at || op.visited_at >= s.last_visited_at) {
          Object.assign(s, { last_visit_id: op.id, last_visited_at: op.visited_at, last_date_approx: false, last_attrs: op.attrs, last_treatments: op.treatments, last_by: null });
        }
        s.visit_count = (s.visit_count ?? 0) + 1;
        s.pending = true;
      }
    } else if (op.kind === "photo") {
      const s = out.get(op.feature_id);
      if (s) { s.photo_count = (s.photo_count ?? 0) + 1; s.pending = true; }
    }
  }
  return [...out.values()];
}

/** A site's visits with the ones still on the phone added (newest first). */
export function visitsWithPending(featureId: string, visits: Visit[], ops: Op[]): Visit[] {
  const mine: Visit[] = ops.filter((o): o is Extract<Op, { kind: "visit" }> => o.kind === "visit" && o.feature_id === featureId)
    .filter((o) => !visits.some((v) => v.id === o.id))
    .map((o) => ({
      id: o.id, feature_id: o.feature_id, visited_at: o.visited_at, date_approx: false, attrs: o.attrs, treatments: o.treatments,
      source: "app", created_by: null, updated_at: new Date(o.at).toISOString(), updated_by: null, pending: true,
    }));
  return [...mine, ...visits].sort((a, b) => (b.visited_at ?? "").localeCompare(a.visited_at ?? ""));
}

/** A site's photos with the ones still on the phone added (shown from the phone itself). */
export function photosWithPending(featureId: string, photos: SitePhoto[], ops: Op[], url: (b: Blob) => string): SitePhoto[] {
  const mine = ops.filter((o): o is Extract<Op, { kind: "photo" }> => o.kind === "photo" && o.feature_id === featureId)
    .filter((o) => !photos.some((p) => p.id === o.id))
    .map((o) => ({ id: o.id, feature_id: o.feature_id, visit_id: o.visit_id, name: o.name, caption: null, created_at: new Date(o.at).toISOString(), created_by: null, url: url(o.blob), pending: true }) as SitePhoto);
  return [...mine, ...photos];
}

/** "3 changes waiting" etc. */
export function describeOps(ops: Op[]): string {
  const n = { site: 0, visit: 0, photo: 0 };
  for (const o of ops) {
    if (o.kind === "site" || o.kind === "site-edit") n.site++;
    else n[o.kind]++;
  }
  const part = (k: number, one: string) => (k ? `${k} ${one}${k === 1 ? "" : "s"}` : "");
  return [part(n.site, "site"), part(n.visit, "visit"), part(n.photo, "photo")].filter(Boolean).join(", ") || "nothing";
}
