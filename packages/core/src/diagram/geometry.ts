// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Jonas Blixt <jonas@blxt.se>

/**
 * Absolute diagram geometry for a v1 document.
 *
 * The file stores positions relative to their region's origin (see
 * StateLayout). This module resolves them to absolute coordinates on the
 * sheet where each element is drawn. A "sheet" is the root region or an
 * off-page region.
 */
import { HEADER, actionBlock } from "./action-block";
import { ancestors, commonRegion, type DocIndex } from "../model/doc-index";
import {
  GRID,
  type EdgeEnd,
  type Id,
  type LabelLayout,
  type Region,
  type Side,
  type Split,
  type SplitItem,
  type State,
  type StateLayout,
  type Transition,
} from "../format/model";
import { autoSides, defaultLabel, labelAnchor, sRoute, sideLength, sideTowards, type JogAxis } from "./route";
import { LABEL_LINE_H, estimateLabelWidth, layoutTransitionLabel } from "./label-text";
import { transitionLabel } from "../model/labels";

export interface Point {
  x: number;
  y: number;
}

export interface Box extends Point {
  w: number;
  h: number;
}

/** Height of a state's name header. */
export const HEADER_H = HEADER;

const ZERO: Point = { x: 0, y: 0 };
const NO_LAYOUT: StateLayout = { x: 0, y: 0, w: 100, h: 60 };

export function isOffPage(index: DocIndex, regionId: Id): boolean {
  return index.doc.diagram?.regions[regionId]?.offPage === true;
}

/** True for the root region and off-page regions: they get a sheet of their own. */
export function isSheet(index: DocIndex, region: Region): boolean {
  return region === index.doc.machine.root || isOffPage(index, region.id);
}

/** The sheet a region's contents are drawn on. */
export function sheetOfRegion(index: DocIndex, region: Region): Region {
  let r = region;
  while (!isSheet(index, r)) {
    const owner = index.regions.get(r.id)?.owner;
    if (!owner) break;
    r = index.vertices.get(owner.id)!.region;
  }
  return r;
}

export function sheetOfVertex(index: DocIndex, id: Id): Region {
  const info = index.vertices.get(id);
  if (!info) throw new Error(`unknown vertex ${id}`);
  return sheetOfRegion(index, info.region);
}

export function stateLayout(index: DocIndex, id: Id): StateLayout {
  return index.doc.diagram?.states[id] ?? NO_LAYOUT;
}

/** Absolute origin of a region: the owner's top-left, or (0,0) for sheets. */
export function regionOrigin(index: DocIndex, region: Region): Point {
  if (isSheet(index, region)) return ZERO;
  const owner = index.regions.get(region.id)?.owner;
  if (!owner) return ZERO;
  const b = vertexBox(index, owner.id);
  return { x: b.x, y: b.y };
}

/** Absolute box of a vertex on its sheet. */
export function vertexBox(index: DocIndex, id: Id): Box {
  const info = index.vertices.get(id);
  if (!info) throw new Error(`unknown vertex ${id}`);
  const l = stateLayout(index, id);
  const o = regionOrigin(index, info.region);
  return { x: o.x + l.x, y: o.y + l.y, w: l.w, h: l.h };
}

/**
 * Space taken by the action block below the header (entry, exit, timer and internal transition lines): as tall as
 * its lines at the state's width, or the height stored for the state when that is smaller (diagram/action-block.ts).
 */
export function actionBlockHeight(index: DocIndex, s: State): number {
  return actionBlock(index, s).height;
}

export type SplitDir = "rows" | "cols";

/** A region as laid out inside its state. */
export interface RegionCell {
  region: Region;
  box: Box;
  /** Its stored size along the split it is an item of (`h` in rows, `w` in cols); undefined: it fills the rest. */
  stored: number | undefined;
}

/** A split as laid out: its items top-down (rows) or left to right (cols). */
export interface RegionSplit {
  dir: SplitDir;
  items: RegionItem[];
  box: Box;
  /** Its stored size along the split it is an item of; undefined for the root and for an item that fills the rest. */
  stored: number | undefined;
  /** The stored node; undefined for the root of a state without a stored split. */
  node: Split | undefined;
}

export type RegionItem = RegionCell | RegionSplit;

export const isRegionSplit = (item: RegionItem): item is RegionSplit => "items" in item;

