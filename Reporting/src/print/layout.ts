// Map layouts: a page of elements (map, title, legend, scale bar...) placed in
// millimetres, and the code that draws one as a PDF. The quick "PDF map" button
// and the layout designer both use this, so they always look the same.
//
// Coordinates are millimetres from the top-left corner of the page.

import { PDFDocument, StandardFonts, rgb, type PDFFont, type PDFImage, type PDFPage, type RGB } from "pdf-lib";
import { pdfSafe, type ImageBytes } from "../report/pdf";

export type Paper = "A4" | "A3" | "A2";
export type Orientation = "landscape" | "portrait";
export const PAPERS: Paper[] = ["A4", "A3", "A2"];
const PAPER_MM: Record<Paper, [number, number]> = { A4: [297, 210], A3: [420, 297], A2: [594, 420] };

/** Page width and height in mm. */
export function pageSize(paper: Paper, orientation: Orientation): [number, number] {
  const [a, b] = PAPER_MM[paper];
  return orientation === "landscape" ? [a, b] : [b, a];
}

export type ElKind = "map" | "inset" | "text" | "legend" | "scalebar" | "north" | "logo" | "ecosync" | "summary" | "jobs" | "line";

export interface LayoutEl {
  id: string;
  kind: ElKind;
  x: number;
  y: number;
  w: number;
  h: number;
  frame?: boolean; // thin border
  fill?: boolean; // white panel behind (over the map)
  // text
  text?: string; // may hold {title} {subtitle} {org} {date} {compiled} {ref} {purpose} {prepared} {credits} {note} {disclaimer} {scale} {paper}
  size?: number; // points
  bold?: boolean;
  align?: "left" | "center" | "right";
  tone?: "ink" | "quiet" | "green";
  // legend, summary, jobs
  heading?: string;
  counts?: boolean; // legend: show how many of each
  // line
  thickness?: number; // points
  colour?: "ink" | "rule" | "green";
  // map
  scale?: number | null; // locked scale denominator (1:scale); null = free
  // inset
  zoomOut?: number; // zoom levels further out than the main map
}

export interface Layout {
  paper: Paper;
  orientation: Orientation;
  elements: LayoutEl[];
}

export interface LegendRow {
  label: string; // species
  detail?: string; // method
  colour: string; // #RRGGBB
  shape: "point" | "line" | "polygon" | "track" | "square" | "triangle" | "diamond";
  count?: number;
}

/** What goes on the page: the words, pictures and numbers for this map. */
export interface LayoutContent {
  title: string;
  subtitle: string;
  org: string;
  date: string;
  credits: string;
  note?: string | null;
  disclaimer: string; // may itself hold {compiled} {ref} {purpose} {org} ...
  compiled: string; // "22 November 2026"
  ref: string; // map reference, e.g. "2026-014" or the job number
  purpose: string;
  map: { image: ImageBytes; metresPerPx: number } | null; // drawn for the map element (96 CSS px per inch)
  inset: ImageBytes | null;
  orgLogo: ImageBytes | null;
  ecoSyncLogo: ImageBytes | null;
  legend: LegendRow[];
  summary: [string, string][];
  jobs: string[];
}

// --- small helpers --------------------------------------------------------------

export const MM = 72 / 25.4; // PDF points per mm
let seq = 0;
export const uid = () => `e${Date.now().toString(36)}${(seq++).toString(36)}`;

/** CSS pixels (96 per inch) for an element: the size its map is drawn at. */
export const elPx = (el: { w: number; h: number }) => ({ w: Math.round((el.w / 25.4) * 96), h: Math.round((el.h / 25.4) * 96) });

/** A tidy scale bar length: 1, 2 or 5 x 10^n metres, about `target` long. */
export function niceLength(target: number): number {
  const p = 10 ** Math.floor(Math.log10(target));
  const f = target / p;
  return (f >= 5 ? 5 : f >= 2 ? 2 : 1) * p;
}
export const fmtDistance = (m: number) => (m >= 1000 ? `${+(m / 1000).toFixed(m % 1000 ? 1 : 0)} km` : `${m} m`);
/** "1:2,500"-style scale, rounded to something a person would write. */
export function scaleText(denominator: number): string {
  const step = denominator > 100000 ? 1000 : denominator > 10000 ? 100 : denominator > 1000 ? 50 : 10;
  return `1:${(Math.round(denominator / step) * step).toLocaleString("en-AU")}`;
}

