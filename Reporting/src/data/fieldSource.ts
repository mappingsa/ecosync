// The EcoSync database, made to work in the field with no signal.
//
// Reads (layers, sites, visits, photos, projects, reference layers) come from the
// database when it can be reached, and are kept on the phone for when it can't.
// New sites, visits and photos, and site changes, go straight to the database
// when they can; otherwise they wait in the outbox on the phone and are sent, in
// order, when the signal comes back (or when "Send now" is pressed). The map
// shows them straight away either way.

import type { Product, Project, Site, SiteLayer, SitePhoto, Treatment, Values, Visit } from "../layers/sites";
import { describeOps, isOffline, makeKV, makeOutbox, photosWithPending, visitsWithPending, withPending, type KV, type Op, type OutboxStore } from "./offline";
import { PlatformSource, type RefLayer } from "./platform";
import type { Feature, Geometry } from "./types";

export interface SyncStatus {
  /** changes on the phone waiting to be sent */
  waiting: Op[];
  /** changes the database turned down (with its reason) */
  failed: Op[];
  sending: boolean;
  /** goes up each time something is sent, so screens know to re-read */
  sent: number;
  /** "2 visits, 1 photo" */
  summary: string;
  /** when something was last read from the database, if the screen is showing kept data */
  offlineSince: number | null;
}

type NewOp = Op extends infer T ? (T extends Op ? Omit<T, "user" | "at" | "seq" | "error"> : never) : never;

const uuid = () => (typeof crypto !== "undefined" && "randomUUID" in crypto ? crypto.randomUUID()
  : "xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx".replace(/[xy]/g, (c) => { const r = (Math.random() * 16) | 0; return (c === "x" ? r : (r & 3) | 8).toString(16); }));

/** " - saved on this phone; it goes when there's signal" after a change kept for later, else "". */
export function keptNote(src: unknown): string {
  return src instanceof FieldSource && src.lastKept ? " - saved on this phone; it'll be sent when there's signal" : "";
}

export class FieldSource extends PlatformSource {
  private kv: KV;
  private box: OutboxStore;
  private listeners = new Set<(s: SyncStatus) => void>();
  private flushing: Promise<void> | null = null;
  private again: Promise<void> | null = null;
  private sentCount = 0;
  private offlineSince: number | null = null;
  status: SyncStatus = { waiting: [], failed: [], sending: false, sent: 0, summary: "nothing", offlineSince: null };

  constructor(token: () => Promise<string>, private user: string, stores?: { kv: KV; box: OutboxStore }, background = true) {
    super(token, user);
    this.kv = stores?.kv ?? makeKV();
    this.box = stores?.box ?? makeOutbox();
    if (background && typeof window !== "undefined") {
      window.addEventListener("online", () => void this.flush());
      document.addEventListener("visibilitychange", () => { if (document.visibilityState === "visible") void this.flush(); });
      setInterval(() => { if (this.status.waiting.length && !this.flushing) void this.flush(); }, 60_000);
      setTimeout(() => void this.flush(), 1500); // anything left from last time
    }
  }

  // --- status ------------------------------------------------------------------------

  onStatus(cb: (s: SyncStatus) => void): () => void {
    this.listeners.add(cb);
    cb(this.status);
    void this.emit();
    return () => void this.listeners.delete(cb);
  }

  private async emit(): Promise<void> {
    const ops = await this.ops();
    const waiting = ops.filter((o) => !o.error), failed = ops.filter((o) => o.error);
    this.status = { waiting, failed, sending: !!this.flushing, sent: this.sentCount, summary: describeOps(ops), offlineSince: this.offlineSince };
    for (const l of this.listeners) l(this.status);
  }

  private ops(): Promise<Op[]> {
    return this.box.all().then((o) => o.filter((x) => x.user === this.user), () => []);
  }

  // --- reading: from the database, or what's kept on the phone --------------------------

  private key = (k: string) => `${this.user}:${k}`;

  private async kept<T>(k: string, read: () => Promise<T>, fallback?: T): Promise<T> {
    try {
      const v = await read();
      this.kv.set(this.key(k), v).catch(() => undefined);
      if (this.offlineSince) { this.offlineSince = null; void this.emit(); }
      return v;
    } catch (e) {
      if (!isOffline(e)) throw e;
      if (!this.offlineSince) { this.offlineSince = Date.now(); void this.emit(); }
      const v = await this.kv.get<T>(this.key(k)).catch(() => undefined);
      if (v !== undefined) return v;
      if (fallback !== undefined) return fallback;
      throw e;
    }
  }

  override siteLayers(): Promise<SiteLayer[]> { return this.kept("layers", () => super.siteLayers()); }
  override products(): Promise<Product[]> { return this.kept("products", () => super.products(), []); }
  override projects(): Promise<Project[]> { return this.kept("projects", () => super.projects(), []); }
  override jobProjects(): Promise<Map<string, string>> { return this.kept("jobProjects", () => super.jobProjects(), new Map()); }
  override refLayers(): Promise<RefLayer[]> { return this.kept("refLayers", () => super.refLayers(), []); }
  override refFeatures(layerId: string): Promise<Feature[]> { return this.kept(`ref:${layerId}`, () => super.refFeatures(layerId)); }

  override async sites(layerId: string): Promise<Site[]> {
    const base = await this.kept(`sites:${layerId}`, () => super.sites(layerId));
    return withPending(layerId, base, await this.ops());
  }

