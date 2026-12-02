// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Jonas Blixt <jonas@blxt.se>

/**
 * What an agent reads about a machine: a compact outline (sheets, the state tree with ids and boxes, transitions with
 * their labels, declarations and their uses, the design rule check's findings with sheet and zone). Text, because an
 * agent reads it more easily and in fewer tokens than the file itself; every line names ids, which every command takes.
 */
import type { Diagnostic } from "../check/diagnostic";
import { isAppTimer, type Id, type Region, type UfsmDocument, type Vertex } from "../format/model";
import { OPTION_DEFAULTS, OPTION_KEYS, selectedTarget } from "../format/options";
import { declName, type DocIndex } from "../model/doc-index";
import { actionLabel, internalTransitionLabel, transitionLabel } from "../model/labels";
import { isOffPage, regionBoxes, vertexBox, type Box } from "../diagram/geometry";
import { annotationBox } from "../diagram/annotations";
import { drawingMetrics } from "../check/readability";
import { locate, locationText, paperOf, sheetInfo, sheets } from "../diagram/sheet";
import { declUses } from "../edit/props";
import { regionPath, vertexPath } from "./refs";

export interface DescribeOptions {
  /** Boxes of states and pseudo states (absolute on their sheet). Default true. */
  layout?: boolean;
  /** Only this state's subtree (id or path already resolved to an id). */
  root?: Id;
  /** The file, when there is one, and whether it has unsaved changes. */
  file?: { path?: string; dirty: boolean };
  /** What the user has selected (the editor). */
  selection?: Id[];
}

const fmtBox = (b: Box): string => `[${b.x},${b.y} ${b.w}x${b.h}]`;
const boxText = (index: DocIndex, id: Id): string => fmtBox(vertexBox(index, id));

function vertexLine(index: DocIndex, v: Vertex, layout: boolean): string {
  const parts = [
    v.id,
    v.kind === "state" ? JSON.stringify(v.name) : v.name ? `${v.kind} ${JSON.stringify(v.name)}` : v.kind,
  ];
  if (layout) parts.push(boxText(index, v.id));
  if (v.kind === "state") {
    if (v.entry?.length) parts.push(`entry: ${v.entry.map((a) => actionLabel(index, a)).join(", ")}`);
    if (v.exit?.length) parts.push(`exit: ${v.exit.map((a) => actionLabel(index, a)).join(", ")}`);
    for (const t of v.internal ?? []) parts.push(`internal ${t.id}: ${internalTransitionLabel(index, t)}`);
    for (const t of v.timers ?? [])
      parts.push(
        `timer ${t.name} (${t.id}): ${t.every !== undefined ? "every" : "after"} ${isAppTimer(t) ? "app (the application sets the time)" : `${t.every ?? t.after} ${t.unit}`} -> ${declName(index, t.event)}`,
      );
  }
  return parts.join("  ");
}

function tree(index: DocIndex, region: Region, depth: number, layout: boolean, out: string[]): void {
  const pad = "  ".repeat(depth);
  for (const v of region.states) {
    out.push(pad + vertexLine(index, v, layout));
    if (v.kind !== "state") continue;
    const bands = layout ? regionBoxes(index, v) : [];
    for (const [k, r] of (v.regions ?? []).entries()) {
      const band = bands[k]?.box;
      const own = isOffPage(index, r.id)
        ? `  (drawn on sheet ${sheetInfo(index, r).number})`
        : (v.regions?.length ?? 0) > 1 && band
          ? `  band ${fmtBox(band)}`
          : "";
      out.push(`${pad}  region ${r.id}${r.name ? ` ${JSON.stringify(r.name)}` : ""}${own}`);
      tree(index, r, depth + 2, layout, out);
    }
  }
}

