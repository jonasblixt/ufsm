// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Jonas Blixt <jonas@blxt.se>

/**
 * What an agent reads about a machine: a compact outline (sheets, the state tree with ids and boxes, transitions with
 * their labels, declarations and their uses, the design rule check's findings with sheet and zone). Text, because an
 * agent reads it more easily and in fewer tokens than the file itself; every line names ids, which every command takes.
 */
import type { Diagnostic } from "../check/diagnostic";
import type { Id, Region, Vertex } from "../format/model";
import { declName, type DocIndex } from "../model/doc-index";
import { actionLabel, internalTransitionLabel, timerLabel, transitionLabel } from "../model/labels";
import { isOffPage, vertexBox } from "../diagram/geometry";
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

const boxText = (index: DocIndex, id: Id): string => {
  const b = vertexBox(index, id);
  return `[${b.x},${b.y} ${b.w}x${b.h}]`;
};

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
    for (const t of v.timers ?? []) parts.push(`timer ${t.id}: ${timerLabel(index, t)}`);
  }
  return parts.join("  ");
}

function tree(index: DocIndex, region: Region, depth: number, layout: boolean, out: string[]): void {
  const pad = "  ".repeat(depth);
  for (const v of region.states) {
    out.push(pad + vertexLine(index, v, layout));
    if (v.kind !== "state") continue;
    for (const r of v.regions ?? []) {
      const own = isOffPage(index, r.id) ? `  (drawn on sheet ${sheetInfo(index, r).number})` : "";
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
    const route = doc.diagram?.transitions[t.id]?.route === "s" ? "" : "  (free route)";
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
    if (sheetList.length > 1) {
      out.push("", "sheets:");
      sheetList.forEach((s, i) => out.push(`  ${i + 1} ${JSON.stringify(s.name)} region ${s.region.id}`));
    }
  }

  out.push("", problemsText(index, findings));
  return out.join("\n");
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
