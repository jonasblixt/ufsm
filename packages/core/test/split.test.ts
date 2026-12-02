// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Jonas Blixt <jonas@blxt.se>

import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { checkV1, indexV1, parseV1, serializeV1, type Split, type State, type UfsmDocument } from "../src";
import {
  NEW_BAND,
  NEW_COLUMN,
  REGION_SIDES,
  addRegion,
  addVertex,
  copyFragment,
  deleteElements,
  growToFit,
  moveDivider,
  moveVertices,
  pasteFragment,
  regionBand,
  resizeVertex,
  setActionsHeight,
  setOffPage,
  setRegionSize,
  splitRegion,
} from "../src/edit";
import { regionBoxes, regionCells, regionDividers, regionTree, usableSplit, vertexBox, type Box } from "../src/diagram";
import { rng } from "./random-model";

/**
 *   P (s1, 100,100 400x300)
 *   ├ r1 (h 130): A (s2, abs 120,150 100x60)
 *   └ r2 (fill):  B (s3, abs 300,290 100x60)
 *   t1 A→B, an S route
 */
function testDoc(split?: unknown, regions: Record<string, unknown> = { r1: { h: 130 } }): UfsmDocument {
  return parseV1(
    JSON.stringify({
      format: "ufsm",
      version: 1,
      name: "split",
      declarations: { events: [{ id: "ev1", name: "e1" }], signals: [], actions: [], guards: [] },
      machine: {
        root: {
          id: "r0",
          states: [
            {
              id: "s1",
              kind: "state",
              name: "P",
              regions: [
                { id: "r1", name: "one", states: [{ id: "s2", kind: "state", name: "A" }] },
                { id: "r2", name: "two", states: [{ id: "s3", kind: "state", name: "B" }] },
              ],
            },
          ],
        },
        transitions: [{ id: "t1", from: "s2", to: "s3", on: "ev1" }],
      },
      diagram: {
        paper: "A3",
        states: {
          s1: { x: 100, y: 100, w: 400, h: 300, ...(split ? { split } : {}) },
          s2: { x: 20, y: 50, w: 100, h: 60 },
          s3: { x: 200, y: 190, w: 100, h: 60 },
        },
        regions,
        transitions: { t1: { route: "s" } },
      },
    }),
  );
}

const state = (doc: UfsmDocument, id = "s1"): State => indexV1(doc).vertices.get(id)!.vertex as State;
const boxes = (doc: UfsmDocument, id = "s1"): Record<string, [number, number, number, number]> =>
  Object.fromEntries(
    regionBoxes(indexV1(doc), state(doc, id)).map((b) => [b.region.id, [b.box.x, b.box.y, b.box.w, b.box.h]]),
  );
const order = (doc: UfsmDocument, id = "s1"): string[] => state(doc, id).regions!.map((r) => r.id);
const split = (doc: UfsmDocument, id = "s1"): Split | undefined => doc.diagram!.states[id]!.split;
const warnings = (doc: UfsmDocument): string[] =>
  checkV1(doc)
    .filter((d) => d.code === "split-regions" || d.code === "stale-layout" || d.severity === "error")
    .map((d) => d.code);
function roundTrips(doc: UfsmDocument): void {
  const text = serializeV1(doc);
  assert.equal(serializeV1(parseV1(text)), text);
}

/** Split a region and give it its size back, so the state grows by the new region. */
function splitGrowing(doc: UfsmDocument, id: string, side: "right" | "below"): string {
  const axis = side === "right" ? "x" : "y";
  const b = regionBoxes(indexV1(doc), indexV1(doc).regions.get(id)!.owner!).find((x) => x.region.id === id)!.box;
  const made = splitRegion(doc, id, { side })!;
  setRegionSize(doc, id, axis, axis === "x" ? b.w : b.h);
  return made;
}

/** r1 split to the right (r3), then below (r4): rows[ cols[ rows[r1, r4], r3 ], r2 ]. */
function nested(): UfsmDocument {
  const doc = testDoc();
  splitGrowing(doc, "r1", "right");
  splitGrowing(doc, "r1", "below");
  return doc;
}

