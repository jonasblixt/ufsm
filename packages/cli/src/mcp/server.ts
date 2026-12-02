// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Jonas Blixt <jonas@blxt.se>

/**
 * `ufsm mcp`: a Model Context Protocol server over stdio (JSON-RPC 2.0, one message per line). The tools come from
 * @ufsm/core/agent and run on a ToolRunner (the headless session, or the running editor); the bundled skills (how to
 * build a machine, the style guide) are served here, as the skill_reference tool and as resources. stdout carries only
 * protocol messages; diagnostics go to stderr.
 */
import { createInterface } from "node:readline";
import type { Readable, Writable } from "node:stream";
import { AGENT_TOOLS, callTool, type AgentHost, type ToolResult } from "@ufsm/core/agent";
import { UFSM_VERSION } from "@ufsm/core";
import { SKILL_TOOL, listSkillResources, readSkillResource, skillReference } from "./skills";

/** Protocol revisions this server speaks, newest first. */
const PROTOCOLS = ["2025-06-18", "2025-03-26", "2024-11-05"];

export const INSTRUCTIONS = `uFSM draws hierarchical state machines (UML statecharts) and generates code from them (C, C++, C#, Python, TypeScript, Rust, Go).
Start: call skill_reference {} for the workflow and skill_reference {"file": "style-guide.md"} before building or restyling a machine. Then inspect_machine to see what is open.
Build in a few batch calls (all or nothing; a failing step names itself). Name things instead of computing coordinates: elements by id or path (On/Dimming), declarations by name (declared on first use), placement with right_of/below. After each batch read the problems it reports, simulate to check the behaviour, and screenshot to judge how the diagram reads.
The user may be watching in the editor and can edit too: call begin_work before the first change of a piece of work and end_work when you are done or stop to ask something. A reply that ends with a note that the user changed the machine means what you knew is out of date: inspect_machine, then go on from what is there.`;

interface Request {
  jsonrpc: "2.0";
  id?: string | number | null;
  method: string;
  params?: Record<string, unknown>;
}

/** Where tool calls run: the headless session (callTool on a host) or the editor (over the control channel). */
export interface ToolRunner {
  call(name: string, args: Record<string, unknown>): Promise<ToolResult>;
}

/** A runner for an AgentHost in this process. */
export const hostRunner = (host: AgentHost): ToolRunner => ({ call: (name, args) => callTool(host, name, args) });

export interface ServerOptions {
  /** Where the next call runs; asked per call, so a server can move from headless to the editor. Throws to refuse. */
  runner: () => Promise<ToolRunner> | ToolRunner;
  input: Readable;
  output: Writable;
  /** Extra text for the instructions (which mode the server is in). */
  modeNote?: string;
  /** Diagnostics (default: stderr). */
  log?: (line: string) => void;
  /** The version in serverInfo (default UFSM_VERSION); from a checkout it names the commit (code-version.ts). */
  version?: string;
  /**
   * Asked after each tool call: a line to append to its reply (that the server runs older code than its checkout), or
   * undefined. It must be cheap, and say a thing once.
   */
  notice?: () => Promise<string | undefined>;
}

/** `result` with `line` appended to its last text (or as a text block of its own after a picture). */
export function withNote(result: ToolResult, line: string): ToolResult {
  const content = [...result.content];
  const last = content[content.length - 1];
  if (last?.type === "text") content[content.length - 1] = { type: "text", text: `${last.text}\n\n${line}` };
  else content.push({ type: "text", text: line });
  return { ...result, content };
}

class RpcError extends Error {
  constructor(
    readonly code: number,
    message: string,
  ) {
    super(message);
  }
}