/** The items of a stored split node, whichever direction it has. */
export function splitItems(node: Split): SplitItem[] {
  return "rows" in node ? node.rows : node.cols;
}

/**
 * The stored split of a state when it can be used: it names every region of the state exactly once and nothing else.
 * Otherwise undefined, and the regions are drawn stacked (the design rule check reports a split that is not used).
 */
export function usableSplit(index: DocIndex, s: State): Split | undefined {
  const split = index.doc.diagram?.states[s.id]?.split;
  const regions = s.regions ?? [];
  if (!split || regions.length === 0) return undefined;
  const want = new Set(regions.map((r) => r.id));
  const seen = new Set<Id>();
  const ok = (node: Split): boolean =>
    splitItems(node).every((item) => {
      if (typeof item !== "string") return ok(item);
      if (!want.has(item) || seen.has(item)) return false;
      seen.add(item);
      return true;
    });
  return ok(split) && seen.size === want.size ? split : undefined;
}

/**
 * A state's regions as laid out: the tree of its split (stacked top-down in document order without one), every item
 * with its absolute box. The regions start below the header and the action block; along a split each item takes its
 * stored size, and an item without one fills what is left. Undefined for a state without regions.
 */
export function regionTree(index: DocIndex, s: State): RegionSplit | undefined {
  const regions = s.regions ?? [];
  if (regions.length === 0) return undefined;
  const byId = new Map(regions.map((r) => [r.id, r]));
  const layouts = index.doc.diagram?.regions;
  const sb = vertexBox(index, s.id);
  const top = sb.y + HEADER_H + actionBlockHeight(index, s);
  const lay = (dir: SplitDir, items: SplitItem[], node: Split | undefined, box: Box, stored?: number): RegionSplit => {
    const rows = dir === "rows";
    let pos = rows ? box.y : box.x;
    const end = rows ? box.y + box.h : box.x + box.w;
    const out: RegionItem[] = items.map((item) => {
      const own =
        typeof item === "string" ? (rows ? layouts?.[item]?.h : layouts?.[item]?.w) : "rows" in item ? item.w : item.h;
      const size = own ?? Math.max(end - pos, 0);
      const b: Box = rows ? { x: box.x, y: pos, w: box.w, h: size } : { x: pos, y: box.y, w: size, h: box.h };
      pos += size;
      if (typeof item === "string") return { region: byId.get(item)!, box: b, stored: own };
      return "rows" in item ? lay("rows", item.rows, item, b, own) : lay("cols", item.cols, item, b, own);
    });
    return { dir, items: out, box, stored, node };
  };
  const area: Box = { x: sb.x, y: top, w: sb.w, h: Math.max(sb.y + sb.h - top, 0) };
  const split = usableSplit(index, s);
  if (!split)
    return lay(
      "rows",
      regions.map((r) => r.id),
      undefined,
      area,
    );
  return "rows" in split ? lay("rows", split.rows, split, area) : lay("cols", split.cols, split, area);
}

/** Every region cell of a laid-out split, in the tree's order (top-down, left to right, depth first). */
export function regionCells(tree: RegionSplit | undefined): RegionCell[] {
  if (!tree) return [];
  return tree.items.flatMap((item) => (isRegionSplit(item) ? regionCells(item) : [item]));
}

/** Absolute boxes of a state's regions, in document order (see regionTree). */
export function regionBoxes(index: DocIndex, s: State): { region: Region; box: Box }[] {
  const cells = new Map(regionCells(regionTree(index, s)).map((c) => [c.region.id, c]));
  return (s.regions ?? []).map((region) => ({ region, box: cells.get(region.id)!.box }));
}

/** The line between two neighbouring items of a split. */
export interface RegionDivider {
  /** The split it belongs to: item indexes from the root (empty: the root). */
  path: number[];
  /** It lies after item `k` of that split. */
  k: number;
  /** The axis it moves along: "y" for the horizontal line between rows, "x" for the vertical line between cols. */
  axis: "x" | "y";
  /** Its position on that axis. */
  at: number;
  /** Its extent on the other axis. */
  span: [number, number];
}

