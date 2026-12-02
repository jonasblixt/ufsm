// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Jonas Blixt <jonas@blxt.se>

/** @ufsm/core/agent: references, the edit commands and batches, placement and room, simulate, the tools over a host. */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  checkV1,
  formatTrace,
  generateFiles,
  indexV1,
  loadModel,
  parseTrace,
  parseV1,
  serializeV1,
  type UfsmDocument,
} from "../src";
import { newDocument } from "../src/edit/create";
import { edgeGeometry, regionBoxes, vertexBox, type Box } from "../src/diagram/geometry";
import { transitionLabelBox } from "../src/diagram/label-layout";
import { setEdgeEnd } from "../src/edit/layout";
import {
  AGENT_COMMANDS,
  AGENT_TOOLS,
  StepError,
  callTool,
  findCommands,
  resolveRegion,
  replayTrace,
  resolveVertex,
  runSteps,
  simulate,
  simulateTrace,
  vertexPath,
  type AgentHost,
  type AgentMachine,
  type Step,
} from "../src/agent";

const repo = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "..");
const model = (p: string): UfsmDocument => loadModel(readFileSync(join(repo, p), "utf8")).doc;

const inside = (inner: Box, outer: Box): boolean =>
  inner.x >= outer.x &&
  inner.y >= outer.y &&
  inner.x + inner.w <= outer.x + outer.w &&
  inner.y + inner.h <= outer.y + outer.h;
const overlap = (a: Box, b: Box): boolean => a.x < b.x + b.w && b.x < a.x + a.w && a.y < b.y + b.h && b.y < a.y + a.h;

/** A small machine: initial -> Off <-> On { initial -> Low <-> High }. */
function dimmer(): UfsmDocument {
  const doc = newDocument("dimmer");
  runSteps(doc, [
    { command: "pseudo.add", params: { kind: "initial" } },
    { command: "state.add", params: { name: "Off", right_of: "$0", entry: ["lamp_off"] } },
    { command: "state.add", params: { name: "On", right_of: "Off" } },
    { command: "pseudo.add", params: { kind: "initial", in: "On" } },
    { command: "state.add", params: { name: "Low", in: "On", right_of: "On/initial", entry: ["lamp_low"] } },
    { command: "state.add", params: { name: "High", in: "On", below: "Low", entry: ["lamp_high"] } },
    { command: "transition.add", params: { from: "$0", to: "Off" } },
    { command: "transition.add", params: { from: "Off", to: "On", on: "eButton" } },
    { command: "transition.add", params: { from: "On", to: "Off", on: "eOff" } },
    { command: "transition.add", params: { from: "On/initial", to: "Low" } },
    { command: "transition.add", params: { from: "Low", to: "High", on: "eButton", guard: ["!is_hot"] } },
    { command: "transition.add", params: { from: "High", to: "Low", on: "eButton", do: ["emit:sDimmed"] } },
  ]);
  return doc;
}

describe("agent references", () => {
  it("resolve ids, paths, unique names and pseudo states by kind", () => {
    const index = indexV1(dimmer());
    const low = resolveVertex(index, "On/Low");
    assert.equal(resolveVertex(index, "Low"), low);
    assert.equal(resolveVertex(index, low), low);
    assert.equal(vertexPath(index, low), "On/Low");
    assert.equal(index.vertices.get(resolveVertex(index, "On/initial"))!.vertex.kind, "initial");
    // a single segment prefers the root region: the root's initial, not On's
    assert.equal(index.vertices.get(resolveVertex(index, "initial"))!.region.id, index.doc.machine.root.id);
    assert.throws(() => resolveVertex(index, "On/Nope"), /no state or pseudo state 'On\/Nope'/);
    assert.throws(() => resolveVertex(index, "Off/Low"), /has no regions/);
  });

  it("a name used twice is ambiguous and lists the candidates", () => {
    const doc = dimmer();
    runSteps(doc, [{ command: "state.add", params: { name: "Low", right_of: "On" } }]);
    // root-level Low is preferred for a single segment
    const index = indexV1(doc);
    assert.equal(index.vertices.get(resolveVertex(index, "Low"))!.region.id, doc.machine.root.id);
    runSteps(doc, [{ command: "state.add", params: { name: "Mid", in: "On", below: "On/High" } }]);
    runSteps(doc, [{ command: "state.add", params: { name: "Mid", in: "Low" } }]);
    assert.throws(() => resolveVertex(indexV1(doc), "Mid"), /ambiguous: On\/Mid \(s\d+\), Low\/Mid \(s\d+\)/);
  });

  it("regions: root, a state's only region, a named region of an orthogonal state", () => {
    const doc = dimmer();
    runSteps(doc, [
      { command: "region.set", params: { region: "On", name: "Level" } },
      { command: "region.add", params: { state: "On", name: "Fan" } },
      { command: "state.add", params: { name: "Spin", in: "On/Fan" } },
    ]);
    const index = indexV1(doc);
    const root = resolveRegion(index, "root");
    assert.ok("region" in root && root.region.id === doc.machine.root.id);
    assert.throws(() => resolveRegion(index, "On"), /has 2 regions \(Level, Fan\)/);
    assert.equal(vertexPath(index, resolveVertex(index, "On/Fan/Spin")), "On/Fan/Spin");
    const off = resolveRegion(index, "Off");
    assert.ok("state" in off, "a state without regions is offered for a new region");
  });
});

