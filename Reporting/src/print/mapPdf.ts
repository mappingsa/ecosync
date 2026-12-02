// The quick one-page PDF map (Map tab "Print" and client maps): the standard
// layout from layout.ts, filled in. The layout designer uses the same drawing.

import type { ImageBytes } from "../report/pdf";
import { defaultLayout, elPx, mapEl, renderLayoutPdf, type LegendRow, type Paper } from "./layout";

export { fmtDistance, niceLength, scaleText } from "./layout";
export type PaperSize = Extract<Paper, "A4" | "A3">;
export type MapLegendRow = LegendRow;

export interface MapPdfInput {
  paper: PaperSize;
  title: string;
  subtitle: string; // organisation · dates
  map: ImageBytes; // drawn at framePx(...) for this paper
  metresPerPx: number; // ground metres per CSS pixel of the map image
  orgLogo: ImageBytes | null;
  orgLogoAspect?: number | null;
  ecoSyncLogo: ImageBytes | null;
  legend: MapLegendRow[];
  summary: [string, string][];
  jobs: string[];
  note?: string | null;
  disclaimer: string;
  compiled: string;
  ref: string;
  purpose: string;
  credits: string; // "Imagery: Esri World Imagery"
  org: string;
  date: string;
}

const amounts = (p: Pick<MapPdfInput, "legend" | "summary" | "jobs" | "note" | "orgLogoAspect"> & { disclaimer?: string | null }) => ({
  legend: p.legend.length, summary: p.summary.length, jobs: p.jobs.length, note: p.note, logoAspect: p.orgLogoAspect ?? null, disclaimer: p.disclaimer,
});

/** The standard layout for this content. */
export const quickLayout = (paper: PaperSize, p: Parameters<typeof amounts>[0]) => defaultLayout(paper, "landscape", amounts(p));

/** The map frame of the standard landscape layout, in mm. */
export function mapFrame(paper: PaperSize) {
  const m = mapEl(defaultLayout(paper, "landscape", { legend: 0, summary: 0, jobs: 0, note: null }))!;
  return { x: m.x, y: m.y, w: m.w, h: m.h };
}
/** CSS pixels for the off-screen map so it has the frame's shape (96 per inch, like the screen). */
export const framePx = (paper: PaperSize) => elPx(mapFrame(paper));

export function buildMapPdf(p: MapPdfInput): Promise<Uint8Array> {
  return renderLayoutPdf(quickLayout(p.paper, p), {
    title: p.title, subtitle: p.subtitle, org: p.org, date: p.date, credits: p.credits, note: p.note, disclaimer: p.disclaimer, compiled: p.compiled, ref: p.ref, purpose: p.purpose,
    map: { image: p.map, metresPerPx: p.metresPerPx }, inset: null,
    orgLogo: p.orgLogo, ecoSyncLogo: p.ecoSyncLogo, legend: p.legend, summary: p.summary, jobs: p.jobs,
  });
}
