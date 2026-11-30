// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Jonas Blixt <jonas@blxt.se>

/**
 * The machine `ufsm mcp` works on when no editor is open: one document in memory, an undo stack of whole documents,
 * files read and written with Node. Model files are always written by serializeV1, through a temporary file renamed over
 * the old one. Generated code follows the editor's `write_generated` (apps/editor/src-tauri/src/main.rs): plain file
 * names with a generated-code extension, in a folder relative to the model's (or absolute), never over a file uFSM did
 * not generate.
 */
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { basename, dirname, extname, isAbsolute, join, resolve } from "node:path";
import { loadModel, serializeV1, type UfsmDocument } from "@ufsm/core";
import { newDocument } from "@ufsm/core/edit";
import type { AgentHost, AgentMachine, Picture, ScreenshotOptions, VersionSource } from "@ufsm/core/agent";
import type { GeneratedFile } from "@ufsm/core";
import { readVersion } from "./versions";

const UNDO_DEPTH = 100;

export class HeadlessHost implements AgentHost {
  readonly mode = "headless" as const;
  private machine: AgentMachine | undefined;
  private undos: UfsmDocument[] = [];
  private redos: UfsmDocument[] = [];
  /** Draws a sheet (set by the server when a renderer is available). */
  render: ((doc: UfsmDocument, opts: ScreenshotOptions) => Promise<Picture>) | undefined;

  constructor(private readonly cwd: string = process.cwd()) {}

  current(): AgentMachine | undefined {
    return this.machine;
  }

  /** Whether anything was done to the machine: the server bridges to an editor that starts later only before that. */
  get untouched(): boolean {
    return this.machine === undefined;
  }

  edit<R>(recipe: (doc: UfsmDocument) => R): R {
    const m = this.machine;
    if (!m) throw new Error("no machine is open");
    const work = structuredClone(m.doc);
    const out = recipe(work);
    if (serializeV1(work) !== serializeV1(m.doc)) {
      this.undos.push(m.doc);
      if (this.undos.length > UNDO_DEPTH) this.undos.shift();
      this.redos = [];
      this.machine = { ...m, doc: work, dirty: true };
    }
    return out;
  }

  undo(): boolean {
    const prev = this.undos.pop();
    if (!prev || !this.machine) return false;
    this.redos.push(this.machine.doc);
    this.machine = { ...this.machine, doc: prev, dirty: true };
    return true;
  }

  redo(): boolean {
    const next = this.redos.pop();
    if (!next || !this.machine) return false;
    this.undos.push(this.machine.doc);
    this.machine = { ...this.machine, doc: next, dirty: true };
    return true;
  }

  private abs(p: string): string {
    return isAbsolute(p) ? p : resolve(this.cwd, p);
  }

  async open(path: string): Promise<void> {
    const file = this.abs(path);
    const loaded = loadModel(readFileSync(file, "utf8"));
    // a converted v0 file must not be overwritten in v1 by a plain save
    this.machine =
      loaded.sourceVersion === 0 ? { doc: loaded.doc, dirty: true } : { doc: loaded.doc, path: file, dirty: false };
    this.undos = [];
    this.redos = [];
  }

  async save(path?: string): Promise<string> {
    const m = this.machine;
    if (!m) throw new Error("no machine is open");
    const file = path ? this.abs(path) : m.path;
    if (!file) throw new Error("the machine has no file yet: give save a path");
    if (!file.toLowerCase().endsWith(".ufsm")) throw new Error("a model file ends in .ufsm");
    mkdirSync(dirname(file), { recursive: true });
    // a crash or a full disk midway leaves the old file, not half of the new one
    const tmp = join(dirname(file), `.${basename(file)}.${process.pid}.tmp`);
    try {
      writeFileSync(tmp, serializeV1(m.doc), { flag: "wx" });
      for (let attempt = 0; ; attempt++) {
        try {
          renameSync(tmp, file);
          break;
        } catch (e) {
          // Windows: another program (a viewer, a virus scanner) may have the file open for a moment
          const code = (e as NodeJS.ErrnoException).code;
          if (attempt >= 10 || (code !== "EPERM" && code !== "EACCES" && code !== "EBUSY")) throw e;
          await new Promise((r) => setTimeout(r, 50));
        }
      }
    } catch (e) {
      rmSync(tmp, { force: true });
      throw e;
    }
    this.machine = { ...m, path: file, dirty: false };
    return file;
  }

  newMachine(name: string): void {
    this.machine = { doc: newDocument(name), dirty: true };
    this.undos = [];
    this.redos = [];
  }

  async writeGenerated(dir: string, files: GeneratedFile[]): Promise<string[]> {
    const m = this.machine;
    const base = isAbsolute(dir) ? dir : m?.path ? resolve(dirname(m.path), dir) : undefined;
    if (!base)
      throw new Error("save the machine first (generated files go next to it), or give out as an absolute path");
    for (const f of files) {
      const plain = f.name !== "" && f.name !== "." && f.name !== ".." && !/[/\\:]/.test(f.name);
      if (!plain || !GENERATED_EXTENSIONS.includes(extname(f.name).slice(1)))
        throw new Error(`not a generated file name: ${f.name}`);
    }
    const paths = files.map((f) => join(base, f.name));
    const foreign = paths.filter((p) => existsSync(p) && !isGenerated(p));
    if (foreign.length) throw new Error(`not overwriting files uFSM did not generate: ${foreign.join(", ")}`);
    mkdirSync(base, { recursive: true });
    files.forEach((f, i) => writeFileSync(paths[i]!, f.text));
    return paths;
  }

  readVersion = (source: VersionSource): Promise<{ text: string; label: string }> =>
    readVersion(source, this.machine?.path, this.cwd);

  screenshot = async (opts: ScreenshotOptions): Promise<Picture> => {
    if (!this.machine) throw new Error("no machine is open");
    if (!this.render) throw new Error("pictures need the renderer, which is not available in this session");
    return this.render(this.machine.doc, opts);
  };
}

/** Did uFSM write this file? Its first line carries the generated-code mark (a folder or an unreadable file: no). */
function isGenerated(path: string): boolean {
  try {
    const first = readFileSync(path, "utf8").split("\n", 1)[0] ?? "";
    return first.toLowerCase().includes(GENERATED_MARK);
  } catch {
    return false;
  }
}

/** What the first line of every generated file says (the Rust shell checks the same words). */
const GENERATED_MARK = "generated by ufsm";

/** The extensions of generated files (GENERATED_EXTENSIONS in the Rust shell). */
const GENERATED_EXTENSIONS = ["h", "c", "py", "ts", "rs", "go", "hpp", "cs"];