/** The outline of a machine, as text. `findings` is the design rule check's result for the same document. */
export function describeMachine(index: DocIndex, findings: readonly Diagnostic[], opts: DescribeOptions = {}): string {
  const layout = opts.layout !== false;
  const doc = index.doc;
  const out: string[] = [];
  const sheetList = sheets(index);
  const file = opts.file
    ? `, ${opts.file.path ? `file ${opts.file.path}` : "not saved yet"}${opts.file.dirty ? " (unsaved changes)" : ""}`
    : "";
  out.push(
    `machine ${JSON.stringify(doc.name)}: paper ${paperOf(index)}, ${sheetList.length} sheet${sheetList.length === 1 ? "" : "s"}${doc.target ? `, target ${doc.target}` : ""}${file}`,
  );
  if (doc.options && Object.keys(doc.options).length) out.push(modelSettingsText(doc, false));
  for (const [name, set] of Object.entries(doc.targets ?? {}))
    if (Object.keys(set).length) out.push(targetSettingsText(doc, name, false));
  if (layout)
    out.push("coordinates: absolute on each sheet, grid 10, x right, y down; [x,y wxh] is a box's top-left and size");
  if (opts.selection?.length)
    out.push(`selected in the editor: ${opts.selection.map((id) => describeId(index, id)).join(", ")}`);

  out.push("", "states:");
  const start = opts.root ? index.vertices.get(opts.root)?.vertex : undefined;
  if (start) {
    const sub = { id: "", states: [start] } as Region;
    tree(index, sub, 1, layout, out);
  } else {
    out.push(`  region ${doc.machine.root.id} (root, sheet 1)`);
    tree(index, doc.machine.root, 2, layout, out);
  }

  const inScope = (id: Id): boolean =>
    !start || id === start.id || vertexPath(index, id).startsWith(vertexPath(index, start.id) + "/");
  const transitions = doc.machine.transitions.filter((t) => inScope(t.from) || inScope(t.to));
  out.push("", `transitions (${transitions.length}):`);
  for (const t of transitions) {
    const label = transitionLabel(index, t);
    const pins = routeText(index, t.id);
    const route = pins ? `  (${pins})` : "";
    out.push(
      `  ${t.id}  ${vertexPath(index, t.from)} -> ${vertexPath(index, t.to)}${label ? `  ${label}` : ""}${route}`,
    );
  }

  if (!start) {
    out.push("", "declarations (uses):");
    const d = doc.declarations;
    for (const [title, list] of [
      ["events", d.events],
      ["signals", d.signals],
      ["actions", d.actions],
      ["guards", d.guards],
    ] as const) {
      const items = list.map((x) => `${x.name}(${declUses(index, x.id).length})`);
      out.push(`  ${title}: ${items.length ? items.join(" ") : "-"}`);
    }
    const notes = notesText(index, layout);
    if (notes.length) out.push("", "notes and frames:", ...notes);
    if (sheetList.length > 1 || layout) {
      // with the drawing: how its lines read per sheet, the measure a polish improves (straight up; jogs, bends and
      // crossings down), as layout.region's reply gives it
      out.push("", "sheets:");
      sheetList.forEach((s, i) => {
        const m = layout ? drawingMetrics(index, s.region) : undefined;
        const lines = m?.lines
          ? `: ${m.lines} lines, ${m.straight} straight, ${m.jogs} jogs, ${m.bends} bends, ${m.crossings} crossings`
          : "";
        out.push(`  ${i + 1} ${JSON.stringify(s.name)} region ${s.region.id}${lines}`);
      });
    }
  }

  out.push("", problemsText(index, findings));
  return out.join("\n");
}

/**
 * One line per note and frame: id, region, box (with layout), the text's first line, and the states it is drawn over
 * (a note belongs beside the states it explains, never over one).
 */
function notesText(index: DocIndex, layout: boolean): string[] {
  const d = index.doc.diagram;
  const out: string[] = [];
  const items = [
    ...Object.entries(d?.notes ?? {}).map(([id, n]) => ({ id, kind: n.todo ? "todo note" : "note", text: n.text })),
    ...Object.entries(d?.frames ?? {}).map(([id, f]) => ({ id, kind: "frame", text: f.caption ?? "" })),
  ];
  for (const { id, kind, text } of items) {
    const b = annotationBox(index, id);
    const region = (d?.notes?.[id] ?? d?.frames?.[id])!.region;
    if (!b || !index.regions.has(region)) continue;
    const first = text.split("\n", 1)[0] ?? "";
    const shown = first.length > 50 ? `${first.slice(0, 49)}…` : first;
    const parts = [`  ${id} ${kind} in ${regionPath(index, region)}`];
    if (layout) parts.push(fmtBox(b));
    if (shown) parts.push(JSON.stringify(shown));
    if (kind !== "frame") {
      const under = [...index.vertices.values()]
        .filter(({ vertex, region: r }) => r.id === region && overlaps(b, vertexBox(index, vertex.id)))
        .map(({ vertex }) => vertexPath(index, vertex.id));
      if (under.length) parts.push(`(over ${under.join(", ")}: move it clear)`);
    }
    out.push(parts.join("  "));
  }
  return out;
}

const overlaps = (a: Box, b: Box): boolean => a.x < b.x + b.w && b.x < a.x + a.w && a.y < b.y + b.h && b.y < a.y + a.h;

/**
 * The file an outline's first line names (`..., file /x/dimmer.ufsm (unsaved changes)`), or undefined for a machine not
 * saved yet: how `ufsm mcp` learns the editor's file from inspect_machine.
 */
