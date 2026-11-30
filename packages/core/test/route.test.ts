// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Jonas Blixt <jonas@blxt.se>

import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import Ajv from "ajv";
import { ancestors } from "../src/model/doc-index";
import {
  UfsmFormatError,
  checkV1,
  indexV1,
  loadModel,
  parseV1,
  serializeV1,
  type Side,
  type UfsmDocument,
} from "../src";
import {
  attachPoint,
  autoSides,
  edgeGeometry,
  followOffset,
  followPolyline,
  labelAnchor,
  routeInfo,
  sRoute,
  transitionLabelBox,
  vertexBox,
  type Box,
  type Pt,
} from "../src/diagram";
import { rng } from "./random-model";

const ZERO: Pt = { x: 0, y: 0 };

const repoRoot = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "..");
const SIDES: Side[] = ["left", "right", "top", "bottom"];
const normal = (s: Side): Pt =>
  s === "left" ? { x: -1, y: 0 } : s === "right" ? { x: 1, y: 0 } : s === "top" ? { x: 0, y: -1 } : { x: 0, y: 1 };
const dir = (a: Pt, b: Pt): Pt => ({ x: Math.sign(b.x - a.x), y: Math.sign(b.y - a.y) });

/** The properties every S route must have; returns a description of the first violation. */
function violation(points: Pt[], p: Pt, sp: Side, q: Pt, sq: Side): string | undefined {
  if (points.length < 2) return "fewer than 2 points";
  const first = points[0]!,
    last = points[points.length - 1]!;
  if (Math.hypot(first.x - p.x, first.y - p.y) > 1e-9) return "does not start at p";
  if (Math.hypot(last.x - q.x, last.y - q.y) > 1e-9) return "does not end at q";
  for (let i = 1; i < points.length; i++) {
    const a = points[i - 1]!,
      b = points[i]!;
    if (a.x !== b.x && a.y !== b.y) return `segment ${i} is diagonal`;
    if (a.x === b.x && a.y === b.y) return `segment ${i} has no length`;
    if (i >= 2) {
      const d0 = dir(points[i - 2]!, a),
        d1 = dir(a, b);
      if (d0.x === -d1.x && d0.y === -d1.y) return `segment ${i} folds back`;
    }
  }
  const out = dir(points[0]!, points[1]!),
    n = normal(sp);
  if (out.x !== n.x || out.y !== n.y) return `leaves ${sp} side in direction ${JSON.stringify(out)}`;
  const inn = dir(points[points.length - 2]!, last),
    m = normal(sq);
  if (inn.x !== -m.x || inn.y !== -m.y) return `enters ${sq} side in direction ${JSON.stringify(inn)}`;
  return undefined;
}

function sidePoint(b: Box, s: Side, f: number): Pt {
  switch (s) {
    case "left":
      return { x: b.x, y: b.y + f * b.h };
    case "right":
      return { x: b.x + b.w, y: b.y + f * b.h };
    case "top":
      return { x: b.x + f * b.w, y: b.y };
    case "bottom":
      return { x: b.x + f * b.w, y: b.y + b.h };
  }
}