/** The dividers between a state's regions, outer splits first. */
export function regionDividers(index: DocIndex, s: State): RegionDivider[] {
  const out: RegionDivider[] = [];
  const visit = (node: RegionSplit, path: number[]): void => {
    const rows = node.dir === "rows";
    node.items.slice(0, -1).forEach((item, k) => {
      const b = item.box;
      out.push({
        path,
        k,
        axis: rows ? "y" : "x",
        at: rows ? b.y + b.h : b.x + b.w,
        span: rows ? [node.box.x, node.box.x + node.box.w] : [node.box.y, node.box.y + node.box.h],
      });
    });
    node.items.forEach((item, k) => {
      if (isRegionSplit(item)) visit(item, [...path, k]);
    });
  };
  const tree = regionTree(index, s);
  if (tree) visit(tree, []);
  return out;
}

/** Absolute origin used for a transition's `via` and `label` coordinates. */
export function edgeOrigin(index: DocIndex, transitionId: Id): Point {
  const t = index.transitions.get(transitionId);
  if (!t) throw new Error(`unknown transition ${transitionId}`);
  return regionOrigin(index, commonRegion(index, t.from, t.to));
}

/** Point on a vertex's outline where an edge attaches. */
export function attachPoint(index: DocIndex, vertexId: Id, end: EdgeEnd): Point {
  const b = vertexBox(index, vertexId);
  const kind = index.vertices.get(vertexId)?.vertex.kind;
  // Round pseudo states always attach at the middle of the side.
  const centred =
    kind === "initial" ||
    kind === "final" ||
    kind === "shallow-history" ||
    kind === "deep-history" ||
    kind === "terminate";
  const oy = centred ? b.h / 2 : Math.min(end.offset, b.h);
  const ox = centred ? b.w / 2 : Math.min(end.offset, b.w);
  switch (end.side) {
    case "left":
      return { x: b.x, y: b.y + oy };
    case "right":
      return { x: b.x + b.w, y: b.y + oy };
    case "top":
      return { x: b.x + ox, y: b.y };
    case "bottom":
      return { x: b.x + ox, y: b.y + b.h };
  }
}

export interface EdgeGeometry {
  points: Point[];
  label: (Point & { w: number }) | undefined;
}

/** How an S route's ends and movable segment were resolved (for the editor's handles). */
export interface SRouteInfo {
  from: EdgeEnd;
  to: EdgeEnd;
  /** True for an end the file pins; false for one chosen automatically. */
  fromPinned: boolean;
  toPinned: boolean;
  /** Movable segment: axis and absolute position, or undefined (straight or L). */
  jog: { axis: JogAxis; value: number } | undefined;
  /** Absolute point that the stored label is relative to. */
  labelAnchor: Point;
}

/** Gap between the default jogs of parallel S routes (same two vertices). */
const PARALLEL_GAP = 14;

interface ResolvedEnds {
  from: EdgeEnd;
  to: EdgeEnd;
  fromPinned: boolean;
  toPinned: boolean;
  stagger: number;
  lane: number;
  /**
   * A straight route of a there-and-back pair between facing sides: its default label goes to the far side of its
   * line ("below" a horizontal line, "left" of a vertical one), so the pair's labels do not meet between the lines.
   */
  labelSide?: "below" | "left";
}

const OPPOSITE: Readonly<Record<Side, Side>> = { left: "right", right: "left", top: "bottom", bottom: "top" };

/**
 * Which end of a transition encloses the other: "from" for a transition from a composite state into its own contents
 * (`On -> On/Dimming`), "to" for one from inside a state to that state, else undefined.
 */
function enclosingEnd(index: DocIndex, t: Transition): "from" | "to" | undefined {
  if (t.from === t.to) return undefined;
  if (ancestors(index, t.to).some((s) => s.id === t.from)) return "from";
  if (ancestors(index, t.from).some((s) => s.id === t.to)) return "to";
  return undefined;
}

/**
 * The side a route between a composite state and a vertex inside it uses on both, so that the line runs inside the
 * composite, straight across the gap between the two borders: of the composite's sides whose stretch of that gap (as
 * wide as the inner vertex) is clear of the other vertices drawn inside, the nearest; the top last, since the line
 * would cross the composite's name. With no side clear, the nearest.
 */
