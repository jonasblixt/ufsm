// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Jonas Blixt <jonas@blxt.se>

/**
 * The tools an MCP client sees, defined once for both places a machine lives: the headless session of `ufsm mcp` and
 * the running editor (where every edit is one undo step the user can see and undo). An AgentHost gives the tools the
 * current machine and the few things only the host can do (files, undo, the picture); everything else is here, so
 * the two modes answer alike.
 *
 * Results follow the MCP tool result shape (`content` blocks, `isError`), as plain data: core knows nothing of the
 * protocol around them.
 */
import Type, { type TSchema } from "typebox";
import type { Id, Region, UfsmDocument } from "../format/model";
import { indexV1, type DocIndex } from "../model/doc-index";
import { sheetOfRegion, sheetOfVertex } from "../diagram/geometry";
import { sheets } from "../diagram/sheet";
import { checkV1 } from "../check/index";
import type { Diagnostic } from "../check/diagnostic";
import { CODE_TARGETS, isCodeTarget, selectedTarget, targetOut } from "../format/options";
import { generateFiles, type GeneratedFile } from "../backends/generate";
import { MachineError } from "../runtime/contract";
import {
  AGENT_COMMANDS,
  StepError,
  agentCommand,
  commandSignature,
  findCommands,
  paramsProblem,
  runSteps,
  type Step,
} from "./commands";
import { describeMachine, diagnosticLine } from "./describe";
import { AgentError, resolveVertex } from "./refs";
import { replayTrace, simulate, simulateTrace, type SimStep } from "./simulate";
import { formatTrace, parseTrace, type Trace } from "../interp/trace";
import { UfsmFormatError } from "../format/errors";
import { loadModel } from "../format/load";
import { compareDocuments, comparisonText } from "./compare";

// ---------------------------------------------------------------- the host

/** The machine a host has open. */
export interface AgentMachine {
  doc: UfsmDocument;
  /** The file it was read from or saved to, if any. */
  path?: string;
  dirty: boolean;
}

/** A picture of a sheet. */
export interface Picture {
  /** Base64. */
  data: string;
  mimeType: "image/png" | "image/svg+xml";
}

export interface ScreenshotOptions {
  /** Sheet number (1 = the root sheet), or the sheet showing this element. */
  sheet?: number;
  element?: Id;
  /** Draw the drawing frame and title block. */
  frame?: boolean;
  /** Pixel width of the PNG. */
  width?: number;
}

export interface AgentHost {
  readonly mode: "app" | "headless";
  /** The machine the tools act on (the active tab in the editor). */
  current(): AgentMachine | undefined;
  /**
   * Run `recipe` on the current machine as one undo step. It gets a mutable document (a clone, or an Immer draft);
   * when it throws, nothing changes and the error goes on.
   */
  edit<R>(recipe: (doc: UfsmDocument) => R): R;
  undo(): boolean;
  redo(): boolean;
  /** Open a model file (v0 is converted); it becomes the current machine. */
  open(path: string): Promise<void>;
  /** Save the current machine (to `path`, or where it came from); returns the path written. */
  save(path?: string): Promise<string>;
  /** A new empty machine named `name` becomes the current one. */
  newMachine(name: string): void;
  /** Write generated files into `dir` (relative to the model's folder, or absolute); returns the paths written. */
  writeGenerated(dir: string, files: GeneratedFile[]): Promise<string[]>;
  /** The user's selection (the editor). */
  selection?(): Id[];
  /** A picture of a sheet, when the host can draw one. */
  screenshot?(opts: ScreenshotOptions): Promise<Picture>;
  /**
   * After an edit was kept (batch or call_command, not a dry run): the ids its steps returned, in step order and
   * without repeats, so the editor can select what an agent created or changed. Some may be gone (deleted) or not
   * drawn (declarations); the host picks what it can show. Headless hosts leave it out.
   */
  edited?(ids: Id[]): void;
  /**
   * Another version of a model file, as text, for compare: the file at `path` (absolute, or relative to where the host
   * resolves paths), or with `git` that file (without `path`: the current machine's own file) as it is in that
   * revision of its git repository. `label` names it in the reply (`HEAD~1:dimmer.ufsm`). Hosts that cannot read files
   * leave it out; compare then needs `content`.
   */
  readVersion?(source: VersionSource): Promise<{ text: string; label: string }>;
  /**
   * What the user did since this host last answered a tool call, when it can tell (the editor, where the user works
   * on the same machine): asked before every call, and asking forgets it. The agent is told, and a call that would
   * edit the machine is refused once (userChangeNote).
   */
  userChange?(): UserChange | undefined;
  /**
   * An agent says it starts a piece of work (begin_work) or is done (end_work): the editor shows that an agent is
   * working, so the user leaves the machine alone meanwhile. Hosts without a user leave them out.
   */
  beginWork?(what: string): void;
  endWork?(): void;
}