describe("S routes (geometry)", () => {
  it("are orthogonal, start and end on their sides, leave outward and enter inward, for every side pair", () => {
    const r = rng(42);
    let n = 0;
    for (let k = 0; k < 400; k++) {
      const a: Box = {
        x: Math.round(r() * 800),
        y: Math.round(r() * 600),
        w: 40 + Math.round(r() * 200),
        h: 30 + Math.round(r() * 150),
      };
      const b: Box = {
        x: Math.round(r() * 800),
        y: Math.round(r() * 600),
        w: 40 + Math.round(r() * 200),
        h: 30 + Math.round(r() * 150),
      };
      for (const sp of SIDES)
        for (const sq of SIDES) {
          const p = sidePoint(a, sp, 0.1 + 0.8 * r()),
            q = sidePoint(b, sq, 0.1 + 0.8 * r());
          for (const stagger of [0, -14, 14]) {
            const route = sRoute(p, sp, q, sq, undefined, stagger);
            const bad = violation(route.points, p, sp, q, sq);
            assert.equal(bad, undefined, `${bad}: ${JSON.stringify({ p, sp, q, sq, stagger, points: route.points })}`);
            n++;
          }
        }
    }
    assert.ok(n > 10000);
  });

  it("give the expected shapes: straight, S, L, U and detour", () => {
    const shape = (p: Pt, sp: Side, q: Pt, sq: Side) => sRoute(p, sp, q, sq).points.length;
    assert.equal(shape({ x: 0, y: 50 }, "right", { x: 200, y: 50 }, "left"), 2, "aligned facing sides: straight");
    assert.equal(shape({ x: 0, y: 50 }, "right", { x: 200, y: 90 }, "left"), 4, "facing sides: S");
    assert.equal(shape({ x: 0, y: 50 }, "right", { x: 200, y: 120 }, "top"), 3, "perpendicular, ahead and outside: L");
    assert.equal(shape({ x: 0, y: 50 }, "right", { x: 0, y: 150 }, "right"), 4, "same side: U");
    assert.equal(shape({ x: 200, y: 50 }, "right", { x: 0, y: 90 }, "left"), 6, "sides facing away: detour");
    const s = sRoute({ x: 0, y: 50 }, "right", { x: 200, y: 90 }, "left");
    assert.deepEqual(s.jog, { axis: "x", value: 100 }, "the S's jog is centred by default");
  });

  it("use a stored jog on the axis it was set for and ignore it on the other", () => {
    const p = { x: 0, y: 50 },
      q = { x: 200, y: 90 };
    const set = sRoute(p, "right", q, "left", { x: 60 });
    assert.deepEqual(
      set.points.map((pt) => pt.x),
      [0, 60, 60, 200],
    );
    const wrongAxis = sRoute(p, "right", q, "left", { y: 300 });
    assert.deepEqual(
      wrongAxis.points.map((pt) => pt.x),
      [0, 100, 100, 200],
    );
    const detour = sRoute({ x: 200, y: 50 }, "right", { x: 0, y: 90 }, "left", { y: 300 });
    assert.equal(detour.jog?.axis, "y");
    assert.ok(
      detour.points.some((pt) => pt.y === 300),
      "a detour's crossing segment follows a y jog",
    );
  });

  it("pick sides from where the boxes are", () => {
    const a: Box = { x: 0, y: 0, w: 100, h: 60 };
    assert.deepEqual(autoSides(a, { x: 300, y: 20, w: 100, h: 60 }), ["right", "left"]);
    assert.deepEqual(autoSides(a, { x: -300, y: 20, w: 100, h: 60 }), ["left", "right"]);
    assert.deepEqual(autoSides(a, { x: 10, y: 300, w: 100, h: 60 }), ["bottom", "top"]);
    assert.deepEqual(autoSides(a, { x: 10, y: -300, w: 100, h: 60 }), ["top", "bottom"]);
    assert.deepEqual(autoSides(a, { x: 10, y: 10, w: 40, h: 20 }), ["right", "right"], "nested: a U on the right");
  });

  it("hang labels above their first long horizontal segment", () => {
    const pts = sRoute({ x: 0, y: 50 }, "right", { x: 200, y: 90 }, "left").points;
    assert.deepEqual(labelAnchor(pts).anchor, { x: 0, y: 50 });
    const vertical = sRoute({ x: 50, y: 0 }, "bottom", { x: 50, y: 200 }, "top").points;
    assert.deepEqual(labelAnchor(vertical), { anchor: { x: 50, y: 100 }, horizontal: false, length: 0 });
  });

  it("let free routes follow their ends", () => {
    const pts: Pt[] = [
      { x: 0, y: 0 },
      { x: 100, y: 0 },
      { x: 100, y: 100 },
    ];
    assert.deepEqual(
      followPolyline(pts, { x: 10, y: 5 }, { x: 10, y: 5 }),
      pts.map((p) => ({ x: p.x + 10, y: p.y + 5 })),
      "same move: translation",
    );
    const moved = followPolyline(pts, { x: 0, y: 0 }, { x: 0, y: 40 });
    assert.deepEqual(moved[0], { x: 0, y: 0 });
    assert.deepEqual(moved[2], { x: 100, y: 140 });
    assert.deepEqual(moved[1], { x: 100, y: 0 }, "one end moved: the bend point stays, only the last segment changes");
    const both = followPolyline(pts, { x: 10, y: 0 }, { x: 0, y: 40 });
    assert.deepEqual(
      both,
      [
        { x: 10, y: 0 },
        { x: 100, y: 0 },
        { x: 100, y: 140 },
      ],
      "both ends moved differently: the bend point still stays",
    );
  });

  it("move a label next to a free route only with the segment it is on", () => {
    const pts: Pt[] = [
      { x: 0, y: 0 },
      { x: 100, y: 0 },
      { x: 100, y: 100 },
      { x: 200, y: 100 },
    ];
    const de = { x: 0, y: 40 };
    assert.deepEqual(followOffset(pts, { x: 105, y: 50 }, ZERO, de), ZERO, "between two bend points: stays");
    assert.deepEqual(
      followOffset(pts, { x: 150, y: 95 }, ZERO, de),
      { x: 0, y: 20 },
      "half way along the last segment: half the end's move",
    );
    assert.deepEqual(
      followOffset(pts, { x: 50, y: -5 }, { x: 10, y: 10 }, { x: 10, y: 10 }),
      { x: 10, y: 10 },
      "a route moved as a whole",
    );
    assert.deepEqual(
      followOffset(
        [
          { x: 0, y: 0 },
          { x: 100, y: 0 },
        ],
        { x: 25, y: -5 },
        ZERO,
        { x: 0, y: 40 },
      ),
      { x: 0, y: 10 },
      "no bend points: blended along the line",
    );
  });
});

