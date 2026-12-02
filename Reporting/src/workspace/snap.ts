// Snapping: pull a tapped or dragged point onto a nearby corner, or failing
// that a nearby edge, of what's on the map. Distances are in screen pixels so
// it feels the same at any zoom. Kept apart from the map so it can be tested.

import type { Geometry, Position } from "../data/types";

export type Pt = [number, number];
export type Project = (p: Pt) => Pt; // lon/lat -> screen pixels

export interface SnapIndex {
  verts: number[]; // x0, y0, x1, y1 ... (lon, lat)
  segs: number[]; // ax, ay, bx, by ... (lon, lat)
}

export const emptyIndex = (): SnapIndex => ({ verts: [], segs: [] });

/** Corners and edges of these shapes, flat for quick scanning. */
export function buildIndex(geoms: (Geometry | null | undefined)[], into: SnapIndex = emptyIndex()): SnapIndex {
  const path = (ps: Position[], closed: boolean) => {
    const n = closed && ps.length > 1 && ps[0][0] === ps[ps.length - 1][0] && ps[0][1] === ps[ps.length - 1][1] ? ps.length - 1 : ps.length;
    for (let i = 0; i < n; i++) into.verts.push(ps[i][0], ps[i][1]);
    for (let i = 0; i + 1 < ps.length; i++) into.segs.push(ps[i][0], ps[i][1], ps[i + 1][0], ps[i + 1][1]);
  };
  for (const g of geoms) {
    if (!g) continue;
    switch (g.type) {
      case "Point": into.verts.push(g.coordinates[0], g.coordinates[1]); break;
      case "LineString": path(g.coordinates, false); break;
      case "MultiLineString": g.coordinates.forEach((l) => path(l, false)); break;
      case "Polygon": g.coordinates.forEach((r) => path(r, true)); break;
      case "MultiPolygon": g.coordinates.forEach((p) => p.forEach((r) => path(r, true))); break;
    }
  }
  return into;
}

export interface Snapped {
  pt: Pt;
  kind: "vertex" | "edge";
}

/**
 * The nearest corner within tol pixels, else the nearest point on an edge
 * within tol pixels, else null. `box` is the lon/lat window to look in (the
 * cursor +/- tol, from the map), which keeps a scan of thousands of shapes quick.
 */
export function snap(at: Pt, idx: SnapIndex, project: Project, tolPx: number, box: [number, number, number, number], skip?: Pt): Snapped | null {
  const [w, s, e, n] = box;
  const [cx, cy] = project(at);
  let best: Snapped | null = null;
  let bestD = tolPx * tolPx;
  const v = idx.verts;
  for (let i = 0; i < v.length; i += 2) {
    const x = v[i], y = v[i + 1];
    if (x < w || x > e || y < s || y > n) continue;
    if (skip && x === skip[0] && y === skip[1]) continue;
    const [px, py] = project([x, y]);
    const d = (px - cx) ** 2 + (py - cy) ** 2;
    if (d <= bestD) { bestD = d; best = { pt: [x, y], kind: "vertex" }; }
  }
  if (best) return best;
  const g = idx.segs;
  for (let i = 0; i < g.length; i += 4) {
    const ax = g[i], ay = g[i + 1], bx = g[i + 2], by = g[i + 3];
    if (Math.max(ax, bx) < w || Math.min(ax, bx) > e || Math.max(ay, by) < s || Math.min(ay, by) > n) continue;
    if (skip && ((ax === skip[0] && ay === skip[1]) || (bx === skip[0] && by === skip[1]))) continue; // edges of the corner being dragged
    const [pax, pay] = project([ax, ay]), [pbx, pby] = project([bx, by]);
    const dx = pbx - pax, dy = pby - pay;
    const len2 = dx * dx + dy * dy;
    const t = len2 ? Math.max(0, Math.min(1, ((cx - pax) * dx + (cy - pay) * dy) / len2)) : 0;
    const d = (pax + t * dx - cx) ** 2 + (pay + t * dy - cy) ** 2;
    if (d <= bestD) { bestD = d; best = { pt: [ax + t * (bx - ax), ay + t * (by - ay)], kind: "edge" }; }
  }
  return best;
}

// --- splitting a line ---------------------------------------------------------

const metres = (lat: number) => [111320 * Math.cos((lat * Math.PI) / 180), 110540] as const;

/** Where on a line (part, segment, the point itself) is closest to p. */
export function nearestOnLine(parts: Position[][], p: Pt): { part: number; seg: number; pt: Pt; distM: number } | null {
  const [kx, ky] = metres(p[1]);
  let best: { part: number; seg: number; pt: Pt; distM: number } | null = null;
  parts.forEach((line, part) => {
    for (let i = 0; i + 1 < line.length; i++) {
      const [ax, ay] = line[i], [bx, by] = line[i + 1];
      const dx = (bx - ax) * kx, dy = (by - ay) * ky;
      const len2 = dx * dx + dy * dy;
      const t = len2 ? Math.max(0, Math.min(1, (((p[0] - ax) * kx) * dx + ((p[1] - ay) * ky) * dy) / len2)) : 0;
      const q: Pt = [ax + t * (bx - ax), ay + t * (by - ay)];
      const d = Math.hypot((q[0] - p[0]) * kx, (q[1] - p[1]) * ky);
      if (!best || d < best.distM) best = { part, seg: i, pt: q, distM: d };
    }
  });
  return best;
}

/**
 * Cut a line in two at the point nearest p. Parts before the cut stay with
 * the first half, parts after go with the second. Null if p is at an end
 * (nothing would be left on one side).
 */
export function splitLine(g: Geometry, p: Pt): [Geometry, Geometry] | null {
  const parts = g.type === "LineString" ? [g.coordinates] : g.type === "MultiLineString" ? g.coordinates : null;
  if (!parts) return null;
  const hit = nearestOnLine(parts, p);
  if (!hit) return null;
  const line = parts[hit.part];
  const same = (a: Position, b: Position) => Math.abs(a[0] - b[0]) < 1e-10 && Math.abs(a[1] - b[1]) < 1e-10;
  const a = [...line.slice(0, hit.seg + 1)] as Position[];
  if (!same(a[a.length - 1], hit.pt)) a.push(hit.pt);
  const b = [hit.pt, ...line.slice(hit.seg + 1)] as Position[];
  if (same(b[0], b[1] ?? [NaN, NaN])) b.shift();
  const first = [...parts.slice(0, hit.part), a].filter((l) => l.length >= 2);
  const second = [b, ...parts.slice(hit.part + 1)].filter((l) => l.length >= 2);
  if (a.length < 2 || b.length < 2 || !first.length || !second.length) return null;
  const asGeom = (ls: Position[][]): Geometry => (ls.length === 1 ? { type: "LineString", coordinates: ls[0] } : { type: "MultiLineString", coordinates: ls });
  return [asGeom(first), asGeom(second)];
}
