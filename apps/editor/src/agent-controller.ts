// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Jonas Blixt <jonas@blxt.se>

/**
 * AI agents in the editor (docs/mcp.md). While Settings › Agents is on, the Rust shell listens for `ufsm mcp` and
 * forwards each tool call here; it runs on the active machine through the same core functions the headless server uses
 * (`callTool` from @ufsm/core/agent), so an agent's batch is one undo step in the open tab, drawn at once, and the user
 * can undo it. The status line says what the agent did, and what a batch created or changed is selected. The status
 * bar shows a marker ("MCP" with a green dot) while an agent is connected; the dot blinks while a call runs.
 *
 * An agent is "working" from its first call (or begin_work, which also says what on) until end_work, until no call
 * came for WORK_IDLE_MS, or until the last agent disconnects: the marker pulses meanwhile, so the user knows the
 * machine may change. What the user changes between two calls anyway is told to the agent with its next reply, and an
 * edit sent without having seen it is refused once (core's userChangeNote).
 */
import { UFSM_VERSION, type Id, type Region, type UfsmDocument } from "@ufsm/core";
import { annotationSheet, isAnnotation, sheetOfVertex } from "@ufsm/core/diagram";
import {
  callTool,
  type AgentHost,
  type AgentMachine,
  type Picture,
  type ScreenshotOptions,
  screenshotSheet,
  type ToolResult,
} from "@ufsm/core/agent";
import { newDocument } from "@ufsm/core/edit";
import type { App } from "./app";
import { exportTheme, sheetSvg } from "./export-svg";
import { agentChannel, isModelPath, samePath, writeGenerated, type AgentRequest } from "./platform";
import { canvasSvgMeasure } from "./render";
import type { DocSession } from "./session";

export interface AgentController {
  /** Listening for agents (Settings › Agents is on and the shell started the channel). */
  readonly listening: boolean;
  /** The port the shell listens on, while listening. */
  readonly port: number | undefined;
  /** Why the channel could not start, if it could not. */
  readonly error: string | undefined;
  /** Requests answered since the start. */
  readonly calls: number;
  /** Requests being answered now (the status bar's marker blinks while there are any, and briefly after each). */
  readonly running: number;
  /**
   * An agent is in the middle of a piece of work and may change the machine: `what` is what begin_work said (empty
   * when the agent only called tools). Undefined when no agent works.
   */
  readonly working: { readonly what: string } | undefined;
  /** Agents connected now (past the shell's token check). */
  readonly clients: number;
  /** Start or stop listening (the setting changed, or settings were read at start). */
  setEnabled(on: boolean): Promise<void>;
  /** The host the tools act on. */
  readonly host: AgentHost;
  /** Run one tool as an agent's request does (the status line says what it did); window.ufsm.agentCall uses it. */
  run(name: string, args: Record<string, unknown>): Promise<ToolResult>;
}

/** Short description of a tool call for the status line. */
function describeCall(name: string, args: Record<string, unknown>): string {
  if (name === "batch") {
    const n = Array.isArray(args["commands"]) ? args["commands"].length : 0;
    return `batch of ${n} command${n === 1 ? "" : "s"}${args["dry_run"] === true ? " (dry run)" : ""}`;
  }
  if (name === "call_command") return String(args["id"] ?? "command");
  return name.replace(/_/g, " ");
}

/** A tool's result as text for the status line (its first line). */
const firstLine = (r: { content: { type: string; text?: string }[] }): string =>
  (r.content.find((c) => c.type === "text")?.text ?? "").split("\n", 1)[0] ?? "";

/** The machines open in the editor, as far as an agent's save needs them. */
interface OpenMachine {
  path?: string | undefined;
  fileName: string;
}

/**
 * Why an agent may not save `active` to `path` (for a save without a path: the active machine's own file): another
 * tab has that file open, and would be left showing an old copy (saving over it from that tab later would undo the
 * agent's file). Saving a machine to its own file is fine while no other tab has it.
 */
