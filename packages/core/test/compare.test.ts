// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Jonas Blixt <jonas@blxt.se>

/** compare: what changed between two versions of a machine, model changes apart from drawing changes. */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { serializeV1, type UfsmDocument } from "../src";
import { newDocument } from "../src/edit/create";
import {
  callTool,
  compareDocuments,
  comparisonText,
  runSteps,
  type AgentHost,
  type AgentMachine,
  type Step,
} from "../src/agent";

/** initial -> Off -> On { initial -> Low }, On -> Off, and a self-transition On -> On on eTick. */
function lamp(): UfsmDocument {
  const doc = newDocument("lamp");
  runSteps(doc, [
    { command: "pseudo.add", params: { kind: "initial" } },
    { command: "state.add", params: { name: "Off", right_of: "$0", entry: ["lamp_off"] } },
    { command: "state.add", params: { name: "On", right_of: "Off" } },
    { command: "pseudo.add", params: { kind: "initial", in: "On" } },
    { command: "state.add", params: { name: "Low", in: "On", right_of: "On/initial" } },
    { command: "transition.add", params: { from: "$0", to: "Off" } },
    { command: "transition.add", params: { from: "Off", to: "On", on: "eButton" } },
    { command: "transition.add", params: { from: "On", to: "Off", on: "eOff" } },
    { command: "transition.add", params: { from: "On/initial", to: "Low" } },
    { command: "transition.add", params: { from: "On", to: "On", on: "eTick", do: ["count"] } },
  ]);
  return doc;
}

/** The comparison of lamp() with lamp() after `steps`, and its text. */
function diff(steps: Step[]) {
  const before = lamp();
  const after = structuredClone(before);
  runSteps(after, steps);
  const c = compareDocuments(before, after);
  return { c, text: comparisonText(c, "HEAD:lamp.ufsm") };
}

const ONLY_DRAWING = /Only the drawing changed: the machine behaves as before/;