/**
 * What the user did between two of an agent's calls: edited the machine (`before` is the document the agent last
 * worked on), or made another machine the current one.
 */
export type UserChange = { kind: "edited"; before: UfsmDocument } | { kind: "switched" };

/** Which other version of a model compare reads. */
export interface VersionSource {
  path?: string;
  git?: string;
}

/**
 * The sheet a screenshot shows: the one drawing `element`, sheet number `sheet`, or `shown` (the sheet on screen in
 * the editor; the root sheet headless). Throws for a sheet number that does not exist.
 */
export function screenshotSheet(index: DocIndex, opts: ScreenshotOptions, shown?: Region): Region {
  const e = opts.element;
  if (e !== undefined) {
    if (index.vertices.has(e)) return sheetOfVertex(index, e);
    const r = index.regions.get(e)?.region;
    if (r) return sheetOfRegion(index, r);
    const t = index.transitions.get(e);
    if (t) return sheetOfVertex(index, t.from);
  }
  if (opts.sheet !== undefined) {
    const all = sheets(index);
    const s = all[opts.sheet - 1];
    if (!s) throw new AgentError(`there is no sheet ${opts.sheet} (the machine has ${all.length})`);
    return s.region;
  }
  return shown ?? index.doc.machine.root;
}

// ---------------------------------------------------------------- results

export type ContentBlock = { type: "text"; text: string } | { type: "image"; data: string; mimeType: string };

export interface ToolResult {
  content: ContentBlock[];
  isError?: boolean;
}

const text = (t: string): ToolResult => ({ content: [{ type: "text", text: t }] });
const fail = (t: string): ToolResult => ({ content: [{ type: "text", text: t }], isError: true });

// ---------------------------------------------------------------- tool definitions

export interface ToolAnnotations {
  title?: string;
  readOnlyHint?: boolean;
  destructiveHint?: boolean;
  idempotentHint?: boolean;
  openWorldHint?: boolean;
}

export interface ToolDef {
  name: string;
  description: string;
  inputSchema: TSchema;
  annotations: ToolAnnotations;
}

const closed = { additionalProperties: false } as const;
const opt = <T extends TSchema>(t: T) => Type.Optional(t);

const StepT = Type.Object(
  {
    command: Type.String({ description: "command id, e.g. state.add (find_commands lists them)" }),
    params: opt(Type.Object({}, { description: "the command's parameters" })),
  },
  closed,
);

const MachineT = Type.String({
  description:
    "the machine to edit: its name or its file's path (or file name), as inspect_machine printed; when the current machine is another one, nothing is changed",
});

