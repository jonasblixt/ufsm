// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Jonas Blixt <jonas@blxt.se>

/**
 * The commands an agent edits a machine with. Each one is a TypeBox schema for its parameters and a function that
 * changes a document (a clone, or an Immer draft in the editor) through the same core edits the editor's commands use.
 * runSteps runs a list of them; the caller makes the list one undo step and throws the document away when a step fails.
 *
 * Commands take names, not coordinates, wherever they can: elements by id or path (agent/refs.ts), declarations by
 * name (declared on first use), placement next to another vertex (agent/place.ts), and the enclosing states grow to
 * make room (edit/fit.ts).
 */
import Type, { type Static, type TSchema } from "typebox";
import Value from "typebox/value";
import {
  PAPER_SIZES,
  PSEUDO_KINDS,
  TIMER_UNITS,
  type Id,
  type Paper,
  type PseudoKind,
  type TimerUnit,
  type UfsmDocument,
} from "../format/model";
import { indexV1, type DocIndex } from "../model/doc-index";
import { vertexBox, type Box } from "../diagram/geometry";
import {
  BAR_THICKNESS,
  NEW_BAR_LENGTH,
  PSEUDO_SIZE,
  addRegion,
  addTransition,
  addVertex,
  cannotAdd,
  cannotConnect,
  deleteElements,
} from "../edit/create";
import {
  cannotOffPage,
  moveVertices,
  resetJog,
  resetLabel,
  resizeVertex,
  setOffPage,
  toFreeRoute,
  toSRoute,
} from "../edit/layout";
import {
  addDecl,
  addInternal,
  addTimer,
  declNameProblem,
  deleteDecl,
  renameDecl,
  renameRegion,
  renameVertex,
  setDocText,
  setGuard,
  setMachineDoc,
  setMachineName,
  setPaper,
  setStateActions,
  setTarget,
  setTimer,
  setTransitionActions,
  setTrigger,
  timerDurationProblem,
  timerNameProblem,
} from "../edit/props";
import { addNote } from "../edit/annotations";
import { growToFit } from "../edit/fit";
import { CODE_TARGETS } from "../format/options";
import {
  AgentError,
  actionOf,
  guardOf,
  regionPath,
  resolveRegion,
  resolveState,
  resolveVertex,
  triggerOf,
  vertexPath,
  type ActionSpec,
  type Declared,
  type GuardSpec,
} from "./refs";
import { DIRECTIONS, fitState, newStateSize, placeBox, type PlaceSpec } from "./place";

/** What a step returns: the element it created or changed, and a line for the agent. */
export interface StepResult {
  id?: Id;
  ids?: Id[];
  text: string;
}

export interface StepContext {
  /** The document the steps change (a clone or a draft). */
  doc: UfsmDocument;
  /** Declarations made because a step used a new name. */
  declared: Declared[];
  /** Results of the steps before this one (`$N` refers to `results[N].id`). */
  results: StepResult[];
}

export interface AgentCommand {
  id: string;
  label: string;
  /** What it does, for find_commands: one or two sentences. */
  doc: string;
  params: TSchema;
  run(ctx: StepContext, params: unknown): StepResult;
}

function command<S extends TSchema>(c: {
  id: string;
  label: string;
  doc: string;
  params: S;
  run(ctx: StepContext, params: Static<S>): StepResult;
}): AgentCommand {
  return c as unknown as AgentCommand;
}

// ---------------------------------------------------------------- parameter shapes

const closed = { additionalProperties: false } as const;
const opt = <T extends TSchema>(t: T) => Type.Optional(t);

const Ref = (description: string) =>
  Type.String({ description: `${description}: an id, a path of state names (On/Dimming), or $N for step N's id` });
const PointT = Type.Object({ x: Type.Number(), y: Type.Number() }, closed);
const ActionT = Type.Union(
  [Type.String(), Type.Object({ call: Type.String() }, closed), Type.Object({ emit: Type.String() }, closed)],
  { description: '"name" calls an action, "emit:name" emits a signal; declared on first use' },
);
const GuardT = Type.Union(
  [
    Type.String(),
    Type.Object({ call: Type.String(), not: opt(Type.Boolean()) }, closed),
    Type.Object({ in: Type.String(), not: opt(Type.Boolean()) }, closed),
  ],
  { description: '"name" (guard function), "!name", "in:Path" (state active), "!in:Path"; all terms must hold' },
);
const Actions = (d: string) => opt(Type.Array(ActionT, { description: d }));
const Guard = opt(Type.Array(GuardT, { description: "guard terms, ANDed" }));

