// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Jonas Blixt <jonas@blxt.se>

/**
 * Making room: a region gets wider or taller and what lies after it inside its state moves on, and the states around
 * a region grow so a box fits inside it, the way a user would drag the dividers and the edges of each enclosing state
 * outwards. Used where something is placed without a drag (adding a region, the agent commands); a drag in the editor
 * keeps the limits of edit/layout.ts instead.
 */
import type { Id, State, UfsmDocument } from "../format/model";
import { GRID } from "../format/model";
import { indexV1, type DocIndex } from "../model/doc-index";
import {
  isOffPage,
  isSheet,
  regionBoxes,
  regionTree,
  stateLayout,
  vertexBox,
  type Box,
  type RegionSplit,
} from "../diagram/geometry";
import { diagramOf, followTransitions, shiftRegionAnnotations } from "./layout";
import { MIN_BAND, absorbInside, cellChain, edgeLimit, extent, farEdge, setStored, splitAxis } from "./split-tree";
import { annotationBounds, annotationIds, annotationLayoutOf } from "./annotations";

/** Room kept between a region's edge and the contents that made it grow. */
export const FIT_PAD = 40;

const up = (v: number): number => Math.ceil(v / GRID) * GRID;

/**
 * Grow the states enclosing region `regionId` (and theirs, up to the sheet) so the absolute box `box` fits inside
 * the region with `pad` to spare on the right and below. Regions grow to the right and downwards only; contents keep
 * their absolute positions, what lies after a grown region inside its state moves on with its contents. A box left of
 * or above the region is not handled (place it inside first). A region on a sheet of its own needs no room.
 */
export function growToFit(doc: UfsmDocument, regionId: Id, box: Box, pad = FIT_PAD): void {
  let index = indexV1(doc);
  let region = index.regions.get(regionId)?.region;
  let need = { ...box };
  while (region && !isSheet(index, region)) {
    const owner = index.regions.get(region.id)!.owner!;
    const band = regionBoxes(index, owner).find((b) => b.region.id === region!.id)!.box;
    const right = Math.max(0, up(need.x + need.w + pad) - (band.x + band.w));
    const down = Math.max(0, up(need.y + need.h + pad - (band.y + band.h)));
    if (right === 0 && down === 0) break;
    if (right > 0) growRegion(doc, region.id, "x", right);
    if (down > 0) growRegion(doc, region.id, "y", down);
    index = indexV1(doc);
    need = vertexBox(index, owner.id);
    region = index.vertices.get(owner.id)!.region;
  }
}

/** Where a state's regions are now, by id: what followRegions compares with after they are rearranged. */
export function regionPlaces(index: DocIndex, stateId: Id): Map<Id, Box> {
  const s = index.vertices.get(stateId)?.vertex;
  return new Map(s?.kind === "state" ? regionBoxes(index, s).map((b) => [b.region.id, b.box]) : []);
}

/**
 * Move the contents of a state's regions by as much as each region's top-left corner moved since `old` (regionPlaces
 * before the regions were rearranged), so they keep their place inside their region.
 */
export function followRegions(doc: UfsmDocument, old: ReadonlyMap<Id, Box>, stateId: Id): void {
  const after = indexV1(doc);
  const now = after.vertices.get(stateId)?.vertex;
  if (now?.kind !== "state") return;
  for (const { region, box } of regionBoxes(after, now)) {
    const o = old.get(region.id);
    if (!o || isOffPage(after, region.id)) continue;
    const dx = box.x - o.x,
      dy = box.y - o.y;
    if (dx === 0 && dy === 0) continue;
    for (const v of region.states) {
      const l = (diagramOf(doc).states[v.id] ??= { ...stateLayout(after, v.id) });
      l.x += dx;
      l.y += dy;
    }
    shiftRegionAnnotations(doc, new Set([region.id]), dx, dy);
  }
}

/**
 * Make a region `d` wider (`axis` "x") or taller ("y"); a negative `d` makes it smaller. Its state grows by `d` at the
 * right or the bottom, what lies after the region in its split moves on by `d` with its contents, and the items beside
 * it (the other columns of a row it is in, the other rows of a column) reach as far as it does. Nothing is limited
 * here: see setRegionSize for a size the contents allow.
 */
