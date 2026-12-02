// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Jonas Blixt <jonas@blxt.se>

/**
 * Grips: what a left-button drag would do at a point. The selection shows handles (region separators, transition
 * ends, S jogs, free bend points, the bottom line of a state's action block); a single selected vertex can also be resized by any of its sides (the whole side
 * grabs, with no handle drawn) and by its corners (both ways at once). Besides those, a transition label can be
 * dragged, and a vertex moves the selection (a composite state only by its header and action block unless it is
 * selected, so a rubber band can still start inside it). Notes and frames resize like a state, arrows show their two
 * ends; a note or arrow anywhere, and a frame by its outline or caption, move the selection. A transition end dragged onto another vertex moves
 * there (hit.ts reconnectTargetAt decides between that and sliding along its own vertex). The edits themselves are
 * in @ufsm/core (edit/layout.ts, edit/annotations.ts).
 */
import { type DocIndex, type Id, type Region } from "@ufsm/core";
import { resizableEdges, type Edge, type EdgeEndName } from "@ufsm/core/edit";
import {
  HEADER_H,
  actionBlock,
  annotationBox,
  annotationKind,
  annotationSheet,
  arrowPoints,
  edgeGeometry,
  regionDividers,
  routeInfo,
  type MeasureText,
  type Point,
} from "@ufsm/core/diagram";
import { drawnBox, forEachVisible, hitAnnotation, hitTest, hitTransition } from "./hit";

export type Grip =
  | { kind: "move"; id: Id }
  | { kind: "resize"; id: Id; edges: Edge[] }
  /**
   * A divider between a state's regions (after item `k` of the split at `path`, core's regionDividers); with `also`,
   * the point where a second divider ends on it: both move.
   */
  | { kind: "split"; id: Id; path: number[]; k: number; also?: { path: number[]; k: number } }
  | { kind: "actions"; id: Id }
  | { kind: "end"; id: Id; end: EdgeEndName; pinned: boolean }
  | { kind: "jog"; id: Id }
  | { kind: "bend"; id: Id; i: number }
  | { kind: "label"; id: Id }
  | { kind: "arrowEnd"; id: Id; end: "from" | "to" };

export interface Handle {
  grip: Grip;
  /** World position of the handle's centre. */
  x: number;
  y: number;
  /** dot: a stored end; ring: an automatic S end (dragging pins it); square: jogs, bend points. */
  shape: "square" | "dot" | "ring" | "bar";
  /**
   * A line that can be grabbed anywhere along it (a region separator, a side of the selected vertex): its extent, along
   * x for a horizontal line at `y` (`axis` "x", the default) or along y for a vertical line at `x` (`axis` "y").
   */
  span?: [number, number];
  axis?: "x" | "y";
  /** Grabs but is not drawn: the sides and corners of the selected vertex (its outline shows the selection). */
  hidden?: true;
  cursor: string;
}

const RESIZE: { edges: Edge[]; fx: number; fy: number; cursor: string }[] = [
  { edges: ["left", "top"], fx: 0, fy: 0, cursor: "nwse-resize" },
  { edges: ["top"], fx: 0.5, fy: 0, cursor: "ns-resize" },
  { edges: ["right", "top"], fx: 1, fy: 0, cursor: "nesw-resize" },
  { edges: ["right"], fx: 1, fy: 0.5, cursor: "ew-resize" },
  { edges: ["right", "bottom"], fx: 1, fy: 1, cursor: "nwse-resize" },
  { edges: ["bottom"], fx: 0.5, fy: 1, cursor: "ns-resize" },
  { edges: ["left", "bottom"], fx: 0, fy: 1, cursor: "nesw-resize" },
  { edges: ["left"], fx: 0, fy: 0.5, cursor: "ew-resize" },
];

