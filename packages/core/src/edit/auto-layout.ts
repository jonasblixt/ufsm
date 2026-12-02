// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Jonas Blixt <jonas@blxt.se>

/**
 * Automatic layout of a region (the editor's Tidy Up, the agents' `layout.region`): a layered (Sugiyama-style) drawing
 * that follows the style guide (skills/ufsm-modeling/style-guide.md). Only the `diagram` section changes.
 *
 *   1. Ranks along the flow: the longest path from the region's initializer over the transitions between its
 *      top-level vertices (a transition from or to a nested vertex counts for its top-level ancestor); back edges,
 *      found by a depth-first search from the initializer, are left out. Sources other than the initializer sit just
 *      before their first successor, final and terminate states come last. An exception (a state left only by
 *      transitions back, entered on an event from a composite's border or from several states on one event) shares the
 *      rank of where it is entered, below the main line, instead of ending it.
 *   2. The main line (the longest path from the initializer) takes the first lane; the other vertices are ordered within
 *      their rank by barycenter sweeps (long edges take a dummy node in every rank they pass) and given lanes as close
 *      to their neighbours' as the order allows, so chains run straight.
 *   3. Ranks are columns (direction "right") or rows ("down"); every vertex is centred in its rank and its lane, so
 *      siblings share a centre line. Gaps leave room for the labels between ranks (at least 100 along the flow, 80
 *      across; a long label wraps rather than widening its gap); transitions back over several ranks run in lanes
 *      around the top (left), long forward ones around the bottom (right). A folded region puts its ranks in two rows,
 *      out along the first and back along the second, which starts under the first row's last rank.
 *   4. States without regions are sized to their name and action block (one width per column); with `recursive`, inner
 *      regions are laid out first and every composite state hugs its contents with a margin, orthogonal regions stacked
 *      top to bottom. A region on a sheet of its own is laid out there and does not size its owner.
 *   5. Transitions with both ends inside become S routes with automatic ends, jog and label. Pins only where the
 *      automatic route would be poor: runs around the lanes, a branch to another lane out of the side facing it,
 *      parallel lines between neighbouring ranks kept straight, lines level with a fork or join bar, stacked
 *      self-transitions, and a last repair pass that tries other sides for any line still drawn through a state.
 *
 *   6. The paper: a sheet whose drawing would not fit its drawing area is tried again with regions folded, then also
 *      turned to the other direction, one change at a time (layoutRegion); the result says how every sheet fits.
 *
 * The region's top-left stays where it was (for a sheet: the top-left of its contents, moved in only as far as the
 * drawing area needs); the states around a region band grow when the contents need more room (edit/fit.ts). Laying
 * out again changes nothing. Deterministic: the same document gives the same layout.
 */
import {
  GRID,
  type EdgeEnd,
  type Id,
  type Paper,
  type Region,
  type SEdgeLayout,
  type Side,
  type State,
  type StateLayout,
  type Transition,
  type UfsmDocument,
  type Vertex,
} from "../format/model";
import { ancestors, commonRegion, indexV1, type DocIndex } from "../model/doc-index";
import { transitionLabelBox } from "../diagram/label-layout";
import { transitionLabel } from "../model/labels";
import {
  ACTION_CHAR_W,
  ACTION_ICON,
  ACTION_ICON_GAP,
  ACTION_MARGIN,
  actionBlock,
  HEADER,
  type ActionBlock,
} from "../diagram/action-block";
import { LABEL_TOP, estimateLabelWidth, layoutTransitionLabel, transitionLabelItems } from "../diagram/label-text";
import { paperOf, sheetFit, sheetFrame, sheets } from "../diagram/sheet";
import {
  edgeGeometry,
  edgeOrigin,
  isOffPage,
  isRegionSplit,
  isSheet,
  regionBoxes,
  regionTree,
  routeInfo,
  type RegionItem,
  sheetOfRegion,
  sheetOfVertex,
  vertexBox,
  type Box,
  type Point,
} from "../diagram/geometry";
import { diagramOf, followTransitions, limitsOf, moveVertices, regionLayoutOf } from "./layout";
import { growToFit } from "./fit";
import { storeSize } from "./split-tree";
import { checkReadability, drawingMetrics } from "../check/readability";
import { BAR_THICKNESS, NEW_BAR_LENGTH, NEW_STATE_H, NEW_STATE_W, PSEUDO_SIZE } from "./create";

export type LayoutDirection = "right" | "down";

export interface LayoutOptions {
  /** Direction of the flow: left to right (default) or top to bottom. */
  direction?: LayoutDirection;
  /** Lay out the regions of the region's states too (inner first) and size every composite state to its contents. */
  recursive?: boolean;
}

/** Room between a composite state's (or a sheet's) edges and its contents. */
export const LAYOUT_MARGIN = 40;
/** Least space between ranks (along the flow). */
export const LAYOUT_ALONG_GAP = 100;
/** Least space between lanes (across the flow). */
export const LAYOUT_ACROSS_GAP = 80;
/** Widest gap made for a label: longer labels wrap. */
const MAX_LABEL_GAP = 300;
/** A label above a line in a row that is wider than this (estimated) wraps. */
const ROW_LABEL_W = 120;
/** Widest a state gets for its action lines (they wrap beyond it). */
const MAX_ACTIONS_W = 320;
/** Distance between the lanes of transitions that run around the ranks, and from the states to the first one. */
const RUN_STEP = 40;
/** Widest label beside a run that goes across the flow (direction "down"); longer ones wrap. */
const RUN_LABEL_W = 200;
/** Wrap width that keeps a label of estimated width `w` on one line (the editor's font may be a little wider). */
const oneLine = (w: number): number => up(w * 1.2 + 2 * GRID);
/** Gap along the flow next to a rank of pseudo states when no label needs room. */
const SHORT_GAP = 60;
/** Height of a band drawn on a sheet of its own (its owner only shows its name and a marker). */
const OFF_PAGE_BAND = 60;
/** Width of a region's name (18 units font) and of the off-page marker with its sheet number. */
const REGION_NAME_CHAR_W = 10;
const OFF_PAGE_MARKER_W = 130;
/** Sizes of states are multiples of this, so a state centred on a line has its top-left on the grid. */
const SIZE_STEP = 2 * GRID;

const up = (v: number, step = GRID): number => Math.ceil(v / step - 1e-9) * step;
const snap = (v: number): number => Math.round(v / GRID) * GRID;

const INITIALIZERS = new Set<Vertex["kind"]>(["initial", "shallow-history", "deep-history"]);
const ENDINGS = new Set<Vertex["kind"]>(["final", "terminate"]);
const ROUND = new Set<Vertex["kind"]>(["initial", "final", "shallow-history", "deep-history", "terminate"]);

// ---------------------------------------------------------------- directions

/** The two axes of a layout: `a` along the flow, `c` across it. */
interface Axes {
  dir: LayoutDirection;
  along(b: { w: number; h: number }): number;
  across(b: { w: number; h: number }): number;
  /** Absolute point from along/across coordinates. */
  xy(a: number, c: number): Point;
  a(p: Point): number;
  c(p: Point): number;
  /** Side facing the lanes before the first (top or left) and after the last (bottom or right). */
  before: Side;
  after: Side;
  /** Jog of a segment that runs along the flow at across-coordinate c, and of one across it at along-coordinate a. */
  runJog(c: number): { x: number } | { y: number };
  gapJog(a: number): { x: number } | { y: number };
}

function axes(dir: LayoutDirection): Axes {
  const right = dir === "right";
  return {
    dir,
    along: (b) => (right ? b.w : b.h),
    across: (b) => (right ? b.h : b.w),
    xy: (a, c) => (right ? { x: a, y: c } : { x: c, y: a }),
    a: (p) => (right ? p.x : p.y),
    c: (p) => (right ? p.y : p.x),
    before: right ? "top" : "left",
    after: right ? "bottom" : "right",
    runJog: (c) => (right ? { y: c } : { x: c }),
    gapJog: (a) => (right ? { x: a } : { y: a }),
  };
}

// ---------------------------------------------------------------- sizes

/** Width a state's name needs (as agent/place.ts's stateWidthFor). */
function nameWidth(name: string): number {
  return Math.max(NEW_STATE_W, up(estimateLabelWidth(name) + 4 * GRID, SIZE_STEP));
}

/** The action block a state would have at width `w` (its stored block height kept). */
function blockAt(index: DocIndex, s: State, w: number): ActionBlock {
  const dia = index.doc.diagram;
  const l: StateLayout = dia?.states[s.id] ?? { x: 0, y: 0, w, h: NEW_STATE_H };
  const states = { ...(dia?.states ?? {}), [s.id]: { ...l, w } };
  const doc = { ...index.doc, diagram: { paper: "A4" as const, regions: {}, transitions: {}, ...dia, states } };
  return actionBlock({ ...index, doc }, s);
}

/** Right end of the widest line of an action block (a word longer than a line sticks out). */
function blockRight(b: ActionBlock): number {
  let right = 0;
  for (const r of b.rows)
    for (const g of r.segments)
      right = Math.max(right, g.x + (g.icon ? ACTION_ICON + ACTION_ICON_GAP : 0) + g.text.length * ACTION_CHAR_W);
  return right + ACTION_MARGIN;
}

/**
 * The narrowest width (from the name's) at which the action block wraps no more than at MAX_ACTIONS_W and every line
 * fits (wider for a single word that is longer).
 */
function preferredWidth(index: DocIndex, s: State): number {
  const regionNames = (s.regions ?? []).map(
    (r) => (r.name?.length ?? 0) * REGION_NAME_CHAR_W + 2 * GRID + (isOffPage(index, r.id) ? OFF_PAGE_MARKER_W : 0),
  );
  const base = up(Math.max(nameWidth(s.name), ...regionNames), SIZE_STEP);
  const widest = blockAt(index, s, Math.max(base, MAX_ACTIONS_W)).rows.length;
  if (widest === 0) return base;
  for (let w = base; ; w += SIZE_STEP) {
    const b = blockAt(index, s, w);
    if ((b.rows.length <= widest && blockRight(b) <= w) || w > 4000) return w;
  }
}

function layoutEntry(doc: UfsmDocument, index: DocIndex, id: Id): StateLayout {
  const dia = diagramOf(doc);
  return (dia.states[id] ??= { ...(index.doc.diagram?.states[id] ?? { x: 0, y: 0, w: NEW_STATE_W, h: NEW_STATE_H }) });
}

/**
 * Size a state without inline regions: `w` wide, as tall as its header and action block (and the bands of its
 * off-page regions) need, at least a new state's height.
 */
function sizeLeaf(doc: UfsmDocument, s: State, w: number, minH = 0): void {
  const index = indexV1(doc);
  const l = layoutEntry(doc, index, s.id);
  l.w = w;
  const block = blockAt(index, s, w).height;
  let h = HEADER + block + (block ? GRID : 0);
  const regions = s.regions ?? [];
  regions.forEach((r, k) => {
    const rl = regionLayoutOf(doc, r.id);
    if (k < regions.length - 1) rl.h = OFF_PAGE_BAND;
    else delete rl.h;
    h += OFF_PAGE_BAND;
  });
  l.h = up(Math.max(regions.length ? 0 : NEW_STATE_H, h, minH), SIZE_STEP);
}

/** Self-transitions of a vertex, in document order. */
function selfLoops(index: DocIndex, id: Id): Transition[] {
  return index.doc.machine.transitions.filter((t) => t.from === id && t.to === id);
}

/** Room a vertex's self-transitions take beyond its top ("right") or its right side ("down"), labels included. */
function loopRoom(index: DocIndex, id: Id, ax: Axes): number {
  const loops = selfLoops(index, id);
  if (loops.length === 0) return 0;
  if (ax.dir === "down") return Math.max(...loops.map((t) => labelWidth(index, t))) + 4 * GRID;
  let h = 3 * GRID + GRID * (loops.length - 1);
  for (const t of loops) h += labelHeight(index, t, oneLine(labelWidth(index, t))) + 4;
  return h;
}

// ---------------------------------------------------------------- the layered layout of one region

interface LEdge {
  t: Transition;
  /** Top-level vertices of the region at the two ends. */
  from: Id;
  to: Id;
  index: number;
}

interface Node {
  id: string;
  /** The vertex; undefined for a dummy node of a long edge. */
  vertex?: Vertex;
  rank: number;
  lane: number;
  main: boolean;
  /** Neighbours in the rank before and after (forward edges, split at dummies). */
  prev: Node[];
  next: Node[];
}

/** How the transitions between top-level vertices are routed (decided with the lanes, applied when all is placed). */
type RunSide = "before" | "after";
type RoutePlan =
  { kind: "run"; side: RunSide; level: number } | { kind: "gap"; rank: number } | { kind: "branch"; side: RunSide };

/** How one region is drawn: its direction of flow, and whether its ranks are folded into two rows. */
export interface RegionMode {
  dir: LayoutDirection;
  fold: boolean;
}

