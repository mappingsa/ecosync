import { test } from "node:test";
import assert from "node:assert/strict";
import { buildIndex, snap, splitLine, type Pt } from "./snap";

// a flat test "screen": 1 degree = 10,000 px
const project = (p: Pt): Pt => [p[0] * 10000, -p[1] * 10000];
const box = (p: Pt, tol: number): [number, number, number, number] => [p[0] - tol / 10000, p[1] - tol / 10000, p[0] + tol / 10000, p[1] + tol / 10000];

const square = { type: "Polygon" as const, coordinates: [[[0, 0], [0.01, 0], [0.01, 0.01], [0, 0.01], [0, 0]]] as [number, number][][] };
const pt = { type: "Point" as const, coordinates: [0.02, 0.02] as [number, number] };

test("index: corners once (closing corner not repeated), every edge", () => {
  const i = buildIndex([square, pt]);
  assert.equal(i.verts.length / 2, 5); // 4 corners + the point
  assert.equal(i.segs.length / 4, 4);
});

test("snaps to a corner first, else an edge, else nothing", () => {
  const i = buildIndex([square, pt]);
  const near = (p: Pt) => snap(p, i, project, 12, box(p, 12));
  assert.deepEqual(near([0.0101, 0.0099]), { pt: [0.01, 0.01], kind: "vertex" });   // 1.4 px from a corner
  const e = near([0.005, 0.0008])!;                                                // 8 px above the bottom edge
  assert.equal(e.kind, "edge");
  assert.ok(Math.abs(e.pt[0] - 0.005) < 1e-12 && e.pt[1] === 0);
  assert.equal(near([0.005, 0.005]), null);                                       // middle of the square: 50 px from anything
  assert.deepEqual(near([0.0201, 0.02]), { pt: [0.02, 0.02], kind: "vertex" });
});

test("a corner 10 px away beats an edge 2 px away", () => {
  const i = buildIndex([square]);
  const p: Pt = [0.001, 0.0002]; // 2 px off the bottom edge, 10.2 px from the corner at 0,0
  assert.equal(snap(p, i, project, 12, box(p, 12))!.kind, "vertex");
});

test("the corner being dragged doesn't snap to itself or its own edges", () => {
  const i = buildIndex([square]);
  const p: Pt = [0.0001, 0.0001];
  assert.equal(snap(p, i, project, 12, box(p, 12), [0, 0]), null);
});

test("split a line in the middle of a segment", () => {
  const line = { type: "LineString" as const, coordinates: [[0, 0], [0.01, 0], [0.02, 0]] as [number, number][] };
  const [a, b] = splitLine(line, [0.015, 0.0001])!;
  assert.deepEqual(a, { type: "LineString", coordinates: [[0, 0], [0.01, 0], [0.015, 0]] });
  assert.deepEqual(b, { type: "LineString", coordinates: [[0.015, 0], [0.02, 0]] });
});

test("split exactly at a corner doesn't leave a zero-length piece", () => {
  const line = { type: "LineString" as const, coordinates: [[0, 0], [0.01, 0], [0.02, 0]] as [number, number][] };
  const [a, b] = splitLine(line, [0.01, 0])!;
  assert.deepEqual(a, { type: "LineString", coordinates: [[0, 0], [0.01, 0]] });
  assert.deepEqual(b, { type: "LineString", coordinates: [[0.01, 0], [0.02, 0]] });
});

test("split a multi-part line: earlier parts stay with the first half", () => {
  const ml = { type: "MultiLineString" as const, coordinates: [[[0, 0], [0.01, 0]], [[0, 1], [0.02, 1]], [[0, 2], [0.01, 2]]] as [number, number][][] };
  const [a, b] = splitLine(ml, [0.01, 1])!;
  assert.deepEqual(a, { type: "MultiLineString", coordinates: [[[0, 0], [0.01, 0]], [[0, 1], [0.01, 1]]] });
  assert.deepEqual(b, { type: "MultiLineString", coordinates: [[[0.01, 1], [0.02, 1]], [[0, 2], [0.01, 2]]] });
});

test("no split at the very ends", () => {
  const line = { type: "LineString" as const, coordinates: [[0, 0], [0.01, 0]] as [number, number][] };
  assert.equal(splitLine(line, [0, 0]), null);
  assert.equal(splitLine(line, [0.0105, 0]), null);
  assert.equal(splitLine({ type: "Point", coordinates: [0, 0] }, [0, 0]), null);
});
