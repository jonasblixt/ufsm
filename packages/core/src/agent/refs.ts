// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Jonas Blixt <jonas@blxt.se>

/**
 * How an agent names things. Elements by id (`s3`, `r1`, `t4`) or by path: state names from the root down, separated
 * by `/` (`On/Dimming`). A pseudo state is matched by its name or, when it has none, by its kind (`On/initial`). When
 * a state has several regions, a segment may name the region (`Door/Lock/Locked`); the only region of a state may be
 * named the same way (`On/Playback`) where no state inside it has that name. A single segment matches anywhere
 * in the machine when the name is unique. Declarations are named by their name; a name that is not declared yet is
 * declared on first use (the step reports it).
 */
import type { Action, DeclKind, GuardTerm, Id, Region, State, UfsmDocument, Vertex } from "../format/model";
import { indexV1, type DocIndex } from "../model/doc-index";
import { addDecl, declNameProblem } from "../edit/props";

/** A mistake in what the agent asked for; the message says what to do instead. */
export class AgentError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "AgentError";
  }
}

const label = (v: Vertex): string => (v.kind === "state" ? v.name : (v.name ?? v.kind));

/** The path of a vertex as resolveVertex reads it (region names only where a state has several regions). */
export function vertexPath(index: DocIndex, id: Id): string {
  const parts: string[] = [];
  let info = index.vertices.get(id);
  while (info) {
    parts.unshift(label(info.vertex));
    const owner = index.regions.get(info.region.id)?.owner;
    if (!owner) break;
    if ((owner.regions?.length ?? 0) > 1) parts.unshift(info.region.name ?? info.region.id);
    info = index.vertices.get(owner.id);
  }
  return parts.join("/");
}

/**
 * The path of a region: its owner's path, plus its own name when it has one or the owner has several regions (then
 * its id when it has no name); "root" for the root. resolveRegion reads it back.
 */
export function regionPath(index: DocIndex, id: Id): string {
  const info = index.regions.get(id);
  if (!info?.owner) return "root";
  const p = vertexPath(index, info.owner.id);
  if (info.region.name !== undefined && info.region.name !== "") return `${p}/${info.region.name}`;
  return (info.owner.regions?.length ?? 0) > 1 ? `${p}/${info.region.id}` : p;
}

const matches = (v: Vertex, seg: string): boolean =>
  v.kind === "state" ? v.name === seg : v.name === seg || (v.name === undefined && v.kind === seg);

/** Vertices directly in `regions` matching `seg`. */
function findIn(regions: Region[], seg: string): Vertex[] {
  return regions.flatMap((r) => r.states.filter((v) => matches(v, seg)));
}

function describe(index: DocIndex, list: Vertex[]): string {
  return list.map((v) => `${vertexPath(index, v.id)} (${v.id})`).join(", ");
}

type Step = { kind: "vertex"; vertex: Vertex } | { kind: "region"; region: Region };

/** Walk a path; the last step is a vertex or a region. */
function walk(index: DocIndex, ref: string): Step {
  const segs = ref
    .split("/")
    .map((s) => s.trim())
    .filter((s) => s !== "");
  if (segs.length === 0) throw new AgentError(`empty reference '${ref}'`);
  const root = index.doc.machine.root;
  let cur: Step | undefined;
  for (const [i, seg] of segs.entries()) {
    let found: Vertex[];
    if (!cur) {
      found = findIn([root], seg);
      if (found.length === 0) found = [...index.vertices.values()].map((x) => x.vertex).filter((v) => matches(v, seg));
    } else if (cur.kind === "region") found = findIn([cur.region], seg);
    else {
      const s = cur.vertex;
      if (s.kind !== "state" || !s.regions?.length)
        throw new AgentError(`'${segs.slice(0, i).join("/")}' has no regions, so it contains no '${seg}'`);
      const region = s.regions.length > 1 ? s.regions.find((r) => r.name === seg || r.id === seg) : undefined;
      if (region) {
        cur = { kind: "region", region };
        continue;
      }
      found = findIn(s.regions, seg);
      // the only region of a state may be named too (regionPath writes it), after the states in it
      const only = s.regions.length === 1 ? s.regions[0]! : undefined;
      if (found.length === 0 && only && (only.name === seg || only.id === seg)) {
        cur = { kind: "region", region: only };
        continue;
      }
    }
    const where = segs.slice(0, i + 1).join("/");
    if (found.length === 0) throw new AgentError(`no state or pseudo state '${where}'`);
    if (found.length > 1)
      throw new AgentError(`'${where}' is ambiguous: ${describe(index, found)}; use a longer path or the id`);
    cur = { kind: "vertex", vertex: found[0]! };
  }
  return cur!;
}

/** The id of the vertex `ref` names (id or path). */
export function resolveVertex(index: DocIndex, ref: string): Id {
  if (index.vertices.has(ref)) return ref;
  const step = walk(index, ref);
  if (step.kind === "region") throw new AgentError(`'${ref}' names a region, not a state`);
  return step.vertex.id;
}

