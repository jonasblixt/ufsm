// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Jonas Blixt <jonas@blxt.se>

/**
 * Running a machine for an agent: reset, then events one by one on the reference interpreter, printing every step the
 * way `ufsm run` does, and the active leaf states after each event. Guards are false unless set; a step can change
 * them between events.
 *
 * The same run can be kept as a conformance trace (docs/semantics.md#traces), recorded as the editor's simulator does:
 * each reset or event with the guard values changed since the step before, its calls as `expect` (or its `error`), and
 * the innermost active states as `active`. replayTrace runs such a trace on a machine and reports what differs.
 */
import { timerMsText, type Id, type UfsmDocument } from "../format/model";
import { indexV1 } from "../model/doc-index";
import { internalTransitionLabel } from "../model/labels";
import { behaviourOptions } from "../format/options";
import { MachineError, type StepEvent } from "../runtime/contract";
import { Interpreter } from "../interp/interpreter";
import {
  formatFailure,
  resolveStateRef,
  runTrace,
  timerStartCall,
  timerStopCall,
  type Trace,
  type TraceOptions,
  type TraceStep,
} from "../interp/trace";
import { vertexPath } from "./refs";

/** An event name, or `{guards}` to change guard values before the next event. */
export type SimStep = string | { guards: Record<string, boolean> };

export interface SimulateOptions {
  guards?: Record<string, boolean>;
  signalQueue?: number;
  maxMicrosteps?: number;
}

interface Run {
  text: string;
  steps: TraceStep[];
}

function run(doc: UfsmDocument, steps: readonly SimStep[], opts: SimulateOptions): Run {
  const index = indexV1(doc);
  const guards = new Map(Object.entries(opts.guards ?? {}));
  const out: string[] = [];
  const recorded: TraceStep[] = [];
  /** Guard values as the trace has them so far (a trace starts with every guard false). */
  const traced = new Map<string, boolean>();
  let calls: string[] = [];
  const name = (id: Id): string => vertexPath(index, id);
  const line = (e: StepEvent): string | undefined => {
    switch (e.type) {
      case "reset":
        return "-> reset";
      case "event":
        return e.signal ? `-> signal ${e.name}` : `-> ${e.name}`;
      case "exit":
        return `   exit  ${name(e.state)}`;
      case "enter":
        return `   enter ${name(e.state)}`;
      case "transition": {
        const t = index.transitions.get(e.id);
        const it = index.internals.get(e.id);
        if (t) return `   take  ${e.id} ${name(t.from)} -> ${name(t.to)}`;
        if (it)
          return `   take  ${e.id} ${name(it.state.id)} (internal) ${internalTransitionLabel(index, it.transition)}`;
        return undefined;
      }
      case "call":
        return `   call  ${e.action}`;
      case "emit":
        return `   emit  ${e.signal}`;
      case "timer-start":
        return `   start ${e.timer} (${e.periodic ? "every " : ""}${timerMsText(e.ms)})`;
      case "timer-stop":
        return `   stop  ${e.timer}`;
      case "terminate":
        return "   terminated";
    }
  };
  const m = new Interpreter(
    doc,
    {
      call: (a) => void calls.push(a),
      guard: (g) => guards.get(g) ?? false,
      timerStart: (t, _id, ms, periodic) => void calls.push(timerStartCall(t, ms, periodic)),
      timerStop: (t) => void calls.push(timerStopCall(t)),
    },
    {
      ...(opts.signalQueue !== undefined ? { signalQueue: opts.signalQueue } : {}),
      ...(opts.maxMicrosteps !== undefined ? { maxMicrosteps: opts.maxMicrosteps } : {}),
      onStep: (e) => {
        const l = line(e);
        if (l) out.push(l);
      },
    },
  );
  /** Active vertices none of whose children is active (the trace's `active`, as the editor's simulator records it). */
  const leaves = (): Id[] => {
    const active = new Set(m.activeIds());
    return [...active].filter((id) => {
      const v = index.vertices.get(id)?.vertex;
      return v?.kind !== "state" || !v.regions?.some((r) => r.states.some((x) => active.has(x.id)));
    });
  };
  const active = (): string => {
    const ids = m.activeIds().filter((id) => index.vertices.get(id)?.vertex.kind === "state");
    // leaves only: an active state none of whose child states is active
    const shown = ids.filter((id) => !ids.some((o) => o !== id && name(o).startsWith(name(id) + "/")));
    return `   active: ${shown.length ? shown.map(name).join(", ") : "(none)"}`;
  };
  /** How a trace names a state: its name when that is unique, else its id. */
  const ref = (id: Id): string => {
    const v = index.vertices.get(id)?.vertex;
    return v?.name !== undefined && resolveStateRef(doc, v.name) === id ? v.name : id;
  };
  /** Run a reset or an event, recording it as a trace step; false when the run cannot go on. */
  const record = (send: string | undefined): boolean => {
    const step: TraceStep = {};
    const changed: Record<string, boolean> = {};
    for (const [g, v] of guards)
      if ((traced.get(g) ?? false) !== v) {
        changed[g] = v;
        traced.set(g, v);
      }
    if (Object.keys(changed).length) step.guards = changed;
    if (send === undefined) step.reset = true;
    else step.send = send;
    calls = [];
    let goOn = true;
    try {
      if (send === undefined) m.reset();
      else if (m.process(send) === 0) out.push("   (nothing fired)");
      step.expect = [...calls];
      const l = leaves();
      if (l.length) step.active = l.map(ref);
      out.push(active());
    } catch (e) {
      if (!(e instanceof MachineError)) throw e;
      out.push(`   error ${e.code}: ${e.message}`);
      step.error = e.code;
      goOn = e.code === "unknown-event";
    }
    recorded.push(step);
    return goOn;
  };
  if (record(undefined))
    for (const step of steps) {
      if (typeof step !== "string") {
        for (const [g, v] of Object.entries(step.guards)) guards.set(g, v);
        out.push(
          `   guards: ${Object.entries(step.guards)
            .map(([g, v]) => `${g}=${v}`)
            .join(" ")}`,
        );
        continue;
      }
      if (!record(step)) break;
    }
  return { text: out.join("\n"), steps: recorded };
}