function nestedSide(index: DocIndex, outerId: Id, innerId: Id): Side {
  const outer = vertexBox(index, outerId),
    inner = vertexBox(index, innerId);
  const sheet = sheetOfVertex(index, outerId);
  const between = new Set(ancestors(index, innerId).map((s) => s.id));
  const others: Box[] = [];
  for (const [id] of index.vertices)
    if (id !== innerId && !between.has(id) && sheetOfVertex(index, id) === sheet)
      if (ancestors(index, id).some((s) => s.id === outerId)) others.push(vertexBox(index, id));
  const corridor = (side: Side): Box => {
    switch (side) {
      case "right":
        return { x: inner.x + inner.w, y: inner.y, w: outer.x + outer.w - (inner.x + inner.w), h: inner.h };
      case "left":
        return { x: outer.x, y: inner.y, w: inner.x - outer.x, h: inner.h };
      case "bottom":
        return { x: inner.x, y: inner.y + inner.h, w: inner.w, h: outer.y + outer.h - (inner.y + inner.h) };
      case "top":
        return { x: inner.x, y: outer.y, w: inner.w, h: inner.y - outer.y };
    }
  };
  const overlaps = (a: Box, b: Box): boolean =>
    a.x < b.x + b.w && b.x < a.x + a.w && a.y < b.y + b.h && b.y < a.y + a.h;
  const gaps: [Side, number][] = (["right", "left", "bottom", "top"] as const).map((side) => {
    const c = corridor(side);
    const gap = side === "left" || side === "right" ? c.w : c.h;
    const blocked = others.some((o) => overlaps(o, c));
    return [side, gap + (blocked ? 1e6 : 0) + (side === "top" ? 1e4 : 0)];
  });
  return gaps.reduce((best, g) => (g[1] < best[1] ? g : best))[0];
}

const resolvedCache = new WeakMap<DocIndex, Map<Id, ResolvedEnds>>();

/**
 * Sides and offsets of every S route's ends. Automatic ends on the same side of
 * a vertex are spread evenly along it, ordered by where their other end lies
 * (so they do not cross); parallel routes get staggered default jogs.
 */