/** Handles of the selected elements drawn on `sheet`. Resize and separator handles only for a single selected vertex. */
export function handlesFor(index: DocIndex, sheet: Region, picked: ReadonlySet<Id>): Handle[] {
  // a selected region shows its state's handles: the dividers around it and the state's sides
  const selection = new Set([...picked].map((id) => index.regions.get(id)?.owner?.id ?? id));
  const visible = new Set<Id>();
  forEachVisible(index, sheet, (v) => visible.add(v.id));
  const out: Handle[] = [];
  const vertices = [...selection].filter((id) => visible.has(id));
  const onSheet = (id: Id): boolean => annotationSheet(index, id) === sheet;
  const boxes = [...selection].filter((id) => onSheet(id) && annotationBox(index, id) !== undefined);
  if (vertices.length === 0 && boxes.length === 1) {
    // a single note or frame: every side and corner resizes it
    const id = boxes[0]!;
    const b = annotationBox(index, id)!;
    for (const r of RESIZE) out.push(resizeHandle(id, b, r));
  }
  for (const id of selection) {
    if (annotationKind(index, id) !== "arrow" || !onSheet(id)) continue;
    const a = arrowPoints(index, id);
    if (!a) continue;
    out.push({ grip: { kind: "arrowEnd", id, end: "from" }, ...a.from, shape: "dot", cursor: "crosshair" });
    out.push({ grip: { kind: "arrowEnd", id, end: "to" }, ...a.to, shape: "dot", cursor: "crosshair" });
  }
  if (vertices.length === 1) {
    const id = vertices[0]!;
    const v = index.vertices.get(id)!.vertex;
    const b = drawnBox(index, v);
    const allowed = new Set(resizableEdges(index, id));
    for (const r of RESIZE) if (r.edges.every((e) => allowed.has(e))) out.push(resizeHandle(id, b, r));
    if (v.kind === "state") {
      // the bottom line of the action block: drag it to hide lines, or to show them again
      const block = actionBlock(index, v);
      if (block.auto > 0 && HEADER_H + block.height < b.h) {
        out.push({
          grip: { kind: "actions", id },
          x: b.x + b.w / 2,
          y: b.y + HEADER_H + block.height,
          shape: "bar",
          span: [b.x, b.x + b.w],
          cursor: "ns-resize",
        });
      }
      const dividers = regionDividers(index, v);
      for (const d of dividers) {
        const mid = (d.span[0] + d.span[1]) / 2;
        out.push({
          grip: { kind: "split", id, path: d.path, k: d.k },
          x: d.axis === "y" ? mid : d.at,
          y: d.axis === "y" ? d.at : mid,
          shape: "bar",
          span: d.span,
          axis: d.axis === "y" ? "x" : "y",
          cursor: d.axis === "y" ? "ns-resize" : "ew-resize",
        });
      }
      // where a divider ends on one of the other direction, the point moves both
      for (const a of dividers) {
        for (const b of dividers) {
          if (a.axis === b.axis || !b.span.includes(a.at) || a.span[0] >= b.at || a.span[1] <= b.at) continue;
          out.push({
            grip: { kind: "split", id, path: a.path, k: a.k, also: { path: b.path, k: b.k } },
            x: a.axis === "x" ? a.at : b.at,
            y: a.axis === "x" ? b.at : a.at,
            shape: "square",
            hidden: true,
            cursor: "move",
          });
        }
      }
    }
  }
  for (const id of selection) {
    const t = index.transitions.get(id);
    if (!t || !visible.has(t.from)) continue;
    const g = edgeGeometry(index, id);
    if (!g || g.points.length < 2) continue;
    const first = g.points[0]!,
      last = g.points[g.points.length - 1]!;
    const info = routeInfo(index, id);
    if (info) {
      out.push({
        grip: { kind: "end", id, end: "from", pinned: info.fromPinned },
        ...first,
        shape: info.fromPinned ? "dot" : "ring",
        cursor: "crosshair",
      });
      out.push({
        grip: { kind: "end", id, end: "to", pinned: info.toPinned },
        ...last,
        shape: info.toPinned ? "dot" : "ring",
        cursor: "crosshair",
      });
      const mid = info.jog && jogMidpoint(g.points, info.jog.axis, info.jog.value);
      if (mid)
        out.push({
          grip: { kind: "jog", id },
          ...mid,
          shape: "square",
          cursor: info.jog!.axis === "x" ? "ew-resize" : "ns-resize",
        });
    } else {
      out.push({ grip: { kind: "end", id, end: "from", pinned: true }, ...first, shape: "dot", cursor: "crosshair" });
      out.push({ grip: { kind: "end", id, end: "to", pinned: true }, ...last, shape: "dot", cursor: "crosshair" });
      g.points
        .slice(1, -1)
        .forEach((p, i) =>
          out.push({ grip: { kind: "bend", id, i }, x: p.x, y: p.y, shape: "square", cursor: "move" }),
        );
    }
  }
  return out;
}

