// Shared client maps (016_shared_maps.sql): the link format, loading a shared
// map without signing in, and turning it into the workspace's records.

import { CONFIG, siteOrigin } from "../config";
import { buildTargets, type WorkspaceLayer } from "../data/platform";
import type { Feature, TargetRow } from "../data/types";
import type { Item } from "../workspace/logic";
import type { Site, SiteLayer, Visit } from "../layers/sites";

export interface SharedPayload {
  title: string;
  message: string | null;
  from: string | null;
  to: string | null;
  show_notes: boolean;
  allow_download: boolean;
  /** Open with the "How to use this map" box (025_share_intro.sql; missing before it = on). */
  show_intro?: boolean;
  generated_at: string;
  org: { name: string; logo_path: string | null; disclaimer?: string | null } | null;
  jobs: { job_number: string; title: string | null; address: string | null }[];
  species: any[];
  methods: any[];
  overrides: any[];
  features: Record<WorkspaceLayer, Feature[]>;
  /** a site layer, e.g. one council's mosquito sites (031_council_maps.sql) */
  sites?: SharedSites | null;
}

/** The sites a link shows: the layer's fields and symbols, the sites with their latest visit in the dates, and (if on) every visit in the dates. */
export interface SharedSites {
  layer: Pick<SiteLayer, "id" | "name" | "geometry_type" | "fields" | "visit_fields" | "label_field" | "style">;
  filter: { field: string; values: string[] } | null;
  features: Pick<Site, "id" | "attrs" | "geometry" | "last_visit_id" | "last_visited_at" | "last_date_approx" | "last_attrs" | "last_treatments" | "visit_count">[];
  visits: Pick<Visit, "id" | "feature_id" | "visited_at" | "date_approx" | "attrs" | "treatments">[];
}

/** The shared sites as the map's site layer and sites (no project, nothing pending). */
export function sharedSiteLayer(s: SharedSites): { layer: SiteLayer; sites: Site[] } {
  const layer: SiteLayer = { ...s.layer, description: null, job_id: null, style: s.layer.style ?? {} } as SiteLayer;
  const sites: Site[] = s.features.map((f) => ({
    ...f, layer_id: s.layer.id, gnss: null, source: "app", created_at: "", created_by: null, updated_at: "", updated_by: null,
    last_by: null, photo_count: 0, last_attrs: f.last_attrs ?? {}, last_treatments: f.last_treatments ?? [],
  }));
  return { layer, sites };
}

/** A shared map as the sharer manages it (the shared_maps table). */
export interface SharedMapRow {
  id: string;
  token: string;
  title: string;
  message: string | null;
  job_ids: string[];
  from_at: string | null;
  to_at: string | null;
  layers: WorkspaceLayer[];
  show_notes: boolean;
  allow_download: boolean;
  show_intro?: boolean;
  /** a site layer, and optionally only sites with these values in one field (031_council_maps.sql) */
  site_layer_id?: string | null;
  site_field?: string | null;
  site_values?: string[] | null;
  show_history?: boolean;
  expires_at: string | null;
  revoked_at: string | null;
  view_count: number;
  last_viewed_at: string | null;
  created_at: string;
}

export type SharedMapInput = Pick<SharedMapRow, "title" | "message" | "job_ids" | "from_at" | "to_at" | "layers" | "show_notes" | "allow_download" | "expires_at">
  & { show_intro?: boolean; site_layer_id?: string | null; site_field?: string | null; site_values?: string[] | null; show_history?: boolean };

const LAYERS: WorkspaceLayer[] = ["points", "lines", "polygons", "tracks"];

/** The token in a /map/<token> address, or null for any other page. */
export function tokenFromPath(pathname: string): string | null {
  const m = /^\/map\/([A-Za-z0-9_-]{20,64})\/?$/.exec(pathname);
  return m ? m[1] : null;
}

export const shareUrl = (token: string, origin = siteOrigin()) => `${origin}/map/${token}`;

/** Whether a link currently works. */
export function shareStatus(r: Pick<SharedMapRow, "revoked_at" | "expires_at">, now = Date.now()): "live" | "off" | "expired" {
  if (r.revoked_at) return "off";
  if (r.expires_at && Date.parse(r.expires_at) <= now) return "expired";
  return "live";
}

/** The records and colour rules in a shared map. */
export function toItems(p: SharedPayload): { items: Item[]; targets: TargetRow[] } {
  const items: Item[] = [];
  for (const layer of LAYERS) for (const f of p.features?.[layer] ?? []) if (f.geometry) items.push({ layer, f });
  return { items, targets: buildTargets(p.species ?? [], p.methods ?? [], p.overrides ?? []) };
}

const day = (iso: string, timeZone: string) =>
  new Date(iso).toLocaleDateString("en-AU", { day: "numeric", month: "short", year: "numeric", timeZone });

/** "1 Nov 2026 onwards", "1–30 Nov 2026"-style wording for the dates a link covers. */
export function describeRange(from: string | null, to: string | null, timeZone = CONFIG.timeZone): string {
  // to_at is exclusive (midnight after the last day), so show the day before it
  const last = to ? new Date(Date.parse(to) - 1).toISOString() : null;
  if (!from && !last) return "All dates";
  if (!last) return `${day(from!, timeZone)} onwards`;
  if (!from) return `Up to ${day(last, timeZone)}`;
  const a = day(from, timeZone), b = day(last, timeZone);
  return a === b ? a : `${a} – ${b}`;
}

export class ShareError extends Error {}

/** Load a shared map by its link token. No sign-in: the publishable key only. */
export async function loadSharedMap(token: string): Promise<SharedPayload> {
  let r: Response;
  try {
    r = await fetch(`${CONFIG.platform.url}/rest/v1/rpc/shared_map`, {
      method: "POST",
      headers: { apikey: CONFIG.platform.publishableKey, "Content-Type": "application/json" },
      body: JSON.stringify({ t: token }),
    });
  } catch {
    throw new ShareError("Couldn't reach the map. Check your internet connection and try again.");
  }
  const j = await r.json().catch(() => null);
  if (!r.ok) throw new ShareError((j && j.message) || "This map couldn't be opened.");
  return j as SharedPayload;
}
