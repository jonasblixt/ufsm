// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Jonas Blixt <jonas@blxt.se>

/**
 * What the layout edits share about a state's split (the tree its regions are arranged in, diagram/geometry.ts
 * regionTree): how far an edge of an item can move, which stored sizes change when it does, and where a size is
 * stored. An item's size along its split belongs to that split: a region's is in `diagram.regions`, a nested split's
 * on its node.
 *
 * When an edge of an item moves, the items inside it that reach that edge take the difference: in a split along the
 * edge's axis the first or the last item, in a split across it every item. Contents never move with an edge.
 */
import {
  isOffPage,
  isRegionSplit,
  regionTree,
  splitItems,
  usableSplit,
  vertexBox,
  type Box,
  type RegionCell,
  type RegionItem,
  type RegionSplit,
  type SplitDir,
} from "../diagram/geometry";
import type { Id, Split, SplitItem, State, UfsmDocument } from "../format/model";
import type { DocIndex } from "../model/doc-index";

/** Smallest height or width of a region inside its state. */
export const MIN_BAND = 40;

export type Edge = "left" | "top" | "right" | "bottom";

export const edgeAxis = (e: Edge): "x" | "y" => (e === "left" || e === "right" ? "x" : "y");
export const isNearEdge = (e: Edge): boolean => e === "left" || e === "top";
/** The axis a split lays its items along. */
export const splitAxis = (dir: SplitDir): "x" | "y" => (dir === "rows" ? "y" : "x");
/** The edge of an item that the next item of a split of direction `dir` touches. */
export const farEdge = (dir: SplitDir): Edge => (dir === "rows" ? "bottom" : "right");
export const nearEdge = (dir: SplitDir): Edge => (dir === "rows" ? "top" : "left");

/** A box's extent along an axis. */
export const extent = (b: Box, axis: "x" | "y"): number => (axis === "x" ? b.w : b.h);

/** Boxes of the vertices drawn inside a region cell (none for an off-page region). */
export function cellContents(index: DocIndex, cell: RegionCell): Box[] {
  if (isOffPage(index, cell.region.id)) return [];
  return cell.region.states.map((v) => vertexBox(index, v.id));
}

/**
 * How far edge `e` of an item can move inwards: every region that reaches the edge keeps its contents and MIN_BAND.
 * An absolute position (a lowest value for the right and bottom edges, a highest for the left and top ones).
 */
export function edgeLimit(index: DocIndex, item: RegionItem, e: Edge): number {
  const near = isNearEdge(e);
  if (!isRegionSplit(item)) {
    const b = item.box;
    const c = cellContents(index, item);
    switch (e) {
      case "left":
        return Math.min(b.x + b.w - MIN_BAND, ...c.map((x) => x.x));
      case "top":
        return Math.min(b.y + b.h - MIN_BAND, ...c.map((x) => x.y));
      case "right":
        return Math.max(b.x + MIN_BAND, ...c.map((x) => x.x + x.w));
      case "bottom":
        return Math.max(b.y + MIN_BAND, ...c.map((x) => x.y + x.h));
    }
  }
  if (splitAxis(item.dir) === edgeAxis(e)) return edgeLimit(index, item.items[near ? 0 : item.items.length - 1]!, e);
  const limits = item.items.map((x) => edgeLimit(index, x, e));
  return near ? Math.min(...limits) : Math.max(...limits);
}

/** Store the size of `item` along its split, whose direction is `dir`. */
export function setStored(doc: UfsmDocument, dir: SplitDir, item: RegionItem, value: number): void {
  if (!isRegionSplit(item)) storeSize(doc, dir, item.region.id, value);
  else if (item.node) storeSize(doc, dir, item.node, value);
}

const sizeKey = (dir: SplitDir): "h" | "w" => (dir === "rows" ? "h" : "w");

/** The stored size of a split's item (as the file has it: a region id or a nested split), `dir` being the split's. */
export function storedSize(doc: UfsmDocument, dir: SplitDir, item: SplitItem): number | undefined {
  if (typeof item === "string") return doc.diagram?.regions[item]?.[sizeKey(dir)];
  return (item as { w?: number; h?: number })[sizeKey(dir)];
}

/** Store the size of a split's item, or with undefined remove it (the item then fills the rest). */
export function storeSize(doc: UfsmDocument, dir: SplitDir, item: SplitItem, value: number | undefined): void {
  const key = sizeKey(dir);
  if (typeof item !== "string") {
    if (value === undefined) delete (item as { w?: number; h?: number })[key];
    else (item as { w?: number; h?: number })[key] = value;
    return;
  }
  const regions = doc.diagram!.regions;
  if (value !== undefined) (regions[item] ??= {})[key] = value;
  else if (regions[item]) {
    delete regions[item][key];
    if (Object.keys(regions[item]).length === 0) delete regions[item];
  }
}

/**
 * Edge `e` of a split's item moves by `d` (positive: right or down): change the sizes stored inside the item. The
 * item's own size is its split's business.
 */
export function absorbItem(doc: UfsmDocument, item: SplitItem, e: Edge, d: number): void {
  if (d === 0 || typeof item === "string") return;
  const dir: SplitDir = "rows" in item ? "rows" : "cols";
  const items = splitItems(item);
  if (splitAxis(dir) !== edgeAxis(e)) {
    for (const x of items) absorbItem(doc, x, e, d);
    return;
  }
  const near = isNearEdge(e);
  const x = items[near ? 0 : items.length - 1];
  if (x === undefined) return;
  const have = storedSize(doc, dir, x);
  if (have !== undefined) storeSize(doc, dir, x, Math.max(have + (near ? -d : d), 0));
  absorbItem(doc, x, e, d);
}