/** MapLibre zoom (512-pixel tiles) for a printed scale at a latitude, with maps drawn at 96 CSS px per inch. */
export function zoomForScale(denominator: number, lat: number): number {
  const metresPerPx = (denominator * 0.0254) / 96;
  return Math.log2((78271.51696 * Math.cos((lat * Math.PI) / 180)) / metresPerPx);
}
export function scaleForZoom(zoom: number, lat: number): number {
  const metresPerPx = (78271.51696 * Math.cos((lat * Math.PI) / 180)) / 2 ** zoom;
  return (metresPerPx * 96) / 0.0254;
}

/** Ground metres per PDF point for a map element, from its drawn image. */
const metresPerPt = (el: LayoutEl, metresPerPx: number) => (metresPerPx * elPx(el).w) / (el.w * MM);

export function expandText(text: string, c: LayoutContent, scale: string, paper: Paper): string {
  return text
    .replace(/\{disclaimer\}/g, c.disclaimer ?? "") // first: it holds placeholders of its own
    .replace(/\{title\}/g, c.title)
    .replace(/\{subtitle\}/g, c.subtitle)
    .replace(/\{org\}/g, c.org)
    .replace(/\{date\}/g, c.date)
    .replace(/\{prepared\}/g, [c.org ? `Prepared by ${c.org}` : "", c.date].filter(Boolean).join(" · "))
    .replace(/\{credits\}/g, c.credits)
    .replace(/\{note\}/g, c.note ?? "")
    .replace(/\{compiled\}/g, c.compiled ?? "")
    .replace(/\{ref\}/g, c.ref ?? "")
    .replace(/\{purpose\}/g, c.purpose ?? "")
    .replace(/\{scale\}/g, scale)
    .replace(/\{paper\}/g, paper);
}

const INK = rgb(0.1, 0.14, 0.16), QUIET = rgb(0.4, 0.45, 0.47), RULE = rgb(0.78, 0.8, 0.8), GREEN = rgb(0.18, 0.71, 0.12);
const TONE: Record<string, RGB> = { ink: INK, quiet: QUIET, green: GREEN, rule: RULE };
const hex = (c: string) => {
  const m = /^#?([0-9a-f]{2})([0-9a-f]{2})([0-9a-f]{2})$/i.exec(c.trim());
  return m ? rgb(parseInt(m[1], 16) / 255, parseInt(m[2], 16) / 255, parseInt(m[3], 16) / 255) : rgb(0.5, 0.5, 0.5);
};

function fit(text: string, font: PDFFont, size: number, max: number): string {
  let t = pdfSafe(text);
  if (font.widthOfTextAtSize(t, size) <= max) return t;
  while (t.length > 1 && font.widthOfTextAtSize(t + "…", size) > max) t = t.slice(0, -1);
  return t + "…";
}

export function wrap(text: string, font: PDFFont, size: number, max: number, maxLines: number): string[] {
  const out: string[] = [];
  for (const para of pdfSafe(text).split(/\n/)) {
    let line = "";
    for (const word of para.split(/\s+/)) {
      const next = line ? `${line} ${word}` : word;
      if (font.widthOfTextAtSize(next, size) <= max) line = next;
      else { if (line) out.push(line); line = word; }
    }
    out.push(line);
  }
  if (maxLines < 1) return [];
  return out.length > maxLines ? [...out.slice(0, maxLines - 1), fit(out.slice(maxLines - 1).join(" "), font, size, max)] : out;
}

async function embed(doc: PDFDocument, img: ImageBytes | null): Promise<PDFImage | null> {
  if (!img) return null;
  try { return img.type === "png" ? await doc.embedPng(img.bytes) : await doc.embedJpg(img.bytes); } catch { return null; }
}

// --- default layouts ---------------------------------------------------------------

/** How much there is to show, so the default layout can size its boxes. */
export interface Amounts {
  legend: number;
  summary: number;
  jobs: number;
  note: string | null | undefined;
  logoAspect?: number | null; // width / height of the organisation's logo
  disclaimer?: string | null; // its length sizes the disclaimer box
}

/**
 * The wording used when an organisation hasn't written its own (Team page).
 * The placeholders fill in per map: {compiled} the date, {ref} the map reference,
 * {purpose} what it's for, {org} the organisation.
 */