describe("split: format", () => {
  it("lays regions out by the tree, and stacked without one", () => {
    assert.deepEqual(boxes(testDoc()), { r1: [100, 130, 400, 130], r2: [100, 260, 400, 140] });
    const doc = testDoc({ cols: ["r1", "r2"] }, { r1: { w: 150 } });
    assert.deepEqual(boxes(doc), { r1: [100, 130, 150, 270], r2: [250, 130, 250, 270] });
    assert.deepEqual(regionDividers(indexV1(doc), state(doc)), [
      { path: [], k: 0, axis: "x", at: 250, span: [130, 400] },
    ]);
    assert.deepEqual(warnings(doc), []);
    roundTrips(doc);
  });

  it("writes a split in canonical form: none when it is the default, no size on the root", () => {
    const plain = testDoc({ rows: ["r1", "r2"], w: 10 });
    assert.equal(serializeV1(plain), serializeV1(testDoc()));
    const doc = testDoc({ cols: ["r1", "r2"], h: 10 }, { r1: { w: 150 } });
    assert.match(serializeV1(doc), /"split": \{ "cols": \["r1", "r2"\] \}/);
    const other = testDoc({ rows: ["r2", "r1"] }, {});
    assert.match(serializeV1(other), /"split": \{ "rows": \["r2", "r1"\] \}/, "another order is not the default");
  });

  it("rejects a split with one item, with the same direction nested, or with both directions", () => {
    assert.throws(() => testDoc({ rows: ["r1"] }), /at least two items/);
    assert.throws(() => testDoc({ rows: ["r1", { rows: ["r2", "r1"] }] }));
    assert.throws(() => testDoc({ rows: ["r1", "r2"], cols: ["r1", "r2"] }));
    assert.throws(() => testDoc({ rows: ["r1", "r2"], x: 1 }), /unknown field|rows|cols/);
  });

  it("draws stacked and warns when the split does not name each region once", () => {
    for (const bad of [{ cols: ["r1", "r1"] }, { cols: ["r1", "r9"] }, { cols: ["r1", { rows: ["r2", "r1"] }] }]) {
      const doc = testDoc(bad);
      assert.equal(usableSplit(indexV1(doc), state(doc)), undefined);
      assert.deepEqual(boxes(doc), boxes(testDoc()));
      assert.deepEqual(warnings(doc), ["split-regions"]);
    }
  });
});

