// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Jonas Blixt <jonas@blxt.se>

/**
 * Readability rules: what makes a correct diagram hard to read, measured on the drawing (docs/mcp.md, the style guide
 * in skills/ufsm-modeling). Warnings only, like every diagram rule. Each rule is one a reader would agree with on sight
 * and that rarely fires on a diagram that looks right; tolerances absorb the difference between the estimated label
 * width used here and the font a viewer draws with.
 *
 *   label-overlap     two transition labels drawn over each other
 *   label-over-state  a transition label drawn over a state or pseudo state (its own ends too; not the states it lies in)
 *   route-jog         an S route that steps sideways by a few units: the two ends are almost lined up
 *   line-through-state  a transition's line drawn through a state or pseudo state that is not one of its ends nor
 *                     around them (the children of an end count: a line through them looks like it starts there)
 *   states-too-close  two vertices of one region drawn over each other or with less than 20 units between them
 *   lines-overlap     two transitions' lines drawn on top of each other along a stretch (which line goes where?)
 *   line-over-label   a transition's line drawn through another transition's label text (along or slanting through
 *                     a text line; straight across one is not reported)
 *   label-across-border  a transition label drawn across the border of a state around its ends (label-over-state
 *                     covers every other state)
 *   line-along-border a transition's line drawn along a state's border, or through a composite state's name, for a
 *                     stretch (around its own ends too): it reads as part of the frame, and the name is crossed out
 *
 * Not rules, measured on the repo models: crossing lines (the editor's own model crosses long parallel lines by
 * design), the number of transitions at a state and the share of a region its states fill (both are high on diagrams
 * that read well, the editor's model among them).
 */
import { GRID, type Id, type Region, type Transition } from "../format/model";
import { ancestors, commonRegion, vertexName, type DocIndex } from "../model/doc-index";
import { edgeGeometry, sheetOfRegion, sheetOfVertex, vertexBox, type Box, type Point } from "../diagram/geometry";
import { estimateLabelWidth, layoutTransitionLabel } from "../diagram/label-text";
import { HEADER } from "../diagram/action-block";
import { transitionLabel } from "../model/labels";
import type { Diagnostic } from "./diagnostic";

/** A line this close to a state's border, parallel to it, runs along it ... */
const ALONG_BORDER = 6;
/** ... and is reported when it does so for longer than this (a line ending at a corner touches it briefly). */
const ALONG_BORDER_MIN = 2 * GRID;

/** How far two labels must overlap on both axes before it counts (labels are measured with an estimated font). */
const OVERLAP_MIN = 4;
/** The same for a label and a state: grazing a corner or a border by a few units is not reported. */
const OVER_STATE_MIN = 8;
/** A sideways step of an S route shorter than this is a jog (a reader sees a line that should have been straight). */
const JOG_MAX = 3 * GRID;
/** A line counts as through a vertex inside this margin (a quarter of a small vertex): one along a border does not. */
const THROUGH_INSET = 5;
/** ... and only when it runs at least this far inside (cutting a corner by a few units is not reported). */
const THROUGH_MIN = GRID;
/** Vertices of one region closer than this leave no room for a line, its arrow head or a label between them. */
const SPACING_MIN = 2 * GRID;
/** Two segments this close to one line are drawn as one line ... */
const LINES_SAME = 2;
/** ... and sharing more than this is reported (a reader cannot tell which line goes where). */
const LINES_OVERLAP_MIN = GRID;
/** A text line of a label reaches this far above its baseline and below it (14-unit font: letters and descenders). */
const TEXT_ASCENT = 11;
const TEXT_DESCENT = 3;
/**
 * A line through a label's text runs at least this far inside one text line: along it, or slanting through it. A line
 * straight across a text line (a letter's height) is not reported: the editor's own model has such crossings and reads.
 */
const LINE_OVER_LABEL_MIN = TEXT_ASCENT + TEXT_DESCENT + 1;
/**
 * A state's border runs through a label's text when the text reaches this far on both sides of it: across a vertical
 * border by the label-over-state margin (widths are estimated), across a horizontal one into the letters' bodies.
 */
const ACROSS_X = OVER_STATE_MIN;
const ACROSS_Y = 3;

const overlap = (a: Box, b: Box, min = OVERLAP_MIN): boolean =>
  Math.min(a.x + a.w, b.x + b.w) - Math.max(a.x, b.x) >= min &&
  Math.min(a.y + a.h, b.y + b.h) - Math.max(a.y, b.y) >= min;

