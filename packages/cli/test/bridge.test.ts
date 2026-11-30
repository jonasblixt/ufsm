// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Jonas Blixt <jonas@blxt.se>

/**
 * `ufsm mcp` and a running editor: a fake editor speaks the shell's control protocol (agents.rs: a hello line with the
 * token, then requests and replies by id) and runs the tools on a host of its own; the server, started as the CLI is,
 * must find it through the port and token files, forward to it, and stay with it.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:net";
import { tmpdir } from "node:os";
import { dirname, isAbsolute, join } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { callTool } from "@ufsm/core/agent";
import { EditorLink, editorConfigDir, editorEndpoint } from "../src/mcp/bridge";
import { HeadlessHost } from "../src/mcp/headless";

const repo = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "..");
const TOKEN = "f".repeat(64);

/** A fake editor on a free port; `seen` collects the requests it served. */
async function fakeEditor(): Promise<{ server: Server; port: number; host: HeadlessHost; seen: string[] }> {
  const host = new HeadlessHost();
  const seen: string[] = [];
  const server = createServer((socket) => {
    let greeted = false;
    createInterface({ input: socket }).on("line", (line) => {
      const msg = JSON.parse(line) as {
        token?: string;
        id?: number;
        method?: string;
        params?: { name: string; arguments: Record<string, unknown> };
      };
      if (!greeted) {
        greeted = true;
        if (msg.token !== TOKEN) {
          socket.end(JSON.stringify({ ok: false, error: "wrong token" }) + "\n");
          return;
        }
        socket.write(JSON.stringify({ ok: true, app: "uFSM", version: "test" }) + "\n");
        return;
      }
      seen.push(msg.params?.name ?? String(msg.method));
      void callTool(host, msg.params!.name, msg.params!.arguments).then((result) =>
        socket.write(JSON.stringify({ id: msg.id, result }) + "\n"),
      );
    });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const port = (server.address() as { port: number }).port;
  return { server, port, host, seen };
}

function configDir(port: number, token = TOKEN): string {
  const dir = mkdtempSync(join(tmpdir(), "ufsm-cfg-"));
  mkdirSync(join(dir, "control"));
  writeFileSync(join(dir, "control", "current.port"), String(port));
  writeFileSync(join(dir, "control", "token"), token);
  return dir;
}

/** Run `ufsm mcp` with requests on stdin; the replies by id, and what it wrote to stderr. */
async function mcp(env: Record<string, string>, requests: { method: string; params?: unknown }[], args: string[] = []) {
  const child = spawn(
    process.execPath,
    [
      join(repo, "node_modules", "tsx", "dist", "cli.mjs"),
      join(repo, "packages", "cli", "src", "main.ts"),
      "mcp",
      ...args,
    ],
    { env: { ...process.env, ...env }, stdio: ["pipe", "pipe", "pipe"] },
  );
  let out = "",
    err = "";
  child.stdout.on("data", (d: Buffer) => (out += d.toString()));
  child.stderr.on("data", (d: Buffer) => (err += d.toString()));
  requests.forEach((r, i) => child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id: i + 1, ...r }) + "\n"));
  child.stdin.end();
  const code = await new Promise<number | null>((r) => child.on("close", r));
  const replies = out
    .trim()
    .split("\n")
    .filter((l) => l)
    .map(
      (l) =>
        JSON.parse(l) as {
          id: number;
          result: { content?: { text: string }[]; isError?: boolean; instructions?: string };
        },
    );
  return { replies, err, code };
}
const call = (name: string, args: unknown = {}) => ({ method: "tools/call", params: { name, arguments: args } });

