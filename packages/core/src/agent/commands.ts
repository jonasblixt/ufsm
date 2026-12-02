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
  GRID,
  PAPER_SIZES,
  PSEUDO_KINDS,
  TIMER_APP,
  TIMER_UNITS,
  type Id,
  type Paper,
  type PseudoKind,
  type State,
  type TimerUnit,
  type UfsmDocument,
} from "../format/model";
import { ancestors, commonRegion, indexV1, type DocIndex } from "../model/doc-index";
import { transitionLabelBox } from "../diagram/label-layout";
import { transitionLabel } from "../model/labels";
import { drawingMetrics } from "../check/readability";
import { edgeGeometry, isOffPage, regionBoxes, routeInfo, vertexBox, type Box } from "../diagram/geometry";
import { sideLength } from "../diagram/route";
import {
  BAR_THICKNESS,
  NEW_BAR_LENGTH,
  PSEUDO_SIZE,
  addRegion,
  splitRegion,
  REGION_SIDES,
  type RegionSide,
  addTransition,
  addVertex,
  cannotAdd,
  cannotConnect,
  cannotReconnect,
  deleteElements,
  reconnectTransition,
} from "../edit/create";
import {
  MIN_BAND,
  cannotOffPage,
  moveVertices,
  resetJog,
  resetLabel,
  resetRoute,
  resizeVertex,
  setJog,
  setLabel,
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
  setModelOption,
  setTarget,
  setTargetOption,
  setTimer,
  setTransitionActions,
  setTrigger,
  timerDurationProblem,
  timerNameProblem,
} from "../edit/props";
import { addNote, annotationBounds, moveSelection } from "../edit/annotations";
import { growToFit, setRegionSize } from "../edit/fit";
import { layoutRegion } from "../edit/auto-layout";
import { CODE_TARGETS, type CodeTarget } from "../format/options";
import { C_TARGET_KEYS } from "../backends/c";
import { CPP_TARGET_KEYS } from "../backends/cpp";
import { CSHARP_TARGET_KEYS } from "../backends/csharp";
import { GO_TARGET_KEYS } from "../backends/go";
import { PYTHON_TARGET_KEYS } from "../backends/python";
import { RUST_TARGET_KEYS } from "../backends/rust";
import { TS_TARGET_KEYS } from "../backends/ts";
import { hasFixedEnds, modelSettingsText, routeText, targetSettingsText } from "./describe";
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
import { DIRECTIONS, fitState, newStateSize, placeVertex, settleBeside, type PlaceSpec } from "./place";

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

/** Bounds of what an agent may ask for: a few A1 sheets (4768 x 3368) of room, sizes up to most of one. */
export const COORD_MAX = 15000;
export const SIZE_MAX = 10000;
export const GAP_MAX = 2000;
/** An absolute coordinate on a sheet. */
const Coord = (description?: string) =>
  Type.Number({ minimum: 0, maximum: COORD_MAX, ...(description ? { description } : {}) });
/** A distance to move by. */
const Delta = () => Type.Number({ minimum: -COORD_MAX, maximum: COORD_MAX });
/** A width or height. */
const Size = (description: string, minimum = 20) => Type.Number({ minimum, maximum: SIZE_MAX, description });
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
  in: opt(
    Ref(
      'the region to add to: a region id, root (default; "root" always means the root region, even when a state is named root), a path ending in a region name, or a state (a region is added if it has none)',
    ),
  ),
  at: opt(Type.Object({ x: Coord(), y: Coord() }, { ...closed, description: "absolute top-left" })),
  right_of: opt(Ref("place right of this vertex, centred on it")),
  left_of: opt(
    Ref("place left of this vertex, centred on it (the region's contents move right when there is no room)"),
  ),
  below: opt(Ref("place below this vertex, centred on it")),
  above: opt(Ref("place above this vertex, centred on it (the region's contents move down when there is no room)")),
  gap: opt(
    Type.Number({
      minimum: 0,
      maximum: GAP_MAX,
      description: "distance to the vertex named in right_of/left_of/below/above (default 100)",
    }),
  ),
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