export const STANDARD_DISCLAIMER = [
  "Produced by {org} · Compiled {compiled} · Map reference {ref} · Purpose: {purpose}",
  "Coordinates WGS 84 (within about 0.5 m of GDA2020) · Web Mercator projection",
  "{org} has taken reasonable care in preparing this map for the purpose stated. Its accuracy and completeness depend on the source data and the scale at which it is displayed. Users should check its suitability before using it for another purpose. To the extent permitted by law, {org} and its employees accept no liability for loss or damage arising from use of the map outside its stated purpose.",
].join("\n");
export const standardDisclaimer = (_org?: string) => STANDARD_DISCLAIMER;
export const DEFAULT_PURPOSE = "Record of weed control treatment";

/** "22 November 2026" for a yyyy-mm-dd day. */
export const longDate = (day: string) => new Date(`${day}T12:00:00`).toLocaleDateString("en-AU", { day: "numeric", month: "long", year: "numeric" });

/** The disclaimer with its placeholders filled in (for showing on screen). */
export function fillDisclaimer(text: string, v: { org: string; compiled: string; ref: string; purpose: string }): string {
  return text.replace(/\{org\}/g, v.org).replace(/\{compiled\}/g, v.compiled).replace(/\{ref\}/g, v.ref).replace(/\{purpose\}/g, v.purpose)
    .replace(/ · Scale \{scale\}( at \{paper\})?/g, "").replace(/\{scale\}|\{paper\}/g, "");
}

/** Height in mm for `chars` of 6 pt text in a box `w` mm wide. */
const smallTextH = (text: string, w: number) =>
  text.split("\n").reduce((n, line) => n + Math.max(1, Math.ceil((line.length + 6) / Math.max(10, w / 1.12))), 0) * 2.6 + 1;

/**
 * The standard EcoSync map page. Landscape: title block across the top, map on
 * the left, legend and summary down the right. Portrait: map across the page,
 * legend and summary underneath.
 */