describe("split: adding regions", () => {
  it("splits a region to the right and widens it again: a column beside it, the state grows", () => {
    const doc = testDoc();
    const id = splitGrowing(doc, "r1", "right");
    assert.equal(id, "r3");
    assert.deepEqual(order(doc), ["r1", "r3", "r2"], "the new region follows the one it was split from");
    assert.deepEqual(split(doc), { rows: [{ cols: ["r1", "r3"], h: 130 }, "r2"] });
    assert.deepEqual(doc.diagram!.regions, { r1: { w: 400 } }, "r1's height is now its split's");
    assert.equal(doc.diagram!.states["s1"]!.w, 400 + NEW_COLUMN);
    assert.deepEqual(boxes(doc), {
      r1: [100, 130, 400, 130],
      r3: [500, 130, NEW_COLUMN, 130],
      r2: [100, 260, 600, 140],
    });
    assert.deepEqual(vertexBox(indexV1(doc), "s2"), { x: 120, y: 150, w: 100, h: 60 });
    assert.deepEqual(warnings(doc), []);
    roundTrips(doc);
  });

  it("splits again below: what lies under the row moves down with its contents", () => {
    const doc = nested();
    assert.deepEqual(order(doc), ["r1", "r4", "r3", "r2"]);
    assert.deepEqual(split(doc), { rows: [{ cols: [{ rows: ["r1", "r4"], w: 400 }, "r3"], h: 230 }, "r2"] });
    assert.deepEqual(doc.diagram!.regions, { r1: { h: 130 } });
    assert.equal(doc.diagram!.states["s1"]!.h, 300 + NEW_BAND);
    assert.deepEqual(boxes(doc), {
      r1: [100, 130, 400, 130],
      r4: [100, 260, 400, NEW_BAND],
      r3: [500, 130, 200, 230],
      r2: [100, 360, 600, 140],
    });
    assert.deepEqual(vertexBox(indexV1(doc), "s3"), { x: 300, y: 390, w: 100, h: 60 }, "B moved down with r2");
    assert.deepEqual(regionDividers(indexV1(doc), state(doc)), [
      { path: [], k: 0, axis: "y", at: 360, span: [100, 700] },
      { path: [0], k: 0, axis: "x", at: 500, span: [130, 360] },
      { path: [0, 0], k: 0, axis: "y", at: 260, span: [100, 500] },
    ]);
    assert.deepEqual(warnings(doc), []);
    roundTrips(doc);
  });

  it("adds a sibling when the split already runs that way, pushing what follows", () => {
    const doc = testDoc();
    const id = splitGrowing(doc, "r1", "below");
    assert.deepEqual(order(doc), ["r1", id, "r2"]);
    assert.equal(split(doc), undefined, "still a plain stack");
    assert.deepEqual(doc.diagram!.regions, { r1: { h: 130 }, [id]: { h: NEW_BAND } });
    assert.deepEqual(boxes(doc), {
      r1: [100, 130, 400, 130],
      [id]: [100, 260, 400, NEW_BAND],
      r2: [100, 360, 400, 140],
    });
    assert.equal(vertexBox(indexV1(doc), "s3").y, 390);
  });

  it("halves a region when its contents leave room: nothing outside its cell moves", () => {
    const doc = testDoc();
    const id = splitRegion(doc, "r1", { side: "right" })!;
    assert.deepEqual(order(doc), ["r1", id, "r2"]);
    assert.deepEqual(boxes(doc), { r1: [100, 130, 200, 130], [id]: [300, 130, 200, 130], r2: [100, 260, 400, 140] });
    assert.deepEqual(vertexBox(indexV1(doc), "s1"), { x: 100, y: 100, w: 400, h: 300 });
    assert.deepEqual(vertexBox(indexV1(doc), "s2"), { x: 120, y: 150, w: 100, h: 60 });
    assert.deepEqual(warnings(doc), []);
    roundTrips(doc);
  });

  it("splits to the left: the new region comes first, the old one's contents move with it", () => {
    const doc = testDoc();
    const id = splitRegion(doc, "r1", { side: "left" })!;
    assert.deepEqual(order(doc), [id, "r1", "r2"], "before the one it was split from, as it is drawn");
    assert.deepEqual(split(doc), { rows: [{ cols: [id, "r1"], h: 130 }, "r2"] });
    assert.deepEqual(boxes(doc), { [id]: [100, 130, 200, 130], r1: [300, 130, 200, 130], r2: [100, 260, 400, 140] });
    assert.deepEqual(vertexBox(indexV1(doc), "s2"), { x: 320, y: 150, w: 100, h: 60 }, "A keeps its place in r1");
    assert.deepEqual(vertexBox(indexV1(doc), "s3"), { x: 300, y: 290, w: 100, h: 60 }, "B stays");
    assert.deepEqual(warnings(doc), []);
    roundTrips(doc);
  });

  it("splits upwards: the state grows by what the region's contents do not leave", () => {
    const doc = testDoc();
    const id = splitRegion(doc, "r1", { side: "above" })!;
    assert.deepEqual(order(doc), [id, "r1", "r2"]);
    assert.equal(split(doc), undefined, "still a plain stack");
    // r1 (130 high) needs 120 for A, the new region takes NEW_BAND: 90 more than there was
    assert.deepEqual(boxes(doc), {
      [id]: [100, 130, 400, NEW_BAND],
      r1: [100, 230, 400, 120],
      r2: [100, 350, 400, 140],
    });
    assert.equal(vertexBox(indexV1(doc), "s2").y, 250);
    assert.equal(vertexBox(indexV1(doc), "s3").y, 380);
    assert.deepEqual(warnings(doc), []);
    roundTrips(doc);
  });

  it("adds a region along the state's left or top edge, before everything it has", () => {
    const doc = testDoc();
    const left = addRegion(doc, "s1", { side: "left" })!;
    assert.deepEqual(order(doc), [left, "r1", "r2"]);
    assert.deepEqual(split(doc), { cols: [left, { rows: ["r1", "r2"] }] });
    assert.deepEqual(boxes(doc), {
      [left]: [100, 130, NEW_COLUMN, 270],
      r1: [300, 130, 400, 130],
      r2: [300, 260, 400, 140],
    });
    assert.equal(vertexBox(indexV1(doc), "s2").x, 320);
    const top = addRegion(doc, "s1", { side: "above" })!;
    assert.deepEqual(order(doc), [top, left, "r1", "r2"]);
    assert.deepEqual(boxes(doc)[top], [100, 130, 600, NEW_BAND]);
    assert.deepEqual(boxes(doc)["r2"], [300, 360, 400, 140]);
    assert.equal(vertexBox(indexV1(doc), "s2").y, 250);
    assert.deepEqual(warnings(doc), []);
    roundTrips(doc);
  });

  it("adds a region along the state's right edge, beside everything it has", () => {
    const doc = testDoc();
    const id = addRegion(doc, "s1", { side: "right" })!;
    assert.deepEqual(order(doc), ["r1", "r2", id]);
    assert.deepEqual(split(doc), { cols: [{ rows: ["r1", "r2"], w: 400 }, id] });
    assert.deepEqual(boxes(doc), {
      r1: [100, 130, 400, 130],
      r2: [100, 260, 400, 140],
      [id]: [500, 130, NEW_COLUMN, 270],
    });
    const below = addRegion(doc, "s1")!;
    assert.deepEqual(split(doc), { rows: [{ cols: [{ rows: ["r1", "r2"], w: 400 }, id], h: 270 }, below] });
    assert.deepEqual(boxes(doc)[below], [100, 400, 600, NEW_BAND]);
    assert.deepEqual(warnings(doc), []);
    roundTrips(doc);
  });
});