interface Plan {
  region: Region;
  ax: Axes;
  rank: Map<Id, number>;
  /** Row of every top-level vertex: 0, or 1 in the second row of a folded region. */
  row: Map<Id, number>;
  routes: Map<Id, RoutePlan>;
  edges: LEdge[];
  /** Distance of each run level (1, 2, ...) from the states, per side; index 0 is unused. */
  runAt: Record<RunSide, number[]>;
}

interface Ctx {
  doc: UfsmDocument;
  /** The direction of the regions without a mode of their own. */
  dir: LayoutDirection;
  recursive: boolean;
  plans: Plan[];
  modes: ReadonlyMap<Id, RegionMode>;
  /** Leave the regions on sheets of their own alone (a trial that measures one sheet). */
  skipOffPage: boolean;
}

/** The vertex of `region` that contains vertex `id` (itself when it lies there), if any. */
function topIn(index: DocIndex, region: Region, id: Id): Id | undefined {
  let cur = id;
  for (;;) {
    const info = index.vertices.get(cur);
    if (!info) return undefined;
    if (info.region === region) return cur;
    const owner = index.regions.get(info.region.id)?.owner;
    if (!owner) return undefined;
    cur = owner.id;
  }
}

/** Every transition between two different top-level vertices of the region, in document order. */
function regionEdges(index: DocIndex, region: Region): LEdge[] {
  const out: LEdge[] = [];
  index.doc.machine.transitions.forEach((t) => {
    const from = topIn(index, region, t.from),
      to = topIn(index, region, t.to);
    if (from !== undefined && to !== undefined && from !== to) out.push({ t, from, to, index: out.length });
  });
  return out;
}

/** Ranks by the longest path over the forward edges; back edges by a depth-first search from the initializers. */
function rankVertices(
  verts: readonly Vertex[],
  edges: readonly LEdge[],
): { rank: Map<Id, number>; back: Set<LEdge>; order: Map<Id, number>; main: Id[] } {
  const out = new Map<Id, LEdge[]>();
  const incoming = new Map<Id, number>();
  for (const e of edges) {
    out.set(e.from, [...(out.get(e.from) ?? []), e]);
    incoming.set(e.to, (incoming.get(e.to) ?? 0) + 1);
  }
  const mark = new Map<Id, 1 | 2>();
  const back = new Set<LEdge>();
  const order = new Map<Id, number>();
  const post: Id[] = [];
  const visit = (v: Id): void => {
    mark.set(v, 1);
    order.set(v, order.size);
    for (const e of out.get(v) ?? []) {
      const m = mark.get(e.to);
      if (m === 1) back.add(e);
      else if (m === undefined) visit(e.to);
    }
    mark.set(v, 2);
    post.push(v);
  };
  const inits = verts.filter((v) => INITIALIZERS.has(v.kind));
  const starts = [...inits, ...verts.filter((v) => !incoming.get(v.id)), ...verts];
  for (const v of starts) if (!mark.has(v.id)) visit(v.id);

  const forward = edges.filter((e) => !back.has(e));
  const preds = new Map<Id, Id[]>(),
    succs = new Map<Id, Id[]>();
  for (const e of forward) {
    preds.set(e.to, [...(preds.get(e.to) ?? []), e.from]);
    succs.set(e.from, [...(succs.get(e.from) ?? []), e.to]);
  }
  const topo = [...post].reverse();
  const rank = new Map<Id, number>();
  for (const v of topo) rank.set(v, Math.max(0, ...(preds.get(v) ?? []).map((p) => rank.get(p)! + 1)));
  // sources other than the initializers move up to just before their first successor
  const initIds = new Set(inits.map((v) => v.id));
  for (const v of post) {
    if (initIds.has(v) || (preds.get(v)?.length ?? 0) > 0) continue;
    const s = (succs.get(v) ?? []).map((x) => rank.get(x)!);
    const r = s.length ? Math.min(...s) - 1 : 1;
    rank.set(v, Math.max(inits.length ? 1 : 0, r));
  }
  // exceptions: a state left only by transitions back, entered on an event from a composite state's border (not on
  // its completion) or from several states on one event, each of which has another way on, goes across the flow from
  // where it is entered (below the main line, near its sources) instead of ending the line
  const composite = new Set(verts.filter((v) => v.kind === "state" && v.regions?.length).map((v) => v.id));
  const candidates = new Map<Id, Id[]>();
  for (const v of verts) {
    if (v.kind !== "state") continue;
    const outs = edges.filter((e) => e.from === v.id);
    const ins = forward.filter((e) => e.to === v.id);
    if (outs.length === 0 || !outs.every((e) => back.has(e)) || ins.length === 0) continue;
    const border = ins.some((e) => e.t.from === e.from && composite.has(e.from) && !e.t.completion);
    const sources = new Map<string, Set<Id>>();
    for (const e of ins) if (e.t.on) sources.set(e.t.on, (sources.get(e.t.on) ?? new Set()).add(e.from));
    if (border || [...sources.values()].some((s) => s.size >= 2))
      candidates.set(v.id, [...new Set(ins.map((e) => e.from))]);
  }
  const exceptions = new Set<Id>();
  for (const [v, from] of candidates) {
    if (!from.every((p) => edges.some((e) => e.from === p && e.to !== v && !candidates.has(e.to)))) continue;
    exceptions.add(v);
    const at = from.map((p) => rank.get(p)!).sort((a, b) => a - b);
    rank.set(v, at[(at.length - 1) >> 1]!);
  }
  // final and terminate states end the line
  const kinds = new Map(verts.map((v) => [v.id, v.kind]));
  const ends = verts.filter((v) => ENDINGS.has(v.kind) && (preds.get(v.id)?.length ?? 0) > 0);
  if (ends.length) {
    const last = Math.max(0, ...verts.filter((v) => !ENDINGS.has(v.kind)).map((v) => rank.get(v.id)!));
    for (const v of ends) rank.set(v.id, Math.max(rank.get(v.id)!, last + 1));
  }
  // no empty ranks
  const used = [...new Set(rank.values())].sort((a, b) => a - b);
  for (const [v, r] of rank) rank.set(v, used.indexOf(r));

  // the main line: from the initializer, always on to the successor with the longest way still to go
  const height = new Map<Id, number>();
  for (const v of post) height.set(v, 1 + Math.max(0, ...(succs.get(v) ?? []).map((s) => height.get(s)!)));
  const main: Id[] = [];
  let cur: Id | undefined = inits[0]?.id ?? topo[0];
  const seen = new Set<Id>();
  while (cur !== undefined && !seen.has(cur)) {
    seen.add(cur);
    main.push(cur);
    // a hub (three or more ways on) ends the main line: its successors spread above and below it
    if (new Set(succs.get(cur) ?? []).size > 2) break;
    let best: Id | undefined;
    for (const s of succs.get(cur) ?? []) {
      if (exceptions.has(s)) continue;
      if (kinds.get(s) && (best === undefined || height.get(s)! > height.get(best)!)) best = s;
    }
    // a side trip (A -> B -> C beside A -> C, B entered only from A and left only for C) stays off the line: A -> C
    // runs straight and B goes beside it, as drawn by hand
    const via = best;
    if (via !== undefined) {
      const onward = [...new Set(succs.get(via) ?? [])];
      const into = new Set(preds.get(via) ?? []);
      const to = onward[0];
      if (onward.length === 1 && to !== undefined && into.size === 1 && (succs.get(cur) ?? []).includes(to)) best = to;
    }
    cur = best;
  }
  return { rank, back, order, main };
}

/** Weighted isotonic regression (pool adjacent violators): the non-decreasing sequence closest to `y`. */
function isotonic(y: readonly number[], w: readonly number[]): number[] {
  const blocks: { sum: number; wt: number; n: number }[] = [];
  y.forEach((v, i) => {
    blocks.push({ sum: v * w[i]!, wt: w[i]!, n: 1 });
    while (blocks.length > 1) {
      const b = blocks[blocks.length - 1]!,
        a = blocks[blocks.length - 2]!;
      if (a.sum / a.wt <= b.sum / b.wt) break;
      blocks.splice(-2, 2, { sum: a.sum + b.sum, wt: a.wt + b.wt, n: a.n + b.n });
    }
  });
  return blocks.flatMap((b) => Array<number>(b.n).fill(b.sum / b.wt));
}

const median = (xs: number[]): number => {
  const s = [...xs].sort((a, b) => a - b);
  const m = s.length >> 1;
  return s.length % 2 ? s[m]! : (s[m - 1]! + s[m]!) / 2;
};

/** Crossings between the edges of consecutive ranks for an order. */
function crossings(layers: Node[][]): number {
  let n = 0;
  for (let r = 0; r + 1 < layers.length; r++) {
    const pos = new Map<Node, number>();
    layers[r + 1]!.forEach((x, i) => pos.set(x, i));
    const segs: [number, number][] = [];
    layers[r]!.forEach((x, i) => {
      for (const y of x.next) segs.push([i, pos.get(y)!]);
    });
    for (let i = 0; i < segs.length; i++)
      for (let j = i + 1; j < segs.length; j++) {
        const [a1, b1] = segs[i]!,
          [a2, b2] = segs[j]!;
        if ((a1 - a2) * (b1 - b2) < 0) n++;
      }
  }
  return n;
}

/** Order within ranks (barycenter sweeps, main line first) and lanes (as straight as the order allows). */
function orderAndLanes(layers: Node[][], frac: (x: Node, y: Node) => number = () => 0): void {
  const sortBy = (layer: Node[], side: "prev" | "next"): void => {
    const pos = new Map<Node, number>();
    for (const l of layers) l.forEach((x, i) => pos.set(x, i));
    const key = new Map<Node, number>();
    for (const x of layer) {
      // a neighbour's place, refined by where in it the line ends (a state inside a composite): several states joined
      // to one composite come in the order of where their lines leave it
      const nb = x[side];
      key.set(
        x,
        x.main ? -Infinity : nb.length ? nb.reduce((s, y) => s + pos.get(y)! + frac(x, y), 0) / nb.length : pos.get(x)!,
      );
    }
    const before = new Map(layer.map((x, i) => [x, i]));
    layer.sort((p, q) => key.get(p)! - key.get(q)! || before.get(p)! - before.get(q)!);
  };
  let best = layers.map((l) => [...l]);
  let bestN = crossings(layers);
  // the first two sweeps always run, and are kept unless they cross more: they put vertices in the order of where
  // their lines attach even when no order would cross
  for (let it = 0; it < 12 && (bestN > 0 || it < 2); it++) {
    if (it % 2 === 0) for (let r = 1; r < layers.length; r++) sortBy(layers[r]!, "prev");
    else for (let r = layers.length - 2; r >= 0; r--) sortBy(layers[r]!, "next");
    const n = crossings(layers);
    if (n < bestN || (it < 2 && n <= bestN)) {
      bestN = n;
      best = layers.map((l) => [...l]);
    }
  }
  best.forEach((l, r) => (layers[r] = l));

  for (const l of layers) l.forEach((x, i) => (x.lane = x.main ? 0 : i));
  for (let it = 0; it < 8; it++) {
    const ranks = layers.map((_, r) => r);
    if (it % 2) ranks.reverse();
    for (const r of ranks) {
      const layer = layers[r]!;
      const want = layer.map((x) => {
        if (x.main) return 0;
        const nb = [...x.prev, ...x.next].map((y) => y.lane);
        return nb.length ? median(nb) : x.lane;
      });
      const weight = layer.map((x) => (x.main ? 1000 : x.vertex ? 1 : 2));
      const fit = isotonic(
        want.map((v, i) => v - i),
        weight,
      );
      layer.forEach((x, i) => (x.lane = Math.round(fit[i]!) + i));
    }
  }
}

/** Width of a transition's label on one line (0 without a label). */
function labelWidth(index: DocIndex, t: Transition): number {
  if (!transitionLabel(index, t)) return 0;
  return layoutTransitionLabel(index, t, { x: 0, y: 0, w: 1e6 }).box.w;
}

/**
 * Room along a row for a label above its line (direction "right"): on one line when short; a longer one wraps (its
 * guard and actions on lines of their own) at the gap's width, so the gap is no wider than ROW_LABEL_W or its widest
 * item needs.
 */
function rowLabelGap(index: DocIndex, t: Transition): number {
  const w = labelWidth(index, t);
  const widest = Math.max(0, ...transitionLabelItems(index, t).map(estimateLabelWidth));
  return oneLine(w <= ROW_LABEL_W ? w : Math.max(ROW_LABEL_W, widest)) + 2 * GRID;
}

/** Height of a transition's label wrapped at `w`. */
function labelHeight(index: DocIndex, t: Transition, w: number): number {
  if (!transitionLabel(index, t)) return 0;
  return layoutTransitionLabel(index, t, { x: 0, y: 0, w }).box.h;
}

interface Arranged {
  /** Top-left of every top-level vertex, relative to the band's (or the sheet area's) top-left, margins included. */
  pos: Map<Id, Point>;
  w: number;
  h: number;
}

/**
 * Lay out one region: size its states (recursively when asked), rank, order, give lanes and coordinates. The positions
 * are returned, not written: the caller knows where the region's band starts.
 */