describe("compare", () => {
  it("finds nothing between equal versions", () => {
    const { c, text } = diff([]);
    assert.deepEqual([c.model, c.docs, c.drawing], [[], [], []]);
    assert.match(
      text,
      /^compared HEAD:lamp\.ufsm \(before\) with the open machine \(after\)\n\nsummary: no differences/,
    );
  });

  it("reports a move with absolute boxes and the vertices carried along, and says only the drawing changed", () => {
    const { c, text } = diff([{ command: "vertex.move", params: { vertex: "On", dx: 40, dy: 20 } }]);
    assert.deepEqual(c.model, []);
    assert.deepEqual(c.drawing, [
      "On (s3) moved +40,+20: [420,40 360x190] -> [460,60 360x190] (with the 2 vertices inside)",
    ]);
    assert.match(text, /summary: 0 model changes, 1 drawing change \(1 vertex moved\)/);
    assert.match(text, ONLY_DRAWING);
  });

  it("reports a resize", () => {
    const { c, text } = diff([{ command: "vertex.resize", params: { vertex: "On", w: 400 } }]);
    assert.deepEqual(c.drawing, ["On (s3) resized +40,+0: [420,40 360x190] -> [420,40 400x190]"]);
    assert.match(text, ONLY_DRAWING);
  });

  it("reports pinned ends, a jog and a label placed by hand, and unpinning", () => {
    const pinned = diff([
      { command: "transition.layout", params: { transition: "t2", from: { side: "right", offset: 20 } } },
      { command: "transition.layout", params: { transition: "t2", label: { x: 300, y: 100 } } },
      { command: "transition.layout", params: { transition: "t5", jog: -20 } },
    ]);
    assert.deepEqual(pinned.c.model, []);
    assert.equal(pinned.c.drawing.length, 2);
    assert.match(
      pinned.c.drawing[0]!,
      /^transition Off -> On \(t2\): source end pinned right 20; label placed by hand /,
    );
    assert.match(pinned.c.drawing[0]!, / -> 300,\d+$/);
    assert.equal(pinned.c.drawing[1], "transition On -> On (t5): jog set at y -20");
    assert.match(pinned.text, /\(2 routes changed, 1 label moved\)/);
    assert.match(pinned.text, ONLY_DRAWING);

    // the other way round: from the pinned version back to the automatic one
    const before = lamp();
    runSteps(before, [
      { command: "transition.layout", params: { transition: "t2", from: { side: "right", offset: 20 } } },
    ]);
    const c = compareDocuments(before, lamp());
    assert.deepEqual(c.drawing, ["transition Off -> On (t2): source end unpinned (was right 20)"]);
  });

  it("reports a region put on its own sheet once, not each vertex in it", () => {
    const { c } = diff([{ command: "region.set", params: { region: "On", own_sheet: true } }]);
    assert.deepEqual(c.drawing, ["region On (r1) put on its own sheet (sheet 2) with its 2 vertices"]);
  });

  it("reports a self-transition made internal as a change of behaviour", () => {
    const { c, text } = diff([
      { command: "delete", params: { refs: ["t5"] } },
      { command: "internal.add", params: { state: "On", on: "eTick", do: ["count"] } },
    ]);
    assert.equal(c.model.length, 1);
    assert.match(
      c.model[0]!,
      /^transition On -> On \(t5\) "eTick \/ count\(\)" became internal transition t\d+ of On \(s3\) "eTick \/ count\(\)": On is no longer exited and entered again on eTick: its exit and entry actions no longer run then/,
    );
    assert.match(text, /^model changes \(behaviour or generated code\):$/m);
    assert.match(text, /The behaviour changed/);
    assert.doesNotMatch(text, ONLY_DRAWING);
  });

  it("reports an outgoing transition made internal: the machine no longer leaves the state", () => {
    const { c } = diff([
      { command: "delete", params: { refs: ["t2"] } },
      { command: "internal.add", params: { state: "Off", on: "eButton" } },
    ]);
    assert.equal(c.model.length, 1);
    assert.match(c.model[0]!, /eButton no longer leaves Off for On: the machine stays in Off$/);
    // the action block grew by a line
    assert.match(c.drawing[0]!, /^Off \(s2\) resized \+0,\+10/);
  });

  it("reports an added action and its declaration, and changed triggers, guards and options", () => {
    const { c } = diff([
      { command: "state.set", params: { state: "Off", entry: ["lamp_off", "fan_off"] } },
      { command: "transition.set", params: { transition: "t2", on: "eToggle", guard: ["ready"] } },
      { command: "options.set", params: { signal_queue: 8 } },
    ]);
    assert.deepEqual(c.model, [
      "option signalQueue: 16 (default) -> 8",
      "declared event eToggle",
      "declared action fan_off",
      "declared guard ready",
      "entry of Off (s2): lamp_off() -> lamp_off(), fan_off()",
      'transition Off -> On (t2) "eToggle [ready()]": trigger eButton -> eToggle; guard none -> [ready()]',
    ]);
  });

  it("names added and removed elements by path", () => {
    const { c } = diff([
      { command: "state.add", params: { name: "High", in: "On", below: "Low" } },
      { command: "transition.add", params: { from: "Low", to: "High", on: "eUp" } },
      { command: "delete", params: { refs: ["t3"] } },
    ]);
    assert.ok(c.model.includes('removed transition On -> Off (t3) "eOff"'), c.model.join("\n"));
    assert.ok(c.model.includes("added state On/High (s6)"), c.model.join("\n"));
    assert.ok(
      c.model.some((l) => /^added transition On\/Low -> On\/High \(t\d+\) "eUp"$/.test(l)),
      c.model.join("\n"),
    );
  });

  it("is the compare tool, on content handed over or read by the host", async () => {
    const before = lamp();
    let m: AgentMachine = { doc: lamp(), path: "/x/lamp.ufsm", dirty: false };
    const read: unknown[] = [];
    const host = {
      mode: "headless",
      current: () => m,
      edit: <R>(recipe: (doc: UfsmDocument) => R): R => {
        const work = structuredClone(m.doc);
        const out = recipe(work);
        m = { ...m, doc: work, dirty: true };
        return out;
      },
      readVersion: async (source: unknown) => {
        read.push(source);
        return { text: serializeV1(before), label: "HEAD:lamp.ufsm" };
      },
    } as unknown as AgentHost;
    await callTool(host, "call_command", { id: "vertex.move", params: { vertex: "Off", dx: 10 } });
    const viaGit = await callTool(host, "compare", { git: "HEAD" });
    assert.equal(viaGit.isError, undefined);
    assert.deepEqual(read, [{ git: "HEAD" }]);
    const t = (viaGit.content[0] as { text: string }).text;
    assert.match(t, /^compared HEAD:lamp\.ufsm \(before\)/);
    assert.match(t, /Off \(s2\) moved \+10,\+0/);
    assert.match(t, ONLY_DRAWING);

    const given = await callTool(host, "compare", { content: serializeV1(before), git: "HEAD~1", path: "lamp.ufsm" });
    assert.match((given.content[0] as { text: string }).text, /^compared HEAD~1:lamp\.ufsm \(before\)/);
    const none = await callTool(host, "compare", {});
    assert.equal(none.isError, true);
    const bad = await callTool(host, "compare", { content: "{}" });
    assert.match((bad.content[0] as { text: string }).text, /is not a model/);
  });
});