export function defaultLayout(paper: Paper, orientation: Orientation, a: Amounts): Layout {
  const [W, H] = pageSize(paper, orientation);
  const M = 10, HEAD = 20, FOOT = 8, GAP = 5;
  const els: LayoutEl[] = [];
  const add = (e: Omit<LayoutEl, "id">) => els.push({ id: uid(), ...e });

  // title block
  const logoW = a.logoAspect ? Math.min(52, Math.max(12, 17 * a.logoAspect)) : 0;
  if (logoW) {
    add({ kind: "logo", x: M, y: M + 1.2, w: logoW, h: 17, align: "left" });
    add({ kind: "line", x: M + logoW + 2.5, y: M + 2, w: 0, h: 15, thickness: 0.5, colour: "rule" });
  }
  const tx = M + (logoW ? logoW + 5 : 0);
  add({ kind: "text", x: tx, y: M + 3.2, w: W - M - 40 - tx, h: 7.5, text: "{title}", size: 15, bold: true, tone: "ink" });
  add({ kind: "text", x: tx, y: M + 12.6, w: W - M - 40 - tx, h: 4.5, text: "{subtitle}", size: 8.5, tone: "quiet" });
  add({ kind: "ecosync", x: W - M - 38, y: M + 3, w: 38, h: 14 });
  add({ kind: "line", x: M, y: M + HEAD, w: W - 2 * M, h: 0, thickness: 1.4, colour: "ink" });
  add({ kind: "line", x: M, y: M + HEAD + 0.4, w: 28, h: 0, thickness: 1.6, colour: "green" });

  // footer
  add({ kind: "line", x: M, y: H - M - 5.7, w: W - 2 * M, h: 0, thickness: 0.5, colour: "rule" });
  add({ kind: "text", x: M, y: H - M - 4.2, w: (W - 2 * M) * 0.45, h: 3.5, text: "{prepared}", size: 7, tone: "quiet" });
  add({ kind: "text", x: M + (W - 2 * M) * 0.45, y: H - M - 4.2, w: (W - 2 * M) * 0.55, h: 3.5, text: "{credits} · Web Mercator (WGS84) · Mapped with EcoSync", size: 7, tone: "quiet", align: "right" });

  const top = M + HEAD + GAP / 2;
  let bottom = H - M - FOOT - GAP / 2;
  const heights = {
    note: a.note ? 7 + Math.min(5, Math.ceil(a.note.length / 60) + (a.note.match(/\n/g)?.length ?? 0)) * 3.6 + 1.5 : 0,
    summary: a.summary ? 7 + a.summary * 4.2 + 1.5 : 0,
    legend: a.legend ? 7 + a.legend * 4.6 + 3 : 0,
    jobs: a.jobs ? 7 + a.jobs * 7.4 + 1 : 0, // a job can wrap onto two lines
  };

  let map: LayoutEl;
  if (orientation === "landscape") {
    const side = Math.round(W * 0.24);
    map = { id: uid(), kind: "map", x: M, y: top, w: W - 2 * M - side - GAP, h: bottom - top, frame: true, scale: null };
    els.push(map);
    // the disclaimer sits at the foot of the side column
    if (a.disclaimer) {
      const dh = smallTextH(a.disclaimer, side);
      add({ kind: "text", x: map.x + map.w + GAP, y: bottom - dh, w: side, h: dh, text: "{disclaimer}", size: 6, tone: "quiet" });
      bottom -= dh + 2;
    }
    // side column, top down; the legend takes what's left
    const sx = map.x + map.w + GAP;
    let y = top;
    const stack = (kind: ElKind, h: number, extra: Partial<LayoutEl> = {}) => {
      if (h <= 0) return;
      add({ kind, x: sx, y, w: side, h, ...extra });
      y += h + 1;
    };
    if (a.note) stack("text", heights.note, { heading: "Note", text: "{note}", size: 8, tone: "ink" });
    stack("summary", heights.summary, { heading: "Work shown" });
    const room = bottom - y - (heights.jobs ? heights.jobs + 1 : 0);
    stack("legend", Math.max(0, Math.min(heights.legend, room)), { heading: "Legend", counts: true });
    stack("jobs", Math.min(heights.jobs, bottom - y), { heading: a.jobs === 1 ? "Job" : "Jobs" });
  } else {
    // the disclaimer runs across the foot of the page
    if (a.disclaimer) {
      const dh = smallTextH(a.disclaimer, W - 2 * M);
      add({ kind: "text", x: M, y: bottom - dh, w: W - 2 * M, h: dh, text: "{disclaimer}", size: 6, tone: "quiet" });
      bottom -= dh + 2;
    }
    const lower = Math.max(45, Math.min(90, Math.max(heights.legend, heights.summary + heights.jobs + heights.note) + 2));
    map = { id: uid(), kind: "map", x: M, y: top, w: W - 2 * M, h: bottom - top - lower - GAP, frame: true, scale: null };
    els.push(map);
    const ly = map.y + map.h + GAP, half = (W - 2 * M - GAP) / 2;
    if (a.legend) add({ kind: "legend", x: M, y: ly, w: half, h: bottom - ly, heading: "Legend", counts: true });
    let y = ly;
    const rx = M + half + GAP;
    const stack = (kind: ElKind, h: number, extra: Partial<LayoutEl> = {}) => {
      if (h <= 0 || y >= bottom) return;
      add({ kind, x: rx, y, w: half, h: Math.min(h, bottom - y), ...extra });
      y += h + 1;
    };
    if (a.note) stack("text", heights.note, { heading: "Note", text: "{note}", size: 8, tone: "ink" });
    stack("summary", heights.summary, { heading: "Work shown" });
    stack("jobs", heights.jobs, { heading: a.jobs === 1 ? "Job" : "Jobs" });
  }
  // over the map: north arrow top right, scale bar bottom left
  add({ kind: "north", x: map.x + map.w - 13.5, y: map.y + 3.5, w: 9, h: 16.5, fill: true });
  add({ kind: "scalebar", x: map.x + 2.5, y: map.y + map.h - 14.5, w: Math.min(70, Math.max(45, map.w * 0.3)), h: 12, fill: true });
  return { paper, orientation, elements: els };
}

/** Change paper or orientation, keeping elements in the same place relative to the page. */
export function resizeLayout(l: Layout, paper: Paper, orientation: Orientation): Layout {
  const [W0, H0] = pageSize(l.paper, l.orientation), [W1, H1] = pageSize(paper, orientation);
  const kx = W1 / W0, ky = H1 / H0;
  const keep = new Set<ElKind>(["north", "logo", "ecosync"]); // fixed-size marks: move, don't stretch
  return {
    paper,
    orientation,
    elements: l.elements.map((e) => keep.has(e.kind)
      ? { ...e, // stay the same distance in from the nearest edges
          x: Math.max(0, Math.min(W1 - e.w, e.x + e.w / 2 > W0 / 2 ? W1 - (W0 - e.x) * kx - (e.w - e.w * kx) : e.x * kx)),
          y: Math.max(0, Math.min(H1 - e.h, e.y + e.h / 2 > H0 / 2 ? H1 - (H0 - e.y) * ky - (e.h - e.h * ky) : e.y * ky)) }
      : { ...e, x: e.x * kx, y: e.y * ky, w: e.w * kx, h: e.h * ky }),
  };
}

