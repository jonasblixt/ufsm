// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Jonas Blixt <jonas@blxt.se>

/** edit/auto-layout.ts: the layered layout of a region (Tidy Up, `layout.region`). */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { checkSemantics, checkV1, indexV1, loadModel, serializeV1, type UfsmDocument } from "../src";
import { newDocument } from "../src/edit/create";
import { layoutRegion, LAYOUT_MARGIN, type LayoutDirection } from "../src/edit/auto-layout";
import { isOffPage, regionBoxes, vertexBox, type Box } from "../src/diagram/geometry";
import { drawingMetrics } from "../src/check/readability";
import { runSteps, type Step } from "../src/agent";
import type { State } from "../src/format/model";

const repo = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "..");
const model = (p: string): UfsmDocument => loadModel(readFileSync(join(repo, p), "utf8")).doc;

const READABILITY = new Set([
  "label-overlap",
  "label-over-state",
  "route-jog",
  "line-through-state",
  "states-too-close",
  "lines-overlap",
  "line-over-label",
  "label-across-border",
  "actions-clipped",
  "actions-overlap",
  "line-along-border",
]);
const DIRECTIONS: LayoutDirection[] = ["right", "down"];

const inside = (i: Box, o: Box): boolean =>
  i.x >= o.x && i.y >= o.y && i.x + i.w <= o.x + o.w && i.y + i.h <= o.y + o.h;
const apart = (a: Box, b: Box, m: number): boolean =>
  a.x + a.w + m <= b.x || b.x + b.w + m <= a.x || a.y + a.h + m <= b.y || b.y + b.h + m <= a.y;

/** Siblings apart by at least `gap`, every vertex inside its band, on the grid. */
function assertTidy(doc: UfsmDocument, gap = 20): void {
  const index = indexV1(doc);
  for (const { region, owner } of index.regions.values()) {
    const boxes = region.states.map((v) => ({ id: v.id, b: vertexBox(index, v.id) }));
    for (let i = 0; i < boxes.length; i++)
      for (let j = i + 1; j < boxes.length; j++)
        assert.ok(apart(boxes[i]!.b, boxes[j]!.b, gap), `${boxes[i]!.id} and ${boxes[j]!.id} too close`);
    if (owner && !isOffPage(index, region.id)) {
      const band = regionBoxes(index, owner).find((r) => r.region.id === region.id)!.box;
      for (const { id, b } of boxes) assert.ok(inside(b, band), `${id} outside its band ${region.id}`);
    }
    for (const { id, b } of boxes) assert.ok(b.x % 10 === 0 && b.y % 10 === 0, `${id} off the grid`);
  }
}

const readability = (doc: UfsmDocument): string[] =>
  checkV1(doc)
    .filter((d) => READABILITY.has(d.code))
    .map((d) => `${d.code}: ${d.message}`);

function build(steps: Step[]): UfsmDocument {
  const doc = newDocument("m");
  runSteps(doc, steps);
  return doc;
}

const add = (name: string, extra: Record<string, unknown> = {}): Step => ({
  command: "state.add",
  params: { name, ...extra },
});
const init = (inRegion?: string): Step => ({
  command: "pseudo.add",
  params: { kind: "initial", ...(inRegion ? { in: inRegion } : {}) },
});
const tr = (from: string, to: string, on?: string, extra: Record<string, unknown> = {}): Step => ({
  command: "transition.add",
  params: { from, to, ...(on ? { on } : {}), ...extra },
});

