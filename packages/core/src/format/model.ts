// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Jonas Blixt <jonas@blxt.se>

/**
 * uFSM file format, version 1. See docs/format-v1.md for the specification
 * and packages/core/schema/ufsm-v1.schema.json for the JSON Schema.
 *
 * Three sections with different readers:
 *   declarations  events, signals, actions, guards (what the machine talks to)
 *   machine       states, regions, transitions (semantics; what generators read)
 *   diagram       positions and sizes keyed by element id (only the editor reads it)
 *
 * All ids are unique within one document; every reference is by id.
 */

export type Id = string;

export const FORMAT = "ufsm";
export const VERSION = 1;

// ---------------------------------------------------------------- declarations

export interface Decl {
  id: Id;
  /** Must be a C identifier; unique across all four declaration lists. */
  name: string;
  doc?: string;
}

export interface Declarations {
  /** External inputs, passed to process(). */
  events: Decl[];
  /** Internal events, emitted by the machine itself. */
  signals: Decl[];
  /** Functions the machine calls: entry/exit/transition actions. */
  actions: Decl[];
  /** Functions the machine calls to decide whether a transition may fire. */
  guards: Decl[];
}

export type DeclKind = "event" | "signal" | "action" | "guard";

// ---------------------------------------------------------------- behaviour

/** Call an action function, or emit a signal. */
export type Action = { call: Id } | { emit: Id };

/**
 * One guard condition. A transition's `guard` list is a conjunction: all
 * terms must hold. Guard functions return a boolean and take no arguments.
 *   { call }               guard() is true
 *   { call, not: true }    guard() is false
 *   { in }                 state is active
 *   { in, not: true }      state is not active
 */
export type GuardTerm = { call: Id; not?: true } | { in: Id; not?: true };

// ---------------------------------------------------------------- structure

export type PseudoKind = "initial" | "final" | "shallow-history" | "deep-history" | "fork" | "join" | "terminate";

export const PSEUDO_KINDS: readonly PseudoKind[] = [
  "initial",
  "final",
  "shallow-history",
  "deep-history",
  "fork",
  "join",
  "terminate",
];

export interface State {
  id: Id;
  kind: "state";
  /** Display name, free text. */
  name: string;
  doc?: string;
  entry?: Action[];
  exit?: Action[];
  /**
   * Internal transitions (UML; also called static reactions): react to an event without leaving the state, so no
   * exit or entry actions run and the state's regions keep their configuration. Drawn as text in the action block.
   */
  internal?: InternalTransition[];
  /**
   * Timers the state owns: started after its entry actions, stopped before its exit actions (docs/semantics.md#timers).
   * Drawn as text in the action block, after entry and exit.
   */
  timers?: Timer[];
  /** Orthogonal regions, top-down in the diagram. */
  regions?: Region[];
}

/** An internal transition of a state: trigger, guard and actions, no target. Ids share the transition id space. */
export interface InternalTransition {
  id: Id;
  /** Event or signal id (required: internal transitions are always triggered). */
  on: Id;
  guard?: GuardTerm[];
  do?: Action[];
  doc?: string;
}

export type TimerUnit = "ms" | "s" | "min" | "h";

export const TIMER_UNITS: readonly TimerUnit[] = ["ms", "s", "min", "h"];

/** Milliseconds per timer unit. */
export const TIMER_UNIT_MS: Readonly<Record<TimerUnit, number>> = { ms: 1, s: 1000, min: 60_000, h: 3_600_000 };

/** Longest timer duration in ms: what an unsigned 32-bit integer holds (about 49.7 days). */
export const TIMER_MAX_MS = 0xffffffff;

/** The duration of a timer whose time the application sets (`"after": "app"`, `"every": "app"`). */
export const TIMER_APP = "app";

/**
 * A timer of a state: one-shot (`after`) or periodic (`every`), a positive integer count of `unit`, or `"app"` when the
 * application sets the time (then without a unit). When it expires, the application sends `event` through process().
 * The machine only starts and stops it.
 */
export interface Timer {
  id: Id;
  /** Identifier, unique among the machine's timers; names the generated timer enum entry. */
  name: string;
  /** One-shot: expires once, this many units after the start. Exactly one of `after` and `every`. */
  after?: number | typeof TIMER_APP;
  /** Periodic: expires every this many units until stopped (the application re-arms it). */
  every?: number | typeof TIMER_APP;
  /** The unit of a numeric duration; absent when the application sets the time. */
  unit?: TimerUnit;
  /** The declared event the application sends when the timer expires. */
  event: Id;
  doc?: string;
}

/** A timer start's duration in reports and traces: `500 ms`, or `app` for 0 (the application sets the time). */
export function timerMsText(ms: number): string {
  return ms === 0 ? "app" : `${ms} ms`;
}

