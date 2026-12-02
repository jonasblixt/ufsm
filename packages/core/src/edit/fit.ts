// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Jonas Blixt <jonas@blxt.se>

/**
 * Making room: the states around a region grow so a box fits inside the region's band, the way a user would drag the
 * edges of each enclosing state outwards. Used where something is placed without a drag (the agent commands); a drag
 * in the editor keeps the limits of edit/layout.ts instead.
 */
import type { Id, State, UfsmDocument } from "../format/model";
import { GRID } from "../format/model";
import { indexV1, type DocIndex } from "../model/doc-index";
import { isSheet, regionBoxes, vertexBox, type Box } from "../diagram/geometry";
import { MIN_BAND, moveRegionSplit, moveVertices, resizeVertex, shiftRegionAnnotations } from "./layout";
import { annotationBounds, annotationIds, annotationLayoutOf } from "./annotations";

/** Room kept between a band's edge and the contents that made it grow. */
export const FIT_PAD = 40;

const up = (v: number): number => Math.ceil(v / GRID) * GRID;

interface Growth {
  state: Id;
  /** Index of the band (region) that must grow. */
  band: number;
  /** Absolute right edge the state needs (undefined: wide enough). */
  right: number | undefined;
  /** How much the band must grow downwards. */
  down: number;
}

/**
 * Grow the states enclosing region `regionId` (and theirs, up to the sheet) so the absolute box `box` fits inside
 * the region's band with `pad` to spare on the right and below. States grow to the right and downwards only; contents
 * keep their absolute positions, the bands below a grown band move down with their contents. A box left of or above
 * the band is not handled (place it inside first). A region on a sheet of its own needs no room.
 */
export function growToFit(doc: UfsmDocument, regionId: Id, box: Box, pad = FIT_PAD): void {
  // Work out the growth bottom-up (each state's new box decides its parent's), then apply it from the outside in, so
  // an inner state never meets the limit of a band that has not grown yet.
  const plan: Growth[] = [];
  const index = indexV1(doc);
  let region = index.regions.get(regionId)?.region;
  let need = { ...box };
  while (region && !isSheet(index, region)) {
    const owner = index.regions.get(region.id)!.owner!;
    const bands = regionBoxes(index, owner);
    const k = bands.findIndex((b) => b.region.id === region!.id);
    const band = bands[k]!.box;
    const ob = vertexBox(index, owner.id);
    const right = need.x + need.w + pad > ob.x + ob.w ? up(need.x + need.w + pad) : undefined;
    const down = Math.max(0, up(need.y + need.h + pad - (band.y + band.h)));
    if (right === undefined && down === 0) break;
    plan.push({ state: owner.id, band: k, right, down });
    need = { x: ob.x, y: ob.y, w: (right ?? ob.x + ob.w) - ob.x, h: ob.h + down };
    region = index.vertices.get(owner.id)!.region;
  }
  for (const g of plan.reverse()) {
    if (g.right !== undefined) resizeVertex(doc, g.state, { right: g.right });
    if (g.down > 0) growBand(doc, g.state, g.band, g.down);
  }
}

/** The top-level vertices of band `k` of a state. */
function bandContents(index: DocIndex, s: State, k: number): Id[] {
  return (s.regions?.[k]?.states ?? []).map((v) => v.id);
}

/**
 * Make band `k` of a state `d` taller: the state grows by `d` at the bottom, and every band below `k` moves down by
 * `d` with its contents (each separator from the last one up moves down by `d`).
 */
export function growBand(doc: UfsmDocument, stateId: Id, k: number, d: number): void {
  let index = indexV1(doc);
  const s0 = index.vertices.get(stateId)?.vertex;
  if (s0?.kind !== "state" || !s0.regions?.length) return;
  const last = s0.regions.length - 1;
  const b = vertexBox(index, stateId);
  resizeVertex(doc, stateId, { bottom: b.y + b.h + d });
  for (let j = last - 1; j >= k; j--) {
    index = indexV1(doc);
    const s = index.vertices.get(stateId)!.vertex as State;
    moveVertices(doc, bandContents(index, s, j + 1), 0, d);
    shiftRegionAnnotations(doc, new Set([s.regions![j + 1]!.id]), 0, d);
    index = indexV1(doc);
    const band = regionBoxes(index, index.vertices.get(stateId)!.vertex as State)[j]!.box;
    moveRegionSplit(doc, stateId, j, band.y + band.h + d);
  }
}

/**
 * The lowest height band `k` of a state can take: its contents (vertices and notes) with `pad` below them, and at
 * least MIN_BAND.
 */
export function minBandHeight(index: DocIndex, s: State, k: number, pad = FIT_PAD): number {
  const r = s.regions?.[k];
  const band = regionBoxes(index, s)[k]?.box;
  if (!r || !band) return MIN_BAND;
  const bottoms = [
    ...r.states.map((v) => vertexBox(index, v.id)),
    ...annotationIds(index, [
      ...Object.keys(index.doc.diagram?.notes ?? {}),
      ...Object.keys(index.doc.diagram?.frames ?? {}),
    ]).flatMap((id) => (annotationLayoutOf(index, id)?.region === r.id ? [annotationBounds(index, id)!] : [])),
  ].map((b) => b.y + b.h + pad - band.y);
  return Math.max(MIN_BAND, up(Math.max(0, ...bottoms)));
}

/**
 * Give band `k` of a state the height `h` (snapped up to the grid): the state grows or shrinks by the difference at
 * the bottom, and the bands below move with their contents, keeping their heights. A band is never made smaller than
 * minBandHeight. Returns the height set.
 */
export function setBandHeight(doc: UfsmDocument, stateId: Id, k: number, h: number): number {
  let index = indexV1(doc);
  const s0 = index.vertices.get(stateId)?.vertex;
  if (s0?.kind !== "state" || !s0.regions?.[k]) return 0;
  const cur = regionBoxes(index, s0)[k]!.box.h;
  const want = Math.max(up(h), minBandHeight(index, s0, k));
  const d = want - cur;
  if (d > 0) growBand(doc, stateId, k, d);
  if (d >= 0) return want;
  // shrinking: from band k down, each separator moves up by -d and the contents of the band below it follow
  const last = s0.regions.length - 1;
  for (let j = k; j < last; j++) {
    index = indexV1(doc);
    const band = regionBoxes(index, index.vertices.get(stateId)!.vertex as State)[j]!.box;
    moveRegionSplit(doc, stateId, j, band.y + band.h + d);
    index = indexV1(doc);
    const s = index.vertices.get(stateId)!.vertex as State;
    moveVertices(doc, bandContents(index, s, j + 1), 0, d);
    shiftRegionAnnotations(doc, new Set([s.regions![j + 1]!.id]), 0, d);
  }
  index = indexV1(doc);
  const b = vertexBox(index, stateId);
  resizeVertex(doc, stateId, { bottom: b.y + b.h + d });
  return want;
}