/** The state `ref` names (id or path); not a pseudo state. */
export function resolveState(index: DocIndex, ref: string): State {
  const v = index.vertices.get(resolveVertex(index, ref))!.vertex;
  if (v.kind !== "state")
    throw new AgentError(`'${ref}' is ${v.kind === "initial" ? "an" : "a"} ${v.kind}, not a state`);
  return v;
}

/**
 * The region `ref` names: a region id, `root`, a path ending in a region name, or a state with exactly one region.
 * A state without regions gives `{ state }`: the caller may add a region to it. `root` (and `/`) always mean the root
 * region, also when a state is named root: such a state is named by its id or a longer path.
 */
export function resolveRegion(index: DocIndex, ref: string | undefined): { region: Region } | { state: State } {
  const r = ref?.trim() ?? "";
  if (r === "" || r === "root" || r === "/") return { region: index.doc.machine.root };
  const byId = index.regions.get(r)?.region;
  if (byId) return { region: byId };
  const step = index.vertices.has(r)
    ? { kind: "vertex" as const, vertex: index.vertices.get(r)!.vertex }
    : walk(index, r);
  if (step.kind === "region") return { region: step.region };
  const v = step.vertex;
  if (v.kind !== "state") throw new AgentError(`'${r}' is a ${v.kind}; only states have regions`);
  const regions = v.regions ?? [];
  if (regions.length === 0) return { state: v };
  if (regions.length === 1) return { region: regions[0]! };
  throw new AgentError(
    `'${r}' has ${regions.length} regions (${regions.map((x) => x.name ?? x.id).join(", ")}); name one, as '${r}/${regions[0]!.name ?? regions[0]!.id}'`,
  );
}

/** What resolving a batch's names declared on the way. */
export interface Declared {
  kind: DeclKind;
  name: string;
  id: Id;
}

/**
 * The declaration named `name` of one of `kinds`; declared as `kinds[0]` when no declaration has that name.
 * A name declared as another kind is refused (declaration names are shared by all kinds).
 */
export function declRef(doc: UfsmDocument, kinds: readonly DeclKind[], name: string, declared: Declared[]): Id {
  const index = indexV1(doc);
  const n = name.trim();
  for (const { kind, decl } of index.decls.values()) {
    if (decl.name !== n) continue;
    if (!kinds.includes(kind))
      throw new AgentError(`'${n}' is declared as ${article(kind)}, not as ${kinds.map(article).join(" or ")}`);
    return decl.id;
  }
  const problem = declNameProblem(index, n);
  if (problem) throw new AgentError(problem);
  const id = addDecl(doc, kinds[0]!, n);
  declared.push({ kind: kinds[0]!, name: n, id });
  return id;
}

const article = (k: DeclKind): string => (k === "event" || k === "action" ? `an ${k}` : `a ${k}`);

/** An action as an agent writes it: `"name"` or `{call}` calls an action, `"emit:name"` or `{emit}` emits a signal. */
export type ActionSpec = string | { call: string } | { emit: string };

export function actionOf(doc: UfsmDocument, spec: ActionSpec, declared: Declared[]): Action {
  if (typeof spec === "string") {
    const m = /^\s*emit\s*:\s*(.+)$/.exec(spec);
    return m ? { emit: declRef(doc, ["signal"], m[1]!, declared) } : { call: declRef(doc, ["action"], spec, declared) };
  }
  return "call" in spec
    ? { call: declRef(doc, ["action"], spec.call, declared) }
    : { emit: declRef(doc, ["signal"], spec.emit, declared) };
}

/**
 * A guard term as an agent writes it: `"name"` (a guard function), `"!name"` (its negation), `"in:Path"` (the state
 * is active), `"!in:Path"`; or `{call, not?}` / `{in, not?}`.
 */
export type GuardSpec = string | { call: string; not?: boolean } | { in: string; not?: boolean };

export function guardOf(doc: UfsmDocument, spec: GuardSpec, declared: Declared[]): GuardTerm {
  let not = false,
    call: string | undefined,
    inRef: string | undefined;
  if (typeof spec === "string") {
    let s = spec.trim();
    if (s.startsWith("!")) {
      not = true;
      s = s.slice(1).trim();
    }
    const m = /^in\s*:\s*(.+)$/.exec(s);
    if (m) inRef = m[1]!;
    else call = s;
  } else if ("call" in spec) {
    call = spec.call;
    not = spec.not === true;
  } else {
    inRef = spec.in;
    not = spec.not === true;
  }
  const term: GuardTerm =
    call !== undefined
      ? { call: declRef(doc, ["guard"], call, declared) }
      : { in: resolveState(indexV1(doc), inRef!).id };
  if (not) term.not = true;
  return term;
}

/** The event or signal triggering a transition, by name (declared as an event when new). */
export function triggerOf(doc: UfsmDocument, name: string, declared: Declared[]): Id {
  return declRef(doc, ["event", "signal"], name, declared);
}