function arrange(ctx: Ctx, region: Region): Arranged {
  const { doc } = ctx;
  const mode = ctx.modes.get(region.id);
  const ax = axes(mode?.dir ?? ctx.dir);
  if (ctx.recursive) for (const v of region.states) if (v.kind === "state" && v.regions?.length) sizeComposite(ctx, v);

  let index = indexV1(doc);
  const verts = region.states;
  const edges = regionEdges(index, region);
  const { rank, back, order, main } = rankVertices(verts, edges);
  const mainSet = new Set(main);

  // nodes, with a dummy in every rank a long forward edge passes
  const nodes = new Map<string, Node>();
  const nRanks = Math.max(0, ...rank.values()) + 1;
  const layers: Node[][] = Array.from({ length: nRanks }, () => []);
  const byOrder = [...verts].sort((a, b) => order.get(a.id)! - order.get(b.id)!);
  for (const v of byOrder) {
    const n: Node = {
      id: v.id,
      vertex: v,
      rank: rank.get(v.id)!,
      lane: 0,
      main: mainSet.has(v.id),
      prev: [],
      next: [],
    };
    nodes.set(v.id, n);
    layers[n.rank]!.push(n);
  }
  const mainEdge = (e: LEdge): boolean => {
    const i = main.indexOf(e.from);
    return i >= 0 && main[i + 1] === e.to;
  };
  const dummies = new Map<Id, Node[]>();
  for (const e of edges) {
    const a = nodes.get(e.from)!,
      b = nodes.get(e.to)!;
    if (back.has(e) || b.rank <= a.rank) continue;
    let p = a;
    const chain: Node[] = [];
    for (let r = a.rank + 1; r < b.rank; r++) {
      const d: Node = { id: `~${e.t.id}~${r}`, rank: r, lane: 0, main: mainEdge(e), prev: [p], next: [] };
      p.next.push(d);
      layers[r]!.push(d);
      chain.push(d);
      p = d;
    }
    p.next.push(b);
    b.prev.push(p);
    dummies.set(e.t.id, chain);
  }
  // where on a composite neighbour a line ends, across the flow, from -0.5 to 0.5 (its inner state's centre)
  const fracs = new Map<string, number[]>();
  for (const e of edges)
    for (const [mine, other, inner] of [
      [e.from, e.to, e.t.to],
      [e.to, e.from, e.t.from],
    ] as const) {
      if (other === inner) continue;
      const ob = vertexBox(index, other),
        ib = vertexBox(index, inner);
      const f = (ax.c(ib) + ax.across(ib) / 2 - ax.c(ob)) / Math.max(1, ax.across(ob)) - 0.5;
      const k = `${mine} ${other}`;
      fracs.set(k, [...(fracs.get(k) ?? []), f]);
    }
  orderAndLanes(layers, (x, y) => {
    const fs = fracs.get(`${x.id} ${y.id}`);
    return fs ? (0.9 * fs.reduce((a, b) => a + b, 0)) / fs.length : 0;
  });

  // columns along the flow and rows across it: one row, or (three ranks or more after an initial state) folded into
  // two, out along the first row and back along the second, which starts under the first row's last rank: a cycle as
  // drawn by hand, its closing line straight up when the count is even
  const pseudoOnly = (l: readonly Node[]): boolean =>
    l.length > 0 && l.every((x) => x.vertex && ROUND.has(x.vertex.kind));
  const first = nRanks > 0 && pseudoOnly(layers[0]!) ? 1 : 0;
  const folded = (mode?.fold ?? false) && nRanks - first >= 3;
  const turn = first + Math.ceil((nRanks - first) / 2);
  const rowOfRank = (r: number): number => (folded && r >= turn ? 1 : 0);
  const colOfRank = (r: number): number => (rowOfRank(r) ? 2 * turn - 1 - r : r);
  const nCols = folded ? turn : nRanks;
  const nRows = folded ? 2 : 1;
  const rowOf = (id: string): number => rowOfRank(nodes.get(id)!.rank);
  const sameRow = (e: LEdge): boolean => rowOf(e.from) === rowOf(e.to);

  // routes: which transitions run in lanes around the ranks
  const routes = new Map<Id, RoutePlan>();
  const laneOf = (id: string): number => nodes.get(id)!.lane;
  const occupied = (lane: number, r0: number, r1: number, except: Set<string>): boolean =>
    layers.slice(r0, r1 + 1).some((l) => l.some((x) => x.lane === lane && !except.has(x.id)));
  const edgeOnly = (e: LEdge): Set<string> => new Set([e.from, e.to, ...(dummies.get(e.t.id) ?? []).map((d) => d.id)]);
  const extreme = (r: number, side: "before" | "after"): number => {
    const lanes = layers[r]!.map((x) => x.lane);
    return side === "before" ? Math.min(...lanes) : Math.max(...lanes);
  };
  const runs: { e: LEdge; side: "before" | "after"; lo: number; hi: number }[] = [];
  for (const e of edges) {
    // a line from one row of a folded region to the other is left to the automatic route
    if (!sameRow(e)) continue;
    const ru = rank.get(e.from)!,
      rv = rank.get(e.to)!;
    const span = rv - ru;
    if (span === 1 && e.t.from === e.from && e.t.to === e.to) {
      // a branch to a lane below (an exception) leaves the side of its source that faces it, so the main line keeps
      // the flow side to itself; nothing may lie between them in either rank
      const lu = laneOf(e.from),
        lv = laneOf(e.to);
      const [l0, l1] = lv > lu ? [lu, lv] : [lv, lu];
      if (
        lv !== lu &&
        !layers[ru]!.some((x) => x.lane !== lu && x.lane >= l0 && x.lane <= l1) &&
        !layers[rv]!.some((x) => x.lane > l0 && x.lane < l1)
      )
        routes.set(e.t.id, { kind: "branch", side: lv > lu ? "after" : "before" });
    }
    if (Math.abs(span) < 2) continue;
    const lo = Math.min(ru, rv),
      hi = Math.max(ru, rv);
    const lu = laneOf(e.from),
      lv = laneOf(e.to);
    const except = edgeOnly(e);
    if (span > 0) {
      const chain = dummies.get(e.t.id) ?? [];
      if (chain.every((d) => d.lane === lu)) {
        if (lu !== lv) routes.set(e.t.id, { kind: "gap", rank: rv - 1 });
        continue;
      }
      if (chain.every((d) => d.lane === lv)) {
        routes.set(e.t.id, { kind: "gap", rank: ru });
        continue;
      }
    } else {
      // back over several ranks: straight back along a free lane, or with one jog next to the target or the source
      if (lu === lv && !occupied(lu, lo + 1, hi - 1, except)) continue;
      if (!occupied(lu, lo + 1, hi - 1, except) && !occupied(lu, lo, lo, except)) {
        routes.set(e.t.id, { kind: "gap", rank: rv });
        continue;
      }
      if (!occupied(lv, lo + 1, hi - 1, except) && !occupied(lv, hi, hi, except)) {
        routes.set(e.t.id, { kind: "gap", rank: ru - 1 });
        continue;
      }
    }
    // around the ranks: back edges above the lanes (the other side from the exceptions below), forward ones below;
    // a U needs both ends at the edge of their ranks. The rows of a folded region keep the space between them free.
    const free = (side: "before" | "after"): boolean =>
      lu === extreme(ru, side) && lv === extreme(rv, side) && laneOf(e.from) === lu;
    const prefer: ("before" | "after")[] = folded
      ? [rowOfRank(ru) ? "after" : "before"]
      : span < 0
        ? ["before", "after"]
        : ["after", "before"];
    const side = prefer.find(free);
    if (side) runs.push({ e, side, lo, hi });
  }
  // nested lanes: shorter runs nearer the states
  const levels = { before: 0, after: 0 };
  const placed: { e: LEdge; side: RunSide; lo: number; hi: number; level: number }[] = [];
  for (const r of [...runs].sort((p, q) => p.hi - p.lo - (q.hi - q.lo) || p.e.index - q.e.index)) {
    const level =
      1 + Math.max(0, ...placed.filter((p) => p.side === r.side && p.lo <= r.hi && r.lo <= p.hi).map((p) => p.level));
    placed.push({ e: r.e, side: r.side, lo: r.lo, hi: r.hi, level });
    levels[r.side] = Math.max(levels[r.side], level);
    routes.set(r.e.t.id, { kind: "run", side: r.side, level });
  }

  // sizes: states without regions as wide as their column needs (one width per column), bars across the flow
  const leaves = verts.filter(
    (v): v is State => v.kind === "state" && !(v.regions ?? []).some((r) => !isOffPage(index, r.id)),
  );
  const group = (v: Vertex): number =>
    ax.dir === "right" ? colOfRank(rank.get(v.id)!) : rowOf(v.id) * 1e6 + laneOf(v.id);
  const widths = new Map<number, number>();
  for (const s of leaves) {
    const w = preferredWidth(index, s);
    widths.set(group(s), Math.max(widths.get(group(s)) ?? 0, w));
  }
  // in a row, a state is tall enough for the parallel lines to a neighbour, each with its label above it
  const between = new Map<string, number>();
  for (const e of edges) {
    if (Math.abs(rank.get(e.from)! - rank.get(e.to)!) !== 1 || !sameRow(e)) continue;
    const key = [e.from, e.to].sort().join(" ");
    between.set(key, (between.get(key) ?? 0) + 1);
  }
  const lines = (id: Id): number =>
    Math.max(0, ...[...between].filter(([k]) => k.split(" ").includes(id)).map(([, n]) => n));
  for (const s of leaves)
    sizeLeaf(doc, s, widths.get(group(s))!, ax.dir === "right" ? (lines(s.id) + 1) * 3 * GRID : 0);
  index = indexV1(doc);
  for (const v of verts) {
    const l = layoutEntry(doc, index, v.id);
    if (ROUND.has(v.kind)) {
      l.w = PSEUDO_SIZE;
      l.h = PSEUDO_SIZE;
    } else if (v.kind === "fork" || v.kind === "join") {
      // across the flow, as long as the vertices it connects are
      const others = edges
        .filter((e) => e.from === v.id || e.to === v.id)
        .map((e) => (e.from === v.id ? e.to : e.from))
        .filter((o) => o !== v.id);
      const span = Math.max(NEW_BAR_LENGTH, ...others.map((o) => ax.across(vertexBox(index, o)) - 2 * LAYOUT_MARGIN));
      const len = up(span, SIZE_STEP);
      if (ax.dir === "right") {
        l.w = BAR_THICKNESS;
        l.h = len;
        delete l.orientation;
      } else {
        l.w = len;
        l.h = BAR_THICKNESS;
        l.orientation = "horizontal";
      }
    }
  }
  index = indexV1(doc);
  const size = new Map(verts.map((v) => [v.id, vertexBox(index, v.id)]));

  // the lanes of the runs: in a row of states (direction "right") a run's label sits on it, in a column it hangs
  // beside the run on the side of the states, so each level is as wide as its labels; a self-transition of a state
  // next to the runs loops into their space first
  const runAt: Record<RunSide, number[]> = { before: [0], after: [0] };
  const reserve: Record<RunSide, number> = { before: 0, after: 0 };
  for (const side of ["before", "after"] as const) {
    const loopSide = ax.dir === "right" ? "before" : "after";
    let d = 0;
    if (side === loopSide)
      for (const t of index.doc.machine.transitions) {
        const n = t.from === t.to ? nodes.get(t.from) : undefined;
        if (!n || n.lane !== extreme(n.rank, side)) continue;
        if (rowOfRank(n.rank) !== (side === "before" ? 0 : nRows - 1)) continue;
        d = Math.max(d, loopRoom(index, t.from, ax));
      }
    for (let level = 1; level <= levels[side]; level++) {
      let step = RUN_STEP;
      if (ax.dir === "down")
        for (const p of placed)
          if (p.side === side && p.level === level)
            step = Math.max(step, up(Math.min(labelWidth(index, p.e.t), RUN_LABEL_W) + 3 * GRID));
      d += step;
      runAt[side].push(d);
    }
    reserve[side] = levels[side] && ax.dir === "right" && side === "before" ? d + 2 * GRID : d;
  }

  // gaps between columns: room for the labels whose route starts or ends there
  const gaps: number[] = Array.from({ length: Math.max(0, nCols - 1) }, () => 0);
  const need = (r: number, v: number): void => {
    if (r < 0 || r + 1 >= nRanks || rowOfRank(r) !== rowOfRank(r + 1)) return;
    const g = Math.min(colOfRank(r), colOfRank(r + 1));
    gaps[g] = Math.max(gaps[g]!, Math.min(up(v), MAX_LABEL_GAP));
  };
  for (const e of edges) {
    const plan = routes.get(e.t.id);
    if (plan?.kind === "run" || plan?.kind === "branch" || !sameRow(e)) continue;
    const ru = rank.get(e.from)!,
      rv = rank.get(e.to)!;
    if (ru === rv) continue;
    const r = Math.min(ru, rv);
    if (ax.dir === "right") {
      if (transitionLabel(index, e.t)) need(plan?.kind === "gap" ? plan.rank : r, rowLabelGap(index, e.t));
    } else {
      const h = labelHeight(index, e.t, 160);
      if (h) need(plan?.kind === "gap" ? plan.rank : r, h + 6 * GRID);
    }
  }
  // next to a column of pseudo states only (an initial state, final states) an unlabelled line needs less room
  const columns: Node[][] = Array.from({ length: nCols }, () => []);
  layers.forEach((l, r) => columns[colOfRank(r)]!.push(...l));
  gaps.forEach((g, i) => {
    gaps[i] = Math.max(
      g,
      g === 0 && (pseudoOnly(columns[i]!) || pseudoOnly(columns[i + 1]!)) ? SHORT_GAP : LAYOUT_ALONG_GAP,
    );
  });

  // along: columns one after another, each vertex centred in its column
  const thick = columns.map((l) => Math.max(0, ...l.filter((x) => x.vertex).map((x) => ax.along(size.get(x.id)!))));
  const colAt: number[] = [];
  let a = 0;
  thick.forEach((t, i) => {
    colAt.push(a);
    a += t + (gaps[i] ?? 0);
  });
  const alongExtent = a;

  // across: the rows one below the other, in each its lanes, each vertex centred in its lane; room for the runs around
  const laneKey = (row: number, lane: number): string => `${row} ${lane}`;
  const laneThick = new Map<string, number>();
  const laneAt = new Map<string, number>();
  let c = reserve.before;
  for (let row = 0; row < nRows; row++) {
    const inRow = layers.filter((_, r) => rowOfRank(r) === row).flat();
    const lanes = [...new Set(inRow.map((x) => x.lane))].sort((p, q) => p - q);
    const thickOf = (ln: number): number => laneThick.get(laneKey(row, ln)) ?? 0;
    for (const x of inRow)
      laneThick.set(laneKey(row, x.lane), Math.max(thickOf(x.lane), x.vertex ? ax.across(size.get(x.id)!) : 0));
    if (row > 0) {
      // between the rows: the lines that turn into the second row, their labels beside them, and the self-transitions
      // of the second row's first lane
      let gap = (3 * LAYOUT_ACROSS_GAP) / 2;
      for (const e of edges) {
        if (sameRow(e) || !transitionLabel(index, e.t)) continue;
        gap = Math.max(gap, ax.dir === "right" ? labelHeight(index, e.t, 160) + 6 * GRID : rowLabelGap(index, e.t));
      }
      if (ax.dir === "right")
        for (const x of inRow)
          if (x.vertex && x.lane === lanes[0]) gap = Math.max(gap, loopRoom(index, x.id, ax) + 2 * GRID);
      c += up(gap);
    }
    lanes.forEach((ln, i) => {
      if (i > 0) {
        const prev = lanes[i - 1]!;
        const both = thickOf(prev) > 0 && thickOf(ln) > 0;
        let gap = both ? LAYOUT_ACROSS_GAP : LAYOUT_ACROSS_GAP / 2;
        // self-transitions loop out of the top-right corner: over the gap above ("right"), or beside it ("down")
        const loops = inRow.filter((x) => x.vertex && x.lane === (ax.dir === "right" ? ln : prev));
        for (const x of loops) gap = Math.max(gap, up(loopRoom(index, x.id, ax) + 2 * GRID));
        if (ax.dir === "down") {
          // labels of the lines in the lane before hang to their right
          const w = Math.max(
            0,
            ...edges
              .filter(
                (e) =>
                  rowOf(e.from) === row &&
                  laneOf(e.from) === prev &&
                  (laneOf(e.to) === prev || routes.get(e.t.id)?.kind === "branch"),
              )
              .map((e) => Math.min(labelWidth(index, e.t), 160)),
          );
          gap = Math.max(gap, up(w + 3 * GRID - (thickOf(prev) + thickOf(ln)) / 2));
        }
        // a line across the flow between the two lanes (to an exception) has its label on it
        for (const e of edges) {
          const ends = [laneOf(e.from), laneOf(e.to)];
          if (rank.get(e.from) !== rank.get(e.to) || !sameRow(e) || rowOf(e.from) !== row) continue;
          if (!ends.includes(prev) || !ends.includes(ln) || !transitionLabel(index, e.t)) continue;
          gap = Math.max(gap, ax.dir === "down" ? rowLabelGap(index, e.t) : labelHeight(index, e.t, 160) + 4 * GRID);
        }
        c += gap;
      }
      laneAt.set(laneKey(row, ln), c);
      c += thickOf(ln);
    });
  }
  const acrossExtent = c + reserve.after;

  const pos = new Map<Id, Point>();
  const rowMap = new Map<Id, number>();
  for (const v of verts) {
    const n = nodes.get(v.id)!;
    const b = size.get(v.id)!;
    const col = colOfRank(n.rank),
      key = laneKey(rowOfRank(n.rank), n.lane);
    const pa = colAt[col]! + (thick[col]! - ax.along(b)) / 2;
    const pc = laneAt.get(key)! + (laneThick.get(key)! - ax.across(b)) / 2;
    const p = ax.xy(snap(pa), snap(pc));
    pos.set(v.id, { x: p.x + LAYOUT_MARGIN, y: p.y + LAYOUT_MARGIN });
    rowMap.set(v.id, rowOfRank(n.rank));
  }
  // a vertex at the end of a route planned around the lanes stays in its lane: the run counts on it
  const planned = new Set<Id>();
  // a branch leaves the side of its source that faces its target: the target stays beyond the source, across
  const branches = new Map<Id, Id[]>();
  for (const e of edges) {
    const kind = routes.get(e.t.id)?.kind;
    if (kind === "run") planned.add(e.from).add(e.to);
    else if (kind === "branch") branches.set(e.to, [...(branches.get(e.to) ?? []), e.from]);
  }
  const keyOf = (r: number, ln: number): string => laneKey(rowOfRank(r), ln);
  placeAcross(index, ax, layers, edges, size, pos, laneAt, laneThick, keyOf, planned, branches);
  // what the compaction freed at the edges is given back: the region keeps only the room its vertices take
  const acrossOf = (id: Id): number => (ax.dir === "right" ? pos.get(id)!.y : pos.get(id)!.x);
  const lo = Math.min(...verts.map((v) => acrossOf(v.id)));
  const hi = Math.max(...verts.map((v) => acrossOf(v.id) + ax.across(size.get(v.id)!)));
  const shift = snap(reserve.before + LAYOUT_MARGIN - lo);
  for (const [id, p] of pos) pos.set(id, ax.dir === "right" ? { x: p.x, y: p.y + shift } : { x: p.x + shift, y: p.y });
  const ext = ax.xy(alongExtent, Math.min(acrossExtent, hi + shift - LAYOUT_MARGIN + reserve.after));
  ctx.plans.push({ region, ax, rank, row: rowMap, routes, edges, runAt });
  return { pos, w: ext.x + 2 * LAYOUT_MARGIN, h: ext.y + 2 * LAYOUT_MARGIN };
}