/** A box shrunk by `d` on every side, by at most a quarter of its size. */
function inset(b: Box, d: number): Box {
  const dx = Math.min(d, b.w / 4);
  const dy = Math.min(d, b.h / 4);
  return { x: b.x + dx, y: b.y + dy, w: b.w - 2 * dx, h: b.h - 2 * dy };
}

/** Length of the part of segment a-b inside a box (Liang-Barsky clipping). */
function lengthInside(a: Point, b: Point, box: Box): number {
  const dx = b.x - a.x;
  const dy = b.y - a.y;
  let t0 = 0;
  let t1 = 1;
  for (const [p, q] of [
    [-dx, a.x - box.x],
    [dx, box.x + box.w - a.x],
    [-dy, a.y - box.y],
    [dy, box.y + box.h - a.y],
  ] as const) {
    if (p === 0) {
      if (q < 0) return 0;
    } else if (p < 0) t0 = Math.max(t0, q / p);
    else t1 = Math.min(t1, q / p);
  }
  return t1 > t0 ? (t1 - t0) * Math.hypot(dx, dy) : 0;
}

/**
 * Length along which two routes are drawn on top of each other: the sum, over pairs of their segments that lie on one
 * line (every end of one within LINES_SAME of the other's line), of the stretch both cover.
 */
function sharedLength(a: Drawn, b: Drawn): number {
  let total = 0;
  for (let i = 0; i + 1 < a.points.length; i++) {
    const p = a.points[i]!,
      q = a.points[i + 1]!;
    const len = Math.hypot(q.x - p.x, q.y - p.y);
    if (len === 0) continue;
    const ux = (q.x - p.x) / len,
      uy = (q.y - p.y) / len;
    const along = (r: Point): number => (r.x - p.x) * ux + (r.y - p.y) * uy;
    const off = (r: Point): number => Math.abs((r.x - p.x) * uy - (r.y - p.y) * ux);
    for (let k = 0; k + 1 < b.points.length; k++) {
      const r = b.points[k]!,
        s = b.points[k + 1]!;
      if (off(r) > LINES_SAME || off(s) > LINES_SAME) continue;
      const lo = Math.max(0, Math.min(along(r), along(s)));
      const hi = Math.min(len, Math.max(along(r), along(s)));
      if (hi > lo) total += hi - lo;
    }
  }
  return total;
}

/**
 * Two routes that meet at one end and part at the other: into the same point of one vertex from different sources, or
 * out of the same point to different targets (a round pseudo state has one attach point per side). Their shared
 * stretch reads as lines merging, not as one line hiding another.
 */
function merging(a: Drawn, b: Drawn): boolean {
  const same = (p: Point, q: Point): boolean => Math.abs(p.x - q.x) < 0.5 && Math.abs(p.y - q.y) < 0.5;
  const start = a.t.from === b.t.from && same(a.points[0]!, b.points[0]!);
  const end = a.t.to === b.t.to && same(a.points.at(-1)!, b.points.at(-1)!);
  return start !== end;
}

/** One box per text line of a laid out label: its items' extent, from the letters' tops to their feet. */
function textLines(items: readonly { text: string; x: number; y: number }[]): Box[] {
  const lines = new Map<number, Box>();
  for (const { text, x, y } of items) {
    const right = x + estimateLabelWidth(text);
    const line = lines.get(y);
    if (line) line.w = Math.max(line.x + line.w, right) - line.x;
    else lines.set(y, { x, y: y - TEXT_ASCENT, w: right - x, h: TEXT_ASCENT + TEXT_DESCENT });
  }
  return [...lines.values()];
}

/**
 * Whether a box's outline runs through a text line: a side passes through it with text on both sides of it, at least
 * ACROSS_X of the (estimated) width either side of a vertical side, ACROSS_Y of the letters' height either side of a
 * horizontal one.
 */
function borderThrough(s: Box, line: Box): boolean {
  const spans = (a0: number, a1: number, b0: number, b1: number, min: number): boolean =>
    Math.min(a1, b1) - Math.max(a0, b0) >= min;
  for (const bx of [s.x, s.x + s.w])
    if (
      bx - line.x >= ACROSS_X &&
      line.x + line.w - bx >= ACROSS_X &&
      spans(s.y, s.y + s.h, line.y, line.y + line.h, ACROSS_Y)
    )
      return true;
  for (const by of [s.y, s.y + s.h])
    if (
      by - line.y >= ACROSS_Y &&
      line.y + line.h - by >= ACROSS_Y &&
      spans(s.x, s.x + s.w, line.x, line.x + line.w, ACROSS_X)
    )
      return true;
  return false;
}