export const AGENT_TOOLS: readonly ToolDef[] = [
  {
    name: "inspect_machine",
    description:
      "Read the current machine: states (tree with ids, boxes, entry/exit, internal transitions, timers), transitions with their labels, declarations with use counts, and the design rule check's errors and warnings with sheet and zone. Read-only. Start here, and look again after a batch.",
    inputSchema: Type.Object(
      {
        state: opt(Type.String({ description: "only this state's subtree (id or path)" })),
        layout: opt(Type.Boolean({ description: "include boxes (default true)" })),
      },
      closed,
    ),
    annotations: { title: "Inspect machine", readOnlyHint: true },
  },
  {
    name: "compare",
    description:
      "Compare the open machine with another version of it and list what changed from that version to the open one: model changes first (states, transitions, triggers, guards, actions, internal transitions, timers, declarations, options: these change behaviour or the generated code), then documentation, then drawing changes (paper, vertices moved or resized with old and new box, pinned ends, jogs, labels, route kinds, regions on their own sheet), then a summary saying when only the drawing changed. Use it to learn what the user changed by hand (git \"HEAD\", or path of the saved file), or to make sure a tidying edit kept the behaviour. Give path (a .ufsm file), git (a revision such as HEAD or HEAD~1: the open machine's own file in that revision, or path's with both), or both. Read-only.",
    inputSchema: Type.Object(
      {
        path: opt(Type.String({ description: "a .ufsm file (absolute path)" })),
        git: opt(
          Type.String({
            description:
              "a git revision (HEAD, HEAD~1, a branch, a commit): the file as committed there (the open machine's file unless path is given)",
          }),
        ),
        content: opt(
          Type.String({
            description:
              "the other version's file contents instead of reading path or git (they then only name it in the reply)",
          }),
        ),
      },
      closed,
    ),
    annotations: { title: "Compare versions", readOnlyHint: true },
  },
  {
    name: "begin_work",
    description:
      "Say that you start a piece of work on the machine, before the first call that changes it: in the editor the user sees that an agent is working (and what on) and leaves the machine alone until end_work. Call it again when the work changes. Without it the first call of any tool counts as the start.",
    inputSchema: Type.Object(
      {
        what: Type.String({
          minLength: 1,
          maxLength: 80,
          description: "a few words for the user, e.g. adding the fault states",
        }),
      },
      closed,
    ),
    annotations: { title: "Begin work", readOnlyHint: true },
  },
  {
    name: "end_work",
    description:
      "Say that the work begun with begin_work is done, or that you stop to ask the user something: nothing more will change until you call a tool again, so the user may edit the machine. Call it before your final answer, also after a failure.",
    inputSchema: Type.Object({}, closed),
    annotations: { title: "End work", readOnlyHint: true },
  },
  {
    name: "find_commands",
    description:
      "Search the edit commands batch and call_command run: ids, what they do and their parameters. Without a query, lists them all.",
    inputSchema: Type.Object(
      {
        query: opt(Type.String()),
        limit: opt(Type.Integer({ minimum: 1, maximum: 50 })),
        detail: opt(Type.Boolean({ description: "include each command's JSON Schema" })),
      },
      closed,
    ),
    annotations: { title: "Find commands", readOnlyHint: true },
  },
  {
    name: "call_command",
    description:
      "Run one edit command on the current machine (one undo step). Prefer batch for several. machine (as for batch) makes sure it edits the machine you inspected.",
    inputSchema: Type.Object(
      {
        id: Type.String(),
        params: opt(Type.Object({}, { description: "the command's parameters" })),
        machine: opt(MachineT),
      },
      closed,
    ),
    annotations: { title: "Run command", destructiveHint: false },
  },
  {
    name: "batch",
    description:
      'Run edit commands in order as one undo step, all or nothing: the first failing step names itself and nothing is changed. A ref "$N" means the id step N (from 0) created. Reports what each step did and the design rule check\'s findings after. dry_run checks the steps without keeping them. Give machine (the name or file inspect_machine printed): ids repeat across machines, and in the editor the user may switch tabs between your calls; when the current machine is another one, nothing is changed.',
    inputSchema: Type.Object(
      { commands: Type.Array(StepT, { minItems: 1 }), dry_run: opt(Type.Boolean()), machine: opt(MachineT) },
      closed,
    ),
    annotations: { title: "Run commands", destructiveHint: false },
  },
  {
    name: "simulate",
    description:
      'Run the machine on the reference interpreter: reset, then each event in order; prints every exit, enter, transition, action call, signal and timer, and the active states after each event. Guards are false unless set in guards; a step {"guards": {...}} changes them between events. as_trace returns the run as a conformance trace (JSON, the tests/traces format: each step\'s calls as expect, the active states) to save next to the model and replay with run_trace or `ufsm trace`. Read-only.',
    inputSchema: Type.Object(
      {
        events: Type.Array(
          Type.Union([
            Type.String({ description: "an event name" }),
            Type.Object({ guards: Type.Record(Type.String(), Type.Boolean()) }, closed),
          ]),
        ),
        guards: opt(Type.Record(Type.String(), Type.Boolean(), { description: "initial guard values" })),
        signal_queue: opt(Type.Integer({ minimum: 1 })),
        max_microsteps: opt(Type.Integer({ minimum: 1 })),
        as_trace: opt(Type.Boolean({ description: "return the run as trace JSON instead of the printed steps" })),
        trace_model: opt(
          Type.String({
            description:
              "the trace's model: the model file relative to where the trace is saved (default its file name)",
          }),
        ),
        trace_doc: opt(Type.String({ description: "the trace's doc: what it shows" })),
      },
      closed,
    ),
    annotations: { title: "Simulate", readOnlyHint: true },
  },
  {
    name: "run_trace",
    description:
      "Replay a conformance trace (the JSON object of a tests/traces file, or what simulate with as_trace gave) on the current machine with the reference interpreter, and report passed or each failing step with expected and actual calls. The trace's model path is not read (and may be left out): it runs on the current machine. Read-only.",
    inputSchema: Type.Object(
      {
        trace: Type.Object(
          {},
          { description: '{"model": "...", "options"?: {...}, "steps": [{"reset": true, "expect": [...]}, ...]}' },
        ),
      },
      closed,
    ),
    annotations: { title: "Run trace", readOnlyHint: true },
  },
  {
    name: "screenshot",
    description:
      "A picture of one sheet as it is drawn: look at it after laying out a machine, to judge readability (crossing lines, labels on top of each other, cramped states). Read-only.",
    inputSchema: Type.Object(
      {
        sheet: opt(Type.Integer({ minimum: 1, description: "sheet number (default 1, the root)" })),
        element: opt(Type.String({ description: "show the sheet this element is drawn on" })),
        frame: opt(Type.Boolean({ description: "draw the drawing frame and title block (default false)" })),
        width: opt(Type.Integer({ minimum: 200, maximum: 4000, description: "PNG width in pixels (default 1600)" })),
      },
      closed,
    ),
    annotations: { title: "Screenshot", readOnlyHint: true },
  },
  {
    name: "undo",
    description: "Undo the last change to the current machine (a batch is one change).",
    inputSchema: Type.Object({}, closed),
    annotations: { title: "Undo" },
  },
  {
    name: "redo",
    description: "Redo the last undone change.",
    inputSchema: Type.Object({}, closed),
    annotations: { title: "Redo" },
  },
  {
    name: "new_machine",
    description: "Start a new, empty machine (not saved until save). It becomes the current machine.",
    inputSchema: Type.Object(
      { name: Type.String({ description: "the machine's name: an identifier, it names the generated code" }) },
      closed,
    ),
    annotations: { title: "New machine" },
  },
  {
    name: "open",
    description: "Open a .ufsm file (v0 files are converted in memory). It becomes the current machine.",
    inputSchema: Type.Object({ path: Type.String({ description: "absolute path" }) }, closed),
    annotations: { title: "Open" },
  },
  {
    name: "save",
    description:
      "Save the current machine in canonical form, where it came from or to path (a .ufsm file; an existing file is replaced).",
    inputSchema: Type.Object({ path: opt(Type.String({ description: "absolute path of a .ufsm file" })) }, closed),
    annotations: { title: "Save", destructiveHint: true },
  },
  {
    name: "generate",
    description:
      "Generate code for the current machine (checked first: errors stop it). target defaults to the machine's; files go to out (relative to the model's folder), else the target's configured output folder, else the model's folder. preview returns the code instead of writing it.",
    inputSchema: Type.Object(
      {
        target: opt(Type.Enum([...CODE_TARGETS])),
        out: opt(Type.String()),
        preview: opt(Type.Boolean()),
      },
      closed,
    ),
    annotations: { title: "Generate code", destructiveHint: true },
  },
];

