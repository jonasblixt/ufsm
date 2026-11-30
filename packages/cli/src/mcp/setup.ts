// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Jonas Blixt <jonas@blxt.se>

/**
 * `ufsm mcp setup` and `ufsm mcp remove`: register uFSM's MCP server with AI clients (Claude Code, Claude Desktop,
 * Cursor, VS Code), or take it out again, by changing only the `ufsm` entry of each client's config file.
 *
 * The edit is textual (jsonc.ts): the entry's bytes change and nothing else, which matters for `~/.claude.json`, a large
 * file other tools keep their data in. Before writing, both versions are compared twice: parsed (everything but the
 * entry must be equal) and token by token (every comment kept, nothing but the entry and one comma changed), or nothing
 * is written. The original is first copied to `<file>.ufsm-setup.bak` (a numbered name when one with other contents is
 * there: a backup is never overwritten), then the new text goes to a temporary file that is renamed over the original
 * once the original is seen unchanged one last time. A file that does not parse is left alone, and a client whose
 * folder does not exist is skipped unless it was named with `--client`.
 *
 * Every path comes from a `SetupEnv`; `UFSM_SETUP_HOME` puts all of them under one folder (tests, trying it out).
 */
import {
  existsSync,
  chmodSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, extname, join } from "node:path";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { isDeepStrictEqual } from "node:util";
import {
  JsonShapeError,
  JsonSyntaxError,
  checkMemberEdit,
  deleteMember,
  parseJson,
  setMember,
  type JsonValue,
  type ParseOptions,
} from "./jsonc";

/** The name of the entry in every client's server list. */
export const SERVER_NAME = "ufsm";

export const CLIENT_IDS = ["claude-code", "claude-desktop", "cursor", "vscode"] as const;
export type ClientId = (typeof CLIENT_IDS)[number];

export interface ServerCommand {
  command: string;
  args: string[];
}

/**
 * The command a client runs to start `ufsm mcp`, for this install: a single binary runs itself with `mcp`; from a
 * checkout, Node runs tsx's CLI on main.ts (absolute paths, so the client's PATH and working folder do not matter).
 * Another script runtime (Bun, Deno) is refused: what it would need to start the server is not known to work.
 */
export function serverCommand(opts: { headless?: boolean; execPath?: string } = {}): ServerCommand {
  const execPath = opts.execPath ?? process.execPath;
  const extra = opts.headless ? ["--headless"] : [];
  // a Windows path names its runtime after its last backslash, whatever the platform setup runs on
  const file = execPath.split(/[\\/]/).pop() ?? execPath;
  const runtime = basename(file, extname(file)).toLowerCase();
  if (runtime === "bun" || runtime === "deno")
    throw new Error(
      `cannot register a server that runs on ${runtime}: run setup with Node (npm run ufsm -- mcp setup) or from the ufsm binary`,
    );
  if (runtime !== "node" && runtime !== "nodejs") return { command: execPath, args: ["mcp", ...extra] };
  let tsx: string;
  try {
    tsx = createRequire(import.meta.url).resolve("tsx/cli");
  } catch {
    throw new Error("cannot find tsx (run `npm install` in the uFSM checkout first)");
  }
  const main = fileURLToPath(new URL("../main.ts", import.meta.url));
  return { command: execPath, args: [tsx, main, "mcp", ...extra] };
}

/** Where the clients keep their configuration. */
export interface SetupEnv {
  platform: NodeJS.Platform;
  home: string;
  /** Windows: %APPDATA% (Roaming) and %LOCALAPPDATA%. */
  appData: string;
  localAppData: string;
  /** Linux: $XDG_CONFIG_HOME or ~/.config. */
  configHome: string;
  /** Claude Code's CLAUDE_CONFIG_DIR, which moves `.claude.json` there. */
  claudeConfigDir?: string;
}