export const mapEl = (l: Layout) => l.elements.find((e) => e.kind === "map") ?? null;

// --- drawing a layout as a PDF ---------------------------------------------------------

export async function renderLayoutPdf(layout: Layout, c: LayoutContent): Promise<Uint8Array> {
  const doc = await PDFDocument.create();
  doc.setTitle(pdfSafe(c.title));
  doc.setProducer("EcoSync");
  doc.setCreator("EcoSync Platform");
  const [Wmm, Hmm] = pageSize(layout.paper, layout.orientation);
  const page = doc.addPage([Wmm * MM, Hmm * MM]);
  const H = Hmm * MM;
  const font = await doc.embedFont(StandardFonts.Helvetica);
  const bold = await doc.embedFont(StandardFonts.HelveticaBold);
  const imgs = {
    map: c.map ? await embed(doc, c.map.image) : null,
    inset: await embed(doc, c.inset),
    org: await embed(doc, c.orgLogo),
    eco: await embed(doc, c.ecoSyncLogo),
  };
  const map = mapEl(layout);
  const mPerPt = map && c.map ? metresPerPt(map, c.map.metresPerPx) : null;
  const scaleStr = mPerPt ? scaleText(mPerPt / (0.0254 / 72)) : "";

  // the map first, so marks drawn over it sit on top
  const order = [...layout.elements].sort((a, b) => (a.kind === "map" || a.kind === "inset" ? 0 : 1) - (b.kind === "map" || b.kind === "inset" ? 0 : 1));
  for (const el of order) {
    const box = { x: el.x * MM, y: H - (el.y + el.h) * MM, w: el.w * MM, h: el.h * MM, top: H - el.y * MM };
    if (el.fill && el.kind !== "map") page.drawRectangle({ x: box.x, y: box.y, width: box.w, height: box.h, color: rgb(1, 1, 1), opacity: 0.88 });
    const draw = DRAW[el.kind];
    draw({ page, el, box, c, font, bold, imgs, mPerPt, scaleStr, paper: layout.paper });
    if (el.frame) page.drawRectangle({ x: box.x, y: box.y, width: box.w, height: box.h, borderColor: INK, borderWidth: el.kind === "map" ? 0.8 : 0.5 });
  }
  return doc.save();
}

interface Ctx {
  page: PDFPage;
  el: LayoutEl;
  box: { x: number; y: number; w: number; h: number; top: number };
  c: LayoutContent;
  font: PDFFont;
  bold: PDFFont;
  imgs: { map: PDFImage | null; inset: PDFImage | null; org: PDFImage | null; eco: PDFImage | null };
  mPerPt: number | null;
  scaleStr: string;
  paper: Paper;
}

/** An image inside a box, keeping its shape. */
function fitImage(page: PDFPage, im: PDFImage, b: Ctx["box"], align: "left" | "center" | "right" = "center") {
  const k = Math.min(b.w / im.width, b.h / im.height);
  const w = im.width * k, h = im.height * k;
  const x = align === "left" ? b.x : align === "right" ? b.x + b.w - w : b.x + (b.w - w) / 2;
  page.drawImage(im, { x, y: b.y + (b.h - h) / 2, width: w, height: h });
}

/** A small capitalised heading with a rule under it; returns the y to carry on from. */
function heading(x: Ctx, text: string, y: number): number {
  if (!text) return y;
  y -= 4.2 * MM;
  x.page.drawText(pdfSafe(text.toUpperCase()), { x: x.box.x, y, size: 7.5, font: x.bold, color: QUIET });
  y -= 1.6 * MM;
  x.page.drawLine({ start: { x: x.box.x, y }, end: { x: x.box.x + x.box.w, y }, thickness: 0.5, color: RULE });
  return y - 1.2 * MM;
}

const pad = (x: Ctx) => (x.el.fill || x.el.frame ? 1.5 * MM : 0);