/** The run as text: one block per event, then the active states. Throws MachineError when the model has errors. */
export function simulate(doc: UfsmDocument, steps: readonly SimStep[], opts: SimulateOptions = {}): string {
  return run(doc, steps, opts).text;
}

/**
 * The run as a conformance trace on `model` (the model's path relative to the trace file). Options that differ from
 * the model's own go into the trace's `options`. Guard changes after the last event are not kept (a trace step needs
 * a reset or an event to check).
 */
export function simulateTrace(
  doc: UfsmDocument,
  steps: readonly SimStep[],
  opts: SimulateOptions & { model: string; doc?: string },
): Trace {
  const trace: Trace = { model: opts.model, steps: run(doc, steps, opts).steps };
  if (opts.doc) trace.doc = opts.doc;
  const own = behaviourOptions(doc);
  const options: TraceOptions = {};
  if (opts.signalQueue !== undefined && opts.signalQueue !== own.signalQueue) options.signalQueue = opts.signalQueue;
  if (opts.maxMicrosteps !== undefined && opts.maxMicrosteps !== own.maxMicrosteps)
    options.maxMicrosteps = opts.maxMicrosteps;
  if (Object.keys(options).length) trace.options = options;
  return trace;
}

/** What replaying a trace gave: passed, or one line per failure (formatFailure). */
export interface ReplayResult {
  passed: boolean;
  steps: number;
  failures: string[];
}

/** Replay `trace` on `doc` with the reference interpreter; its `model` is not read. Throws MachineError for a model with errors. */
export function replayTrace(doc: UfsmDocument, trace: Trace): ReplayResult {
  const failures = runTrace(doc, trace).map((f) => formatFailure(trace, f));
  return { passed: failures.length === 0, steps: trace.steps.length, failures };
}
