// Writing a Shapefile (.shp, .shx, .dbf, .prj, .cpg) from features in longitude / latitude.
// One shape type per file, as the format requires: points, lines or areas.

import type { Geometry, Position } from "../../data/types";

export type DbfType = "C" | "N" | "D" | "L";

/** A DBF column: name (10 letters at most), type, width and decimals. */
export interface DbfField {
  name: string;
  type: DbfType;
  width: number;
  decimals?: number;
}

export type DbfValue = string | number | boolean | null | undefined;

/** WGS84 longitude / latitude, the way ArcGIS writes it. GDA2020 and WGS84 differ by under 2 m. */
export const PRJ_WGS84 =
  'GEOGCS["GCS_WGS_1984",DATUM["D_WGS_1984",SPHEROID["WGS_1984",6378137.0,298.257223563]],PRIMEM["Greenwich",0.0],UNIT["Degree",0.0174532925199433]]';

const enc = new TextEncoder();

/**
 * DBF column names from labels: capitals, letters/numbers/underscore, 10 long, no repeats
 * ("Water present" -> WATER_PRES, a second one -> WATER_PR_2).
 */
export function dbfNames(labels: string[], taken: string[] = []): string[] {
  const used = new Set(taken.map((t) => t.toUpperCase()));
  return labels.map((l) => {
    let base = l.normalize("NFKD").toUpperCase().replace(/[^A-Z0-9_ ]/g, "").trim().replace(/\s+/g, "_");
    if (!base || /^[0-9_]/.test(base)) base = `F_${base}`;
    base = base.slice(0, 10);
    let name = base, n = 2;
    while (used.has(name)) {
      const tail = `_${n++}`;
      name = base.slice(0, 10 - tail.length) + tail;
    }
    used.add(name);
    return name;
  });
}

/** Cut text to fit `bytes` of UTF-8 without splitting a character. */
function fitBytes(s: string, bytes: number): Uint8Array {
  let b = enc.encode(s);
  if (b.length <= bytes) return b;
  let cut = bytes;
  while (cut > 0 && (b[cut] & 0xc0) === 0x80) cut--; // don't stop inside a character
  b = b.slice(0, cut);
  return b;
}

/** Width for each text column (longest value, at least 1, at most 254 bytes). */
export function textWidth(values: DbfValue[]): number {
  let w = 1;
  for (const v of values) if (v != null && v !== "") w = Math.max(w, enc.encode(String(v)).length);
  return Math.min(254, w);
}

/** Width and decimals for a number column. */
export function numberShape(values: DbfValue[], whole: boolean): { width: number; decimals: number } {
  let decimals = 0, width = 1;
  for (const v of values) {
    if (typeof v !== "number" || !Number.isFinite(v)) continue;
    const s = whole ? String(Math.round(v)) : String(+v.toFixed(8));
    const d = s.includes(".") ? s.length - s.indexOf(".") - 1 : 0;
    decimals = Math.max(decimals, d);
    width = Math.max(width, s.length);
  }
  if (whole) decimals = 0;
  width = Math.min(19, Math.max(width, decimals ? decimals + 2 : 1));
  return { width, decimals };
}

export function writeDbf(fields: DbfField[], rows: DbfValue[][]): Uint8Array {
  const headLen = 32 + 32 * fields.length + 1;
  const recLen = 1 + fields.reduce((a, f) => a + f.width, 0);
  const out = new Uint8Array(headLen + recLen * rows.length + 1);
  const dv = new DataView(out.buffer);
  const now = new Date();
  out[0] = 0x03;
  out[1] = now.getFullYear() - 1900;
  out[2] = now.getMonth() + 1;
  out[3] = now.getDate();
  dv.setUint32(4, rows.length, true);
  dv.setUint16(8, headLen, true);
  dv.setUint16(10, recLen, true);
  out[29] = 0x00; // code page: see the .cpg (UTF-8)
  fields.forEach((f, i) => {
    const p = 32 + i * 32;
    out.set(enc.encode(f.name.slice(0, 10)), p);
    out[p + 11] = f.type.charCodeAt(0);
    out[p + 16] = f.width;
    out[p + 17] = f.decimals ?? 0;
  });
  out[headLen - 1] = 0x0d;
  let p = headLen;
  for (const row of rows) {
    out[p++] = 0x20; // not deleted
    fields.forEach((f, i) => {
      const cell = out.subarray(p, p + f.width);
      cell.fill(0x20);
      const v = row[i];
      if (v != null && v !== "") {
        if (f.type === "C") cell.set(fitBytes(String(v), f.width));
        else if (f.type === "N") {
          const n = Number(v);
          if (Number.isFinite(n)) {
            const s = n.toFixed(f.decimals ?? 0);
            if (s.length <= f.width) cell.set(enc.encode(s.padStart(f.width)));
            else cell.fill(0x2a); // doesn't fit: ********
          }
        } else if (f.type === "D") {
          const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(String(v));
          if (m) cell.set(enc.encode(`${m[1]}${m[2]}${m[3]}`));
        } else if (f.type === "L") cell[0] = (v === true || v === "true" ? "T" : "F").charCodeAt(0);
      }
      p += f.width;
    });
  }
  out[p] = 0x1a;
  return out;
}

