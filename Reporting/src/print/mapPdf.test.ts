import { test } from "node:test";
import assert from "node:assert/strict";
import { PDFDocument } from "pdf-lib";
import { buildMapPdf, fmtDistance, framePx, mapFrame, niceLength, scaleText } from "./mapPdf";

test("scale bar lengths are 1, 2 or 5 x 10^n", () => {
  assert.equal(niceLength(37), 20);
  assert.equal(niceLength(55), 50);
  assert.equal(niceLength(180), 100);
  assert.equal(niceLength(2600), 2000);
  assert.equal(fmtDistance(500), "500 m");
  assert.equal(fmtDistance(2000), "2 km");
  assert.equal(fmtDistance(2500), "2.5 km");
});

test("scale wording is rounded the way people write it", () => {
  assert.equal(scaleText(2487), "1:2,500");
  assert.equal(scaleText(14968), "1:15,000");
  assert.equal(scaleText(812), "1:810");
  assert.equal(scaleText(251234), "1:251,000");
});

test("the map frame fits the page and the off-screen map has the same shape", () => {
  for (const paper of ["A4", "A3"] as const) {
    const f = mapFrame(paper), px = framePx(paper);
    assert.ok(f.x + f.w < (paper === "A4" ? 297 : 420));
    assert.ok(f.y + f.h < (paper === "A4" ? 210 : 297));
    assert.ok(Math.abs(px.w / px.h - f.w / f.h) < 0.01);
  }
});

test("a one-page landscape PDF, with long text and a long legend handled", async () => {
  // 1x1 white PNG
  const png = Uint8Array.from(Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8/x8AAwMCAO+ip1sAAAAASUVORK5CYII=", "base64"));
  for (const paper of ["A4", "A3"] as const) {
    const bytes = await buildMapPdf({
      paper, title: "Boxthorn control, Lot 4 Sturt Highway, Berri - a very long title that will not fit on one line at all",
      subtitle: "FieldPoint Environmental · 1 Nov 2026 onwards", map: { bytes: png, type: "png" }, metresPerPx: 0.5,
      orgLogo: { bytes: png, type: "png" }, ecoSyncLogo: null,
      legend: Array.from({ length: 60 }, (_, i) => ({ label: `Species ${i}`, detail: "Spot Spray", colour: "#E53935", shape: "point" as const, count: i })),
      summary: [["Points treated", "1,234"], ["Area treated", "52.4 ha"]], jobs: ["EP-C489.5 · Boxthorn control"], note: "Follow-up spray booked.\nSecond line — with a dash and “quotes”.",
      credits: "Imagery: Esri World Imagery", org: "FieldPoint Environmental", date: "23 Nov 2026", disclaimer: "Disclaimer: indicative only.", compiled: "22 November 2026", ref: "2026-014", purpose: "Record of weed control treatment",
    });
    const doc = await PDFDocument.load(bytes);
    assert.equal(doc.getPageCount(), 1);
    const { width, height } = doc.getPage(0).getSize();
    assert.ok(width > height);
  }
});

test("layouts: scale and zoom agree, a box fits its frame, snapping", async () => {
  const { zoomForScale, scaleForZoom, viewForBounds, snapValue, defaultLayout, resizeLayout, pageSize } = await import("./layout");
  const z = zoomForScale(2500, -34.3);
  assert.ok(Math.abs(scaleForZoom(z, -34.3) - 2500) < 0.01);
  // a 1 km x 1 km box near Berri fills a square frame
  const lat = -34.29, dLat = 1000 / 111320, dLng = 1000 / (111320 * Math.cos((lat * Math.PI) / 180));
  const v = viewForBounds([140.6 - dLng / 2, lat - dLat / 2, 140.6 + dLng / 2, lat + dLat / 2], 600, 600);
  const metresPerPx = (78271.51696 * Math.cos((v.center[1] * Math.PI) / 180)) / 2 ** v.zoom;
  assert.ok(Math.abs(metresPerPx * 600 - 1000) < 5, String(metresPerPx * 600));
  assert.ok(Math.abs(v.center[1] - lat) < 1e-6);
  assert.equal(snapValue(10.6, [10]), 10);
  assert.equal(snapValue(13.3, [10]), 13.5);
  // every element of the standard layouts sits on the page, in all sizes
  for (const paper of ["A4", "A3", "A2"] as const) for (const o of ["landscape", "portrait"] as const) {
    const l = defaultLayout(paper, o, { legend: 8, summary: 3, jobs: 2, note: "Follow-up booked", logoAspect: 1 });
    const [W, H] = pageSize(paper, o);
    for (const e of l.elements) assert.ok(e.x >= 0 && e.y >= 0 && e.x + e.w <= W + 0.01 && e.y + e.h <= H + 0.01, `${paper} ${o} ${e.kind}`);
    const r = resizeLayout(l, "A4", o === "landscape" ? "portrait" : "landscape");
    const [W2, H2] = pageSize("A4", r.orientation);
    for (const e of r.elements) assert.ok(e.x >= -0.01 && e.x + e.w <= W2 + 0.5 && e.y + e.h <= H2 + 0.5, `resized ${e.kind}`);
  }
});

test("site symbols in the legend: squares, triangles and diamonds", async () => {
  const png = Uint8Array.from(Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8/x8AAwMCAO+ip1sAAAAASUVORK5CYII=", "base64"));
  const bytes = await buildMapPdf({
    paper: "A4", title: "Mosquito Sites - Renmark Paringa Council", subtitle: "FieldPoint Environmental", map: { bytes: png, type: "png" }, metresPerPx: 0.5,
    orgLogo: null, ecoSyncLogo: null,
    legend: [
      { label: "High", detail: "Risk · Mosquito Sites", colour: "#EF5350", shape: "point", count: 20 },
      { label: "Adult trap", detail: "Type", colour: "#FFA726", shape: "square", count: 8 },
      { label: "Bait", detail: "Type", colour: "#AB47BC", shape: "triangle", count: 2 },
      { label: "Pump", detail: "Type", colour: "#26A69A", shape: "diamond", count: 1 },
    ],
    summary: [["Mosquito Sites", "203 sites"]], jobs: [],
  } as any);
  if (process.env.KEEP_PDF) (await import("node:fs")).writeFileSync(process.env.KEEP_PDF, bytes);
  assert.equal((await PDFDocument.load(bytes)).getPageCount(), 1);
});