/** Small machines of the kinds the style guide names. */
const MACHINES: Record<string, () => UfsmDocument> = {
  chain: () =>
    build([
      init(),
      add("Idle"),
      add("Connecting"),
      add("Connected"),
      { command: "pseudo.add", params: { kind: "final" } },
      tr("$0", "Idle"),
      tr("Idle", "Connecting", "eConnect"),
      tr("Connecting", "Connected", "eUp", { do: ["log_up"] }),
      tr("Connected", "$4", "eQuit"),
    ]),
  cycle: () =>
    build([
      init(),
      add("Red"),
      add("Green"),
      add("Yellow"),
      tr("$0", "Red"),
      tr("Red", "Green", "eTimeout"),
      tr("Green", "Yellow", "eTimeout"),
      tr("Yellow", "Red", "eTimeout"),
    ]),
  "there and back": () =>
    build([
      init(),
      add("Off", { entry: ["lamp_off"] }),
      add("On", { entry: ["lamp_on"] }),
      tr("$0", "Off"),
      tr("Off", "On", "eButton"),
      tr("On", "Off", "eButton"),
    ]),
  exception: () =>
    build([
      init(),
      add("Idle"),
      add("Working"),
      add("Error"),
      add("Saving"),
      { command: "pseudo.add", params: { kind: "final" } },
      tr("$0", "Idle"),
      tr("Idle", "Working", "eStart"),
      tr("Working", "Saving", "eDone"),
      tr("Saving", "$5", "eSaved"),
      tr("Working", "Error", "eFault", { guard: ["is_fatal"] }),
      tr("Error", "Idle", "eReset"),
    ]),
  "composite with an inner cycle": () =>
    build([
      init(),
      add("Off"),
      add("On"),
      init("On"),
      add("Low", { in: "On", entry: ["lamp_low"] }),
      add("High", { in: "On", entry: ["lamp_high"] }),
      tr("$0", "Off"),
      tr("Off", "On", "eButton"),
      tr("On", "Off", "eOff"),
      tr("$3", "On/Low"),
      tr("On/Low", "On/High", "eButton"),
      tr("On/High", "On/Low", "eButton"),
    ]),
  "orthogonal regions": () =>
    build([
      init(),
      add("Running"),
      { command: "region.add", params: { state: "Running", name: "Motor" } },
      { command: "region.add", params: { state: "Running", name: "Display" } },
      init("Running/Motor"),
      add("Stopped", { in: "Running/Motor" }),
      add("Turning", { in: "Running/Motor" }),
      init("Running/Display"),
      add("Dark", { in: "Running/Display" }),
      add("Lit", { in: "Running/Display" }),
      tr("$0", "Running"),
      tr("$4", "Running/Motor/Stopped"),
      tr("Running/Motor/Stopped", "Running/Motor/Turning", "eGo"),
      tr("Running/Motor/Turning", "Running/Motor/Stopped", "eStop"),
      tr("$7", "Running/Display/Dark"),
      tr("Running/Display/Dark", "Running/Display/Lit", "eLight"),
    ]),
  history: () =>
    build([
      init(),
      add("Off"),
      add("On"),
      { command: "pseudo.add", params: { kind: "shallow-history", in: "On" } },
      add("Low", { in: "On" }),
      add("High", { in: "On" }),
      tr("$0", "Off"),
      tr("Off", "On", "eOn"),
      tr("On", "Off", "eOff"),
      tr("$3", "On/Low"),
      tr("On/Low", "On/High", "eUp"),
      tr("On/High", "On/Low", "eDown"),
    ]),
};

const phases = (n: number, names = (i: number): string => `P${i + 1}`): UfsmDocument =>
  build([
    init(),
    ...Array.from({ length: n }, (_, i) => add(names(i), { entry: [`phase_${i + 1}`] })),
    tr("$0", names(0)),
    ...Array.from({ length: n }, (_, i) => tr(names(i), names((i + 1) % n), "eTimeout")),
  ]);

/** Machines that need the paper taken into account, or that have exceptions. */
const PAPER: Record<string, () => UfsmDocument> = {
  "eight phases": () => phases(8),
  "forty phases": () => phases(40, (i) => `Phase number ${i + 1}`),
  coffee: () =>
    build([
      init(),
      add("Idle"),
      add("Working"),
      init("Working"),
      add("Heating", { in: "Working", entry: ["heater_on"] }),
      add("Ready", { in: "Working" }),
      add("Brewing", { in: "Working", entry: ["pump_on"] }),
      add("Pouring", { in: "Working" }),
      add("Done", { in: "Working" }),
      add("Fault", { entry: ["alarm_on"] }),
      tr("$0", "Idle"),
      tr("Idle", "Working", "eStart"),
      tr("$3", "Working/Heating"),
      tr("Working/Heating", "Working/Ready", "eHot"),
      tr("Working/Ready", "Working/Brewing", "eBrew"),
      tr("Working/Brewing", "Working/Pouring", "eBrewed"),
      tr("Working/Pouring", "Working/Done", "eFull"),
      tr("Working/Done", "Idle", "eCupRemoved"),
      tr("Working", "Fault", "eFault"),
      tr("Fault", "Idle", "eReset"),
    ]),
  "shared error": () =>
    build([
      init(),
      add("A"),
      add("B"),
      add("C"),
      add("Error"),
      tr("$0", "A"),
      tr("A", "B", "eNext"),
      tr("B", "C", "eNext"),
      tr("C", "A", "eNext"),
      tr("A", "Error", "eFail"),
      tr("B", "Error", "eFail"),
      tr("C", "Error", "eFail"),
      tr("Error", "A", "eReset"),
    ]),
  "long label": () =>
    build([
      init(),
      add("Green"),
      add("Amber"),
      tr("$0", "Green"),
      tr("Green", "Amber", "eMinGreen", { guard: ["!request_pending"], do: ["log_change"] }),
      tr("Amber", "Green", "eTimeout"),
    ]),
};