function resolveSEnds(index: DocIndex): Map<Id, ResolvedEnds> {
  const cached = resolvedCache.get(index);
  if (cached) return cached;
  const out = new Map<Id, ResolvedEnds>();
  const layouts = index.doc.diagram?.transitions ?? {};
  type Pending = { id: Id; end: "from" | "to"; vertex: Id; side: Side; other: Point; order: number };
  const pending: Pending[] = [];
  const pairs = new Map<string, Id[]>();
  const selfLoops = new Map<Id, number>();
  index.doc.machine.transitions.forEach((t, order) => {
    const e = layouts[t.id];
    if (e?.route !== "s" || !index.vertices.has(t.from) || !index.vertices.has(t.to)) return;
    const a = vertexBox(index, t.from),
      b = vertexBox(index, t.to);
    let sf: Side, st: Side;
    if (e.from && e.to) [sf, st] = [e.from.side, e.to.side];
    else if (e.from)
      [sf, st] = [
        e.from.side,
        sideTowards(b, attachPoint(index, t.from, e.from), e.from.side === "left" || e.from.side === "right"),
      ];
    else if (e.to)
      [sf, st] = [
        sideTowards(a, attachPoint(index, t.to, e.to), e.to.side === "left" || e.to.side === "right"),
        e.to.side,
      ];
    else if (t.from === t.to) {
      // a self-transition loops around the top-right corner: out of the right side near the top, into the top near the right
      const loops = (selfLoops.get(t.from) ?? 0) + 1;
      selfLoops.set(t.from, loops);
      const k = loops - 1;
      out.set(t.id, {
        from: { side: "right", offset: Math.min(2 * GRID + GRID * k, a.h / 2) },
        to: { side: "top", offset: Math.max(a.w - 2 * GRID - GRID * k, a.w / 2) },
        fromPinned: false,
        toPinned: false,
        stagger: 0,
        lane: 0,
      });
      return;
    } else if (enclosingEnd(index, t)) {
      const outer = enclosingEnd(index, t) === "from";
      sf = st = nestedSide(index, outer ? t.from : t.to, outer ? t.to : t.from);
    } else [sf, st] = autoSides(a, b);
    const centre = (x: Box): Point => ({ x: x.x + x.w / 2, y: x.y + x.h / 2 });
    out.set(t.id, {
      from: e.from ?? { side: sf, offset: 0 },
      to: e.to ?? { side: st, offset: 0 },
      fromPinned: !!e.from,
      toPinned: !!e.to,
      stagger: 0,
      lane: 0,
    });
    if (!e.from)
      pending.push({
        id: t.id,
        end: "from",
        vertex: t.from,
        side: sf,
        other: e.to ? attachPoint(index, t.to, e.to) : centre(b),
        order: 2 * order,
      });
    if (!e.to)
      pending.push({
        id: t.id,
        end: "to",
        vertex: t.to,
        side: st,
        other: e.from ? attachPoint(index, t.from, e.from) : centre(a),
        order: 2 * order + 1,
      });
    const key = [t.from, t.to].sort().join(" ");
    pairs.set(key, [...(pairs.get(key) ?? []), t.id]);
  });
  const groups = new Map<string, Pending[]>();
  const exactOffsets = new Map<string, number>();
  for (const p of pending) groups.set(`${p.vertex} ${p.side}`, [...(groups.get(`${p.vertex} ${p.side}`) ?? []), p]);
  const pinned = pinnedEnds(index);
  straightenFacing(index, groups, out, pinned);
  for (const list of groups.values()) {
    const box = vertexBox(index, list[0]!.vertex);
    const side = list[0]!.side;
    const along = (pt: Point): number => (side === "left" || side === "right" ? pt.y : pt.x);
    list.sort((u, v) => along(u.other) - along(v.other) || u.order - v.order);
    const len = sideLength(box, side);
    const start = side === "left" || side === "right" ? box.y : box.x;
    // evenly spread, each on the grid line nearest to its place when those stay distinct and off the corners
    const exact = list.map((_, i) => Math.round((len * (i + 1)) / (list.length + 1)));
    const snapped = exact.map((o) => Math.round((start + o) / GRID) * GRID - start);
    const useGrid = snapped.every((o, i) => o > 0 && o < len && (i === 0 || o > snapped[i - 1]!));
    list.forEach((p, i) => {
      const r = out.get(p.id)!;
      r[p.end] = { side, offset: (useGrid ? snapped : exact)[i]! };
      exactOffsets.set(`${p.id} ${p.end}`, exact[i]!);
    });
  }
  alignLoneEnds(index, pending, out, pinned);
  alignNested(index, out, pinned);
  // Snapping can put both ends of a U (same side) level with each other, which folds the route back on itself: such
  // routes keep their exact automatic offsets. A route into a composite's own contents is no U: level is straight.
  for (const [id, r] of out) {
    if (r.from.side !== r.to.side || (r.fromPinned && r.toPinned)) continue;
    const t = index.transitions.get(id)!;
    if (enclosingEnd(index, t)) continue;
    const along = (v: Id, end: EdgeEnd): number => {
      const pt = attachPoint(index, v, end);
      return end.side === "left" || end.side === "right" ? pt.y : pt.x;
    };
    if (Math.abs(along(t.from, r.from) - along(t.to, r.to)) > 0.5) continue;
    for (const end of ["from", "to"] as const) {
      const exact = exactOffsets.get(`${id} ${end}`);
      if (exact !== undefined) r[end] = { side: r[end].side, offset: exact };
    }
  }
  for (const ids of pairs.values()) {
    if (ids.length < 2) continue;
    ids.forEach((id, k) => {
      const r = out.get(id)!;
      r.stagger = (k - (ids.length - 1) / 2) * PARALLEL_GAP;
      r.lane = k * PARALLEL_GAP;
    });
  }
  resolvedCache.set(index, out);
  return out;
}

/**
 * Where the ends stored in the file (pinned S ends and every free route's ends) attach, per vertex and side: the
 * coordinate along the side.
 */
function pinnedEnds(index: DocIndex): Map<string, number[]> {
  const out = new Map<string, number[]>();
  const layouts = index.doc.diagram?.transitions ?? {};
  for (const t of index.doc.machine.transitions) {
    const e = layouts[t.id];
    if (!e || !index.vertices.has(t.from) || !index.vertices.has(t.to)) continue;
    for (const [vertex, end] of [
      [t.from, e.from],
      [t.to, e.to],
    ] as const) {
      if (!end) continue;
      const pt = attachPoint(index, vertex, end);
      const key = `${vertex} ${end.side}`;
      out.set(key, [...(out.get(key) ?? []), end.side === "left" || end.side === "right" ? pt.y : pt.x]);
    }
  }
  return out;
}

/** True when an automatic end at `along` would land on (within a grid step of) an end the file pins there. */
function nearPinned(pinned: Map<string, number[]>, vertex: Id, side: Side, along: number): boolean {
  return (pinned.get(`${vertex} ${side}`) ?? []).some((v) => Math.abs(v - along) < GRID);
}