/** Where a new vertex goes. */
const placement = {
  in: opt(Ref("the region to add to: a region id, root (default), or a state (a region is added if it has none)")),
  at: opt(Type.Object({ x: Type.Number(), y: Type.Number() }, { ...closed, description: "absolute top-left" })),
  right_of: opt(Ref("place right of this vertex, centred on it")),
  left_of: opt(Ref("place left of this vertex")),
  below: opt(Ref("place below this vertex")),
  above: opt(Ref("place above this vertex")),
  gap: opt(Type.Number({ description: "distance to the vertex named in right_of/left_of/below/above (default 100)" })),
};

interface PlacementParams {
  in?: string;
  at?: { x: number; y: number };
  right_of?: string;
  left_of?: string;
  below?: string;
  above?: string;
  gap?: number;
}

// ---------------------------------------------------------------- helpers

/** `$N`: the id step N of this batch created. */
function r(ctx: StepContext, ref: string): string {
  const m = /^\$(\d+)$/.exec(ref.trim());
  if (!m) return ref;
  const n = Number(m[1]);
  const id = ctx.results[n]?.id;
  if (id === undefined)
    throw new AgentError(
      n >= ctx.results.length
        ? `$${n}: step ${n} has not run yet (steps count from 0)`
        : `$${n}: step ${n} created nothing`,
    );
  return id;
}

function placeSpec(ctx: StepContext, p: PlacementParams): PlaceSpec {
  const given = DIRECTIONS.filter((d) => p[d] !== undefined);
  if (given.length + (p.at ? 1 : 0) > 1)
    throw new AgentError(
      `give one of at, ${DIRECTIONS.join(", ")} (got ${[...(p.at ? ["at"] : []), ...given].join(", ")})`,
    );
  const dir = given[0];
  if (dir) return { next: { dir, ref: r(ctx, p[dir]!), ...(p.gap !== undefined ? { gap: p.gap } : {}) } };
  return p.at ? { at: p.at } : {};
}

/** The region a vertex is added to; a state without regions gets one. */
function targetRegion(ctx: StepContext, ref: string | undefined): Id {
  const { doc } = ctx;
  const found = resolveRegion(indexV1(doc), ref === undefined ? undefined : r(ctx, ref));
  if ("region" in found) return found.region.id;
  const id = addRegion(doc, found.state.id)!;
  makeRoom(doc, found.state.id);
  return id;
}

/** Grow what encloses a vertex so it fits (after it grew or moved). */
function makeRoom(doc: UfsmDocument, id: Id): void {
  const index = indexV1(doc);
  const info = index.vertices.get(id);
  if (info) growToFit(doc, info.region.id, vertexBox(index, id));
}

const box = (index: DocIndex, id: Id): string => {
  const b = vertexBox(index, id);
  return `[${b.x},${b.y} ${b.w}x${b.h}]`;
};

function actionsOf(ctx: StepContext, list: ActionSpec[] | undefined) {
  return list?.map((a) => actionOf(ctx.doc, a, ctx.declared));
}

function guardsOf(ctx: StepContext, list: GuardSpec[] | undefined) {
  return list?.map((g) =>
    guardOf(ctx.doc, typeof g === "object" && "in" in g ? { ...g, in: r(ctx, g.in) } : g, ctx.declared),
  );
}

/** Which of on / auto / completion a transition gets (at most one). */
function triggerSpec(ctx: StepContext, p: { on?: string; auto?: boolean; completion?: boolean }) {
  const n = (p.on !== undefined ? 1 : 0) + (p.auto ? 1 : 0) + (p.completion ? 1 : 0);
  if (n > 1) throw new AgentError("a transition has one trigger: give on, auto or completion, not several");
  if (p.on !== undefined) return { on: triggerOf(ctx.doc, p.on, ctx.declared) };
  if (p.auto) return { auto: true as const };
  if (p.completion) return { completion: true as const };
  return undefined;
}

function transitionId(ctx: StepContext, ref: string): Id {
  const id = r(ctx, ref);
  const index = indexV1(ctx.doc);
  if (!index.transitions.has(id) && !index.internals.has(id))
    throw new AgentError(`no transition '${ref}' (transitions are named by id: inspect_machine lists them)`);
  return id;
}