describe("split: dragging", () => {
  it("moves a divider within what the regions on both sides hold", () => {
    const doc = nested();
    moveDivider(doc, "s1", [0], 0, 452);
    assert.deepEqual(boxes(doc)["r3"], [450, 130, 250, 230]);
    assert.deepEqual(boxes(doc)["r4"], [100, 260, 350, NEW_BAND]);
    moveDivider(doc, "s1", [0], 0, 100);
    assert.equal(boxes(doc)["r3"]![0], 220, "A's right side stops it");
    moveDivider(doc, "s1", [0], 0, 2000);
    assert.equal(boxes(doc)["r3"]![0], 700 - 40, "r3 keeps a minimum width");
    // the row divider under the columns: both columns reach it
    moveDivider(doc, "s1", [], 0, 200);
    assert.equal(boxes(doc)["r2"]![1], 300, "r4, the lowest region of the left column, keeps a minimum height");
    assert.deepEqual(boxes(doc)["r3"], [660, 130, 40, 170], "the right column ends there too");
    moveDivider(doc, "s1", [], 0, 1000);
    assert.equal(boxes(doc)["r2"]![1], 390, "B's top stops it");
  });

  it("gives an edge's change to the regions that reach it", () => {
    const doc = nested();
    resizeVertex(doc, "s1", { right: 800 });
    assert.deepEqual(boxes(doc)["r3"], [500, 130, 300, 230]);
    assert.deepEqual(boxes(doc)["r2"], [100, 360, 700, 140]);
    resizeVertex(doc, "s1", { left: 150 });
    assert.equal(vertexBox(indexV1(doc), "s1").x, 120, "A stops the left edge");
    assert.deepEqual(boxes(doc)["r1"], [120, 130, 380, 130]);
    assert.deepEqual(vertexBox(indexV1(doc), "s2"), { x: 120, y: 150, w: 100, h: 60 }, "contents stay");
    resizeVertex(doc, "s1", { bottom: 600 });
    assert.deepEqual(boxes(doc)["r2"], [120, 360, 680, 240]);
    resizeVertex(doc, "s1", { top: 110 });
    assert.deepEqual(boxes(doc)["r1"], [120, 140, 380, 120], "the top row gives");
    assert.deepEqual(boxes(doc)["r3"], [500, 140, 300, 220]);
    assert.deepEqual(boxes(doc)["r4"], [120, 260, 380, NEW_BAND]);
    assert.deepEqual(warnings(doc), []);
  });

  it("keeps a vertex inside its region's cell", () => {
    const doc = nested();
    moveVertices(doc, ["s2"], 1000, 1000);
    assert.deepEqual(vertexBox(indexV1(doc), "s2"), { x: 400, y: 200, w: 100, h: 60 });
    assert.deepEqual(regionBand(indexV1(doc), "s2"), { x: 100, y: 130, w: 400, h: 130 });
  });

  it("puts a region beside others on a sheet of its own and back", () => {
    const doc = nested();
    const c = addVertex(doc, "r3", "state", { x: 520, y: 160, w: 100, h: 60 });
    setOffPage(doc, "r3", true);
    assert.deepEqual(vertexBox(indexV1(doc), c), { x: 20, y: 30, w: 100, h: 60 });
    setOffPage(doc, "r3", false);
    assert.deepEqual(vertexBox(indexV1(doc), c), { x: 520, y: 160, w: 100, h: 60 });
  });
});