/**
 * Lay out a region drawn on a sheet of its own. Its contents keep their top-left corner (so laying out again changes
 * nothing), as far as the drawing area allows: the corner moves towards the area's when the drawing would stick out.
 */
function arrangeSheet(ctx: Ctx, region: Region): void {
  const before = indexV1(ctx.doc);
  if (region.states.length === 0) return;
  const boxes = region.states.map((v) => vertexBox(before, v.id));
  const area = sheetFrame(paperOf(before)).area;
  const { pos, w, h } = arrange(ctx, region);
  const at = [...pos.values()];
  const origin = (old: number, p: number, size: number, room: number): number =>
    Math.max(0, Math.min(snap(old - p), snap(room - size)));
  const x0 = origin(Math.min(...boxes.map((b) => b.x)), Math.min(...at.map((p) => p.x)), w, area.w);
  const y0 = origin(Math.min(...boxes.map((b) => b.y)), Math.min(...at.map((p) => p.y)), h, area.h);
  const index = indexV1(ctx.doc);
  for (const [id, p] of pos) {
    const l = layoutEntry(ctx.doc, index, id);
    l.x = x0 + p.x;
    l.y = y0 + p.y;
  }
}

/**
 * Lanes are as thick as their thickest vertex in any rank, so a large composite state on the main line pushes the
 * vertices beside it, in every other rank, as far out as its own edge: a side trip next to a short line ends up far
 * from it, and an outcome of a composite far from the state inside it that its line leaves. Within each rank (in rank
 * order), the vertices off the main line are placed where their lines attach: as near as their order and the gaps
 * their lanes were given (room for labels) allow to the centre of what they are connected to, a state inside a
 * composite where the transition ends there, so the line runs straight. They stay within the row; the main line's
 * vertex, the ends of runs around the lanes and the lines of long transitions passing the rank (dummies) stay put,
 * and a branch's target stays beyond its source.
 */
function placeAcross(
  index: DocIndex,
  ax: Axes,
  layers: readonly Node[][],
  edges: readonly LEdge[],
  size: ReadonlyMap<Id, Box>,
  pos: Map<Id, Point>,
  laneAt: ReadonlyMap<string, number>,
  laneThick: ReadonlyMap<string, number>,
  keyOf: (rank: number, lane: number) => string,
  fixed: ReadonlySet<Id>,
  branches: ReadonlyMap<Id, readonly Id[]>,
): void {
  const across = (p: Point): number => (ax.dir === "right" ? p.y : p.x);
  const setAcross = (id: Id, c: number): void => {
    const p = pos.get(id)!;
    pos.set(id, ax.dir === "right" ? { x: p.x, y: c } : { x: c, y: p.y });
  };
  const thick = (id: Id): number => ax.across(size.get(id)!);
  // the centre across of an end: a top-level vertex where it is now, a vertex inside one where it lies in it
  const centreOf = (top: Id, actual: Id): number => {
    const base = across(pos.get(top)!);
    if (top === actual) return base + thick(top) / 2;
    const tb = vertexBox(index, top),
      ab = vertexBox(index, actual);
    return base + (ax.dir === "right" ? ab.y - tb.y + ab.h / 2 : ab.x - tb.x + ab.w / 2);
  };
  for (let r = 0; r < layers.length; r++) {
    const layer = [...layers[r]!].sort((p, q) => p.lane - q.lane);
    if (layer.length === 0) continue;
    // the lane grid of the rank's row: each lane's start and end, and the gaps between them
    const row = keyOf(r, 0).split(" ")[0]!;
    const grid = [...laneAt.keys()]
      .filter((k) => k.split(" ")[0] === row)
      .map((k) => Number(k.split(" ")[1]))
      .sort((p, q) => p - q);
    const start = (ln: number): number => laneAt.get(keyOf(r, ln))! + LAYOUT_MARGIN;
    const end = (ln: number): number => start(ln) + laneThick.get(keyOf(r, ln))!;
    const gapBefore = (ln: number): number => {
      const i = grid.indexOf(ln);
      return i > 0 ? start(ln) - end(grid[i - 1]!) : 0;
    };
    const gapAfter = (ln: number): number => {
      const i = grid.indexOf(ln);
      return i >= 0 && i + 1 < grid.length ? start(grid[i + 1]!) - end(ln) : 0;
    };
    // extent across of a node: a vertex's box, a dummy's line (the centre of its lane)
    const lo = (x: Node): number =>
      x.vertex ? across(pos.get(x.id)!) : start(x.lane) + laneThick.get(keyOf(r, x.lane))! / 2;
    const hi = (x: Node): number => (x.vertex ? lo(x) + thick(x.id) : lo(x));
    const wanted = (x: Node): number | undefined => {
      const cs: number[] = [];
      for (const e of edges) {
        if (e.from === x.id && e.to !== x.id) cs.push(centreOf(e.to, e.t.to));
        else if (e.to === x.id && e.from !== x.id) cs.push(centreOf(e.from, e.t.from));
      }
      return cs.length ? median(cs) : undefined;
    };
    const gap = (a: Node, b: Node): number => Math.max(gapAfter(a.lane), gapBefore(b.lane));
    const rowStart = start(grid[0]!),
      rowEnd = end(grid[grid.length - 1]!);
    // the main line's vertex, the lines passing the rank and the ends of runs stay; the vertices between them are
    // placed as near to their targets as their order and gaps allow (a least-squares fit, monotone after shifting
    // each by the room the ones before it take)
    const isFixed = (x: Node): boolean => !x.vertex || x.main || fixed.has(x.id);
    let i = 0;
    while (i < layer.length) {
      if (isFixed(layer[i]!)) {
        i++;
        continue;
      }
      let j = i;
      while (j < layer.length && !isFixed(layer[j]!)) j++;
      const run = layer.slice(i, j);
      const left = layer[i - 1],
        right = layer[j];
      const low = left ? hi(left) + gap(left, run[0]!) : rowStart;
      const high = right ? lo(right) - gap(run[run.length - 1]!, right) : rowEnd;
      const w = run.map((x) => thick(x.id));
      const c: number[] = [0];
      for (let k = 1; k < run.length; k++) c.push(c[k - 1]! + w[k - 1]! + gap(run[k - 1]!, run[k]!));
      const need = c[run.length - 1]! + w[run.length - 1]!;
      if (need <= high - low) {
        const target = run.map((x, k) => {
          const t = wanted(x);
          return (t === undefined ? lo(x) : t - w[k]! / 2) - c[k]!;
        });
        const q = isotonic(
          target,
          run.map(() => 1),
        );
        // the room, and a branch's target beyond its source
        const qMin = run.map((x, k) => {
          let m = low;
          for (const src of branches.get(x.id) ?? [])
            if (across(pos.get(src)!) < lo(x))
              m = Math.max(m, across(pos.get(src)!) + thick(src) + LAYOUT_ACROSS_GAP / 2);
          return m - c[k]!;
        });
        const qMax = run.map((x, k) => {
          let m = high - w[k]!;
          for (const src of branches.get(x.id) ?? [])
            if (across(pos.get(src)!) > lo(x)) m = Math.min(m, across(pos.get(src)!) - LAYOUT_ACROSS_GAP / 2 - w[k]!);
          return m - c[k]!;
        });
        for (let k = 0; k < run.length; k++) q[k] = Math.min(Math.max(q[k]!, qMin[k]!), qMax[k]!);
        for (let k = 1; k < run.length; k++) q[k] = Math.max(q[k]!, q[k - 1]!);
        let at = -Infinity;
        run.forEach((x, k) => {
          const p = Math.max(snap(q[k]! + c[k]!), at);
          setAcross(x.id, up(p));
          at = up(p) + w[k]! + (k + 1 < run.length ? gap(x, run[k + 1]!) : 0);
        });
      }
      i = j;
    }
  }
}

