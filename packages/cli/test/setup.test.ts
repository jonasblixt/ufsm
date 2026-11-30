// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Jonas Blixt <jonas@blxt.se>

/**
 * `ufsm mcp setup` / `remove`: every run here works in a temporary home (UFSM_SETUP_HOME or an explicit SetupEnv), never
 * in the real one. The main claim: only the bytes of the "ufsm" entry change.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { checkMemberEdit, deleteMember, parseJson, setMember } from "../src/mcp/jsonc";
import { clientConfigs, replaceFile, runSetup, serverCommand, setupEnv, type ServerCommand } from "../src/mcp/setup";

const CMD: ServerCommand = { command: "/opt/node/bin/node", args: ["/repo/tsx/cli.mjs", "/repo/main.ts", "mcp"] };

function home(): string {
  return mkdtempSync(join(tmpdir(), "ufsm-setup-"));
}

/** Run the command in `dir` as home; returns the exit code and the printed lines. */
function run(dir: string, mode: "setup" | "remove", argv: string[] = [], platform: NodeJS.Platform = "linux") {
  const lines: string[] = [];
  const code = runSetup(mode, argv, {
    env: { UFSM_SETUP_HOME: dir },
    platform,
    out: (l) => lines.push(l),
    command: CMD,
  });
  return { code, lines, text: lines.join("\n") };
}

/** `after` is `before` with one contiguous piece inserted; returns the piece. */
function insertedPiece(before: string, after: string): string {
  let p = 0;
  while (p < before.length && before[p] === after[p]) p++;
  assert.ok(after.endsWith(before.slice(p)), "only one place changed");
  return after.slice(p, after.length - (before.length - p));
}

const ODD_CLAUDE_JSON =
  '{\r\n    "numStartups": 412,\r\n    "theme":"dark" ,\r\n    "big": 12345678901234567890,\r\n' +
  '    "esc": "\\u00e9\\n\\"q\\"",\r\n    "__proto__": {"x": 1},\r\n' +
  '    "projects": {"C:\\\\work\\\\a": {"mcpServers": {"ufsm": {"command": "project-scoped"}}, "allowedTools": []}},\r\n' +
  '    "mcpServers": {\r\n        "other":   {"command": "x", "args": [ 1,2 ]},\r\n' +
  '        "second": {\r\n            "type": "stdio"\r\n        }\r\n    },\r\n    "tail": [true, false, null]\r\n}\r\n';