/** Space between two boxes: negative when they overlap. */
function gap(a: Box, b: Box): number {
  return Math.max(
    Math.max(a.x, b.x) - Math.min(a.x + a.w, b.x + b.w),
    Math.max(a.y, b.y) - Math.min(a.y + a.h, b.y + b.h),
  );
}

/** A transition as a reader names it. */
function name(index: DocIndex, t: Transition): string {
  const label = transitionLabel(index, t);
  return `${vertexName(index, t.from)} -> ${vertexName(index, t.to)}${label ? ` (${label})` : ""}`;
}

interface Drawn {
  t: Transition;
  sheet: Region;
  points: Point[];
  label: Box | undefined;
  /** Where the label's text is drawn: one box per text line, from the first letter's top to the last one's foot. */
  text: Box[];
  /** Vertices the label lies inside: the states around the transition's ends (their areas hold it). */
  own: Set<Id>;
}

export function checkReadability(index: DocIndex): Diagnostic[] {
  const out: Diagnostic[] = [];
  const warn = (code: string, message: string, id: Id): void => {
    out.push({ severity: "warning", code, message, id });
  };

  // every transition drawn on one sheet, with its route and label box
  const drawn: Drawn[] = [];
  for (const t of index.doc.machine.transitions) {
    const sheet = sheetOfRegion(index, commonRegion(index, t.from, t.to));
    if (sheetOfVertex(index, t.from) !== sheet || sheetOfVertex(index, t.to) !== sheet) continue;
    const g = edgeGeometry(index, t.id);
    if (!g) continue;
    // a label inside its region overlaps the states around it; its own ends are another matter: running into the
    // target's header is what this rule is for
    const own = new Set<Id>();
    for (const end of [t.from, t.to]) for (const a of ancestors(index, end)) own.add(a.id);
    // a transition without trigger, guard or actions draws no label
    const text = transitionLabel(index, t) && g.label ? layoutTransitionLabel(index, t, g.label) : undefined;
    drawn.push({ t, sheet, points: g.points, label: text?.box, text: text ? textLines(text.items) : [], own });
  }

  // ---- labels over labels
  for (let i = 0; i < drawn.length; i++) {
    const a = drawn[i]!;
    if (!a.label) continue;
    for (let j = i + 1; j < drawn.length; j++) {
      const b = drawn[j]!;
      if (!b.label || b.sheet !== a.sheet || !overlap(a.label, b.label)) continue;
      warn(
        "label-overlap",
        `the labels of ${name(index, a.t)} and ${name(index, b.t)} are drawn over each other; move one of them, or the states, apart`,
        b.t.id,
      );
    }
  }

  // ---- labels over states
  const bySheet = new Map<Region, Id[]>();
  for (const { vertex } of index.vertices.values()) {
    const s = sheetOfVertex(index, vertex.id);
    const list = bySheet.get(s);
    if (list) list.push(vertex.id);
    else bySheet.set(s, [vertex.id]);
  }
  for (const d of drawn) {
    if (!d.label) continue;
    const hit = (bySheet.get(d.sheet) ?? []).find(
      (v) => !d.own.has(v) && overlap(d.label!, vertexBox(index, v), OVER_STATE_MIN),
    );
    if (hit)
      warn(
        "label-over-state",
        `the label of ${name(index, d.t)} is drawn over '${vertexName(index, hit)}'; ${
          d.t.from === hit || d.t.to === hit
            ? "move the states further apart, or shorten the label"
            : "move the label, or the state, out of the way"
        }`,
        d.t.id,
      );
  }

  // ---- S routes that step sideways a little
  for (const d of drawn) {
    if (index.doc.diagram?.transitions[d.t.id]?.route !== "s" || d.points.length !== 4) continue;
    const [p0, p1, p2, p3] = d.points as [Point, Point, Point, Point];
    // a Z: out along one axis, a short step across, on along the same axis in the same direction (a U, out and back
    // on one side, cannot be lined up: it would fold onto itself)
    const horizontal =
      p0.y === p1.y && p2.y === p3.y && p1.x === p2.x && Math.sign(p1.x - p0.x) * Math.sign(p3.x - p2.x) > 0;
    const vertical =
      p0.x === p1.x && p2.x === p3.x && p1.y === p2.y && Math.sign(p1.y - p0.y) * Math.sign(p3.y - p2.y) > 0;
    const step = horizontal ? Math.abs(p2.y - p1.y) : vertical ? Math.abs(p2.x - p1.x) : 0;
    if (step > 0 && step < JOG_MAX)
      warn(
        "route-jog",
        `the line of ${name(index, d.t)} steps sideways by ${Math.round(step)}; line up '${vertexName(index, d.t.from)}' and '${vertexName(index, d.t.to)}' so it runs straight`,
        d.t.id,
      );
  }

  // ---- lines through states (the ends' children count, the states around the ends do not)
  for (const d of drawn) {
    const through = (bySheet.get(d.sheet) ?? []).filter((v) => {
      if (v === d.t.from || v === d.t.to || d.own.has(v)) return false;
      const outline = vertexBox(index, v);
      // a vertex without an area (a broken layout) has nothing to run through
      if (!(outline.w > 0 && outline.h > 0)) return false;
      const box = inset(outline, THROUGH_INSET);
      let inside = 0;
      for (let k = 0; k + 1 < d.points.length; k++) inside += lengthInside(d.points[k]!, d.points[k + 1]!, box);
      // a fork or join bar is thinner than THROUGH_MIN: a line straight across it counts
      return inside > 0 && inside >= Math.min(THROUGH_MIN, box.w, box.h);
    });
    if (through.length > 0)
      warn(
        "line-through-state",
        `the line of ${name(index, d.t)} runs through ${through.map((v) => `'${vertexName(index, v)}'`).join(", ")}; move the states, or route the line around ${through.length > 1 ? "them" : "it"}`,
        d.t.id,
      );
  }

  // ---- two lines drawn on top of each other
  for (let i = 0; i < drawn.length; i++) {
    const a = drawn[i]!;
    for (let j = i + 1; j < drawn.length; j++) {
      const b = drawn[j]!;
      if (b.sheet !== a.sheet || merging(a, b)) continue;
      const shared = sharedLength(a, b);
      if (shared > LINES_OVERLAP_MIN)
        warn(
          "lines-overlap",
          `the lines of ${name(index, a.t)} and ${name(index, b.t)} are drawn on top of each other for ${Math.round(shared)} units; move the ends of one of them apart, or a state, so a reader can tell them apart`,
          b.t.id,
        );
    }
  }

  // ---- lines through another transition's label
  for (const d of drawn) {
    for (const e of drawn) {
      if (e === d || e.sheet !== d.sheet) continue;
      const inside = Math.max(
        0,
        ...d.text.map((box) => {
          let n = 0;
          for (let k = 0; k + 1 < e.points.length; k++) n += lengthInside(e.points[k]!, e.points[k + 1]!, box);
          return n;
        }),
      );
      if (inside >= LINE_OVER_LABEL_MIN)
        warn(
          "line-over-label",
          `the line of ${name(index, e.t)} runs through the label of ${name(index, d.t)}; move the label, or the line, out of the way`,
          e.t.id,
        );
    }
  }

  // ---- labels across the border of a state around their transition (label-over-state covers every other state)
  for (const d of drawn) {
    const hit = [...d.own].find(
      (v) => sheetOfVertex(index, v) === d.sheet && d.text.some((line) => borderThrough(vertexBox(index, v), line)),
    );
    if (hit)
      warn(
        "label-across-border",
        `the label of ${name(index, d.t)} is drawn across the border of '${vertexName(index, hit)}'; move it inside or outside the state`,
        d.t.id,
      );
  }

  // ---- lines along a state's border, or through a composite state's name
  for (const d of drawn) {
    const along = (bySheet.get(d.sheet) ?? []).filter((v) => {
      const vx = index.vertices.get(v)!.vertex;
      if (vx.kind !== "state") return false;
      const b = vertexBox(index, v);
      const composite = (vx.regions?.length ?? 0) > 0;
      const bands: { r: Box; horizontal: boolean }[] = [
        {
          r: { x: b.x, y: b.y - ALONG_BORDER, w: b.w, h: (composite ? HEADER : 0) + 2 * ALONG_BORDER },
          horizontal: true,
        },
        { r: { x: b.x, y: b.y + b.h - ALONG_BORDER, w: b.w, h: 2 * ALONG_BORDER }, horizontal: true },
        { r: { x: b.x - ALONG_BORDER, y: b.y, w: 2 * ALONG_BORDER, h: b.h }, horizontal: false },
        { r: { x: b.x + b.w - ALONG_BORDER, y: b.y, w: 2 * ALONG_BORDER, h: b.h }, horizontal: false },
      ];
      return bands.some(({ r, horizontal }) => {
        let n = 0;
        for (let k = 0; k + 1 < d.points.length; k++) {
          const p = d.points[k]!,
            q = d.points[k + 1]!;
          // a segment parallel to the border (a slanting line meets it at an angle and crosses it)
          if (horizontal ? p.y === q.y && p.x !== q.x : p.x === q.x && p.y !== q.y) n += lengthInside(p, q, r);
        }
        return n > ALONG_BORDER_MIN;
      });
    });
    if (along.length > 0)
      warn(
        "line-along-border",
        `the line of ${name(index, d.t)} runs along the border of ${along.map((v) => `'${vertexName(index, v)}'`).join(", ")}${
          along.some((v) => (index.vertices.get(v)!.vertex as { regions?: unknown[] }).regions?.length)
            ? " (or through its name)"
            : ""
        }; move the line's ends, or the states, so it crosses the border rather than following it`,
        d.t.id,
      );
  }

  // ---- vertices of one region drawn too close together
  for (const { vertex } of index.vertices.values()) {
    const siblings = index.vertices.get(vertex.id)!.region.states;
    const box = vertexBox(index, vertex.id);
    for (const other of siblings.slice(siblings.indexOf(vertex) + 1)) {
      const g = gap(box, vertexBox(index, other.id));
      if (g >= SPACING_MIN) continue;
      warn(
        "states-too-close",
        `'${vertexName(index, vertex.id)}' and '${vertexName(index, other.id)}' are drawn ${
          g < 0 ? "over each other" : g === 0 ? "touching" : `${Math.round(g)} units apart`
        }; leave at least ${SPACING_MIN} units between them`,
        other.id,
      );
    }
  }
  return out;
}

