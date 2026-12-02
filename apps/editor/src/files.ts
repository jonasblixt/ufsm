// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Jonas Blixt <jonas@blxt.se>

/**
 * Machines as files: open (v0 files are converted in memory and never overwritten silently), File › New, save and
 * save as (the first save of a new machine names it after its file), close (asking first when there are unsaved
 * changes). Each open machine gets its tab and its section in the explorer. The desktop app remembers the machines
 * opened or saved last (File › Open Recent). File › Export SVG writes the sheet shown as a drawing (export-svg.ts);
 * File › Print sends every sheet to the system's print dialog (print.ts).
 */
import { UfsmFormatError, loadModel, serializeV1, type DocIndex, type LoadedModel } from "@ufsm/core";
import { sheetInfo } from "@ufsm/core/diagram";
import { newDocument, setMachineName } from "@ufsm/core/edit";
import { el, type App } from "./app";
import { explorerEntry } from "./explorer";
import { exportTheme, sheetSvg, svgFileName } from "./export-svg";
import {
  addRecent,
  baseName,
  confirmDiscard,
  forgetRecent,
  inTauri,
  isMac,
  openModelFile,
  openRecentFile,
  printWindow,
  readModelPath,
  recentFiles,
  samePath,
  saveModelFile,
  saveTextFile,
  type OpenedFile,
} from "./platform";
import { mountPrintJob, printJob, type PrintJob } from "./print";
import { canvasSvgMeasure } from "./render";
import type { DocSession } from "./session";
import { buildTree, type Tree } from "./tree";
import { nameOnSave, untitledName } from "./untitled";

export interface Files {
  /** Open a model in a new tab and show it. */
  showModel(loaded: LoadedModel, fileName: string, path: string | undefined, untitled?: string): DocSession;
  openModel(): Promise<void>;
  /** The machines opened or saved last, most recent first (paths; empty in the browser build). */
  readonly recent: readonly string[];
  /** Read the recent list (at start). */
  loadRecent(): Promise<void>;
  /** Open a machine from the recent list; one that cannot be read is taken off it. */
  openRecent(path: string): Promise<void>;
  clearRecent(): Promise<void>;
  /** File › New: an empty machine in a new tab, named untitled (untitled2, ... while those are open). */
  newModel(): void;
  saveModel(saveAs?: boolean): Promise<void>;
  /** Open a model by path for an agent (the shell granted it); resolves when it is shown. Throws when it cannot. */
  openPath(path: string): Promise<DocSession>;
  /** Save the active machine for an agent: to `path`, or where it came from. Returns the path. Throws on failure. */
  saveTo(path: string | undefined): Promise<string>;
  /** Close a machine; asks first when it has unsaved changes. Resolves true when it was closed. */
  closeDoc(d: DocSession | undefined, force?: boolean): Promise<boolean>;
  /** The sheet shown as SVG text, with or without the drawing frame (default: the setting). */
  sheetSvg(frame?: boolean): string | undefined;
  /** File › Export SVG: write the sheet shown to a file the user picks. */
  exportSvg(): Promise<void>;
  /** The active machine as File › Print lays it out: one page per sheet. */
  printJob(): PrintJob | undefined;
  /** File › Print: every sheet of the active machine through the system's print dialog. */
  print(): Promise<void>;
}

