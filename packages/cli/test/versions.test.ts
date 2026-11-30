// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Jonas Blixt <jonas@blxt.se>

/**
 * `ufsm mcp`: compare reading the other version (a file, or a git revision of the machine's file), and the warning a
 * server from a source checkout gives once the checkout has moved past the code it runs.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { callTool, type ToolResult } from "@ufsm/core/agent";
import { HeadlessHost } from "../src/mcp/headless";
import { hostRunner, serve, withNote } from "../src/mcp/server";
import { readVersion } from "../src/mcp/versions";
import { EditorLink } from "../src/mcp/bridge";
import { editorRunner } from "../src/mcp/index";
import { createServer } from "node:net";
import { createInterface } from "node:readline";
import { StaleWatch, codeVersion, headSha, staleLine, versionWithBuild } from "../src/mcp/code-version";

const hasGit = (() => {
  try {
    execFileSync("git", ["--version"], { stdio: "ignore" });
    return true;
  } catch {
    return false;
  }
})();

/** A git repository in a new temporary folder, with a committer set for this repository only. */
function repo(): { dir: string; git: (...args: string[]) => string } {
  const dir = mkdtempSync(join(tmpdir(), "ufsm-git-"));
  const git = (...args: string[]): string =>
    execFileSync(
      "git",
      ["-c", "user.name=t", "-c", "user.email=t@example.com", "-c", "commit.gpgsign=false", ...args],
      {
        cwd: dir,
        encoding: "utf8",
      },
    );
  git("init", "-q");
  return { dir, git };
}

const text = (r: ToolResult): string => r.content.map((c) => (c.type === "text" ? c.text : "")).join("\n");