function duplicateName(index: DocIndex, regionId: Id, name: string, except?: Id): void {
  const region = index.regions.get(regionId)!.region;
  const other = region.states.find((v) => v.kind === "state" && v.name === name && v.id !== except);
  if (other) throw new AgentError(`${regionPath(index, regionId)} already has a state '${name}' (${other.id})`);
}

const PSEUDO_TEXT = PSEUDO_KINDS.join(", ");

// ---------------------------------------------------------------- the commands

const stateAdd = command({
  id: "state.add",
  label: "Add state",
  doc: "Add a state to a region, placed next to another vertex or after the region's last one; enclosing states grow to fit. Returns its id.",
  params: Type.Object(
    {
      name: Type.String({ description: "free text, unique in its region" }),
      ...placement,
      w: opt(Type.Number({ description: "width (default: fits the name, at least 160)" })),
      h: opt(Type.Number({ description: "height (default 80; grows for entry/exit lines)" })),
      entry: Actions("entry actions"),
      exit: Actions("exit actions"),
      doc: opt(Type.String({ description: "documentation" })),
    },
    closed,
  ),
  run(ctx, p) {
    const { doc } = ctx;
    const regionId = targetRegion(ctx, p.in);
    let index = indexV1(doc);
    duplicateName(index, regionId, p.name);
    const size = newStateSize(p.name, p.w, p.h);
    const at = placeBox(index, index.regions.get(regionId)!.region, size.w, size.h, placeSpec(ctx, p));
    const want: Box = { ...at, ...size };
    growToFit(doc, regionId, want);
    const id = addVertex(doc, regionId, "state", want, { name: p.name });
    const entry = actionsOf(ctx, p.entry),
      exit = actionsOf(ctx, p.exit);
    if (entry) setStateActions(doc, id, "entry", entry);
    if (exit) setStateActions(doc, id, "exit", exit);
    if (p.doc) setDocText(doc, id, p.doc);
    fitState(doc, id);
    makeRoom(doc, id);
    index = indexV1(doc);
    return { id, text: `state ${vertexPath(index, id)} (${id}) ${box(index, id)}` };
  },
});

const pseudoAdd = command({
  id: "pseudo.add",
  label: "Add pseudo state",
  doc: `Add a pseudo state (${PSEUDO_TEXT}) to a region. A region has at most one initial or history state. Fork and join bars are vertical unless horizontal. Returns its id.`,
  params: Type.Object(
    {
      kind: Type.Enum([...PSEUDO_KINDS]),
      ...placement,
      name: opt(Type.String({ description: "optional; lets a path name it (otherwise its kind does)" })),
      horizontal: opt(Type.Boolean({ description: "fork/join: a horizontal bar" })),
      length: opt(Type.Number({ description: "fork/join: bar length (default 100)" })),
    },
    closed,
  ),
  run(ctx, p) {
    const { doc } = ctx;
    const regionId = targetRegion(ctx, p.in);
    const index = indexV1(doc);
    const kind = p.kind as PseudoKind;
    const why = cannotAdd(index, regionId, kind);
    if (why) throw new AgentError(why);
    const bar = kind === "fork" || kind === "join";
    const len = p.length ?? NEW_BAR_LENGTH;
    const [w, h] = bar ? (p.horizontal ? [len, BAR_THICKNESS] : [BAR_THICKNESS, len]) : [PSEUDO_SIZE, PSEUDO_SIZE];
    const at = placeBox(index, index.regions.get(regionId)!.region, w, h, placeSpec(ctx, p));
    const want: Box = { ...at, w, h };
    growToFit(doc, regionId, want);
    const id = addVertex(doc, regionId, kind, want, { horizontal: p.horizontal === true });
    if (p.name) renameVertex(doc, id, p.name);
    const after = indexV1(doc);
    return { id, text: `${kind} ${vertexPath(after, id)} (${id}) ${box(after, id)}` };
  },
});

const regionAdd = command({
  id: "region.add",
  label: "Add region",
  doc: "Add a region at the bottom of a state (a second one makes the state orthogonal). The state grows. Returns its id.",
  params: Type.Object({ state: Ref("the state"), name: opt(Type.String()) }, closed),
  run(ctx, p) {
    const s = resolveState(indexV1(ctx.doc), r(ctx, p.state));
    const id = addRegion(ctx.doc, s.id, p.name !== undefined ? { name: p.name } : {})!;
    makeRoom(ctx.doc, s.id);
    return { id, text: `region ${regionPath(indexV1(ctx.doc), id)} (${id})` };
  },
});