/** Box of the state named `name` (anywhere). */
function box(doc: UfsmDocument, name: string): Box {
  const index = indexV1(doc);
  const id = [...index.vertices.values()].find((v) => v.vertex.kind === "state" && v.vertex.name === name)!.vertex.id;
  return vertexBox(index, id);
}

describe("layoutRegion", () => {
  for (const [name, make] of Object.entries(MACHINES))
    for (const direction of DIRECTIONS)
      it(`${name} (${direction}): tidy, readable, behaviour unchanged`, () => {
        const doc = make();
        const machine = JSON.stringify(doc.machine);
        const semantic = JSON.stringify(checkSemantics(doc));
        layoutRegion(doc, doc.machine.root.id, { direction, recursive: true });
        assert.equal(JSON.stringify(doc.machine), machine);
        assert.equal(JSON.stringify(checkSemantics(doc)), semantic);
        assertTidy(doc);
        assert.deepEqual(readability(doc), []);
        // every transition inside is an S route with automatic geometry, unless it runs around the ranks
        for (const t of doc.machine.transitions) assert.equal(doc.diagram!.transitions[t.id]!.route, "s");
      });

  it("is deterministic", () => {
    for (const make of Object.values(MACHINES)) {
      const a = make(),
        b = make();
      layoutRegion(a, "r0", { recursive: true });
      layoutRegion(b, "r0", { recursive: true });
      assert.equal(serializeV1(a), serializeV1(b));
    }
  });

  it("puts a chain on one line, the initial state first and the final state last", () => {
    const doc = MACHINES.chain!();
    layoutRegion(doc, "r0", { recursive: true });
    const index = indexV1(doc);
    const boxes = doc.machine.root.states.map((v) => vertexBox(index, v.id));
    const centres = boxes.map((b) => b.y + b.h / 2);
    assert.ok(
      centres.every((c) => c === centres[0]),
      "one centre line",
    );
    const xs = boxes.map((b) => b.x);
    assert.deepEqual(
      [...xs].sort((p, q) => p - q),
      xs,
      "in the order of the flow (initial, Idle, Connecting, Connected, final)",
    );
    // the same downwards: one centre x
    layoutRegion(doc, "r0", { direction: "down" });
    const after = indexV1(doc);
    const cx = doc.machine.root.states.map((v) => {
      const b = vertexBox(after, v.id);
      return b.x + b.w / 2;
    });
    assert.ok(cx.every((c) => c === cx[0]));
  });

  it("puts an exception below the main line", () => {
    const doc = MACHINES.exception!();
    layoutRegion(doc, "r0");
    const index = indexV1(doc);
    const box = (name: string): Box =>
      vertexBox(index, doc.machine.root.states.find((v) => v.kind === "state" && v.name === name)!.id);
    assert.equal(box("Idle").y + box("Idle").h / 2, box("Working").y + box("Working").h / 2);
    assert.ok(box("Error").y > box("Working").y + box("Working").h);
  });

  it("sizes composite states to their contents (recursive), regions stacked", () => {
    const doc = MACHINES["orthogonal regions"]!();
    // make the composite far too big first
    const running = doc.machine.root.states.find((v) => v.kind === "state" && v.name === "Running") as State;
    doc.diagram!.states[running.id]!.w = 2000;
    doc.diagram!.states[running.id]!.h = 1500;
    layoutRegion(doc, "r0", { recursive: true });
    const index = indexV1(doc);
    const bands = regionBoxes(index, running);
    assert.equal(bands.length, 2);
    assert.ok(bands[0]!.box.y + bands[0]!.box.h <= bands[1]!.box.y, "top to bottom");
    const sb = vertexBox(index, running.id);
    let right = 0;
    for (const { region, box } of bands) {
      const inner = region.states.map((v) => vertexBox(index, v.id));
      const x0 = Math.min(...inner.map((b) => b.x)),
        y0 = Math.min(...inner.map((b) => b.y));
      const y1 = Math.max(...inner.map((b) => b.y + b.h));
      right = Math.max(right, ...inner.map((b) => b.x + b.w));
      assert.equal(x0 - box.x, LAYOUT_MARGIN);
      assert.equal(y0 - box.y, LAYOUT_MARGIN);
      assert.ok(box.y + box.h - y1 >= LAYOUT_MARGIN && box.y + box.h - y1 < LAYOUT_MARGIN + 20, "hugs its contents");
    }
    assert.ok(sb.x + sb.w - right >= LAYOUT_MARGIN && sb.x + sb.w - right < LAYOUT_MARGIN + 20);
    assert.ok(sb.w < 1000 && sb.h < 1000);
  });

  it("lays out one inner region and grows its state when the contents need room", () => {
    const doc = MACHINES["composite with an inner cycle"]!();
    const on = doc.machine.root.states.find((v) => v.kind === "state" && v.name === "On") as State;
    const before = indexV1(doc);
    const band0 = regionBoxes(before, on)[0]!.box;
    layoutRegion(doc, on.regions![0]!.id, { direction: "down" });
    const index = indexV1(doc);
    const band = regionBoxes(index, on)[0]!.box;
    assert.equal(band.x, band0.x);
    assert.equal(band.y, band0.y);
    assertTidy(doc);
    // the root's vertices did not move
    for (const v of doc.machine.root.states) assert.deepEqual(vertexBox(index, v.id), vertexBox(before, v.id));
  });

  it("runs as the agent command layout.region (root by default, recursive by default)", () => {
    const doc = MACHINES.history!();
    const { results } = runSteps(doc, [{ command: "layout.region", params: {} }]);
    assert.equal(results[0]!.id, "r0");
    assertTidy(doc);
    assert.deepEqual(readability(doc), []);
    const again = MACHINES.history!();
    runSteps(again, [{ command: "layout.region", params: { region: "On", direction: "down", recursive: false } }]);
    assertTidy(again);
  });

  it("lays out again without moving anything", () => {
    const files = ["tests/models/test_signals.ufsm", "tests/models/test_timers.ufsm", "examples/dhcpclient.ufsm"];
    const docs = [...Object.values(MACHINES), ...Object.values(PAPER)].map((m) => m());
    for (const make of [...docs.map((d) => () => d), ...files.map((f) => () => model(f))])
      for (const direction of DIRECTIONS) {
        const doc = make();
        layoutRegion(doc, doc.machine.root.id, { direction, recursive: true });
        const first: unknown = JSON.parse(JSON.stringify(doc.diagram));
        layoutRegion(doc, doc.machine.root.id, { direction, recursive: true });
        assert.deepEqual(doc.diagram, first);
      }
  });

  it("folds a long cycle into two rows to fit the paper, the last state under the first", () => {
    const doc = PAPER["eight phases"]!();
    const result = layoutRegion(doc, "r0", { recursive: true });
    assert.equal(result.sheets.length, 1);
    assert.ok(result.sheets[0]!.fits, JSON.stringify(result.sheets[0]));
    assert.deepEqual(result.changed, [{ region: "r0", mode: { dir: "right", fold: true } }]);
    const index = indexV1(doc);
    const b = (name: string): Box => box(doc, name);
    const cx = (x: Box): number => x.x + x.w / 2;
    const cy = (x: Box): number => x.y + x.h / 2;
    // out along the first row, back along the second
    for (const [p, q] of [
      ["P1", "P2"],
      ["P2", "P3"],
      ["P3", "P4"],
    ]) {
      assert.equal(cy(b(p!)), cy(b(q!)));
      assert.ok(b(p!).x < b(q!).x);
    }
    for (const [p, q] of [
      ["P5", "P6"],
      ["P6", "P7"],
      ["P7", "P8"],
    ]) {
      assert.equal(cy(b(p!)), cy(b(q!)));
      assert.ok(b(p!).x > b(q!).x);
    }
    assert.ok(b("P5").y > b("P4").y + b("P4").h);
    assert.equal(cx(b("P5")), cx(b("P4")), "the turn runs straight down");
    assert.equal(cx(b("P8")), cx(b("P1")), "the closing line runs straight up");
    assert.deepEqual(readability(doc), []);
    assert.deepEqual(
      checkV1(doc).filter((d) => d.code === "outside-frame" || d.code === "title-block"),
      [],
    );
    assert.ok(index.vertices.size > 0);
  });

  it("says when a sheet cannot fit, with the size and the options", () => {
    const doc = PAPER["forty phases"]!();
    const result = layoutRegion(doc, "r0", { recursive: true });
    const s = result.sheets[0]!;
    assert.equal(s.fits, false);
    assert.ok(s.w > s.area.w || s.h > s.area.h);
    const again = PAPER["forty phases"]!();
    const { results } = runSteps(again, [{ command: "layout.region", params: {} }]);
    assert.match(results[0]!.text, /sheet 1 \(m\): \d+x\d+ of the drawing area 1584x1090 \(A4\), does not fit/);
    assert.match(results[0]!.text, /machine\.set \{"paper": "A3"\}/);
  });

  it("reports the size of every sheet it drew", () => {
    const { results } = runSteps(MACHINES.chain!(), [{ command: "layout.region", params: {} }]);
    assert.match(
      results[0]!.text,
      /\nsheet 1 \(m\): \d+x\d+ of the drawing area 1584x1090 \(A4\), fits; 4 lines, 4 straight, 0 jogs, 0 bends, 0 crossings$/,
    );
  });

  it("puts an error state entered from a composite below it, not at the end of the row", () => {
    const doc = PAPER.coffee!();
    const result = layoutRegion(doc, "r0", { recursive: true });
    assert.ok(result.sheets[0]!.fits);
    const working = box(doc, "Working"),
      fault = box(doc, "Fault");
    assert.ok(fault.y >= working.y + working.h + 40, "below");
    assert.ok(fault.x >= working.x && fault.x + fault.w <= working.x + working.w, "under the composite");
    assert.deepEqual(readability(doc), []);
  });

  it("puts a state several states enter on one event below them", () => {
    const doc = PAPER["shared error"]!();
    layoutRegion(doc, "r0", { recursive: true });
    const error = box(doc, "Error");
    for (const name of ["A", "B", "C"]) assert.ok(error.y > box(doc, name).y + box(doc, name).h, `below ${name}`);
    assert.ok(error.x + error.w <= box(doc, "C").x + box(doc, "C").w, "not right of the row");
    assert.deepEqual(readability(doc), []);
  });

  it("wraps a long label instead of making its gap as wide", () => {
    const doc = PAPER["long label"]!();
    layoutRegion(doc, "r0", { recursive: true });
    const gap = box(doc, "Amber").x - (box(doc, "Green").x + box(doc, "Green").w);
    assert.ok(gap < 250, `gap ${gap}`);
    assert.deepEqual(readability(doc), []);
  });

  it("jota: the layout measured against a person's drawing of the same machine (benchmark)", () => {
    // tests/models/jota.ufsm is drawn by hand: laid out by layout.region, then touched up by a person (states aligned
    // and stretched so lines run straight, outcomes under the state their line leaves, out-and-back pairs as parallel
    // lines). The engine lays the same machine out again; its numbers may only get better. The person's are the target.
    const person = model("tests/models/jota.ufsm");
    const target = drawingMetrics(indexV1(person));
    assert.deepEqual(
      {
        straight: target.straight,
        jogs: target.jogs,
        crossings: target.crossings,
        findings: readability(person).length,
      },
      { straight: 45, jogs: 3, crossings: 0, findings: 0 },
      "the person's drawing",
    );
    const doc = model("tests/models/jota.ufsm");
    const machine = JSON.stringify(doc.machine);
    const result = layoutRegion(doc, doc.machine.root.id, { recursive: true });
    assert.equal(JSON.stringify(doc.machine), machine);
    assert.ok(result.sheets.every((s) => s.fits));
    assertTidy(doc);
    const m = drawingMetrics(indexV1(doc));
    // the engine's numbers on 2026-11-30 (a ratchet: lower them when the layout gets better, never raise them)
    const now = { straight: m.straight, jogs: m.jogs, crossings: m.crossings, findings: readability(doc).length };
    assert.ok(now.straight >= 40, JSON.stringify(now));
    assert.ok(now.jogs <= 5, JSON.stringify(now));
    assert.ok(now.crossings <= 3, JSON.stringify(now));
    assert.ok(now.findings <= 6, JSON.stringify(now));
  });

  for (const file of ["examples/dimmer.ufsm", "examples/dhcpclient.ufsm", "tests/models/test_history.ufsm"])
    for (const direction of DIRECTIONS)
      it(`${file} (${direction}): tidy, behaviour unchanged`, () => {
        const doc = model(file);
        const machine = JSON.stringify(doc.machine);
        layoutRegion(doc, doc.machine.root.id, { direction, recursive: true });
        assert.equal(JSON.stringify(doc.machine), machine);
        assertTidy(doc);
        assert.deepEqual(
          checkV1(doc).filter((d) => d.severity === "error"),
          [],
        );
      });
});