/** Lay out the regions of a composite state (inner first) and size it to them, its regions stacked top to bottom. */
function sizeComposite(ctx: Ctx, s: State): void {
  const { doc } = ctx;
  let index = indexV1(doc);
  const regions = s.regions ?? [];
  const inline = new Map<Id, Arranged>();
  for (const r of regions) {
    if (!isOffPage(index, r.id)) inline.set(r.id, arrange(ctx, r));
    else if (!ctx.skipOffPage) arrangeSheet(ctx, r);
  }
  index = indexV1(doc);
  // what every item of the state's split needs: a region its arranged contents, rows the widest item and the sum of
  // the heights, columns the sum of the widths and the tallest item
  const tree = regionTree(index, s)!;
  const stacked = tree.items.every((x) => !isRegionSplit(x)) && tree.dir === "rows";
  const needs = new Map<RegionItem, { w: number; h: number }>();
  const need = (item: RegionItem): { w: number; h: number } => {
    let n: { w: number; h: number };
    if (!isRegionSplit(item)) {
      const a = inline.get(item.region.id);
      // beside other regions a region is at least as wide as its name (a stack takes that from the state's width)
      const name = stacked
        ? 0
        : (item.region.name?.length ?? 0) * REGION_NAME_CHAR_W + 2 * GRID + (a ? 0 : OFF_PAGE_MARKER_W);
      n = { w: up(Math.max(a?.w ?? 0, name)), h: a ? up(a.h) : OFF_PAGE_BAND };
    } else {
      const parts = item.items.map(need);
      const sum = (f: (p: { w: number; h: number }) => number): number => parts.reduce((t, p) => t + f(p), 0);
      n =
        item.dir === "rows"
          ? { w: Math.max(...parts.map((p) => p.w)), h: sum((p) => p.h) }
          : { w: sum((p) => p.w), h: Math.max(...parts.map((p) => p.h)) };
    }
    needs.set(item, n);
    return n;
  };
  const root = need(tree);
  const w = up(Math.max(preferredWidth(index, s), root.w), SIZE_STEP);
  const l = layoutEntry(doc, index, s.id);
  l.w = w;
  const top = HEADER + blockAt(index, s, w).height;
  // place: along a split every item gets what it needs and the last one the rest; across it, the split's extent
  const place = (item: RegionItem, x: number, y: number, bw: number, bh: number): void => {
    if (!isRegionSplit(item)) {
      for (const [id, p] of inline.get(item.region.id)?.pos ?? []) {
        const cl = layoutEntry(doc, index, id);
        cl.x = x + p.x;
        cl.y = y + p.y;
      }
      return;
    }
    const rows = item.dir === "rows";
    let at = rows ? y : x;
    const end = rows ? y + bh : x + bw;
    item.items.forEach((child, k) => {
      const last = k === item.items.length - 1;
      const n = needs.get(child)!;
      const size = last ? end - at : rows ? n.h : n.w;
      const raw = isRegionSplit(child) ? child.node! : child.region.id;
      storeSize(doc, item.dir, raw, last ? undefined : size);
      if (rows) place(child, x, at, bw, size);
      else place(child, at, y, size, bh);
      at += size;
    });
  };
  diagramOf(doc);
  place(tree, 0, top, w, root.h);
  l.h = up(top + root.h, SIZE_STEP);
}

// ---------------------------------------------------------------- routes

/** Every vertex inside a region, at any depth (on any sheet). */
function subtree(region: Region, out = new Set<Id>()): Set<Id> {
  for (const v of region.states) {
    out.add(v.id);
    if (v.kind === "state") for (const r of v.regions ?? []) subtree(r, out);
  }
  return out;
}

/** S routes for the transitions inside, then the planned runs and jogs. */
function applyRoutes(ctx: Ctx, inside: Set<Id>): void {
  const { doc } = ctx;
  const dia = diagramOf(doc);
  for (const t of doc.machine.transitions)
    if (inside.has(t.from) && inside.has(t.to)) dia.transitions[t.id] = { route: "s" };
  const index = indexV1(doc);

  // pinned ends, per vertex side, to spread afterwards
  type End = { e: SEdgeLayout; which: "from" | "to"; key: number };
  const pinned = new Map<string, { vertex: Id; side: Side; ends: End[] }>();
  const pin = (vertex: Id, side: Side, end: End): void => {
    const k = `${vertex} ${side}`;
    const g = pinned.get(k) ?? { vertex, side, ends: [] };
    g.ends.push(end);
    pinned.set(k, g);
  };

  // runs across the flow (direction "down") whose label goes beside them, on the side of the states
  const beside: { t: Transition; e: SEdgeLayout; x: number; side: RunSide }[] = [];

  for (const plan of ctx.plans) {
    const { ax } = plan;
    const boxes = plan.region.states.map((v) => vertexBox(index, v.id));
    if (boxes.length === 0) continue;
    const rankBoxes = (r: number): Box[] =>
      plan.region.states.filter((v) => plan.rank.get(v.id) === r).map((v) => vertexBox(index, v.id));
    for (const le of plan.edges) {
      const route = plan.routes.get(le.t.id);
      const e = dia.transitions[le.t.id];
      if (!route || e?.route !== "s" || le.t.from !== le.from || le.t.to !== le.to) continue;
      const o = edgeOrigin(index, le.t.id);
      if (route.kind === "gap") {
        // the gap between the two ranks, whichever comes first along (the second row of a folded region runs back)
        let [l, r] = [rankBoxes(route.rank), rankBoxes(route.rank + 1)];
        if (ax.a(r[0]!) < ax.a(l[0]!)) [l, r] = [r, l];
        const end = Math.max(...l.map((b) => ax.a(b) + ax.along(b)));
        const start = Math.min(...r.map((b) => ax.a(b)));
        const mid = snap((end + start) / 2);
        e.jog = ax.gapJog(mid - ax.a(o));
      } else if (route.kind === "branch") {
        // out of the side facing the target's lane; several branches spread along it, the nearest target first
        const side = route.side === "after" ? ax.after : ax.before;
        pin(le.from, side, { e, which: "from", key: ax.a(vertexBox(index, le.to)) });
      } else if (route.kind === "run") {
        const side = route.side === "before" ? ax.before : ax.after;
        const edge =
          route.side === "before"
            ? Math.min(...boxes.map((b) => ax.c(b)))
            : Math.max(...boxes.map((b) => ax.c(b) + ax.across(b)));
        const c = edge + (route.side === "before" ? -1 : 1) * plan.runAt[route.side][route.level]!;
        e.jog = ax.runJog(c - ax.c(o));
        if (ax.dir === "down") beside.push({ t: le.t, e, x: c, side: route.side });
        const pa = ax.a(vertexBox(index, le.from)),
          pb = ax.a(vertexBox(index, le.to));
        // on each side: routes heading back first, the outer one further from where they head
        const toward = Math.sign(pb - pa);
        pin(le.from, side, { e, which: "from", key: toward * (100 - route.level) });
        pin(le.to, side, { e, which: "to", key: -toward * (100 - route.level) });
      }
    }
  }
  for (const g of pinned.values()) {
    const b = vertexBox(index, g.vertex);
    const len = g.side === "left" || g.side === "right" ? b.h : b.w;
    const ends = [...g.ends].sort((p, q) => p.key - q.key);
    ends.forEach((end, i) => {
      const exact = (len * (i + 1)) / (ends.length + 1);
      const start = g.side === "left" || g.side === "right" ? b.y : b.x;
      const onGrid = snap(start + exact) - start;
      const offset: EdgeEnd = { side: g.side, offset: onGrid > 0 && onGrid < len ? onGrid : Math.round(exact) };
      end.e[end.which] = offset;
    });
  }

  if (beside.length === 0) return;
  const after = indexV1(doc);
  for (const { t, e, x, side } of beside) {
    if (!transitionLabel(after, t)) continue;
    const info = routeInfo(after, t.id);
    const g = edgeGeometry(after, t.id);
    if (!info || !g) continue;
    const run = g.points.slice(1).findIndex((q, i) => q.x === x && g.points[i]!.x === x);
    if (run < 0) continue;
    const mid = (g.points[run]!.y + g.points[run + 1]!.y) / 2;
    const w = oneLine(Math.min(labelWidth(after, t), RUN_LABEL_W));
    const box = layoutTransitionLabel(after, t, { x: 0, y: 0, w }).box;
    const lx = side === "before" ? x + GRID : x - GRID - box.w;
    const ly = mid - LABEL_TOP - box.h / 2;
    e.label = { x: Math.round(lx - info.labelAnchor.x), y: Math.round(ly - info.labelAnchor.y), w };
  }
}

// ---------------------------------------------------------------- straight lines between neighbouring ranks

/**
 * Transitions between vertices of neighbouring ranks whose boxes overlap across the flow run straight: when the
 * automatic ends do not line them up (the sides are shared with other transitions), the ends of each pair of vertices
 * are pinned on the facing sides, spread over the stretch where the boxes overlap, the same place on both. Of several
 * lines between one pair, the last one's label goes to its far side (as geometry.ts does for automatic pairs).
 */
function straightenNeighbours(ctx: Ctx): void {
  const { doc } = ctx;
  const dia = diagramOf(doc);
  const index = indexV1(doc);
  for (const plan of ctx.plans) {
    const { ax } = plan;
    const pairs = new Map<string, LEdge[]>();
    for (const le of plan.edges) {
      if (plan.routes.has(le.t.id) || le.t.from !== le.from || le.t.to !== le.to) continue;
      if (Math.abs(plan.rank.get(le.from)! - plan.rank.get(le.to)!) !== 1) continue;
      if (plan.row.get(le.from) !== plan.row.get(le.to)) continue;
      if (dia.transitions[le.t.id]?.route !== "s") continue;
      const key = [le.from, le.to].sort().join(" ");
      pairs.set(key, [...(pairs.get(key) ?? []), le]);
    }
    for (const list of pairs.values()) {
      if (list.every((le) => edgeGeometry(index, le.t.id)?.points.length === 2)) continue;
      const first = list[0]!;
      const [u, v] =
        ax.a(vertexBox(index, first.from)) < ax.a(vertexBox(index, first.to))
          ? [first.from, first.to]
          : [first.to, first.from];
      const bu = vertexBox(index, u),
        bv = vertexBox(index, v);
      const lo = Math.max(ax.c(bu), ax.c(bv)),
        hi = Math.min(ax.c(bu) + ax.across(bu), ax.c(bv) + ax.across(bv));
      const n = list.length;
      if (hi - lo < (n + 1) * 2 * GRID) continue;
      const out: Side = ax.dir === "right" ? "right" : "bottom";
      const into: Side = ax.dir === "right" ? "left" : "top";
      list.forEach((le, i) => {
        const at = snap(lo + ((hi - lo) * (i + 1)) / (n + 1));
        const e = dia.transitions[le.t.id] as SEdgeLayout;
        const end = (id: Id, side: Side): EdgeEnd => ({ side, offset: at - ax.c(vertexBox(index, id)) });
        e.from = end(le.from, le.from === u ? out : into);
        e.to = end(le.to, le.to === u ? out : into);
        delete e.jog;
        if (n >= 2 && i === n - 1 && transitionLabel(index, le.t)) {
          const len = ax.a(bv) - (ax.a(bu) + ax.along(bu));
          if (ax.dir === "right") e.label = { x: 8, y: -22, w: Math.max(120, Math.round(len - 16)) };
        }
        if (n >= 2 && i === 0 && ax.dir === "down" && transitionLabel(index, le.t)) {
          const w = layoutTransitionLabel(index, le.t, { x: 0, y: 0, w: 160 }).box.w;
          e.label = { x: -(w + 2 * GRID), y: -36, w: 160 };
        }
      });
    }
  }
}