describe("compare in ufsm mcp", () => {
  it("compares with the machine's file in a git revision and with a file on disk", { skip: !hasGit }, async () => {
    const { dir, git } = repo();
    mkdirSync(join(dir, "models"));
    const host = new HeadlessHost(dir);
    host.newMachine("lamp");
    await callTool(host, "batch", {
      commands: [
        { command: "pseudo.add", params: { kind: "initial" } },
        { command: "state.add", params: { name: "Off", right_of: "$0" } },
        { command: "state.add", params: { name: "On", right_of: "Off" } },
        { command: "transition.add", params: { from: "$0", to: "Off" } },
        { command: "transition.add", params: { from: "Off", to: "On", on: "eButton" } },
      ],
    });
    const file = join(dir, "models", "lamp.ufsm");
    await host.save(file);
    git("add", ".");
    git("commit", "-q", "-m", "lamp");

    // moved by hand: only the drawing
    await callTool(host, "call_command", { id: "vertex.move", params: { vertex: "On", dx: 40 } });
    const moved = await callTool(host, "compare", { git: "HEAD" });
    assert.equal(moved.isError, undefined, text(moved));
    assert.match(text(moved), /^compared HEAD:lamp\.ufsm \(before\)/);
    assert.match(text(moved), /On \(s3\) moved \+40,\+0/);
    assert.match(text(moved), /Only the drawing changed/);

    // the saved file has no changes yet: comparing with it shows the unsaved ones
    const unsaved = await callTool(host, "compare", { path: "models/lamp.ufsm" });
    assert.match(text(unsaved), new RegExp(`^compared ${file.replace(/[\\^$.*+?()[\]{}|]/g, "\\$&")} \\(before\\)`));
    assert.match(text(unsaved), /On \(s3\) moved/);

    // a commit later, HEAD~1 is the first version
    await callTool(host, "call_command", { id: "transition.set", params: { transition: "t2", guard: ["ready"] } });
    await host.save();
    git("commit", "-q", "-am", "guard");
    const behaviour = await callTool(host, "compare", { git: "HEAD~1" });
    assert.match(text(behaviour), /guard none -> \[ready\(\)\]/);
    assert.match(text(behaviour), /The behaviour changed/);
    assert.match(text(await callTool(host, "compare", { git: "HEAD" })), /summary: no differences/);

    // refusals: an option for a revision, a revision without the file, a machine without a file
    assert.match(text(await callTool(host, "compare", { git: "--output=x" })), /not a git revision/);
    assert.match(text(await callTool(host, "compare", { git: "nope" })), /git show nope:lamp\.ufsm failed/);
    host.newMachine("fresh");
    const nofile = await callTool(host, "compare", { git: "HEAD" });
    assert.equal(nofile.isError, true);
    assert.match(text(nofile), /has no file yet/);
  });

  it("reads the other version for the editor, which reads no files itself", { skip: !hasGit }, async () => {
    const { dir, git } = repo();
    // the editor's host: no readVersion, as in the webview
    const editor = new HeadlessHost(dir);
    (editor as { readVersion?: unknown }).readVersion = undefined;
    editor.newMachine("lamp");
    await callTool(editor, "call_command", { id: "state.add", params: { name: "Off" } });
    await editor.save(join(dir, "lamp.ufsm"));
    git("add", ".");
    git("commit", "-q", "-m", "lamp");
    await callTool(editor, "call_command", { id: "vertex.move", params: { vertex: "Off", dx: 20 } });
    assert.match(text(await callTool(editor, "compare", { git: "HEAD" })), /cannot read other versions/);

    const seen: string[] = [];
    const server = createServer((socket) => {
      let greeted = false;
      createInterface({ input: socket }).on("line", (line) => {
        const msg = JSON.parse(line) as { id: number; params: { name: string; arguments: Record<string, unknown> } };
        if (!greeted) {
          greeted = true;
          socket.write(JSON.stringify({ ok: true, version: "test" }) + "\n");
          return;
        }
        seen.push(msg.params.name);
        void callTool(editor, msg.params.name, msg.params.arguments).then((result) =>
          socket.write(JSON.stringify({ id: msg.id, result }) + "\n"),
        );
      });
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    const link = await EditorLink.connect({ port: (server.address() as { port: number }).port, token: "t" });
    try {
      const run = editorRunner(link, dir);
      const viaGit = await run.call("compare", { git: "HEAD" });
      assert.equal(viaGit.isError, undefined, text(viaGit));
      assert.match(text(viaGit), /^compared HEAD:lamp\.ufsm \(before\)/);
      assert.match(text(viaGit), /Off \(s1\) moved \+20,\+0/);
      const viaPath = await run.call("compare", { path: "lamp.ufsm" });
      assert.match(text(viaPath), /Off \(s1\) moved \+20,\+0/);
      assert.deepEqual(seen, ["inspect_machine", "compare", "compare"]);
      assert.match(text(await run.call("compare", { git: "nope" })), /^compare failed: git show nope:lamp\.ufsm/);
    } finally {
      link.close();
      server.close();
    }
  });

  it("refuses git outside a work tree", { skip: !hasGit }, async () => {
    const dir = mkdtempSync(join(tmpdir(), "ufsm-nogit-"));
    const file = join(dir, "m.ufsm");
    writeFileSync(file, "{}");
    // a temporary folder may itself lie in a repository on a developer's machine: only check when it does not
    const inside = (() => {
      try {
        return execFileSync("git", ["rev-parse", "--is-inside-work-tree"], {
          cwd: dir,
          encoding: "utf8",
          stdio: ["ignore", "pipe", "ignore"],
        }).trim();
      } catch {
        return "false";
      }
    })();
    if (inside === "true") return;
    await assert.rejects(readVersion({ git: "HEAD" }, file, dir), /is not in a git work tree/);
  });
});

describe("stale server warning", () => {
  it("says once per change that the checkout moved on, and looks at most every interval", async () => {
    let head = "a".repeat(40);
    let now = 0;
    let looks = 0;
    const watch = new StaleWatch(
      "a".repeat(40),
      async () => {
        looks++;
        return head;
      },
      { intervalMs: 5000, now: () => now },
    );
    assert.equal(await watch.check(), undefined);
    head = "b".repeat(40);
    now = 1000;
    assert.equal(await watch.check(), undefined, "between looks");
    assert.equal(looks, 1);
    now = 6000;
    assert.equal(await watch.check(), staleLine("a".repeat(40), "b".repeat(40)));
    now = 12000;
    assert.equal(await watch.check(), undefined, "said once");
    head = "c".repeat(40);
    now = 18000;
    assert.match((await watch.check()) ?? "", /started at aaaaaaa, checkout now at ccccccc/);
    head = "a".repeat(40);
    now = 24000;
    assert.equal(await watch.check(), undefined, "back where it started");
    head = "c".repeat(40);
    now = 30000;
    assert.match((await watch.check()) ?? "", /checkout now at ccccccc/, "moved on again");
    assert.match(staleLine("a".repeat(40), "b".repeat(40)), /\/mcp, then reconnect ufsm/);
  });

  it("reads the commit and the changed work tree of a checkout", { skip: !hasGit }, async () => {
    const { dir, git } = repo();
    writeFileSync(join(dir, "f.txt"), "1");
    git("add", ".");
    git("commit", "-q", "-m", "one");
    const first = await codeVersion(dir);
    assert.equal(first?.sha, git("rev-parse", "HEAD").trim());
    assert.equal(first?.dirty, false);
    assert.equal(versionWithBuild("1.2.3", first), `1.2.3+${first!.sha.slice(0, 7)}`);
    writeFileSync(join(dir, "f.txt"), "2");
    assert.equal((await codeVersion(dir))?.dirty, true);
    assert.match(versionWithBuild("1.2.3", await codeVersion(dir)), /\.dirty$/);
    git("commit", "-q", "-am", "two");
    // the real probe sees the new commit
    const watch = new StaleWatch(first!.sha, () => headSha(dir), { intervalMs: 0 });
    assert.match((await watch.check()) ?? "", new RegExp(`started at ${first!.sha.slice(0, 7)}`));
    assert.equal(await headSha(mkdtempSync(join(tmpdir(), "ufsm-empty-"))).catch(() => undefined), undefined);
  });

  it("appends the line to the reply of the next tool call and names the commit in serverInfo", async () => {
    const input = new PassThrough(),
      output = new PassThrough();
    let buf = "";
    output.on("data", (d: Buffer) => (buf += d.toString()));
    const notes = ["note: stale", undefined];
    const done = serve({
      runner: () => hostRunner(new HeadlessHost()),
      input,
      output,
      version: "0.12.0+1234567",
      notice: async () => notes.shift(),
    });
    const send = (id: number, method: string, params?: unknown) =>
      input.write(JSON.stringify({ jsonrpc: "2.0", id, method, ...(params ? { params } : {}) }) + "\n");
    send(1, "initialize", { protocolVersion: "2025-06-18", capabilities: {} });
    send(2, "tools/call", { name: "new_machine", arguments: { name: "m" } });
    send(3, "tools/call", { name: "inspect_machine", arguments: {} });
    input.end();
    await done;
    const replies = buf
      .trim()
      .split("\n")
      .map((l) => JSON.parse(l) as { id: number; result: Record<string, unknown> & ToolResult })
      .sort((a, b) => a.id - b.id);
    assert.equal((replies[0]!.result["serverInfo"] as { version: string }).version, "0.12.0+1234567");
    assert.match(text(replies[1]!.result), /^new machine "m".*\n\nnote: stale$/);
    assert.doesNotMatch(text(replies[2]!.result), /note: stale/);
    // a picture gets the line as a text block of its own
    const pic = withNote({ content: [{ type: "image", data: "", mimeType: "image/png" }] }, "x");
    assert.deepEqual(pic.content[1], { type: "text", text: "x" });
  });
});
