// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Jonas Blixt <jonas@blxt.se>

/**
 * Running a machine for an agent: reset, then events one by one on the reference interpreter, printing every step the
 * way `ufsm run` does, and the active leaf states after each event. Guards are false unless set; a step can change
 * them between events.
 */
import type { Id, UfsmDocument } from "../format/model";
import { indexV1 } from "../model/doc-index";
import { internalTransitionLabel } from "../model/labels";
import { MachineError, type StepEvent } from "../runtime/contract";
import { Interpreter } from "../interp/interpreter";
import { vertexPath } from "./refs";

/** An event name, or `{guards}` to change guard values before the next event. */
export type SimStep = string | { guards: Record<string, boolean> };

export interface SimulateOptions {
  guards?: Record<string, boolean>;
  signalQueue?: number;
  maxMicrosteps?: number;
}

/** The run as text: one block per event, then the active states. Throws MachineError when the model has errors. */
export function simulate(doc: UfsmDocument, steps: readonly SimStep[], opts: SimulateOptions = {}): string {
  const index = indexV1(doc);
  const guards = new Map(Object.entries(opts.guards ?? {}));
  const out: string[] = [];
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
        return `   start ${e.timer} (${e.periodic ? "every " : ""}${e.ms} ms)`;
      case "timer-stop":
        return `   stop  ${e.timer}`;
      case "terminate":
        return "   terminated";
    }
  };
  const m = new Interpreter(
    doc,
    { guard: (g) => guards.get(g) ?? false },
    {
      ...(opts.signalQueue !== undefined ? { signalQueue: opts.signalQueue } : {}),
      ...(opts.maxMicrosteps !== undefined ? { maxMicrosteps: opts.maxMicrosteps } : {}),
      onStep: (e) => {
        const l = line(e);
        if (l) out.push(l);
      },
    },
  );
  const active = (): string => {
    const ids = m.activeIds().filter((id) => index.vertices.get(id)?.vertex.kind === "state");
    // leaves only: an active state none of whose children is active
    const leaves = ids.filter((id) => !ids.some((o) => o !== id && name(o).startsWith(name(id) + "/")));
    return `   active: ${leaves.length ? leaves.map(name).join(", ") : "(none)"}`;
  };
  m.reset();
  out.push(active());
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
    try {
      const fired = m.process(step);
      if (fired === 0) out.push("   (nothing fired)");
    } catch (e) {
      if (!(e instanceof MachineError)) throw e;
      out.push(`   error ${e.code}: ${e.message}`);
      if (e.code !== "unknown-event") break;
      continue;
    }
    out.push(active());
  }
  return out.join("\n");
}