/**
 * A transition back to the rank before that jogs on the way (direction "right") would hang its label from the jog,
 * over the lines arriving at its target's rank; it goes on its last stretch instead, beside the vertex it enters, as
 * the forward transitions' labels sit beside the vertex they leave.
 */
function backLabels(ctx: Ctx): void {
  const { doc } = ctx;
  const dia = diagramOf(doc);
  const index = indexV1(doc);
  for (const plan of ctx.plans) {
    if (plan.ax.dir !== "right") continue;
    for (const le of plan.edges) {
      if (plan.routes.has(le.t.id) || le.t.from !== le.from || le.t.to !== le.to) continue;
      if (plan.rank.get(le.from)! - plan.rank.get(le.to)! !== 1 || !transitionLabel(index, le.t)) continue;
      if (plan.row.get(le.from) !== plan.row.get(le.to)) continue;
      const e = dia.transitions[le.t.id];
      const g = edgeGeometry(index, le.t.id);
      const info = routeInfo(index, le.t.id);
      if (e?.route !== "s" || e.label || !g || !info || g.points.length !== 4) continue;
      const [, p1, p2, p3] = g.points as [Point, Point, Point, Point];
      if (p2.y !== p3.y || p3.x >= p2.x || p1.x !== p2.x) continue;
      const len = p2.x - p3.x;
      e.label = {
        x: Math.round(p3.x + 8 - info.labelAnchor.x),
        y: Math.round(p3.y - 46 - info.labelAnchor.y),
        w: Math.max(Math.round(len - 16), oneLine(labelWidth(index, le.t))),
      };
    }
  }
}

/**
 * The self-transitions of a state loop around its top-right corner, one outside the other (geometry.ts spreads their
 * ends); their runs get a grid step apart and their labels are stacked above the outermost one, in document order.
 */
function stackLoops(doc: UfsmDocument, inside: Set<Id>): void {
  const dia = diagramOf(doc);
  let index = indexV1(doc);
  const byVertex = new Map<Id, Transition[]>();
  for (const t of doc.machine.transitions) {
    const e = dia.transitions[t.id];
    if (t.from !== t.to || !inside.has(t.from) || e?.route !== "s" || e.from || e.to) continue;
    byVertex.set(t.from, [...(byVertex.get(t.from) ?? []), t]);
  }
  for (const [id, loops] of byVertex) {
    const b = vertexBox(index, id);
    loops.forEach((t, k) => {
      const o = edgeOrigin(index, t.id);
      (dia.transitions[t.id] as SEdgeLayout).jog = { y: b.y - 3 * GRID - GRID * k - o.y };
    });
  }
  index = indexV1(doc);
  for (const [id, loops] of byVertex) {
    const b = vertexBox(index, id);
    const runTop = b.y - 3 * GRID - GRID * (loops.length - 1);
    const anchors = loops.map((t) => routeInfo(index, t.id)?.labelAnchor);
    if (anchors.some((a) => !a)) continue;
    const x = Math.min(...anchors.map((a) => a!.x)) + 8;
    let bottom = runTop - 2;
    loops.forEach((t, k) => {
      if (!transitionLabel(index, t)) return;
      const w = oneLine(labelWidth(index, t));
      const h = layoutTransitionLabel(index, t, { x: 0, y: 0, w }).box.h;
      const a = anchors[k]!;
      (dia.transitions[t.id] as SEdgeLayout).label = {
        x: Math.round(x - a.x),
        y: Math.round(bottom - h - LABEL_TOP - a.y),
        w,
      };
      bottom -= h + 4;
    });
  }
}

// ---------------------------------------------------------------- straight lines at fork and join bars

/**
 * A fork or join bar's end of a transition is pinned level with the other end's centre when that lies along the bar,
 * so the line runs straight (an automatic end alone on its side lines up with it).
 */
function pinBarEnds(doc: UfsmDocument, inside: Set<Id>): void {
  const index = indexV1(doc);
  const dia = diagramOf(doc);
  for (const t of doc.machine.transitions) {
    const e = dia.transitions[t.id];
    if (e?.route !== "s" || !inside.has(t.from) || !inside.has(t.to) || t.from === t.to) continue;
    for (const which of ["from", "to"] as const) {
      const bar = t[which],
        other = t[which === "from" ? "to" : "from"];
      const kind = index.vertices.get(bar)?.vertex.kind;
      if (kind !== "fork" && kind !== "join") continue;
      const b = vertexBox(index, bar),
        o = vertexBox(index, other);
      const vertical = b.h >= b.w;
      const centre = vertical ? o.y + o.h / 2 : o.x + o.w / 2;
      const offset = snap(centre - (vertical ? b.y : b.x));
      const len = vertical ? b.h : b.w;
      if (offset < GRID || offset > len - GRID) continue;
      const side: Side = vertical ? (o.x > b.x ? "right" : "left") : o.y > b.y ? "bottom" : "top";
      e[which] = { side, offset };
    }
  }
}

// ---------------------------------------------------------------- repair: lines through states

/** Length of segment a-b inside box r. */
function lengthInside(a: Point, b: Point, r: Box): number {
  if (a.y === b.y) {
    if (a.y <= r.y || a.y >= r.y + r.h) return 0;
    return Math.max(0, Math.min(Math.max(a.x, b.x), r.x + r.w) - Math.max(Math.min(a.x, b.x), r.x));
  }
  if (a.x <= r.x || a.x >= r.x + r.w) return 0;
  return Math.max(0, Math.min(Math.max(a.y, b.y), r.y + r.h) - Math.max(Math.min(a.y, b.y), r.y));
}

/** Length along which two orthogonal polylines run on top of each other, and how often they cross. */
function interference(p: Point[], q: Point[]): { shared: number; crossings: number } {
  let shared = 0,
    crossings = 0;
  for (let i = 0; i + 1 < p.length; i++)
    for (let j = 0; j + 1 < q.length; j++) {
      const a = p[i]!,
        b = p[i + 1]!,
        c = q[j]!,
        d = q[j + 1]!;
      const ha = a.y === b.y,
        hc = c.y === d.y;
      if (ha && hc && a.y === c.y)
        shared += Math.max(
          0,
          Math.min(Math.max(a.x, b.x), Math.max(c.x, d.x)) - Math.max(Math.min(a.x, b.x), Math.min(c.x, d.x)),
        );
      else if (!ha && !hc && a.x === c.x)
        shared += Math.max(
          0,
          Math.min(Math.max(a.y, b.y), Math.max(c.y, d.y)) - Math.max(Math.min(a.y, b.y), Math.min(c.y, d.y)),
        );
      else if (ha !== hc) {
        const [h0, h1, v0, v1] = ha ? [a, b, c, d] : [c, d, a, b];
        const x = v0.x,
          y = h0.y;
        if (
          x > Math.min(h0.x, h1.x) &&
          x < Math.max(h0.x, h1.x) &&
          y > Math.min(v0.y, v1.y) &&
          y < Math.max(v0.y, v1.y)
        )
          crossings++;
      }
    }
  return { shared, crossings };
}

interface Drawn {
  t: Transition;
  points: Point[];
  label: Box | undefined;
  /** The ends, the states around them and their children: a line may touch these. */
  own: Set<Id>;
}

/**
 * Length a polyline runs along a composite state's border (within 8 of it) or through its name band, counting only the
 * segments that run with the border, not those that cross it: such a line reads as part of the frame.
 */
function alongFrame(points: readonly Point[], b: Box): number {
  const bands: { r: Box; h: boolean }[] = [
    { r: { x: b.x, y: b.y - 8, w: b.w, h: HEADER + 8 }, h: true },
    { r: { x: b.x, y: b.y + b.h - 8, w: b.w, h: 16 }, h: true },
    { r: { x: b.x - 8, y: b.y, w: 16, h: b.h }, h: false },
    { r: { x: b.x + b.w - 8, y: b.y, w: 16, h: b.h }, h: false },
  ];
  let n = 0;
  for (let k = 0; k + 1 < points.length; k++) {
    const p = points[k]!,
      q = points[k + 1]!;
    const horizontal = p.y === q.y;
    for (const { r, h } of bands) if (h === horizontal) n += lengthInside(p, q, r);
  }
  return n;
}

/** How badly a transition is drawn: lines through states weigh most, then labels on states, shared and crossing lines. */
function badness(index: DocIndex, d: Drawn, vertices: readonly Id[], others: readonly Drawn[]): number {
  let cost = 0;
  for (const v of vertices) {
    // a composite state, around an end or not, is crossed, never run along
    const vx = index.vertices.get(v)?.vertex;
    if (vx?.kind === "state" && vx.regions?.length && alongFrame(d.points, vertexBox(index, v)) >= 2 * GRID)
      cost += 500;
    if (d.own.has(v)) continue;
    const b = vertexBox(index, v);
    const r = { x: b.x + 5, y: b.y + 5, w: b.w - 10, h: b.h - 10 };
    let inside = 0;
    for (let k = 0; k + 1 < d.points.length; k++) inside += lengthInside(d.points[k]!, d.points[k + 1]!, r);
    if (inside >= Math.min(GRID, r.w, r.h)) cost += 1000;
    else {
      // along a border reads as if the line belonged to the vertex
      const near = { x: b.x - 3, y: b.y - 3, w: b.w + 6, h: b.h + 6 };
      let along = 0;
      for (let k = 0; k + 1 < d.points.length; k++) along += lengthInside(d.points[k]!, d.points[k + 1]!, near);
      if (along >= 2 * GRID) cost += 500;
    }
    const l = d.label;
    if (
      l &&
      Math.min(l.x + l.w, b.x + b.w) - Math.max(l.x, b.x) > 8 &&
      Math.min(l.y + l.h, b.y + b.h) - Math.max(l.y, b.y) > 8
    )
      cost += 300;
  }
  for (const o of others) {
    if (o.t === d.t) continue;
    const { shared, crossings } = interference(d.points, o.points);
    cost += 2 * shared + 40 * crossings;
  }
  for (let k = 0; k + 1 < d.points.length; k++)
    cost += (Math.abs(d.points[k + 1]!.x - d.points[k]!.x) + Math.abs(d.points[k + 1]!.y - d.points[k]!.y)) / 50;
  // off the drawing area (a top-level line on a sheet: sheet coordinates)
  const area = sheetFrame(paperOf(index)).area;
  const off = (x: number, y: number): boolean => x < 0 || y < 0 || x > area.w || y > area.h;
  if (d.points.some((p) => off(p.x, p.y)) || (d.label && off(d.label.x, d.label.y))) cost += 1000;
  return cost + 5 * d.points.length;
}

function drawnOf(index: DocIndex, t: Transition): Drawn | undefined {
  const g = edgeGeometry(index, t.id);
  if (!g) return undefined;
  const own = new Set<Id>([t.from, t.to]);
  for (const end of [t.from, t.to]) {
    for (const a of ancestors(index, end)) own.add(a.id);
    const v = index.vertices.get(end)?.vertex;
    if (v?.kind === "state") for (const id of subtree({ id: "", states: [v] } as unknown as Region)) own.add(id);
  }
  const label = transitionLabel(index, t) ? transitionLabelBox(index, t) : undefined;
  return { t, points: g.points, label, own };
}

/**
 * Transitions whose line runs through a state (often one between nested states of different composites) try the other
 * sides: one end pinned to each side, or both, at a free place near the other end; the best drawing wins.
 */
function repairRoutes(doc: UfsmDocument, inside: Set<Id>): void {
  const dia = diagramOf(doc);
  const candidates = doc.machine.transitions.filter(
    (t) => inside.has(t.from) && inside.has(t.to) && t.from !== t.to && dia.transitions[t.id]?.route === "s",
  );
  const SIDES: Side[] = ["right", "bottom", "left", "top"];
  for (const t of candidates) {
    let index = indexV1(doc);
    const sheet = sheetOfVertex(index, t.from);
    if (sheetOfVertex(index, t.to) !== sheet) continue;
    const vertices = [...index.vertices.keys()].filter((v) => sheetOfVertex(index, v) === sheet);
    const sheetEdges = doc.machine.transitions.filter(
      (u) =>
        index.vertices.has(u.from) && sheetOfVertex(index, u.from) === sheet && sheetOfVertex(index, u.to) === sheet,
    );
    const affected = (u: Transition): boolean => u === t || [u.from, u.to].some((v) => v === t.from || v === t.to);
    const score = (ix: DocIndex): number => {
      const drawn = sheetEdges.map((u) => drawnOf(ix, u)).filter((d): d is Drawn => d !== undefined);
      return drawn.filter((d) => affected(d.t)).reduce((s, d) => s + badness(ix, d, vertices, drawn), 0);
    };
    const own = drawnOf(index, t);
    if (!own || badness(index, own, vertices, []) < 300) continue;
    const current = dia.transitions[t.id] as SEdgeLayout;
    let best = current,
      bestScore = score(index);
    const a = vertexBox(index, t.from),
      b = vertexBox(index, t.to);
    const freeOffset = (vertex: Id, box: Box, side: Side, toward: Box): number => {
      const across = side === "left" || side === "right";
      const len = across ? box.h : box.w;
      const start = across ? box.y : box.x;
      const want = across ? toward.y + toward.h / 2 : toward.x + toward.w / 2;
      const used: number[] = [];
      for (const u of sheetEdges) {
        if (u === t) continue;
        const g = edgeGeometry(index, u.id);
        if (!g) continue;
        for (const [end, p] of [
          [u.from, g.points[0]!],
          [u.to, g.points[g.points.length - 1]!],
        ] as const)
          if (end === vertex) used.push(across ? p.y : p.x);
      }
      let bestO = len / 2,
        bestD = Infinity;
      for (let o = 2 * GRID; o <= len - 2 * GRID; o += GRID) {
        if (used.some((u) => Math.abs(start + o - u) < 2 * GRID)) continue;
        const dist = Math.abs(start + o - want);
        if (dist < bestD) [bestO, bestD] = [o, dist];
      }
      return bestO;
    };
    const tries: SEdgeLayout[] = [{ route: "s" }];
    for (const sf of SIDES) tries.push({ route: "s", from: { side: sf, offset: freeOffset(t.from, a, sf, b) } });
    for (const st of SIDES) tries.push({ route: "s", to: { side: st, offset: freeOffset(t.to, b, st, a) } });
    for (const sf of SIDES)
      for (const st of SIDES)
        tries.push({
          route: "s",
          from: { side: sf, offset: freeOffset(t.from, a, sf, b) },
          to: { side: st, offset: freeOffset(t.to, b, st, a) },
        });
    for (const c of tries) {
      dia.transitions[t.id] = c;
      index = indexV1(doc);
      const s = score(index);
      if (s < bestScore - 1) [best, bestScore] = [c, s];
    }
    dia.transitions[t.id] = best;
  }
}