export function setupEnv(env: NodeJS.ProcessEnv = process.env, platform: NodeJS.Platform = process.platform): SetupEnv {
  const sandbox = env["UFSM_SETUP_HOME"];
  if (sandbox) {
    // everything under one folder: nothing from the real environment
    return {
      platform,
      home: sandbox,
      appData: join(sandbox, "AppData", "Roaming"),
      localAppData: join(sandbox, "AppData", "Local"),
      configHome: join(sandbox, ".config"),
    };
  }
  const home = (platform === "win32" ? env["USERPROFILE"] : env["HOME"]) || homedir();
  const claudeConfigDir = env["CLAUDE_CONFIG_DIR"];
  return {
    platform,
    home,
    appData: env["APPDATA"] || join(home, "AppData", "Roaming"),
    localAppData: env["LOCALAPPDATA"] || join(home, "AppData", "Local"),
    configHome: env["XDG_CONFIG_HOME"] || join(home, ".config"),
    ...(claudeConfigDir ? { claudeConfigDir } : {}),
  };
}

export interface ClientConfig {
  id: ClientId;
  label: string;
  file: string;
  /** The client counts as installed when this file or folder exists. */
  marker: string;
  /** Other folders of the same client that exist (Claude Desktop from the Store and from its installer); not changed. */
  others?: string[];
  /** The object in the file that holds the servers. */
  container: "mcpServers" | "servers";
  parse: ParseOptions;
  entry(cmd: ServerCommand): JsonValue;
}

const DESKTOP_CONFIG = "claude_desktop_config.json";

/**
 * Claude Desktop on Windows: from the Microsoft Store (MSIX) it reads its AppData from the package's own copy, from its
 * installer from %APPDATA%\Claude. A folder with a config file wins, then one that exists (the Store's first).
 */
function claudeDesktopWindows(env: SetupEnv): { dir: string; others: string[] } {
  const packages = join(env.localAppData, "Packages");
  const roaming = join(env.appData, "Claude");
  const candidates: string[] = [];
  try {
    for (const d of readdirSync(packages).sort())
      if (/^Claude_/.test(d)) candidates.push(join(packages, d, "LocalCache", "Roaming", "Claude"));
  } catch {
    // no Packages folder
  }
  candidates.push(roaming);
  const existing = candidates.filter((d) => existsSync(d));
  const dir = existing.find((d) => existsSync(join(d, DESKTOP_CONFIG))) ?? existing[0] ?? roaming;
  return { dir, others: existing.filter((d) => d !== dir) };
}

function appSupport(env: SetupEnv, name: string): string {
  if (env.platform === "win32") return join(env.appData, name);
  if (env.platform === "darwin") return join(env.home, "Library", "Application Support", name);
  return join(env.configHome, name);
}

export function clientConfigs(env: SetupEnv): ClientConfig[] {
  const stdio = (cmd: ServerCommand): JsonValue => ({ command: cmd.command, args: cmd.args });
  const desktop = env.platform === "win32" ? claudeDesktopWindows(env) : { dir: appSupport(env, "Claude"), others: [] };
  const claudeDir = desktop.dir;
  const codeUser = join(appSupport(env, "Code"), "User");
  return [
    {
      id: "claude-code",
      label: "Claude Code",
      file: join(env.claudeConfigDir ?? env.home, ".claude.json"),
      marker: env.claudeConfigDir ?? join(env.home, ".claude"),
      container: "mcpServers",
      parse: {},
      // as `claude mcp add --scope user` writes it
      entry: (cmd) => ({ type: "stdio", command: cmd.command, args: cmd.args, env: {} }),
    },
    {
      id: "claude-desktop",
      label: "Claude Desktop",
      file: join(claudeDir, DESKTOP_CONFIG),
      marker: claudeDir,
      ...(desktop.others.length ? { others: desktop.others } : {}),
      container: "mcpServers",
      parse: {},
      entry: stdio,
    },
    {
      id: "cursor",
      label: "Cursor",
      file: join(env.home, ".cursor", "mcp.json"),
      marker: join(env.home, ".cursor"),
      container: "mcpServers",
      parse: {},
      entry: stdio,
    },
    {
      id: "vscode",
      label: "VS Code",
      file: join(codeUser, "mcp.json"),
      marker: codeUser,
      container: "servers",
      parse: { comments: true },
      entry: (cmd) => ({ type: "stdio", command: cmd.command, args: cmd.args }),
    },
  ];
}

