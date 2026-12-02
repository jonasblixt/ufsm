// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Jonas Blixt <jonas@blxt.se>

import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { basename, dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import Ajv from "ajv";
import {
  UfsmFormatError,
  checkV1,
  indexV1,
  loadModel,
  migrateV0,
  generateFiles,
  CODE_TARGETS,
  selectedTarget,
  targetOut,
  parseV1,
  serializeV1,
  v0,
  timerLabel,
  timerMs,
  type UfsmDocument,
} from "../src";
import { newDocument, addVertex, setLabel } from "../src/edit";
import { runSteps } from "../src/agent";
import { edgeGeometry, vertexBox, actionBlockHeight } from "../src/diagram";

const repoRoot = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "..");
const schema = JSON.parse(readFileSync(join(repoRoot, "packages/core/schema/ufsm-v1.schema.json"), "utf8"));
const load = (f: string): UfsmDocument => loadModel(readFileSync(join(repoRoot, f), "utf8")).doc;

function ufsmFiles(dir: string): string[] {
  return readdirSync(dir, { recursive: true, encoding: "utf8" })
    .filter((f) => f.endsWith(".ufsm"))
    .map((f) => join(dir, f))
    .sort();
}

/** v1 models committed to the repo. */
const v1Files = [
  ...ufsmFiles(join(repoRoot, "examples")),
  ...ufsmFiles(join(repoRoot, "tests/models")),
  ...ufsmFiles(join(repoRoot, "apps/editor/src/fsm")),
];
/** The v0.5.3 models (tests/v0/README.md). */
const v0Files = ufsmFiles(join(repoRoot, "tests/v0"));

const rel = (p: string): string => relative(repoRoot, p);

function minimalDoc(): UfsmDocument {
  return {
    format: "ufsm",
    version: 1,
    name: "m",
    declarations: {
      events: [{ id: "ev1", name: "e1" }],
      signals: [],
      actions: [{ id: "act1", name: "a1" }],
      guards: [],
    },
    machine: {
      root: {
        id: "r0",
        states: [
          { id: "s1", kind: "initial" },
          { id: "s2", kind: "state", name: "A", entry: [{ call: "act1" }] },
          { id: "s3", kind: "state", name: "B" },
        ],
      },
      transitions: [
        { id: "t1", from: "s1", to: "s2" },
        { id: "t2", from: "s2", to: "s3", on: "ev1" },
      ],
    },
  };
}

describe("v1 files in the repository", () => {
  it("exist", () => assert.ok(v1Files.length >= 20, `found ${v1Files.length}`));

  // strict: false keeps ajv 8 from logging style hints about the schema; typed loosely so older ajv typings accept it.
  const ajv = new Ajv({ allErrors: true, strict: false } as ConstructorParameters<typeof Ajv>[0]);
  const validate = ajv.compile(schema);

  for (const path of v1Files) {
    it(`${rel(path)} is canonical, schema-valid and passes the design rule check`, () => {
      const text = readFileSync(path, "utf8").replace(/\r\n/g, "\n");
      const loaded = loadModel(text);
      assert.equal(loaded.sourceVersion, 1);
      assert.equal(serializeV1(loaded.doc), text, "file is not in canonical form; run `npm run ufsm -- fmt <file>`");
      assert.ok(validate(JSON.parse(text)), JSON.stringify(validate.errors, null, 2));
      assert.deepEqual(
        checkV1(loaded.doc).filter((d) => d.severity === "error"),
        [],
      );
    });
  }
});

describe("a new document", () => {
  const ajv = new Ajv({ allErrors: true, strict: false } as ConstructorParameters<typeof Ajv>[0]);
  const validate = ajv.compile(schema);

  it("is canonical, schema-valid, clean and generates code for every target", () => {
    const doc = newDocument("blinker");
    assert.equal(doc.name, "blinker");
    const text = serializeV1(doc);
    assert.ok(validate(JSON.parse(text)), JSON.stringify(validate.errors, null, 2));
    const loaded = loadModel(text);
    assert.equal(loaded.sourceVersion, 1);
    assert.deepEqual(loaded.doc, doc);
    assert.equal(serializeV1(loaded.doc), text);
    assert.deepEqual(checkV1(doc), []);
    for (const target of CODE_TARGETS) assert.ok(generateFiles(doc, target).files.length > 0, target);
  });

  it("is a fresh object each time, with the root region's id the allocator expects", () => {
    const a = newDocument("a");
    const b = newDocument("a");
    assert.notEqual(a.machine.root, b.machine.root);
    assert.equal(a.machine.root.id, "r0");
    const s = addVertex(a, "r0", "state", { x: 200, y: 200, w: 160, h: 80 });
    assert.equal(s, "s1");
    assert.equal(b.machine.root.states.length, 0);
    assert.deepEqual(
      checkV1(a).map((d) => d.code),
      ["no-initial"],
    );
  });
});

