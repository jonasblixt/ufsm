// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Jonas Blixt <jonas@blxt.se>

/**
 * What changed between two versions of a machine, for an agent: what a person changed by hand since the agent last
 * looked, or whether an edit meant as tidying changed behaviour. Elements are matched by id (ids are stable across
 * edits) and named as inspect_machine names them: path and id, labels as drawn, boxes absolute on their sheet.
 *
 * Three groups: model changes (behaviour or the generated code), documentation (doc texts: nothing runs differently),
 * drawing changes (paper, boxes, routes, labels, sheets, notes). An element added or removed is a model change only; the
 * drawing group lists what moved among the elements both versions have. A vertex whose stored (relative) position did
 * not change but whose state moved is not listed: it moved with that state, whose line counts it.
 */
import type {
  Action,
  EdgeEnd,
  EdgeLayout,
  GuardTerm,
  Id,
  Region,
  State,
  StateLayout,
  Transition,
  UfsmDocument,
  Vertex,
} from "../format/model";
import { OPTION_DEFAULTS, OPTION_KEYS } from "../format/options";
import { declName, indexV1, type DocIndex } from "../model/doc-index";
import { actionLabel, guardLabel, internalTransitionLabel, timerText, transitionLabel } from "../model/labels";
import { edgeOrigin, isOffPage, sheetOfVertex, vertexBox, type Box } from "../diagram/geometry";
import { transitionLabelBox } from "../diagram/label-layout";
import { paperOf, sheetInfo } from "../diagram/sheet";
import { regionPath, vertexPath } from "./refs";

export interface Comparison {
  /** Changes of behaviour or of the generated code. */
  model: string[];
  /** Doc texts added, changed or removed: nothing behaves differently. */
  docs: string[];
  /** Paper, boxes, routes, labels, sheets, notes. */
  drawing: string[];
  /** Counts for the summary line. */
  counts: {
    moved: number;
    resized: number;
    routes: number;
    labels: number;
    sheets: number;
    annotations: number;
  };
}

const same = (a: unknown, b: unknown): boolean => JSON.stringify(a ?? null) === JSON.stringify(b ?? null);
const q = (s: string): string => JSON.stringify(s);
const signed = (n: number): string => (n >= 0 ? `+${n}` : `${n}`);
const boxText = (b: Box): string => `[${b.x},${b.y} ${b.w}x${b.h}]`;

const actionsText = (ix: DocIndex, list: Action[] | undefined): string =>
  list?.length ? list.map((a) => actionLabel(ix, a)).join(", ") : "none";
const guardText = (ix: DocIndex, list: GuardTerm[] | undefined): string =>
  list?.length ? `[${list.map((g) => guardLabel(ix, g)).join(", ")}]` : "none";
const triggerOf = (t: Transition): unknown =>
  t.on ? { on: t.on } : t.auto ? "auto" : t.completion ? "completion" : null;
const triggerText = (ix: DocIndex, t: Transition): string =>
  t.on ? declName(ix, t.on) : t.auto ? "auto" : t.completion ? "completion" : "none";

/** `Off -> On (t3) "eButton / lamp_on()"`. */
function transitionText(ix: DocIndex, t: Transition): string {
  const label = transitionLabel(ix, t);
  return `${vertexPath(ix, t.from)} -> ${vertexPath(ix, t.to)} (${t.id})${label ? ` ${q(label)}` : ""}`;
}

const vertexKind = (v: Vertex): string => (v.kind === "state" ? "state" : v.kind);

/** The ids of a list in order, keeping only those in `keep`. */
const orderOf = (ids: Id[], keep: Set<Id>): Id[] => ids.filter((id) => keep.has(id));

/** The ids of the vertices inside a state, at any depth. */
function inside(s: State): Id[] {
  const out: Id[] = [];
  const visit = (r: Region): void => {
    for (const v of r.states) {
      out.push(v.id);
      if (v.kind === "state") v.regions?.forEach(visit);
    }
  };
  s.regions?.forEach(visit);
  return out;
}