// ---------------------------------------------------------------- calling them

const NO_MACHINE = "no machine is open: new_machine or open first";

function stepsText(results: { text: string }[], declared: { kind: string; name: string }[]): string {
  const lines = results.map((r, i) => `${i}: ${r.text}`);
  if (declared.length) lines.push(`declared: ${declared.map((d) => `${d.kind} ${d.name}`).join(", ")}`);
  return lines.join("\n");
}

const key = (d: Diagnostic): string => `${d.severity}|${d.code}|${d.id ?? ""}|${d.message}`;

/** The design rule check's readability warnings (check/readability.ts): mostly from provisional placement. */
const READABILITY_CODES: ReadonlySet<string> = new Set([
  "label-overlap",
  "label-over-state",
  "line-through-state",
  "route-jog",
  "states-too-close",
  "label-across-border",
  "lines-overlap",
  "line-over-label",
  "line-along-border",
]);
/** More new readability warnings than this in one batch are summed up in one line. */
const READABILITY_LIST_MAX = 5;

/**
 * The findings after a change, with the ones it introduced first. When a change adds more than READABILITY_LIST_MAX
 * readability warnings (a machine built before layout.region ran), they are one line of counts per code;
 * inspect_machine lists them all.
 */
function findingsAfter(before: UfsmDocument, after: UfsmDocument): string {
  const old = new Set(checkV1(before).map(key));
  const index = indexV1(after);
  const now = checkV1(after, index);
  const fresh = now.filter((d) => !old.has(key(d)));
  const gone = old.size - (now.length - fresh.length);
  const count = (s: string) => now.filter((f) => f.severity === s).length;
  const lines = [
    `problems now: ${count("error")} errors, ${count("warning")} warnings${gone > 0 ? ` (${gone} fixed)` : ""}`,
  ];
  const readability = fresh.filter((d) => READABILITY_CODES.has(d.code));
  const collapse = readability.length > READABILITY_LIST_MAX;
  for (const d of fresh)
    if (!collapse || !READABILITY_CODES.has(d.code)) lines.push(`  new: ${diagnosticLine(index, d)}`);
  if (collapse) {
    const per = new Map<string, number>();
    for (const d of readability) per.set(d.code, (per.get(d.code) ?? 0) + 1);
    lines.push(
      `  new: ${readability.length} readability warnings (${[...per].map(([c, n]) => `${c} ${n}`).join(", ")}): run layout.region on the region, then look at a screenshot; inspect_machine lists them`,
    );
  }
  const left = now.filter((d) => old.has(key(d)) && d.severity === "error");
  for (const d of left) lines.push(`  still: ${diagnosticLine(index, d)}`);
  return lines.join("\n");
}