const transitionAdd = command({
  id: "transition.add",
  label: "Add transition",
  doc: "Add a transition between two vertices with its trigger (on an event or signal, auto, or completion), guard and actions. Drawn as an S route with automatic ends. Returns its id.",
  params: Type.Object(
    {
      from: Ref("source vertex"),
      to: Ref("target vertex (not an initial state)"),
      on: opt(Type.String({ description: "trigger: an event or signal name (declared as an event on first use)" })),
      auto: opt(Type.Boolean({ description: "eventless: taken as soon as the guard holds" })),
      completion: opt(Type.Boolean({ description: "taken when the source state completes" })),
      guard: Guard,
      do: Actions("transition actions"),
      doc: opt(Type.String()),
      straight: opt(Type.Boolean({ description: "a straight free route instead of an S route" })),
    },
    closed,
  ),
  run(ctx, p) {
    const { doc } = ctx;
    const index = indexV1(doc);
    const from = resolveVertex(index, r(ctx, p.from)),
      to = resolveVertex(index, r(ctx, p.to));
    const why = cannotConnect(index, from, to);
    if (why) throw new AgentError(why);
    const trigger = triggerSpec(ctx, p);
    const guard = guardsOf(ctx, p.guard);
    const actions = actionsOf(ctx, p.do);
    const id = addTransition(doc, from, to, { route: p.straight ? "straight" : "s" });
    if (trigger) setTrigger(doc, id, trigger);
    if (guard) setGuard(doc, id, guard);
    if (actions) setTransitionActions(doc, id, actions);
    if (p.doc) setDocText(doc, id, p.doc);
    const after = indexV1(doc);
    return { id, text: `transition ${id}: ${vertexPath(after, from)} -> ${vertexPath(after, to)}` };
  },
});

const transitionSet = command({
  id: "transition.set",
  label: "Change transition",
  doc: "Change a transition's (or an internal transition's) trigger, guard, actions or documentation. Fields left out stay; an empty list clears.",
  params: Type.Object(
    {
      transition: Ref("transition id"),
      on: opt(Type.String({ description: "trigger event or signal" })),
      auto: opt(Type.Boolean()),
      completion: opt(Type.Boolean()),
      no_trigger: opt(Type.Boolean({ description: "remove the trigger" })),
      guard: Guard,
      do: Actions("transition actions (replaces the list)"),
      doc: opt(Type.String()),
    },
    closed,
  ),
  run(ctx, p) {
    const { doc } = ctx;
    const id = transitionId(ctx, p.transition);
    const internal = indexV1(doc).internals.has(id);
    if (p.no_trigger) {
      if (internal) throw new AgentError("an internal transition needs its event");
      setTrigger(doc, id, undefined);
    } else {
      const trigger = triggerSpec(ctx, p);
      if (trigger && internal && !("on" in trigger)) throw new AgentError("an internal transition takes only on");
      if (trigger) setTrigger(doc, id, trigger);
    }
    const guard = guardsOf(ctx, p.guard);
    if (guard) setGuard(doc, id, guard);
    const actions = actionsOf(ctx, p.do);
    if (actions) setTransitionActions(doc, id, actions);
    if (p.doc !== undefined) setDocText(doc, id, p.doc);
    if (internal) {
      const owner = indexV1(doc).internals.get(id)!.state.id;
      fitState(doc, owner);
      makeRoom(doc, owner);
    }
    return { id, text: `changed ${id}` };
  },
});

const transitionLayout = command({
  id: "transition.layout",
  label: "Transition route and label",
  doc: "Turn a transition into an S route (automatic, recommended) or a free route, and put its label or jog back where they are placed automatically.",
  params: Type.Object(
    {
      transition: Ref("transition id"),
      route: opt(Type.Enum(["s", "free"])),
      reset_label: opt(Type.Boolean()),
      reset_jog: opt(Type.Boolean()),
    },
    closed,
  ),
  run(ctx, p) {
    const id = transitionId(ctx, p.transition);
    if (p.route === "s") toSRoute(ctx.doc, id);
    if (p.route === "free") toFreeRoute(ctx.doc, id);
    if (p.reset_jog) resetJog(ctx.doc, id);
    if (p.reset_label) resetLabel(ctx.doc, id);
    return { id, text: `laid out ${id}` };
  },
});