/** Whether the application sets the timer's time (`"app"`), rather than the model. */
export function isAppTimer(t: Timer): boolean {
  return (t.after ?? t.every) === TIMER_APP;
}

/**
 * A timer's duration in ms (may exceed `TIMER_MAX_MS`; the design rule check reports that); 0 when the application
 * sets the time, which is also what the generated code passes to its timer start then.
 */
export function timerMs(t: Timer): number {
  const n = t.after ?? t.every;
  return typeof n === "number" && t.unit ? n * TIMER_UNIT_MS[t.unit] : 0;
}

export interface Pseudo {
  id: Id;
  kind: PseudoKind;
  name?: string;
}

export type Vertex = State | Pseudo;

export interface Region {
  id: Id;
  name?: string;
  /** In drawing order. */
  states: Vertex[];
}

export interface Transition {
  id: Id;
  from: Id;
  to: Id;
  /** Event or signal id. At most one of on / auto / completion. */
  on?: Id;
  /** Trigger-less: evaluated after every step. */
  auto?: true;
  /** Fires when the source state's regions have all reached a final state. */
  completion?: true;
  /** All terms must hold. */
  guard?: GuardTerm[];
  do?: Action[];
  doc?: string;
}

export interface Machine {
  root: Region;
  transitions: Transition[];
}

// ---------------------------------------------------------------- diagram

export type Side = "left" | "right" | "top" | "bottom";
export type Paper = "A4" | "A3" | "A2" | "A1";

/** Grid every placed or dragged position snaps to, and that derived S routes keep to (canvas units). */
export const GRID = 10;

export const PAPER_SIZES: Readonly<Record<Paper, { w: number; h: number }>> = {
  A4: { w: 1684, h: 1190 },
  A3: { w: 2380, h: 1684 },
  A2: { w: 3368, h: 2380 },
  A1: { w: 4768, h: 3368 },
};

/**
 * State geometry. x/y are relative to the origin of the state's region:
 * the top-left corner of the state owning the region, or the sheet origin
 * for the root region and for off-page regions.
 */
export interface StateLayout {
  x: number;
  y: number;
  w: number;
  h: number;
  /** Fork/join bars only; default vertical. */
  orientation?: "horizontal" | "vertical";
  /**
   * States only: height of the action block (entry, exit, timers, internal transitions) when it is smaller than its
   * lines need; the rest is hidden behind a marker. Omitted: as tall as its lines (diagram/action-block.ts).
   */
  actionsHeight?: number;
  /**
   * States only: how the regions are arranged inside the state. Omitted: stacked top-down in document order
   * (`{ rows: [every region] }`).
   */
  split?: Split;
}

/**
 * A state's regions arranged as a tree of splits: `rows` stacks its items top-down, `cols` puts them side by side,
 * left to right. An item is a region id or a split of the other direction. Every item takes its stored size along its
 * split (a region's `h` in rows and `w` in cols, from `diagram.regions`; a nested split's own `h` or `w`); an item
 * without one fills the rest.
 */
export interface SplitRows {
  rows: (Id | SplitCols)[];
  /** Its width as an item of a `cols` split. */
  w?: number;
}

export interface SplitCols {
  cols: (Id | SplitRows)[];
  /** Its height as an item of a `rows` split. */
  h?: number;
}

export type Split = SplitRows | SplitCols;
export type SplitItem = Id | Split;

export interface RegionLayout {
  /** Height of the region inside its state, as an item of a `rows` split. Omitted: fill the rest. */
  h?: number;
  /** Width of the region, as an item of a `cols` split. Omitted: fill the rest. */
  w?: number;
  /** Draw the region's contents on a sheet of its own. */
  offPage?: true;
}

export interface EdgeEnd {
  side: Side;
  /** Distance along the side from its top/left end. */
  offset: number;
}

/** Top-left of a transition label and the width it wraps at. */
export interface LabelLayout {
  x: number;
  y: number;
  w: number;
}

/**
 * Hand-drawn transition (`route` absent or "free"): fixed ends and bend points.
 * `via` and `label` are relative to the origin of the innermost region that
 * contains both endpoints (see StateLayout).
 */
export interface FreeEdgeLayout {
  route?: "free";
  from: EdgeEnd;
  to: EdgeEnd;
  via?: [number, number][];
  label?: LabelLayout;
}

/**
 * Orthogonal S route (`route: "s"`): the geometry is derived (diagram/route.ts),
 * so the transition follows its states. An end without `from`/`to` picks its
 * side and offset automatically; a given one is pinned. `jog` is the position
 * of the movable segment, on the axis it was set for, relative to the same
 * origin as `via`; absent, it is centred. `label` is relative to the route's
 * label anchor (route.ts `labelAnchor`).
 */