/** How a machine is named in messages: `"dimmer" (file /x/dimmer.ufsm)`. */
function machineText(m: AgentMachine): string {
  return `${JSON.stringify(m.doc.name)} (${m.path ? `file ${m.path}` : "not saved yet"})`;
}

const normPath = (p: string): string => {
  const s = p.trim().replace(/\\/g, "/");
  return /^[a-z]:\//i.test(s) ? s.toLowerCase() : s;
};

/** Whether `want` (a machine's name, its file's path or file name) names machine `m`. */
export function namesMachine(m: AgentMachine, want: string): boolean {
  const w = want.trim();
  if (w === m.doc.name) return true;
  if (!m.path) return false;
  const p = normPath(m.path),
    q = normPath(w);
  return p === q || (!q.includes("/") && p.split("/").pop() === q);
}

function runEdit(host: AgentHost, steps: Step[], dryRun: boolean, machine?: string): ToolResult {
  const cur = host.current();
  if (!cur) return fail(NO_MACHINE);
  if (machine !== undefined && !namesMachine(cur, machine))
    return fail(
      `the current machine is ${machineText(cur)}, not ${JSON.stringify(machine)}; nothing was changed. In the editor the user may have switched tabs: inspect_machine shows the current one; ask the user, or give machine ${JSON.stringify(cur.doc.name)} if that is the one to edit`,
    );
  const before = cur.doc;
  try {
    if (dryRun) {
      const work = JSON.parse(JSON.stringify(before)) as UfsmDocument; // documents are plain JSON
      const out = runSteps(work, steps);
      return text(`dry run, nothing kept:\n${stepsText(out.results, out.declared)}\n${findingsAfter(before, work)}`);
    }
    const out = host.edit((doc) => runSteps(doc, steps));
    host.edited?.([...new Set(out.results.flatMap((r) => [...(r.id !== undefined ? [r.id] : []), ...(r.ids ?? [])]))]);
    const after = host.current()!.doc;
    return text(`${stepsText(out.results, out.declared)}\n${findingsAfter(before, after)}`);
  } catch (e) {
    if (e instanceof StepError)
      return fail(
        `step ${e.index} (${e.command}) failed: ${e.message}\nnothing was changed${e.index === 1 ? " (step 0 was rolled back)" : e.index > 1 ? ` (steps 0-${e.index - 1} were rolled back)` : ""}`,
      );
    throw e;
  }
}