const stateSet = command({
  id: "state.set",
  label: "Change state",
  doc: "Rename a state (or name a pseudo state), replace its entry or exit actions, or set its documentation. The state grows to show its action lines.",
  params: Type.Object(
    {
      state: Ref("the state"),
      name: opt(Type.String()),
      entry: Actions("entry actions (replaces the list)"),
      exit: Actions("exit actions (replaces the list)"),
      doc: opt(Type.String()),
    },
    closed,
  ),
  run(ctx, p) {
    const { doc } = ctx;
    let index = indexV1(doc);
    const id = resolveVertex(index, r(ctx, p.state));
    const v = index.vertices.get(id)!;
    if (v.vertex.kind !== "state" && (p.entry || p.exit || p.doc !== undefined))
      throw new AgentError(`${v.vertex.kind} has only a name`);
    if (p.name !== undefined) {
      if (v.vertex.kind === "state") duplicateName(index, v.region.id, p.name, id);
      renameVertex(doc, id, p.name);
    }
    const entry = actionsOf(ctx, p.entry),
      exit = actionsOf(ctx, p.exit);
    if (entry) setStateActions(doc, id, "entry", entry);
    if (exit) setStateActions(doc, id, "exit", exit);
    if (p.doc !== undefined) setDocText(doc, id, p.doc);
    fitState(doc, id);
    makeRoom(doc, id);
    index = indexV1(doc);
    return { id, text: `changed ${vertexPath(index, id)} (${id}) ${box(index, id)}` };
  },
});

const stateFit = command({
  id: "state.fit",
  label: "Fit state",
  doc: "Widen a state to its name, make it tall enough for its action lines, and grow the states around it to make room.",
  params: Type.Object({ state: Ref("the state") }, closed),
  run(ctx, p) {
    const id = resolveVertex(indexV1(ctx.doc), r(ctx, p.state));
    fitState(ctx.doc, id);
    makeRoom(ctx.doc, id);
    const index = indexV1(ctx.doc);
    return { id, text: `${vertexPath(index, id)} ${box(index, id)}` };
  },
});

const internalAdd = command({
  id: "internal.add",
  label: "Add internal transition",
  doc: "Add an internal transition (static reaction) to a state: on an event or signal, with guard and actions, without leaving the state. Drawn in the action block.",
  params: Type.Object(
    {
      state: Ref("the state"),
      on: Type.String({ description: "event or signal name" }),
      guard: Guard,
      do: Actions("actions"),
    },
    closed,
  ),
  run(ctx, p) {
    const { doc } = ctx;
    const s = resolveState(indexV1(doc), r(ctx, p.state));
    const id = addInternal(doc, s.id, triggerOf(doc, p.on, ctx.declared))!;
    const guard = guardsOf(ctx, p.guard);
    if (guard) setGuard(doc, id, guard);
    const actions = actionsOf(ctx, p.do);
    if (actions) setTransitionActions(doc, id, actions);
    fitState(doc, s.id);
    makeRoom(doc, s.id);
    return { id, text: `internal transition ${id} in ${vertexPath(indexV1(doc), s.id)}` };
  },
});

const timerAdd = command({
  id: "timer.add",
  label: "Add timer",
  doc: "Add a timer to a state: started on entry, stopped on exit, sends its event after (one-shot) or every (periodic) the duration. The application runs the clock.",
  params: Type.Object(
    {
      state: Ref("the state"),
      event: Type.String({ description: "event sent on expiry (declared on first use)" }),
      after: opt(Type.Integer({ minimum: 1, description: "one-shot duration" })),
      every: opt(Type.Integer({ minimum: 1, description: "period" })),
      unit: opt(Type.Enum([...TIMER_UNITS], { description: "default s" })),
      name: opt(Type.String({ description: "identifier (default timerN)" })),
    },
    closed,
  ),
  run(ctx, p) {
    const { doc } = ctx;
    if ((p.after === undefined) === (p.every === undefined)) throw new AgentError("give after or every");
    const s = resolveState(indexV1(doc), r(ctx, p.state));
    const count = (p.after ?? p.every)!;
    const unit = (p.unit ?? "s") as TimerUnit;
    const durWhy = timerDurationProblem(count, unit);
    if (durWhy) throw new AgentError(durWhy);
    if (p.name !== undefined) {
      const nameWhy = timerNameProblem(indexV1(doc), p.name);
      if (nameWhy) throw new AgentError(nameWhy);
    }
    const event = triggerOf(doc, p.event, ctx.declared);
    const id = addTimer(doc, s.id, event, p.name !== undefined ? { name: p.name } : {})!;
    setTimer(doc, id, { kind: p.after !== undefined ? "after" : "every", count, unit });
    fitState(doc, s.id);
    makeRoom(doc, s.id);
    return { id, text: `timer ${id} in ${vertexPath(indexV1(doc), s.id)}` };
  },
});

