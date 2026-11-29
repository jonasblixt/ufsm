// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Jonas Blixt <jonas@blxt.se>

/**
 * AI agents in the editor (docs/mcp.md). While Settings › Agents is on, the Rust shell listens for `ufsm mcp` and
 * forwards each tool call here; it runs on the active machine through the same core functions the headless server uses
 * (`callTool` from @ufsm/core/agent), so an agent's batch is one undo step in the open tab, drawn at once, and the user
 * can undo it. The status line says what the agent did.
 */
import { UFSM_VERSION, type UfsmDocument } from "@ufsm/core";
import {
  callTool,
  type AgentHost,
  type AgentMachine,
  type Picture,
  type ScreenshotOptions,
  type ToolResult,
} from "@ufsm/core/agent";
import { sheetOfRegion, sheetOfVertex, sheets } from "@ufsm/core/diagram";
import { newDocument } from "@ufsm/core/edit";
import type { App } from "./app";
import { exportTheme, sheetSvg } from "./export-svg";
import { agentChannel, writeGenerated, type AgentRequest } from "./platform";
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

export function createAgentController(app: App): AgentController {
  const ws = app.ws;
  let listening = false;
  let port: number | undefined;
  let error: string | undefined;
  let calls = 0;
  let attached = false;

  const active = (): DocSession => {
    const d = ws.active;
    if (!d) throw new Error("no machine is open in the editor: new_machine or open first");
    return d;
  };

  const host: AgentHost = {
    mode: "app",
    current: (): AgentMachine | undefined => {
      const d = ws.active;
      if (!d) return undefined;
      return { doc: d.history.current, ...(d.path ? { path: d.path } : {}), dirty: d.dirty };
    },
    edit: <R>(recipe: (doc: UfsmDocument) => R): R => {
      const d = active();
      if (d.history.editing) throw new Error("the user is dragging something in the editor; try again in a moment");
      let out: R | undefined;
      // Immer refuses a recipe that changes the draft and returns a value: keep the value aside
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
      await app.files.openPath(path);
    },
    save: (path) => app.files.saveTo(path),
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
  };

  const run = async (name: string, args: Record<string, unknown>): Promise<ToolResult> => {
    const result = await callTool(host, name, args);
    calls++;
    const what = describeCall(name, args);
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

  const attach = async (): Promise<void> => {
    if (attached) return;
    attached = true;
    await agentChannel.onRequest((req) => {
      handle(req).then(
        (result) => agentChannel.reply(req.rid, { result }),
        (e: unknown) => agentChannel.reply(req.rid, { error: e instanceof Error ? e.message : String(e) }),
      );
    });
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
    host,
    run,
    setEnabled: async (on) => {
      if (!agentChannel.available) {
        error = on ? "only the desktop app can let agents connect" : undefined;
        ws.changed("shell");
        return;
      }
      try {
        if (on) {
          await attach();
          port = (await agentChannel.start()).port;
          listening = true;
          error = undefined;
        } else {
          await agentChannel.stop();
          listening = false;
          port = undefined;
        }
      } catch (e) {
        listening = false;
        port = undefined;
        error = String(e);
      }
      ws.changed("shell");
    },
  };
}

/** The sheet an agent asked for: a number, the sheet showing an element, or the one shown. */
function sheetFor(d: DocSession, opts: ScreenshotOptions) {
  const index = d.index;
  if (opts.element) {
    if (index.vertices.has(opts.element)) return sheetOfVertex(index, opts.element);
    const r = index.regions.get(opts.element)?.region;
    if (r) return sheetOfRegion(index, r);
    const t = index.transitions.get(opts.element);
    if (t) return sheetOfVertex(index, t.from);
  }
  if (opts.sheet !== undefined) {
    const s = sheets(index)[opts.sheet - 1];
    if (!s) throw new Error(`there is no sheet ${opts.sheet} (the machine has ${sheets(index).length})`);
    return s.region;
  }
  return d.sheet;
}

/** A sheet as PNG: the File › Export SVG drawing (the theme's light colors), rasterized in the webview. */
async function screenshot(app: App, d: DocSession, opts: ScreenshotOptions): Promise<Picture> {
  const svg = sheetSvg(d.index, sheetFor(d, opts), {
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