describe("v0 -> v1 migration", () => {
  for (const path of v0Files) {
    it(`${rel(path)} converts without losing structure or geometry`, () => {
      const text = readFileSync(path, "utf8");
      const old = v0.indexV0(v0.parseV0(text));
      const { doc } = migrateV0(old.model);
      const index = indexV1(doc);

      // Same number of states, regions and transitions.
      assert.equal(index.vertices.size, old.states.size);
      assert.equal(index.regions.size, old.regions.size);
      assert.equal(index.transitions.size, old.transitions.length);

      // Every state lands on exactly the same absolute position as before.
      const v0ToV1 = new Map<string, string>();
      const order: string[] = [];
      const walk = (r: v0.V0Region): void => {
        for (const s of r.states) {
          order.push(s.id);
          v0.regionsTopDown(s).forEach(walk);
        }
      };
      walk(old.model.region);
      order.forEach((id, i) => v0ToV1.set(id, `s${i + 1}`));
      for (const [id, { state }] of old.states) {
        const b = vertexBox(index, v0ToV1.get(id)!);
        assert.deepEqual([b.x, b.y, b.w, b.h], [state.x, state.y, state.width, state.height], `state '${state.name}'`);
      }

      // Transition bend points and labels too.
      const v0Transitions: v0.V0Transition[] = [];
      const walkT = (r: v0.V0Region): void => {
        for (const s of r.states) {
          v0Transitions.push(...s.transitions);
          v0.regionsTopDown(s).forEach(walkT);
        }
      };
      walkT(old.model.region);
      v0Transitions.forEach((t, i) => {
        const g = edgeGeometry(index, `t${i + 1}`)!;
        const via = g.points.slice(1, -1).map((p) => [p.x, p.y]);
        assert.deepEqual(
          via,
          t.vertices.map((p) => [p.x, p.y]),
          `t${i + 1} bend points`,
        );
        assert.deepEqual(
          [g.label!.x, g.label!.y, g.label!.w],
          [t["text-block"].x, t["text-block"].y, t["text-block"].w],
        );
      });

      assert.deepEqual(
        checkV1(doc).filter((d) => d.severity === "error"),
        [],
      );
    });
  }

  it("keeps the committed v1 conversions in sync with the converter", () => {
    // Fixed by hand after conversion: the draft's 'completion-event' trigger (no trigger-kind, B9) is now
    // `completion: true`, which is what it meant; the converter still turns it into an ordinary event.
    // dimmer.ufsm was edited in the editor: t8 now returns to s4 on an S route.
    // test_model1.ufsm was tidied up in the editor (25c441d): t1 on an S route, some states moved.
    const fixedByHand = new Set(["test_final_state_completion.ufsm", "dimmer.ufsm", "test_model1.ufsm"]);
    const committed = new Map(v1Files.map((p) => [basename(p), p]));
    let compared = 0;
    for (const path of v0Files) {
      const target = committed.get(basename(path));
      if (!target || fixedByHand.has(basename(path))) continue;
      const { doc } = migrateV0(v0.parseV0(readFileSync(path, "utf8")));
      assert.equal(serializeV1(doc), readFileSync(target, "utf8").replace(/\r\n/g, "\n"), rel(target));
      compared++;
    }
    assert.ok(compared >= 18, `compared ${compared}`);
  });

  it("turns v0 compare terms into calls of new boolean guards", () => {
    const v0doc = v0.parseV0(readFileSync(join(repoRoot, "tests/v0/canvas.ufsm"), "utf8"));
    const count = v0doc.guards.find((g) => g.name === "canvas_selection_count")!;
    const refs = (r: typeof v0doc.region): v0.V0GuardRef[] =>
      r.states.flatMap((s) => [...s.transitions.flatMap((t) => t.guards), ...s.region.flatMap(refs)]);
    const compares = refs(v0doc.region).filter((g) => g["action-id"] === count.id);
    assert.ok(compares.length >= 3);
    const { doc, notes } = migrateV0(v0doc);
    const names = doc.declarations.guards.map((g) => g.name);
    assert.ok(!names.includes("canvas_selection_count"), "a guard that was only compared goes");
    for (const n of ["canvas_selection_count_le_1", "canvas_selection_count_gt_1", "canvas_selection_count_ge_1"])
      assert.ok(names.includes(n), n);
    assert.equal(notes.filter((n) => n.code === "derived").length, 3);
    assert.ok(notes.some((n) => n.code === "removed" && n.message.includes("'canvas_selection_count'")));
    assert.deepEqual(
      checkV1(doc).filter((d) => d.severity === "error"),
      [],
    );
    // Negative and fractional values, a name already taken, and a guard that is also called plainly.
    compares[0]!.kind = v0.V0GuardKind.Gt;
    compares[0]!.value = -1;
    compares[1]!.value = 2.5;
    compares[2]!.kind = v0.V0GuardKind.True;
    v0doc.guards.push({ id: "taken", name: "canvas_selection_count_gt_m1" });
    const again = migrateV0(v0doc);
    const names2 = again.doc.declarations.guards.map((g) => g.name);
    assert.ok(names2.includes("canvas_selection_count"), "still called plainly, so kept");
    assert.ok(names2.includes("canvas_selection_count_gt_m1_2"), names2.join(" "));
    assert.ok(
      names2.some((n) => /^canvas_selection_count_[a-z]{2}_2p5$/.test(n)),
      names2.join(" "),
    );
    assert.equal(new Set(names2).size, names2.length);
    assert.deepEqual(
      checkV1(again.doc).filter((d) => d.severity === "error"),
      [],
    );
  });

  it("reports what it had to change", () => {
    const path = v0Files.find((p) => p.endsWith("test_final_state_completion.ufsm"));
    if (!path) return;
    const { doc, notes } = migrateV0(v0.parseV0(readFileSync(path, "utf8")));
    assert.ok(notes.some((n) => n.code === "renamed" && n.message.includes("completion_event")));
    assert.ok(doc.declarations.events.some((e) => e.name === "completion_event"));
  });

  it("stores regions top-down", () => {
    const path = v0Files.find((p) => p.endsWith("test_nested_composits.ufsm"));
    if (!path) return;
    const { doc } = migrateV0(v0.parseV0(readFileSync(path, "utf8")));
    const a = doc.machine.root.states.find((s) => s.name === "A");
    assert.ok(a && a.kind === "state");
    assert.deepEqual(
      a.regions?.map((r) => r.name),
      ["Ar1", "Ar2"],
    );
  });
});