const regionSet = command({
  id: "region.set",
  label: "Change region",
  doc: "Name a region, or draw it on a sheet of its own (own_sheet: true) so a crowded composite state stays readable, or back inline.",
  params: Type.Object(
    {
      region: Ref("region id, or a state with one region"),
      name: opt(Type.String()),
      own_sheet: opt(Type.Boolean()),
    },
    closed,
  ),
  run(ctx, p) {
    const { doc } = ctx;
    const found = resolveRegion(indexV1(doc), r(ctx, p.region));
    if (!("region" in found)) throw new AgentError(`'${p.region}' has no regions`);
    const id = found.region.id;
    if (p.name !== undefined) renameRegion(doc, id, p.name);
    if (p.own_sheet !== undefined) {
      const why = p.own_sheet ? cannotOffPage(indexV1(doc), id) : undefined;
      if (why) throw new AgentError(why);
      setOffPage(doc, id, p.own_sheet);
    }
    return { id, text: `region ${regionPath(indexV1(doc), id)} (${id})` };
  },
});

const vertexMove = command({
  id: "vertex.move",
  label: "Move vertex",
  doc: "Move a vertex with its contents: to an absolute top-left (x, y) or by (dx, dy). It stays inside its region's band; the enclosing states grow when it moves right or down past their edge.",
  params: Type.Object(
    {
      vertex: Ref("the vertex"),
      x: opt(Type.Number()),
      y: opt(Type.Number()),
      dx: opt(Type.Number()),
      dy: opt(Type.Number()),
    },
    closed,
  ),
  run(ctx, p) {
    const { doc } = ctx;
    let index = indexV1(doc);
    const id = resolveVertex(index, r(ctx, p.vertex));
    const b = vertexBox(index, id);
    const dx = p.x !== undefined ? p.x - b.x : (p.dx ?? 0),
      dy = p.y !== undefined ? p.y - b.y : (p.dy ?? 0);
    growToFit(doc, index.vertices.get(id)!.region.id, { ...b, x: b.x + Math.max(dx, 0), y: b.y + Math.max(dy, 0) });
    const moved = moveVertices(doc, [id], dx, dy, id);
    index = indexV1(doc);
    const note = Math.abs(moved.x - dx) > 5 || Math.abs(moved.y - dy) > 5 ? " (stopped at its region's edge)" : "";
    return { id, text: `${vertexPath(index, id)} ${box(index, id)}${note}` };
  },
});

const vertexResize = command({
  id: "vertex.resize",
  label: "Resize vertex",
  doc: "Set a state's (or bar's) width and/or height; the top-left stays. It cannot shrink past its contents; enclosing states grow to fit.",
  params: Type.Object({ vertex: Ref("the vertex"), w: opt(Type.Number()), h: opt(Type.Number()) }, closed),
  run(ctx, p) {
    const { doc } = ctx;
    let index = indexV1(doc);
    const id = resolveVertex(index, r(ctx, p.vertex));
    const b = vertexBox(index, id);
    const want = { ...b, w: p.w ?? b.w, h: p.h ?? b.h };
    growToFit(doc, index.vertices.get(id)!.region.id, want);
    resizeVertex(doc, id, {
      ...(p.w !== undefined ? { right: b.x + p.w } : {}),
      ...(p.h !== undefined ? { bottom: b.y + p.h } : {}),
    });
    makeRoom(doc, id);
    index = indexV1(doc);
    return { id, text: `${vertexPath(index, id)} ${box(index, id)}` };
  },
});

const noteAdd = command({
  id: "note.add",
  label: "Add note",
  doc: "Add a documentation note (no effect on behaviour) to a region. todo: true lists it in Problems.",
  params: Type.Object(
    {
      text: Type.String(),
      ...placement,
      w: opt(Type.Number({ description: "default 200" })),
      h: opt(Type.Number({ description: "default 60" })),
      todo: opt(Type.Boolean()),
    },
    closed,
  ),
  run(ctx, p) {
    const { doc } = ctx;
    const regionId = targetRegion(ctx, p.in);
    const index = indexV1(doc);
    const w = p.w ?? 200,
      h = p.h ?? 60;
    const at = placeBox(index, index.regions.get(regionId)!.region, w, h, placeSpec(ctx, p));
    growToFit(doc, regionId, { ...at, w, h });
    const id = addNote(doc, regionId, { ...at, w, h }, p.text, { todo: p.todo === true });
    return { id, text: `note ${id} at (${at.x},${at.y})` };
  },
});