/** Compare two versions of a machine: what changed from `before` to `after`. */
export function compareDocuments(before: UfsmDocument, after: UfsmDocument): Comparison {
  const a = indexV1(before);
  const b = indexV1(after);
  const out: Comparison = {
    model: [],
    docs: [],
    drawing: [],
    counts: { moved: 0, resized: 0, routes: 0, labels: 0, sheets: 0, annotations: 0 },
  };
  const model = (s: string): void => void out.model.push(s);
  const docs = (s: string): void => void out.docs.push(s);
  const docChange = (what: string, x: string | undefined, y: string | undefined): void => {
    if ((x ?? "") === (y ?? "")) return;
    docs(`${what}: doc ${!x ? "added" : !y ? "removed" : "changed"}`);
  };

  // ---------------------------------------------------------------- machine, options, targets
  if (before.name !== after.name)
    model(`machine renamed ${q(before.name)} -> ${q(after.name)} (names the generated code)`);
  docChange("machine", before.doc, after.doc);
  for (const k of OPTION_KEYS) {
    const x = before.options?.[k],
      y = after.options?.[k];
    if (x === y) continue;
    const v = (o: unknown) => (o === undefined ? `${OPTION_DEFAULTS[k]} (default)` : String(o));
    model(`option ${k}: ${v(x)} -> ${v(y)}`);
  }
  if ((before.target ?? "") !== (after.target ?? ""))
    model(`code generator: ${before.target ?? "none (C)"} -> ${after.target ?? "none (C)"}`);
  for (const t of new Set([...Object.keys(before.targets ?? {}), ...Object.keys(after.targets ?? {})])) {
    const x = before.targets?.[t] ?? {},
      y = after.targets?.[t] ?? {};
    for (const k of new Set([...Object.keys(x), ...Object.keys(y)]))
      if (!same(x[k], y[k]))
        model(
          `targets.${t}.${k}: ${x[k] === undefined ? "unset" : JSON.stringify(x[k])} -> ${y[k] === undefined ? "unset" : JSON.stringify(y[k])}`,
        );
  }

  // ---------------------------------------------------------------- declarations
  for (const [id, x] of a.decls) {
    const y = b.decls.get(id);
    if (!y) model(`removed ${x.kind} ${x.decl.name}`);
    else {
      if (x.kind !== y.kind) model(`${x.decl.name}: ${x.kind} -> ${y.kind}`);
      if (x.decl.name !== y.decl.name) model(`renamed ${y.kind} ${x.decl.name} -> ${y.decl.name}`);
      docChange(`${y.kind} ${y.decl.name}`, x.decl.doc, y.decl.doc);
    }
  }
  for (const [id, y] of b.decls) if (!a.decls.has(id)) model(`declared ${y.kind} ${y.decl.name}`);

  // ---------------------------------------------------------------- vertices and regions
  const vName = (ix: DocIndex, id: Id): string => `${vertexPath(ix, id)} (${id})`;
  for (const [id, x] of a.vertices) if (!b.vertices.has(id)) model(`removed ${vertexKind(x.vertex)} ${vName(a, id)}`);
  for (const [id, y] of b.vertices) if (!a.vertices.has(id)) model(`added ${vertexKind(y.vertex)} ${vName(b, id)}`);
  for (const [id, y] of b.vertices) {
    const x = a.vertices.get(id);
    if (!x) continue;
    const v0 = x.vertex,
      v1 = y.vertex;
    const name = vName(b, id);
    if (v0.kind !== v1.kind) model(`${name}: ${v0.kind} -> ${v1.kind}`);
    const n0 = v0.kind === "state" ? v0.name : (v0.name ?? ""),
      n1 = v1.kind === "state" ? v1.name : (v1.name ?? "");
    if (n0 !== n1) model(`renamed ${vertexKind(v1)} ${name}: ${q(n0)} -> ${q(n1)}`);
    if (x.region.id !== y.region.id)
      model(`${name} moved from region ${regionPath(a, x.region.id)} to region ${regionPath(b, y.region.id)}`);
    if (v0.kind !== "state" || v1.kind !== "state") continue;
    docChange(name, v0.doc, v1.doc);
    for (const which of ["entry", "exit"] as const)
      if (!same(v0[which] ?? [], v1[which] ?? []))
        model(`${which} of ${name}: ${actionsText(a, v0[which])} -> ${actionsText(b, v1[which])}`);
    const r0 = (v0.regions ?? []).map((r) => r.id),
      r1 = (v1.regions ?? []).map((r) => r.id);
    for (const r of r0) if (!r1.includes(r)) model(`removed region ${regionPath(a, r)} (${r}) of ${name}`);
    for (const r of r1) if (!r0.includes(r)) model(`added region ${regionPath(b, r)} (${r}) to ${name}`);
    const both = new Set(r0.filter((r) => r1.includes(r)));
    if (!same(orderOf(r0, both), orderOf(r1, both)))
      model(`regions of ${name} reordered (top-down order is document order: it orders exits, entries and conflicts)`);
  }
  for (const [id, y] of b.regions) {
    const x = a.regions.get(id);
    if (x && (x.region.name ?? "") !== (y.region.name ?? ""))
      model(`renamed region ${id}: ${q(x.region.name ?? "")} -> ${q(y.region.name ?? "")}`);
  }
  for (const [id, y] of b.regions) {
    const x = a.regions.get(id);
    if (!x) continue;
    const ids0 = x.region.states.map((v) => v.id),
      ids1 = y.region.states.map((v) => v.id);
    const both = new Set(ids0.filter((v) => ids1.includes(v)));
    if (!same(orderOf(ids0, both), orderOf(ids1, both)))
      model(
        `vertices of region ${regionPath(b, id)} reordered (document order decides between conflicting transitions)`,
      );
  }

  // ---------------------------------------------------------------- transitions and internal transitions
  // a transition that became an internal transition (or back), by id or, failing that, by its state and trigger
  const pairs = new Map<Id, Id>(); // transition id (before) -> internal id (after)
  const back = new Map<Id, Id>(); // internal id (before) -> transition id (after)
  for (const [id] of a.transitions) if (!b.transitions.has(id) && b.internals.has(id)) pairs.set(id, id);
  for (const [id] of a.internals) if (!b.internals.has(id) && b.transitions.has(id)) back.set(id, id);
  const takenInternal = new Set([...pairs.values()]);
  for (const [id, t] of a.transitions) {
    if (b.transitions.has(id) || pairs.has(id) || !t.on) continue;
    for (const [iid, it] of b.internals)
      if (
        !a.internals.has(iid) &&
        !takenInternal.has(iid) &&
        it.state.id === t.from &&
        it.transition.on === t.on &&
        same(it.transition.guard, t.guard)
      ) {
        pairs.set(id, iid);
        takenInternal.add(iid);
        break;
      }
  }
  const takenTransition = new Set([...back.values()]);
  for (const [iid, it] of a.internals) {
    if (b.internals.has(iid) || back.has(iid)) continue;
    for (const [id, t] of b.transitions)
      if (
        !a.transitions.has(id) &&
        !takenTransition.has(id) &&
        t.from === it.state.id &&
        t.on === it.transition.on &&
        same(t.guard, it.transition.guard)
      ) {
        back.set(iid, id);
        takenTransition.add(id);
        break;
      }
  }
  for (const [id, iid] of pairs) {
    const t = a.transitions.get(id)!;
    const it = b.internals.get(iid)!;
    const state = vName(b, it.state.id);
    const trig = triggerText(a, t);
    const why =
      t.from === t.to
        ? `${vertexPath(b, it.state.id)} is no longer exited and entered again on ${trig}: its exit and entry actions no longer run then, and its regions keep their state`
        : `${trig} no longer leaves ${vertexPath(a, t.from)} for ${vertexPath(a, t.to)}: the machine stays in ${vertexPath(b, it.state.id)}`;
    model(
      `transition ${transitionText(a, t)} became internal transition ${iid} of ${state} ${q(internalTransitionLabel(b, it.transition))}: ${why}`,
    );
  }
  for (const [iid, id] of back) {
    const it = a.internals.get(iid)!;
    const t = b.transitions.get(id)!;
    const why =
      t.from === t.to
        ? `${vertexPath(b, t.from)} is now exited and entered again on ${triggerText(b, t)}: its exit and entry actions run, and its regions start over`
        : `${triggerText(b, t)} now leaves ${vertexPath(b, t.from)} for ${vertexPath(b, t.to)}`;
    model(
      `internal transition ${iid} of ${vName(a, it.state.id)} ${q(internalTransitionLabel(a, it.transition))} became transition ${transitionText(b, t)}: ${why}`,
    );
  }
  const pairedInternals = new Set([...pairs.values()]);
  const pairedTransitions = new Set([...back.values()]);

  for (const [id, t] of a.transitions)
    if (!b.transitions.has(id) && !pairs.has(id)) model(`removed transition ${transitionText(a, t)}`);
  for (const [id, t] of b.transitions)
    if (!a.transitions.has(id) && !pairedTransitions.has(id)) model(`added transition ${transitionText(b, t)}`);
  for (const [id, t1] of b.transitions) {
    const t0 = a.transitions.get(id);
    if (!t0) continue;
    const parts: string[] = [];
    if (t0.from !== t1.from) parts.push(`source ${vName(a, t0.from)} -> ${vName(b, t1.from)}`);
    if (t0.to !== t1.to) parts.push(`target ${vName(a, t0.to)} -> ${vName(b, t1.to)}`);
    if (!same(triggerOf(t0), triggerOf(t1))) parts.push(`trigger ${triggerText(a, t0)} -> ${triggerText(b, t1)}`);
    if (!same(t0.guard ?? [], t1.guard ?? []))
      parts.push(`guard ${guardText(a, t0.guard)} -> ${guardText(b, t1.guard)}`);
    if (!same(t0.do ?? [], t1.do ?? [])) parts.push(`actions ${actionsText(a, t0.do)} -> ${actionsText(b, t1.do)}`);
    if (parts.length) model(`transition ${transitionText(b, t1)}: ${parts.join("; ")}`);
    docChange(`transition ${transitionText(b, t1)}`, t0.doc, t1.doc);
  }
  // the order of a state's outgoing transitions: the first enabled one wins
  for (const [from, list1] of b.outgoing) {
    const list0 = a.outgoing.get(from);
    if (!list0) continue;
    const ids0 = list0.map((t) => t.id),
      ids1 = list1.map((t) => t.id);
    const both = new Set(ids0.filter((x) => ids1.includes(x)));
    const o0 = orderOf(ids0, both),
      o1 = orderOf(ids1, both);
    if (!same(o0, o1))
      model(
        `transitions out of ${vName(b, from)} reordered: ${o0.join(", ")} -> ${o1.join(", ")} (of those enabled at once, the first wins)`,
      );
  }

  for (const [iid, x] of a.internals)
    if (!b.internals.has(iid) && !back.has(iid))
      model(
        `removed internal transition ${iid} of ${vName(a, x.state.id)} ${q(internalTransitionLabel(a, x.transition))}`,
      );
  for (const [iid, y] of b.internals)
    if (!a.internals.has(iid) && !pairedInternals.has(iid))
      model(
        `added internal transition ${iid} to ${vName(b, y.state.id)} ${q(internalTransitionLabel(b, y.transition))}`,
      );
  for (const [iid, y] of b.internals) {
    const x = a.internals.get(iid);
    if (!x) continue;
    const t0 = x.transition,
      t1 = y.transition;
    const where =
      x.state.id !== y.state.id
        ? ` moved from ${vName(a, x.state.id)} to ${vName(b, y.state.id)}`
        : ` of ${vName(b, y.state.id)}`;
    const changed = !same(
      { on: t0.on, g: t0.guard ?? [], d: t0.do ?? [] },
      { on: t1.on, g: t1.guard ?? [], d: t1.do ?? [] },
    );
    if (changed || x.state.id !== y.state.id)
      model(
        `internal transition ${iid}${where}: ${q(internalTransitionLabel(a, t0))}${changed ? ` -> ${q(internalTransitionLabel(b, t1))}` : ""}`,
      );
    docChange(`internal transition ${iid} of ${vName(b, y.state.id)}`, t0.doc, t1.doc);
  }

  // ---------------------------------------------------------------- timers
  for (const [id, x] of a.timers)
    if (!b.timers.has(id)) model(`removed timer ${timerText(a, x.timer)} (${id}) of ${vName(a, x.state.id)}`);
  for (const [id, y] of b.timers)
    if (!a.timers.has(id)) model(`added timer ${timerText(b, y.timer)} (${id}) to ${vName(b, y.state.id)}`);
  for (const [id, y] of b.timers) {
    const x = a.timers.get(id);
    if (!x) continue;
    const { doc: d0, ...t0 } = x.timer;
    const { doc: d1, ...t1 } = y.timer;
    if (!same(t0, t1) || x.state.id !== y.state.id)
      model(
        `timer ${id} of ${vName(b, y.state.id)}: ${timerText(a, x.timer)} -> ${timerText(b, y.timer)}${x.state.id !== y.state.id ? ` (was in ${vName(a, x.state.id)})` : ""}`,
      );
    docChange(`timer ${y.timer.name} of ${vName(b, y.state.id)}`, d0, d1);
  }

  // ---------------------------------------------------------------- drawing
  compareDrawing(a, b, out);
  return out;
}