type Args = Record<string, unknown>;

/** More changed lines than this in a note about the user's changes are counted, not listed. */
const USER_CHANGE_LINES = 12;

/**
 * What an agent is told when the user did something between two of its calls, or undefined when that left the machine
 * as it was (an edit undone again). What the agent knows of the machine may be wrong now, ids and boxes included.
 */
export function userChangeNote(change: UserChange, current: AgentMachine | undefined): string | undefined {
  if (change.kind === "switched")
    return `note: the user made another machine the current one since your last call${current ? `: ${machineText(current)}` : " (none is open now)"}. inspect_machine before you go on.`;
  if (!current) return undefined;
  const c = compareDocuments(change.before, current.doc);
  const all = [...c.model, ...c.docs, ...c.drawing];
  if (all.length === 0) return undefined;
  const lines = all.slice(0, USER_CHANGE_LINES).map((s) => `  ${s}`);
  if (all.length > lines.length) lines.push(`  and ${all.length - lines.length} more`);
  return [
    `note: the user changed the machine since your last call (${c.model.length ? "the model too" : "the drawing only"}):`,
    ...lines,
    "What you knew of it may no longer hold (ids, boxes, what is there): inspect_machine before you go on, and keep the user's changes.",
  ].join("\n");
}

/** Whether a call changes the machine by what the agent knew of it (refused once after a change by the user). */
function editsMachine(name: string, a: Args): boolean {
  return (name === "batch" && a["dry_run"] !== true) || name === "call_command" || name === "undo" || name === "redo";
}

/** Run one tool. Unknown tools and bad arguments come back as error results, not exceptions. */
export async function callTool(host: AgentHost, name: string, args: Args = {}): Promise<ToolResult> {
  const def = AGENT_TOOLS.find((t) => t.name === name);
  if (!def) return fail(`unknown tool '${name}'`);
  const problem = paramsProblem(def.inputSchema, args);
  if (problem) return fail(`${name}: ${problem}`);
  const change = host.userChange?.();
  const note = change && userChangeNote(change, host.current());
  if (note !== undefined && editsMachine(name, args))
    return fail(
      `${name} was not run, nothing was changed.\n${note}\nThen send it again if it still applies${name === "undo" || name === "redo" ? " (it would now undo or redo the user's change, not yours)" : ""}.`,
    );
  try {
    const result = await dispatch(host, name, args);
    return note === undefined ? result : { ...result, content: [...result.content, { type: "text", text: note }] };
  } catch (e) {
    if (e instanceof AgentError || e instanceof MachineError || e instanceof Error)
      return fail(`${name} failed: ${e.message}`);
    return fail(`${name} failed: ${String(e)}`);
  }
}