const deleteCmd = command({
  id: "delete",
  label: "Delete",
  doc: "Delete states, pseudo states, regions, transitions, internal transitions, timers or notes, with everything inside them and the transitions attached. Declarations stay (decl.delete).",
  params: Type.Object({ refs: Type.Array(Ref("element"), { minItems: 1 }) }, closed),
  run(ctx, p) {
    const index = indexV1(ctx.doc);
    const ids = p.refs.map((ref) => {
      const id = r(ctx, ref);
      if (
        index.regions.has(id) ||
        index.transitions.has(id) ||
        index.internals.has(id) ||
        index.timers.has(id) ||
        index.vertices.has(id) ||
        ctx.doc.diagram?.notes?.[id] ||
        ctx.doc.diagram?.frames?.[id] ||
        ctx.doc.diagram?.arrows?.[id]
      )
        return id;
      return resolveVertex(index, id);
    });
    if (ids.includes(ctx.doc.machine.root.id)) throw new AgentError("the root region cannot be deleted");
    const removed = deleteElements(ctx.doc, ids);
    return { ids: [...removed], text: `deleted ${removed.size} element${removed.size === 1 ? "" : "s"}` };
  },
});

const DeclKindT = Type.Enum(["event", "signal", "action", "guard"]);
type DeclKindName = "event" | "signal" | "action" | "guard";

function declByName(doc: UfsmDocument, name: string): Id {
  for (const { decl } of indexV1(doc).decls.values()) if (decl.name === name) return decl.id;
  throw new AgentError(`nothing is declared as '${name}'`);
}

const declAdd = command({
  id: "decl.add",
  label: "Declare",
  doc: "Declare an event, signal, action or guard (names are C identifiers, unique across all four kinds). Usually not needed: commands declare names on first use. A signal is emitted by the machine itself.",
  params: Type.Object({ kind: DeclKindT, name: Type.String(), doc: opt(Type.String()) }, closed),
  run(ctx, p) {
    const why = declNameProblem(indexV1(ctx.doc), p.name);
    if (why) throw new AgentError(why);
    const id = addDecl(ctx.doc, p.kind as DeclKindName, p.name);
    if (p.doc) setDocText(ctx.doc, id, p.doc);
    return { id, text: `${p.kind} ${p.name} (${id})` };
  },
});

const declRename = command({
  id: "decl.rename",
  label: "Rename declaration",
  doc: "Rename an event, signal, action or guard; every use follows.",
  params: Type.Object({ name: Type.String(), to: Type.String(), doc: opt(Type.String()) }, closed),
  run(ctx, p) {
    const id = declByName(ctx.doc, p.name);
    const why = p.to === p.name ? undefined : declNameProblem(indexV1(ctx.doc), p.to, id);
    if (why) throw new AgentError(why);
    renameDecl(ctx.doc, id, p.to);
    if (p.doc !== undefined) setDocText(ctx.doc, id, p.doc);
    return { id, text: `${p.name} -> ${p.to}` };
  },
});

const declDelete = command({
  id: "decl.delete",
  label: "Delete declaration",
  doc: "Delete a declaration and its uses (calls, emits and guard terms go; transitions it triggers lose their trigger; internal transitions and timers on it are deleted).",
  params: Type.Object({ name: Type.String() }, closed),
  run(ctx, p) {
    const id = declByName(ctx.doc, p.name);
    deleteDecl(ctx.doc, id);
    return { id, text: `deleted ${p.name}` };
  },
});

const machineSet = command({
  id: "machine.set",
  label: "Machine properties",
  doc: "Set the machine's name (an identifier: it names the generated code), its documentation, the paper size of its sheets, or its code generator target.",
  params: Type.Object(
    {
      name: opt(Type.String()),
      doc: opt(Type.String()),
      paper: opt(Type.Enum(Object.keys(PAPER_SIZES))),
      target: opt(Type.Enum([...CODE_TARGETS])),
    },
    closed,
  ),
  run(ctx, p) {
    if (p.name !== undefined) setMachineName(ctx.doc, p.name);
    if (p.doc !== undefined) setMachineDoc(ctx.doc, p.doc);
    if (p.paper !== undefined) setPaper(ctx.doc, p.paper as Paper);
    if (p.target !== undefined) setTarget(ctx.doc, p.target);
    return { text: "machine changed" };
  },
});

