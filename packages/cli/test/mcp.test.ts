// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Jonas Blixt <jonas@blxt.se>

/** `ufsm mcp`: the protocol over a pair of streams, the headless host's files, the bundled skills. */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { PassThrough } from "node:stream";
import { existsSync, mkdtempSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadModel } from "@ufsm/core";
import type { ToolResult } from "@ufsm/core/agent";
import { HeadlessHost } from "../src/mcp/headless";
import { hostRunner, serve } from "../src/mcp/server";
import { skillFiles, skills } from "../src/mcp/skills";

interface Reply {
  id: number;
  result?: Record<string, unknown> & { content?: { type: string; text?: string }[]; isError?: boolean };
  error?: { code: number; message: string };
}

/** Send requests one per line, collect the replies by id. */
async function session(host: HeadlessHost, requests: { method: string; params?: unknown }[]): Promise<Reply[]> {
  const input = new PassThrough(),
    output = new PassThrough();
  let buf = "";
  output.on("data", (d: Buffer) => (buf += d.toString()));
  const done = serve({ runner: () => hostRunner(host), input, output });
  input.write(JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }) + "\n");
  requests.forEach((r, i) => input.write(JSON.stringify({ jsonrpc: "2.0", id: i + 1, ...r }) + "\n"));
  input.end();
  await done;
  // only tool calls are answered in order
  return buf
    .trim()
    .split("\n")
    .map((l) => JSON.parse(l) as Reply)
    .sort((a, b) => a.id - b.id);
}

const call = (name: string, args: unknown = {}) => ({ method: "tools/call", params: { name, arguments: args } });
const text = (r: Reply): string => r.result?.content?.[0]?.text ?? "";