/** A hidden resize handle of box `b`: a side grabs along its whole length; a corner is a point (it beats the sides near it). */
function resizeHandle(id: Id, b: { x: number; y: number; w: number; h: number }, r: (typeof RESIZE)[number]): Handle {
  const h: Handle = {
    grip: { kind: "resize", id, edges: r.edges },
    x: b.x + r.fx * b.w,
    y: b.y + r.fy * b.h,
    shape: "square",
    hidden: true,
    cursor: r.cursor,
  };
  if (r.edges.length === 1)
    Object.assign(h, r.fx === 0.5 ? { span: [b.x, b.x + b.w], axis: "x" } : { span: [b.y, b.y + b.h], axis: "y" });
  return h;
}

/** Middle of the route segment that is the movable one: vertical at x = value (axis x) or horizontal at y = value. */
function jogMidpoint(points: Point[], axis: "x" | "y", value: number): Point | undefined {
  for (let i = 1; i < points.length; i++) {
    const a = points[i - 1]!,
      b = points[i]!;
    const on =
      axis === "x"
        ? Math.abs(a.x - value) < 1e-6 && Math.abs(b.x - value) < 1e-6
        : Math.abs(a.y - value) < 1e-6 && Math.abs(b.y - value) < 1e-6;
    if (on) return { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 };
  }
  return undefined;
}

/** Grab radius of a handle, screen pixels. */
const GRAB_PX = 7;

/**
 * What a drag starting at world point (x, y) would grab, with the cursor that shows it. With Shift only handles
 * grab (Shift-click and Shift-drag on items toggle and add to the selection).
 */
export function gripAt(
  index: DocIndex,
  sheet: Region,
  selection: ReadonlySet<Id>,
  handles: readonly Handle[],
  x: number,
  y: number,
  scale: number,
  shift: boolean,
  measure?: MeasureText,
): { grip: Grip; cursor: string } | undefined {
  const r = GRAB_PX / scale;
  let best: Handle | undefined;
  let bestD = Infinity;
  for (const h of handles) {
    const [along, across] = h.axis === "y" ? [y, x - h.x] : [x, y - h.y];
    const d = h.span
      ? along >= h.span[0] - r && along <= h.span[1] + r
        ? Math.abs(across)
        : Infinity
      : Math.hypot(x - h.x, y - h.y);
    // point handles beat a line they sit on; a hidden corner grabs a little further out, so it is easy to hit
    const corner = h.hidden && !h.span;
    const reach = corner ? 1.5 * r : r;
    const rank = h.span ? d + r / 2 : corner ? d / 2 : d;
    if (d <= reach && rank < bestD) {
      best = h;
      bestD = rank;
    }
  }
  if (best) return { grip: best.grip, cursor: best.cursor };
  if (shift) return undefined;
  const note = hitAnnotation(index, sheet, x, y, 6 / scale, "top", measure);
  if (note) return { grip: { kind: "move", id: note }, cursor: "move" };
  const t = hitTransition(index, sheet, x, y, 6 / scale, measure);
  if (t) return t.label ? { grip: { kind: "label", id: t.id }, cursor: "move" } : undefined;
  const hit = hitTest(index, sheet, x, y, 6 / scale);
  // a frame in a state's region is drawn over that state, so its outline wins even when the state is selected
  const frame = hitAnnotation(index, sheet, x, y, 6 / scale, "frames", measure, hit.vertex);
  if (frame) return { grip: { kind: "move", id: frame }, cursor: "move" };
  const v = hit.vertex;
  const regionPicked = v?.kind === "state" && v.regions?.some((r) => selection.has(r.id)) === true;
  if (hit.vertex && (selection.has(hit.vertex.id) || regionPicked || !hit.region))
    return { grip: { kind: "move", id: hit.vertex.id }, cursor: "move" };
  return undefined;
}
