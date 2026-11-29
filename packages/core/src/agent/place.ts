// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Jonas Blixt <jonas@blxt.se>

/**
 * Where an agent's new vertex goes when it gives no coordinates: next to a vertex it names (`right_of`, `below`, ...),
 * or after the region's last vertex, and never on top of another one. Sizes follow the contents: a state is wide
 * enough for its name and tall enough for its action block.
 */
import { GRID, type Id, type Region, type State, type UfsmDocument } from "../format/model";
import { indexV1, type DocIndex } from "../model/doc-index";
import { actionBlock, HEADER } from "../diagram/action-block";
import { estimateLabelWidth } from "../diagram/label-layout";
import { vertexBox, type Box, type Point } from "../diagram/geometry";
import { regionArea, NEW_STATE_H, NEW_STATE_W } from "../edit/create";
import { resizeVertex, snap } from "../edit/layout";
import { resolveVertex } from "./refs";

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
 * the region is empty. The result is moved right past any vertex it would overlap.
 */
export function placeBox(index: DocIndex, region: Region, w: number, h: number, spec: PlaceSpec): Point {
  const area = regionArea(index, region);
  let p: Point;
  if (spec.at) p = { x: snap(spec.at.x), y: snap(spec.at.y) };
  else if (spec.next) {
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
  }
  // stay inside the band's top-left: a band only grows to the right and down
  p = { x: Math.max(p.x, area.x0 + 2 * GRID), y: Math.max(p.y, area.y0 + 2 * GRID) };
  if (spec.at) return p;
  const others = region.states.map((v) => vertexBox(index, v.id));
  for (let i = 0; i < 200; i++) {
    const hit = others.find((o) => overlaps({ x: p.x, y: p.y, w, h }, o, 2 * GRID));
    if (!hit) break;
    if (spec.next?.dir === "below" || spec.next?.dir === "above") p = { x: p.x, y: snap(hit.y + hit.h + PLACE_GAP) };
    else p = { x: snap(hit.x + hit.w + PLACE_GAP), y: p.y };
  }
  return p;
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