describe("v1 reader", () => {
  it("round-trips a minimal document", () => {
    const text = serializeV1(minimalDoc());
    assert.deepEqual(parseV1(text), minimalDoc());
    assert.equal(serializeV1(parseV1(text)), text);
  });

  it("rejects unknown fields with their path", () => {
    const doc = JSON.parse(serializeV1(minimalDoc()));
    doc.machine.transitions[1].trigger = "ev1";
    assert.throws(
      () => parseV1(JSON.stringify(doc)),
      (e: unknown) => e instanceof UfsmFormatError && e.path === "machine.transitions[1].trigger",
    );
  });

  it("rejects two triggers on one transition", () => {
    const doc = JSON.parse(serializeV1(minimalDoc()));
    doc.machine.transitions[1].auto = true;
    assert.throws(() => parseV1(JSON.stringify(doc)), /at most one/);
  });

  it("rejects false flags (omit them instead)", () => {
    const doc = JSON.parse(serializeV1(minimalDoc()));
    doc.machine.transitions[1].auto = false;
    delete doc.machine.transitions[1].on;
    assert.throws(() => parseV1(JSON.stringify(doc)), /expected true/);
  });

  it("rejects other versions", () => {
    assert.throws(() => parseV1(JSON.stringify({ format: "ufsm", version: 2 })), /version/);
  });

  it("refuses files that are not models", () => {
    assert.throws(() => loadModel("{}"), /not a uFSM model/);
  });
});

describe("internal transitions in the format", () => {
  const withInternal = (): UfsmDocument => {
    const doc = minimalDoc();
    const a = doc.machine.root.states[1]!;
    if (a.kind === "state")
      a.internal = [
        { id: "t9", on: "ev1", guard: [{ call: "act1", not: true }], do: [{ call: "act1" }], doc: "stays in A" },
      ];
    return doc;
  };
  it("round-trip through the canonical writer, after entry/exit and before regions", () => {
    const text = serializeV1(withInternal());
    assert.ok(text.indexOf('"entry"') < text.indexOf('"internal"'));
    assert.match(
      text,
      /"id": "t9",\s+"on": "ev1",\s+"guard": \[\{ "call": "act1", "not": true \}\],\s+"do": \[\{ "call": "act1" \}\],\s+"doc": "stays in A"/,
    );
    assert.deepEqual(parseV1(text), withInternal());
    assert.equal(serializeV1(parseV1(text)), text);
  });
  it("are read strictly", () => {
    const json = (): { machine: { root: { states: { internal?: Record<string, unknown>[] }[] } } } =>
      JSON.parse(serializeV1(withInternal()));
    const noTrigger = json();
    delete noTrigger.machine.root.states[1]!.internal![0]!["on"];
    assert.throws(() => parseV1(JSON.stringify(noTrigger)), /on/);
    const extra = json();
    extra.machine.root.states[1]!.internal![0]!["to"] = "s3";
    assert.throws(() => parseV1(JSON.stringify(extra)), /to/);
  });
  it("make the action block taller and are indexed", () => {
    const doc = withInternal();
    const index = indexV1(doc);
    assert.equal(index.internals.get("t9")?.state.name, "A");
    const a = doc.machine.root.states[1]!;
    assert.ok(a.kind === "state");
    const wide = indexV1({
      ...doc,
      diagram: { paper: "A4", states: { s2: { x: 0, y: 0, w: 300, h: 200 } }, regions: {}, transitions: {} },
    });
    assert.equal(actionBlockHeight(wide, a), 10 + 20 * 2, "one line of entry actions and one internal transition");
  });
});

describe("timers in the format", () => {
  const withTimers = (): UfsmDocument => {
    const doc = minimalDoc();
    const a = doc.machine.root.states[1]!;
    if (a.kind === "state") {
      a.timers = [
        { id: "tm1", name: "travel", after: 20, unit: "s", event: "ev1", doc: "door travel time" },
        { id: "tm2", name: "poll", every: 500, unit: "ms", event: "ev1" },
      ];
      a.internal = [{ id: "t9", on: "ev1" }];
    }
    return doc;
  };
  it("round-trip through the canonical writer, after exit and before internal transitions", () => {
    const text = serializeV1(withTimers());
    assert.ok(
      text.indexOf('"entry"') < text.indexOf('"timers"') && text.indexOf('"timers"') < text.indexOf('"internal"'),
    );
    assert.match(
      text,
      /"id": "tm1",\s+"name": "travel",\s+"after": 20,\s+"unit": "s",\s+"event": "ev1",\s+"doc": "door travel time"/,
    );
    assert.deepEqual(parseV1(text), withTimers());
    assert.equal(serializeV1(parseV1(text)), text);
  });
  it("are read strictly: exactly one of after and every, a known unit, a positive whole count", () => {
    const json = (): { machine: { root: { states: { timers?: Record<string, unknown>[] }[] } } } =>
      JSON.parse(serializeV1(withTimers()));
    const both = json();
    both.machine.root.states[1]!.timers![0]!["every"] = 5;
    assert.throws(() => parseV1(JSON.stringify(both)), /exactly one of 'after' or 'every'/);
    const neither = json();
    delete neither.machine.root.states[1]!.timers![0]!["after"];
    assert.throws(() => parseV1(JSON.stringify(neither)), /after|every/);
    const unit = json();
    unit.machine.root.states[1]!.timers![0]!["unit"] = "days";
    assert.throws(() => parseV1(JSON.stringify(unit)), /unit/);
    for (const bad of [0, 1.5, -2]) {
      const count = json();
      count.machine.root.states[1]!.timers![1]!["every"] = bad;
      assert.throws(() => parseV1(JSON.stringify(count)), /every/, String(bad));
    }
  });
  it('take "app" for a time the application sets: no unit, 0 ms, labelled by name', () => {
    const doc = withTimers();
    const a = doc.machine.root.states[1]!;
    assert.ok(a.kind === "state");
    a.timers = [
      { id: "tm1", name: "retry", after: "app", event: "ev1" },
      { id: "tm2", name: "poll", every: "app", event: "ev1" },
    ];
    const text = serializeV1(doc);
    assert.match(text, /\{ "id": "tm1", "name": "retry", "after": "app", "event": "ev1" \}/);
    assert.deepEqual(parseV1(text), doc);
    assert.deepEqual(a.timers.map(timerMs), [0, 0]);
    const index = indexV1(doc);
    assert.deepEqual(
      a.timers.map((t) => timerLabel(index, t)),
      ["t/retry(app, e1)", "t/poll(every app, e1)"],
    );
    assert.deepEqual(
      checkV1(doc).filter((d) => d.code === "timer-duration"),
      [],
      "the application's time is not checked",
    );
    const json = (): { machine: { root: { states: { timers?: Record<string, unknown>[] }[] } } } => JSON.parse(text);
    const withUnit = json();
    withUnit.machine.root.states[1]!.timers![0]!["unit"] = "s";
    assert.throws(() => parseV1(JSON.stringify(withUnit)), /"app" \(the application sets the time\) without one/);
    const noUnit = json();
    noUnit.machine.root.states[1]!.timers![0]!["after"] = 5;
    assert.throws(() => parseV1(JSON.stringify(noUnit)), /a number with a 'unit'/);
    const other = json();
    other.machine.root.states[1]!.timers![1]!["every"] = "later";
    assert.throws(() => parseV1(JSON.stringify(other)), /every/);
  });
  it("make the action block taller, are indexed and labelled", () => {
    const doc = withTimers();
    const index = indexV1(doc);
    assert.equal(index.timers.get("tm2")?.state.name, "A");
    const a = doc.machine.root.states[1]!;
    assert.ok(a.kind === "state");
    const wide = indexV1({
      ...doc,
      diagram: { paper: "A4", states: { s2: { x: 0, y: 0, w: 400, h: 200 } }, regions: {}, transitions: {} },
    });
    assert.equal(
      actionBlockHeight(wide, a),
      10 + 20 * 3,
      "entry actions, two timers side by side and one internal transition",
    );
    assert.deepEqual(
      a.timers!.map((t) => timerLabel(index, t)),
      ["t/travel(20 s, e1)", "t/poll(every 500 ms, e1)"],
    );
    assert.deepEqual(a.timers!.map(timerMs), [20000, 500]);
  });
});