/**
 * Two facing sides whose automatic ends all belong to routes between those two vertices (any number of them, there
 * and back) get their ends spread over the stretch where the sides overlap, the same place on both, so every route
 * runs straight. Each side spread on its own would put the ends at different heights and every route would jog. The
 * groups done here are removed from `groups`; the rest are spread as before. Not done when the lines would not leave
 * room for the default labels between them (only the outer routes' labels go outside), when an end would land on an
 * end the file pins, or when the two vertices are drawn on different sheets.
 */
function straightenFacing(
  index: DocIndex,
  groups: Map<string, { id: Id; end: "from" | "to"; vertex: Id; side: Side; order: number }[]>,
  out: Map<Id, ResolvedEnds>,
  pinned: Map<string, number[]>,
): void {
  type P = { id: Id; end: "from" | "to"; vertex: Id; side: Side; order: number };
  const done = new Set<string>();
  const ends = new Map<string, P>();
  for (const list of groups.values()) for (const p of list) ends.set(`${p.id} ${p.end}`, p);
  for (const [key, list] of groups) {
    if (done.has(key)) continue;
    const partners = list.map((p) => ends.get(`${p.id} ${p.end === "from" ? "to" : "from"}`));
    const first = partners[0];
    if (!first || partners.some((q) => !q || q.vertex !== first.vertex || q.side !== first.side)) continue;
    const otherKey = `${first.vertex} ${first.side}`;
    if (first.side !== OPPOSITE[list[0]!.side] || first.vertex === list[0]!.vertex) continue;
    if ((groups.get(otherKey)?.length ?? 0) !== list.length) continue;
    if (sheetOfVertex(index, list[0]!.vertex) !== sheetOfVertex(index, first.vertex)) continue;
    const a = vertexBox(index, list[0]!.vertex),
      b = vertexBox(index, first.vertex);
    const across = list[0]!.side === "left" || list[0]!.side === "right";
    const lo = across ? Math.max(a.y, b.y) : Math.max(a.x, b.x);
    const hi = across ? Math.min(a.y + a.h, b.y + b.h) : Math.min(a.x + a.w, b.x + b.w);
    const n = list.length;
    if (hi - lo < (n + 1) * GRID) continue;
    // on the grid when the places stay distinct and inside the overlap; in transition order, so pairs do not cross
    const exact = list.map((_, i) => lo + ((hi - lo) * (i + 1)) / (n + 1));
    const snapped = exact.map((v) => Math.round(v / GRID) * GRID);
    const at = snapped.every((v, i) => v > lo && v < hi && (i === 0 || v > snapped[i - 1]!)) ? snapped : exact;
    const sorted = [...list].sort((u, v) => u.order - v.order);
    if (n >= 3 && !labelsFit(index, sorted, at, across, across ? Math.abs(gapAcross(a, b, "x")) : 0)) continue;
    const blocked = sorted.some((p, i) => {
      const q = ends.get(`${p.id} ${p.end === "from" ? "to" : "from"}`)!;
      return nearPinned(pinned, p.vertex, p.side, at[i]!) || nearPinned(pinned, q.vertex, q.side, at[i]!);
    });
    if (blocked) continue;
    sorted.forEach((p, i) => {
      const q = ends.get(`${p.id} ${p.end === "from" ? "to" : "from"}`)!;
      const r = out.get(p.id)!;
      const offsetIn = (box: Box): number => at[i]! - (across ? box.y : box.x);
      r[p.end] = { side: p.side, offset: offsetIn(p.vertex === list[0]!.vertex ? a : b) };
      r[q.end] = { side: q.side, offset: offsetIn(q.vertex === list[0]!.vertex ? a : b) };
      if (n >= 2 && across && i === n - 1) r.labelSide = "below";
      if (n >= 2 && !across && i === 0) r.labelSide = "left";
    });
    done.add(key);
    done.add(otherKey);
  }
  for (const key of done) groups.delete(key);
}

/** Space between two boxes along one axis (negative when their extents overlap). */
function gapAcross(a: Box, b: Box, axis: "x" | "y"): number {
  return axis === "x"
    ? Math.max(a.x, b.x) - Math.min(a.x + a.w, b.x + b.w)
    : Math.max(a.y, b.y) - Math.min(a.y + a.h, b.y + b.h);
}