/** A note for a step's reply when `in: "root"` met a state named root (root always means the root region). */
function rootNote(index: DocIndex, ref: string | undefined): string {
  if (ref?.trim() !== "root") return "";
  const named = [...index.vertices.values()].find((v) => v.vertex.kind === "state" && v.vertex.name === "root");
  return named
    ? ` (in the root region: "root" always means it; to add into the state named root, give in: "${named.vertex.id}")`
    : "";
}

/** Transitions attached to `id` or a vertex inside it whose ends do not follow automatically. */
function fixedRoutes(index: DocIndex, id: Id): string {
  const inside = (v: Id): boolean => v === id || ancestors(index, v).some((a) => a.id === id);
  const list = index.doc.machine.transitions.filter(
    (t) => inside(t.from) !== inside(t.to) && hasFixedEnds(index, t.id),
  );
  if (list.length === 0) return "";
  return `; ${list.map((t) => `${t.id} (${routeText(index, t.id)})`).join(", ")} keep${list.length === 1 ? "s" : ""} ${list.length === 1 ? "its" : "their"} ends where they were: transition.layout {reset: true} makes ${list.length === 1 ? "it" : "them"} automatic`;
}

/**
 * Grow the states around a transition so its label fits inside the region it is drawn in (with growToFit's margin):
 * otherwise a label drawn beside a line near a composite's edge runs out across its border.
 */
function roomForLabel(doc: UfsmDocument, id: Id): void {
  const index = indexV1(doc);
  const t = index.transitions.get(id);
  if (!t) return;
  const label = transitionLabelBox(index, t);
  if (!label) return;
  const region = commonRegion(index, t.from, t.to);
  growToFit(doc, region.id, label, GRID);
}

const box = (index: DocIndex, id: Id): string => {
  const b = vertexBox(index, id);
  return `[${b.x},${b.y} ${b.w}x${b.h}]`;
};

function actionsOf(ctx: StepContext, list: ActionSpec[] | undefined) {
  return list?.map((a) => actionOf(ctx.doc, a, ctx.declared));
}

function guardsOf(ctx: StepContext, list: GuardSpec[] | undefined) {
  return list?.map((g) => {
    if (typeof g === "object") return guardOf(ctx.doc, "in" in g ? { ...g, in: r(ctx, g.in) } : g, ctx.declared);
    // "in:$N" and "!in:$N" name the state step N created, as {in: "$N"} does
    const m = /^(\s*!?\s*in\s*:\s*)(.+)$/.exec(g);
    return guardOf(ctx.doc, m ? `${m[1]}${r(ctx, m[2]!)}` : g, ctx.declared);
  });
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
      w: opt(Size("width (default: fits the name, at least 160)")),
      h: opt(Size("height (default 80; grows for entry/exit lines)")),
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
    const spec = placeSpec(ctx, p);
    const states = index.regions.get(regionId)!.region.states;
    const last = states[states.length - 1];
    const note = rootNote(index, p.in);
    const at = placeVertex(doc, regionId, size.w, size.h, spec);
    const want: Box = { ...at, ...size };
    growToFit(doc, regionId, want);
    const id = addVertex(doc, regionId, "state", want, { name: p.name });
    const entry = actionsOf(ctx, p.entry),
      exit = actionsOf(ctx, p.exit);
    if (entry) setStateActions(doc, id, "entry", entry);
    if (exit) setStateActions(doc, id, "exit", exit);
    if (p.doc) setDocText(doc, id, p.doc);
    fitState(doc, id);
    // beside its reference, or right of the region's last vertex: on the same centre line, the route runs straight
    const beside = spec.next ?? (spec.at || !last ? undefined : { dir: "right_of" as const, ref: last.id });
    if (beside) settleBeside(doc, id, beside, { w: p.w !== undefined, h: p.h !== undefined });
    makeRoom(doc, id);
    index = indexV1(doc);
    return { id, text: `state ${vertexPath(index, id)} (${id}) ${box(index, id)}${note}` };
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
      length: opt(Size("fork/join: bar length (default 100)")),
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
    const note = rootNote(index, p.in);
    const at = placeVertex(doc, regionId, w, h, placeSpec(ctx, p));
    const want: Box = { ...at, w, h };
    growToFit(doc, regionId, want);
    const id = addVertex(doc, regionId, kind, want, { horizontal: p.horizontal === true });
    if (p.name) renameVertex(doc, id, p.name);
    const after = indexV1(doc);
    return { id, text: `${kind} ${vertexPath(after, id)} (${id}) ${box(after, id)}${note}` };
  },
});