describe("v1 writer", () => {
  it("keeps lines within 100 columns where possible", () => {
    for (const path of v1Files) {
      const long = readFileSync(path, "utf8")
        .split("\n")
        .filter((l) => l.length > 100 && !/^\s*("[^"]*": )?"[^"]*",?$/.test(l)); // a long string cannot wrap
      assert.deepEqual(long, [], rel(path));
    }
  });

  it("writes whole numbers without a decimal point", () => {
    const doc = minimalDoc();
    doc.diagram = {
      paper: "A4",
      states: { s2: { x: 10.0, y: 0.1 + 0.2, w: 100, h: 60 } },
      regions: {},
      transitions: {},
    };
    const text = serializeV1(doc);
    assert.match(text, /"x": 10,/);
    assert.match(text, /"y": 0.3,/);
  });
});

describe("design rule check", () => {
  const codes = (doc: UfsmDocument): string[] => checkV1(doc).map((d) => d.code);

  it("accepts a minimal valid document", () => {
    assert.deepEqual(
      checkV1(minimalDoc()).filter((d) => d.severity === "error"),
      [],
    );
  });

  it("finds dangling and wrongly typed references", () => {
    const doc = minimalDoc();
    doc.machine.transitions[1]!.on = "act1";
    doc.machine.transitions.push({ id: "t3", from: "s3", to: "nope", on: "ev1" });
    const c = codes(doc);
    assert.ok(c.includes("wrong-ref"));
    assert.ok(c.includes("dangling-ref"));
  });

  it("finds duplicate ids and bad names", () => {
    const doc = minimalDoc();
    doc.declarations.signals.push({ id: "s2", name: "not valid" });
    const c = codes(doc);
    assert.ok(c.includes("duplicate-id"));
    assert.ok(c.includes("bad-name"));
  });

  it("checks options: a queue for emitted signals, behaviour options only in options", () => {
    const doc = load("tests/models/test_options.ufsm");
    assert.deepEqual(codes(doc), []);
    doc.options = { signalQueue: 0 };
    assert.deepEqual(codes(doc), ["signal-queue"], "the model emits signals");
    doc.declarations.signals = [];
    doc.machine.transitions = doc.machine.transitions.filter((t) => !t.do);
    assert.ok(!codes(doc).includes("signal-queue"), "a queue of 0 is fine when nothing is emitted");
    const ok = load("tests/models/test_options.ufsm");
    ok.targets = { c: { prefix: "o_", maxMicrosteps: 5 }, go: { signalQueue: 2 } };
    assert.deepEqual(
      checkV1(ok).map((d) => [d.severity, d.code, d.message]),
      [
        [
          "warning",
          "target-option",
          "targets.c.maxMicrosteps is ignored: it changes behaviour, so it is set in options for every target",
        ],
        [
          "warning",
          "target-option",
          "targets.go.signalQueue is ignored: it changes behaviour, so it is set in options for every target",
        ],
      ],
    );
    // API options may be overridden per target, with a true/false value
    ok.targets = { c: { trace: true, debugInfo: false }, rust: { trace: "yes" } };
    assert.deepEqual(
      checkV1(ok).map((d) => [d.severity, d.code, d.message]),
      [["warning", "target-option", "targets.rust.trace is ignored: expected true or false"]],
    );
  });

  it("reads and writes the selected target and output folders, and checks them", () => {
    const doc = load("tests/models/test_options.ufsm");
    doc.target = "rust";
    doc.targets = { c: { out: "gen/c" }, rust: { out: "../src/gen", className: "Opts" } };
    const text = serializeV1(doc);
    assert.match(text, /"options": [^]*"target": "rust",\n  "targets": /, "target sits between options and targets");
    const back = parseV1(text);
    assert.equal(back.target, "rust");
    assert.deepEqual(back.targets, doc.targets);
    assert.equal(selectedTarget(back), "rust");
    assert.equal(targetOut(back, "rust"), "../src/gen");
    assert.equal(targetOut(back, "python"), undefined);
    assert.deepEqual(codes(back), []);
    // generators do not read `out`, so they do not report it
    assert.deepEqual(generateFiles(back, "c").problems, []);
    assert.deepEqual(generateFiles(back, "rust").problems, []);

    back.target = "cobol";
    back.targets = { c: { out: 3 }, ts: { out: " " } };
    assert.equal(selectedTarget(back), "c", "an unknown target falls back to C");
    assert.equal(targetOut(back, "c"), undefined);
    assert.deepEqual(
      checkV1(back).map((d) => [d.severity, d.code, d.message]),
      [
        ["warning", "target-option", "targets.c.out is ignored: expected a folder name"],
        ["warning", "target-option", "targets.ts.out is ignored: expected a folder name"],
        [
          "warning",
          "unknown-target",
          "target 'cobol' is not a code generator (c, python, ts, rust, go, cpp, csharp); C is used",
        ],
      ],
    );
    assert.deepEqual(generateFiles(back, "c").problems, ["targets.c.out: expected a string"]);
    assert.throws(() => parseV1(text.replace('"target": "rust"', '"target": 1')), /target/);
  });

  it("reads and writes the API options debugInfo and trace, and rejects other values", () => {
    const doc = load("tests/models/test_options.ufsm");
    doc.options = { ...doc.options, debugInfo: true, trace: false };
    const text = serializeV1(doc);
    assert.deepEqual(parseV1(text).options, doc.options);
    assert.throws(() => parseV1(text.replace('"trace": false', '"trace": 1')), /trace/);
  });

  it("checks internal transitions: ids, references, trigger kind, shadowing", () => {
    const doc = minimalDoc();
    const a = doc.machine.root.states[1]!;
    assert.ok(a.kind === "state");
    a.internal = [{ id: "t9", on: "ev1", do: [{ call: "act1" }] }];
    assert.deepEqual(
      checkV1(doc).filter((d) => d.severity === "error"),
      [],
      "a valid internal transition",
    );
    assert.ok(codes(doc).includes("shadowed"), "after an unguarded outgoing transition with the same trigger");
    a.internal = [{ id: "t2", on: "act1", guard: [{ call: "nope" }] }];
    const c = codes(doc);
    assert.ok(c.includes("duplicate-id"), "ids are shared with transitions");
    assert.ok(c.includes("wrong-ref"), "an action is not a trigger");
    assert.ok(c.includes("dangling-ref"), "unknown guard");
  });

  it("checks timers: ids, names, the event, the duration", () => {
    const doc = minimalDoc();
    const a = doc.machine.root.states[1]!;
    assert.ok(a.kind === "state");
    a.timers = [{ id: "tm1", name: "travel", after: 49, unit: "min", event: "ev1" }];
    assert.deepEqual(checkV1(doc), [], "a valid timer; its event counts as used");
    a.timers = [
      { id: "t2", name: "9lives", after: 1, unit: "s", event: "act1" },
      { id: "tm2", name: "dup", after: 1194, unit: "h", event: "nope" },
      { id: "tm3", name: "dup", every: 0, unit: "ms", event: "ev1" },
    ];
    const at = (code: string): (string | undefined)[] =>
      checkV1(doc)
        .filter((d) => d.code === code)
        .map((d) => d.id);
    assert.deepEqual(at("duplicate-id"), ["t2"], "ids are shared with transitions");
    assert.deepEqual(at("timer-name"), ["t2", "tm3"], "not an identifier; the same name twice");
    assert.deepEqual(at("wrong-ref"), ["t2"], "an action is not an event");
    assert.deepEqual(at("dangling-ref"), ["tm2"]);
    assert.deepEqual(at("timer-duration"), ["tm2", "tm3"], "1194 h is over 2^32 - 1 ms; 0 ms");
    a.timers = [{ id: "tm1", name: "max", after: 4294967295, unit: "ms", event: "ev1" }];
    assert.deepEqual(at("timer-duration"), [], "2^32 - 1 ms is the longest");
  });

  it("warns about timers that can run together and fire the same event", () => {
    const doc = minimalDoc();
    const [, a, b] = doc.machine.root.states;
    assert.ok(a?.kind === "state" && b?.kind === "state");
    // A and B are never active together: sharing an event is fine
    a.timers = [{ id: "tm1", name: "ta", after: 1, unit: "s", event: "ev1" }];
    b.timers = [{ id: "tm2", name: "tb", after: 2, unit: "s", event: "ev1" }];
    const warned = (): (string | undefined)[] =>
      checkV1(doc)
        .filter((d) => d.code === "timer-same-event")
        .map((d) => d.id);
    assert.deepEqual(warned(), []);
    // the same state
    a.timers.push({ id: "tm3", name: "ta2", every: 1, unit: "s", event: "ev1" });
    assert.deepEqual(warned(), ["tm3"]);
    a.timers.pop();
    // a state inside A
    a.regions = [
      {
        id: "r1",
        states: [
          { id: "i1", kind: "initial" },
          {
            id: "c1",
            kind: "state",
            name: "C",
            timers: [{ id: "tm4", name: "tc", after: 3, unit: "s", event: "ev1" }],
          },
        ],
      },
    ];
    doc.machine.transitions.push({ id: "t3", from: "i1", to: "c1" });
    assert.deepEqual(warned(), ["tm4"]);
    // orthogonal regions of A
    a.regions[0]!.states[1] = { id: "c1", kind: "state", name: "C" };
    a.regions.push({
      id: "r2",
      states: [
        { id: "i2", kind: "initial" },
        { id: "c2", kind: "state", name: "D", timers: [{ id: "tm5", name: "td", after: 3, unit: "s", event: "ev1" }] },
      ],
    });
    a.regions[0]!.states[1] = {
      id: "c1",
      kind: "state",
      name: "C",
      timers: [{ id: "tm4", name: "tc", after: 3, unit: "s", event: "ev1" }],
    };
    delete a.timers;
    doc.machine.transitions.push({ id: "t4", from: "i2", to: "c2" });
    assert.deepEqual(warned(), ["tm5"]);
  });

  it("finds initial states without exactly one transition", () => {
    const doc = minimalDoc();
    doc.machine.transitions.shift();
    assert.ok(codes(doc).includes("initial-transitions"));
  });

  it("warns about transitions that can never fire", () => {
    const doc = minimalDoc();
    delete doc.machine.transitions[1]!.on;
    assert.ok(codes(doc).includes("no-trigger"));
  });

  it("warns about transitions shadowed by an earlier unguarded one", () => {
    const doc = minimalDoc();
    doc.machine.transitions.push({ id: "t3", from: "s2", to: "s2", on: "ev1" });
    assert.deepEqual(
      checkV1(doc)
        .filter((d) => d.code === "shadowed")
        .map((d) => d.id),
      ["t3"],
    );
    doc.machine.transitions[1]!.guard = [{ in: "s3" }];
    assert.ok(!codes(doc).includes("shadowed"));
  });

  it("rejects forks into one region", () => {
    const doc = minimalDoc();
    doc.machine.root.states.push({ id: "f1", kind: "fork" });
    doc.machine.transitions.push(
      { id: "t3", from: "s3", to: "f1", on: "ev1" },
      { id: "t4", from: "f1", to: "s2" },
      { id: "t5", from: "f1", to: "s3" },
    );
    assert.ok(codes(doc).includes("fork-targets"));
  });

  it("rejects triggers on transitions into a join", () => {
    const doc = minimalDoc();
    doc.machine.root.states.push({ id: "j1", kind: "join" });
    doc.machine.transitions.push(
      { id: "t3", from: "s3", to: "j1", on: "ev1" },
      { id: "t4", from: "j1", to: "s2", on: "ev1" },
    );
    assert.ok(checkV1(doc).some((d) => d.code === "join-trigger" && d.severity === "error"));
  });
});

describe("design rule check: readability", () => {
  /** Idle, then Right of it and Below it, with a transition to each (S routes, automatic ends). */
  function three(): UfsmDocument {
    const doc = newDocument("r");
    runSteps(doc, [
      { command: "state.add", params: { name: "Idle" } },
      { command: "state.add", params: { name: "Right", right_of: "Idle", gap: 200 } },
      { command: "state.add", params: { name: "Below", below: "Idle", gap: 200 } },
      { command: "transition.add", params: { from: "Idle", to: "Right", on: "eRight" } },
      { command: "transition.add", params: { from: "Idle", to: "Below", on: "eBelow" } },
    ]);
    return doc;
  }
  const readability = (doc: UfsmDocument) =>
    checkV1(doc)
      .filter((d) =>
        [
          "label-overlap",
          "label-over-state",
          "route-jog",
          "line-through-state",
          "states-too-close",
          "lines-overlap",
          "line-over-label",
          "label-across-border",
        ].includes(d.code),
      )
      .map((d) => [d.code, d.id]);
  const labelAt = (doc: UfsmDocument, id: string): { x: number; y: number } => {
    const l = edgeGeometry(indexV1(doc), id)!.label!;
    return { x: l.x, y: l.y };
  };

  it("a clean diagram has no findings", () => {
    assert.deepEqual(readability(three()), []);
  });

  it("label-overlap: two labels drawn over each other", () => {
    const doc = three();
    setLabel(doc, "t2", labelAt(doc, "t1"));
    assert.deepEqual(readability(doc), [["label-overlap", "t2"]]);
  });

  it("label-over-state: a label drawn over a state it does not belong to", () => {
    const doc = three();
    const below = vertexBox(indexV1(doc), "s3");
    // Idle -> Right's label moved onto Below (the label box starts 26 under its position)
    setLabel(doc, "t1", { x: below.x + 10, y: below.y });
    assert.deepEqual(readability(doc), [["label-over-state", "t1"]]);
    // its own ends count too: a label running into its target is the common case
    setLabel(doc, "t1", { x: vertexBox(indexV1(doc), "s2").x + 10, y: vertexBox(indexV1(doc), "s2").y });
    assert.deepEqual(readability(doc), [["label-over-state", "t1"]]);
    // the states around a transition do not: its label lies inside them
    const nested = newDocument("n");
    runSteps(nested, [
      { command: "state.add", params: { name: "Outer", w: 600, h: 300 } },
      { command: "state.add", params: { name: "A", in: "Outer" } },
      { command: "state.add", params: { name: "B", in: "Outer", right_of: "A", gap: 200 } },
      { command: "transition.add", params: { from: "A", to: "B", on: "eGo" } },
    ]);
    assert.deepEqual(readability(nested), []);
  });

  it("route-jog: an S route that steps sideways a little", () => {
    const doc = three();
    doc.diagram!.transitions["t1"] = {
      route: "s",
      from: { side: "right", offset: 30 },
      to: { side: "left", offset: 50 },
    };
    assert.deepEqual(readability(doc), [["route-jog", "t1"]]);
    doc.diagram!.transitions["t1"] = {
      route: "s",
      from: { side: "right", offset: 30 },
      to: { side: "left", offset: 30 },
    };
    assert.deepEqual(readability(doc), [], "level ends: straight");
  });

  it("a route from a composite into its own contents runs inside it: level ends straight, others a jog", () => {
    // composite P and its child C: P -> C leaves P's right side inward, into C's right side
    const doc = newDocument("u");
    runSteps(doc, [
      { command: "state.add", params: { name: "P", w: 400, h: 300 } },
      { command: "state.add", params: { name: "C", in: "P" } },
      { command: "transition.add", params: { from: "P", to: "C", on: "eIn" } },
    ]);
    const index = indexV1(doc);
    const p = vertexBox(index, "s1"),
      c = vertexBox(index, "s2");
    // automatic: the side nearest to C, straight across the gap
    const auto = edgeGeometry(index, "t1")!.points;
    assert.equal(auto.length, 2, JSON.stringify(auto));
    assert.ok(
      auto.every((q) => q.x >= p.x && q.x <= p.x + p.w && q.y >= p.y && q.y <= p.y + p.h),
      "inside P",
    );
    assert.deepEqual(readability(doc), []);
    // pinned 20 apart: an S inside P, which the check reports as a jog that could be lined up
    doc.diagram!.transitions["t1"] = {
      route: "s",
      from: { side: "right", offset: c.y - p.y + 20 },
      to: { side: "right", offset: 40 },
    };
    const pts = edgeGeometry(indexV1(doc), "t1")!.points;
    assert.equal(pts.length, 4);
    assert.ok(pts[1]!.x < pts[0]!.x && pts[3]!.x < pts[2]!.x, "in to the left, both ways");
    assert.ok(
      pts.every((q) => q.x <= p.x + p.w && q.x >= c.x + c.w),
      "inside P, right of C",
    );
    assert.deepEqual(
      readability(doc).map(([code]) => code),
      ["route-jog"],
    );
  });

  it("line-through-state: a line drawn through a state that is not one of its ends", () => {
    // A, B and C in a row: A -> C runs straight through B
    const row = newDocument("row");
    runSteps(row, [
      { command: "state.add", params: { name: "A" } },
      { command: "state.add", params: { name: "B", right_of: "A", gap: 200 } },
      { command: "state.add", params: { name: "C", right_of: "B", gap: 200 } },
      { command: "transition.add", params: { from: "A", to: "B", on: "eB" } },
      { command: "transition.add", params: { from: "A", to: "C", on: "eC" } },
    ]);
    const found = checkV1(row).filter((d) => d.code === "line-through-state");
    assert.deepEqual(
      found.map((d) => d.id),
      ["t2"],
    );
    assert.match(found[0]!.message, /A -> C \(eC\) runs through 'B'/);
    assert.equal(found[0]!.severity, "warning");
    // a fork bar is thinner than the 10 units a line must run inside: straight across it counts
    runSteps(row, [{ command: "pseudo.add", params: { kind: "fork" } }]);
    const fork = [...indexV1(row).vertices.values()].find((v) => v.vertex.kind === "fork")!.vertex.id;
    const boxA = vertexBox(indexV1(row), "s1");
    row.diagram!.states[fork] = { x: boxA.x + boxA.w + 100, y: boxA.y - 20, w: 10, h: boxA.h + 40 };
    assert.deepEqual(
      readability(row).filter(([, id]) => id === "t1"),
      [["line-through-state", "t1"]],
    );
    // a child of an end counts (the line seems to start there); the states around the ends do not
    const nested = newDocument("n");
    runSteps(nested, [
      { command: "state.add", params: { name: "Outer", w: 800, h: 300 } },
      { command: "state.add", params: { name: "A", in: "Outer" } },
      { command: "state.add", params: { name: "B", in: "Outer", right_of: "A", gap: 200 } },
      { command: "state.add", params: { name: "X", below: "Outer", gap: 200 } },
      { command: "transition.add", params: { from: "A", to: "B", on: "eGo" } },
      { command: "transition.add", params: { from: "A", to: "X", on: "eOut" } },
    ]);
    assert.deepEqual(readability(nested), [], "A -> X leaves through Outer, its own ancestor");
    // Outer -> X from Outer's left side straight across to its right, then down to X: through A and B
    runSteps(nested, [{ command: "transition.add", params: { from: "Outer", to: "X", on: "eAcross" } }]);
    const across = nested.machine.transitions.at(-1)!.id;
    const index = indexV1(nested);
    const outer = vertexBox(index, "s1");
    const a = vertexBox(index, "s2");
    const x = vertexBox(index, "s4");
    const mid = a.y + a.h / 2;
    nested.diagram!.transitions[across] = {
      from: { side: "left", offset: mid - outer.y },
      to: { side: "top", offset: x.w / 2 },
      via: [
        [outer.x + outer.w + 40, mid],
        [outer.x + outer.w + 40, x.y - 40],
        [x.x + x.w / 2, x.y - 40],
      ],
    };
    assert.deepEqual(
      readability(nested).filter(([code]) => code === "line-through-state"),
      [["line-through-state", across]],
    );
  });

  it("line-through-state: a vertex without an area is not run through (it made every line a finding)", () => {
    const doc = three();
    doc.machine.root.states.push({ id: "z1", kind: "state", name: "Flat" });
    doc.diagram!.states["z1"] = { x: 900, y: 900, w: 0, h: 0 };
    assert.deepEqual(readability(doc), []);
  });

  it("lines-overlap: two lines drawn on top of each other along a stretch", () => {
    const doc = newDocument("o");
    runSteps(doc, [
      { command: "state.add", params: { name: "A" } },
      { command: "state.add", params: { name: "B", right_of: "A", gap: 200 } },
      { command: "transition.add", params: { from: "A", to: "B", on: "eGo" } },
      { command: "transition.add", params: { from: "B", to: "A" } },
    ]);
    const pin = (go: number, back: number): void => {
      doc.diagram!.transitions["t1"] = {
        route: "s",
        from: { side: "right", offset: go },
        to: { side: "left", offset: go },
      };
      doc.diagram!.transitions["t2"] = {
        route: "s",
        from: { side: "left", offset: back },
        to: { side: "right", offset: back },
      };
    };
    pin(30, 30);
    const found = checkV1(doc).filter((d) => d.code === "lines-overlap");
    assert.deepEqual(
      found.map((d) => d.id),
      ["t2"],
    );
    assert.match(found[0]!.message, /A -> B \(eGo\) and B -> A .*drawn on top of each other for 200 units/);
    pin(30, 40);
    assert.ok(!checkV1(doc).some((d) => d.code === "lines-overlap"), "10 apart: two lines");
    pin(30, 60);
    assert.deepEqual(readability(doc), [], "30 apart: two lines");
    // lines merging into the one point of a final state, from different sources, are not one line hiding another
    const merge = newDocument("m");
    runSteps(merge, [
      { command: "state.add", params: { name: "A" } },
      { command: "state.add", params: { name: "B", below: "A", gap: 60 } },
      { command: "pseudo.add", params: { kind: "final", right_of: "A", gap: 200 } },
    ]);
    const final = merge.machine.root.states[2]!.id;
    runSteps(merge, [
      { command: "transition.add", params: { from: "A", to: final, on: "eA" } },
      { command: "transition.add", params: { from: "B", to: final, on: "eB" } },
    ]);
    const [ma, mb] = ["t1", "t2"].map((id) => edgeGeometry(indexV1(merge), id)!.points);
    assert.deepEqual(ma!.at(-1), mb!.at(-1), "one end point");
    assert.equal(ma![0]!.y, mb!.at(-2)!.y, "the last stretch shared");
    assert.deepEqual(readability(merge), []);
  });

  it("line-over-label: a line drawn through another transition's label text", () => {
    // Idle -> Below's label moved onto Idle -> Right's line, its text along the line
    const doc = three();
    const index = indexV1(doc);
    const line = edgeGeometry(index, "t1")!.points;
    const idle = vertexBox(index, "s1");
    setLabel(doc, "t2", { x: idle.x + idle.w + 100, y: line[0]!.y - 40 });
    assert.deepEqual(readability(doc), [["line-over-label", "t1"]]);
    // straight across a text line is not reported: Idle -> Right's label crossed by Idle -> Below's vertical line
    const across = three();
    const down = edgeGeometry(indexV1(across), "t2")!.points;
    setLabel(across, "t1", { x: down[0]!.x - 20, y: idle.y + idle.h });
    assert.deepEqual(readability(across), []);
  });

  it("label-across-border: a label across the border of a state around its transition", () => {
    const nested = newDocument("n");
    runSteps(nested, [
      { command: "state.add", params: { name: "Outer", w: 600, h: 300 } },
      { command: "state.add", params: { name: "A", in: "Outer" } },
      { command: "state.add", params: { name: "B", in: "Outer", right_of: "A", gap: 200 } },
      { command: "transition.add", params: { from: "A", to: "B", on: "eGoSomewhere" } },
    ]);
    assert.deepEqual(readability(nested), []);
    const index = indexV1(nested);
    const outer = vertexBox(index, "s1"),
      a = vertexBox(index, "s2");
    // Outer's right side runs through the label's text (84 units wide): 40 inside, 44 outside
    const below = a.y + a.h + 20;
    setLabel(nested, "t1", { x: outer.x + outer.w - 40, y: below });
    const found = checkV1(nested).filter((d) => d.code === "label-across-border");
    assert.deepEqual(readability(nested), [["label-across-border", "t1"]], "and not label-over-state");
    assert.match(found[0]!.message, /across the border of 'Outer'/);
    // its bottom side under the text, the letters standing on it
    setLabel(nested, "t1", { x: a.x, y: outer.y + outer.h - 40 });
    assert.deepEqual(readability(nested), [["label-across-border", "t1"]]);
    // just inside is fine
    setLabel(nested, "t1", { x: outer.x + outer.w - 100, y: below });
    assert.deepEqual(readability(nested), []);
    setLabel(nested, "t1", { x: a.x, y: outer.y + outer.h - 50 });
    assert.deepEqual(readability(nested), []);
  });

  it("states-too-close: two vertices of one region with less than 20 units between them", () => {
    const doc = newDocument("close");
    runSteps(doc, [
      { command: "state.add", params: { name: "Idle" } },
      { command: "state.add", params: { name: "Right", right_of: "Idle", gap: 200 } },
    ]);
    const idle = doc.diagram!.states["s1"]!;
    const right = doc.diagram!.states["s2"]!;
    right.x = idle.x + idle.w + 20;
    assert.deepEqual(readability(doc), [], "20 apart");
    right.x = idle.x + idle.w + 10;
    assert.deepEqual(readability(doc), [["states-too-close", "s2"]]);
    right.x = idle.x + idle.w - 30;
    const over = checkV1(doc).find((d) => d.code === "states-too-close");
    assert.match(over!.message, /'Idle' and 'Right' are drawn over each other/);
  });

  it("are warnings, and the examples have none", () => {
    for (const f of readdirSync(join(repoRoot, "examples")).filter((n) => n.endsWith(".ufsm"))) {
      const doc = loadModel(readFileSync(join(repoRoot, "examples", f), "utf8")).doc;
      assert.deepEqual(readability(doc), [], f);
    }
    const doc = three();
    setLabel(doc, "t2", labelAt(doc, "t1"));
    assert.ok(checkV1(doc).every((d) => d.code !== "label-overlap" || d.severity === "warning"));
  });
});
