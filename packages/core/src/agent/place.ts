// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Jonas Blixt <jonas@blxt.se>

/**
 * Where an agent's new vertex goes when it gives no coordinates: next to a vertex it names (`right_of`, `below`, ...),
 * or after the region's last vertex, and never on top of another one. Sizes follow the contents: a state is wide
 * enough for its name and tall enough for its action block.
 */
import { GRID, type Id, type Region, type State, type UfsmDocument } from "../format/model";
import { ancestors, indexV1, type DocIndex } from "../model/doc-index";
import { actionBlock, HEADER } from "../diagram/action-block";
import { estimateLabelWidth } from "../diagram/label-layout";
import { vertexBox, type Box, type Point } from "../diagram/geometry";
import { annotationBox } from "../diagram/annotations";
import { regionArea, NEW_STATE_H, NEW_STATE_W } from "../edit/create";
import { moveVertices, resizeVertex, shiftRegionAnnotations, snap } from "../edit/layout";
import { growToFit } from "../edit/fit";
import { AgentError, regionPath, resolveVertex } from "./refs";

/** Space between neighbours placed side by side or one below the other: room for a transition and its label. */
export const PLACE_GAP = 100;
/** Distance of the first vertex from its band's top-left corner. */
export const PLACE_INSET = 40;

export type Direction = "right_of" | "left_of" | "below" | "above";
export const DIRECTIONS: readonly Direction[] = ["right_of", "left_of", "below", "above"];

export interface PlaceSpec {
  /** Absolute top-left on the sheet. */
  at?: Point;
  /** Next to a vertex (id or path), centred on it across the direction. */
  next?: { dir: Direction; ref: string; gap?: number };
}

const overlaps = (a: Box, b: Box, m: number): boolean =>
  a.x < b.x + b.w + m && b.x < a.x + a.w + m && a.y < b.y + b.h + m && b.y < a.y + a.h + m;

/** A width for a state named `name`: the default, or wider when the name needs it. */
export function stateWidthFor(name: string): number {
  return Math.max(NEW_STATE_W, Math.ceil((estimateLabelWidth(name) + 4 * GRID) / GRID) * GRID);
}

/**
 * Top-left of a new box of size w×h in `region`. With `at`, that point. With `next`, beside the named vertex at
 * `gap`. Otherwise right of the region's last vertex (at its centre height), or at the band's top-left inset when
 * the region is empty. The result is moved past any vertex it would overlap, away from the named vertex (right
 * without one). With `next` the point may lie left of or above the band (room to make: placeVertex shifts the band's
 * contents); otherwise it is kept inside the band's top-left.
 */
export function placeBox(index: DocIndex, region: Region, w: number, h: number, spec: PlaceSpec): Point {
  const area = regionArea(index, region);
  const inside = (q: Point): Point => ({ x: Math.max(q.x, area.x0 + 2 * GRID), y: Math.max(q.y, area.y0 + 2 * GRID) });
  let p: Point;
  if (spec.at) return inside({ x: snap(spec.at.x), y: snap(spec.at.y) });
  if (spec.next) {
    const ref = resolveVertex(index, spec.next.ref);
    const b = vertexBox(index, ref);
    const gap = spec.next.gap ?? PLACE_GAP;
    const cx = b.x + b.w / 2 - w / 2,
      cy = b.y + b.h / 2 - h / 2;
    p = {
      right_of: { x: b.x + b.w + gap, y: cy },
      left_of: { x: b.x - gap - w, y: cy },
      below: { x: cx, y: b.y + b.h + gap },
      above: { x: cx, y: b.y - gap - h },
    }[spec.next.dir];
    p = { x: snap(p.x), y: snap(p.y) };
  } else {
    const last = region.states[region.states.length - 1];
    if (last) {
      const b = vertexBox(index, last.id);
      p = { x: snap(b.x + b.w + PLACE_GAP), y: snap(b.y + b.h / 2 - h / 2) };
    } else {
      // a small first vertex (an initial state) is centred on the height of a default state beside it, so the line
      // to that state is straight
      const cy = area.y0 + PLACE_INSET + NEW_STATE_H / 2;
      p = { x: area.x0 + PLACE_INSET, y: h < NEW_STATE_H ? snap(cy - h / 2) : area.y0 + PLACE_INSET };
    }
    // stay inside the band's top-left: a band only grows to the right and down
    p = inside(p);
  }
  const others = region.states.map((v) => vertexBox(index, v.id));
  const dir = spec.next?.dir ?? "right_of";
  for (let i = 0; i < 200; i++) {
    const hit = others.find((o) => overlaps({ x: p.x, y: p.y, w, h }, o, 2 * GRID));
    if (!hit) break;
    p = {
      right_of: { x: snap(hit.x + hit.w + PLACE_GAP), y: p.y },
      left_of: { x: snap(hit.x - PLACE_GAP - w), y: p.y },
      below: { x: p.x, y: snap(hit.y + hit.h + PLACE_GAP) },
      above: { x: p.x, y: snap(hit.y - PLACE_GAP - h) },
    }[dir];
  }
  return p;
}