// ---------------------------------------------------------------- parallel lines that cross

/** Every ordering of `xs`. */
function permutations<T>(xs: readonly T[]): T[][] {
  if (xs.length <= 1) return [[...xs]];
  return xs.flatMap((x, i) => permutations([...xs.slice(0, i), ...xs.slice(i + 1)]).map((p) => [x, ...p]));
}

/** Least distance between the jogs of parallel lines whose labels sit on them. */
const PARALLEL_JOG_GAP = 4 * GRID;

/**
 * Several lines between the same two vertices that each step sideways once (an S or a Z) cross each other when their
 * jogs are in the wrong order, and a label sits on the other line when their jogs are close: the jogs are given again,
 * in the order and with the spacing that draws them best (fewest crossings, nothing through a state).
 */
function untangleParallel(doc: UfsmDocument, inside: Set<Id>): void {
  const dia = diagramOf(doc);
  const groups = new Map<string, Transition[]>();
  for (const t of doc.machine.transitions) {
    if (!inside.has(t.from) || !inside.has(t.to) || t.from === t.to || dia.transitions[t.id]?.route !== "s") continue;
    const key = [t.from, t.to].sort().join(" ");
    groups.set(key, [...(groups.get(key) ?? []), t]);
  }
  for (const list of groups.values()) {
    if (list.length < 2 || list.length > 4) continue;
    const index = indexV1(doc);
    const shapes = list.map((t) => edgeGeometry(index, t.id)?.points);
    if (!shapes.every((p) => p?.length === 4)) continue;
    const across = shapes.map((p) => p![1]!.y === p![2]!.y);
    if (!across.every((h) => h === across[0])) continue;
    const coord = (p: Point): number => (across[0] ? p.y : p.x);
    const jogs = shapes.map((p) => coord(p![1]!));
    const sheet = sheetOfVertex(index, list[0]!.from);
    const vertices = [...index.vertices.keys()].filter((v) => sheetOfVertex(index, v) === sheet);
    const sheetEdges = doc.machine.transitions.filter(
      (u) =>
        index.vertices.has(u.from) && sheetOfVertex(index, u.from) === sheet && sheetOfVertex(index, u.to) === sheet,
    );
    const score = (): number => {
      const ix = indexV1(doc);
      const drawn = sheetEdges.map((u) => drawnOf(ix, u)).filter((d): d is Drawn => d !== undefined);
      return drawn.filter((d) => list.includes(d.t)).reduce((s, d) => s + badness(ix, d, vertices, drawn), 0);
    };
    const set = (values: readonly number[]): void =>
      list.forEach((t, i) => {
        const o = edgeOrigin(index, t.id);
        (dia.transitions[t.id] as SEdgeLayout).jog = across[0] ? { y: values[i]! - o.y } : { x: values[i]! - o.x };
      });
    const saved = list.map((t) => ({ ...(dia.transitions[t.id] as SEdgeLayout) }));
    const sorted = [...jogs].sort((a, b) => a - b);
    const mean = sorted.reduce((s, v) => s + v, 0) / sorted.length;
    const spread = sorted.map((_, i) => snap(mean + (i - (sorted.length - 1) / 2) * PARALLEL_JOG_GAP));
    const tight = sorted.some((v, i) => i > 0 && v - sorted[i - 1]! < PARALLEL_JOG_GAP);
    let best = score() + (tight ? 50 : 0),
      bestValues: number[] | undefined;
    for (const base of tight ? [sorted, spread] : [sorted])
      for (const values of permutations(base)) {
        set(values);
        const s = score() + (base === sorted && tight ? 50 : 0);
        if (s < best - 1) [best, bestValues] = [s, values];
      }
    list.forEach((t, i) => (dia.transitions[t.id] = saved[i]!));
    if (bestValues) set(bestValues);
  }
}

// ---------------------------------------------------------------- entry point

/** How a laid-out sheet fits its paper. */
export interface SheetFitReport {
  /** Sheet number (1 for the root) and name, as the breadcrumbs show them. */
  sheet: number;
  name: string;
  /** The region drawn on the sheet. */
  region: Id;
  /** Right and bottom end of the drawing (vertices, lines and labels), from the drawing area's top-left. */
  w: number;
  h: number;
  /** The paper and the size of its drawing area. */
  paper: Paper;
  area: { w: number; h: number };
  /** Elements outside the drawing area, and on the title block (design rules outside-frame and title-block). */
  outside: number;
  titleBlock: number;
  fits: boolean;
  /** The widest composite state drawn inline on the sheet: the first candidate for a sheet of its own. */
  widest?: Id;
}

export interface LayoutResult {
  /** The sheets this layout drew: the region's own and, with `recursive`, those of the regions inside. */
  sheets: SheetFitReport[];
  /** Regions drawn otherwise than asked so that their sheet fits: folded into two rows, or the other direction. */
  changed: { region: Id; mode: RegionMode }[];
}

/** How the drawing on a sheet fits its paper. */
export function sheetFitReport(index: DocIndex, sheetRegion: Region): SheetFitReport {
  const paper = paperOf(index);
  const { area } = sheetFrame(paper);
  let w = 0,
    h = 0;
  const grow = (x: number, y: number): void => {
    w = Math.max(w, x);
    h = Math.max(h, y);
  };
  let widest: { id: Id; w: number } | undefined;
  for (const v of sheetRegion.states) {
    const b = vertexBox(index, v.id);
    grow(b.x + b.w, b.y + b.h);
  }
  const visit = (r: Region): void => {
    for (const v of r.states) {
      if (v.kind !== "state") continue;
      const inline = (v.regions ?? []).filter((c) => !isOffPage(index, c.id));
      if (inline.length === 0) continue;
      const b = vertexBox(index, v.id);
      if (!widest || b.w > widest.w) widest = { id: v.id, w: b.w };
      inline.forEach(visit);
    }
  };
  visit(sheetRegion);
  for (const [id, t] of index.transitions) {
    if (!index.vertices.has(t.from) || !index.vertices.has(t.to)) continue;
    if (sheetOfRegion(index, commonRegion(index, t.from, t.to)) !== sheetRegion) continue;
    for (const p of edgeGeometry(index, id)?.points ?? []) grow(p.x, p.y);
    const l = transitionLabel(index, t) ? transitionLabelBox(index, t) : undefined;
    if (l) grow(l.x + l.w, l.y + l.h);
  }
  const problems = sheetFit(index).filter((p) => p.sheet.region === sheetRegion);
  const outside = problems.filter((p) => p.problem === "outside").length;
  const titleBlock = problems.length - outside;
  const info = sheets(index).find((s) => s.region === sheetRegion);
  return {
    sheet: info?.number ?? 1,
    name: info?.name ?? sheetRegion.id,
    region: sheetRegion.id,
    w: Math.round(w),
    h: Math.round(h),
    paper,
    area: { w: area.w, h: area.h },
    outside,
    titleBlock,
    fits: problems.length === 0 && w <= area.w && h <= area.h,
    ...(widest ? { widest: widest.id } : {}),
  };
}

/** How badly a sheet misses its paper: the overhang past the drawing area, and a penalty per element on the title block. */
const misfit = (r: SheetFitReport): number =>
  Math.max(0, r.w - r.area.w) + Math.max(0, r.h - r.area.h) + 100 * (r.outside + r.titleBlock);

/**
 * What drawing a region otherwise than asked costs the reader. Turning a region keeps its flow in one direction, so it
 * costs little; folding sends the second row back against the flow, so it costs more. Both cost more for a region with
 * more states: two states stacked read as well as two in a row, a long chain turned or folded less so.
 */
function modeCost(region: Region, mode: RegionMode, dir: LayoutDirection): number {
  const n = region.states.filter((v) => v.kind === "state").length;
  return (mode.dir !== dir ? 1 + n / 4 : 0) + (mode.fold ? 4 + n / 2 : 0);
}

/** Configurations kept for the next round of the fit search, the most layouts it measures, and how many that fit it
 *  hands to the readability rules to choose from. */
const FIT_BEAM = 6;
const FIT_KEEP = 8;
const FIT_TRIALS = 160;

/**
 * The cheapest way to make a sheet fit: a set of regions drawn turned, folded or both (each region changed once), with
 * the least summed {@link modeCost} among those that fit, else the one that misses the paper least. A beam search: each
 * round adds one change to the configurations kept, measures them with `trial` (the sheet's misfit), keeps those that
 * fit as answers and the most promising others for the next round. Deterministic: candidates in document order.
 */
function fitSearch(
  candidates: readonly Region[],
  dir: LayoutDirection,
  trial: (modes: ReadonlyMap<Id, RegionMode>) => number,
): Map<Id, RegionMode>[] {
  interface Config {
    modes: Map<Id, RegionMode>;
    cost: number;
    misfit: number;
  }
  const costOf = (modes: ReadonlyMap<Id, RegionMode>): number =>
    candidates.reduce((s, r) => s + (modes.has(r.id) ? modeCost(r, modes.get(r.id)!, dir) : 0), 0);
  const start: Config = { modes: new Map(), cost: 0, misfit: trial(new Map()) };
  if (start.misfit === 0) return [start.modes];
  const other: LayoutDirection = dir === "right" ? "down" : "right";
  const options: RegionMode[] = [
    { dir: other, fold: false },
    { dir, fold: true },
    { dir: other, fold: true },
  ];
  const key = (m: ReadonlyMap<Id, RegionMode>): string =>
    [...m]
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
      .map(([id, x]) => `${id}:${x.dir}${x.fold ? "f" : ""}`)
      .join(",");
  // the cheapest configurations that fit, cheapest first: the readability rules choose among them
  const fits: Config[] = [];
  const bound = (): number => (fits.length < FIT_KEEP ? Infinity : fits[fits.length - 1]!.cost);
  let closest = start;
  let frontier = [start];
  let trials = 1;
  const seen = new Set<string>([""]);
  while (frontier.length && trials < FIT_TRIALS) {
    const next: Config[] = [];
    for (const c of frontier)
      for (const r of candidates) {
        if (c.modes.has(r.id)) continue;
        for (const m of options) {
          const modes = new Map(c.modes).set(r.id, m);
          const cost = costOf(modes);
          if (cost >= bound()) continue;
          const k = key(modes);
          if (seen.has(k) || trials >= FIT_TRIALS) continue;
          seen.add(k);
          trials++;
          const config = { modes, cost, misfit: trial(modes) };
          if (config.misfit === 0) {
            fits.push(config);
            fits.sort((a, b) => a.cost - b.cost);
            fits.splice(FIT_KEEP);
          } else {
            if (config.misfit < closest.misfit || (config.misfit === closest.misfit && cost < closest.cost))
              closest = config;
            // a change that doesn't bring the sheet closer to its paper leads nowhere
            if (config.misfit < c.misfit) next.push(config);
          }
        }
      }
    // the most promising first: least misfit for what the changes cost so far
    next.sort((a, b) => a.misfit + 200 * a.cost - (b.misfit + 200 * b.cost));
    frontier = next.filter((c) => c.cost < bound()).slice(0, FIT_BEAM);
  }
  return fits.length ? fits.map((c) => c.modes) : [closest.modes];
}

/**
 * How good a drawing is, lower is better: readability findings far above everything else, then the lines that step
 * sideways, crossings and corners, then the length of the lines. What a person does by hand after the layout, measured
 * (jota.ufsm's touch-up: 39 -> 45 straight lines of 52, jogs 6 -> 3, corners 23 -> 11, a quarter less line).
 */