describe("ufsm mcp and the editor", () => {
  it("finds the editor by its port and token files and forwards tool calls", async () => {
    const ed = await fakeEditor();
    try {
      const { replies, err } = await mcp({ UFSM_CONFIG_DIR: configDir(ed.port) }, [
        { method: "initialize", params: { protocolVersion: "2025-06-18" } },
        call("new_machine", { name: "door" }),
        call("batch", { commands: [{ command: "state.add", params: { name: "Closed" } }] }),
        call("skill_reference"),
      ]);
      assert.match(err, /working in the uFSM editor test/);
      assert.match(replies[0]!.result.instructions!, /Mode: the uFSM editor/);
      assert.match(replies[2]!.result.content![0]!.text, /state Closed/);
      assert.deepEqual(ed.seen, ["new_machine", "batch"], "skill_reference is answered by the server itself");
      assert.equal(ed.host.current()!.doc.name, "door", "the work happened in the editor");
    } finally {
      ed.server.close();
    }
  });

  it("--in fails when the editor cannot open the file", async () => {
    const ed = await fakeEditor();
    try {
      const missing = join(mkdtempSync(join(tmpdir(), "ufsm-in-")), "missing.ufsm");
      const { replies, err, code } = await mcp(
        { UFSM_CONFIG_DIR: configDir(ed.port) },
        [{ method: "ping" }],
        ["--in", missing],
      );
      assert.equal(code, 1, err);
      assert.match(err, /ufsm mcp: --in .*missing\.ufsm: /);
      assert.deepEqual(replies, [], "no server without its machine");
      assert.deepEqual(ed.seen, ["open"]);
    } finally {
      ed.server.close();
    }
  });

  it("takes an empty APPDATA or XDG_CONFIG_HOME as unset", () => {
    const win = editorConfigDir({ APPDATA: "" }, "win32");
    const linux = editorConfigDir({ XDG_CONFIG_HOME: "" }, "linux");
    assert.ok(isAbsolute(win) && win.endsWith(join("AppData", "Roaming", "se.blxt.ufsm")), win);
    assert.ok(isAbsolute(linux) && linux.endsWith(join(".config", "se.blxt.ufsm")), linux);
    assert.equal(editorConfigDir({ XDG_CONFIG_HOME: "/x" }, "linux"), join("/x", "se.blxt.ufsm"));
  });

  it("works headless when no editor listens, and says so", async () => {
    const dir = mkdtempSync(join(tmpdir(), "ufsm-cfg-"));
    const { replies } = await mcp({ UFSM_CONFIG_DIR: dir }, [
      { method: "initialize", params: {} },
      call("new_machine", { name: "m" }),
    ]);
    assert.match(replies[0]!.result.instructions!, /Mode: headless/);
    assert.equal(replies[1]!.result.isError, undefined);
  });

  it("--connect insists on the editor and explains what to do", async () => {
    const dir = mkdtempSync(join(tmpdir(), "ufsm-cfg-"));
    const { replies } = await mcp({ UFSM_CONFIG_DIR: dir }, [call("inspect_machine")], ["--connect", "1"]);
    assert.equal(replies[0]!.result.isError, true);
    assert.match(replies[0]!.result.content![0]!.text, /Settings › Agents/);
  });

  it("an editor that resets the connection fails the call, not the server", async () => {
    const server = createServer((socket) => {
      let greeted = false;
      createInterface({ input: socket }).on("line", () => {
        if (!greeted) {
          greeted = true;
          socket.write(JSON.stringify({ ok: true, version: "test" }) + "\n");
        } else socket.resetAndDestroy();
      });
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    const port = (server.address() as { port: number }).port;
    try {
      const t0 = Date.now();
      const { replies, err } = await mcp({ UFSM_CONFIG_DIR: configDir(port) }, [
        call("inspect_machine"),
        call("inspect_machine"),
      ]);
      assert.doesNotMatch(err, /Unhandled|ECONNRESET\n/);
      assert.equal(replies.length, 2, "both calls answered");
      assert.equal(replies[0]!.result.isError, true);
      assert.match(replies[0]!.result.content![0]!.text, /Inspect the machine before sending a change again/);
      assert.ok(Date.now() - t0 < 20000, "the server exits when its input ends");
    } finally {
      server.close();
    }
  });

  it("a wrong token is refused before anything is served", async () => {
    const ed = await fakeEditor();
    try {
      await assert.rejects(
        EditorLink.connect({ port: ed.port, token: "0".repeat(64) }),
        /refused the connection: wrong token/,
      );
      const ep = editorEndpoint({ UFSM_CONFIG_DIR: configDir(ed.port) });
      assert.deepEqual(ep, { port: ed.port, token: TOKEN });
      const link = await EditorLink.connect(ep!);
      const r = (await link.call("tools/call", { name: "undo", arguments: {} })) as { isError?: boolean };
      assert.equal(r.isError, true, "nothing to undo in a new editor");
      link.close();
      await assert.rejects(link.call("tools/call", {}), /closed/);
    } finally {
      ed.server.close();
    }
  });
});