/** A laid-out item as the file has it; the root of a state without a stored split as the rows it stands for. */
function rawItem(item: RegionItem): SplitItem {
  if (!isRegionSplit(item)) return item.region.id;
  return item.node ?? { rows: item.items.map((x) => rawItem(x) as Id) };
}

/**
 * Edge `e` of a laid-out item moves to absolute position `pos`: the items inside it that reach that edge and have a
 * stored size get the size that ends there. The item's own size is its split's business. `doc` must be the document
 * the item was laid out from.
 */
export function reachEdge(doc: UfsmDocument, item: RegionItem, e: Edge, pos: number): void {
  if (!isRegionSplit(item)) return;
  const axis = edgeAxis(e);
  if (splitAxis(item.dir) !== axis) {
    for (const x of item.items) reachEdge(doc, x, e, pos);
    return;
  }
  const near = isNearEdge(e);
  const x = item.items[near ? 0 : item.items.length - 1]!;
  if (x.stored !== undefined) {
    const size = near ? x.box[axis] + extent(x.box, axis) - pos : pos - x.box[axis];
    setStored(doc, item.dir, x, Math.max(size, 0));
  }
  reachEdge(doc, x, e, pos);
}

/**
 * Edge `e` of a laid-out item moves by `d` (see absorbItem). `doc` must be the document the item was laid out from.
 */
export function absorbInside(doc: UfsmDocument, item: RegionItem, e: Edge, d: number): void {
  absorbItem(doc, rawItem(item), e, d);
}

/**
 * Remove the regions `gone` from a laid-out split. Returns what is left of its items, as the file has them, with the
 * stored sizes and nested splits changed in place: what follows a removed item moves up to its place and the last
 * item left takes the room; a nested split left with one item is replaced by that item.
 */
export function pruneSplit(doc: UfsmDocument, split: RegionSplit, gone: ReadonlySet<Id>): SplitItem[] {
  const dir = split.dir,
    axis = splitAxis(dir);
  const out: SplitItem[] = [];
  let freed = 0;
  for (const item of split.items) {
    if (!isRegionSplit(item)) {
      if (gone.has(item.region.id)) freed += extent(item.box, axis);
      else out.push(item.region.id);
      continue;
    }
    const sub = pruneSplit(doc, item, gone);
    const only = sub.length === 1 ? sub[0]! : undefined;
    if (sub.length === 0) freed += extent(item.box, axis);
    else if (typeof only === "string") {
      // a region alone takes the split's place and its size here
      storeSize(doc, item.dir, only, undefined);
      storeSize(doc, dir, only, item.node ? storedSize(doc, dir, item.node) : undefined);
      out.push(only);
    } else if (only) {
      // one split of this direction: its items join this split, the last one taking what is left of the size
      const its = splitItems(only);
      const size = item.node ? storedSize(doc, dir, item.node) : undefined;
      const last = its[its.length - 1]!;
      if (size !== undefined && storedSize(doc, dir, last) === undefined) {
        const others = its.slice(0, -1).reduce((sum, x) => sum + (storedSize(doc, dir, x) ?? 0), 0);
        storeSize(doc, dir, last, Math.max(size - others, 0));
      }
      out.push(...its);
    } else {
      splitItems(item.node!).splice(0, Infinity, ...sub);
      out.push(item.node!);
    }
  }
  const last = out[out.length - 1];
  if (freed > 0 && last !== undefined) {
    // the last item left fills the rest when the split's last item went, else it grows by what was freed
    const left = (x: RegionItem): boolean => (isRegionSplit(x) ? x.items.some(left) : !gone.has(x.region.id));
    const have = storedSize(doc, dir, last);
    if (!left(split.items[split.items.length - 1]!)) storeSize(doc, dir, last, undefined);
    else if (have !== undefined) storeSize(doc, dir, last, have + freed);
    absorbItem(doc, last, farEdge(dir), freed);
  }
  return out;
}

/** The items from the root down to the cell of region `regionId` (the root first), or undefined. */
export function cellChain(tree: RegionSplit | undefined, regionId: Id): RegionItem[] | undefined {
  if (!tree) return undefined;
  for (const item of tree.items) {
    if (!isRegionSplit(item)) {
      if (item.region.id === regionId) return [tree, item];
      continue;
    }
    const below = cellChain(item, regionId);
    if (below) return [tree, ...below];
  }
  return undefined;
}

/** The split at `path` (item indexes from the root), or undefined. */
export function splitAt(tree: RegionSplit | undefined, path: readonly number[]): RegionSplit | undefined {
  let node = tree;
  for (const k of path) {
    const next = node?.items[k];
    if (!next || !isRegionSplit(next)) return undefined;
    node = next;
  }
  return node;
}

/**
 * The stored split of a state, created when it has none (or one that cannot be used): rows of its regions in
 * document order, which is what is drawn without one. For edits that change the arrangement; call tidySplit after.
 */
export function ownSplit(doc: UfsmDocument, index: DocIndex, s: State): Split {
  const have = usableSplit(index, s);
  if (have) return have;
  const l = doc.diagram!.states[s.id]!;
  l.split = { rows: (s.regions ?? []).map((r) => r.id) };
  return l.split;
}

/** Remove a state's stored split when it says what is drawn without one, or when the state has no regions. */
export function tidySplit(doc: UfsmDocument, s: State): void {
  const l = doc.diagram?.states[s.id];
  if (!l?.split) return;
  const regions = s.regions ?? [];
  const items: SplitItem[] = splitItems(l.split);
  const plain = "rows" in l.split && items.length === regions.length && items.every((x, i) => x === regions[i]!.id);
  if (plain || regions.length === 0) delete l.split;
}

export { regionTree };
