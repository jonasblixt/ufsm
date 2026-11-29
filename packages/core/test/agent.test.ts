// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Jonas Blixt <jonas@blxt.se>

/** @ufsm/core/agent: references, the edit commands and batches, placement and room, simulate, the tools over a host. */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { checkV1, indexV1, loadModel, parseV1, serializeV1, type UfsmDocument } from "../src";
import { newDocument } from "../src/edit/create";
import { regionBoxes, vertexBox, type Box } from "../src/diagram/geometry";
import {
  AGENT_COMMANDS,
  AGENT_TOOLS,
  StepError,
  callTool,
  findCommands,
  resolveRegion,
  resolveVertex,
  runSteps,
  simulate,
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

  it("bad arguments and unknown tools are error results", async () => {
    const host = new MemoryHost();
    host.newMachine("m");
    assert.match(((await callTool(host, "nope")).content[0] as { text: string }).text, /unknown tool/);
    const r = await callTool(host, "simulate", { events: "eX" });
    assert.equal(r.isError, true);
    assert.equal((await callTool(host, "screenshot")).isError, true, "a host without a renderer says so");
  });

  it("every tool has a closed input schema and a title", () => {
    for (const t of AGENT_TOOLS) {
      assert.equal((t.inputSchema as { additionalProperties?: boolean }).additionalProperties, false, t.name);
      assert.ok(t.annotations.title, t.name);
    }
  });
});