const DRAW: Record<ElKind, (x: Ctx) => void> = {
  map(x) {
    if (x.imgs.map) x.page.drawImage(x.imgs.map, { x: x.box.x, y: x.box.y, width: x.box.w, height: x.box.h });
    else x.page.drawRectangle({ x: x.box.x, y: x.box.y, width: x.box.w, height: x.box.h, color: rgb(0.93, 0.94, 0.92) });
  },
  inset(x) {
    if (x.imgs.inset) x.page.drawImage(x.imgs.inset, { x: x.box.x, y: x.box.y, width: x.box.w, height: x.box.h });
    else x.page.drawRectangle({ x: x.box.x, y: x.box.y, width: x.box.w, height: x.box.h, color: rgb(0.93, 0.94, 0.92) });
  },
  text(x) {
    const { el, box } = x;
    const f = el.bold ? x.bold : x.font, size = el.size ?? 9, p = pad(x);
    let y = box.top - p;
    if (el.heading) y = heading(x, el.heading, y);
    const lh = size * 1.22;
    const room = Math.floor((y - box.y - p + lh - size) / lh);
    const text = expandText(el.text ?? "", x.c, x.scaleStr, x.paper);
    const lines = wrap(text, f, size, box.w - 2 * p, Math.max(1, room));
    y -= size * 0.85;
    for (const l of lines) {
      const w = f.widthOfTextAtSize(l, size);
      const lx = el.align === "right" ? box.x + box.w - p - w : el.align === "center" ? box.x + (box.w - w) / 2 : box.x + p;
      x.page.drawText(l, { x: lx, y, size, font: f, color: TONE[el.tone ?? "ink"] });
      y -= lh;
    }
  },
  legend(x) {
    const { el, box, page, font, bold } = x, p = pad(x);
    let y = heading(x, el.heading ?? "", box.top - p);
    const rows = x.c.legend, rowH = 4.6 * MM, cx = box.x + p, cw = box.w - 2 * p;
    const room = Math.floor((y - box.y - p) / rowH);
    const shown = rows.length > room ? rows.slice(0, Math.max(0, room - 1)) : rows;
    for (const r of shown) {
      y -= rowH;
      const sw = 4 * MM, mid = y + 1.1 * MM, col = hex(r.colour);
      if (r.shape === "point") page.drawCircle({ x: cx + sw / 2, y: mid, size: 1.4 * MM, color: col, borderColor: rgb(0, 0, 0), borderWidth: 0.5 });
      else if (r.shape === "square") page.drawRectangle({ x: cx + sw / 2 - 1.3 * MM, y: mid - 1.3 * MM, width: 2.6 * MM, height: 2.6 * MM, color: col, borderColor: rgb(0, 0, 0), borderWidth: 0.5 });
      else if (r.shape === "triangle" || r.shape === "diamond") {
        // drawSvgPath's y runs down from the given point
        const h = 1.5 * MM, x0 = cx + sw / 2;
        const d = r.shape === "triangle" ? `M 0 ${-h} L ${h} ${h * 0.8} L ${-h} ${h * 0.8} Z` : `M 0 ${-h * 1.15} L ${h * 1.15} 0 L 0 ${h * 1.15} L ${-h * 1.15} 0 Z`;
        page.drawSvgPath(d, { x: x0, y: mid, color: col, borderColor: rgb(0, 0, 0), borderWidth: 0.5 });
      }
      else if (r.shape === "polygon") page.drawRectangle({ x: cx, y: mid - 1.5 * MM, width: sw, height: 3 * MM, color: col, opacity: 0.45, borderColor: col, borderWidth: 1 });
      else page.drawLine({ start: { x: cx, y: mid }, end: { x: cx + sw, y: mid }, thickness: 1.6, color: col, dashArray: r.shape === "track" ? [2, 1.5] : undefined });
      const count = el.counts !== false && r.count != null ? r.count.toLocaleString("en-AU") : "";
      const cwid = count ? font.widthOfTextAtSize(count, 7.5) + 2 * MM : 0;
      const name = fit(r.label, bold, 8, cw - sw - 2 * MM - cwid);
      page.drawText(name, { x: cx + sw + 2 * MM, y: y + 0.3 * MM, size: 8, font: bold, color: INK });
      if (r.detail) {
        const dx = cx + sw + 2 * MM + bold.widthOfTextAtSize(name, 8) + 1.5 * MM;
        const room2 = cx + cw - cwid - dx;
        if (room2 > 6 * MM) page.drawText(fit(r.detail, font, 7.5, room2), { x: dx, y: y + 0.3 * MM, size: 7.5, font, color: QUIET });
      }
      if (count) page.drawText(count, { x: cx + cw - font.widthOfTextAtSize(count, 7.5), y: y + 0.3 * MM, size: 7.5, font, color: QUIET });
    }
    if (shown.length < rows.length) page.drawText(`+ ${rows.length - shown.length} more`, { x: cx, y: y - 4.2 * MM, size: 7.5, font, color: QUIET });
  },
  summary(x) {
    const { el, box, page, font, bold } = x, p = pad(x);
    let y = heading(x, el.heading ?? "", box.top - p);
    for (const [k, v] of x.c.summary) {
      if (y - 4.2 * MM < box.y + p - 1) break;
      y -= 4.2 * MM;
      page.drawText(fit(k, font, 8.5, (box.w - 2 * p) * 0.55), { x: box.x + p, y, size: 8.5, font, color: QUIET });
      const vt = fit(v, bold, 9.5, (box.w - 2 * p) * 0.45);
      page.drawText(vt, { x: box.x + box.w - p - bold.widthOfTextAtSize(vt, 9.5), y, size: 9.5, font: bold, color: INK });
    }
  },
  jobs(x) {
    const { el, box, page, font } = x, p = pad(x);
    let y = heading(x, el.heading ?? "", box.top - p);
    for (const j of x.c.jobs) {
      const lines = wrap(j, font, 7.5, box.w - 2 * p, 2);
      if (y - lines.length * 3.4 * MM < box.y + p - 1) break;
      for (const l of lines) { y -= 3.4 * MM; page.drawText(l, { x: box.x + p, y, size: 7.5, font, color: INK }); }
      y -= 0.6 * MM;
    }
  },
  scalebar(x) {
    const { box, page, font } = x;
    if (!x.mPerPt) return;
    const len = niceLength(x.mPerPt * (box.w - 14 * MM) * 0.98);
    const barW = len / x.mPerPt, sx = box.x + 2.5 * MM, sy = box.y + 3.4 * MM, seg = barW / 4, bh = 1.6 * MM;
    for (let i = 0; i < 4; i++) page.drawRectangle({ x: sx + i * seg, y: sy, width: seg, height: bh, color: i % 2 ? rgb(1, 1, 1) : INK, borderColor: INK, borderWidth: 0.5 });
    const tick = (v: number, at: number) => {
      const t = v === 0 ? "0" : fmtDistance(v);
      page.drawText(t, { x: at - font.widthOfTextAtSize(t, 6.5) / 2, y: sy + bh + 1.2 * MM, size: 6.5, font, color: INK });
    };
    tick(0, sx); tick(len / 2, sx + barW / 2); tick(len, sx + barW);
    page.drawText(`Scale ${x.scaleStr} at ${x.paper}`, { x: sx, y: sy - 2.6 * MM, size: 6.5, font, color: QUIET });
  },
  north(x) {
    const { box, page, bold } = x;
    const na = Math.min(box.w * 0.55, box.h * 0.32), nx = box.x + box.w / 2, ny = box.y + box.h * 0.12;
    page.drawSvgPath(`M 0 ${-na} L ${na * 0.45} ${na * 0.55} L 0 ${na * 0.2} Z`, { x: nx, y: ny + na, color: INK });
    page.drawSvgPath(`M 0 ${-na} L ${-na * 0.45} ${na * 0.55} L 0 ${na * 0.2} Z`, { x: nx, y: ny + na, color: rgb(1, 1, 1), borderColor: INK, borderWidth: 0.6 });
    const s = Math.max(6, Math.min(12, na / MM * 1.6));
    page.drawText("N", { x: nx - bold.widthOfTextAtSize("N", s) / 2, y: ny + 2 * na + 1.4 * MM, size: s, font: bold, color: INK });
  },
  logo(x) {
    if (x.imgs.org) fitImage(x.page, x.imgs.org, x.box, x.el.align ?? "left");
  },
  ecosync(x) {
    const { box, page, font, bold } = x;
    const s = Math.max(8, Math.min(16, box.h / MM * 0.85));
    const label = "EcoSync", lw = bold.widthOfTextAtSize(label, s);
    const ex = box.x + box.w, mid = box.y + box.h / 2;
    page.drawText(label, { x: ex - lw, y: mid - s * 0.45, size: s, font: bold, color: INK });
    page.drawText("Data from", { x: ex - lw, y: mid + s * 0.55, size: s * 0.54, font, color: QUIET });
    const ih = Math.min(box.h * 0.8, s * 2.2);
    if (x.imgs.eco) fitImage(page, x.imgs.eco, { ...box, x: ex - lw - ih - 1.5 * MM, w: ih, y: mid - ih / 2, h: ih });
  },
  line(x) {
    const { el, box, page } = x;
    const vertical = el.h > el.w;
    page.drawLine({
      start: { x: box.x, y: box.top },
      end: vertical ? { x: box.x, y: box.top - el.h * MM } : { x: box.x + el.w * MM, y: box.top },
      thickness: el.thickness ?? 0.8,
      color: TONE[el.colour ?? "ink"],
    });
  },
};