const regionAdd = command({
  id: "region.add",
  label: "Add region",
  doc: "Add a region to a state (a second one makes the state orthogonal). side says where: below (the default, regions stacked top to bottom), above, right or left (side by side). Without beside the region is a row or column along that edge of the state, next to everything the state has, and the state grows. With beside (one of the state's regions) that region is split: the new one takes the half of its cell on that side, and the state grows only by what the region's contents do not leave. In document order the new region comes after what it is added to (below, right) or before it (above, left). Returns its id.",
  params: Type.Object(
    {
      state: Ref("the state"),
      name: opt(Type.String()),
      side: opt(Type.Enum([...REGION_SIDES])),
      beside: opt(Ref("a region of the state to split")),
    },
    closed,
  ),
  run(ctx, p) {
    const s = resolveState(indexV1(ctx.doc), r(ctx, p.state));
    const opts = { ...(p.name !== undefined ? { name: p.name } : {}), side: (p.side ?? "below") as RegionSide };
    let id: Id;
    if (p.beside !== undefined) {
      const found = resolveRegion(indexV1(ctx.doc), r(ctx, p.beside));
      if (!("region" in found) || !s.regions?.some((x) => x.id === found.region.id))
        throw new AgentError(`'${p.beside}' is not a region of ${vertexPath(indexV1(ctx.doc), s.id)}`);
      id = splitRegion(ctx.doc, found.region.id, opts)!;
    } else id = addRegion(ctx.doc, s.id, opts)!;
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
    roomForLabel(doc, id);
    const after = indexV1(doc);
    return { id, text: `transition ${id}: ${vertexPath(after, from)} -> ${vertexPath(after, to)}` };
  },
});