const DIR_TEXT: Record<Direction, string> = {
  right_of: "right of",
  left_of: "left of",
  below: "below",
  above: "above",
};

/**
 * Top-left of a new box of size w×h in region `regionId` (see placeBox). When a vertex placed beside another one
 * (`next`) has no room left of or above it inside the band, the band's contents (vertices, notes, frames) move right
 * or down to make room and the enclosing states grow: the new box is never put on the other side of its reference.
 * Fails when the reference is not in this region (moving the band's contents would not help).
 */
export function placeVertex(doc: UfsmDocument, regionId: Id, w: number, h: number, spec: PlaceSpec): Point {
  const index = indexV1(doc);
  const region = index.regions.get(regionId)!.region;
  const p = placeBox(index, region, w, h, spec);
  if (!spec.next) return p;
  const area = regionArea(index, region);
  const dx = Math.max(0, snapUp(area.x0 + 2 * GRID - p.x)),
    dy = Math.max(0, snapUp(area.y0 + 2 * GRID - p.y));
  if (dx === 0 && dy === 0) return p;
  const ref = resolveVertex(index, spec.next.ref);
  // moving the band's contents moves the reference too when it is one of them or inside one
  const here = new Set(region.states.map((v) => v.id));
  if (!here.has(ref) && !ancestors(index, ref).some((a) => here.has(a.id))) {
    const q = { x: p.x + dx, y: p.y + dy };
    const b = vertexBox(index, ref);
    const wrong = spec.next.dir === "above" ? q.y + h > b.y : spec.next.dir === "left_of" ? q.x + w > b.x : false;
    if (wrong)
      throw new AgentError(
        `no room ${DIR_TEXT[spec.next.dir]} '${spec.next.ref}' inside ${regionPath(index, regionId)} (it is outside this region): give at, or move '${spec.next.ref}' first`,
      );
    return q;
  }
  shiftContents(doc, regionId, dx, dy);
  return { x: p.x + dx, y: p.y + dy };
}

/** Move everything drawn in a region's band (vertices with their contents, notes, frames) by (dx, dy) ≥ 0. */
export function shiftContents(doc: UfsmDocument, regionId: Id, dx: number, dy: number): void {
  if (dx === 0 && dy === 0) return;
  const index = indexV1(doc);
  const region = index.regions.get(regionId)!.region;
  const ids = region.states.map((v) => v.id);
  const dia = doc.diagram;
  const notes = [...Object.entries(dia?.notes ?? {}), ...Object.entries(dia?.frames ?? {})]
    .filter(([, l]) => l.region === regionId)
    .map(([id]) => id);
  const boxes = [
    ...ids.map((id) => vertexBox(index, id)),
    ...notes.map((id) => annotationBox(index, id)).filter((b): b is Box => b !== undefined),
  ];
  if (boxes.length === 0) return;
  const x0 = Math.min(...boxes.map((b) => b.x)),
    y0 = Math.min(...boxes.map((b) => b.y)),
    x1 = Math.max(...boxes.map((b) => b.x + b.w)),
    y1 = Math.max(...boxes.map((b) => b.y + b.h));
  growToFit(doc, regionId, { x: x0 + dx, y: y0 + dy, w: x1 - x0, h: y1 - y0 });
  if (ids.length) {
    const moved = moveVertices(doc, ids, dx, dy);
    if (moved.x !== dx || moved.y !== dy)
      throw new AgentError(`could not make room in ${regionPath(index, regionId)}: give at, or move its states first`);
  }
  shiftRegionAnnotations(doc, new Set([regionId]), dx, dy);
}