describe("split: sizes and room", () => {
  it("sets a region's width or height, moving what follows", () => {
    const doc = nested();
    assert.equal(setRegionSize(doc, "r1", "x", 500), 500);
    assert.deepEqual(boxes(doc), {
      r1: [100, 130, 500, 130],
      r4: [100, 260, 500, NEW_BAND],
      r3: [600, 130, 200, 230],
      r2: [100, 360, 700, 140],
    });
    assert.equal(setRegionSize(doc, "r1", "x", 50), 160, "A with room to spare");
    assert.equal(doc.diagram!.states["s1"]!.w, 360);
    assert.equal(setRegionSize(doc, "r4", "y", 200), 200);
    assert.deepEqual(boxes(doc)["r3"], [260, 130, 200, 330], "the column beside it reaches as far");
    assert.equal(vertexBox(indexV1(doc), "s3").y, 490);
    assert.deepEqual(warnings(doc), []);
  });

  it("grows a cell and the states around it so a box fits", () => {
    const doc = nested();
    growToFit(doc, "r4", { x: 150, y: 280, w: 400, h: 200 });
    const b = boxes(doc);
    assert.deepEqual(b["r4"], [100, 260, 490, 260]);
    assert.deepEqual(b["r3"], [590, 130, 200, 390]);
    assert.deepEqual(b["r2"], [100, 520, 690, 140]);
  });

  it("takes the action block's height from the top row of every column", () => {
    const doc = nested();
    (state(doc) as State).entry = undefined;
    const s = doc.machine.root.states[0] as State;
    s.internal = [
      { id: "t7", on: "ev1" },
      { id: "t8", on: "ev1" },
      { id: "t9", on: "ev1" },
    ];
    // the block (3 lines, 70 units) now covers the regions' top: drag it up to one line
    setActionsHeight(doc, "s1", 100 + 30 + 30);
    const block = doc.diagram!.states["s1"]!.actionsHeight;
    assert.equal(block, 30);
    assert.equal(boxes(doc)["r1"]![1], 160);
    assert.equal(boxes(doc)["r3"]![1], 160);
  });
});

describe("split: deleting and copying", () => {
  it("replaces a split left with one region by that region", () => {
    const doc = nested();
    deleteElements(doc, ["r4"]);
    assert.deepEqual(split(doc), { rows: [{ cols: ["r1", "r3"], h: 230 }, "r2"] });
    assert.deepEqual(doc.diagram!.regions, { r1: { w: 400 } });
    assert.deepEqual(boxes(doc), { r1: [100, 130, 400, 230], r3: [500, 130, 200, 230], r2: [100, 360, 600, 140] });
    deleteElements(doc, ["r3"]);
    assert.equal(split(doc), undefined, "a plain stack again");
    assert.deepEqual(doc.diagram!.regions, { r1: { h: 230 } });
    assert.deepEqual(boxes(doc), { r1: [100, 130, 600, 230], r2: [100, 360, 600, 140] });
    assert.deepEqual(warnings(doc), []);
    roundTrips(doc);
  });

  it("moves what follows a deleted region into its place, with its contents", () => {
    const doc = nested();
    deleteElements(doc, ["r1"]);
    assert.deepEqual(order(doc), ["r4", "r3", "r2"]);
    assert.deepEqual(boxes(doc), { r4: [100, 130, 400, 230], r3: [500, 130, 200, 230], r2: [100, 360, 600, 140] });
    const d2 = nested();
    const c = addVertex(d2, "r3", "state", { x: 520, y: 160, w: 100, h: 60 });
    deleteElements(d2, ["r1", "r4"]);
    assert.equal(split(d2), undefined);
    assert.deepEqual(boxes(d2), { r3: [100, 130, 600, 230], r2: [100, 360, 600, 140] });
    assert.deepEqual(vertexBox(indexV1(d2), c), { x: 120, y: 160, w: 100, h: 60 }, "moved left with r3");
    deleteElements(d2, ["r3", "r2"]);
    assert.equal(state(d2).regions, undefined);
    assert.deepEqual(warnings(d2), []);
  });

  it("pastes a state with its split under the new region ids", () => {
    const doc = nested();
    const frag = copyFragment(indexV1(doc), ["s1"])!;
    const pasted = pasteFragment(doc, frag, "r0", { x: 100, y: 700 });
    const id = [...pasted].find((x) => indexV1(doc).vertices.get(x)?.vertex.kind === "state" && x !== "s1")!;
    const top = [...pasted].map((x) => indexV1(doc).vertices.get(x)).find((v) => v && v.region.id === "r0")!;
    assert.ok(id && top);
    const copy = top.vertex as State;
    assert.ok(usableSplit(indexV1(doc), copy), "the copy's split names the copy's regions");
    const b = regionBoxes(indexV1(doc), copy).map((x) => [x.box.w, x.box.h]);
    assert.deepEqual(
      b,
      regionBoxes(indexV1(doc), state(doc)).map((x) => [x.box.w, x.box.h]),
    );
    assert.deepEqual(warnings(doc), []);
    roundTrips(doc);
  });
});