export function growRegion(doc: UfsmDocument, regionId: Id, axis: "x" | "y", d: number): void {
  const before = indexV1(doc);
  const owner = before.regions.get(regionId)?.owner;
  const chain = owner && cellChain(regionTree(before, owner), regionId);
  if (!owner || !chain || d === 0) return;
  const places = regionPlaces(before, owner.id);
  followTransitions(doc, before, () => {
    const l = (diagramOf(doc).states[owner.id] ??= { ...stateLayout(before, owner.id) });
    for (let i = chain.length - 1; i > 0; i--) {
      const item = chain[i]!,
        parent = chain[i - 1] as RegionSplit;
      if (splitAxis(parent.dir) === axis) {
        const last = parent.items[parent.items.length - 1] === item;
        if (!last || item.stored !== undefined) setStored(doc, parent.dir, item, extent(item.box, axis) + d);
      } else {
        for (const other of parent.items)
          if (other !== item) absorbInside(doc, other, axis === "x" ? "right" : "bottom", d);
      }
    }
    if (axis === "x") l.w += d;
    else l.h += d;
    followRegions(doc, places, owner.id);
  });
}

/**
 * Make band `k` of a state `d` taller: the state grows by `d` at the bottom, and what lies below the band moves down
 * by `d` with its contents.
 */
export function growBand(doc: UfsmDocument, stateId: Id, k: number, d: number): void {
  const s = indexV1(doc).vertices.get(stateId)?.vertex;
  const r = s?.kind === "state" ? s.regions?.[k] : undefined;
  if (r) growRegion(doc, r.id, "y", d);
}

/**
 * The smallest width (`axis` "x") or height ("y") a region can take: its contents (vertices and notes) with `pad`
 * after them, and at least MIN_BAND.
 */
export function minRegionSize(index: DocIndex, regionId: Id, axis: "x" | "y", pad = FIT_PAD): number {
  const info = index.regions.get(regionId);
  const band = info?.owner && regionBoxes(index, info.owner).find((b) => b.region.id === regionId)?.box;
  if (!info || !band) return MIN_BAND;
  const ends = [
    ...info.region.states.map((v) => vertexBox(index, v.id)),
    ...annotationIds(index, [
      ...Object.keys(index.doc.diagram?.notes ?? {}),
      ...Object.keys(index.doc.diagram?.frames ?? {}),
    ]).flatMap((id) => (annotationLayoutOf(index, id)?.region === regionId ? [annotationBounds(index, id)!] : [])),
  ].map((b) => (axis === "x" ? b.x + b.w + pad - band.x : b.y + b.h + pad - band.y));
  return Math.max(MIN_BAND, up(Math.max(0, ...ends)));
}

/** The lowest height band `k` of a state can take (see minRegionSize). */
export function minBandHeight(index: DocIndex, s: State, k: number, pad = FIT_PAD): number {
  const r = s.regions?.[k];
  return r ? minRegionSize(index, r.id, "y", pad) : MIN_BAND;
}

/**
 * Give a region the width (`axis` "x") or height ("y") `size` (snapped up to the grid): its state grows or shrinks by
 * the difference at the right or the bottom, and what lies after the region moves with its contents (growRegion). A
 * region is never made smaller than minRegionSize, nor than the items beside it allow (they shrink with it and keep
 * their contents). Returns the size set.
 */
export function setRegionSize(doc: UfsmDocument, regionId: Id, axis: "x" | "y", size: number): number {
  const index = indexV1(doc);
  const owner = index.regions.get(regionId)?.owner;
  const chain = owner && cellChain(regionTree(index, owner), regionId);
  if (!owner || !chain) return 0;
  const cur = extent(chain[chain.length - 1]!.box, axis);
  let d = Math.max(up(size), minRegionSize(index, regionId, axis)) - cur;
  if (d < 0) {
    // the items beside it get smaller too: none gives up more than it has to spare
    for (let i = chain.length - 1; i > 0; i--) {
      const parent = chain[i - 1] as RegionSplit;
      if (splitAxis(parent.dir) === axis) continue;
      for (const other of parent.items) {
        if (other === chain[i]) continue;
        const edge = farEdge(parent.dir === "rows" ? "cols" : "rows");
        const far = other.box[axis] + extent(other.box, axis);
        d = Math.max(d, Math.min(0, edgeLimit(index, other, edge) - far));
      }
    }
  }
  growRegion(doc, regionId, axis, d);
  return cur + d;
}

/**
 * Give band `k` of a state the height `h` (snapped up to the grid): the state grows or shrinks by the difference at
 * the bottom, and the bands below move with their contents, keeping their heights. A band is never made smaller than
 * minBandHeight. Returns the height set.
 */
export function setBandHeight(doc: UfsmDocument, stateId: Id, k: number, h: number): number {
  const s = indexV1(doc).vertices.get(stateId)?.vertex;
  const r = s?.kind === "state" ? s.regions?.[k] : undefined;
  return r ? setRegionSize(doc, r.id, "y", h) : 0;
}