describe("ufsm mcp setup", () => {
  it("finds each client's file per OS", () => {
    const files = (env: ReturnType<typeof setupEnv>) =>
      Object.fromEntries(clientConfigs(env).map((c) => [c.id, c.file]));
    const win = files(
      setupEnv(
        { USERPROFILE: "C:\\Users\\u", APPDATA: "C:\\Users\\u\\AppData\\Roaming", LOCALAPPDATA: "Q:\\none" },
        "win32",
      ),
    );
    assert.equal(win["claude-code"], join("C:\\Users\\u", ".claude.json"));
    assert.equal(win["claude-desktop"], join("C:\\Users\\u\\AppData\\Roaming", "Claude", "claude_desktop_config.json"));
    assert.equal(win["cursor"], join("C:\\Users\\u", ".cursor", "mcp.json"));
    assert.equal(win["vscode"], join("C:\\Users\\u\\AppData\\Roaming", "Code", "User", "mcp.json"));
    const mac = files(setupEnv({ HOME: "/Users/u" }, "darwin"));
    assert.equal(
      mac["claude-desktop"],
      join("/Users/u", "Library", "Application Support", "Claude", "claude_desktop_config.json"),
    );
    assert.equal(mac["vscode"], join("/Users/u", "Library", "Application Support", "Code", "User", "mcp.json"));
    const linux = files(setupEnv({ HOME: "/home/u", XDG_CONFIG_HOME: "/home/u/cfg" }, "linux"));
    assert.equal(linux["claude-desktop"], join("/home/u/cfg", "Claude", "claude_desktop_config.json"));
    assert.equal(linux["vscode"], join("/home/u/cfg", "Code", "User", "mcp.json"));
    assert.equal(linux["cursor"], join("/home/u", ".cursor", "mcp.json"));
    const moved = files(setupEnv({ HOME: "/home/u", CLAUDE_CONFIG_DIR: "/cc" }, "linux"));
    assert.equal(moved["claude-code"], join("/cc", ".claude.json"));
    // the sandbox ignores everything else in the environment
    const sandboxed = files(
      setupEnv({ UFSM_SETUP_HOME: "/t", HOME: "/home/u", APPDATA: "X", CLAUDE_CONFIG_DIR: "/cc" }, "win32"),
    );
    assert.equal(sandboxed["claude-code"], join("/t", ".claude.json"));
    assert.equal(sandboxed["vscode"], join("/t", "AppData", "Roaming", "Code", "User", "mcp.json"));
  });

  it("uses the Store (MSIX) copy of Claude Desktop's folder when there is one", () => {
    const dir = home();
    const msix = join(dir, "AppData", "Local", "Packages", "Claude_pzs8sxrjxfjjc", "LocalCache", "Roaming", "Claude");
    mkdirSync(msix, { recursive: true });
    const desktop = () =>
      clientConfigs(setupEnv({ UFSM_SETUP_HOME: dir }, "win32")).find((x) => x.id === "claude-desktop")!;
    assert.equal(desktop().file, join(msix, "claude_desktop_config.json"));
    assert.equal(desktop().others, undefined);
    // both folders: the Store's first, unless only the installer's has a config file
    const roaming = join(dir, "AppData", "Roaming", "Claude");
    mkdirSync(roaming, { recursive: true });
    assert.equal(desktop().file, join(msix, "claude_desktop_config.json"));
    assert.deepEqual(desktop().others, [roaming]);
    writeFileSync(join(roaming, "claude_desktop_config.json"), "{}");
    assert.equal(desktop().file, join(roaming, "claude_desktop_config.json"));
    assert.deepEqual(desktop().others, [msix]);
    const r = run(dir, "setup", ["--client", "claude-desktop", "--dry-run"], "win32");
    assert.ok(r.lines.includes(`    also there: ${msix} (not changed)`), r.text);
    assert.match(r.text, /Quit Claude Desktop/);
    writeFileSync(join(msix, "claude_desktop_config.json"), "{}");
    assert.equal(desktop().file, join(msix, "claude_desktop_config.json"), "both have one: the Store's");
  });

  it("registers this install's command", () => {
    const node = serverCommand({ execPath: process.execPath });
    assert.equal(node.command, process.execPath);
    assert.equal(node.args.length, 3);
    assert.match(node.args[0]!, /tsx[\\/]dist[\\/]cli\.mjs$/);
    assert.match(node.args[1]!, /packages[\\/]cli[\\/]src[\\/]main\.ts$/);
    for (const f of node.args.slice(0, 2)) assert.ok(existsSync(f), f);
    assert.equal(node.args[2], "mcp");
    assert.deepEqual(serverCommand({ execPath: "C:\\Program Files\\uFSM\\ufsm.exe", headless: true }), {
      command: "C:\\Program Files\\uFSM\\ufsm.exe",
      args: ["mcp", "--headless"],
    });
    assert.deepEqual(serverCommand({ execPath: "/usr/local/bin/node", headless: true }).args.slice(2), [
      "mcp",
      "--headless",
    ]);
    // a script runtime other than Node: `bun mcp` would not start the server
    assert.throws(() => serverCommand({ execPath: "/home/u/.bun/bin/bun" }), /runs on bun: run setup with Node/);
    assert.throws(() => serverCommand({ execPath: "C:\\deno\\deno.exe" }), /runs on deno/);
  });

  it("inserts into ~/.claude.json changing only the entry's bytes, then removes it to the same bytes", () => {
    const dir = home();
    const file = join(dir, ".claude.json");
    writeFileSync(file, ODD_CLAUDE_JSON);
    const r = run(dir, "setup", ["--client", "claude-code"]);
    assert.equal(r.code, 0, r.text);
    assert.match(r.text, /claude-code\s+added\s+/);
    const after = readFileSync(file, "utf8");
    const piece = insertedPiece(ODD_CLAUDE_JSON, after);
    assert.ok(piece.startsWith(',\r\n        "ufsm": {\r\n            "type": "stdio",'), JSON.stringify(piece));
    assert.ok(!piece.includes("\n") || !/[^\r]\n/.test(piece), "CRLF kept");
    const entry = (JSON.parse(after) as { mcpServers: Record<string, unknown> }).mcpServers["ufsm"];
    assert.deepEqual(entry, { type: "stdio", command: CMD.command, args: CMD.args, env: {} });
    assert.equal(readFileSync(file + ".ufsm-setup.bak", "utf8"), ODD_CLAUDE_JSON);
    assert.ok(r.lines.includes(`    backup: ${file}.ufsm-setup.bak`), r.text);
    // no temporary files left
    assert.deepEqual(readdirSync(dir).sort(), [".claude.json", ".claude.json.ufsm-setup.bak"]);

    const again = run(dir, "setup", ["--client", "claude-code"]);
    assert.equal(again.code, 0);
    assert.match(again.text, /claude-code\s+unchanged/);
    assert.equal(readFileSync(file, "utf8"), after);
    assert.deepEqual(readdirSync(dir).sort(), [".claude.json", ".claude.json.ufsm-setup.bak"], "no backup unchanged");

    const removed = run(dir, "remove", ["--client", "claude-code"]);
    assert.equal(removed.code, 0, removed.text);
    assert.match(removed.text, /claude-code\s+removed/);
    assert.equal(readFileSync(file, "utf8"), ODD_CLAUDE_JSON);
    // the first backup has other contents: kept, and the second one gets a number
    assert.equal(readFileSync(file + ".ufsm-setup.bak", "utf8"), ODD_CLAUDE_JSON);
    assert.equal(readFileSync(file + ".ufsm-setup.1.bak", "utf8"), after);
    assert.ok(removed.lines.includes(`    backup: ${file}.ufsm-setup.1.bak`), removed.text);
    assert.match(run(dir, "remove", ["--client", "claude-code"]).text, /claude-code\s+unchanged/);
    // the same contents again: the backup that has them is used
    assert.ok(run(dir, "setup", ["--client", "claude-code"]).lines.includes(`    backup: ${file}.ufsm-setup.bak`));
    assert.equal(readdirSync(dir).length, 3);
  });

  it("never overwrites a backup it did not write", () => {
    const dir = home();
    const file = join(dir, ".claude.json");
    writeFileSync(file, '{"a": 1}');
    writeFileSync(file + ".bak", "the user's own");
    writeFileSync(file + ".ufsm-setup.bak", "an older one");
    const r = run(dir, "setup", ["--client", "claude-code"]);
    assert.equal(r.code, 0, r.text);
    assert.equal(readFileSync(file + ".bak", "utf8"), "the user's own");
    assert.equal(readFileSync(file + ".ufsm-setup.bak", "utf8"), "an older one");
    assert.equal(readFileSync(file + ".ufsm-setup.1.bak", "utf8"), '{"a": 1}');
    assert.match(r.text, /backup: .*\.claude\.json\.ufsm-setup\.1\.bak$/m);
  });

  it("backs up before the last look, and keeps a write made meanwhile", () => {
    const dir = home();
    const file = join(dir, "c.json");
    const original = Buffer.from('{"a": 1}');
    writeFileSync(file, original);
    assert.throws(
      () =>
        replaceFile(file, '{"a": 1, "ufsm": {}}', original, () => {
          // the backup is already there when another program writes
          assert.equal(readFileSync(file + ".ufsm-setup.bak", "utf8"), '{"a": 1}');
          writeFileSync(file, '{"a": 2}');
        }),
      /changed by another program meanwhile/,
    );
    assert.equal(readFileSync(file, "utf8"), '{"a": 2}');
    assert.deepEqual(readdirSync(dir), ["c.json"], "no temporary file, and the backup made for it is gone");
    assert.equal(replaceFile(file, '{"a": 3}', Buffer.from('{"a": 2}')), file + ".ufsm-setup.bak");
    assert.equal(readFileSync(file, "utf8"), '{"a": 3}');
  });

  it("keeps a byte order mark and refuses text that is not UTF-8", () => {
    const dir = home();
    const file = join(dir, ".claude.json");
    const before = '﻿{\n  "mcpServers": {\n    "a": {}\n  }\n}\n';
    writeFileSync(file, before);
    const r = run(dir, "setup", ["--client", "claude-code"]);
    assert.equal(r.code, 0, r.text);
    const after = readFileSync(file, "utf8");
    assert.ok(after.startsWith('﻿{\n  "mcpServers": {\n    "a": {},\n    "ufsm": {'), after);
    assert.equal(run(dir, "remove", ["--client", "claude-code"]).code, 0);
    assert.equal(readFileSync(file, "utf8"), before);
    const latin1 = Buffer.from('{"name": "J\xf6rg"}', "latin1");
    writeFileSync(file, latin1);
    assert.match(run(dir, "setup", ["--client", "claude-code"]).text, /failed .*\(not UTF-8 text; left as it is\)/);
    assert.ok(readFileSync(file).equals(latin1));
  });

  it("adds mcpServers at the end of ~/.claude.json when it has none", () => {
    const dir = home();
    const file = join(dir, ".claude.json");
    const before = '{\n  "numStartups": 3,\n  "projects": {}\n}\n';
    writeFileSync(file, before);
    assert.equal(run(dir, "setup", ["--client", "claude-code"]).code, 0);
    const after = readFileSync(file, "utf8");
    const piece = insertedPiece(before, after);
    assert.ok(piece.startsWith(',\n  "mcpServers": {\n    "ufsm": {\n      "type": "stdio"'), piece);
    assert.deepEqual(Object.keys(JSON.parse(after) as object), ["numStartups", "projects", "mcpServers"]);
  });

  it("updates an existing entry in place and keeps a backup", () => {
    const dir = home();
    const file = join(dir, ".claude.json");
    const before =
      '{\n  "mcpServers": {\n    "a": {"command": "a"},\n    "ufsm": {\n      "command": "old",\n      "args": []\n    },\n' +
      '    "z": {"command": "z"}\n  },\n  "userID": "abc"\n}';
    writeFileSync(file, before);
    const dry = run(dir, "setup", ["--client", "claude-code", "--dry-run"]);
    assert.match(dry.text, /claude-code\s+would update/);
    assert.match(dry.text, /was: \{"command":"old","args":\[\]\}/);
    assert.equal(readFileSync(file, "utf8"), before);
    const r = run(dir, "setup", ["--client", "claude-code"]);
    assert.match(r.text, /claude-code\s+updated/);
    const after = readFileSync(file, "utf8");
    const start = before.indexOf('{\n      "command": "old"');
    const end = before.indexOf('    "z"') - 2; // the value's closing brace, before ",\n"
    assert.equal(after.slice(0, start), before.slice(0, start));
    assert.equal(after.slice(after.length - (before.length - end)), before.slice(end));
    const parsed = JSON.parse(after) as { mcpServers: Record<string, unknown>; userID: string };
    assert.deepEqual(Object.keys(parsed.mcpServers), ["a", "ufsm", "z"]);
    assert.equal(parsed.userID, "abc");
    assert.equal(readFileSync(file + ".ufsm-setup.bak", "utf8"), before);
  });

  it("writes nothing on a dry run", () => {
    const dir = home();
    mkdirSync(join(dir, ".cursor"));
    mkdirSync(join(dir, ".config", "Code", "User"), { recursive: true });
    writeFileSync(join(dir, ".claude.json"), '{"x":1}');
    const r = run(dir, "setup", ["--dry-run"]);
    assert.equal(r.code, 0, r.text);
    assert.match(r.text, /^Would register: /);
    assert.match(r.text, /claude-code\s+would add/);
    assert.match(r.text, /cursor\s+would add .*\(new file\)/);
    assert.match(r.text, /vscode\s+would add/);
    assert.match(r.text, /claude-desktop\s+skipped/);
    assert.equal(readFileSync(join(dir, ".claude.json"), "utf8"), '{"x":1}');
    assert.deepEqual(readdirSync(join(dir, ".cursor")), []);
    assert.deepEqual(readdirSync(join(dir, ".config", "Code", "User")), []);
    assert.ok(!existsSync(join(dir, ".claude.json.ufsm-setup.bak")));
  });

  it("refuses a file that does not parse and leaves it alone", () => {
    const dir = home();
    const bad = '{\n  "mcpServers": {\n    "a": {"command": "a"},\n  }\n}\n';
    writeFileSync(join(dir, ".claude.json"), bad);
    mkdirSync(join(dir, ".cursor"));
    const r = run(dir, "setup");
    assert.equal(r.code, 1);
    assert.match(
      r.text,
      /claude-code\s+failed\s+\S*\.claude\.json\s+\(not valid JSON \(line 4, column 3: expected a string\); left as it is\)/,
    );
    assert.match(r.text, /cursor\s+added/, "the other clients still get it");
    assert.equal(readFileSync(join(dir, ".claude.json"), "utf8"), bad);
    assert.deepEqual(readdirSync(dir).sort(), [".claude.json", ".cursor"]);
    // a key the client could read either way
    writeFileSync(join(dir, ".claude.json"), '{"mcpServers": {"ufsm": {}, "ufsm": {}}}');
    assert.match(run(dir, "setup", ["--client", "claude-code"]).text, /"mcpServers" has "ufsm" 2 times; left as it is/);
    writeFileSync(join(dir, ".claude.json"), '{"mcpServers": []}');
    assert.match(run(dir, "setup", ["--client", "claude-code"]).text, /"mcpServers" is not an object/);
  });

  it("skips clients that are not installed, and creates only the file for a named one", () => {
    const dir = home();
    const r = run(dir, "setup");
    assert.equal(r.code, 1);
    for (const id of ["claude-code", "claude-desktop", "cursor", "vscode"])
      assert.match(r.text, new RegExp(`${id}\\s+skipped`));
    assert.match(r.text, /No client found/);
    assert.deepEqual(readdirSync(dir), []);
    assert.equal(run(dir, "setup", ["--client", "all"]).code, 1, "all: every installed one");
    assert.deepEqual(readdirSync(dir), []);

    const named = run(dir, "setup", ["--client", "cursor,claude-desktop"]);
    assert.equal(named.code, 0, named.text);
    assert.deepEqual(readdirSync(dir).sort(), [".config", ".cursor"]);
    assert.deepEqual(readdirSync(join(dir, ".cursor")), ["mcp.json"]);
    assert.deepEqual(JSON.parse(readFileSync(join(dir, ".cursor", "mcp.json"), "utf8")), {
      mcpServers: { ufsm: { command: CMD.command, args: CMD.args } },
    });
    assert.ok(existsSync(join(dir, ".config", "Claude", "claude_desktop_config.json")));
    assert.throws(() => run(dir, "setup", ["--client", "emacs"]), /unknown client 'emacs'/);
  });

  it("keeps Claude Desktop's other settings and VS Code's comments", () => {
    const dir = home();
    const desktop = join(dir, "AppData", "Roaming", "Claude");
    const code = join(dir, "AppData", "Roaming", "Code", "User");
    mkdirSync(desktop, { recursive: true });
    mkdirSync(code, { recursive: true });
    const desktopBefore = '{\n  "globalShortcut": "Ctrl+Space",\n  "mcpServers": {}\n}';
    const codeBefore =
      '// my servers\n{\n\t"servers": {\n\t\t// GitHub\n\t\t"github": { "type": "http", "url": "https://x" }, // trailing\n\t},\n\t"inputs": []\n}\n';
    writeFileSync(join(desktop, "claude_desktop_config.json"), desktopBefore);
    writeFileSync(join(code, "mcp.json"), codeBefore);
    const r = run(dir, "setup", ["--headless"], "win32");
    assert.equal(r.code, 0, r.text);
    const d = readFileSync(join(desktop, "claude_desktop_config.json"), "utf8");
    assert.equal(
      d,
      '{\n  "globalShortcut": "Ctrl+Space",\n  "mcpServers": {\n    "ufsm": {\n      "command": "/opt/node/bin/node",\n' +
        '      "args": [\n        "/repo/tsx/cli.mjs",\n        "/repo/main.ts",\n        "mcp"\n      ]\n    }\n  }\n}',
    );
    const c = readFileSync(join(code, "mcp.json"), "utf8");
    // after github's line, whose comment stays with it; github has a trailing comma, so ufsm gets one too
    assert.equal(
      c,
      codeBefore.replace(
        "// trailing\n",
        '// trailing\n\t\t"ufsm": {\n\t\t\t"type": "stdio",\n\t\t\t"command": "/opt/node/bin/node",\n\t\t\t"args": [\n' +
          '\t\t\t\t"/repo/tsx/cli.mjs",\n\t\t\t\t"/repo/main.ts",\n\t\t\t\t"mcp"\n\t\t\t]\n\t\t},\n',
      ),
    );
    const v = parseJson(c, { comments: true }).value as { servers: Record<string, unknown> };
    assert.deepEqual(Object.keys(v.servers), ["github", "ufsm"]);
    assert.equal(run(dir, "remove", [], "win32").code, 0);
    assert.equal(readFileSync(join(code, "mcp.json"), "utf8"), codeBefore);
    assert.equal(
      readFileSync(join(desktop, "claude_desktop_config.json"), "utf8"),
      '{\n  "globalShortcut": "Ctrl+Space",\n  "mcpServers": {}\n}',
    );
  });
});

