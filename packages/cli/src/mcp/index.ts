// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Jonas Blixt <jonas@blxt.se>

/**
 * `ufsm mcp [--headless | --connect PORT] [--in model.ufsm]`: the MCP server on stdio. `ufsm mcp setup` and
 * `ufsm mcp remove` register it with AI clients (setup.ts).
 *
 * Auto (the default): the editor when it listens for agents (Settings › Agents), else headless. A headless session
 * moves to an editor that starts later, but only while nothing was done headless (no machine opened or made), so no
 * work is left behind in the server. Once on the editor it stays there: when the editor goes away, calls fail with a
 * message saying so, and the next call after it is back reconnects. `--headless` never uses the editor, `--connect`
 * only the editor (the token from UFSM_CONTROL_TOKEN or the editor's token file).
 */
import { parseArgs } from "node:util";
import { isAbsolute, resolve } from "node:path";
import { outlineFile, type ToolResult } from "@ufsm/core/agent";
import { EditorLink, LinkError, editorEndpoint } from "./bridge";
import { basename } from "node:path";
import { machinePng } from "../render/index";
import { HeadlessHost } from "./headless";
import { hostRunner, serve, type ToolRunner } from "./server";
import { runSetup } from "./setup";
import { readVersion } from "./versions";
import { StaleWatch, codeVersion, headSha, shortSha, sourceCheckout, versionWithBuild } from "./code-version";
import { UFSM_VERSION } from "@ufsm/core";

/** Tools whose `path` names a file: made absolute here, as the editor resolves nothing against this process's folder. */
const PATH_TOOLS = new Set(["open", "save"]);

const toolError = (text: string): ToolResult => ({ content: [{ type: "text", text }], isError: true });

/**
 * compare for the editor, whose webview reads no files and runs no git: the other version is read here and handed over
 * as `content` (with git and no path, for the file the editor's current machine came from, as its outline names it).
 */
async function editorCompare(link: EditorLink, cwd: string, a: Record<string, unknown>): Promise<ToolResult> {
  if (typeof a["content"] === "string")
    return (await link.call("tools/call", { name: "compare", arguments: a })) as ToolResult;
  const path = typeof a["path"] === "string" ? resolve(cwd, a["path"]) : undefined;
  const git = typeof a["git"] === "string" ? a["git"] : undefined;
  if (path === undefined && git === undefined)
    return toolError("compare needs path (a .ufsm file), git (a revision such as HEAD~1) or both");
  let machinePath: string | undefined;
  if (git !== undefined && path === undefined) {
    const outline = (await link.call("tools/call", {
      name: "inspect_machine",
      arguments: { layout: false },
    })) as ToolResult;
    if (outline.isError) return outline;
    const first = outline.content[0];
    machinePath = first?.type === "text" ? outlineFile(first.text) : undefined;
  }
  let other: { text: string; file: string };
  try {
    other = await readVersion(
      { ...(path !== undefined ? { path } : {}), ...(git !== undefined ? { git } : {}) },
      machinePath,
      cwd,
    );
  } catch (e) {
    return toolError(`compare failed: ${e instanceof Error ? e.message : String(e)}`);
  }
  // the reply names the version by git and path as the headless one does: `HEAD~1:dimmer.ufsm`, or the file
  const named = git !== undefined ? { git: git.trim(), path: basename(other.file) } : { path: other.file };
  return (await link.call("tools/call", {
    name: "compare",
    arguments: { ...named, content: other.text },
  })) as ToolResult;
}

/** Tool calls forwarded to the editor. */
export function editorRunner(link: EditorLink, cwd: string): ToolRunner {
  return {
    call: async (name, args) => {
      const a = { ...args };
      if (PATH_TOOLS.has(name) && typeof a["path"] === "string" && !isAbsolute(a["path"]))
        a["path"] = resolve(cwd, a["path"]);
      try {
        if (name === "compare") return await editorCompare(link, cwd, a);
        return (await link.call("tools/call", { name, arguments: a })) as ToolResult;
      } catch (e) {
        if (!(e instanceof LinkError)) throw e;
        return {
          content: [
            {
              type: "text",
              text: `${e.message}. Inspect the machine before sending a change again: it may or may not have been applied.`,
            },
          ],
          isError: true,
        };
      }
    },
  };
}