  override async siteVisits(featureId: string): Promise<Visit[]> {
    const base = await this.kept(`visits:${featureId}`, () => super.siteVisits(featureId), [] as Visit[]);
    return visitsWithPending(featureId, base, await this.ops());
  }

  override async sitePhotos(featureId: string): Promise<SitePhoto[]> {
    let base: SitePhoto[] = [];
    try { base = await super.sitePhotos(featureId); } catch (e) { if (!isOffline(e)) throw e; } // links expire: not kept
    return photosWithPending(featureId, base, await this.ops(), (b) => URL.createObjectURL(b));
  }

  // --- writing: now if possible, otherwise later ------------------------------------------

  override async saveSite(layerId: string, id: string | null, geometry: Geometry | null, attrs: Values | null): Promise<string> {
    if (id === null) {
      if (!geometry) throw new Error("A new site needs a location.");
      const nid = uuid();
      await this.write({ kind: "site", id: nid, layer_id: layerId, geometry, attrs: attrs ?? {} });
      return nid;
    }
    await this.write({ kind: "site-edit", id, layer_id: layerId, geometry, attrs });
    return id;
  }

  override async addVisit(layerId: string, featureId: string, v: { visited_at: string; attrs: Values; treatments: Treatment[] }, id?: string): Promise<string> {
    const vid = id ?? uuid();
    await this.write({ kind: "visit", id: vid, layer_id: layerId, feature_id: featureId, visited_at: v.visited_at, attrs: v.attrs, treatments: v.treatments });
    return vid;
  }

  override async addSitePhoto(featureId: string, visitId: string | null, file: Blob, name: string, id?: string): Promise<void> {
    await this.write({ kind: "photo", id: id ?? uuid(), feature_id: featureId, visit_id: visitId, name, blob: file });
  }

  /** A visit still waiting on the phone is changed (or, if hidden, dropped) there; others in the database. */
  override async updateVisit(id: string, v: { visited_at?: string; attrs?: Values; treatments?: Treatment[] }): Promise<void> {
    const op = (await this.ops()).find((o) => o.kind === "visit" && o.id === id);
    if (!op || op.kind !== "visit") return super.updateVisit(id, v);
    if ((v as { deleted_at?: string }).deleted_at) await this.box.remove(op.seq!);
    else await this.box.put({ ...op, ...(v.visited_at ? { visited_at: v.visited_at } : {}), ...(v.attrs ? { attrs: v.attrs } : {}), ...(v.treatments ? { treatments: v.treatments } : {}), error: undefined });
    this.lastKept = true;
    await this.emit();
  }

  /**
   * Send a change now, or keep it for later. Anything already waiting goes first,
   * so this one waits behind it. The database saying no (e.g. not allowed) is
   * reported straight away, as before; only "couldn't reach it" is kept.
   */
  /** Did the last change wait on the phone (no signal), rather than go straight to the database? */
  lastKept = false;

  private async write(o: NewOp): Promise<void> {
    this.lastKept = false;
    const op = { ...o, user: this.user, at: Date.now() } as Op;
    const waiting = await this.ops();
    if (!waiting.some((w) => !w.error)) {
      try {
        await this.send(op);
        if (this.offlineSince) { this.offlineSince = null; void this.emit(); }
        return;
      } catch (e) {
        if (!isOffline(e)) throw e;
      }
    }
    await this.box.add(op);
    this.lastKept = true;
    await this.emit();
    void this.flush();
  }

  private send(op: Op): Promise<unknown> {
    switch (op.kind) {
      case "site": return this.insertSite(op.id, op.layer_id, op.geometry, op.attrs);
      case "site-edit": return super.saveSite(op.layer_id, op.id, op.geometry, op.attrs);
      case "visit": return super.addVisit(op.layer_id, op.feature_id, { visited_at: op.visited_at, attrs: op.attrs, treatments: op.treatments }, op.id);
      case "photo": return super.addSitePhoto(op.feature_id, op.visit_id, op.blob, op.name, op.id);
    }
  }

  /** Send what's waiting, in order. Stops at the first "no signal"; a change the database turns down is put aside with its reason. */
  flush(): Promise<void> {
    // already sending: go round again once that's done (the signal may have come back since it started)
    if (this.flushing) return (this.again ??= this.flushing.then(() => { this.again = null; return this.flush(); }));
    this.flushing = (async () => {
      await this.emit();
      let sent = 0;
      const tried = new Set<number>();
      try {
        // round again for anything added while sending, so nothing is left behind
        outer: for (;;) {
          const todo = (await this.ops()).filter((o) => !o.error && !tried.has(o.seq!));
          if (!todo.length) break;
          for (const op of todo) {
            tried.add(op.seq!);
            try {
              await this.send(op);
              await this.box.remove(op.seq!);
              sent++;
            } catch (e) {
              if (isOffline(e)) break outer;
              await this.box.put({ ...op, error: (e as Error).message ?? String(e) });
            }
          }
        }
      } finally {
        if (sent) { this.sentCount++; this.offlineSince = null; }
        this.flushing = null;
        await this.emit();
      }
    })();
    return this.flushing;
  }

  /** Try the turned-down changes again (e.g. after a role change). */
  async retryFailed(): Promise<void> {
    for (const op of await this.ops()) if (op.error) await this.box.put({ ...op, error: undefined });
    await this.flush();
  }

  /** Throw away a change that can't be sent. */
  async discard(seq: number): Promise<void> {
    await this.box.remove(seq);
    await this.emit();
  }
}