/** Every command, in the order find_commands lists them without a query. */
export const AGENT_COMMANDS: readonly AgentCommand[] = [
  stateAdd,
  pseudoAdd,
  transitionAdd,
  regionAdd,
  internalAdd,
  timerAdd,
  noteAdd,
  stateSet,
  transitionSet,
  transitionLayout,
  regionSet,
  stateFit,
  vertexMove,
  vertexResize,
  deleteCmd,
  declAdd,
  declRename,
  declDelete,
  machineSet,
];

const BY_ID = new Map(AGENT_COMMANDS.map((c) => [c.id, c]));

export function agentCommand(id: string): AgentCommand | undefined {
  return BY_ID.get(id);
}

// ---------------------------------------------------------------- running steps

export interface Step {
  command: string;
  params?: unknown;
}

/** A step failed: nothing of the batch should be kept. */
export class StepError extends Error {
  constructor(
    readonly index: number,
    readonly command: string,
    message: string,
  ) {
    super(message);
    this.name = "StepError";
  }
}

/** The first schema error of `value`, as "path: message". */
export function paramsProblem(schema: TSchema, value: unknown): string | undefined {
  if (Value.Check(schema, value)) return undefined;
  const all = [...Value.Errors(schema, value)] as unknown as {
    instancePath?: string;
    message: string;
    params?: Record<string, unknown>;
  }[];
  // an unknown key says more than the union's "expected one of"
  const first = all.find((e) => e.params?.["additionalProperties"] !== undefined) ?? all[0];
  if (!first) return "invalid parameters";
  const where = (first.instancePath ?? "").replace(/^\//, "").replace(/\//g, ".");
  const extra = first.params?.["additionalProperties"];
  const what = extra !== undefined ? `unknown parameter '${String(extra)}'` : first.message;
  return where ? `${where}: ${what}` : what;
}

/**
 * Run steps in order on `doc` (which they change). Throws StepError at the first step that fails; the document is
 * then half changed and must be thrown away.
 */
export function runSteps(doc: UfsmDocument, steps: readonly Step[]): { results: StepResult[]; declared: Declared[] } {
  const ctx: StepContext = { doc, declared: [], results: [] };
  for (const [i, step] of steps.entries()) {
    const c = BY_ID.get(step.command);
    if (!c) {
      const near = findCommands(step.command, 3).map((x) => x.id);
      throw new StepError(
        i,
        step.command,
        `unknown command '${step.command}'${near.length ? ` (did you mean ${near.join(", ")}?)` : ""}`,
      );
    }
    const params = step.params ?? {};
    const problem = paramsProblem(c.params, params);
    if (problem)
      throw new StepError(
        i,
        c.id,
        `${problem}; find_commands {"query": "${c.id}", "detail": true} shows the parameters`,
      );
    try {
      ctx.results.push(c.run(ctx, params));
    } catch (e) {
      throw new StepError(i, c.id, e instanceof Error ? e.message : String(e));
    }
  }
  return { results: ctx.results, declared: ctx.declared };
}

// ---------------------------------------------------------------- discovery

/** Commands ranked by the words of `query` (in the id, the label, the description). */
export function findCommands(query: string, limit = 10): AgentCommand[] {
  const words = query
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter((w) => w.length > 0);
  if (words.length === 0) return AGENT_COMMANDS.slice(0, limit);
  const scored = AGENT_COMMANDS.map((c) => {
    const id = c.id.toLowerCase(),
      lab = c.label.toLowerCase(),
      doc = c.doc.toLowerCase();
    let score = 0;
    for (const w of words) score += (id.includes(w) ? 4 : 0) + (lab.includes(w) ? 2 : 0) + (doc.includes(w) ? 1 : 0);
    if (id === query.toLowerCase()) score += 100;
    return { c, score };
  });
  return scored
    .filter((s) => s.score > 0)
    .sort((a, b) => b.score - a.score)
    .slice(0, limit)
    .map((s) => s.c);
}

/** A one-line signature: `state.add {name, in?, at?, ...}`. */
export function commandSignature(c: AgentCommand): string {
  const props = (c.params as { properties?: Record<string, unknown>; required?: string[] }).properties ?? {};
  const req = new Set((c.params as { required?: string[] }).required ?? []);
  return `${c.id} {${Object.keys(props)
    .map((k) => (req.has(k) ? k : `${k}?`))
    .join(", ")}}`;
}
