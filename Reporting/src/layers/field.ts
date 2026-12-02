// In the field: how far away sites are, and which way.

import type { Geometry, Position } from "../data/types";
import type { Site } from "./sites";

export interface Fix {
  lng: number;
  lat: number;
  /** metres, as the phone reports it */
  acc: number;
  at: number;
}

const R = 6371008.8;
const rad = (d: number) => (d * Math.PI) / 180;

/** Metres between two points (haversine). */
export function metres(a: Position, b: Position): number {
  const dLat = rad(b[1] - a[1]), dLng = rad(b[0] - a[0]);
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(rad(a[1])) * Math.cos(rad(b[1])) * Math.sin(dLng / 2) ** 2;
  return 2 * R * Math.asin(Math.min(1, Math.sqrt(h)));
}

/** Compass bearing from a to b, degrees from north. */
export function bearing(a: Position, b: Position): number {
  const y = Math.sin(rad(b[0] - a[0])) * Math.cos(rad(b[1]));
  const x = Math.cos(rad(a[1])) * Math.sin(rad(b[1])) - Math.sin(rad(a[1])) * Math.cos(rad(b[1])) * Math.cos(rad(b[0] - a[0]));
  return ((Math.atan2(y, x) * 180) / Math.PI + 360) % 360;
}

const POINTS = ["N", "NE", "E", "SE", "S", "SW", "W", "NW"];
export const compass = (deg: number) => POINTS[Math.round(deg / 45) % 8];

export const fmtDistance = (m: number) => (m < 1 ? "here" : m < 1000 ? `${Math.round(m)} m` : m < 10000 ? `${(m / 1000).toFixed(1)} km` : `${Math.round(m / 1000)} km`);

/** Is p inside the ring (ray casting)? */
function inRing(p: Position, ring: Position[]): boolean {
  let inside = false;
  for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
    const [xi, yi] = ring[i], [xj, yj] = ring[j];
    if (yi > p[1] !== yj > p[1] && p[0] < ((xj - xi) * (p[1] - yi)) / (yj - yi) + xi) inside = !inside;
  }
  return inside;
}

/** Nearest point of a segment to p (in a flat local frame, fine at these distances). */
function nearestOnSegment(p: Position, a: Position, b: Position): Position {
  const k = Math.cos(rad(p[1]));
  const ax = (a[0] - p[0]) * k, ay = a[1] - p[1], bx = (b[0] - p[0]) * k, by = b[1] - p[1];
  const dx = bx - ax, dy = by - ay;
  const len = dx * dx + dy * dy;
  const t = len ? Math.max(0, Math.min(1, -(ax * dx + ay * dy) / len)) : 0;
  return [a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t];
}

/** The nearest point of a site to p (p itself when it's inside an area). */
export function nearestPoint(p: Position, g: Geometry): Position {
  const paths: Position[][] = [];
  switch (g.type) {
    case "Point": return g.coordinates;
    case "LineString": paths.push(g.coordinates); break;
    case "MultiLineString": paths.push(...g.coordinates); break;
    case "Polygon":
      if (inRing(p, g.coordinates[0]) && !g.coordinates.slice(1).some((h) => inRing(p, h))) return p;
      paths.push(...g.coordinates); break;
    case "MultiPolygon":
      for (const poly of g.coordinates) if (inRing(p, poly[0]) && !poly.slice(1).some((h) => inRing(p, h))) return p;
      for (const poly of g.coordinates) paths.push(...poly); break;
  }
  let best: Position = paths[0]?.[0] ?? p, bestM = Infinity;
  for (const path of paths) {
    for (let i = 0; i + 1 < path.length; i++) {
      const q = nearestOnSegment(p, path[i], path[i + 1]);
      const m = metres(p, q);
      if (m < bestM) { bestM = m; best = q; }
    }
    if (path.length === 1 && metres(p, path[0]) < bestM) { bestM = metres(p, path[0]); best = path[0]; }
  }
  return best;
}

export interface Near { site: Site; m: number; deg: number }

/** The n nearest sites to where you are, nearest first. */
export function nearestSites(sites: Site[], at: Position, n = 10): Near[] {
  const out: Near[] = [];
  for (const s of sites) {
    if (!s.geometry) continue;
    const q = nearestPoint(at, s.geometry);
    out.push({ site: s, m: metres(at, q), deg: bearing(at, q) });
  }
  return out.sort((a, b) => a.m - b.m).slice(0, n);
}

/** How good the fix is, in words. */
export function fixQuality(acc: number): { word: string; ok: boolean } {
  if (acc <= 5) return { word: "good", ok: true };
  if (acc <= 15) return { word: "fair", ok: true };
  return { word: "poor", ok: false };
}