/** Two states side by side with transitions between them, as S routes. */
function sDoc(): UfsmDocument {
  return parseV1(
    JSON.stringify({
      format: "ufsm",
      version: 1,
      name: "s",
      declarations: {
        events: [
          { id: "ev1", name: "e1" },
          { id: "ev2", name: "e2" },
        ],
        signals: [],
        actions: [],
        guards: [],
      },
      machine: {
        root: {
          id: "r0",
          states: [
            { id: "s1", kind: "initial" },
            { id: "s2", kind: "state", name: "A" },
            { id: "s3", kind: "state", name: "B" },
            { id: "s4", kind: "state", name: "C" },
          ],
        },
        transitions: [
          { id: "t1", from: "s1", to: "s2" },
          { id: "t2", from: "s2", to: "s3", on: "ev1" },
          { id: "t3", from: "s2", to: "s3", on: "ev2" },
          { id: "t4", from: "s2", to: "s4", on: "ev1" },
          { id: "t5", from: "s3", to: "s2", on: "ev2" },
        ],
      },
      diagram: {
        paper: "A4",
        states: {
          s1: { x: 40, y: 140, w: 20, h: 20 },
          s2: { x: 100, y: 100, w: 160, h: 120 },
          s3: { x: 500, y: 60, w: 160, h: 120 },
          s4: { x: 500, y: 400, w: 160, h: 120 },
        },
        regions: {},
        transitions: {
          t1: { route: "s" },
          t2: { route: "s" },
          t3: { route: "s", jog: { x: 300 }, label: { x: 4, y: -40, w: 200 } },
          t4: { route: "s", from: { side: "bottom", offset: 80 } },
          t5: { route: "s" },
        },
      },
    }),
  );
}