/**
 * Whether straight lines at `at` (ascending, one per route in `sorted`) leave room for the routes' default labels
 * (placedLabel): of horizontal lines the inner ones carry their label above, which must not reach the line above; of
 * vertical lines the inner ones carry it on the right, which must stay a grid step clear of the line to the right.
 * A label stored in the file is the author's choice and is not measured.
 */
function labelsFit(
  index: DocIndex,
  sorted: readonly { id: Id }[],
  at: readonly number[],
  horizontal: boolean,
  length: number,
): boolean {
  const text = (id: Id, wrap: number): Box | undefined => {
    const t = index.transitions.get(id)!;
    if (index.doc.diagram?.transitions[id]?.label || !transitionLabel(index, t)) return undefined;
    return layoutTransitionLabel(index, t, { x: 0, y: 0, w: wrap }, estimateLabelWidth).box;
  };
  for (let i = 1; i + 1 < sorted.length; i++) {
    if (horizontal) {
      const box = text(sorted[i]!.id, Math.max(120, Math.round(length - 16)));
      if (box && at[i]! - at[i - 1]! < box.h) return false;
    } else {
      const box = text(sorted[i]!.id, 160);
      if (box && at[i + 1]! - at[i]! < box.w + 2 * GRID) return false;
    }
  }
  return true;
}

/**
 * An automatic end alone on its side moves level with the other end of its route when the two sides face each other
 * and that point lies on its side (a grid step clear of the corners and of the ends the file pins there): the route
 * then runs straight instead of stepping between the spread ends of a busy side and the middle of a quiet one. Not
 * for a route whose ends are drawn on different sheets.
 */
function alignLoneEnds(
  index: DocIndex,
  pending: readonly { id: Id; end: "from" | "to"; vertex: Id; side: Side }[],
  out: Map<Id, ResolvedEnds>,
  pinned: Map<string, number[]>,
): void {
  const count = new Map<string, number>();
  for (const p of pending) count.set(`${p.vertex} ${p.side}`, (count.get(`${p.vertex} ${p.side}`) ?? 0) + 1);
  for (const p of pending) {
    if (count.get(`${p.vertex} ${p.side}`) !== 1) continue;
    const r = out.get(p.id)!;
    const t = index.transitions.get(p.id)!;
    const otherEnd = p.end === "from" ? "to" : "from";
    const other = r[otherEnd];
    if (other.side !== OPPOSITE[p.side] || t.from === t.to) continue;
    if (sheetOfVertex(index, t.from) !== sheetOfVertex(index, t.to)) continue;
    const across = p.side === "left" || p.side === "right";
    const target = attachPoint(index, otherEnd === "from" ? t.from : t.to, other);
    const box = vertexBox(index, p.vertex);
    const along = across ? target.y : target.x;
    const offset = along - (across ? box.y : box.x);
    if (offset < GRID || offset > sideLength(box, p.side) - GRID || nearPinned(pinned, p.vertex, p.side, along))
      continue;
    r[p.end] = { side: p.side, offset };
  }
}

/**
 * A route between a composite state and a vertex inside it, with both ends on the same side, runs straight across the
 * gap between the two borders: the composite's automatic end moves level with the inner end (when that point lies on
 * the composite's side, a grid step clear of its corners and of the ends the file pins there).
 */
function alignNested(index: DocIndex, out: Map<Id, ResolvedEnds>, pinned: Map<string, number[]>): void {
  for (const [id, r] of out) {
    const t = index.transitions.get(id)!;
    const enclosing = enclosingEnd(index, t);
    if (!enclosing || r.from.side !== r.to.side) continue;
    const outerEnd = enclosing,
      innerEnd = enclosing === "from" ? "to" : "from";
    if (outerEnd === "from" ? r.fromPinned : r.toPinned) continue;
    const outer = outerEnd === "from" ? t.from : t.to;
    const inner = innerEnd === "from" ? t.from : t.to;
    const side = r[outerEnd].side;
    const across = side === "left" || side === "right";
    const target = attachPoint(index, inner, r[innerEnd]);
    const box = vertexBox(index, outer);
    const along = across ? target.y : target.x;
    const offset = along - (across ? box.y : box.x);
    if (offset < GRID || offset > sideLength(box, side) - GRID || nearPinned(pinned, outer, side, along)) continue;
    r[outerEnd] = { side, offset };
  }
}

/**
 * The direction an S route leaves or enters a vertex by, for sRoute: the side's outward direction, turned inward for
 * the end on a composite state whose contents the route runs into.
 */