/** Line elements have no area to grab; this gives them one, in mm. */
export const hitBox = (e: LayoutEl) => (e.kind === "line" ? { x: e.x - 1, y: e.y - 1, w: Math.max(e.w, 0) + 2, h: Math.max(e.h, 0) + 2 } : e);

export const KIND_NAMES: Record<ElKind, string> = {
  map: "Map", inset: "Locator map", text: "Text", legend: "Legend", scalebar: "Scale bar", north: "North arrow",
  logo: "Logo", ecosync: "EcoSync mark", summary: "Work summary", jobs: "Job details", line: "Line",
};

/** A new element of a kind, sized sensibly and placed near the middle of the page. */
export function newElement(kind: ElKind, l: Layout): LayoutEl {
  const [W, H] = pageSize(l.paper, l.orientation);
  const size: Record<ElKind, [number, number]> = {
    map: [120, 90], inset: [45, 35], text: [70, 10], legend: [60, 40], scalebar: [55, 12], north: [9, 16.5],
    logo: [30, 15], ecosync: [38, 14], summary: [60, 25], jobs: [60, 15], line: [60, 0],
  };
  const [w, h] = size[kind];
  const base: LayoutEl = { id: uid(), kind, x: Math.round((W - w) / 2), y: Math.round((H - h) / 2), w, h };
  if (kind === "text") Object.assign(base, { text: "Text", size: 10, tone: "ink" });
  if (kind === "legend") Object.assign(base, { heading: "Legend", counts: true });
  if (kind === "summary") Object.assign(base, { heading: "Work shown" });
  if (kind === "jobs") Object.assign(base, { heading: "Job" });
  if (kind === "inset") Object.assign(base, { frame: true, zoomOut: 4 });
  if (kind === "north" || kind === "scalebar") base.fill = true;
  if (kind === "line") Object.assign(base, { thickness: 0.8, colour: "ink" });
  if (kind === "map") Object.assign(base, { frame: true, scale: null });
  return base;
}