export async function runMcp(argv: string[]): Promise<number> {
  // `ufsm mcp setup|remove`: register the server with AI clients (setup.ts)
  if (argv[0] === "setup") return runSetup("setup", argv.slice(1));
  if (argv[0] === "remove" || argv[0] === "uninstall") return runSetup("remove", argv.slice(1));
  const { values } = parseArgs({
    args: argv,
    options: { in: { type: "string" }, headless: { type: "boolean" }, connect: { type: "string" } },
  });
  const cwd = process.env["INIT_CWD"] ?? process.cwd();
  const headless = new HeadlessHost(cwd);
  // screenshots without the editor: the same drawing, rasterized here
  headless.render = (doc, opts) => {
    const path = headless.current()?.path;
    return machinePng(doc, { ...opts, ...(path ? { fileName: basename(path) } : {}) });
  };
  const local = hostRunner(headless);
  const only = values.headless ? "headless" : values.connect !== undefined ? "editor" : "auto";
  const port = values.connect !== undefined ? Number(values.connect) : undefined;
  if (port !== undefined && (!Number.isInteger(port) || port <= 0))
    throw new Error(`--connect: not a port: ${values.connect}`);

  let link: EditorLink | undefined;
  let linked = false;
  const tryLink = async (): Promise<EditorLink | undefined> => {
    const ep = editorEndpoint(process.env, port);
    if (!ep) return undefined;
    try {
      link = await EditorLink.connect(ep);
      linked = true;
      process.stderr.write(`ufsm mcp: working in the uFSM editor ${link.version} at 127.0.0.1:${ep.port}\n`);
      return link;
    } catch (e) {
      if (only === "editor" || linked) throw e;
      return undefined;
    }
  };

  if (only !== "headless") await tryLink().catch(() => undefined);
  if (values.in) {
    if (link) {
      // the editor answers a failed open with a tool error, not a rejection: fail as the headless open would
      const r = await editorRunner(link, cwd).call("open", { path: resolve(cwd, values.in) });
      if (r.isError) {
        link.close();
        const why = (r.content ?? []).map((c) => (c.type === "text" ? c.text : "")).join(" ");
        throw new Error(`--in ${values.in}: ${why || "the editor could not open it"}`);
      }
    } else await headless.open(resolve(cwd, values.in));
  }

  const runner = async (): Promise<ToolRunner> => {
    if (only === "headless") return local;
    if (link && !link.closed) return editorRunner(link, cwd);
    if (only === "editor" || linked) {
      const l = await tryLink().catch((e: unknown) => {
        throw new Error(
          `${e instanceof Error ? e.message : String(e)}. Start the uFSM editor and turn on Settings › Agents.`,
        );
      });
      if (!l) throw new Error("no uFSM editor is listening: start it and turn on Settings › Agents");
      return editorRunner(l, cwd);
    }
    // headless so far: move to an editor that started meanwhile, as long as nothing was done here
    if (headless.untouched) {
      const l = await tryLink();
      if (l) return editorRunner(l, cwd);
    }
    return local;
  };

  const modeNote = link
    ? "Mode: the uFSM editor. Every change appears in the user's open machine as one undo step; inspect_machine shows what they have selected."
    : only === "editor"
      ? "Mode: the uFSM editor, which is not listening yet (Settings › Agents)."
      : "Mode: headless (no editor window; the machine lives in this server until saved). If the user starts the editor with Settings › Agents on before anything is opened here, the next call works there instead.";
  // from a source checkout: the commit this process loaded, and a warning once the checkout moves past it
  const checkout = sourceCheckout();
  const code = checkout ? await codeVersion(checkout) : undefined;
  const watch = checkout && code ? new StaleWatch(code.sha, () => headSha(checkout)) : undefined;
  const codeNote =
    checkout && code
      ? `Code: uFSM ${UFSM_VERSION} from the source checkout ${checkout} at ${shortSha(code.sha)}${code.dirty ? " with uncommitted changes" : ""}. A reply says so when the checkout moves on; then the client must reconnect this server to use the new code.`
      : undefined;
  await serve({
    runner,
    input: process.stdin,
    output: process.stdout,
    modeNote: [modeNote, codeNote].filter(Boolean).join("\n"),
    version: versionWithBuild(UFSM_VERSION, code),
    ...(watch ? { notice: () => watch.check() } : {}),
  });
  link?.close();
  return 0;
}
