// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Jonas Blixt <jonas@blxt.se>

/**
 * The other version compare reads: a model file, or a model file as committed in a git revision (`git show
 * <rev>:<path>`). Read here, in the server's process, for both modes: headless it is the host's readVersion, and for the
 * editor (whose webview reads no files and runs no programs) the server reads it and hands it over as `content`.
 */
import { execFile } from "node:child_process";
import { readFileSync } from "node:fs";
import { basename, dirname, isAbsolute, resolve } from "node:path";
import type { VersionSource } from "@ufsm/core/agent";

/** Run git in `cwd`; resolves with stdout, rejects with git's own message. */
export function git(cwd: string, args: string[], maxBuffer = 64 * 1024 * 1024): Promise<string> {
  return new Promise((done, fail) => {
    execFile("git", args, { cwd, maxBuffer, encoding: "utf8", windowsHide: true }, (err, stdout, stderr) => {
      if (err) {
        const why = (stderr || err.message).trim().split("\n")[0] ?? "";
        fail(
          new Error((err as NodeJS.ErrnoException).code === "ENOENT" ? "git is not installed (or not on PATH)" : why),
        );
      } else done(stdout);
    });
  });
}

/**
 * Read another version of a model: `source.path` (relative to `cwd`) from disk, or with `source.git` that file (else
 * `machinePath`, the open machine's own file) in that revision. Refuses when there is no file to look up, or when it
 * is not in a git work tree.
 */
export async function readVersion(
  source: VersionSource,
  machinePath: string | undefined,
  cwd: string,
): Promise<{ text: string; label: string; file: string }> {
  const abs = (p: string): string => (isAbsolute(p) ? p : resolve(cwd, p));
  if (source.git === undefined) {
    if (source.path === undefined) throw new Error("give path, git or both");
    const file = abs(source.path);
    return { text: readFileSync(file, "utf8"), label: file, file };
  }
  const rev = source.git.trim();
  // a revision, never an option: `git show --output=...` would write a file
  if (rev === "" || rev.startsWith("-") || /[\s\0]/.test(rev)) throw new Error(`not a git revision: ${q(source.git)}`);
  const file = source.path !== undefined ? abs(source.path) : machinePath;
  if (file === undefined)
    throw new Error(
      "the open machine has no file yet, so there is nothing in git to compare with: save it, or give path",
    );
  const dir = dirname(file);
  const inside = await git(dir, ["rev-parse", "--is-inside-work-tree"]).catch(() => "");
  if (inside.trim() !== "true") throw new Error(`${file} is not in a git work tree`);
  // `./name` is relative to git's working folder, so the file is found wherever the repository's root is
  const text = await git(dir, ["show", `${rev}:./${basename(file)}`]).catch((e: unknown) => {
    throw new Error(`git show ${rev}:${basename(file)} failed: ${e instanceof Error ? e.message : String(e)}`);
  });
  return { text, label: `${rev}:${basename(file)}`, file };
}

const q = (s: string): string => JSON.stringify(s);
