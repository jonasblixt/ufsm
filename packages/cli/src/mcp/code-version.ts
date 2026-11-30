// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Jonas Blixt <jonas@blxt.se>

/**
 * Which code a running `ufsm mcp` runs, and whether its checkout has moved on since. An MCP client starts the server
 * once and keeps it for the whole session, so a server started from a source checkout keeps the code it loaded while
 * the checkout is pulled or switched under it: new commands and fixes stay invisible until the client reconnects. The
 * server records the checkout's git HEAD at start and, before tool calls (at most every few seconds), compares it with
 * the HEAD now; when they differ, the reply says so once. A released binary has nothing to compare.
 */
import { existsSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { git } from "./versions";

/** The uFSM source checkout this server runs from, or undefined (a released binary, a copy without git). */
export function sourceCheckout(): string | undefined {
  const root = fileURLToPath(new URL("../../../../", import.meta.url));
  return existsSync(join(root, ".git")) && existsSync(join(root, "packages", "cli", "src", "main.ts"))
    ? root
    : undefined;
}

export interface CodeVersion {
  /** The commit checked out (full sha). */
  sha: string;
  /** The work tree had changes to tracked files. */
  dirty: boolean;
}

/** The commit `repo` has checked out, or undefined when git cannot say. */
export async function headSha(repo: string): Promise<string | undefined> {
  const sha = (await git(repo, ["rev-parse", "HEAD"]).catch(() => "")).trim();
  return /^[0-9a-f]{7,64}$/.test(sha) ? sha : undefined;
}

/** The commit and whether tracked files were changed: what a server records about its code when it starts. */
export async function codeVersion(repo: string): Promise<CodeVersion | undefined> {
  const sha = await headSha(repo);
  if (!sha) return undefined;
  const status = await git(repo, ["status", "--porcelain", "--untracked-files=no"]).catch(() => "");
  return { sha, dirty: status.trim() !== "" };
}

export const shortSha = (sha: string): string => sha.slice(0, 7);

/** `0.12.0+1a2b3c4` (`.dirty` when tracked files were changed): the version a server from a checkout reports. */
export function versionWithBuild(version: string, code: CodeVersion | undefined): string {
  return code ? `${version}+${shortSha(code.sha)}${code.dirty ? ".dirty" : ""}` : version;
}

/** The line a reply gets once the checkout is at another commit than the server started from. */
export function staleLine(started: string, now: string): string {
  return `note: this ufsm server runs older code than its checkout (started at ${shortSha(started)}, checkout now at ${shortSha(now)}): commands and fixes added since are missing. Reconnect the server to use the new code (in Claude Code: /mcp, then reconnect ufsm).`;
}

export interface StaleWatchOptions {
  /** Look at most this often (default 5 s): a tool call between looks is not delayed. */
  intervalMs?: number;
  now?: () => number;
}

/**
 * Compares the checkout with the code a server started from. `check` gives the stale line once per commit the
 * checkout moves to (again after it moved back and on), and nothing between looks.
 */
export class StaleWatch {
  private lastLook = -Infinity;
  private warned: string | undefined;

  constructor(
    private readonly started: string,
    private readonly probe: () => Promise<string | undefined>,
    private readonly opts: StaleWatchOptions = {},
  ) {}

  async check(): Promise<string | undefined> {
    const now = (this.opts.now ?? Date.now)();
    if (now - this.lastLook < (this.opts.intervalMs ?? 5000)) return undefined;
    this.lastLook = now;
    const sha = await this.probe().catch(() => undefined);
    if (sha === undefined) return undefined;
    if (sha === this.started) {
      this.warned = undefined;
      return undefined;
    }
    if (sha === this.warned) return undefined;
    this.warned = sha;
    return staleLine(this.started, sha);
  }
}