describe("agent commands", () => {
  it("build a machine that checks clean and declares what it uses", () => {
    const doc = dimmer();
    assert.deepEqual(checkV1(doc), []);
    const d = doc.declarations;
    assert.deepEqual(
      d.events.map((e) => e.name),
      ["eButton", "eOff"],
    );
    assert.deepEqual(
      d.actions.map((e) => e.name),
      ["lamp_off", "lamp_low", "lamp_high"],
    );
    assert.deepEqual(
      d.guards.map((e) => e.name),
      ["is_hot"],
    );
    assert.deepEqual(
      d.signals.map((e) => e.name),
      ["sDimmed"],
    );
    const index = indexV1(doc);
    const t = doc.machine.transitions.find((x) => x.from === resolveVertex(index, "Low"))!;
    assert.deepEqual(t.guard, [{ call: d.guards[0]!.id, not: true }]);
    // round trip: the result is a valid v1 file
    assert.equal(serializeV1(parseV1(serializeV1(doc))), serializeV1(doc));
  });

  it("composite states grow to fit, and nothing overlaps its siblings", () => {
    const doc = dimmer();
    const index = indexV1(doc);
    const on = vertexBox(index, resolveVertex(index, "On"));
    for (const name of ["On/Low", "On/High", "On/initial"])
      assert.ok(inside(vertexBox(index, resolveVertex(index, name)), on), name);
    for (const region of index.regions.values()) {
      const boxes = region.region.states.map((v) => vertexBox(index, v.id));
      for (let i = 0; i < boxes.length; i++)
        for (let j = i + 1; j < boxes.length; j++)
          assert.ok(!overlap(boxes[i]!, boxes[j]!), `${region.region.id}: ${i} ${j}`);
    }
  });

  it("growing a band moves the bands below with their contents", () => {
    const doc = dimmer();
    runSteps(doc, [
      { command: "region.add", params: { state: "On", name: "Fan" } },
      { command: "state.add", params: { name: "Spin", in: "On/Fan" } },
    ]);
    const before = indexV1(doc);
    const spin = vertexBox(before, resolveVertex(before, "Spin"));
    const fanBand = regionBoxes(before, before.vertices.get(resolveVertex(before, "On"))!.vertex as never)[1]!.box;
    // the first region has no name: name it by id
    const levelId = before.vertices.get(resolveVertex(before, "High"))!.region.id;
    runSteps(doc, [{ command: "state.add", params: { name: "Max", in: levelId, below: "High" } }]);
    const after = indexV1(doc);
    const on = after.vertices.get(resolveVertex(after, "On"))!.vertex as never;
    const [level, fan] = regionBoxes(after, on);
    assert.ok(inside(vertexBox(after, resolveVertex(after, "Max")), level!.box));
    const moved = vertexBox(after, resolveVertex(after, "Spin"));
    assert.ok(fan!.box.y > fanBand.y, "the band below moved down");
    assert.equal(moved.y - spin.y, fan!.box.y - fanBand.y, "its contents moved with it");
    assert.ok(inside(moved, fan!.box));
  });

  it("a failing step names itself, and the document is the caller's to throw away", () => {
    const doc = dimmer();
    assert.throws(
      () =>
        runSteps(doc, [
          { command: "state.add", params: { name: "A" } },
          { command: "transition.add", params: { from: "A", to: "Nowhere" } },
        ]),
      (e: unknown) =>
        e instanceof StepError && e.index === 1 && e.command === "transition.add" && /Nowhere/.test(e.message),
    );
    assert.throws(
      () => runSteps(doc, [{ command: "state.ad" }]),
      /unknown command 'state.ad' \(did you mean state.add/,
    );
    assert.throws(
      () => runSteps(doc, [{ command: "state.add", params: { name: "B", colour: "red" } }]),
      /unknown parameter 'colour'/,
    );
    assert.throws(
      () => runSteps(doc, [{ command: "state.add", params: { name: "B", right_of: "Off", below: "Off" } }]),
      /give one of/,
    );
    assert.throws(
      () => runSteps(doc, [{ command: "state.add", params: { name: "Off" } }]),
      /already has a state 'Off'/,
    );
    assert.throws(
      () => runSteps(doc, [{ command: "transition.add", params: { from: "Off", to: "initial" } }]),
      /initial state cannot be the target/,
    );
    assert.throws(
      () => runSteps(doc, [{ command: "pseudo.add", params: { kind: "initial" } }]),
      /already has an initial state/,
    );
    assert.throws(
      () => runSteps(doc, [{ command: "transition.add", params: { from: "Off", to: "On", on: "lamp_off" } }]),
      /'lamp_off' is declared as an action/,
    );
    assert.throws(
      () => runSteps(doc, [{ command: "transition.add", params: { from: "$5", to: "On" } }]),
      /step 5 has not run yet/,
    );
  });

  it("state.set renames, replaces actions and makes room for them", () => {
    const doc = dimmer();
    const index = indexV1(doc);
    const off = resolveVertex(index, "Off");
    const h0 = vertexBox(index, off).h;
    runSteps(doc, [
      { command: "state.set", params: { state: "Off", name: "Standby", entry: ["a1", "a2", "a3", "a4", "a5", "a6"] } },
    ]);
    const after = indexV1(doc);
    assert.equal(vertexPath(after, off), "Standby");
    assert.ok(vertexBox(after, off).h > h0, "taller for six entry lines");
    assert.deepEqual(
      checkV1(doc).filter((d) => d.code === "actions-clipped"),
      [],
    );
  });

  it("timers, internal transitions, notes, delete and declarations", () => {
    const doc = dimmer();
    const out = runSteps(doc, [
      { command: "timer.add", params: { state: "On/High", event: "eCool", after: 30, unit: "s" } },
      { command: "internal.add", params: { state: "On/High", on: "eTick", do: ["count"] } },
      { command: "note.add", params: { text: "TODO: limits", todo: true, below: "Off" } },
      { command: "decl.rename", params: { name: "lamp_low", to: "lamp_dim" } },
      { command: "delete", params: { refs: ["On/High"] } },
    ]);
    assert.equal(out.declared.map((d) => d.name).join(), "eCool,eTick,count");
    const index = indexV1(doc);
    assert.equal(index.timers.size, 0, "the timer went with its state");
    assert.ok(doc.declarations.actions.some((a) => a.name === "lamp_dim"));
    assert.ok(Object.keys(doc.diagram?.notes ?? {}).length === 1);
  });

  it("options.set sets and removes the shared options", () => {
    const doc = dimmer();
    const [r] = runSteps(doc, [{ command: "options.set", params: { signal_queue: 4, trace: true } }]).results;
    assert.deepEqual(doc.options, { signalQueue: 4, trace: true });
    assert.equal(
      r!.text,
      "options: signalQueue 4, maxMicrosteps 10000 (default), debugInfo false (default), trace true",
    );
    runSteps(doc, [{ command: "options.set", params: { signal_queue: null, trace: null, debug_info: false } }]);
    assert.deepEqual(doc.options, { debugInfo: false });
    runSteps(doc, [{ command: "options.set", params: { debug_info: null } }]);
    assert.equal(doc.options, undefined, "an empty options section goes");
    const fails = (params: unknown, re: RegExp) =>
      assert.throws(
        () => runSteps(structuredClone(doc), [{ command: "options.set", params }]),
        (e: unknown) => e instanceof StepError && re.test(e.message),
      );
    fails({}, /give signal_queue, max_microsteps, debug_info or trace/);
    fails({ signal_queue: -1 }, /signal_queue/);
    fails({ trace: "yes" }, /trace/);
    fails({ signalQueue: 4 }, /unknown parameter 'signalQueue'/);
  });

  it("target.set changes one generator's settings, which generate reads", () => {
    const doc = dimmer();
    const [r] = runSteps(doc, [
      {
        command: "target.set",
        params: { target: "c", select: true, out: "gen\\c", settings: { prefix: "dim_" }, trace: true },
      },
    ]).results;
    assert.deepEqual(doc.targets, { c: { out: "gen/c", prefix: "dim_", trace: true } });
    assert.equal(doc.target, "c");
    assert.equal(r!.text, 'targets.c: out "gen/c", prefix "dim_", trace true (selected)');
    const files = generateFiles(doc, "c").files.map((f) => f.name);
    assert.deepEqual(files, ["dim.h", "dim.c"]);
    assert.match(generateFiles(doc, "c").files[1]!.text, /dim_trace\(/, "the target's trace override is read");
    // null and "" remove; the last setting takes the target's section with it
    runSteps(doc, [
      { command: "target.set", params: { target: "c", out: null, settings: { prefix: "" }, trace: null } },
    ]);
    assert.equal(doc.targets, undefined);
    const [py] = runSteps(doc, [
      { command: "target.set", params: { target: "python", settings: { className: "Dimmer" } } },
    ]).results;
    assert.match(py!.text, /^targets\.python: className "Dimmer" \(not selected: the machine generates c\)$/);
    runSteps(doc, [{ command: "target.set", params: { target: "c", select: false } }]);
    assert.equal(doc.target, undefined);
    const fails = (params: unknown, re: RegExp) =>
      assert.throws(
        () => runSteps(structuredClone(doc), [{ command: "target.set", params }]),
        (e: unknown) => e instanceof StepError && re.test(e.message),
      );
    fails({ target: "c", settings: { className: "X" } }, /c has no setting 'className' \(it has prefix, file;/);
    fails({ target: "cobol" }, /target/);
    fails({ target: "c" }, /give select, out, settings, debug_info or trace/);
  });

  it("every command has a description and a closed parameter schema", () => {
    for (const c of AGENT_COMMANDS) {
      assert.ok(c.doc.length > 20, c.id);
      assert.equal((c.params as { additionalProperties?: boolean }).additionalProperties, false, c.id);
    }
    assert.equal(findCommands("timer", 1)[0]!.id, "timer.add");
    assert.equal(findCommands("transition.add", 1)[0]!.id, "transition.add");
  });

  it("edits a converted repository model without breaking it", () => {
    const doc = model("examples/dimmer.ufsm");
    runSteps(doc, [
      { command: "state.add", params: { name: "Boost", in: "On", below: "On/100%", entry: ["lamp_boost"] } },
      { command: "transition.add", params: { from: "On/100%", to: "Boost", on: "eLong" } },
    ]);
    assert.deepEqual(
      checkV1(doc).filter((d) => d.severity === "error"),
      [],
    );
  });
});

describe("agent simulate", () => {
  it("prints the run and the active leaf states", () => {
    const text = simulate(dimmer(), ["eButton", "eButton", { guards: { is_hot: true } }, "eButton", "eNope", "eOff"]);
    const expected = [
      "-> reset",
      "   enter Off",
      "   call  lamp_off",
      "   active: Off",
      "-> eButton",
      "   exit  Off",
      /take {2}t\d+ Off -> On/,
      "   enter On",
      "   enter On/Low",
      "   call  lamp_low",
      "   active: On/Low",
      "-> eButton",
      "   exit  On/Low",
      /take {2}t\d+ On\/Low -> On\/High/,
      "   enter On/High",
      "   call  lamp_high",
      "   active: On/High",
      "   guards: is_hot=true",
      "-> eButton",
      "   exit  On/High",
      /take {2}t\d+ On\/High -> On\/Low/,
      "   emit  sDimmed",
      "   enter On/Low",
      "   call  lamp_low",
      "-> signal sDimmed",
      "   active: On/Low",
      "   error unknown-event: unknown event 'eNope'",
    ];
    const lines = text.split("\n");
    expected.forEach((e, i) => (typeof e === "string" ? assert.equal(lines[i], e) : assert.match(lines[i]!, e)));
    assert.equal(lines.at(-1), "   active: Off");
  });

  it("keeps the run as a trace that replays, with guard changes and errors as the editor records them", () => {
    const doc = dimmer();
    const events = [
      "eButton",
      { guards: { is_hot: true } },
      "eButton",
      { guards: { is_hot: false } },
      "eButton",
      "eNope",
      "eOff",
    ];
    const trace = simulateTrace(doc, events, { model: "dimmer.ufsm", doc: "the dimmer" });
    assert.deepEqual(trace, {
      model: "dimmer.ufsm",
      doc: "the dimmer",
      steps: [
        { reset: true, expect: ["lamp_off"], active: ["Off"] },
        { send: "eButton", expect: ["lamp_low"], active: ["Low"] },
        { guards: { is_hot: true }, send: "eButton", expect: [], active: ["Low"] },
        { guards: { is_hot: false }, send: "eButton", expect: ["lamp_high"], active: ["High"] },
        { send: "eNope", error: "unknown-event" },
        { send: "eOff", expect: ["lamp_off"], active: ["Off"] },
      ],
    });
    assert.deepEqual(replayTrace(doc, parseTrace(formatTrace(trace))), { passed: true, steps: 6, failures: [] });
    // the initial guard values are the reset step's
    const hot = simulateTrace(doc, ["eButton"], { model: "m", guards: { is_hot: true } });
    assert.deepEqual(hot.steps[0]!.guards, { is_hot: true });
    // options the run changed go into the trace; the model's own do not
    const t2 = simulateTrace(doc, ["eButton"], { model: "m", signalQueue: 2, maxMicrosteps: 10000 });
    assert.deepEqual(t2.options, { signalQueue: 2 });
    // guard changes after the last event check nothing, so they are left out
    assert.equal(simulateTrace(doc, ["eButton", { guards: { is_hot: true } }], { model: "m" }).steps.length, 2);
  });

  it("replays a repository trace and formats what differs", () => {
    const doc = model("tests/models/test_timers.ufsm");
    const trace = parseTrace(readFileSync(join(repo, "tests/traces/test_timers.json"), "utf8"));
    assert.equal(replayTrace(doc, trace).passed, true);
    trace.steps[0]!.expect = ["wrong"];
    const r = replayTrace(doc, trace);
    assert.equal(r.passed, false);
    assert.match(
      r.failures[0]!,
      /^step 0 \(reset\): action trace differs\n {4}expected: wrong\n {4}actual: {3}stop:travel/,
    );
  });
});

/** An in-memory host, like the headless one without files. */
class MemoryHost implements AgentHost {
  readonly mode = "headless" as const;
  m: AgentMachine | undefined;
  undos: UfsmDocument[] = [];
  current() {
    return this.m;
  }
  edit<R>(recipe: (doc: UfsmDocument) => R): R {
    const work = structuredClone(this.m!.doc);
    const out = recipe(work);
    this.undos.push(this.m!.doc);
    this.m = { ...this.m!, doc: work, dirty: true };
    return out;
  }
  undo() {
    const d = this.undos.pop();
    if (!d) return false;
    this.m = { ...this.m!, doc: d };
    return true;
  }
  redo() {
    return false;
  }
  async open() {
    this.m = { doc: dimmer(), path: "/x/dimmer.ufsm", dirty: false };
  }
  async save() {
    return "/x/dimmer.ufsm";
  }
  newMachine(name: string) {
    this.m = { doc: newDocument(name), dirty: true };
  }
  written: string[] = [];
  async writeGenerated(dir: string, files: { name: string }[]) {
    this.written = files.map((f) => `${dir}/${f.name}`);
    return this.written;
  }
}

describe("agent tools", () => {
  const steps: Step[] = [
    { command: "pseudo.add", params: { kind: "initial" } },
    { command: "state.add", params: { name: "A", right_of: "$0" } },
    { command: "transition.add", params: { from: "$0", to: "A" } },
  ];

  it("batch is one undo step, all or nothing, and reports the findings", async () => {
    const host = new MemoryHost();
    assert.match((await callTool(host, "inspect_machine")).content[0]!.type, /text/);
    assert.equal((await callTool(host, "inspect_machine")).isError, true, "no machine yet");
    await callTool(host, "new_machine", { name: "m" });
    const ok = await callTool(host, "batch", { commands: steps });
    assert.equal(ok.isError, undefined);
    const okText = (ok.content[0] as { text: string }).text;
    assert.match(okText, /^0: initial/);
    assert.match(okText, /problems now: 0 errors, 0 warnings/);
    assert.equal(host.undos.length, 1);

    const bad = await callTool(host, "batch", {
      commands: [
        { command: "state.add", params: { name: "B" } },
        { command: "state.add", params: { name: "B" } },
      ],
    });
    assert.equal(bad.isError, true);
    assert.match(
      (bad.content[0] as { text: string }).text,
      /step 1 \(state.add\) failed: .*already has a state 'B'[\s\S]*step 0 was rolled back/,
    );
    assert.equal(indexV1(host.m!.doc).vertices.size, 2, "nothing of the failed batch is kept");

    const dry = await callTool(host, "batch", {
      commands: [{ command: "state.add", params: { name: "C" } }],
      dry_run: true,
    });
    assert.match((dry.content[0] as { text: string }).text, /^dry run/);
    assert.equal(indexV1(host.m!.doc).vertices.size, 2);
    assert.equal((await callTool(host, "undo")).isError, undefined);
    assert.equal(indexV1(host.m!.doc).vertices.size, 0);
  });

  it("a new finding is reported with its element and location", async () => {
    const host = new MemoryHost();
    host.newMachine("m");
    const r = await callTool(host, "batch", {
      commands: [
        { command: "state.add", params: { name: "Lonely" } },
        { command: "state.add", params: { name: "Other" } },
      ],
    });
    assert.match((r.content[0] as { text: string }).text, /new: warning no-initial: .*\[region root \(r0\)\]/);
  });

  it("inspect, find_commands, simulate and generate", async () => {
    const host = new MemoryHost();
    await host.open();
    const ins = (await callTool(host, "inspect_machine")).content[0] as { text: string };
    assert.match(ins.text, /machine "dimmer"/);
    assert.match(ins.text, /s\d+ {2}"Low" {2}\[\d+,\d+ \d+x\d+\] {2}entry: lamp_low\(\)/);
    assert.match(ins.text, /On\/Low -> On\/High {2}eButton \[!is_hot\(\)\]/);
    assert.match(ins.text, /problems: none/);
    const sub = (await callTool(host, "inspect_machine", { state: "On", layout: false })).content[0] as {
      text: string;
    };
    assert.doesNotMatch(sub.text, /"Off"/);
    assert.doesNotMatch(sub.text, /\[\d+,\d+/);
    const found = (await callTool(host, "find_commands", { query: "add state" })).content[0] as { text: string };
    assert.match(found.text, /^state\.add \{name, in\?/);
    const sim = (await callTool(host, "simulate", { events: ["eButton"] })).content[0] as { text: string };
    assert.match(sim.text, /active: On\/Low/);
    const gen = await callTool(host, "generate", { target: "python" });
    assert.equal(gen.isError, undefined);
    assert.deepEqual(host.written, ["./dimmer.py"]);
    const preview = (await callTool(host, "generate", { target: "c", preview: true })).content[0] as { text: string };
    assert.match(preview.text, /===== dimmer\.h/);
  });

  it("inspect_machine shows the options and code generator settings that are set", async () => {
    const host = new MemoryHost();
    await host.open();
    const before = ((await callTool(host, "inspect_machine")).content[0] as { text: string }).text;
    assert.doesNotMatch(before, /^options:|^targets\./m);
    await callTool(host, "batch", {
      commands: [
        { command: "options.set", params: { signal_queue: 8 } },
        { command: "target.set", params: { target: "python", select: true, out: "gen" } },
      ],
    });
    const after = ((await callTool(host, "inspect_machine")).content[0] as { text: string }).text;
    assert.match(after, /^machine "dimmer": .*, target python/);
    assert.match(after, /^options: signalQueue 8$/m);
    assert.match(after, /^targets\.python: out "gen" \(selected\)$/m);
  });

  it("simulate as_trace gives trace JSON that run_trace replays on the current machine", async () => {
    const host = new MemoryHost();
    await host.open();
    const t = (r: { content: unknown[] }) => (r.content[0] as { text: string }).text;
    const json = t(await callTool(host, "simulate", { events: ["eButton", "eButton"], as_trace: true }));
    const trace = parseTrace(json);
    assert.equal(trace.model, "dimmer.ufsm", "the model's file name by default");
    assert.equal(trace.steps.length, 3);
    assert.equal(json, formatTrace(trace), "in the layout of tests/traces");
    const named = parseTrace(
      t(
        await callTool(host, "simulate", {
          events: [],
          as_trace: true,
          trace_model: "../models/dimmer.ufsm",
          trace_doc: "starts in Off",
        }),
      ),
    );
    assert.deepEqual([named.model, named.doc], ["../models/dimmer.ufsm", "starts in Off"]);

    const pass = await callTool(host, "run_trace", { trace: JSON.parse(json) });
    assert.equal(pass.isError, undefined);
    assert.equal(t(pass), "passed: 3 steps");
    // the model path is not read, and may be left out
    const { model: _, ...noModel } = JSON.parse(json) as Record<string, unknown>;
    assert.equal(t(await callTool(host, "run_trace", { trace: noModel })), "passed: 3 steps");

    const wrong = JSON.parse(json) as { steps: { expect?: string[]; active?: string[] }[] };
    wrong.steps[2]!.expect = ["lamp_low"];
    wrong.steps[2]!.active = ["Off"];
    const failed = await callTool(host, "run_trace", { trace: wrong });
    assert.equal(failed.isError, undefined, "a failing trace is a result, not a tool error");
    assert.match(
      t(failed),
      /^failed: 2 differences in 3 steps\nstep 2 \(send eButton\): action trace differs\n {4}expected: lamp_low\n {4}actual: {3}lamp_high\nstep 2 \(send eButton\): 'Off' is not active/,
    );

    const bad = await callTool(host, "run_trace", { trace: { steps: [{ send: "eButton" }] } });
    assert.equal(bad.isError, true);
    assert.match(t(bad), /^not a trace: steps\[0\]: a reset or send step needs `expect`/);
    assert.equal((await callTool(host, "run_trace", { trace: [] })).isError, true, "an object");
  });

  it("bad arguments and unknown tools are error results", async () => {
    const host = new MemoryHost();
    host.newMachine("m");
    assert.match(((await callTool(host, "nope")).content[0] as { text: string }).text, /unknown tool/);
    const r = await callTool(host, "simulate", { events: "eX" });
    assert.equal(r.isError, true);
    assert.equal((await callTool(host, "screenshot")).isError, true, "a host without a renderer says so");
  });

  it("begin_work and end_work reach a host that shows them, and answer on one that does not", async () => {
    const said: string[] = [];
    class Shown extends MemoryHost {
      beginWork(what: string) {
        said.push(`begin ${what}`);
      }
      endWork() {
        said.push("end");
      }
    }
    const host = new Shown();
    assert.equal((await callTool(host, "begin_work", { what: "adding the fault states" })).isError, undefined);
    assert.equal((await callTool(host, "end_work")).isError, undefined);
    assert.deepEqual(said, ["begin adding the fault states", "end"]);
    assert.equal((await callTool(host, "begin_work", {})).isError, true, "what is required");
    const plain = new MemoryHost();
    assert.equal((await callTool(plain, "begin_work", { what: "x" })).isError, undefined);
    assert.equal((await callTool(plain, "end_work")).isError, undefined);
  });

  it("what the user changed between two calls is told once, and an edit sent without knowing it is refused", async () => {
    // a host with a user: it remembers the machine as each call left it, as the editor does
    class Shared extends MemoryHost {
      seen: { doc: UfsmDocument | undefined } | undefined;
      userChange() {
        const was = this.seen;
        this.seen = undefined;
        return was?.doc && was.doc !== this.m?.doc ? ({ kind: "edited", before: was.doc } as const) : undefined;
      }
      async call(name: string, args: Record<string, unknown> = {}) {
        const r = await callTool(this, name, args);
        this.seen = { doc: this.m?.doc };
        return r;
      }
      user(recipe: (doc: UfsmDocument) => void) {
        const work = structuredClone(this.m!.doc);
        recipe(work);
        this.m = { ...this.m!, doc: work };
      }
    }
    const all = (r: { content: unknown[] }) => r.content.map((c) => (c as { text?: string }).text ?? "").join("\n");
    const host = new Shared();
    host.m = { doc: dimmer(), dirty: false };
    assert.doesNotMatch(all(await host.call("inspect_machine")), /the user changed/, "nothing to tell at first");
    const add = { commands: [{ command: "state.add", params: { name: "Fault", below: "Off" } }] };

    host.user((doc) => runSteps(doc, [{ command: "state.set", params: { state: "Off", name: "Standby" } }]));
    const refused = await host.call("batch", add);
    assert.equal(refused.isError, true);
    assert.match(all(refused), /batch was not run, nothing was changed/);
    assert.match(all(refused), /the user changed the machine since your last call \(the model too\)/);
    assert.match(all(refused), /Standby/, "it says what changed");
    assert.equal(indexV1(host.m.doc).vertices.size, indexV1(dimmer()).vertices.size, "nothing was added");
    const again = await host.call("batch", {
      commands: [{ command: "state.add", params: { name: "Fault", below: "Standby" } }],
    });
    assert.equal(again.isError, undefined, "told once: the call runs when sent again");
    assert.doesNotMatch(all(again), /the user changed/);

    // a call that only reads runs, with the note after its own reply
    const nudge = (doc: UfsmDocument) =>
      void runSteps(doc, [{ command: "vertex.move", params: { vertex: "Fault", dx: 40 } }]);
    host.user(nudge);
    const read = await host.call("inspect_machine");
    assert.equal(read.isError, undefined);
    assert.match((read.content[0] as { text: string }).text, /^machine "dimmer"/);
    assert.match(all(read), /the user changed the machine since your last call \(the drawing only\)/);

    // a dry run changes nothing, so it runs; undo would take back the user's change, so it does not
    host.user(nudge);
    assert.equal(
      (await host.call("batch", { commands: [{ command: "state.add", params: { name: "Spare" } }], dry_run: true }))
        .isError,
      undefined,
    );
    host.user(nudge);
    const undo = await host.call("undo");
    assert.equal(undo.isError, true);
    assert.match(all(undo), /would now undo or redo the user's change/);

    // an edit the user took back leaves nothing to tell
    host.user(() => {});
    const same = await host.call("call_command", { id: "vertex.move", params: { vertex: "Fault", dx: 10 } });
    assert.equal(same.isError, undefined);

    // another machine made current
    class Tabs extends MemoryHost {
      userChange() {
        return { kind: "switched" } as const;
      }
    }
    const tabs = new Tabs();
    tabs.m = { doc: dimmer(), path: "/x/dimmer.ufsm", dirty: false };
    const switched = await callTool(tabs, "batch", add);
    assert.equal(switched.isError, true);
    assert.match(
      all(switched),
      /made another machine the current one since your last call: "dimmer" \(file \/x\/dimmer.ufsm\)/,
    );
  });

  it("every tool has a closed input schema and a title", () => {
    for (const t of AGENT_TOOLS) {
      assert.equal((t.inputSchema as { additionalProperties?: boolean }).additionalProperties, false, t.name);
      assert.ok(t.annotations.title, t.name);
    }
  });
});

describe("agent placement and replies (review 2026-11-29)", () => {
  const t = (r: { content: unknown[] }) => (r.content[0] as { text: string }).text;
  const boxOf = (doc: UfsmDocument, ref: string) => {
    const index = indexV1(doc);
    return vertexBox(index, resolveVertex(index, ref));
  };
  const centreY = (b: Box) => b.y + b.h / 2;
  const centreX = (b: Box) => b.x + b.w / 2;

  it("above and left_of never land on the other side: the band's contents move to make room", () => {
    const doc = newDocument("m");
    runSteps(doc, [
      { command: "state.add", params: { name: "A" } },
      { command: "transition.add", params: { from: "A", to: "A", on: "eSelf" } },
      { command: "note.add", params: { text: "about A", below: "A" } },
      { command: "state.add", params: { name: "B", above: "A" } },
      { command: "state.add", params: { name: "C", left_of: "A" } },
    ]);
    const a = boxOf(doc, "A"),
      b = boxOf(doc, "B"),
      c = boxOf(doc, "C");
    assert.equal(b.y + b.h + 100, a.y, "B is above A at the gap");
    assert.equal(centreX(b), centreX(a));
    assert.equal(c.x + c.w + 100, a.x, "C is left of A at the gap");
    assert.equal(centreY(c), centreY(a));
    assert.ok(b.y >= 20 && c.x >= 20, "inside the sheet");
    const note = Object.values(doc.diagram!.notes!)[0]!;
    assert.ok(note.y > a.y + a.h, "the note moved with A");

    // in a composite state: the state grows, its contents move down, everything stays inside
    const d = dimmer();
    runSteps(d, [{ command: "state.add", params: { name: "Mid", in: "On", above: "On/Low", entry: ["x1", "x2"] } }]);
    const index = indexV1(d);
    const on = vertexBox(index, resolveVertex(index, "On"));
    const low = vertexBox(index, resolveVertex(index, "On/Low")),
      mid = vertexBox(index, resolveVertex(index, "On/Mid"));
    assert.ok(mid.y + mid.h + 100 <= low.y, "Mid above Low, after it grew for its entry lines");
    for (const name of ["On/Low", "On/High", "On/Mid", "On/initial"])
      assert.ok(inside(vertexBox(index, resolveVertex(index, name)), on), name);
    assert.deepEqual(
      checkV1(d).filter((x) => x.severity === "error"),
      [],
    );
  });

  it("a reference outside the region with no room is an error, not a placement on the wrong side", () => {
    const doc = dimmer();
    assert.throws(
      () => runSteps(doc, [{ command: "state.add", params: { name: "X", in: "On", above: "Off" } }]),
      /no room above 'Off' inside On \(it is outside this region\)/,
    );
    // a reference inside a state of the region moves with the contents: room is made
    runSteps(doc, [{ command: "state.add", params: { name: "X", above: "On/Low" } }]);
    const x = boxOf(doc, "X"),
      on = boxOf(doc, "On"),
      low = boxOf(doc, "On/Low");
    assert.ok(x.y + x.h + 100 <= low.y && x.y + x.h < on.y, "above Low and above On");
  });

  it("right_of centres exactly on the reference, also when the heights differ", () => {
    const doc = newDocument("m");
    runSteps(doc, [
      { command: "pseudo.add", params: { kind: "initial" } },
      { command: "state.add", params: { name: "A", right_of: "$0" } },
      {
        command: "state.add",
        params: { name: "B", right_of: "A", entry: ["act_b1", "act_b2", "act_b3", "act_b4", "act_b5"] },
      },
      { command: "state.add", params: { name: "C", right_of: "B" } },
      { command: "state.add", params: { name: "D", right_of: "C", entry: ["act_d1"] } },
      { command: "state.add", params: { name: "E", entry: ["act_e1", "act_e2", "act_e3"] } },
      { command: "transition.add", params: { from: "$0", to: "A" } },
      { command: "transition.add", params: { from: "A", to: "B", on: "e1" } },
      { command: "transition.add", params: { from: "B", to: "C", on: "e2" } },
      { command: "transition.add", params: { from: "C", to: "D", on: "e3" } },
      { command: "transition.add", params: { from: "D", to: "E", on: "e4" } },
    ]);
    const ys = ["A", "B", "C", "D", "E"].map((n) => centreY(boxOf(doc, n)));
    assert.deepEqual(new Set(ys).size, 1, `one centre line: ${ys.join(", ")}`);
    assert.deepEqual(
      checkV1(doc).filter((x) => x.code === "route-jog"),
      [],
    );
    // a height the agent gave is kept
    runSteps(doc, [{ command: "state.add", params: { name: "F", below: "A", h: 90, w: 170 } }]);
    assert.deepEqual([boxOf(doc, "F").w, boxOf(doc, "F").h], [170, 90]);
  });

  it("parameters have bounds; max_microsteps is at least 1", () => {
    const fails = (step: Step, re: RegExp) =>
      assert.throws(
        () => runSteps(dimmer(), [step]),
        (e: unknown) => e instanceof StepError && re.test(e.message),
      );
    fails({ command: "state.add", params: { name: "X", right_of: "Off", gap: 1e9 } }, /gap/);
    fails({ command: "state.add", params: { name: "X", gap: -5, right_of: "Off" } }, /gap/);
    fails({ command: "state.add", params: { name: "X", at: { x: 1e9, y: 0 } } }, /at\.x/);
    fails({ command: "state.add", params: { name: "X", w: 5 } }, /w/);
    fails({ command: "state.add", params: { name: "X", h: 1e6 } }, /h/);
    fails({ command: "vertex.move", params: { vertex: "Off", dx: 1e9 } }, /dx/);
    fails({ command: "vertex.move", params: { vertex: "Off", x: -10 } }, /x/);
    fails({ command: "vertex.resize", params: { vertex: "Off", w: 1e9 } }, /w/);
    fails({ command: "options.set", params: { max_microsteps: 0 } }, /max_microsteps/);
    const doc = dimmer();
    runSteps(doc, [{ command: "options.set", params: { max_microsteps: 1 } }]);
    assert.equal(doc.options?.maxMicrosteps, 1);
  });

  it('the string guard "in:$N" names the state step N created; "root" always means the root region', () => {
    const doc = dimmer();
    const out = runSteps(doc, [
      { command: "state.add", params: { name: "root", below: "Off" } },
      { command: "transition.add", params: { from: "Off", to: "$0", on: "eGo", guard: ["!in:$0", "in:On"] } },
      { command: "state.add", params: { name: "Z", in: "root" } },
    ]);
    const index = indexV1(doc);
    const tr = doc.machine.transitions.find((x) => x.id === out.results[1]!.id)!;
    assert.deepEqual(tr.guard, [{ in: out.results[0]!.id, not: true }, { in: resolveVertex(index, "On") }]);
    assert.equal(index.vertices.get(out.results[2]!.id!)!.region.id, doc.machine.root.id);
    assert.match(out.results[2]!.text, /"root" always means it; .*in: "s\d+"/);
  });

  it("transition.layout reset makes a route automatic; vertex.move and inspect_machine show pinned ends", async () => {
    const host = new MemoryHost();
    await host.open();
    const doc = host.m!.doc;
    const index = indexV1(doc);
    const t2 = doc.machine.transitions.find(
      (x) => x.from === resolveVertex(index, "Off") && x.to === resolveVertex(index, "On"),
    )!;
    const off = vertexBox(index, t2.from);
    setEdgeEnd(doc, t2.id, "from", { x: off.x + off.w, y: off.y + 20 });
    const ins = t(await callTool(host, "inspect_machine"));
    assert.match(ins, new RegExp(`${t2.id} {2}Off -> On {2}eButton {2}\\(pinned: from right 20\\)`));
    const moved = t(
      await callTool(host, "batch", { commands: [{ command: "vertex.move", params: { vertex: "Off", dy: 100 } }] }),
    );
    assert.match(
      moved,
      new RegExp(`${t2.id} \\(pinned: from right 20\\) keeps its ends .*transition.layout \\{reset: true\\}`),
    );
    // route: s leaves an S route alone; reset clears what was pinned
    await callTool(host, "batch", {
      commands: [{ command: "transition.layout", params: { transition: t2.id, route: "s" } }],
    });
    assert.ok(
      host.m!.doc.diagram!.transitions[t2.id]!.route === "s" && "from" in host.m!.doc.diagram!.transitions[t2.id]!,
    );
    const reset = t(
      await callTool(host, "batch", {
        commands: [{ command: "transition.layout", params: { transition: t2.id, reset: true } }],
      }),
    );
    assert.match(reset, new RegExp(`laid out ${t2.id}: S route, automatic`));
    assert.deepEqual(host.m!.doc.diagram!.transitions[t2.id], { route: "s" });
    assert.doesNotMatch(t(await callTool(host, "inspect_machine")), /pinned/);
    // a free route goes back to automatic too
    const free = t(
      await callTool(host, "batch", {
        commands: [
          { command: "transition.layout", params: { transition: t2.id, route: "free" } },
          { command: "transition.layout", params: { transition: t2.id, reset: true } },
        ],
      }),
    );
    assert.match(free, /0: laid out t\d+: free route\n1: laid out t\d+: S route, automatic/);
  });

  it("transition.set moves a transition's source or target and keeps the rest", async () => {
    const host = new MemoryHost();
    await host.open();
    const index = indexV1(host.m!.doc);
    const t2 = host.m!.doc.machine.transitions.find(
      (x) => x.from === resolveVertex(index, "Off") && x.to === resolveVertex(index, "On"),
    )!;
    const was = structuredClone(t2);
    const order = host.m!.doc.machine.transitions.map((x) => x.id);
    const moved = t(
      await callTool(host, "batch", {
        commands: [{ command: "transition.set", params: { transition: t2.id, to: "On/High" } }],
      }),
    );
    assert.match(moved, new RegExp(`changed ${t2.id}: Off -> On/High`));
    const now = host.m!.doc.machine.transitions.find((x) => x.id === t2.id)!;
    assert.deepEqual(now, { ...was, to: resolveVertex(indexV1(host.m!.doc), "On/High") });
    assert.deepEqual(
      host.m!.doc.machine.transitions.map((x) => x.id),
      order,
    );
    const initial = [...index.vertices.values()].find((v) => v.vertex.kind === "initial")!.vertex.id;
    const refused = t(
      await callTool(host, "batch", {
        commands: [{ command: "transition.set", params: { transition: t2.id, to: initial } }],
      }),
    );
    assert.match(refused, /initial state cannot be the target/);
    assert.equal(host.m!.doc.machine.transitions.find((x) => x.id === t2.id)!.to, now.to);
  });

  it("transition.layout pins ends to sides and places the jog: a line drawn by hand", async () => {
    const host = new MemoryHost();
    host.newMachine("m");
    await callTool(host, "batch", {
      commands: [
        { command: "state.add", params: { name: "A", at: { x: 40, y: 40 } } },
        { command: "state.add", params: { name: "B", at: { x: 400, y: 240 } } },
        { command: "transition.add", params: { from: "A", to: "B", on: "eGo" } },
      ],
    });
    const id = host.m!.doc.machine.transitions[0]!.id;
    // out of A's bottom (middle), into B's left side 20 from its top: an L, which has no movable segment
    const l = t(
      await callTool(host, "batch", {
        commands: [
          {
            command: "transition.layout",
            params: { transition: id, from: { side: "bottom" }, to: { side: "left", offset: 20 } },
          },
        ],
      }),
    );
    assert.match(l, new RegExp(`laid out ${id}: pinned: from bottom 80, to left 20`));
    assert.deepEqual(host.m!.doc.diagram!.transitions[id], {
      route: "s",
      from: { side: "bottom", offset: 80 },
      to: { side: "left", offset: 20 },
    });
    const noJog = t(
      await callTool(host, "batch", {
        commands: [{ command: "transition.layout", params: { transition: id, jog: 200 } }],
      }),
    );
    assert.match(noJog, /no movable segment now/);
    // into B's top instead: an S with a horizontal movable segment, placed at y 200
    await callTool(host, "batch", {
      commands: [{ command: "transition.layout", params: { transition: id, to: { side: "top" }, jog: 200 } }],
    });
    const g = edgeGeometry(indexV1(host.m!.doc), id)!;
    assert.ok(
      g.points.some((p, i) => i > 0 && p.y === 200 && g.points[i - 1]!.y === 200),
      JSON.stringify(g.points),
    );
    const beyond = t(
      await callTool(host, "batch", {
        commands: [{ command: "transition.layout", params: { transition: id, from: { side: "left", offset: 500 } } }],
      }),
    );
    assert.match(beyond, /offset 500 is beyond the left side, which is 80 long/);
    // the label at an absolute place, and it follows its line after that
    await callTool(host, "batch", {
      commands: [{ command: "transition.layout", params: { transition: id, label: { x: 300, y: 100 } } }],
    });
    const box = transitionLabelBox(indexV1(host.m!.doc), host.m!.doc.machine.transitions[0]!)!;
    assert.deepEqual([box.x, box.y], [300, 100]);
  });

  it("many new readability warnings are one line; errors and other warnings stay listed", async () => {
    const host = new MemoryHost();
    host.newMachine("m");
    const r = t(
      await callTool(host, "batch", {
        commands: ["A", "B", "C", "D"].map((name, i) => ({
          command: "state.add",
          params: { name, at: { x: 40 + 10 * i, y: 40 + 10 * i } },
        })),
      }),
    );
    assert.match(r, /new: warning no-initial/);
    assert.match(
      r,
      /new: \d+ readability warnings \(states-too-close \d+[^)]*\): run layout\.region on the region, then look at a screenshot/,
    );
    assert.doesNotMatch(r, /new: warning states-too-close/);
    assert.match(t(await callTool(host, "inspect_machine")), /warning states-too-close/, "inspect lists them all");
  });

  it("batch and call_command with machine refuse to edit another machine", async () => {
    const host = new MemoryHost();
    await host.open();
    const step = { command: "state.add", params: { name: "Extra" } };
    const n = indexV1(host.m!.doc).vertices.size;
    const wrong = await callTool(host, "batch", { commands: [step], machine: "other" });
    assert.equal(wrong.isError, true);
    assert.match(
      t(wrong),
      /^the current machine is "dimmer" \(file \/x\/dimmer\.ufsm\), not "other"; nothing was changed/,
    );
    const one = await callTool(host, "call_command", { id: "state.add", params: { name: "X" }, machine: "other" });
    assert.equal(one.isError, true);
    assert.equal(indexV1(host.m!.doc).vertices.size, n);
    for (const machine of ["dimmer", "/x/dimmer.ufsm", "dimmer.ufsm"])
      assert.equal(
        (await callTool(host, "batch", { commands: [step], machine, dry_run: true })).isError,
        undefined,
        machine,
      );
    assert.equal(
      (await callTool(host, "call_command", { id: "state.add", params: { name: "X" }, machine: "dimmer" })).isError,
      undefined,
    );
  });

  it("timers read as 'timer name (id): after 30 s -> event'; a single named region is named by its path", async () => {
    const host = new MemoryHost();
    await host.open();
    const r = t(
      await callTool(host, "batch", {
        commands: [
          { command: "timer.add", params: { state: "On/High", event: "eCool", after: 30, unit: "s" } },
          { command: "timer.add", params: { state: "Off", event: "ePoll", every: 500, unit: "ms", name: "poll" } },
          { command: "region.set", params: { region: "On", name: "Level" } },
        ],
      }),
    );
    assert.match(r, /2: region On\/Level \(r\d+\)/);
    const ins = t(await callTool(host, "inspect_machine"));
    assert.match(ins, /timer timer1 \(tm\d+\): after 30 s -> eCool/);
    assert.match(ins, /timer poll \(tm\d+\): every 500 ms -> ePoll/);
    assert.doesNotMatch(ins, /t\//);
    const index = indexV1(host.m!.doc);
    const level = resolveRegion(index, "On/Level");
    assert.ok("region" in level && level.region.name === "Level");
    assert.equal(vertexPath(index, resolveVertex(index, "On/Level/Low")), "On/Low");
  });
});

describe("agent band heights and notes", () => {
  const t = (r: { content: unknown[] }) => (r.content[0] as { text: string }).text;
  /** dimmer with On split into Level and Fan, a note over Fan's state, laid out. */
  function banded(): UfsmDocument {
    const doc = dimmer();
    runSteps(doc, [
      { command: "region.set", params: { region: "On", name: "Level" } },
      { command: "region.add", params: { state: "On", name: "Fan" } },
      { command: "region.add", params: { state: "On", name: "Pump" } },
      { command: "pseudo.add", params: { kind: "initial", in: "On/Fan" } },
      { command: "state.add", params: { name: "Spin", in: "On/Fan" } },
      { command: "transition.add", params: { from: "On/Fan/initial", to: "On/Fan/Spin" } },
      { command: "pseudo.add", params: { kind: "initial", in: "On/Pump" } },
      { command: "state.add", params: { name: "Run", in: "On/Pump" } },
      { command: "transition.add", params: { from: "On/Pump/initial", to: "On/Pump/Run" } },
      { command: "layout.region", params: {} },
    ]);
    return doc;
  }
  const bands = (doc: UfsmDocument): Box[] => {
    const index = indexV1(doc);
    const on = index.vertices.get(resolveVertex(index, "On"))!.vertex;
    assert.equal(on.kind, "state");
    return regionBoxes(index, on as Extract<typeof on, { kind: "state" }>).map((b) => b.box);
  };

  it("region.set height sizes one band; the state and the bands below follow with their contents", () => {
    const doc = banded();
    const index = indexV1(doc);
    const [, fan0, pump0] = bands(doc);
    const on0 = vertexBox(index, resolveVertex(index, "On"));
    const run0 = vertexBox(index, resolveVertex(index, "On/Pump/Run"));
    const reply = runSteps(doc, [{ command: "region.set", params: { region: "On/Fan", height: fan0!.h + 200 } }]);
    assert.match(reply.results[0]!.text, /band \[\d+,\d+ \d+x\d+\]; On \[/);
    const after = indexV1(doc);
    const [, fan1, pump1] = bands(doc);
    assert.equal(fan1!.h, fan0!.h + 200);
    assert.equal(pump1!.h, pump0!.h, "the band below keeps its height");
    assert.equal(pump1!.y, pump0!.y + 200);
    assert.equal(vertexBox(after, resolveVertex(after, "On")).h, on0.h + 200);
    assert.equal(vertexBox(after, resolveVertex(after, "On/Pump/Run")).y, run0.y + 200, "contents move with the band");
    // shrinking stops at what the contents need, and says so
    const small = runSteps(doc, [{ command: "region.set", params: { region: "On/Fan", height: 40 } }]);
    assert.match(small.results[0]!.text, /its contents need \d+/);
    const [, fan2, pump2] = bands(doc);
    const spin = vertexBox(indexV1(doc), resolveVertex(indexV1(doc), "On/Fan/Spin"));
    assert.ok(fan2!.y + fan2!.h >= spin.y + spin.h, "the band still holds its state");
    assert.equal(pump2!.h, pump0!.h);
    assert.equal(pump2!.y, fan2!.y + fan2!.h);
    assert.deepEqual(checkV1(doc), []);
    // a region on a sheet of its own has no band
    runSteps(doc, [{ command: "region.set", params: { region: "On/Fan", own_sheet: true } }]);
    assert.throws(
      () => runSteps(doc, [{ command: "region.set", params: { region: "On/Fan", height: 300 } }]),
      /sheet of its own/,
    );
  });

  it("inspect_machine shows bands and notes, flags a note over a state; vertex.move moves a note", async () => {
    const host = new MemoryHost();
    await host.open();
    host.m = { ...host.m!, doc: banded() };
    const spin = vertexBox(indexV1(host.m.doc), resolveVertex(indexV1(host.m.doc), "On/Fan/Spin"));
    await callTool(host, "batch", {
      commands: [
        { command: "note.add", params: { text: "why it spins\nmore", in: "On/Fan", at: { x: spin.x, y: spin.y } } },
      ],
    });
    const ins = t(await callTool(host, "inspect_machine"));
    assert.match(ins, /region r\d+ "Fan" {2}band \[\d+,\d+ \d+x\d+\]/);
    assert.match(ins, /sheets:\n {2}1 "dimmer" region r0: 8 lines, \d+ straight, \d+ jogs, \d+ bends, \d+ crossings/);
    const note = Object.keys(host.m.doc.diagram!.notes!)[0]!;
    assert.match(ins, new RegExp(`${note} note in On/Fan {2}\\[[^\\]]+\\] {2}"why it spins" {2}\\(over On/Fan/Spin`));
    const moved = t(
      await callTool(host, "batch", {
        commands: [{ command: "vertex.move", params: { vertex: note, x: 40, y: 640 } }],
      }),
    );
    assert.match(moved, new RegExp(`note ${note} \\[40,640 `));
    assert.doesNotMatch(t(await callTool(host, "inspect_machine")), /\(over /);
  });
});

describe("agent timers whose time the application sets", () => {
  it('timer.add takes "app" without a unit; inspect_machine says the application sets the time', () => {
    const doc = dimmer();
    runSteps(doc, [
      { command: "timer.add", params: { state: "Off", name: "retry", after: "app", event: "eRetry" } },
      { command: "timer.add", params: { state: "Off", name: "poll", every: "app", event: "ePoll" } },
    ]);
    const off = doc.machine.root.states.find((v) => v.kind === "state" && v.name === "Off");
    assert.ok(off?.kind === "state");
    assert.deepEqual(
      off.timers!.map((t) => [t.name, t.after, t.every, t.unit]),
      [
        ["retry", "app", undefined, undefined],
        ["poll", undefined, "app", undefined],
      ],
    );
    assert.deepEqual(checkV1(doc), []);
    assert.throws(
      () =>
        runSteps(doc, [{ command: "timer.add", params: { state: "Off", after: "app", unit: "s", event: "eRetry" } }]),
      /has no unit/,
    );
  });
});