export function saveConflict(
  open: readonly OpenMachine[],
  active: OpenMachine,
  path: string | undefined,
): string | undefined {
  if (path === undefined) return undefined;
  const other = open.find((d) => d !== active && d.path !== undefined && samePath(d.path, path));
  return (
    other &&
    `${path} is open in another tab of the editor (${other.fileName}); saving over it would leave that tab out of date. Save to another path, or ask the user to close that tab first`
  );
}

/** An agent that called nothing for this long is taken to be done (it was interrupted, or forgot end_work). */
export const WORK_IDLE_MS = 120_000;

export function createAgentController(app: App): AgentController {
  const ws = app.ws;
  let listening = false;
  let port: number | undefined;
  let error: string | undefined;
  let calls = 0;
  let running = 0;
  let clients = 0;
  let working: { what: string } | undefined;
  let idle: number | undefined;
  /** The machine as the agent's last call left it: what the user did since is told with the next reply. */
  let seen: { session: DocSession | undefined; doc: UfsmDocument | undefined } | undefined;
  /** The shell's events listened to (a failed attach is tried again at the next start, without listening twice). */
  const attached = { requests: false, clients: false };
  /** What the setting asks for last, and the calls of setEnabled in order (each waits for the one before). */
  let wanted = false;
  let applying: Promise<void> = Promise.resolve();

  const active = (): DocSession => {
    const d = ws.active;
    if (!d) throw new Error("no machine is open in the editor: new_machine or open first");
    return d;
  };

  /** The user is in the middle of something on the canvas (a drag, a line being drawn, text being typed). */
  const busy = (d: DocSession): boolean => {
    const t = app.tools;
    return (
      d.history.editing ||
      app.textEdit.active ||
      t.drag !== undefined ||
      t.link !== undefined ||
      t.arrow !== undefined ||
      t.lasso !== undefined ||
      t.placing !== undefined
    );
  };

  /**
   * Select what an agent's edit created or changed, so the user sees it: the vertices, transitions and annotations
   * among `ids` (an internal transition, timer or region shows as its state; deleted elements and declarations are
   * left out). They are selected on the sheet shown; when none is on it, the sheet with most of them is shown instead.
   * Nothing changes while the user is busy on the canvas, or when nothing can be shown.
   */
  const showEdited = (ids: Id[]): void => {
    const d = ws.active;
    if (!d || busy(d)) return;
    const index = d.index;
    const bySheet = new Map<Region, Id[]>();
    const seen = new Set<Id>();
    for (const id of ids) {
      let shown: Id | undefined;
      let sheet: Region | undefined;
      if (index.transitions.has(id)) {
        shown = id;
        sheet = sheetOfVertex(index, index.transitions.get(id)!.from);
      } else if (isAnnotation(index, id)) {
        shown = id;
        sheet = annotationSheet(index, id);
      } else {
        shown = index.vertices.has(id)
          ? id
          : (index.internals.get(id)?.state.id ?? index.timers.get(id)?.state.id ?? index.regions.get(id)?.owner?.id);
        if (shown !== undefined && index.vertices.has(shown)) sheet = sheetOfVertex(index, shown);
      }
      if (shown === undefined || sheet === undefined || seen.has(shown)) continue;
      seen.add(shown);
      bySheet.set(sheet, [...(bySheet.get(sheet) ?? []), shown]);
    }
    let sheet: Region | undefined = bySheet.has(d.sheet) ? d.sheet : undefined;
    for (const [s, list] of bySheet) if (!sheet || list.length > bySheet.get(sheet)!.length) sheet = s;
    if (!sheet) return;
    if (sheet !== d.sheet) app.nav.showSheet(sheet);
    ws.select(bySheet.get(sheet)!);
  };

  const stopIdle = (): void => {
    if (idle !== undefined) window.clearTimeout(idle);
    idle = undefined;
  };

  /** No agent works any more (end_work, the idle time, the last agent gone, the channel stopped). */
  const endWork = (): void => {
    stopIdle();
    if (!working) return;
    working = undefined;
    ws.changed("shell");
  };

  /** The idle time starts over (after every call; never while one runs). */
  const restartIdle = (): void => {
    stopIdle();
    if (working && running === 0) idle = window.setTimeout(endWork, WORK_IDLE_MS);
  };

  const remember = (): void => {
    const d = ws.active;
    seen = { session: d, doc: d?.history.current };
  };

  const host: AgentHost = {
    mode: "app",
    userChange: () => {
      const was = seen;
      seen = undefined; // told once; the call's end remembers the machine again
      if (!was) return undefined;
      const d = ws.active;
      if (d !== was.session) return { kind: "switched" };
      return d && was.doc && d.history.current !== was.doc ? { kind: "edited", before: was.doc } : undefined;
    },
    beginWork: (what) => {
      working = { what };
    },
    endWork,
    current: (): AgentMachine | undefined => {
      const d = ws.active;
      if (!d) return undefined;
      return { doc: d.history.current, ...(d.path ? { path: d.path } : {}), dirty: d.dirty };
    },
    edit: <R>(recipe: (doc: UfsmDocument) => R): R => {
      const d = active();
      if (d.history.editing) throw new Error("the user is dragging something in the editor; try again in a moment");
      let out: R | undefined;
      // Immer refuses a recipe that changes the draft and returns a value: keep the value aside. A recipe that throws
      // (a failing batch) changes nothing and leaves no edit open (History.edit).
      if (d.edit((draft) => void (out = recipe(draft)))) ws.changed("document");
      return out as R;
    },
    undo: () => {
      const d = active();
      if (!d.undo()) return false;
      ws.changed("document");
      return true;
    },
    redo: () => {
      const d = active();
      if (!d.redo()) return false;
      ws.changed("document");
      return true;
    },
    open: async (path) => {
      if (!isModelPath(path)) throw new Error(`${path} is not a model file: a model file ends in .ufsm`);
      await app.files.openPath(path);
    },
    save: async (path) => {
      const d = active();
      const target = path ?? d.path;
      if (target !== undefined && !isModelPath(target))
        throw new Error(`${target} is not a model file: a model file ends in .ufsm`);
      const conflict = saveConflict(ws.sessions, d, target);
      if (conflict) throw new Error(conflict);
      return app.files.saveTo(path);
    },
    newMachine: (name) => {
      // named by the agent: not an untitled placeholder, so the first save keeps the name
      app.files.showModel({ doc: newDocument(name), sourceVersion: 1, notes: [] }, `${name}.ufsm`, undefined);
    },
    writeGenerated: async (dir, files) => {
      const d = active();
      if (!d.path) throw new Error("save the machine first: generated files go next to it");
      const w = await writeGenerated(d.path, dir, files, false);
      if (w.kind === "outside")
        throw new Error(`${w.dir} is outside the model's folder; the editor writes generated code only below it`);
      const sep = w.dir.includes("\\") ? "\\" : "/";
      return files.map((f) => `${w.dir}${w.dir.endsWith(sep) ? "" : sep}${f.name}`);
    },
    selection: () => [...(ws.active?.selection ?? [])],
    screenshot: (opts) => screenshot(app, active(), opts),
    edited: (ids) => {
      try {
        showEdited(ids);
      } catch (e) {
        console.error(e); // the edit stands; only the selection failed
      }
    },
  };

  const run = async (name: string, args: Record<string, unknown>): Promise<ToolResult> => {
    running++;
    stopIdle();
    if (name !== "end_work") working ??= { what: "" }; // any call starts the work when begin_work was left out
    ws.changed("shell");
    let result: ToolResult;
    try {
      result = await callTool(host, name, args);
    } finally {
      running--;
      remember();
      restartIdle();
    }
    calls++;
    const what =
      name === "begin_work"
        ? `working on: ${String(args["what"] ?? "")}`
        : name === "end_work"
          ? "done"
          : describeCall(name, args);
    ws.say(result.isError ? `Agent: ${what} failed: ${firstLine(result)}` : `Agent: ${what}`);
    return result;
  };

  const handle = async (req: AgentRequest): Promise<unknown> => {
    switch (req.method) {
      case "hello":
        return { app: "uFSM", version: UFSM_VERSION, machine: ws.active?.history.current.name ?? null };
      case "tools/call": {
        const p = (req.params ?? {}) as { name?: string; arguments?: Record<string, unknown> };
        return run(String(p.name ?? ""), p.arguments ?? {});
      }
      default:
        throw new Error(`unknown method ${req.method}`);
    }
  };

  /** Listen for the shell's events, once (only ever called by `apply`, one call at a time). */
  const attach = async (): Promise<void> => {
    if (!attached.requests) {
      await agentChannel.onRequest((req) => {
        handle(req).then(
          (result) => agentChannel.reply(req.rid, { result }),
          (e: unknown) => agentChannel.reply(req.rid, { error: e instanceof Error ? e.message : String(e) }),
        );
      });
      attached.requests = true;
    }
    if (!attached.clients) {
      await agentChannel.onClients((n) => setClients(n));
      attached.clients = true;
    }
  };

  const setClients = (n: number): void => {
    if (n === clients) return;
    clients = n;
    if (n === 0) {
      endWork();
      seen = undefined; // the next agent starts without a picture of the machine
    }
    ws.changed("shell");
  };

  /** Start or stop the shell's channel (never two at once: setEnabled chains the calls). */
  const apply = async (on: boolean): Promise<void> => {
    if (!agentChannel.available) {
      error = on ? "only the desktop app can let agents connect" : undefined;
      ws.changed("shell");
      return;
    }
    try {
      if (on) {
        await attach();
        const status = await agentChannel.start();
        port = status.port;
        clients = status.clients;
        listening = true;
        error = undefined;
      } else {
        await agentChannel.stop();
        listening = false;
        port = undefined;
        clients = 0; // the shell closed every connection (their last events may still come)
        endWork();
        seen = undefined;
      }
    } catch (e) {
      listening = false;
      port = undefined;
      clients = 0;
      error = String(e);
    }
    ws.changed("shell");
  };

  return {
    get listening() {
      return listening;
    },
    get port() {
      return port;
    },
    get error() {
      return error;
    },
    get calls() {
      return calls;
    },
    get running() {
      return running;
    },
    get working() {
      return working;
    },
    get clients() {
      return clients;
    },
    host,
    run,
    // On, then off before the start has finished, must end stopped: each call waits for the one before, and one that a
    // later call has overridden is skipped (only the last wish is applied).
    setEnabled: (on) => {
      wanted = on;
      applying = applying.then(() => (wanted === on ? apply(on) : undefined)).catch((e: unknown) => console.error(e));
      return applying;
    },
  };
}

/** A sheet as PNG: the File › Export SVG drawing (the theme's light colors), rasterized in the webview. */
async function screenshot(app: App, d: DocSession, opts: ScreenshotOptions): Promise<Picture> {
  const svg = sheetSvg(d.index, screenshotSheet(d.index, opts, d.sheet), {
    frame: opts.frame === true,
    theme: exportTheme(app.settings.settings.theme),
    measure: canvasSvgMeasure(),
    ...(d.untitled ? {} : { fileName: d.fileName }),
  });
  const img = new Image();
  img.src = `data:image/svg+xml;charset=utf-8,${encodeURIComponent(svg)}`;
  await img.decode();
  const w = Math.round(opts.width ?? 1600);
  const h = Math.max(1, Math.round((w * img.naturalHeight) / Math.max(1, img.naturalWidth)));
  const canvas = document.createElement("canvas");
  canvas.width = w;
  canvas.height = h;
  const ctx = canvas.getContext("2d");
  if (!ctx) throw new Error("no canvas to draw on");
  ctx.drawImage(img, 0, 0, w, h);
  return { data: canvas.toDataURL("image/png").split(",")[1] ?? "", mimeType: "image/png" };
}