function travelSides(index: DocIndex, t: Transition, r: ResolvedEnds): [Side, Side] {
  const enclosing = enclosingEnd(index, t);
  return [
    enclosing === "from" ? OPPOSITE[r.from.side] : r.from.side,
    enclosing === "to" ? OPPOSITE[r.to.side] : r.to.side,
  ];
}

/** Absolute polyline and label of an S route, plus how it was resolved. */
function sGeometry(index: DocIndex, transitionId: Id): (EdgeGeometry & { info: SRouteInfo }) | undefined {
  const t = index.transitions.get(transitionId);
  const e = index.doc.diagram?.transitions[transitionId];
  const r = resolveSEnds(index).get(transitionId);
  if (!t || e?.route !== "s" || !r) return undefined;
  const o = edgeOrigin(index, transitionId);
  const p = attachPoint(index, t.from, r.from),
    q = attachPoint(index, t.to, r.to);
  const jog = e.jog ? ("x" in e.jog ? { x: e.jog.x + o.x } : { y: e.jog.y + o.y }) : undefined;
  const [sp, sq] = travelSides(index, t, r);
  const route = sRoute(p, sp, q, sq, jog, r.stagger, r.lane);
  const anchor = labelAnchor(route.points).anchor;
  const rel: LabelLayout = e.label ?? placedLabel(index, t, route.points, r.labelSide);
  return {
    points: route.points,
    label: { x: anchor.x + rel.x, y: anchor.y + rel.y, w: rel.w },
    info: {
      from: r.from,
      to: r.to,
      fromPinned: r.fromPinned,
      toPinned: r.toPinned,
      jog: route.jog,
      labelAnchor: anchor,
    },
  };
}

/**
 * The default label of an S route (route.ts's defaultLabel), kept off its own line: a label above a horizontal line
 * that wraps is lifted by its extra lines (its last line would cross the line otherwise), and the far member of a
 * straight pair goes below its line, or left of it (lines measured with the estimated font, plus a margin).
 */
function placedLabel(index: DocIndex, t: Transition, points: Point[], side: "below" | "left" | undefined): LabelLayout {
  const rel = defaultLabel(points);
  const { horizontal } = labelAnchor(points);
  const text = layoutTransitionLabel(index, t, { x: 0, y: 0, w: rel.w }, estimateLabelWidth).box;
  if (horizontal) {
    if (side === "below") return { ...rel, y: -22 };
    const lines = Math.round(text.h / LABEL_LINE_H);
    return lines > 1 ? { ...rel, y: rel.y - LABEL_LINE_H * (lines - 1) } : rel;
  }
  if (side === "left") return { ...rel, x: -(text.w + 2 * GRID) };
  return rel;
}

/** Resolved ends and movable segment of an S route; undefined for free routes. */
export function routeInfo(index: DocIndex, transitionId: Id): SRouteInfo | undefined {
  return sGeometry(index, transitionId)?.info;
}

/** Absolute polyline (start, bends..., end) and label position of a transition, free or S. */
export function edgeGeometry(index: DocIndex, transitionId: Id): EdgeGeometry | undefined {
  const t = index.transitions.get(transitionId);
  const e = index.doc.diagram?.transitions[transitionId];
  if (!t || !e || !index.vertices.has(t.from) || !index.vertices.has(t.to)) return undefined;
  if (e.route === "s") {
    const g = sGeometry(index, transitionId);
    return g && { points: g.points, label: g.label };
  }
  const o = edgeOrigin(index, transitionId);
  const points = [
    attachPoint(index, t.from, e.from),
    ...(e.via ?? []).map(([x, y]) => ({ x: o.x + x, y: o.y + y })),
    attachPoint(index, t.to, e.to),
  ];
  const label = e.label ? { x: o.x + e.label.x, y: o.y + e.label.y, w: e.label.w } : undefined;
  return { points, label };
}

/** Distance from point p to segment a-b. */
export function segmentDistance(p: Point, a: Point, b: Point): number {
  const dx = b.x - a.x,
    dy = b.y - a.y;
  const len2 = dx * dx + dy * dy;
  const t = len2 > 0 ? Math.min(Math.max(((p.x - a.x) * dx + (p.y - a.y) * dy) / len2, 0), 1) : 0;
  return Math.hypot(p.x - (a.x + t * dx), p.y - (a.y + t * dy));
}