function drawingScore(index: DocIndex, sheet: Region): number {
  const findings = checkReadability(index).reduce((s, d) => s + (FINDING_WEIGHT[d.code] ?? 1), 0);
  const m = drawingMetrics(index, sheet);
  return 1000 * findings + 40 * m.jogs + 60 * m.crossings + 10 * m.bends + m.length / 100;
}

/**
 * Lines that still step sideways after the layout (a Z between facing sides, ends not level) are made straight the way
 * one does it by hand: move the vertex at one end level with the other (the target first, then the source; a vertex
 * moves with its contents and stays in its region band), or stretch the target (a state without regions) until the
 * other end's height lies on its side, where a lone end lines up by itself. A change is kept only when the drawing
 * scores better ({@link drawingScore}): no new findings, fewer jogs, corners or crossings.
 */
function straighten(doc: UfsmDocument, region: Region, inside: Set<Id>): void {
  const first = indexV1(doc);
  const own = sheetOfRegion(first, region);
  const budget = { left: STRAIGHTEN_TRIES };
  for (const sheet of [own, ...sheetsInside(first, region)]) straightenSheet(doc, sheet, inside, budget);
}

/** Most drawings one straightening measures, all sheets together (each is an index and a check: big models stay fast). */
const STRAIGHTEN_TRIES = 80;

function straightenSheet(doc: UfsmDocument, sheet: Region, inside: Set<Id>, budget: { left: number }): void {
  let index = indexV1(doc);
  let best = drawingScore(index, sheet);
  const snapshot = (): string => JSON.stringify(doc.diagram);
  const restore = (saved: string): void => {
    doc.diagram = JSON.parse(saved) as typeof doc.diagram;
  };
  for (let round = 0; round < 2; round++) {
    let changed = false;
    index = indexV1(doc);
    const jogs: { t: Transition; p: Point; q: Point; horizontal: boolean }[] = [];
    for (const t of doc.machine.transitions) {
      if (!inside.has(t.from) || !inside.has(t.to) || t.from === t.to) continue;
      if (sheetOfVertex(index, t.from) !== sheet || sheetOfVertex(index, t.to) !== sheet) continue;
      const pts = edgeGeometry(index, t.id)?.points;
      if (!pts || pts.length !== 4) continue;
      const [p0, p1, p2, p3] = pts as [Point, Point, Point, Point];
      const horizontal = p0.y === p1.y && p2.y === p3.y && p1.x === p2.x;
      const vertical = p0.x === p1.x && p2.x === p3.x && p1.y === p2.y;
      if (horizontal || vertical) jogs.push({ t, p: p0, q: p3, horizontal });
    }
    // the smallest steps first: they are the ones a small move fixes
    jogs.sort(
      (a, b) =>
        (a.horizontal ? Math.abs(a.q.y - a.p.y) : Math.abs(a.q.x - a.p.x)) -
        (b.horizontal ? Math.abs(b.q.y - b.p.y) : Math.abs(b.q.x - b.p.x)),
    );
    for (const { t, p, q, horizontal } of jogs) {
      const d = horizontal ? p.y - q.y : p.x - q.x;
      const tries: (() => void)[] = [
        () => void moveVertices(doc, [t.to], horizontal ? 0 : d, horizontal ? d : 0),
        () => void moveVertices(doc, [t.from], horizontal ? 0 : -d, horizontal ? -d : 0),
        () => stretch(doc, t.to, p, horizontal),
        () => stretch(doc, t.from, q, horizontal),
      ];
      // where the ends' siblings lie across the line now (boxes are read from the live document: keep numbers)
      const before = indexV1(doc);
      const spans = new Map<Id, [number, number]>();
      for (const v of [t.from, t.to])
        for (const u of before.vertices.get(v)?.region.states ?? []) {
          const b = vertexBox(before, u.id);
          spans.set(u.id, horizontal ? [b.y, b.y + b.h] : [b.x, b.x + b.w]);
        }
      for (const attempt of tries) {
        if (budget.left-- <= 0) return;
        const saved = snapshot();
        attempt();
        const ix = indexV1(doc);
        // a vertex keeps its place beside its siblings across the line: one below a row stays below it
        if (![t.from, t.to].every((v) => keepsSides(spans, ix, v, horizontal))) {
          restore(saved);
          continue;
        }
        const score = drawingScore(ix, sheet);
        if (score < best - 1e-6) {
          best = score;
          changed = true;
          break;
        }
        restore(saved);
      }
    }
    if (!changed) break;
  }
}

/**
 * Whether vertex `id` lies on the same side of each of its siblings across a line (`horizontal`: vertically) in `after`
 * as it did (`before`: their spans, kept as numbers): wholly before it, wholly after it, or overlapping it.
 */
function keepsSides(before: ReadonlyMap<Id, [number, number]>, after: DocIndex, id: Id, horizontal: boolean): boolean {
  const info = after.vertices.get(id);
  const was = before.get(id);
  if (!info || !was) return true;
  const span = (v: Id): [number, number] => {
    const b = vertexBox(after, v);
    return horizontal ? [b.y, b.y + b.h] : [b.x, b.x + b.w];
  };
  const side = (a: [number, number], b: [number, number]): number => (a[1] <= b[0] ? -1 : a[0] >= b[1] ? 1 : 0);
  return info.region.states.every((u) => {
    const other = before.get(u.id);
    return u.id === id || !other || side(was, other) === side(span(id), span(u.id));
  });
}

/** A state stretched to catch a line grows to twice its size at most, or by this much (a person stretches a little). */
const STRETCH_MAX = 120;

/** Stretch state `id` (one without regions) across the flow until point `p`'s height (or x) lies on its facing side. */
function stretch(doc: UfsmDocument, id: Id, p: Point, horizontal: boolean): void {
  const index = indexV1(doc);
  const v = index.vertices.get(id)?.vertex;
  if (v?.kind !== "state" || v.regions?.length) return;
  const b = vertexBox(index, id);
  const lim = limitsOf(index, id);
  const l = layoutEntry(doc, index, id);
  const margin = 2 * GRID;
  if (horizontal) {
    const top = Math.min(b.y, snap(p.y - margin)),
      bottom = Math.max(b.y + b.h, snap(p.y + margin));
    if (top < lim.y0 || bottom > lim.y1 || bottom - top > Math.max(2 * b.h, b.h + STRETCH_MAX)) return;
    l.y += top - b.y;
    l.h = bottom - top;
  } else {
    const left = Math.min(b.x, snap(p.x - margin)),
      right = Math.max(b.x + b.w, snap(p.x + margin));
    if (left < lim.x0 || right > lim.x1 || right - left > Math.max(2 * b.w, b.w + STRETCH_MAX)) return;
    l.x += left - b.x;
    l.w = right - left;
  }
}

/** How much a readability finding counts when the layout chooses between drawings: a line through a state most. */
const FINDING_WEIGHT: Readonly<Record<string, number>> = {
  "line-through-state": 4,
  "lines-overlap": 2,
  "label-overlap": 2,
  "states-too-close": 3,
};

/** Every region inside `region` drawn on a sheet of its own, at any depth. */
function sheetsInside(index: DocIndex, region: Region, out: Region[] = []): Region[] {
  for (const v of region.states)
    if (v.kind === "state")
      for (const r of v.regions ?? []) {
        if (isOffPage(index, r.id)) out.push(r);
        sheetsInside(index, r, out);
      }
  return out;
}

/** `region` and the regions inside it drawn on the same sheet (only `region` unless recursive). */
function regionsOnSheet(index: DocIndex, region: Region, recursive: boolean): Region[] {
  const out = [region];
  if (!recursive) return out;
  const visit = (r: Region): void => {
    for (const v of r.states)
      if (v.kind === "state")
        for (const c of v.regions ?? [])
          if (!isOffPage(index, c.id)) {
            out.push(c);
            visit(c);
          }
  };
  visit(region);
  return out;
}

/**
 * Lay out region `regionId` (see the module comment). With `recursive`, its states' regions too, inner first, and the
 * composite states take the size of their contents. Throws for an unknown region.
 *
 * The paper is taken into account: when a sheet's drawing would not fit its drawing area (or would run over the title
 * block), the regions drawn on it are tried folded into two rows (out along one, back along the other) and in the other
 * direction, one change at a time, the one that helps most first, until the sheet fits or nothing helps; the best
 * drawing found is kept. The result says how each sheet fits. The paper and the sheets themselves never change.
 */
export function layoutRegion(doc: UfsmDocument, regionId: Id, opts: LayoutOptions = {}): LayoutResult {
  const before = indexV1(doc);
  const region = before.regions.get(regionId)?.region;
  if (!region) throw new Error(`unknown region ${regionId}`);
  if (region.states.length === 0) return { sheets: [], changed: [] };
  const dir = opts.direction ?? "right";
  const recursive = opts.recursive ?? false;
  const modes = new Map<Id, RegionMode>();
  const own = sheetOfRegion(before, region);
  const drawn = [own, ...(recursive ? sheetsInside(before, region) : [])];
  for (const sheet of drawn) {
    const target = sheet === own ? region : sheet;
    const trial = (m: ReadonlyMap<Id, RegionMode>): number => {
      const copy = JSON.parse(JSON.stringify(doc)) as UfsmDocument;
      runLayout(copy, target.id, { dir, recursive, modes: m, skipOffPage: true, repair: false });
      const ix = indexV1(copy);
      return misfit(sheetFitReport(ix, ix.regions.get(sheet.id)!.region));
    };
    const candidates = regionsOnSheet(before, target, recursive).filter((r) => r.states.length >= 2);
    const found = fitSearch(candidates, dir, trial);
    // of several that fit, the one drawn best: the fewest readability findings, weighted, then the least change
    let pick = found[0]!;
    if (found.length > 1) {
      let best = Infinity;
      for (const m of found) {
        const copy = JSON.parse(JSON.stringify(doc)) as UfsmDocument;
        const all = new Map(modes);
        m.forEach((x, id) => all.set(id, x));
        runLayout(copy, target.id, { dir, recursive, modes: all, skipOffPage: true, repair: true });
        const score =
          checkReadability(indexV1(copy)).reduce((s, d) => s + (FINDING_WEIGHT[d.code] ?? 1), 0) +
          candidates.reduce((s, r) => s + (m.has(r.id) ? modeCost(r, m.get(r.id)!, dir) : 0), 0) / 4;
        if (score < best) [best, pick] = [score, m];
      }
    }
    pick.forEach((m, id) => modes.set(id, m));
  }
  runLayout(doc, regionId, { dir, recursive, modes, skipOffPage: false, repair: true, polish: true });
  const after = indexV1(doc);
  return {
    sheets: drawn.map((s) => sheetFitReport(after, after.regions.get(s.id)!.region)),
    changed: [...modes].filter(([, m]) => m.fold || m.dir !== dir).map(([id, mode]) => ({ region: id, mode })),
  };
}

function runLayout(
  doc: UfsmDocument,
  regionId: Id,
  o: {
    dir: LayoutDirection;
    recursive: boolean;
    modes: ReadonlyMap<Id, RegionMode>;
    skipOffPage: boolean;
    repair: boolean;
    /** Straighten what still steps sideways (the final layout only: it measures every try). */
    polish?: boolean;
  },
): void {
  const before = indexV1(doc);
  const region = before.regions.get(regionId)!.region;
  const ctx: Ctx = { doc, dir: o.dir, recursive: o.recursive, plans: [], modes: o.modes, skipOffPage: o.skipOffPage };
  const sheet = isSheet(before, region);
  let bandBox: Box | undefined;
  followTransitions(doc, before, () => {
    if (sheet) {
      arrangeSheet(ctx, region);
      return;
    }
    const owner = before.regions.get(regionId)!.owner!;
    const band = regionBoxes(before, owner).find((r) => r.region.id === regionId)!.box;
    const ob = vertexBox(before, owner.id);
    const { pos } = arrange(ctx, region);
    const index = indexV1(doc);
    for (const [id, p] of pos) {
      const l = layoutEntry(doc, index, id);
      l.x = band.x - ob.x + p.x;
      l.y = band.y - ob.y + p.y;
    }
    bandBox = band;
  });
  const inside = subtree(region);
  applyRoutes(ctx, inside);
  straightenNeighbours(ctx);
  pinBarEnds(doc, inside);
  if (o.repair) {
    repairRoutes(doc, inside);
    untangleParallel(doc, inside);
  }
  backLabels(ctx);
  stackLoops(doc, inside);
  if (o.polish) straighten(doc, region, inside);
  if (bandBox) {
    const index = indexV1(doc);
    const boxes = region.states.map((v) => vertexBox(index, v.id));
    const x0 = Math.min(...boxes.map((b) => b.x)),
      y0 = Math.min(...boxes.map((b) => b.y));
    const x1 = Math.max(...boxes.map((b) => b.x + b.w)),
      y1 = Math.max(...boxes.map((b) => b.y + b.h));
    growToFit(doc, regionId, { x: x0, y: y0, w: x1 - x0, h: y1 - y0 }, LAYOUT_MARGIN);
  }
}