const transitionSet = command({
  id: "transition.set",
  label: "Change transition",
  doc: "Change a transition's (or an internal transition's) trigger, guard, actions or documentation, or move a transition's source or target to another vertex (from, to: it keeps its id, trigger, guard and actions; the moved end is placed automatically). Fields left out stay; an empty list clears.",
  params: Type.Object(
    {
      transition: Ref("transition id"),
      from: opt(Ref("new source vertex")),
      to: opt(Ref("new target vertex (not an initial state)")),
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
    let moved = "";
    for (const which of ["from", "to"] as const) {
      const ref = p[which];
      if (ref === undefined) continue;
      const index = indexV1(doc);
      const vertex = resolveVertex(index, r(ctx, ref));
      const why = cannotReconnect(index, id, which, vertex);
      if (why) throw new AgentError(why);
      reconnectTransition(doc, id, which, vertex);
    }
    if (p.from !== undefined || p.to !== undefined) {
      const after = indexV1(doc);
      const t = after.transitions.get(id)!;
      moved = `: ${vertexPath(after, t.from)} -> ${vertexPath(after, t.to)}`;
    }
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
    if (!internal) roomForLabel(doc, id);
    return { id, text: `changed ${id}${moved}` };
  },
});

const EndSpec = (which: string) =>
  opt(
    Type.Object(
      {
        side: Type.Enum(["left", "right", "top", "bottom"]),
        offset: opt(
          Type.Number({
            minimum: 0,
            maximum: SIZE_MAX,
            description: "along the side from its top or left end (default: the middle)",
          }),
        ),
      },
      { ...closed, description: `pin the ${which} end of an S route to a side of its vertex` },
    ),
  );

const transitionLayout = command({
  id: "transition.layout",
  label: "Transition route and label",
  doc: "Make a transition fully automatic again (reset: an S route with automatic ends, a centred jog and the default label: use it after moving a state when its routes kept pinned ends, as layout.region pins them), or turn it into an S route (route: s converts a free route; it leaves an S route's pinned ends alone) or a free route, or put only its label or jog back where they are placed automatically. To draw a line by hand: pin its ends to sides (from, to: {side, offset}), and place its movable segment (jog: the absolute x of a vertical segment or y of a horizontal one, as inspect_machine gives coordinates) and its label (label: absolute top-left), e.g. so a line leaves a composite state below it rather than running along its border.",
  params: Type.Object(
    {
      transition: Ref("transition id"),
      reset: opt(Type.Boolean({ description: "an S route with nothing pinned: automatic ends, jog and label" })),
      route: opt(Type.Enum(["s", "free"])),
      reset_label: opt(Type.Boolean()),
      reset_jog: opt(Type.Boolean()),
      from: EndSpec("source"),
      to: EndSpec("target"),
      jog: opt(
        Type.Number({
          minimum: -COORD_MAX,
          maximum: COORD_MAX,
          description: "absolute position of the movable segment (x of a vertical one, y of a horizontal one)",
        }),
      ),
      label: opt(
        Type.Object(
          { x: Coord(), y: Coord() },
          { ...closed, description: "absolute top-left of the label's text; it keeps following its line afterwards" },
        ),
      ),
    },
    closed,
  ),
  run(ctx, p) {
    const id = transitionId(ctx, p.transition);
    if (indexV1(ctx.doc).internals.has(id))
      throw new AgentError(`${id} is an internal transition: it is drawn in its state's action block and has no route`);
    if (p.reset && p.route === "free")
      throw new AgentError("reset makes an S route: give reset or route free, not both");
    const pinning = p.from !== undefined || p.to !== undefined || p.jog !== undefined;
    if (pinning && p.route === "free") throw new AgentError("from, to and jog shape an S route: leave out route free");
    if (p.reset_jog && p.jog !== undefined) throw new AgentError("give jog or reset_jog, not both");
    if (p.reset) resetRoute(ctx.doc, id);
    if (p.route === "s" || (pinning && ctx.doc.diagram?.transitions[id]?.route !== "s")) toSRoute(ctx.doc, id);
    if (p.route === "free") toFreeRoute(ctx.doc, id);
    const index = indexV1(ctx.doc);
    const t = index.transitions.get(id)!;
    const e = ctx.doc.diagram!.transitions[id]!;
    for (const which of ["from", "to"] as const) {
      const spec = p[which];
      if (!spec || e.route !== "s") continue;
      const box = vertexBox(index, t[which]);
      const len = sideLength(box, spec.side);
      const offset = Math.round(spec.offset ?? len / 2);
      if (offset > len)
        throw new AgentError(`${which}: offset ${offset} is beyond the ${spec.side} side, which is ${len} long`);
      e[which] = { side: spec.side, offset };
    }
    if (p.jog !== undefined) {
      const info = routeInfo(indexV1(ctx.doc), id);
      if (!info?.jog)
        throw new AgentError(
          `${id} has no movable segment now (a straight line or an L): pin its ends to other sides first`,
        );
      setJog(ctx.doc, id, p.jog);
    }
    if (p.reset_jog) resetJog(ctx.doc, id);
    if (p.reset_label && p.label) throw new AgentError("give label or reset_label, not both");
    if (p.reset_label) resetLabel(ctx.doc, id);
    if (p.label) {
      const ix = indexV1(ctx.doc);
      if (!transitionLabel(ix, ix.transitions.get(id)!))
        throw new AgentError(`${id} has no label to place: it has no trigger, guard or actions`);
      // the text's top-left where asked: the stored place is the label's anchor, a little above its text
      const t = ix.transitions.get(id)!;
      const anchor = edgeGeometry(ix, id)!.label!;
      const text = transitionLabelBox(ix, t)!;
      setLabel(ctx.doc, id, { x: p.label.x - (text.x - anchor.x), y: p.label.y - (text.y - anchor.y) });
      // the anchor snaps to the grid, the text sits a little below it: put the text exactly where asked
      const placed = transitionLabelBox(indexV1(ctx.doc), t)!;
      const stored = ctx.doc.diagram!.transitions[id]!.label!;
      stored.x += Math.round(p.label.x - placed.x);
      stored.y += Math.round(p.label.y - placed.y);
    }
    const state = routeText(indexV1(ctx.doc), id);
    return { id, text: `laid out ${id}: ${state || "S route, automatic"}` };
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
  doc: 'Add a timer to a state: started on entry, stopped on exit, sends its event after (one-shot) or every (periodic) the duration. The application runs the clock. after or every "app": the application sets the time (no unit; generated code passes 0 ms and the application looks the timer up by name).',
  params: Type.Object(
    {
      state: Ref("the state"),
      event: Type.String({ description: "event sent on expiry (declared on first use)" }),
      after: opt(
        Type.Union([Type.Integer({ minimum: 1 }), Type.Literal("app")], {
          description: 'one-shot duration, or "app" (the application sets it)',
        }),
      ),
      every: opt(
        Type.Union([Type.Integer({ minimum: 1 }), Type.Literal("app")], {
          description: 'period, or "app" (the application sets it)',
        }),
      ),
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
    if (count === TIMER_APP && p.unit !== undefined)
      throw new AgentError('a timer whose time the application sets ("app") has no unit: leave out unit');
    const durWhy = count === TIMER_APP ? undefined : timerDurationProblem(count, unit);
    if (durWhy) throw new AgentError(durWhy);
    if (p.name !== undefined) {
      const nameWhy = timerNameProblem(indexV1(doc), p.name);
      if (nameWhy) throw new AgentError(nameWhy);
    }
    const event = triggerOf(doc, p.event, ctx.declared);
    const id = addTimer(doc, s.id, event, p.name !== undefined ? { name: p.name } : {})!;
    setTimer(doc, id, {
      kind: p.after !== undefined ? "after" : "every",
      count,
      ...(count === TIMER_APP ? {} : { unit }),
    });
    fitState(doc, s.id);
    makeRoom(doc, s.id);
    return { id, text: `timer ${id} in ${vertexPath(indexV1(doc), s.id)}` };
  },
});

const regionSet = command({
  id: "region.set",
  label: "Change region",
  doc: "Name a region, or draw it on a sheet of its own (own_sheet: true) so a crowded composite state stays readable, or back inline. height and width set the size of a region's band inside its state (orthogonal regions are stacked top to bottom, or side by side where region.add put them to the right): the state grows or shrinks by the difference and what lies below or right of the band moves with its contents; a band never gets smaller than its contents need, and regions beside it reach as far as it does.",
  params: Type.Object(
    {
      region: Ref("region id, or a state with one region"),
      name: opt(Type.String()),
      own_sheet: opt(Type.Boolean()),
      height: opt(Size("the band's height", MIN_BAND)),
      width: opt(Size("the band's width", MIN_BAND)),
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
    let band = "";
    if (p.height !== undefined || p.width !== undefined) {
      const index = indexV1(doc);
      const owner = index.regions.get(id)?.owner;
      if (!owner || isOffPage(index, id))
        throw new AgentError(
          `${regionPath(index, id)} is drawn on a sheet of its own: it has no band to size (only a region drawn inside its state has one)`,
        );
      const k = owner.regions!.findIndex((x) => x.id === id);
      const notes: string[] = [];
      if (p.width !== undefined) {
        const got = setRegionSize(doc, id, "x", p.width);
        if (got > p.width) notes.push(`its contents need a width of ${got}`);
      }
      if (p.height !== undefined) {
        const got = setRegionSize(doc, id, "y", p.height);
        if (got > p.height) notes.push(`its contents need ${got}`);
      }
      makeRoom(doc, owner.id);
      const after = indexV1(doc);
      const b = regionBoxes(after, after.vertices.get(owner.id)!.vertex as State)[k]!.box;
      band = ` band [${b.x},${b.y} ${b.w}x${b.h}]${notes.length ? ` (${notes.join("; ")})` : ""}; ${vertexPath(after, owner.id)} ${box(after, owner.id)}`;
    }
    return { id, text: `region ${regionPath(indexV1(doc), id)} (${id})${band}` };
  },
});

const vertexMove = command({
  id: "vertex.move",
  label: "Move vertex",
  doc: "Move a vertex with its contents: to an absolute top-left (x, y) or by (dx, dy). It stays inside its region's band; the enclosing states grow when it moves right or down past their edge. The reply names attached transitions whose ends stay pinned (transition.layout reset makes them automatic). A note or frame (its id, as inspect_machine lists them) moves the same way, but freely: it then belongs to the region under its top-left corner.",
  params: Type.Object(
    {
      vertex: Ref("the vertex, or a note or frame"),
      x: opt(Coord()),
      y: opt(Coord()),
      dx: opt(Delta()),
      dy: opt(Delta()),
    },
    closed,
  ),
  run(ctx, p) {
    const { doc } = ctx;
    let index = indexV1(doc);
    const ref = r(ctx, p.vertex);
    if (doc.diagram?.notes?.[ref] || doc.diagram?.frames?.[ref]) {
      const a = annotationBounds(index, ref)!;
      const kind = doc.diagram.notes?.[ref] ? "note" : "frame";
      moveSelection(
        doc,
        [ref],
        p.x !== undefined ? p.x - a.x : (p.dx ?? 0),
        p.y !== undefined ? p.y - a.y : (p.dy ?? 0),
      );
      const b = annotationBounds(indexV1(doc), ref)!;
      return { id: ref, text: `${kind} ${ref} [${b.x},${b.y} ${b.w}x${b.h}]` };
    }
    const id = resolveVertex(index, ref);
    const b = vertexBox(index, id);
    const dx = p.x !== undefined ? p.x - b.x : (p.dx ?? 0),
      dy = p.y !== undefined ? p.y - b.y : (p.dy ?? 0);
    growToFit(doc, index.vertices.get(id)!.region.id, { ...b, x: b.x + Math.max(dx, 0), y: b.y + Math.max(dy, 0) });
    const moved = moveVertices(doc, [id], dx, dy, id);
    index = indexV1(doc);
    const note = Math.abs(moved.x - dx) > 5 || Math.abs(moved.y - dy) > 5 ? " (stopped at its region's edge)" : "";
    const pinned = moved.x !== 0 || moved.y !== 0 ? fixedRoutes(index, id) : "";
    return { id, text: `${vertexPath(index, id)} ${box(index, id)}${note}${pinned}` };
  },
});

const vertexResize = command({
  id: "vertex.resize",
  label: "Resize vertex",
  doc: "Set a state's (or bar's) width and/or height; the top-left stays. It cannot shrink past its contents; enclosing states grow to fit.",
  params: Type.Object({ vertex: Ref("the vertex"), w: opt(Size("width", 10)), h: opt(Size("height", 10)) }, closed),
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
      w: opt(Size("default 200")),
      h: opt(Size("default 60")),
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
    const note = rootNote(index, p.in);
    const at = placeVertex(doc, regionId, w, h, placeSpec(ctx, p));
    growToFit(doc, regionId, { ...at, w, h });
    const id = addNote(doc, regionId, { ...at, w, h }, p.text, { todo: p.todo === true });
    return { id, text: `note ${id} at (${at.x},${at.y})${note}` };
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

/** A value to set, or null to remove the setting (back to its default). */
const OrNull = <T extends TSchema>(t: T, description: string) => opt(Type.Union([t, Type.Null()], { description }));

const optionsSet = command({
  id: "options.set",
  label: "Machine options",
  doc: "Set the options every code generator, the interpreter and the simulator share: the signal queue size and livelock limit (behaviour), and debug_info and trace (generated API; a target may override them with target.set). null puts one back to its default.",
  params: Type.Object(
    {
      signal_queue: OrNull(
        Type.Integer({ minimum: 0 }),
        "signal queue capacity (default 16; at least 1 when the machine emits signals)",
      ),
      max_microsteps: OrNull(
        Type.Integer({ minimum: 1 }),
        "microsteps per reset/event before a livelock error (default 10000, at least 1)",
      ),
      debug_info: OrNull(Type.Boolean(), "generated code can name events, signals and states (default false)"),
      trace: OrNull(Type.Boolean(), "generated code calls a trace hook the application implements (default false)"),
    },
    closed,
  ),
  run(ctx, p) {
    const given = Object.entries(p).filter(([, v]) => v !== undefined);
    if (given.length === 0) throw new AgentError("give signal_queue, max_microsteps, debug_info or trace");
    const set = <K extends "signalQueue" | "maxMicrosteps" | "debugInfo" | "trace">(
      key: K,
      v: (number | boolean | null) | undefined,
    ) => {
      if (v !== undefined)
        setModelOption(ctx.doc, key, v === null ? undefined : (v as NonNullable<UfsmDocument["options"]>[K]));
    };
    set("signalQueue", p.signal_queue);
    set("maxMicrosteps", p.max_microsteps);
    set("debugInfo", p.debug_info);
    set("trace", p.trace);
    return { text: modelSettingsText(ctx.doc) };
  },
});

/** Each code generator's own keys in `targets.<name>` (besides out, debugInfo and trace). */
export const TARGET_SETTING_KEYS: Readonly<Record<CodeTarget, readonly string[]>> = {
  c: C_TARGET_KEYS,
  python: PYTHON_TARGET_KEYS,
  ts: TS_TARGET_KEYS,
  rust: RUST_TARGET_KEYS,
  go: GO_TARGET_KEYS,
  cpp: CPP_TARGET_KEYS,
  csharp: CSHARP_TARGET_KEYS,
};

const targetSet = command({
  id: "target.set",
  label: "Code generator settings",
  doc: "Set one code generator's settings (targets.<target>): its output folder, its own names (C: prefix, file; others: className, module, package, namespace, file), and overrides of debug_info and trace for this target only. select: true makes it the machine's code generator. null or an empty string removes a setting.",
  params: Type.Object(
    {
      target: Type.Enum([...CODE_TARGETS]),
      select: opt(Type.Boolean({ description: "make this the code generator generate uses by default" })),
      out: OrNull(Type.String(), "output folder, relative to the model's file (or absolute), / separated"),
      settings: opt(
        Type.Record(Type.String(), Type.Union([Type.String(), Type.Null()]), {
          description:
            'the generator\'s own keys as stored, e.g. {"prefix": "dimmer_"} for c, {"className": "Dimmer"} for python',
        }),
      ),
      debug_info: OrNull(Type.Boolean(), "override options.debug_info for this target"),
      trace: OrNull(Type.Boolean(), "override options.trace for this target"),
    },
    closed,
  ),
  run(ctx, p) {
    const { doc } = ctx;
    const target = p.target as CodeTarget;
    const keys = TARGET_SETTING_KEYS[target];
    const settings = Object.entries(p.settings ?? {});
    for (const [k] of settings)
      if (!keys.includes(k))
        throw new AgentError(
          `settings.${k}: ${target} has no setting '${k}' (it has ${keys.join(", ")}; out, debug_info and trace are parameters of their own)`,
        );
    if (
      p.select === undefined &&
      p.out === undefined &&
      !settings.length &&
      p.debug_info === undefined &&
      p.trace === undefined
    )
      throw new AgentError("give select, out, settings, debug_info or trace");
    const text = (v: string | null | undefined) => (v === null || v === "" ? undefined : v);
    if (p.out !== undefined) setTargetOption(doc, target, "out", text(p.out)?.replace(/\\/g, "/"));
    for (const [k, v] of settings) setTargetOption(doc, target, k, text(v));
    if (p.debug_info !== undefined) setTargetOption(doc, target, "debugInfo", p.debug_info ?? undefined);
    if (p.trace !== undefined) setTargetOption(doc, target, "trace", p.trace ?? undefined);
    if (p.select === true) setTarget(doc, target);
    else if (p.select === false && doc.target === target) setTarget(doc, undefined);
    return { text: targetSettingsText(doc, target) };
  },
});

const layoutRegionCmd = command({
  id: "layout.region",
  label: "Lay out region",
  doc: "Tidy up a region automatically (the root by default): states in rows along the flow from the initial state, exceptions below, final states last, labels given room, transitions as S routes; with recursive (default) the regions inside too, and composite states sized to their contents. When a sheet would not fit its paper, long rows are folded into two (out and back) or regions turned to the other direction; the reply gives each sheet's size against its drawing area and, when it still does not fit, the options. Changes only the drawing; laying out again changes nothing.",
  params: Type.Object(
    {
      region: opt(Ref("region id, or a state with one region (default: the root)")),
      direction: opt(
        Type.Enum(["right", "down"], { description: "the flow: left to right (default) or top to bottom" }),
      ),
      recursive: opt(Type.Boolean({ description: "lay out the inner regions too (default true)" })),
    },
    closed,
  ),
  run(ctx, p) {
    const { doc } = ctx;
    const found = resolveRegion(indexV1(doc), p.region === undefined ? undefined : r(ctx, p.region));
    if (!("region" in found)) throw new AgentError(`'${p.region}' has no regions`);
    const id = found.region.id;
    const direction = (p.direction as "right" | "down" | undefined) ?? "right";
    const result = layoutRegion(doc, id, { direction, recursive: p.recursive ?? true });
    const index = indexV1(doc);
    const lines = [`laid out ${regionPath(index, id)} (${id})`];
    // regions drawn otherwise than asked, so that their sheet fits
    const changes = result.changed.map(({ region, mode }) => {
      const how = [
        mode.fold ? "folded into two rows" : "",
        mode.dir !== direction ? (mode.dir === "down" ? "drawn top to bottom" : "drawn left to right") : "",
      ];
      return `${regionPath(index, region)} ${how.filter(Boolean).join(" and ")}`;
    });
    if (changes.length) lines.push(`to fit the paper: ${changes.join("; ")}`);
    const bigger = { A4: "A3", A3: "A2", A2: "A1", A1: undefined }[result.sheets[0]?.paper ?? "A4"];
    const after = indexV1(ctx.doc);
    // how the lines read, beside the fit: what a person improves by hand after a layout (straight lines, no jogs)
    const drawn = (region: string): string => {
      const r = after.regions.get(region)?.region;
      if (!r) return "";
      const m = drawingMetrics(after, r);
      return m.lines
        ? `; ${m.lines} lines, ${m.straight} straight, ${m.jogs} jogs, ${m.bends} bends, ${m.crossings} crossings`
        : "";
    };
    for (const s of result.sheets) {
      const size = `${s.w}x${s.h} of the drawing area ${s.area.w}x${s.area.h} (${s.paper})`;
      if (s.fits) {
        lines.push(`sheet ${s.sheet} (${s.name}): ${size}, fits${drawn(s.region)}`);
        continue;
      }
      const what = [
        s.outside ? `${s.outside} outside the frame` : "",
        s.titleBlock ? `${s.titleBlock} on the title block` : "",
      ].filter(Boolean);
      const options = [
        s.widest
          ? `put a composite state on its own sheet (the widest: region.set {"region": "${vertexPath(index, s.widest)}", "own_sheet": true})`
          : "",
        bigger ? `choose a bigger paper (machine.set {"paper": "${bigger}"})` : "",
      ].filter(Boolean);
      lines.push(
        `sheet ${s.sheet} (${s.name}): ${size}, does not fit${what.length ? ` (${what.join(", ")})` : ""}` +
          (options.length ? `; ${options.join(", or ")}, then layout.region again` : "") +
          drawn(s.region),
      );
    }
    return { id, text: lines.join("\n") };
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
  optionsSet,
  targetSet,
  layoutRegionCmd,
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