/** Numbers that say how a drawing reads, beside the warnings: for the layout to compare drawings, and for an agent. */
export interface DrawingMetrics {
  /** Transitions drawn (both ends on the sheet). */
  lines: number;
  /** Of them, drawn as one straight segment. */
  straight: number;
  /** Corners, summed over all lines. */
  bends: number;
  /** S routes that step sideways between ends almost level: a Z that could have been straight (any size). */
  jogs: number;
  /** Points where two lines cross. */
  crossings: number;
  /** Summed length of the lines. */
  length: number;
}

/** {@link DrawingMetrics} of the lines on one sheet (`sheet`), or of every sheet. */
export function drawingMetrics(index: DocIndex, sheet?: Region): DrawingMetrics {
  const polylines: Point[][] = [];
  const m: DrawingMetrics = { lines: 0, straight: 0, bends: 0, jogs: 0, crossings: 0, length: 0 };
  for (const t of index.doc.machine.transitions) {
    const on = sheetOfRegion(index, commonRegion(index, t.from, t.to));
    if (sheet && on !== sheet) continue;
    if (sheetOfVertex(index, t.from) !== on || sheetOfVertex(index, t.to) !== on) continue;
    const g = edgeGeometry(index, t.id);
    if (!g || g.points.length < 2) continue;
    const pts = g.points;
    polylines.push(pts);
    m.lines++;
    if (pts.length === 2) m.straight++;
    m.bends += pts.length - 2;
    for (let k = 1; k < pts.length; k++)
      m.length += Math.abs(pts[k]!.x - pts[k - 1]!.x) + Math.abs(pts[k]!.y - pts[k - 1]!.y);
    if (pts.length === 4) {
      const [p0, p1, p2, p3] = pts as [Point, Point, Point, Point];
      const z =
        (p0.y === p1.y && p2.y === p3.y && p1.x === p2.x && Math.sign(p1.x - p0.x) === Math.sign(p3.x - p2.x)) ||
        (p0.x === p1.x && p2.x === p3.x && p1.y === p2.y && Math.sign(p1.y - p0.y) === Math.sign(p3.y - p2.y));
      if (z) m.jogs++;
    }
  }
  for (let i = 0; i < polylines.length; i++)
    for (let j = i + 1; j < polylines.length; j++) {
      const a = polylines[i]!,
        b = polylines[j]!;
      for (let k = 1; k < a.length; k++)
        for (let l = 1; l < b.length; l++) {
          const p = a[k - 1]!,
            q = a[k]!,
            r = b[l - 1]!,
            s = b[l]!;
          const ph = p.y === q.y,
            rh = r.y === s.y;
          if (ph === rh) continue;
          const [h0, h1, v0, v1] = ph ? [p, q, r, s] : [r, s, p, q];
          const x = v0.x,
            y = h0.y;
          if (
            x > Math.min(h0.x, h1.x) &&
            x < Math.max(h0.x, h1.x) &&
            y > Math.min(v0.y, v1.y) &&
            y < Math.max(v0.y, v1.y)
          )
            m.crossings++;
        }
    }
  m.length = Math.round(m.length);
  return m;
}