async function dispatch(host: AgentHost, name: string, a: Args): Promise<ToolResult> {
  const cur = host.current();
  switch (name) {
    case "inspect_machine": {
      if (!cur) return fail(NO_MACHINE);
      const index = indexV1(cur.doc);
      const root = typeof a["state"] === "string" ? resolveVertex(index, a["state"]) : undefined;
      const selection = host.selection?.();
      return text(
        describeMachine(index, checkV1(cur.doc, index), {
          layout: a["layout"] !== false,
          ...(root ? { root } : {}),
          file: { ...(cur.path ? { path: cur.path } : {}), dirty: cur.dirty },
          ...(selection ? { selection } : {}),
        }) + `\nmode: ${host.mode === "app" ? "the uFSM editor (the user sees every change)" : "headless"}`,
      );
    }
    case "compare": {
      if (!cur) return fail(NO_MACHINE);
      const path = typeof a["path"] === "string" ? a["path"] : undefined;
      const git = typeof a["git"] === "string" ? a["git"] : undefined;
      const source: VersionSource = { ...(path !== undefined ? { path } : {}), ...(git !== undefined ? { git } : {}) };
      let other: { text: string; label: string };
      if (typeof a["content"] === "string") other = { text: a["content"], label: versionLabel(source) };
      else if (path === undefined && git === undefined)
        return fail("compare needs path (a .ufsm file), git (a revision such as HEAD~1) or both");
      else if (!host.readVersion) return fail("this session cannot read other versions of a file: give content");
      else other = await host.readVersion(source);
      let before: UfsmDocument;
      try {
        before = loadModel(other.text).doc;
      } catch (e) {
        if (!(e instanceof UfsmFormatError)) throw e;
        return fail(`${other.label} is not a model this version of uFSM reads: ${e.message}`);
      }
      return text(comparisonText(compareDocuments(before, cur.doc), other.label));
    }
    case "begin_work":
      host.beginWork?.(String(a["what"]));
      return text("working; call end_work when you are done, or when you stop to ask the user");
    case "end_work":
      host.endWork?.();
      return text("done");
    case "find_commands": {
      const list = findCommands(
        String(a["query"] ?? ""),
        Number(a["limit"] ?? (a["query"] ? 8 : AGENT_COMMANDS.length)),
      );
      if (list.length === 0) return text("no command matches; find_commands without a query lists them all");
      const detail = a["detail"] === true;
      return text(
        list
          .map((c) =>
            detail ? `${c.id}: ${c.doc}\n${JSON.stringify(c.params)}` : `${commandSignature(c)}\n  ${c.doc}`,
          )
          .join("\n"),
      );
    }
    case "call_command": {
      const id = String(a["id"]);
      const machine = typeof a["machine"] === "string" ? a["machine"] : undefined;
      if (!agentCommand(id)) return runEdit(host, [{ command: id }], false, machine);
      return runEdit(host, [{ command: id, params: a["params"] ?? {} }], false, machine);
    }
    case "batch":
      return runEdit(
        host,
        a["commands"] as Step[],
        a["dry_run"] === true,
        typeof a["machine"] === "string" ? a["machine"] : undefined,
      );
    case "simulate": {
      if (!cur) return fail(NO_MACHINE);
      const errors = checkV1(cur.doc).filter((d) => d.severity === "error");
      if (errors.length) {
        const index = indexV1(cur.doc);
        return fail(
          `the machine has errors; fix them first:\n${errors.map((d) => `  ${diagnosticLine(index, d)}`).join("\n")}`,
        );
      }
      const opts = {
        ...(a["guards"] ? { guards: a["guards"] as Record<string, boolean> } : {}),
        ...(a["signal_queue"] !== undefined ? { signalQueue: Number(a["signal_queue"]) } : {}),
        ...(a["max_microsteps"] !== undefined ? { maxMicrosteps: Number(a["max_microsteps"]) } : {}),
      };
      if (a["as_trace"] !== true) return text(simulate(cur.doc, a["events"] as SimStep[], opts));
      const model =
        typeof a["trace_model"] === "string"
          ? a["trace_model"]
          : (cur.path?.split(/[\\/]/).pop() ?? `${cur.doc.name || "machine"}.ufsm`);
      const trace = simulateTrace(cur.doc, a["events"] as SimStep[], {
        ...opts,
        model,
        ...(typeof a["trace_doc"] === "string" ? { doc: a["trace_doc"] } : {}),
      });
      return text(formatTrace(trace));
    }
    case "run_trace": {
      if (!cur) return fail(NO_MACHINE);
      const errors = checkV1(cur.doc).filter((d) => d.severity === "error");
      if (errors.length) {
        const index = indexV1(cur.doc);
        return fail(
          `the machine has errors; fix them first:\n${errors.map((d) => `  ${diagnosticLine(index, d)}`).join("\n")}`,
        );
      }
      let trace: Trace;
      try {
        // the model is not read, so a trace without one is fine here
        trace = parseTrace(JSON.stringify({ model: "", ...(a["trace"] as object) }));
      } catch (e) {
        if (!(e instanceof UfsmFormatError)) throw e;
        return fail(`not a trace: ${e.message}`);
      }
      const r = replayTrace(cur.doc, trace);
      const n = `${r.steps} step${r.steps === 1 ? "" : "s"}`;
      if (r.passed) return text(`passed: ${n}`);
      const k = r.failures.length;
      return text(`failed: ${k} difference${k === 1 ? "" : "s"} in ${n}\n${r.failures.join("\n")}`);
    }
    case "screenshot": {
      if (!cur) return fail(NO_MACHINE);
      if (!host.screenshot) return fail("this session cannot draw pictures");
      const opts: ScreenshotOptions = {};
      if (a["sheet"] !== undefined) opts.sheet = Number(a["sheet"]);
      if (typeof a["element"] === "string") opts.element = resolveVertexOrId(cur.doc, a["element"]);
      if (a["frame"] !== undefined) opts.frame = a["frame"] === true;
      if (a["width"] !== undefined) opts.width = Number(a["width"]);
      const pic = await host.screenshot(opts);
      return { content: [{ type: "image", data: pic.data, mimeType: pic.mimeType }] };
    }
    case "undo":
      return host.undo() ? text("undone") : fail("nothing to undo");
    case "redo":
      return host.redo() ? text("redone") : fail("nothing to redo");
    case "new_machine":
      host.newMachine(String(a["name"]));
      return text(`new machine ${JSON.stringify(a["name"])}: empty; add an initial state and states with batch`);
    case "open": {
      await host.open(String(a["path"]));
      const m = host.current()!;
      const index = indexV1(m.doc);
      const n = checkV1(m.doc, index);
      return text(
        `opened ${m.path ?? String(a["path"])}: ${index.vertices.size} vertices, ${index.transitions.size} transitions, ${n.filter((d) => d.severity === "error").length} errors, ${n.filter((d) => d.severity === "warning").length} warnings`,
      );
    }
    case "save": {
      if (!cur) return fail(NO_MACHINE);
      const path = await host.save(typeof a["path"] === "string" ? a["path"] : undefined);
      return text(`saved ${path}`);
    }
    case "generate": {
      if (!cur) return fail(NO_MACHINE);
      const t = a["target"];
      const target = isCodeTarget(t) ? t : selectedTarget(cur.doc);
      const code = generateFiles(cur.doc, target);
      const notes = code.problems.length ? `\nnotes: ${code.problems.join("; ")}` : "";
      if (a["preview"] === true) return text(code.files.map((f) => `===== ${f.name}\n${f.text}`).join("\n") + notes);
      const dir = typeof a["out"] === "string" ? a["out"] : (targetOut(cur.doc, target) ?? ".");
      const written = await host.writeGenerated(dir, code.files);
      return text(`generated ${target}: ${written.join(", ")}${notes}`);
    }
  }
  return fail(`unknown tool '${name}'`);
}

/** How compare names a version it was handed as content. */
function versionLabel(s: VersionSource): string {
  if (s.git !== undefined) return `${s.git}:${s.path ?? "the machine's file"}`;
  return s.path ?? "the given version";
}

function resolveVertexOrId(doc: UfsmDocument, ref: string): Id {
  const index = indexV1(doc);
  if (index.regions.has(ref) || index.transitions.has(ref)) return ref;
  return resolveVertex(index, ref);
}