export function outlineFile(outline: string): string | undefined {
  const first = outline.split("\n", 1)[0] ?? "";
  return /, file (.+?)(?: \(unsaved changes\))?$/.exec(first)?.[1];
}

/**
 * What of a transition's route is not automatic: `free route`, or the stored parts of an S route
 * (`pinned: from right 40, to left 20, jog, label`). Empty for a fully automatic S route.
 */
export function routeText(index: DocIndex, transitionId: Id): string {
  const e = index.doc.diagram?.transitions[transitionId];
  if (!e) return "";
  if (e.route !== "s") return "free route";
  const pins = [
    ...(e.from ? [`from ${e.from.side} ${e.from.offset}`] : []),
    ...(e.to ? [`to ${e.to.side} ${e.to.offset}`] : []),
    ...(e.jog ? ["jog"] : []),
    ...(e.label ? ["label"] : []),
  ];
  return pins.length ? `pinned: ${pins.join(", ")}` : "";
}

/** Whether a transition has ends that do not follow its vertices automatically (pinned S ends, or a free route). */
export function hasFixedEnds(index: DocIndex, transitionId: Id): boolean {
  const e = index.doc.diagram?.transitions[transitionId];
  return !!e && (e.route !== "s" || !!e.from || !!e.to);
}

/**
 * The `options` section as one line: `options: signalQueue 8, trace true`. With `all`, the unset ones too, marked
 * `(default)`.
 */
export function modelSettingsText(doc: UfsmDocument, all = true): string {
  const set = doc.options ?? {};
  const parts = OPTION_KEYS.filter((k) => all || set[k] !== undefined).map((k) =>
    set[k] !== undefined ? `${k} ${set[k]}` : `${k} ${OPTION_DEFAULTS[k]} (default)`,
  );
  return `options: ${parts.length ? parts.join(", ") : "all default"}`;
}

/**
 * One code generator's settings as one line: `targets.c: prefix "dimmer_", out "gen", trace true (selected)`. With
 * `selection`, whether the machine generates with it.
 */
export function targetSettingsText(doc: UfsmDocument, target: string, selection = true): string {
  const set = Object.entries(doc.targets?.[target] ?? {});
  const parts = set.map(([k, v]) => `${k} ${JSON.stringify(v)}`);
  const selected = selectedTarget(doc) === target;
  const sel = selected
    ? doc.target === target
      ? " (selected)"
      : " (used: the machine selects no target, so C)"
    : selection
      ? ` (not selected: the machine generates ${selectedTarget(doc)})`
      : "";
  return `targets.${target}: ${parts.length ? parts.join(", ") : "nothing set (the generator's defaults)"}${sel}`;
}

/** One element by id, as `kind "name" (id)`. */
export function describeId(index: DocIndex, id: Id): string {
  if (index.vertices.has(id)) return `${vertexPath(index, id)} (${id})`;
  if (index.regions.has(id)) return `region ${regionPath(index, id)} (${id})`;
  const t = index.transitions.get(id);
  if (t) return `transition ${vertexPath(index, t.from)} -> ${vertexPath(index, t.to)} (${id})`;
  const it = index.internals.get(id);
  if (it) return `internal transition of ${vertexPath(index, it.state.id)} (${id})`;
  const tm = index.timers.get(id);
  if (tm) return `timer ${tm.timer.name} of ${vertexPath(index, tm.state.id)} (${id})`;
  if (index.decls.has(id)) return `${index.decls.get(id)!.kind} ${declName(index, id)}`;
  return id;
}

/** The design rule check's findings, errors first, each with the element and where it is drawn. */
export function problemsText(index: DocIndex, findings: readonly Diagnostic[]): string {
  if (findings.length === 0) return "problems: none";
  const order = { error: 0, warning: 1, info: 2 } as const;
  const sorted = [...findings].sort((a, b) => order[a.severity] - order[b.severity]);
  const count = (s: string) => findings.filter((f) => f.severity === s).length;
  const lines = [`problems: ${count("error")} errors, ${count("warning")} warnings, ${count("info")} info`];
  for (const f of sorted) lines.push(`  ${diagnosticLine(index, f)}`);
  return lines.join("\n");
}

export function diagnosticLine(index: DocIndex, f: Diagnostic): string {
  const loc = f.id ? locate(index, f.id) : undefined;
  const where = f.id ? ` [${describeId(index, f.id)}${loc ? `, ${locationText(loc)}` : ""}]` : "";
  return `${f.severity} ${f.code}: ${f.message}${where}`;
}
