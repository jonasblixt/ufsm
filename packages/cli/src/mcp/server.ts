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
Build in a few batch calls (all or nothing; a failing step names itself). Name things instead of computing coordinates: elements by id or path (On/Dimming), declarations by name (declared on first use), placement with right_of/below. After each batch read the problems it reports, simulate to check the behaviour, and screenshot to judge how the diagram reads.`;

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
  // one request at a time, in order: tools change one document
  let queue: Promise<void> = Promise.resolve();

  const handle = async (req: Request): Promise<unknown> => {
    const p = req.params ?? {};
    switch (req.method) {
      case "initialize": {
        const asked = String(p["protocolVersion"] ?? "");
        return {
          protocolVersion: PROTOCOLS.includes(asked) ? asked : PROTOCOLS[0],
          capabilities: { tools: { listChanged: false }, resources: { listChanged: false } },
          serverInfo: { name: "ufsm", title: "uFSM", version: UFSM_VERSION },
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
        const name = String(p["name"] ?? "");
        const args = (p["arguments"] ?? {}) as Record<string, unknown>;
        if (name === SKILL_TOOL.name) return skillReference(args);
        if (![...AGENT_TOOLS].some((t) => t.name === name)) throw new RpcError(-32602, `unknown tool '${name}'`);
        try {
          return await (await opts.runner()).call(name, args);
        } catch (e) {
          // no editor to run it on, the link failed: a tool error the agent can read, not a protocol error
          const result: ToolResult = {
            content: [{ type: "text", text: e instanceof Error ? e.message : String(e) }],
            isError: true,
          };
          return result;
        }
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
      if (!(e instanceof RpcError))
        process.stderr.write(`ufsm mcp: ${e instanceof Error ? (e.stack ?? message) : message}\n`);
      send({ jsonrpc: "2.0", id: msg.id, error: { code, message } });
    }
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
    const msgs = Array.isArray(parsed) ? parsed : [parsed];
    for (const m of msgs) queue = queue.then(() => onMessage(m as Request));
  });
  return new Promise((done) => rl.on("close", () => void queue.then(done)));
}