describe("JSON member edits", () => {
  it("handles one-line files and first/only members", () => {
    const e = { command: "c" };
    assert.equal(
      setMember('{"mcpServers":{}}', {}, "mcpServers", "ufsm", e).text,
      '{"mcpServers":{"ufsm": {"command":"c"}}}',
    );
    assert.equal(
      setMember('{"a":1}', {}, "mcpServers", "ufsm", e).text,
      '{"a":1, "mcpServers":{"ufsm":{"command":"c"}}}',
    );
    assert.equal(setMember("{}", {}, "mcpServers", "ufsm", e).text, '{"mcpServers": {"ufsm":{"command":"c"}}}');
    assert.equal(deleteMember('{"s": {"ufsm": 1, "b": 2}}', {}, "s", "ufsm").text, '{"s": {"b": 2}}');
    assert.equal(deleteMember('{"s": {"a": 1, "ufsm": 2, "b": 3}}', {}, "s", "ufsm").text, '{"s": {"a": 1, "b": 3}}');
    assert.equal(deleteMember('{"s": {"ufsm": 1}}', {}, "s", "ufsm").text, '{"s": {}}');
    assert.equal(deleteMember('{"t": 1}', {}, "s", "ufsm").change, "absent");
  });

  it("parses like JSON.parse", () => {
    for (const t of ['{"a":[1,-2.5e3,{"b":null}],"c":"\\ud83d\\ude00"}', "[]", ' "x" ', "\ufeff{}"])
      assert.deepEqual(parseJson(t).value, JSON.parse(t.replace(/^\ufeff/, "")));
    for (const t of ["{", '{"a":1,}', "{'a':1}", '{"a":01}', "[1 2]", "// c\n{}", '{"a":"\t"}'])
      assert.throws(() => parseJson(t), /line \d+, column \d+/, t);
    assert.deepEqual(parseJson('// c\n{"a": [1,], /* x */ "b": 2,}', { comments: true }).value, { a: [1], b: 2 });
  });

  const C = { comments: true };
  const V = { type: "stdio" };
  const VALUE = '{\n      "type": "stdio"\n    }';

  it("keeps comments where they are when removing (VS Code's mcp.json)", () => {
    const cases: [before: string, after: string][] = [
      // a member before it, a comment between them: the comment stays with that member
      [
        '{\n  "servers": {\n    "a": 1, // about a\n    "ufsm": {}\n  }\n}',
        '{\n  "servers": {\n    "a": 1 // about a\n  }\n}',
      ],
      // the first member: the comment above the next entry stays
      [
        '{\n  "servers": {\n    "ufsm": {},\n    // about b\n    "b": 2\n  }\n}',
        '{\n  "servers": {\n    // about b\n    "b": 2\n  }\n}',
      ],
      // the only member, with a comment above it
      ['{\n  "servers": {\n    // mine\n    "ufsm": {}\n  }\n}', '{\n  "servers": {\n    // mine\n  }\n}'],
      // its own comment stays too, on a line of its own
      [
        '{\n  "servers": {\n    "ufsm": {}, // note\n    "b": 2\n  }\n}',
        '{\n  "servers": {\n    // note\n    "b": 2\n  }\n}',
      ],
      ['{"servers": {"a": 1, /* x */ "ufsm": 2}}', '{"servers": {"a": 1 /* x */}}'],
    ];
    for (const [before, after] of cases) {
      const r = deleteMember(before, C, "servers", "ufsm");
      assert.equal(r.text, after, before);
      checkMemberEdit(before, r.text, C, "servers", "ufsm");
    }
  });

  it("keeps comments where they are when inserting, and removes to the same bytes", () => {
    const cases: [before: string, after: string][] = [
      // an object with only a comment
      ['{\n  "servers": { // note\n  }\n}', `{\n  "servers": { // note\n    "ufsm": ${VALUE}\n  }\n}`],
      [
        '{\n  "servers": {\n    // add servers here\n  }\n}',
        `{\n  "servers": {\n    // add servers here\n    "ufsm": ${VALUE}\n  }\n}`,
      ],
      // a note after the last member is that member's: the new one goes after it
      [
        '{\n  "servers": {\n    "a": 1 // note\n  }\n}',
        `{\n  "servers": {\n    "a": 1, // note\n    "ufsm": ${VALUE}\n  }\n}`,
      ],
      [
        '{\n  "servers": {\n    "a": 1 /* n */ /* m */\n  }\n}',
        `{\n  "servers": {\n    "a": 1, /* n */ /* m */\n    "ufsm": ${VALUE}\n  }\n}`,
      ],
      ['{"servers": {"a": 1 /* x */}}', '{"servers": {"a": 1, /* x */ "ufsm": {"type":"stdio"}}}'],
    ];
    for (const [before, after] of cases) {
      const r = setMember(before, C, "servers", "ufsm", V);
      assert.equal(r.text, after, before);
      checkMemberEdit(before, r.text, C, "servers", "ufsm");
      assert.equal(deleteMember(r.text, C, "servers", "ufsm").text, before, "round trip");
    }
  });

  it("checks byte by byte that only the entry and one comma changed", () => {
    const check = (before: string, after: string) => () => checkMemberEdit(before, after, C, "servers", "ufsm");
    const note = '{\n  "servers": {\n    "a": 1 // note\n  }\n}';
    // what the old edits did: a comment lost, or moved onto the new entry
    assert.throws(
      check(
        '{\n  "servers": {\n    "a": 1, // about a\n    "ufsm": 1\n  }\n}',
        '{\n  "servers": {\n    "a": 1\n  }\n}',
      ),
      /change more than "servers.ufsm"/,
    );
    assert.throws(
      check('{\n  "servers": {\n    "ufsm": 1,\n    // b\n    "b": 2\n  }\n}', '{\n  "servers": {\n    "b": 2\n  }\n}'),
      /change more/,
    );
    assert.throws(
      check('{\n  "servers": { // note\n  }\n}', '{\n  "servers": {\n    "ufsm": 1\n  }\n}'),
      /change more/,
    );
    assert.throws(
      check(note, '{\n  "servers": {\n    "a": 1,\n    "ufsm": 1 // note\n  }\n}'),
      /move a comment onto the new entry/,
    );
    // anything else that changes
    assert.throws(check(note, '{\n  "servers": {\n    "a": 2, // note\n    "ufsm": 1\n  }\n}'), /change more/);
    assert.throws(check(note, '{\n  "servers": {\n    "a": 1, // Note\n    "ufsm": 1\n  }\n}'), /change more/);
    assert.throws(check(note, '{\n  "servers": {\n    "a": 1,, // note\n    "ufsm": 1\n  }\n}'));
    assert.throws(
      check('{"servers": {"ufsm": 1}, "x": "a b"}', '{"servers": {"ufsm": 2}, "x": "a  b"}'),
      /change more/,
    );
    assert.throws(check('{"servers": {}}', '{"servers": {} }'), /without changing the entry/);
    // what is fine: whitespace, the entry's own text, the container when it is new
    check(note, '{\n  "servers": {\n    "a": 1, // note\n    "ufsm": {"x": [1, 2]}\n  }\n}')();
    check('{"servers": {"ufsm": 1}}', '{"servers": {"ufsm": {"y": 2}}}')();
    check('{"x": 1}', '{"x": 1, "servers": {"ufsm": 1}}')();
    assert.throws(check('{"x": 1}', '{"x": 1, "servers": {"ufsm": 1, "b": 1}}'), /change more/);
  });
});