// --- views -------------------------------------------------------------------------

const mercY = (lat: number) => Math.log(Math.tan(Math.PI / 4 + (lat * Math.PI) / 360));
const latOfMercY = (y: number) => (360 / Math.PI) * Math.atan(Math.exp(y)) - 90;

/** Centre and zoom (MapLibre, 512-pixel tiles) that fit a box into a frame of wPx x hPx CSS pixels. */
export function viewForBounds(b: [number, number, number, number], wPx: number, hPx: number): { center: [number, number]; zoom: number } {
  const [w, s, e, n] = b;
  const dx = Math.max((e - w) / 360, 1e-9);
  const y1 = mercY(Math.max(-85, Math.min(85, s))), y2 = mercY(Math.max(-85, Math.min(85, n)));
  const dy = Math.max(Math.abs(y2 - y1) / (2 * Math.PI), 1e-9);
  const zoom = Math.log2(Math.min(wPx / (dx * 512), hPx / (dy * 512)));
  return { center: [(w + e) / 2, latOfMercY((y1 + y2) / 2)], zoom: Math.min(20, Math.max(1, zoom)) };
}

/** Snap a value to the nearest of some guides (within `tol`), else to a grid step. */
export function snapValue(v: number, guides: number[], tol = 1.5, grid = 0.5): number {
  let best = v, d = tol;
  for (const g of guides) if (Math.abs(g - v) < d) { d = Math.abs(g - v); best = g; }
  return best !== v ? best : Math.round(v / grid) * grid;
}