export type Status = "added" | "updated" | "unchanged" | "removed" | "skipped" | "failed";

export interface Outcome {
  client: ClientConfig;
  status: Status;
  /** Why, for skipped and failed; "new file" when the file was (or would be) created. */
  detail?: string;
  entry?: JsonValue;
  previous?: JsonValue;
  /** Where the copy of the original was written. */
  backup?: string;
}

export interface ApplyOptions {
  /** The entry to write; undefined removes it. */
  entry?: JsonValue;
  dryRun?: boolean;
  /** Create the file (and its folder) when missing: the client was named. */
  create?: boolean;
}

/** Refuse unless `after` is `before` with only `container[key]` set to `entry` (or removed when undefined). */
function checkOnlyEntry(before: JsonValue, after: JsonValue, container: string, key: string, entry?: JsonValue): void {
  const obj = (v: JsonValue): { [k: string]: JsonValue } | undefined =>
    v !== null && typeof v === "object" && !Array.isArray(v) ? v : undefined;
  const b = obj(before),
    a = obj(after);
  const fail = (what: string): never => {
    throw new Error(`the edit would change ${what}; nothing written`);
  };
  if (!b || !a) return fail("the file's top level");
  const bKeys = Object.keys(b).filter((k) => k !== container);
  const aKeys = Object.keys(a).filter((k) => k !== container);
  if (!isDeepStrictEqual(bKeys, aKeys)) fail("the file's top-level keys");
  for (const k of bKeys) if (!isDeepStrictEqual(b[k], a[k])) fail(`"${k}"`);
  const bc = Object.hasOwn(b, container) ? obj(b[container]!) : {};
  const ac = obj(a[container] ?? {});
  if (!bc || !ac) return fail(`"${container}"`);
  const bNames = Object.keys(bc).filter((k) => k !== key);
  const aNames = Object.keys(ac).filter((k) => k !== key);
  if (!isDeepStrictEqual(bNames, aNames)) fail(`the other entries of "${container}"`);
  for (const k of bNames) if (!isDeepStrictEqual(bc[k], ac[k])) fail(`"${container}.${k}"`);
  if (entry === undefined ? Object.hasOwn(ac, key) : !isDeepStrictEqual(ac[key], entry)) fail(`"${container}.${key}"`);
}

const BACKUPS = 100;

/**
 * Keep a copy of `original` (the bytes of `file`) next to it: `<file>.ufsm-setup.bak`, or `<file>.ufsm-setup.N.bak` when
 * that one has other contents. An existing backup is never overwritten; one with the same contents is used as it is.
 * Returns its path and whether it was written now.
 */
function backup(file: string, original: Buffer, mode: number): { path: string; made: boolean } {
  for (let n = 0; n < BACKUPS; n++) {
    const path = n === 0 ? `${file}.ufsm-setup.bak` : `${file}.ufsm-setup.${n}.bak`;
    try {
      writeFileSync(path, original, { flag: "wx", mode });
      return { path, made: true };
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw e;
      if (readFileSync(path).equals(original)) return { path, made: false };
    }
  }
  throw new Error(`${BACKUPS} backups (${file}.ufsm-setup.*.bak) are there already: delete the old ones`);
}