describe("S routes in documents", () => {
  it("round-trip through the reader and the canonical writer, and the schema accepts them", () => {
    const text = serializeV1(sDoc());
    assert.equal(serializeV1(parseV1(text)), text);
    assert.match(text, /"t3": \{ "route": "s", "jog": \{ "x": 300 \}, "label": \{ "x": 4, "y": -40, "w": 200 \} \}/);
    assert.match(text, /"t4": \{ "route": "s", "from": \{ "side": "bottom", "offset": 80 \} \}/);
    const schema = JSON.parse(readFileSync(join(repoRoot, "packages/core/schema/ufsm-v1.schema.json"), "utf8"));
    const validate = new Ajv({ allErrors: true, strict: false } as ConstructorParameters<typeof Ajv>[0]).compile(
      schema,
    );
    assert.ok(validate(JSON.parse(text)), JSON.stringify(validate.errors));
    const bad = JSON.parse(text);
    bad.diagram.transitions.t2.via = [[1, 2]];
    assert.ok(!validate(bad), "the schema rejects bend points on an S route");
    assert.throws(
      () => parseV1(JSON.stringify(bad)),
      (e: unknown) => e instanceof UfsmFormatError && /bend points belong to free routes/.test(e.message),
    );
    const badJog = JSON.parse(text);
    badJog.diagram.transitions.t3.jog = { x: 1, y: 2 };
    assert.throws(() => parseV1(JSON.stringify(badJog)), /exactly one of x or y/);
    const freeJog = JSON.parse(text);
    freeJog.diagram.transitions.t2 = {
      from: { side: "right", offset: 10 },
      to: { side: "left", offset: 10 },
      jog: { x: 3 },
    };
    assert.throws(() => parseV1(JSON.stringify(freeJog)), /a jog belongs to S routes/);
    const explicitFree = JSON.parse(text);
    explicitFree.diagram.transitions.t2 = {
      route: "free",
      from: { side: "right", offset: 10 },
      to: { side: "left", offset: 10 },
    };
    assert.doesNotMatch(
      serializeV1(parseV1(JSON.stringify(explicitFree))),
      /"route": "free"/,
      "free is the default and not written",
    );
  });

  it("resolve automatic ends: facing sides, spread along the side without crossing, staggered parallel jogs", () => {
    const index = indexV1(sDoc());
    const t2 = routeInfo(index, "t2")!,
      t3 = routeInfo(index, "t3")!,
      t5 = routeInfo(index, "t5")!;
    assert.deepEqual([t2.from.side, t2.to.side], ["right", "left"]);
    assert.equal(t2.fromPinned || t2.toPinned, false);
    // A's right side holds the ends of t2, t3 and t5 (t4 leaves from the pinned bottom side): three distinct offsets
    const offsets = [t2.from.offset, t3.from.offset, t5.to.offset];
    assert.equal(new Set(offsets).size, 3, JSON.stringify(offsets));
    assert.deepEqual(routeInfo(index, "t4")!.from, { side: "bottom", offset: 80 });
    assert.ok(routeInfo(index, "t4")!.fromPinned);
    assert.equal(routeInfo(index, "t4")!.to.side, "top", "the free end faces the pinned one");
    assert.equal(t3.jog?.value, 300 + 0, "a stored jog is relative to the transition's region (the root sheet here)");
    // A's right side and B's left side carry only routes between A and B: they run straight, side by side
    for (const id of ["t2", "t3", "t5"]) assert.equal(edgeGeometry(index, id)!.points.length, 2, `${id} is straight`);
    assert.equal(new Set(["t2", "t3", "t5"].map((id) => edgeGeometry(index, id)!.points[0]!.y)).size, 3);
    for (const id of ["t1", "t2", "t3", "t4", "t5"]) {
      const t = index.transitions.get(id)!,
        info = routeInfo(index, id)!;
      const g = edgeGeometry(index, id)!;
      const p = attachPoint(index, t.from, info.from),
        q = attachPoint(index, t.to, info.to);
      assert.equal(violation(g.points, p, info.from.side, q, info.to.side), undefined, id);
      assert.ok(g.label, `${id} has a label position`);
    }
    const g3 = edgeGeometry(index, "t3")!;
    assert.deepEqual(g3.label, {
      x: routeInfo(index, "t3")!.labelAnchor.x + 4,
      y: routeInfo(index, "t3")!.labelAnchor.y - 40,
      w: 200,
    });
  });

  it("give parallel U routes distinct lanes (two and three of them; a centred stagger made the outer ones coincide)", () => {
    for (const n of [2, 3]) {
      const doc = sDoc();
      doc.machine.transitions = doc.machine.transitions.filter((t) => t.from !== "s2" || t.to !== "s3");
      for (let k = 0; k < n; k++) {
        doc.machine.transitions.push({ id: `u${k}`, from: "s2", to: "s3", on: "ev1" });
        // both ends pinned on the right side: a U around the right of both boxes
        doc.diagram!.transitions[`u${k}`] = {
          route: "s",
          from: { side: "right", offset: 20 + 30 * k },
          to: { side: "right", offset: 20 + 30 * k },
        };
      }
      const index = indexV1(doc);
      const jogs = Array.from({ length: n }, (_, k) => routeInfo(index, `u${k}`)!.jog!.value);
      assert.equal(new Set(jogs).size, n, `${n} parallel U routes: ${JSON.stringify(jogs)}`);
    }
  });

  it("loop self-transitions around the top-right corner", () => {
    const doc = sDoc();
    doc.machine.transitions.push({ id: "t6", from: "s3", to: "s3", on: "ev1" });
    doc.diagram!.transitions["t6"] = { route: "s" };
    const index = indexV1(doc);
    const info = routeInfo(index, "t6")!;
    assert.deepEqual([info.from.side, info.to.side], ["right", "top"]);
    const b = vertexBox(index, "s3");
    const pts = edgeGeometry(index, "t6")!.points;
    assert.equal(pts.length, 5, JSON.stringify(pts));
    assert.ok(
      pts.every((p) => p.x >= b.x + b.w / 2 && p.y <= b.y + b.h / 2),
      "the loop stays at the top-right corner",
    );
    assert.equal(
      violation(pts, attachPoint(index, "s3", info.from), "right", attachPoint(index, "s3", info.to), "top"),
      undefined,
    );
  });

  it("follow their states: moving a state moves the route, nothing is stored", () => {
    const doc = sDoc();
    const before = edgeGeometry(indexV1(doc), "t2")!.points;
    doc.diagram!.states["s3"]!.y += 40;
    const after = edgeGeometry(indexV1(doc), "t2")!.points;
    // automatic ends between facing sides follow the overlap of the two sides: the route stays straight
    assert.equal(after.length, 2, "still straight");
    assert.equal(after[0]!.x, before[0]!.x, "the start stays on A's side");
    assert.ok(after[0]!.y > before[0]!.y, "and moves down with the overlap");
    doc.diagram!.states["s3"]!.x = 120;
    doc.diagram!.states["s3"]!.y = 500;
    assert.deepEqual(
      [routeInfo(indexV1(doc), "t2")!.from.side, routeInfo(indexV1(doc), "t2")!.to.side],
      ["bottom", "top"],
      "B below A: the sides turn",
    );
  });

  it("lie on the grid between grid-aligned states: ends, jogs, stubs and lanes (new transitions are aligned)", () => {
    const onGrid = (pts: Pt[]): boolean => pts.every((p) => p.x % 10 === 0 && p.y % 10 === 0);
    // the document's own routes: S, the staggered parallel pair, U and the self-loop
    const doc = sDoc();
    doc.machine.transitions.push(
      { id: "t6", from: "s3", to: "s3", on: "ev1" },
      { id: "t7", from: "s4", to: "s4", on: "ev2" },
    );
    doc.diagram!.transitions["t6"] = { route: "s" };
    doc.diagram!.transitions["t7"] = { route: "s" };
    doc.diagram!.states["s4"] = { x: 500, y: 400, w: 170, h: 70 }; // odd middles: 85 and 35
    let index = indexV1(doc);
    for (const id of ["t1", "t2", "t3", "t5", "t6", "t7"])
      assert.ok(onGrid(edgeGeometry(index, id)!.points), `${id} ${JSON.stringify(edgeGeometry(index, id)!.points)}`);
    // random grid-aligned boxes far enough apart for the parallel jogs (14 apart) to find grid lines between the ends;
    // one to three parallel transitions each way
    const rand = rng(7);
    const r = { int: (lo: number, hi: number): number => lo + Math.floor(rand() * (hi - lo + 1)) };
    for (let n = 0; n < 300; n++) {
      const d = sDoc();
      const box = (): { x: number; y: number; w: number; h: number } => ({
        x: 10 * r.int(0, 80),
        y: 10 * r.int(0, 80),
        w: 10 * r.int(8, 25),
        h: 10 * r.int(8, 25),
      }); // room for six ends on a side
      const a = box();
      let b = box();
      while (Math.max(b.x - (a.x + a.w), a.x - (b.x + b.w), b.y - (a.y + a.h), a.y - (b.y + b.h)) < 100) b = box();
      d.diagram!.states["s2"] = a;
      d.diagram!.states["s3"] = b;
      d.machine.transitions = [];
      d.diagram!.transitions = {};
      const k = r.int(1, 3);
      for (let i = 0; i < k; i++) {
        d.machine.transitions.push(
          { id: `t${2 * i + 1}`, from: "s2", to: "s3", on: "ev1" },
          { id: `t${2 * i + 2}`, from: "s3", to: "s2", on: "ev2" },
        );
        d.diagram!.transitions[`t${2 * i + 1}`] = { route: "s" };
        d.diagram!.transitions[`t${2 * i + 2}`] = { route: "s" };
      }
      index = indexV1(d);
      for (const t of d.machine.transitions) {
        const pts = edgeGeometry(index, t.id)!.points;
        assert.ok(onGrid(pts), `${n} ${t.id} ${JSON.stringify([a, b])} ${JSON.stringify(pts)}`);
        const info = routeInfo(index, t.id)!;
        assert.equal(
          violation(
            pts,
            attachPoint(index, t.from, info.from),
            info.from.side,
            attachPoint(index, t.to, info.to),
            info.to.side,
          ),
          undefined,
        );
      }
    }
  });

  it("route every transition of every repository model when converted to S", () => {
    const files = ["examples", "tests/models", "apps/editor/src/fsm"].flatMap((d) =>
      existsSync(join(repoRoot, d))
        ? readdirSync(join(repoRoot, d))
            .filter((f) => f.endsWith(".ufsm"))
            .map((f) => join(repoRoot, d, f))
        : [],
    );
    let n = 0;
    for (const f of files) {
      const doc = loadModel(readFileSync(f, "utf8")).doc;
      for (const id of Object.keys(doc.diagram?.transitions ?? {})) doc.diagram!.transitions[id] = { route: "s" };
      const index = indexV1(doc);
      for (const t of doc.machine.transitions) {
        const info = routeInfo(index, t.id);
        assert.ok(info, `${f} ${t.id}`);
        const g = edgeGeometry(index, t.id)!;
        const p = attachPoint(index, t.from, info.from),
          q = attachPoint(index, t.to, info.to);
        // a route from a composite state into its own contents (or out of them to it) leaves or enters the
        // composite inward
        const inner = (outer: string, v: string): boolean => ancestors(index, v).some((a) => a.id === outer);
        const flip = (s: Side): Side => ({ left: "right", right: "left", top: "bottom", bottom: "top" })[s] as Side;
        const sp = inner(t.from, t.to) ? flip(info.from.side) : info.from.side;
        const sq = inner(t.to, t.from) ? flip(info.to.side) : info.to.side;
        const bad = violation(g.points, p, sp, q, sq);
        assert.equal(bad, undefined, `${f} ${t.id}: ${bad} ${JSON.stringify(g.points)}`);
        void vertexBox;
        n++;
      }
    }
    assert.ok(n > 500, `${n} transitions`);
  });
});