export interface SEdgeLayout {
  route: "s";
  from?: EdgeEnd;
  to?: EdgeEnd;
  jog?: { x: number } | { y: number };
  label?: LabelLayout;
}

export type EdgeLayout = FreeEdgeLayout | SEdgeLayout;
export type RouteStyle = "free" | "s";

/**
 * Free fields of the title block (every other cell is filled from the model). Plain text, written only when not empty;
 * the editor sets them in the Project tab.
 */
export interface TitleBlock {
  revision?: string;
  /** Usually the date of the revision (ISO 8601, YYYY-MM-DD), set by hand: a date written on every save would make
   * every save a change. */
  date?: string;
  author?: string;
  company?: string;
  document?: string;
}

/** The title block's free fields in canonical order. */
export const TITLE_BLOCK_FIELDS: readonly (keyof TitleBlock)[] = ["revision", "date", "author", "company", "document"];

/**
 * A note: text in a box with a folded corner, for the reader only (never part of the machine, the generated code or
 * the fingerprint). `x`/`y` are relative to the origin of `region` (as for a state in it), so a note in a state's
 * region moves with the state. `{id}` in the text shows the current name of that element.
 */
export interface NoteLayout {
  region: Id;
  x: number;
  y: number;
  w: number;
  h: number;
  text: string;
  /** An open question: drawn in the warning color and listed in Problems. */
  todo?: true;
}

/** A group frame: a dashed rectangle with a caption around part of a region, for the reader only. */
export interface FrameLayout {
  region: Id;
  x: number;
  y: number;
  w: number;
  h: number;
  caption?: string;
}

/** A free arrow end: a point relative to the arrow's region origin. */
export interface FreeArrowEnd {
  x: number;
  y: number;
}

/** An arrow end on a vertex, note or frame: a point relative to the element's top-left corner. */
export interface BoxArrowEnd {
  ref: Id;
  x: number;
  y: number;
}

/** An arrow end on a transition: the point at fraction `at` of its route's length from the source. */
export interface RouteArrowEnd {
  ref: Id;
  at: number;
}

export type ArrowEnd = FreeArrowEnd | BoxArrowEnd | RouteArrowEnd;

export type ArrowHead = "none" | "end" | "both";

export const ARROW_HEADS: readonly ArrowHead[] = ["none", "end", "both"];

/** An arrow (a leader line) between two ends, for the reader only. */
export interface ArrowLayout {
  /** The region whose origin free ends are relative to (and whose sheet the arrow is drawn on). */
  region: Id;
  from: ArrowEnd;
  to: ArrowEnd;
  /** Arrowheads; default "end". */
  head?: ArrowHead;
  dashed?: true;
}

export interface Diagram {
  paper: Paper;
  titleBlock?: TitleBlock;
  states: Record<Id, StateLayout>;
  regions: Record<Id, RegionLayout>;
  transitions: Record<Id, EdgeLayout>;
  /** Group frames (documentation only), drawn behind the states. */
  frames?: Record<Id, FrameLayout>;
  /** Notes (documentation only), drawn over the states. */
  notes?: Record<Id, NoteLayout>;
  /** Arrows (documentation only), drawn last. */
  arrows?: Record<Id, ArrowLayout>;
}

// ---------------------------------------------------------------- options

/** The `options` section, shared by every code generator, the interpreter and the simulator (`format/options.ts`). */
export interface ModelOptions {
  /** Capacity of the signal queue; emitting into a full queue is an error. Default 16. */
  signalQueue?: number;
  /** Microsteps per reset/process call before a livelock error; 0 disables the check in generated code. Default 10000. */
  maxMicrosteps?: number;
  /** API option: name lookup for events, signals and states, and an "is this state active" query. Default false. */
  debugInfo?: boolean;
  /** API option: a trace hook the application implements (event, signal, transition, enter, exit; ids only). Default false. */
  trace?: boolean;
}

// ---------------------------------------------------------------- document

export interface UfsmDocument {
  format: "ufsm";
  version: 1;
  name: string;
  doc?: string;
  declarations: Declarations;
  machine: Machine;
  diagram?: Diagram;
  options?: ModelOptions;
  /** The code generator the editor's Generate and `ufsm generate <model>` use (`c`, `python`, `ts`, `rust`, `go`, `cpp`, `csharp`). */
  target?: string;
  /**
   * Per code generator settings, e.g. { "c": { "prefix": "dimmer_", "out": "gen" } }: the generator's own keys, `out`
   * (the output folder, relative to the model's file) and overrides of the API options in `options`.
   */
  targets?: Record<string, Record<string, unknown>>;
}

export const IDENTIFIER = /^[A-Za-z_][A-Za-z0-9_]*$/;
export const ID_PATTERN = /^[A-Za-z_][A-Za-z0-9_.-]*$/;

export function isState(v: Vertex): v is State {
  return v.kind === "state";
}