function compareDrawing(a: DocIndex, b: DocIndex, out: Comparison): void {
  const drawing = (s: string): void => void out.drawing.push(s);
  const da = a.doc.diagram,
    db = b.doc.diagram;
  if (paperOf(a) !== paperOf(b)) drawing(`paper ${paperOf(a)} -> ${paperOf(b)}`);
  const tb0 = da?.titleBlock ?? {},
    tb1 = db?.titleBlock ?? {};
  for (const k of new Set([...Object.keys(tb0), ...Object.keys(tb1)]) as Set<keyof typeof tb0>)
    if ((tb0[k] ?? "") !== (tb1[k] ?? "")) drawing(`title block ${k}: ${q(tb0[k] ?? "")} -> ${q(tb1[k] ?? "")}`);

  // regions put on a sheet of their own, or back; band heights
  for (const [id] of b.regions) {
    if (!a.regions.has(id)) continue;
    const p0 = isOffPage(a, id),
      p1 = isOffPage(b, id);
    if (p0 !== p1) {
      out.counts.sheets++;
      const r = b.regions.get(id)!.region;
      const n = r.states.length;
      const what = n ? ` with its ${n} vert${n === 1 ? "ex" : "ices"}` : "";
      drawing(
        p1
          ? `region ${regionPath(b, id)} (${id}) put on its own sheet (sheet ${sheetInfo(b, r).number})${what}`
          : `region ${regionPath(b, id)} (${id}) drawn inside its state again${what} (was sheet ${sheetInfo(a, a.regions.get(id)!.region).number})`,
      );
    }
    const h0 = da?.regions[id]?.h,
      h1 = db?.regions[id]?.h;
    if (h0 !== h1) drawing(`region ${regionPath(b, id)} (${id}) band height ${h0 ?? "auto"} -> ${h1 ?? "auto"}`);
  }

  // vertices: what their own stored layout changed (a vertex that only moved with its state is counted on that state)
  const NONE: StateLayout = { x: 0, y: 0, w: 0, h: 0 };
  const own = (ix: DocIndex, id: Id): StateLayout => ix.doc.diagram?.states[id] ?? NONE;
  const ownMoved = (id: Id): boolean => {
    const l0 = own(a, id),
      l1 = own(b, id);
    return l0.x !== l1.x || l0.y !== l1.y;
  };
  for (const [id, y] of b.vertices) {
    const x = a.vertices.get(id);
    if (!x) continue;
    const l0 = own(a, id),
      l1 = own(b, id);
    // a vertex that went to another sheet with its region is counted on the region's line
    const sheetChanged = sheetOfVertex(a, id).id !== sheetOfVertex(b, id).id;
    const moved = !sheetChanged && (l0.x !== l1.x || l0.y !== l1.y);
    const resized = l0.w !== l1.w || l0.h !== l1.h;
    const name = `${vertexPath(b, id)} (${id})`;
    if (moved || resized) {
      const b0 = vertexBox(a, id),
        b1 = vertexBox(b, id);
      const what: string[] = [];
      if (moved) {
        out.counts.moved++;
        what.push(`moved ${signed(b1.x - b0.x)},${signed(b1.y - b0.y)}`);
      }
      if (resized) {
        out.counts.resized++;
        what.push(`resized ${signed(b1.w - b0.w)},${signed(b1.h - b0.h)}`);
      }
      let carried = "";
      if (moved && y.vertex.kind === "state") {
        const n = inside(y.vertex).filter((v) => a.vertices.has(v) && !ownMoved(v)).length;
        if (n) carried = ` (with the ${n} vert${n === 1 ? "ex" : "ices"} inside)`;
      }
      drawing(`${name} ${what.join(" and ")}: ${boxText(b0)} -> ${boxText(b1)}${carried}`);
    }
    if ((l0.orientation ?? "vertical") !== (l1.orientation ?? "vertical"))
      drawing(`bar ${name} turned ${l1.orientation ?? "vertical"}`);
    if (l0.actionsHeight !== l1.actionsHeight)
      drawing(
        `action block of ${name}: ${l0.actionsHeight !== undefined ? `height ${l0.actionsHeight}` : "all lines"} -> ${l1.actionsHeight !== undefined ? `height ${l1.actionsHeight}` : "all lines"}`,
      );
  }

  // transitions both versions have
  for (const [id, t] of b.transitions) {
    if (!a.transitions.has(id)) continue;
    const e0 = da?.transitions[id],
      e1 = db?.transitions[id];
    if (same(e0, e1)) continue;
    const parts = edgeChanges(a, b, id, e0, e1, out);
    if (parts.length)
      drawing(`transition ${vertexPath(b, t.from)} -> ${vertexPath(b, t.to)} (${id}): ${parts.join("; ")}`);
  }

  // notes, frames, arrows: documentation drawn on the sheet
  for (const kind of ["notes", "frames", "arrows"] as const) {
    const m0 = (da?.[kind] ?? {}) as unknown as Record<Id, Record<string, unknown>>,
      m1 = (db?.[kind] ?? {}) as unknown as Record<Id, Record<string, unknown>>;
    const one = kind.slice(0, -1);
    for (const id of new Set([...Object.keys(m0), ...Object.keys(m1)])) {
      const x = m0[id],
        y = m1[id];
      if (same(x, y)) continue;
      out.counts.annotations++;
      const textOf = (n: Record<string, unknown> | undefined): string => {
        const s = String(n?.["text"] ?? n?.["caption"] ?? "");
        return s ? ` ${q(s.length > 40 ? s.slice(0, 39) + "…" : s)}` : "";
      };
      if (!x) drawing(`${one} ${id} added${textOf(y)}`);
      else if (!y) drawing(`${one} ${id} removed${textOf(x)}`);
      else {
        const what: string[] = [];
        if (x["x"] !== y["x"] || x["y"] !== y["y"])
          what.push(`moved ${signed(Number(y["x"]) - Number(x["x"]))},${signed(Number(y["y"]) - Number(x["y"]))}`);
        if (x["w"] !== y["w"] || x["h"] !== y["h"]) what.push(`resized to ${String(y["w"])}x${String(y["h"])}`);
        if (x["text"] !== y["text"] || x["caption"] !== y["caption"])
          what.push(`text ${textOf(x).trim() || '""'} -> ${textOf(y).trim() || '""'}`);
        if (x["region"] !== y["region"]) what.push(`now in region ${String(y["region"])}`);
        if (x["todo"] !== y["todo"]) what.push(y["todo"] ? "marked as an open question" : "no longer an open question");
        if (!what.length) what.push("changed");
        drawing(`${one} ${id}: ${what.join("; ")}`);
      }
    }
  }
}