describe("S routes between facing sides (readability)", () => {
  /** Two states and routes between them, every end automatic. */
  function pair(a: Box, b: Box, transitions: [string, string][], labels: Record<string, string> = {}): UfsmDocument {
    return parseV1(
      JSON.stringify({
        format: "ufsm",
        version: 1,
        name: "p",
        declarations: {
          events: Object.entries(labels).map(([, name], i) => ({ id: `ev${i + 1}`, name })),
          signals: [],
          actions: [],
          guards: [],
        },
        machine: {
          root: {
            id: "r0",
            states: [
              { id: "s1", kind: "state", name: "A" },
              { id: "s2", kind: "state", name: "B" },
            ],
          },
          transitions: transitions.map(([from, to], i) => {
            const ev = Object.keys(labels).indexOf(`t${i + 1}`);
            return { id: `t${i + 1}`, from, to, ...(ev >= 0 ? { on: `ev${ev + 1}` } : {}) };
          }),
        },
        diagram: {
          paper: "A4",
          states: { s1: a, s2: b },
          regions: {},
          transitions: Object.fromEntries(transitions.map((_, i) => [`t${i + 1}`, { route: "s" }])),
        },
      }),
    );
  }

  it("a route between states of different heights runs straight where their sides overlap", () => {
    const doc = pair({ x: 100, y: 100, w: 160, h: 80 }, { x: 400, y: 100, w: 160, h: 110 }, [["s1", "s2"]]);
    const pts = edgeGeometry(indexV1(doc), "t1")!.points;
    assert.equal(pts.length, 2, JSON.stringify(pts));
    assert.equal(pts[0]!.y, pts[1]!.y);
  });

  it("a there-and-back pair runs as two straight lines with their labels on the outer sides", () => {
    const horizontal = pair(
      { x: 100, y: 100, w: 160, h: 80 },
      { x: 400, y: 100, w: 160, h: 80 },
      [
        ["s1", "s2"],
        ["s2", "s1"],
      ],
      { t1: "eGo", t2: "eBack" },
    );
    let ix = indexV1(horizontal);
    const [go, back] = ["t1", "t2"].map((id) => edgeGeometry(ix, id)!);
    assert.equal(go!.points.length, 2);
    assert.equal(back!.points.length, 2);
    assert.ok(go!.points[0]!.y < back!.points[0]!.y, "the first one above");
    const [lgo, lback] = ["t1", "t2"].map((id) => transitionLabelBox(ix, ix.transitions.get(id)!)!);
    assert.ok(lgo!.y + lgo!.h <= go!.points[0]!.y, "its label above its line");
    assert.ok(lback!.y >= back!.points[0]!.y, "the other's label below its line");
    const vertical = pair(
      { x: 100, y: 100, w: 160, h: 80 },
      { x: 100, y: 300, w: 160, h: 80 },
      [
        ["s1", "s2"],
        ["s2", "s1"],
      ],
      { t1: "eDown", t2: "eUp" },
    );
    ix = indexV1(vertical);
    const [down, up] = ["t1", "t2"].map((id) => edgeGeometry(ix, id)!);
    assert.ok(down!.points[0]!.x < up!.points[0]!.x, "the first one on the left");
    const [ldown, lup] = ["t1", "t2"].map((id) => transitionLabelBox(ix, ix.transitions.get(id)!)!);
    assert.ok(ldown!.x + ldown!.w <= down!.points[0]!.x, "its label left of its line");
    assert.ok(lup!.x >= up!.points[0]!.x, "the other's label right of its line");
    assert.deepEqual(
      checkV1(vertical).filter((d) => d.code === "label-overlap"),
      [],
    );
  });

  it("three routes between facing sides are straightened only when their labels fit between the lines", () => {
    // the overlap (y 140..180) leaves 10 units between three lines: their labels would cross the lines next to them
    const routes: [string, string][] = [
      ["s1", "s2"],
      ["s1", "s2"],
      ["s2", "s1"],
    ];
    const labels = { t1: "e1", t2: "e2", t3: "e3" };
    const lineOverLabel = (doc: UfsmDocument): string[] => {
      const ix = indexV1(doc);
      const found: string[] = [];
      for (const t of doc.machine.transitions) {
        const box = transitionLabelBox(ix, t)!;
        for (const u of doc.machine.transitions) {
          if (u === t) continue;
          const pts = edgeGeometry(ix, u.id)!.points;
          for (let k = 0; k + 1 < pts.length; k++) {
            const [p, q] = [pts[k]!, pts[k + 1]!];
            if (p.y !== q.y) continue;
            const y = p.y;
            const x0 = Math.min(p.x, q.x),
              x1 = Math.max(p.x, q.x);
            if (y > box.y && y < box.y + box.h && x1 > box.x && x0 < box.x + box.w) found.push(`${u.id} over ${t.id}`);
          }
        }
      }
      return found;
    };
    const tight = pair({ x: 200, y: 100, w: 100, h: 80 }, { x: 500, y: 140, w: 100, h: 80 }, routes, labels);
    assert.deepEqual(lineOverLabel(tight), []);
    assert.deepEqual(
      checkV1(tight).filter((d) => d.code === "label-overlap"),
      [],
    );
    // with room for a label between each pair of lines, all three run straight
    const roomy = pair({ x: 200, y: 100, w: 100, h: 120 }, { x: 500, y: 100, w: 100, h: 120 }, routes, labels);
    const ix = indexV1(roomy);
    for (const id of ["t1", "t2", "t3"]) assert.equal(edgeGeometry(ix, id)!.points.length, 2, id);
    assert.deepEqual(lineOverLabel(roomy), []);
  });

  it("an end alone on its side lines up with the other end of its route", () => {
    // A's right side also takes a route from below, so its ends are spread; B's lone end follows A's
    const doc = pair({ x: 100, y: 100, w: 160, h: 120 }, { x: 400, y: 100, w: 160, h: 120 }, [["s1", "s2"]]);
    doc.machine.root.states.push({ id: "s3", kind: "state", name: "C" });
    doc.diagram!.states["s3"] = { x: 400, y: 400, w: 160, h: 120 };
    doc.machine.transitions.push({ id: "t2", from: "s3", to: "s1" });
    doc.diagram!.transitions["t2"] = {
      route: "s",
      from: { side: "left", offset: 40 },
      to: { side: "right", offset: 80 },
    };
    const pts = edgeGeometry(indexV1(doc), "t1")!.points;
    assert.equal(pts.length, 2, JSON.stringify(pts));
  });

  it("an end alone on its side does not line up onto an end the file pins there", () => {
    // A's right side has two automatic ends (to B at y 140, to E at y 180); B's lone end would move level with A's
    // (y 140), where C -> B's pinned end attaches
    const doc = pair({ x: 100, y: 100, w: 160, h: 120 }, { x: 400, y: 100, w: 160, h: 120 }, [["s2", "s1"]]);
    doc.machine.root.states.push({ id: "s3", kind: "state", name: "C" }, { id: "s4", kind: "state", name: "E" });
    doc.diagram!.states["s3"] = { x: 100, y: 400, w: 160, h: 120 };
    doc.diagram!.states["s4"] = { x: 400, y: 300, w: 160, h: 120 };
    doc.machine.transitions.push({ id: "t2", from: "s3", to: "s2" }, { id: "t3", from: "s1", to: "s4" });
    doc.diagram!.transitions["t2"] = {
      route: "s",
      from: { side: "right", offset: 60 },
      to: { side: "left", offset: 40 },
    };
    doc.diagram!.transitions["t3"] = { route: "s" };
    const ix = indexV1(doc);
    const pinnedEnd = edgeGeometry(ix, "t2")!.points.at(-1)!;
    const start = edgeGeometry(ix, "t1")!.points[0]!;
    assert.equal(start.x, pinnedEnd.x, "both on B's left side");
    assert.ok(Math.abs(start.y - pinnedEnd.y) >= 10, `B -> A starts at y ${start.y}, C -> B ends at y ${pinnedEnd.y}`);
  });

  it("a route into an off-page region is not straightened with coordinates from the other sheet", () => {
    // A on the root sheet -> Q inside P's off-page region: where Q lies on its own sheet does not move A's end
    const doc = pair({ x: 100, y: 100, w: 160, h: 120 }, { x: 400, y: 100, w: 300, h: 200 }, []);
    doc.machine.root.states[1] = {
      id: "s2",
      kind: "state",
      name: "P",
      regions: [{ id: "r1", states: [{ id: "s3", kind: "state", name: "Q" }] }],
    };
    doc.diagram!.regions["r1"] = { offPage: true };
    doc.machine.transitions.push({ id: "t1", from: "s1", to: "s3" });
    doc.diagram!.transitions["t1"] = { route: "s" };
    const fromAt = (y: number): number => {
      doc.diagram!.states["s3"] = { x: 400, y, w: 160, h: 80 };
      return routeInfo(indexV1(doc), "t1")!.from.offset;
    };
    assert.equal(fromAt(110), fromAt(130));
  });

  it("a label that wraps above its line is lifted so its last line stays above it", () => {
    const doc = pair({ x: 100, y: 100, w: 160, h: 80 }, { x: 360, y: 100, w: 160, h: 80 }, [["s1", "s2"]], {
      t1: "eAVeryLongEventNameThatWrapsForSure",
    });
    doc.machine.transitions[0]!.guard = [{ call: "g1" }];
    doc.declarations.guards.push({ id: "g1", name: "another_long_guard_name" });
    const ix = indexV1(doc);
    const line = edgeGeometry(ix, "t1")!.points[0]!.y;
    const box = transitionLabelBox(ix, ix.transitions.get("t1")!)!;
    assert.ok(box.h > 20, "it wraps");
    assert.ok(box.y + box.h <= line, `the box ends at ${box.y + box.h}, the line is at ${line}`);
  });
});