/** Serve until the input ends. */
export function serve(opts: ServerOptions): Promise<void> {
  const send = (msg: unknown): void => {
    opts.output.write(JSON.stringify(msg) + "\n");
  };
  const rl = createInterface({ input: opts.input, crlfDelay: Infinity });
  const log = opts.log ?? ((message: string): void => void process.stderr.write(`ufsm mcp: ${message}\n`));
  // tool calls one at a time, in order: they change one document, and in the editor one can wait minutes for the
  // user; everything else is answered at once, so a client's ping or list never waits behind them
  let queue: Promise<void> = Promise.resolve();
  const running = new Set<Promise<void>>();
  /** `p` with its failure logged: one message that fails never stops the ones after it. */
  const guarded = (p: Promise<void>): Promise<void> =>
    p.catch((e: unknown) => log(e instanceof Error ? (e.stack ?? e.message) : String(e)));

  const toolCall = async (p: Record<string, unknown>): Promise<ToolResult> => {
    const name = String(p["name"] ?? "");
    const args = (p["arguments"] ?? {}) as Record<string, unknown>;
    if (name === SKILL_TOOL.name) return skillReference(args);
    if (![...AGENT_TOOLS].some((t) => t.name === name)) throw new RpcError(-32602, `unknown tool '${name}'`);
    try {
      return await (await opts.runner()).call(name, args);
    } catch (e) {
      // no editor to run it on, the link failed: a tool error the agent can read, not a protocol error
      return { content: [{ type: "text", text: e instanceof Error ? e.message : String(e) }], isError: true };
    }
  };

  const handle = async (req: Request): Promise<unknown> => {
    const p = req.params ?? {};
    switch (req.method) {
      case "initialize": {
        const asked = String(p["protocolVersion"] ?? "");
        return {
          protocolVersion: PROTOCOLS.includes(asked) ? asked : PROTOCOLS[0],
          capabilities: { tools: { listChanged: false }, resources: { listChanged: false } },
          serverInfo: { name: "ufsm", title: "uFSM", version: opts.version ?? UFSM_VERSION },
          instructions: INSTRUCTIONS + (opts.modeNote ? `\n${opts.modeNote}` : ""),
        };
      }
      case "ping":
        return {};
      case "tools/list":
        return {
          tools: [...AGENT_TOOLS, SKILL_TOOL].map((t) => ({
            name: t.name,
            title: t.annotations.title,
            description: t.description,
            inputSchema: t.inputSchema,
            annotations: t.annotations,
          })),
        };
      case "tools/call": {
        const result = await toolCall(p);
        const note = await opts.notice?.().catch(() => undefined);
        return note ? withNote(result, note) : result;
      }
      case "resources/list":
        return { resources: listSkillResources() };
      case "resources/templates/list":
        return { resourceTemplates: [] };
      case "resources/read": {
        const res = readSkillResource(String(p["uri"] ?? ""));
        if (!res) throw new RpcError(-32002, `resource not found: ${String(p["uri"])}`);
        return { contents: [res] };
      }
      case "prompts/list":
        return { prompts: [] };
      default:
        throw new RpcError(-32601, `method not found: ${req.method}`);
    }
  };

  const onMessage = async (msg: Request): Promise<void> => {
    const isRequest = msg.id !== undefined && msg.id !== null;
    if (!isRequest) return; // notifications (initialized, cancelled) need no answer
    try {
      const result = await handle(msg);
      send({ jsonrpc: "2.0", id: msg.id, result });
    } catch (e) {
      const code = e instanceof RpcError ? e.code : -32603;
      const message = e instanceof Error ? e.message : String(e);
      if (!(e instanceof RpcError)) log(e instanceof Error ? (e.stack ?? message) : message);
      send({ jsonrpc: "2.0", id: msg.id, error: { code, message } });
    }
  };

  /** Check one message's shape and run it: tool calls and resource reads in the queue, the rest at once. */
  const dispatch = (m: unknown): void => {
    if (m === null || typeof m !== "object" || Array.isArray(m)) {
      log(`ignored a message that is not an object: ${String(JSON.stringify(m)).slice(0, 80)}`);
      return;
    }
    const msg = m as Partial<Request>;
    const id = msg.id;
    const idOk = id === undefined || id === null || typeof id === "string" || typeof id === "number";
    if (!idOk || typeof msg.method !== "string") {
      // a request we cannot read; without an id (a notification, a reply) there is no one to answer
      if (id !== undefined && id !== null)
        send({ jsonrpc: "2.0", id: idOk ? id : null, error: { code: -32600, message: "invalid request" } });
      return;
    }
    const req = msg as Request;
    if (QUEUED.has(req.method)) {
      queue = guarded(queue.then(() => onMessage(req)));
      return;
    }
    const p = guarded(onMessage(req)).then(() => void running.delete(p));
    running.add(p);
  };

  rl.on("line", (line) => {
    if (line.trim() === "") return;
    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    } catch {
      send({ jsonrpc: "2.0", id: null, error: { code: -32700, message: "parse error" } });
      return;
    }
    for (const m of Array.isArray(parsed) ? parsed : [parsed]) dispatch(m);
  });
  return new Promise((done) => rl.on("close", () => void Promise.all([queue, ...running]).then(() => done())));
}

/** The methods that wait for the ones before them. */
const QUEUED = new Set(["tools/call", "resources/read"]);