describe("ufsm mcp", () => {
  it("initializes, lists tools and serves the skills", async () => {
    const [init, tools, skill, style, list, read, bad] = await session(new HeadlessHost(), [
      { method: "initialize", params: { protocolVersion: "2025-03-26", capabilities: {} } },
      { method: "tools/list" },
      call("skill_reference"),
      call("skill_reference", { file: "style-guide.md" }),
      { method: "resources/list" },
      { method: "resources/read", params: { uri: "ufsm://skill/ufsm-modeling/style-guide.md" } },
      { method: "nope/nope" },
    ]);
    assert.equal(init!.result!["protocolVersion"], "2025-03-26");
    assert.match(String(init!.result!["instructions"]), /skill_reference/);
    const names = (tools!.result!["tools"] as { name: string; inputSchema: { type: string } }[]).map((t) => t.name);
    for (const n of ["inspect_machine", "find_commands", "call_command", "batch", "simulate", "skill_reference"])
      assert.ok(names.includes(n), n);
    assert.match(text(skill!), /^---\nname: ufsm-modeling/);
    assert.match(text(style!), /# uFSM diagram style guide/);
    assert.equal((list!.result!["resources"] as unknown[]).length, skillFiles("ufsm-modeling").length);
    assert.match((read!.result!["contents"] as { text: string }[])[0]!.text, /One direction of flow/);
    assert.equal(bad!.error!.code, -32601);
  });

  it("survives messages that are not requests, and answers the next one", async () => {
    const input = new PassThrough(),
      output = new PassThrough();
    let buf = "";
    output.on("data", (d: Buffer) => (buf += d.toString()));
    const logged: string[] = [];
    const done = serve({ runner: () => hostRunner(new HeadlessHost()), input, output, log: (l) => logged.push(l) });
    for (const line of ["null", "[null]", "42", '"x"', "[]", '{"jsonrpc":"2.0","id":7}', '{"id":{},"method":"ping"}'])
      input.write(line + "\n");
    input.write(JSON.stringify({ jsonrpc: "2.0", id: 8, method: "ping" }) + "\n");
    input.write(JSON.stringify({ jsonrpc: "2.0", id: 9, ...call("inspect_machine") }) + "\n");
    input.end();
    await done;
    const replies = buf
      .trim()
      .split("\n")
      .map((l) => JSON.parse(l) as { id: unknown; result?: { isError?: boolean }; error?: { code: number } });
    assert.deepEqual(
      replies.map((r) => [r.id, r.error?.code ?? "ok"]),
      [
        [7, -32600],
        [null, -32600],
        [8, "ok"],
        [9, "ok"],
      ],
    );
    assert.equal(logged.filter((l) => /not an object/.test(l)).length, 4, logged.join("\n"));
  });

  it("answers ping and the lists while a tool call waits", async () => {
    const input = new PassThrough(),
      output = new PassThrough();
    const replies: { id: number }[] = [];
    let buf = "";
    let arrived: () => void = () => undefined;
    output.on("data", (d: Buffer) => {
      buf += d.toString();
      for (let nl = buf.indexOf("\n"); nl >= 0; nl = buf.indexOf("\n")) {
        replies.push(JSON.parse(buf.slice(0, nl)) as { id: number });
        buf = buf.slice(nl + 1);
        arrived();
      }
    });
    let release: () => void = () => undefined;
    const gate = new Promise<void>((r) => (release = r));
    const calls: string[] = [];
    const runner = {
      call: async (name: string): Promise<ToolResult> => {
        calls.push(name);
        if (calls.length === 1) await gate; // the editor waits for the user
        return { content: [{ type: "text", text: name }] };
      },
    };
    const done = serve({ runner: () => runner, input, output });
    const send = (id: number, r: { method: string; params?: unknown }) =>
      input.write(JSON.stringify({ jsonrpc: "2.0", id, ...r }) + "\n");
    send(1, call("inspect_machine"));
    send(2, call("undo"));
    send(3, { method: "ping" });
    send(4, { method: "tools/list" });
    send(5, { method: "initialize", params: {} });
    while (replies.length < 3) await new Promise<void>((r) => (arrived = r));
    assert.deepEqual(
      replies.map((r) => r.id),
      [3, 4, 5],
    );
    assert.deepEqual(calls, ["inspect_machine"], "the second tool call waits for the first");
    release();
    input.end();
    await done;
    assert.deepEqual(
      replies.map((r) => r.id),
      [3, 4, 5, 1, 2],
    );
  });

  it("builds, saves and generates in a headless session", async () => {
    const dir = mkdtempSync(join(tmpdir(), "ufsm-mcp-"));
    const file = join(dir, "door.ufsm");
    const replies = await session(new HeadlessHost(dir), [
      call("new_machine", { name: "door" }),
      call("batch", {
        commands: [
          { command: "pseudo.add", params: { kind: "initial" } },
          { command: "state.add", params: { name: "Closed", right_of: "$0" } },
          { command: "state.add", params: { name: "Open", right_of: "Closed", entry: ["light_on"] } },
          { command: "transition.add", params: { from: "$0", to: "Closed" } },
          { command: "transition.add", params: { from: "Closed", to: "Open", on: "eOpen" } },
          { command: "transition.add", params: { from: "Open", to: "Closed", on: "eClose" } },
        ],
      }),
      call("save", { path: "door.ufsm" }),
      call("generate", { target: "c", out: "gen" }),
      call("simulate", { events: ["eOpen"] }),
      call("save", { path: "door.txt" }),
    ]);
    assert.deepEqual(
      replies.map((r) => r.result?.isError ?? false),
      [false, false, false, false, false, true],
    );
    assert.match(text(replies[2]!), /saved .*door\.ufsm/);
    const doc = loadModel(readFileSync(file, "utf8")).doc;
    assert.equal(doc.name, "door");
    assert.match(readFileSync(join(dir, "gen", "door.h"), "utf8"), /generated by ufsm/i);
    assert.match(text(replies[4]!), /call {2}light_on/);
  });

  it("never overwrites a file uFSM did not generate", async () => {
    const dir = mkdtempSync(join(tmpdir(), "ufsm-mcp-"));
    writeFileSync(join(dir, "m.py"), "# my own code\n");
    const host = new HeadlessHost(dir);
    host.newMachine("m");
    await host.save(join(dir, "m.ufsm"));
    await assert.rejects(host.writeGenerated(".", [{ name: "m.py", text: "x" }]), /not overwriting/);
    assert.equal(readFileSync(join(dir, "m.py"), "utf8"), "# my own code\n");
    // only plain names of generated files, as the editor's write_generated
    for (const name of ["../m.c", "sub/m.c", "sub\\m.c", "C:m.c", "..", "m.ufsm", "m.json", "m", ".bashrc", ""])
      await assert.rejects(host.writeGenerated("gen", [{ name, text: "x" }]), /not a generated file name/, name);
    assert.ok(!existsSync(join(dir, "gen")), "nothing written");
    assert.deepEqual(await host.writeGenerated("gen", [{ name: "m.hpp", text: "// generated by ufsm\n" }]), [
      join(dir, "gen", "m.hpp"),
    ]);
  });

  it("saves through a temporary file", async () => {
    const dir = mkdtempSync(join(tmpdir(), "ufsm-mcp-"));
    const host = new HeadlessHost(dir);
    host.newMachine("m");
    await host.save("m.ufsm");
    host.newMachine("n");
    await host.save("m.ufsm");
    assert.equal(loadModel(readFileSync(join(dir, "m.ufsm"), "utf8")).doc.name, "n");
    assert.deepEqual(readdirSync(dir), ["m.ufsm"], "no temporary file left");
  });

  it("a v0 file is converted and must be saved under a new name", async () => {
    const host = new HeadlessHost();
    await host.open(join(import.meta.dirname, "..", "..", "..", "tests", "v0", "dimmer.ufsm"));
    assert.equal(host.current()!.path, undefined);
    await assert.rejects(host.save(), /give save a path/);
  });

  it("ships the modelling skill", () => {
    assert.ok(skills().includes("ufsm-modeling"));
    assert.deepEqual(skillFiles("ufsm-modeling"), ["SKILL.md", "style-guide.md"]);
  });
});