const endText = (e: EdgeEnd): string => `${e.side} ${e.offset}`;

/** What changed in one transition's stored route and label; geometry absolute, as inspect_machine gives it. */
function edgeChanges(
  a: DocIndex,
  b: DocIndex,
  id: Id,
  e0: EdgeLayout | undefined,
  e1: EdgeLayout | undefined,
  out: Comparison,
): string[] {
  const parts: string[] = [];
  const kind = (e: EdgeLayout | undefined): string => (!e ? "none" : e.route === "s" ? "S" : "free");
  let route = false;
  if (kind(e0) !== kind(e1)) {
    parts.push(`route ${kind(e0)} -> ${kind(e1)}`);
    route = true;
  }
  for (const which of ["from", "to"] as const) {
    const end = which === "from" ? "source end" : "target end";
    const x = e0?.[which],
      y = e1?.[which];
    if (same(x, y)) continue;
    route = true;
    if (e1?.route === "s" && !y) parts.push(`${end} unpinned (was ${x ? endText(x) : "automatic"})`);
    else if (e1?.route === "s" && y && (!x || e0?.route !== "s")) parts.push(`${end} pinned ${endText(y)}`);
    else if (y) parts.push(`${end} ${x ? endText(x) : "automatic"} -> ${endText(y)}`);
  }
  const jog0 = e0?.route === "s" ? e0.jog : undefined,
    jog1 = e1?.route === "s" ? e1.jog : undefined;
  if (!same(jog0, jog1)) {
    route = true;
    const abs = (ix: DocIndex, j: { x: number } | { y: number }): string => {
      const o = edgeOrigin(ix, id);
      return "x" in j ? `x ${o.x + j.x}` : `y ${o.y + j.y}`;
    };
    if (!jog1) parts.push(`jog cleared (was at ${abs(a, jog0!)}; centred again)`);
    else if (!jog0) parts.push(`jog set at ${abs(b, jog1)}`);
    else parts.push(`jog moved ${abs(a, jog0)} -> ${abs(b, jog1)}`);
  }
  const via0 = e0 && e0.route !== "s" ? (e0.via ?? []) : undefined,
    via1 = e1 && e1.route !== "s" ? (e1.via ?? []) : undefined;
  if (via0 && via1 && !same(via0, via1)) {
    route = true;
    parts.push(`bend points changed (${via0.length} -> ${via1.length})`);
  }
  if (!same(e0?.label, e1?.label)) {
    out.counts.labels++;
    // the text's top-left, as transition.layout takes it
    const at = (ix: DocIndex): string => {
      const t = ix.transitions.get(id);
      const l = t && transitionLabelBox(ix, t);
      return l ? `${l.x},${l.y}` : "none";
    };
    const stays = at(a) === at(b);
    if (!e1?.label)
      parts.push(
        stays ? `label follows its line again (at ${at(b)})` : `label back to its automatic place ${at(a)} -> ${at(b)}`,
      );
    else if (!e0?.label)
      parts.push(stays ? `label fixed where it is (${at(b)})` : `label placed by hand ${at(a)} -> ${at(b)}`);
    else
      parts.push(
        `label moved ${at(a)} -> ${at(b)}${e0.label.w !== e1.label.w ? `, width ${e0.label.w} -> ${e1.label.w}` : ""}`,
      );
  }
  if (route) out.counts.routes++;
  return parts;
}