/** Wait `ms` milliseconds (setup is synchronous). */
function pause(ms: number): void {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

/**
 * Replace `file`, whose bytes are `original`, with `text`: back the original up first, write a temporary file in the same
 * folder, and rename it over the original right after seeing the original unchanged once more (a client that wrote the
 * file meanwhile keeps its version). Returns the backup's path. `meanwhile` is for tests: it runs after the backup.
 */
export function replaceFile(file: string, text: string, original: Buffer, meanwhile?: () => void): string {
  const mode = statSync(file).mode & 0o777;
  const bak = backup(file, original, mode);
  const tmp = `${file}.${process.pid}.ufsm-tmp`;
  try {
    writeFileSync(tmp, text, { flag: "wx", mode });
    chmodSync(tmp, mode);
    meanwhile?.();
    for (let attempt = 0; ; attempt++) {
      if (!readFileSync(file).equals(original))
        throw new Error("changed by another program meanwhile; nothing written, run it again");
      try {
        renameSync(tmp, file);
        return bak.path;
      } catch (e) {
        // Windows: another process may have the file open for a moment
        const code = (e as NodeJS.ErrnoException).code;
        if (attempt >= 10 || (code !== "EPERM" && code !== "EACCES" && code !== "EBUSY")) throw e;
        pause(50);
      }
    }
  } catch (e) {
    rmSync(tmp, { force: true });
    if (bak.made) rmSync(bak.path, { force: true });
    throw e;
  }
}

/** Add, update or remove the `ufsm` entry in one client's file. */
export function applyClient(client: ClientConfig, opts: ApplyOptions): Outcome {
  const { entry } = opts;
  const base = { client, ...(entry !== undefined ? { entry } : {}) };
  try {
    if (!existsSync(client.file)) {
      if (entry === undefined) return { ...base, status: "unchanged", detail: "no file" };
      if (!opts.create && !existsSync(client.marker))
        return { ...base, status: "skipped", detail: `not installed: no ${client.marker}` };
      if (!opts.dryRun) {
        mkdirSync(dirname(client.file), { recursive: true });
        const text = JSON.stringify({ [client.container]: { [SERVER_NAME]: entry } }, null, 2) + "\n";
        try {
          // small and new: written in place, but never over a file another program created meanwhile
          writeFileSync(client.file, text, { flag: "wx", mode: 0o644 });
        } catch (e) {
          if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw e;
          throw new Error("created by another program meanwhile; nothing written, run it again");
        }
      }
      return { ...base, status: "added", detail: "new file" };
    }
    // edit the file a link points at, not the link
    const file = realpathSync(client.file);
    const raw = readFileSync(file);
    const before = raw.toString("utf8");
    if (!Buffer.from(before, "utf8").equals(raw)) throw new Error("not UTF-8 text; left as it is");
    let edit;
    try {
      edit =
        entry === undefined
          ? deleteMember(before, client.parse, client.container, SERVER_NAME)
          : setMember(before, client.parse, client.container, SERVER_NAME, entry);
    } catch (e) {
      if (e instanceof JsonSyntaxError) throw new Error(`not valid JSON (${e.message}); left as it is`);
      if (e instanceof JsonShapeError) throw new Error(`${e.message}; left as it is`);
      throw e;
    }
    const previous = edit.previous !== undefined ? { previous: edit.previous } : {};
    if (edit.change === "unchanged" || edit.change === "absent") return { ...base, ...previous, status: "unchanged" };
    checkOnlyEntry(
      parseJson(before, client.parse).value,
      parseJson(edit.text, client.parse).value,
      client.container,
      SERVER_NAME,
      entry,
    );
    checkMemberEdit(before, edit.text, client.parse, client.container, SERVER_NAME);
    // what the client will read: plain JSON (a byte order mark is kept, and skipped here as JSON readers do)
    if (!client.parse.comments) JSON.parse(edit.text.replace(/^﻿/, ""));
    if (opts.dryRun) return { ...base, ...previous, status: edit.change };
    return { ...base, ...previous, status: edit.change, backup: replaceFile(file, edit.text, raw) };
  } catch (e) {
    return { ...base, status: "failed", detail: e instanceof Error ? e.message : String(e) };
  }
}

const USAGE = `Usage:
  ufsm mcp setup [--client id]... [--headless] [--dry-run]
  ufsm mcp remove [--client id]... [--dry-run]

Registers uFSM's MCP server (the entry "ufsm") with AI clients, or removes it. Clients: ${CLIENT_IDS.join(", ")}, all
(several with commas or repeated --client). Without --client: every client whose config folder exists; a client named
with --client gets its config file created when it has none. Only the "ufsm" entry changes; the original is kept as
<file>.ufsm-setup.bak (numbered when an older backup is there). Quit the clients first: Claude Desktop rewrites its
file while it runs. --headless registers \`ufsm mcp --headless\` (never the editor). --dry-run shows what would change.`;

export interface SetupIo {
  env?: NodeJS.ProcessEnv;
  platform?: NodeJS.Platform;
  out?: (line: string) => void;
  /** For tests: the command instead of this install's. */
  command?: ServerCommand;
}

/** `ufsm mcp setup|remove ...`; returns the exit code. */
export function runSetup(mode: "setup" | "remove", argv: string[], io: SetupIo = {}): number {
  const out = io.out ?? ((l: string) => console.log(l));
  const { values } = parseArgs({
    args: argv,
    options: {
      client: { type: "string", multiple: true },
      headless: { type: "boolean" },
      "dry-run": { type: "boolean" },
      help: { type: "boolean", short: "h" },
    },
  });
  if (values.help) {
    out(USAGE);
    return 0;
  }
  if (mode === "remove" && values.headless) throw new Error("--headless is for setup only");
  const named = (values.client ?? []).flatMap((c) => c.split(",")).map((c) => c.trim().toLowerCase());
  for (const c of named)
    if (c !== "all" && !(CLIENT_IDS as readonly string[]).includes(c))
      throw new Error(`unknown client '${c}' (one of ${CLIENT_IDS.join(", ")}, all)`);
  const explicit = named.length > 0 && !named.includes("all");
  const clients = clientConfigs(setupEnv(io.env, io.platform)).filter((c) => !explicit || named.includes(c.id));

  const dryRun = values["dry-run"] === true;
  const cmd = mode === "setup" ? (io.command ?? serverCommand({ headless: values.headless === true })) : undefined;
  const quote = (a: string): string => (/\s/.test(a) ? `"${a}"` : a);
  if (cmd) out(`${dryRun ? "Would register" : "Registering"}: ${[cmd.command, ...cmd.args].map(quote).join(" ")}`);

  const would: Partial<Record<Status, string>> = {
    added: "would add",
    updated: "would update",
    removed: "would remove",
  };
  const width = Math.max(...clients.map((c) => c.id.length));
  const outcomes = clients.map((c) =>
    applyClient(c, { ...(cmd ? { entry: c.entry(cmd) } : {}), dryRun, create: explicit }),
  );
  for (const o of outcomes) {
    const status = (dryRun && would[o.status]) || o.status;
    out(`${o.client.id.padEnd(width)}  ${status.padEnd(12)} ${o.client.file}${o.detail ? `  (${o.detail})` : ""}`);
    if (dryRun && (o.status === "added" || o.status === "updated")) {
      if (o.previous !== undefined) out(`    was: ${JSON.stringify(o.previous)}`);
      out(`    new: ${JSON.stringify(o.entry)}`);
    }
    if (o.backup) out(`    backup: ${o.backup}`);
    for (const other of o.client.others ?? []) out(`    also there: ${other} (not changed)`);
  }
  if (outcomes.some((o) => o.status === "failed")) return 1;
  if (mode === "setup" && outcomes.every((o) => o.status === "skipped")) {
    out(`No client found. Name one: ufsm mcp setup --client ${CLIENT_IDS.join("|")}`);
    return 1;
  }
  const changed = outcomes.filter((o) => o.status !== "unchanged" && o.status !== "skipped");
  if (!dryRun && changed.length) {
    out("Restart the clients (or reload their MCP servers) to pick up the change.");
    if (changed.some((o) => o.client.id === "claude-desktop"))
      out(
        "Claude Desktop rewrites its config file while it runs: if it was open, quit it (also from the tray) and run this again.",
      );
  } else if (dryRun && outcomes.some((o) => o.client.id === "claude-desktop" && o.status !== "skipped"))
    out("Quit Claude Desktop before running it for real: it rewrites its config file while it runs.");
  return 0;
}