export function createFiles(app: App): Files {
  const ws = app.ws;
  const explorerEl = el<HTMLElement>("explorer");
  const explorerEmptyEl = el<HTMLElement>("explorer-empty");
  const fileInput = el<HTMLInputElement>("file-input");
  const printRootEl = el<HTMLElement>("print-root");
  let recent: readonly string[] = [];

  /** Put a path first in the recent list (desktop only; a failure only costs the list entry). */
  const remember = (path: string): void => {
    if (!inTauri) return;
    addRecent(path).then(
      (list) => (recent = list),
      (e: unknown) => console.error(e),
    );
  };

  const closeDoc = async (d: DocSession | undefined, force = false): Promise<boolean> => {
    if (!d) return false;
    if (!force && d.dirty && !(await confirmDiscard(`${d.fileName} has unsaved changes. Close it and discard them?`)))
      return false;
    if (!ws.sessions.includes(d)) return false;
    d.explorer?.entry.root.remove();
    explorerEmptyEl.hidden = ws.sessions.length > 1;
    ws.close(d);
    return true;
  };

  const showModel = (
    loaded: LoadedModel,
    fileName: string,
    path: string | undefined,
    untitled?: string,
  ): DocSession => {
    const d = ws.open(loaded, fileName, path, untitled);
    const entry = explorerEntry(
      () => ws.activate(d),
      () => void closeDoc(d),
    );
    const inDoc = (go: () => void): void => {
      ws.activate(d);
      go();
    };
    const makeTree = (ix: DocIndex): Tree =>
      buildTree(entry.body, ix, {
        onState: (s) => inDoc(() => app.nav.revealVertex(s)),
        onRegion: (r) => inDoc(() => app.nav.onTreeRegion(r)),
      });
    let treeMachine = loaded.doc.machine;
    const explorer = {
      entry,
      tree: makeTree(d.index),
      // Build the tree again when the machine section changed since it was built (edits, undo, redo).
      syncTree: () => {
        if (d.history.current.machine === treeMachine) return;
        treeMachine = d.history.current.machine;
        explorer.tree = makeTree(d.index);
        explorer.tree.setSheet(d.sheet.id);
      },
    };
    d.explorer = explorer;
    explorerEl.append(entry.root);
    explorerEmptyEl.hidden = true;
    ws.activate(d);
    if (loaded.sourceVersion === 0) app.shell.setStatus("Converted from the v0 format. Save to write it as v1.");
    requestAnimationFrame(() => {
      if (ws.active === d) app.canvas.fit();
    });
    return d;
  };

  /** The tab that has the file at `path` open, if one has. */
  const openAt = (path: string): DocSession | undefined =>
    ws.sessions.find((d) => d.path !== undefined && samePath(d.path, path));

  /** Show a file that was read: in a new tab, or the tab that already has it. */
  const showOpened = (file: OpenedFile): DocSession => {
    // The same file twice would be two diverging copies: show the open one instead (C:\m.ufsm and c:/M.ufsm are one
    // file on Windows; an agent's save compares paths the same way).
    const open = inTauri ? openAt(file.path) : undefined;
    if (open) {
      ws.activate(open);
      app.shell.setStatus(`${open.fileName} is already open`);
      return open;
    }
    const d = showModel(loadModel(file.text), file.name, inTauri ? file.path : undefined);
    remember(file.path);
    return d;
  };
  const openFailed = (e: unknown): void => {
    app.shell.setStatus(e instanceof UfsmFormatError ? `Not a valid uFSM model: ${e.message}` : String(e));
    console.error(e);
  };

  /** The sheet `d` shows as SVG, in the light appearance of the theme in settings. */
  const svgOf = (d: DocSession | undefined, frame = app.settings.settings.exportFrame): string | undefined =>
    d &&
    sheetSvg(d.index, d.sheet, {
      frame,
      theme: exportTheme(app.settings.settings.theme),
      measure: canvasSvgMeasure(),
      // No file name in the title block before File › New's first save, as on the canvas.
      ...(d.untitled ? {} : { fileName: d.fileName }),
    });

  const jobOf = (d: DocSession | undefined): PrintJob | undefined =>
    d &&
    printJob(d.index, {
      theme: exportTheme(app.settings.settings.theme),
      measure: canvasSvgMeasure(),
      ...(d.untitled ? {} : { fileName: d.fileName }),
    });

  /** Takes the pages of the last print out of the window. */
  let clearPrint = (): void => undefined;
  // Where the webview prints by itself the pages can go once the dialog closes. macOS prints through the shell,
  // which may still be reading the window then: there they stay until the next print.
  if (!(isMac && inTauri)) window.addEventListener("afterprint", () => clearPrint());

  /**
   * Write a machine to `target`, or to a file the user picks (undefined). Returns the path written, or undefined when
   * the user cancelled.
   */
  const writeModel = async (d: DocSession, target: string | undefined): Promise<string | undefined> => {
    let version = d.history.version;
    const written = await saveModelFile(
      (to) => {
        // A new machine still called by its placeholder takes the name of its file (the generated code is named after it).
        const name = nameOnSave(d.history.current.name, d.untitled, baseName(to));
        if (name !== undefined && d.edit((x) => setMachineName(x, name)) && d === ws.active) ws.changed("document");
        version = d.history.version;
        return serializeV1(d.history.current);
      },
      target,
      d.fileName,
    );
    if (!written) return undefined;
    d.path = inTauri ? written : undefined;
    remember(written);
    d.fileName = baseName(written);
    d.savedVersion = version;
    d.untitled = undefined;
    d.notes = [];
    ws.changed("document");
    app.shell.setStatus(`Saved ${d.fileName}`);
    return written;
  };

  return {
    showModel,
    openModel: async () => {
      try {
        const file = await openModelFile(fileInput);
        if (file) showOpened(file);
      } catch (e) {
        openFailed(e);
      }
    },
    get recent() {
      return recent;
    },
    loadRecent: async () => {
      try {
        recent = await recentFiles();
      } catch (e) {
        console.error(e);
      }
    },
    openRecent: async (path) => {
      const open = openAt(path);
      if (open) {
        ws.activate(open);
        return;
      }
      let file: OpenedFile;
      try {
        file = await openRecentFile(path);
      } catch (e) {
        // Moved, deleted or unreadable: it would fail the same way next time.
        recent = await forgetRecent(path).catch(() => recent.filter((p) => p !== path));
        app.shell.setStatus(`Could not open ${path} (${String(e)}); removed it from Open Recent`);
        console.error(e);
        return;
      }
      try {
        showOpened(file);
      } catch (e) {
        openFailed(e);
      }
    },
    clearRecent: async () => {
      try {
        recent = await forgetRecent();
      } catch (e) {
        app.shell.setStatus(`Could not clear the recent list: ${String(e)}`);
      }
    },
    newModel: () => {
      const name = untitledName(ws.sessions.map((d) => d.fileName));
      showModel({ doc: newDocument(name), sourceVersion: 1, notes: [] }, `${name}.ufsm`, undefined, name);
      app.shell.setStatus(`New machine ${name}. Add a state with A then S, or from the palette.`);
    },
    saveModel: async (saveAs = false) => {
      const d = ws.active;
      if (!d) return;
      try {
        await writeModel(d, saveAs ? undefined : d.path);
      } catch (e) {
        app.shell.setStatus(`Save failed: ${String(e)}`);
        console.error(e);
      }
    },
    openPath: async (path) => showOpened(await readModelPath(path)),
    saveTo: async (path) => {
      const d = ws.active;
      if (!d) throw new Error("no machine is open");
      const target = path ?? d.path;
      if (!target) throw new Error("the machine has no file yet: give save a path");
      const written = await writeModel(d, target);
      if (!written) throw new Error("not saved");
      return written;
    },
    closeDoc,
    sheetSvg: (frame) => svgOf(ws.active, frame),
    exportSvg: async () => {
      const d = ws.active;
      const svg = svgOf(d);
      if (!d || svg === undefined) return;
      try {
        const name = svgFileName(d.fileName, sheetInfo(d.index, d.sheet).number);
        const written = await saveTextFile(name, { name: "SVG image", extensions: ["svg"] }, () => svg);
        if (written) app.shell.setStatus(`Exported ${baseName(written)}`);
      } catch (e) {
        app.shell.setStatus(`Export failed: ${String(e)}`);
        console.error(e);
      }
    },
    printJob: () => jobOf(ws.active),
    print: async () => {
      const job = jobOf(ws.active);
      if (!job) return;
      try {
        clearPrint();
        clearPrint = await mountPrintJob(printRootEl, job);
        await printWindow();
      } catch (e) {
        app.shell.setStatus(`Print failed: ${String(e)}`);
        console.error(e);
      }
    },
  };
}