/** One line of counts, and what kind of change it was. */
export function comparisonSummary(c: Comparison): string {
  const plural = (n: number, one: string, many = `${one}s`): string => `${n} ${n === 1 ? one : many}`;
  const detail = [
    c.counts.moved ? `${plural(c.counts.moved, "vertex", "vertices")} moved` : "",
    c.counts.resized ? `${c.counts.resized} resized` : "",
    c.counts.routes ? `${plural(c.counts.routes, "route")} changed` : "",
    c.counts.labels ? `${plural(c.counts.labels, "label")} moved` : "",
    c.counts.sheets ? `${plural(c.counts.sheets, "region")} changed sheet` : "",
    c.counts.annotations ? `${plural(c.counts.annotations, "note, frame or arrow", "notes, frames or arrows")}` : "",
  ].filter(Boolean);
  const counts = `summary: ${plural(c.model.length, "model change")}, ${plural(c.drawing.length, "drawing change")}${detail.length ? ` (${detail.join(", ")})` : ""}${c.docs.length ? `, ${plural(c.docs.length, "documentation change")}` : ""}`;
  if (!c.model.length && !c.drawing.length && !c.docs.length)
    return "summary: no differences: the two versions are the same";
  if (!c.model.length)
    return `${counts}\nOnly the ${c.drawing.length ? "drawing" : "documentation"}${c.drawing.length && c.docs.length ? " and documentation" : ""} changed: the machine behaves as before and generates the same code.`;
  return `${counts}\nThe behaviour changed: check the model changes above with simulate.`;
}

/**
 * The comparison as text for an agent: what changed from the version `label` names (before) to the open machine
 * (after), model changes first.
 */
export function comparisonText(c: Comparison, label: string): string {
  const lines = [`compared ${label} (before) with the open machine (after)`];
  const group = (title: string, list: string[]): void => {
    if (!list.length) return;
    lines.push("", title, ...list.map((s) => `  ${s}`));
  };
  group("model changes (behaviour or generated code):", c.model);
  group("documentation changes (no change of behaviour):", c.docs);
  group("drawing changes (coordinates absolute on each sheet, [x,y wxh]; no change of behaviour):", c.drawing);
  lines.push("", comparisonSummary(c));
  return lines.join("\n");
}