/**
 * Move vertex `id` by (dx, dy) inside its band. When that would take it past the band's top or left edge, the band's
 * contents move right or down first (shiftContents), so it keeps its place relative to its neighbours.
 */
export function moveWithRoom(doc: UfsmDocument, id: Id, dx: number, dy: number): void {
  if (dx === 0 && dy === 0) return;
  let index = indexV1(doc);
  const regionId = index.vertices.get(id)!.region.id;
  const b = vertexBox(index, id);
  const area = regionArea(index, index.regions.get(regionId)!.region);
  shiftContents(
    doc,
    regionId,
    Math.max(0, snapUp(area.x0 + 2 * GRID - (b.x + dx))),
    Math.max(0, snapUp(area.y0 + 2 * GRID - (b.y + dy))),
  );
  index = indexV1(doc);
  const now = vertexBox(index, id);
  growToFit(doc, regionId, { ...now, x: now.x + Math.max(dx, 0), y: now.y + Math.max(dy, 0) });
  moveVertices(doc, [id], dx, dy);
}

/**
 * After a vertex placed beside `next.ref` grew (fitState: action lines, a long name), put it back beside it: on the
 * same centre line exactly (a state whose size differs from the reference's by an odd number of grid steps across the
 * direction grows one step, unless its size there was given), and, placed above or left of the reference, `gap` from
 * it again. Centred, their facing sides line up, so the route between them runs straight.
 */
export function settleBeside(
  doc: UfsmDocument,
  id: Id,
  next: NonNullable<PlaceSpec["next"]>,
  fixed: { w?: boolean; h?: boolean } = {},
): void {
  let index = indexV1(doc);
  const ref = resolveVertex(index, next.ref);
  if (ref === id) return;
  const sideways = next.dir === "right_of" || next.dir === "left_of";
  let me = vertexBox(index, id);
  let other = vertexBox(index, ref);
  const differ = sideways ? me.h - other.h : me.w - other.w;
  if (index.vertices.get(id)!.vertex.kind === "state" && differ % (2 * GRID) !== 0 && !(sideways ? fixed.h : fixed.w)) {
    const regionId = index.vertices.get(id)!.region.id;
    growToFit(doc, regionId, { ...me, w: me.w + (sideways ? 0 : GRID), h: me.h + (sideways ? GRID : 0) });
    resizeVertex(doc, id, sideways ? { bottom: me.y + me.h + GRID } : { right: me.x + me.w + GRID });
    index = indexV1(doc);
    me = vertexBox(index, id);
    other = vertexBox(index, ref);
  }
  const gap = next.gap ?? PLACE_GAP;
  let dx = 0,
    dy = 0;
  if (next.dir === "above") dy = Math.min(0, other.y - gap - me.h - me.y);
  if (next.dir === "left_of") dx = Math.min(0, other.x - gap - me.w - me.x);
  const across = sideways ? other.y + other.h / 2 - (me.y + me.h / 2) : other.x + other.w / 2 - (me.x + me.w / 2);
  const step = Math.round(across / GRID) * GRID;
  if (sideways) dy += step;
  else dx += step;
  moveWithRoom(doc, id, dx, dy);
}

/**
 * Widen a state to fit its name, and make a state without regions tall enough for every line of its action block.
 */
export function fitState(doc: UfsmDocument, id: Id): void {
  let index = indexV1(doc);
  let s = index.vertices.get(id)?.vertex;
  if (s?.kind !== "state") return;
  let b = vertexBox(index, id);
  const w = stateWidthFor(s.name);
  if (b.w < w) {
    resizeVertex(doc, id, { right: b.x + w });
    index = indexV1(doc);
    s = index.vertices.get(id)!.vertex as State;
    b = vertexBox(index, id);
  }
  const block = actionBlock(index, s);
  if (s.regions?.length) return; // the block pushes the first band down: actions-overlap reports what it covers
  const need = snapUp(HEADER + block.auto + GRID);
  if (b.h < need) resizeVertex(doc, id, { bottom: b.y + need });
}

const snapUp = (v: number): number => Math.ceil(v / GRID) * GRID;

/** The default size of a new state. */
export function newStateSize(name: string, w?: number, h?: number): { w: number; h: number } {
  return { w: snap(w ?? stateWidthFor(name)), h: snap(h ?? NEW_STATE_H) };
}