// --- shapes -------------------------------------------------------------------------

export type ShpKind = "point" | "line" | "polygon";
const SHP_TYPE: Record<ShpKind, number> = { point: 1, line: 3, polygon: 5 };

/** Twice the signed area: > 0 = anticlockwise (x east, y north). */
function signedArea(r: Position[]): number {
  let a = 0;
  for (let i = 0, j = r.length - 1; i < r.length; j = i++) a += (r[j][0] - r[i][0]) * (r[j][1] + r[i][1]);
  return a;
}
const clockwise = (r: Position[]) => (signedArea(r) > 0 ? [...r].reverse() : r);
const anticlockwise = (r: Position[]) => (signedArea(r) < 0 ? [...r].reverse() : r);
const closed = (r: Position[]) => (r.length && (r[0][0] !== r[r.length - 1][0] || r[0][1] !== r[r.length - 1][1]) ? [...r, r[0]] : r);

/** The parts of a line or area as a Shapefile wants them (areas: outer rings clockwise, holes anticlockwise). */
function partsOf(g: Geometry, kind: ShpKind): Position[][] | null {
  if (kind === "line") {
    if (g.type === "LineString") return [g.coordinates];
    if (g.type === "MultiLineString") return g.coordinates;
    return null;
  }
  if (kind === "polygon") {
    const polys = g.type === "Polygon" ? [g.coordinates] : g.type === "MultiPolygon" ? g.coordinates : null;
    if (!polys) return null;
    return polys.flatMap((rings) => rings.map((r, i) => (i === 0 ? clockwise(closed(r)) : anticlockwise(closed(r)))));
  }
  return null;
}

/** .shp and .shx for one kind of shape. A geometry of another kind is written as an empty shape so rows still line up with the .dbf. */
export function writeShp(kind: ShpKind, geoms: (Geometry | null)[]): { shp: Uint8Array; shx: Uint8Array } {
  const type = SHP_TYPE[kind];
  const recs: Uint8Array[] = [];
  const box = [Infinity, Infinity, -Infinity, -Infinity];
  const grow = (p: Position) => {
    box[0] = Math.min(box[0], p[0]); box[1] = Math.min(box[1], p[1]);
    box[2] = Math.max(box[2], p[0]); box[3] = Math.max(box[3], p[1]);
  };
  for (const g of geoms) {
    let c: Uint8Array;
    if (kind === "point" && g?.type === "Point") {
      c = new Uint8Array(20);
      const v = new DataView(c.buffer);
      v.setInt32(0, 1, true);
      v.setFloat64(4, g.coordinates[0], true);
      v.setFloat64(12, g.coordinates[1], true);
      grow(g.coordinates);
    } else {
      const parts = g ? partsOf(g, kind) : null;
      const pts = parts?.flat() ?? [];
      if (!parts || !pts.length) {
        c = new Uint8Array(4); // null shape
      } else {
        c = new Uint8Array(44 + 4 * parts.length + 16 * pts.length);
        const v = new DataView(c.buffer);
        const b = [Infinity, Infinity, -Infinity, -Infinity];
        for (const p of pts) {
          b[0] = Math.min(b[0], p[0]); b[1] = Math.min(b[1], p[1]); b[2] = Math.max(b[2], p[0]); b[3] = Math.max(b[3], p[1]);
          grow(p);
        }
        v.setInt32(0, type, true);
        b.forEach((x, i) => v.setFloat64(4 + i * 8, x, true));
        v.setInt32(36, parts.length, true);
        v.setInt32(40, pts.length, true);
        let start = 0;
        parts.forEach((part, i) => { v.setInt32(44 + i * 4, start, true); start += part.length; });
        let o = 44 + 4 * parts.length;
        for (const p of pts) { v.setFloat64(o, p[0], true); v.setFloat64(o + 8, p[1], true); o += 16; }
      }
    }
    recs.push(c);
  }
  if (!Number.isFinite(box[0])) box.fill(0);
  const shpLen = 100 + recs.reduce((a, r) => a + 8 + r.length, 0);
  const shp = new Uint8Array(shpLen);
  const shx = new Uint8Array(100 + 8 * recs.length);
  for (const [buf, len] of [[shp, shpLen], [shx, shx.length]] as const) {
    const v = new DataView(buf.buffer);
    v.setInt32(0, 9994, false);
    v.setInt32(24, len / 2, false);
    v.setInt32(28, 1000, true);
    v.setInt32(32, type, true);
    box.forEach((x, i) => v.setFloat64(36 + i * 8, x, true));
  }
  const sv = new DataView(shp.buffer), xv = new DataView(shx.buffer);
  let o = 100;
  recs.forEach((r, i) => {
    sv.setInt32(o, i + 1, false);
    sv.setInt32(o + 4, r.length / 2, false);
    shp.set(r, o + 8);
    xv.setInt32(100 + i * 8, o / 2, false);
    xv.setInt32(104 + i * 8, r.length / 2, false);
    o += 8 + r.length;
  });
  return { shp, shx };
}