describe("split: random edits", () => {
  const inside = (b: Box, band: Box | undefined): boolean =>
    !band ||
    (b.x >= band.x - 1e-6 &&
      b.y >= band.y - 1e-6 &&
      b.x + b.w <= band.x + band.w + 1e-6 &&
      b.y + b.h <= band.y + band.h + 1e-6);

  it("keep the regions tiling their state, contents inside their region, and the file valid", () => {
    const r = rng(11);
    let edits = 0;
    for (let round = 0; round < 40; round++) {
      const doc = testDoc();
      for (let k = 0; k < 30; k++) {
        const index = indexV1(doc);
        const s = index.vertices.get("s1")!.vertex as State;
        const regions = s.regions ?? [];
        const pick = r();
        const region = regions[Math.floor(r() * regions.length)];
        if (pick < 0.3 && regions.length < 8 && region) {
          const id = splitRegion(doc, region.id, { side: REGION_SIDES[Math.floor(r() * 4)]! })!;
          if (r() < 0.7) {
            const b = regionBoxes(indexV1(doc), state(doc)).find((x) => x.region.id === id)!.box;
            addVertex(doc, id, "state", { x: b.x + 20, y: b.y + 30, w: 40, h: 40 });
          }
        } else if (pick < 0.4) addRegion(doc, "s1", { side: REGION_SIDES[Math.floor(r() * 4)]! });
        else if (pick < 0.55 && regions.length > 1) deleteElements(doc, [region!.id]);
        else if (pick < 0.75) {
          const ds = regionDividers(index, s);
          const d = ds[Math.floor(r() * ds.length)];
          if (d) moveDivider(doc, "s1", d.path, d.k, d.at + (r() - 0.5) * 300);
        } else if (pick < 0.9) {
          const b = vertexBox(index, "s1");
          resizeVertex(doc, "s1", { left: b.x + (r() - 0.5) * 200, top: b.y + (r() - 0.5) * 200 });
          resizeVertex(doc, "s1", { right: b.x + b.w + (r() - 0.5) * 200, bottom: b.y + b.h + (r() - 0.5) * 200 });
        } else if (region) setRegionSize(doc, region.id, r() < 0.5 ? "x" : "y", 40 + r() * 400);
        edits++;

        const after = indexV1(doc);
        const p = after.vertices.get("s1")!.vertex as State;
        if (!p.regions) continue;
        assert.ok(!doc.diagram!.states["s1"]!.split || usableSplit(after, p), "the stored split is usable");
        const sb = vertexBox(after, "s1");
        const cells = regionBoxes(after, p);
        // the regions cover the state below its header exactly: same area, no two overlap
        const area = cells.reduce((sum, c) => sum + c.box.w * c.box.h, 0);
        assert.equal(
          area,
          sb.w * (sb.h - 30),
          `round ${round} edit ${k}: ${JSON.stringify(doc.diagram!.states["s1"])}`,
        );
        for (const a of cells)
          for (const b of cells) {
            if (a === b) continue;
            const apart =
              a.box.x + a.box.w <= b.box.x ||
              b.box.x + b.box.w <= a.box.x ||
              a.box.y + a.box.h <= b.box.y ||
              b.box.y + b.box.h <= a.box.y;
            assert.ok(apart, `round ${round} edit ${k}: ${a.region.id} overlaps ${b.region.id}`);
          }
        for (const c of cells) {
          assert.ok(c.box.w >= 40 && c.box.h >= 40, `round ${round} edit ${k}: ${c.region.id} is too small`);
          for (const v of c.region.states)
            assert.ok(inside(vertexBox(after, v.id), c.box), `round ${round} edit ${k}: ${v.id} left ${c.region.id}`);
        }
        // document order is the order the tree is read in
        assert.deepEqual(
          regionCells(regionTree(after, p)).map((c) => c.region.id),
          p.regions.map((x) => x.id),
        );
        assert.deepEqual(warnings(doc), []);
      }
      roundTrips(doc);
    }
    assert.ok(edits > 1000);
  });
});
