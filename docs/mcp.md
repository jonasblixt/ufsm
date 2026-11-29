# uFSM for AI agents (MCP)

`ufsm mcp` is a [Model Context Protocol](https://modelcontextprotocol.io) server: an AI agent (Claude Code, Claude
Desktop, any MCP client) uses it to build, change, simulate and generate code from uFSM machines. It runs the same
core as the editor and the CLI. Edits go through the editor's own edit functions, files are written by the canonical
writer, and every finding is the design rule check's.

The point is diagrams that people can read, not only machines that run. Agents name things instead of computing
coordinates (elements by path, placement next to another state, composite states that grow to fit), read the design
rule check after every change, and follow a bundled style guide.

## Setup

Until the CLI ships as one binary, run it from a checkout with Node 22.18 or later (`npm install` once):

```sh
claude mcp add --scope user ufsm -- node <repo>/node_modules/tsx/dist/cli.mjs <repo>/packages/cli/src/main.ts mcp
```

Other clients take the same command in their server list:

```json
{ "mcpServers": { "ufsm": { "command": "node", "args": ["<repo>/node_modules/tsx/dist/cli.mjs", "<repo>/packages/cli/src/main.ts", "mcp"] } } }
```

`ufsm mcp --in model.ufsm` opens a model at start. Don't use `npm run ufsm -- mcp` for a client: npm prints its own
lines to stdout, which carries the protocol.

## Modes

- **Editor**: when the editor runs with **Settings › Agents › Let AI agents connect** on, the server works on the
  editor's active tab. You see every change as it happens, each batch is one undo step, the status line says what
  the agent did, and `inspect_machine` tells the agent what you have selected. Models the agent opens or saves by
  path become files the editor may save again, as if you had picked them in a dialog. Generated code goes only into
  the model's folder or below it.
- **Headless**: without a listening editor, the machine lives in the server until `save`. Undo keeps the last 100
  changes. `screenshot` works here too (see below), so an agent on a machine without a screen gets the same picture.

`ufsm mcp` picks the mode by itself. It uses the editor when the editor listens. A headless session moves to an editor
that starts later, but only while nothing was opened or made headless. Once it has used the editor it stays with it: if
the editor quits, calls fail with a message saying so, and work there resumes when the editor is back. `--headless`
never uses the editor, and `--connect PORT` uses only the editor.

## Tools

| Tool | What it does |
|---|---|
| `skill_reference` | The bundled guides: the workflow (`SKILL.md`) and the style guide (`style-guide.md`), also as resources `ufsm://skill/ufsm-modeling/<file>` |
| `inspect_machine` | The machine as an outline: the state tree with ids and boxes, transitions with labels, declarations with use counts, and the design rule check's findings with sheet and zone. Read-only. |
| `find_commands` | The edit commands and their parameters (`detail: true` adds each one's JSON Schema). |
| `batch` | Runs edit commands as one undo step, all or nothing. The reply lists what each step did and the findings the batch added. `dry_run` keeps nothing. |
| `call_command` | One edit command. |
| `simulate` | Runs the reference interpreter: reset, then events, printing every exit, enter, transition, call, signal and timer, and the active states. |
| `screenshot` | A PNG of a sheet, as File › Export SVG draws it: in the editor's webview, or headless by the same renderer and resvg with bundled fonts. |
| `undo`, `redo` | One change (a batch is one change). |
| `new_machine`, `open`, `save` | Files. Save writes canonical v1, and a converted v0 file must be saved under a new name. |
| `generate` | Code for the machine's target or a given one, into `out`, else the target's configured folder, else the model's folder. It never replaces a file uFSM did not generate. `preview` returns the code instead. |

## Edit commands

`state.add`, `pseudo.add`, `transition.add`, `region.add`, `internal.add`, `timer.add`, `note.add`, `state.set`,
`transition.set`, `transition.layout`, `region.set`, `state.fit`, `vertex.move`, `vertex.resize`, `delete`,
`decl.add`, `decl.rename`, `decl.delete`, `machine.set`. They live in `packages/core/src/agent/commands.ts`, each with
a TypeBox schema for its parameters. How to refer to things:

- **Vertices**: an id (`s3`), or a path of state names from the root (`On/Dimming`). A single name works anywhere
  when it is unique. A pseudo state without a name is matched by its kind (`On/initial`). Where a state has several
  regions, the path names the region (`Door/Lock/Locked`). `$N` is the id that step N of the batch created.
- **Declarations**: by name, declared on first use (`on: "eButton"`, `entry: ["lamp_on", "emit:sDone"]`,
  `guard: ["is_ready", "!in:Door/Open"]`).
- **Placement**: `right_of` / `left_of` / `below` / `above` a vertex (`gap`, default 100), `at` (absolute), or
  nothing (right of the region's last vertex). A new vertex never lands on another one, and the states around it grow
  to make room (`edit/fit.ts`).

## The editor's control channel

While Settings › Agents is on, the Rust shell (`apps/editor/src-tauri/src/agents.rs`) listens on 127.0.0.1, port 27870,
or a free port when that one is taken. Nothing else listens, and turning the setting off closes the port and every
connection.

- **Finding it**: the shell writes the port to `control/current.port` and a token, 32 random bytes made at every start,
  to `control/token` in its config folder: `%APPDATA%\se.blxt.ufsm` on Windows, `~/Library/Application
  Support/se.blxt.ufsm` on macOS, `~/.config/se.blxt.ufsm` on Linux. The files are readable only by your account and
  are removed when the app exits. `UFSM_CONFIG_DIR`, `UFSM_CONTROL_PORT` and `UFSM_CONTROL_TOKEN` override where
  `ufsm mcp` looks.
- **Protocol**: one JSON message per line. The client's first line is `{"hello": "ufsm-mcp", "token": "..."}`, and the
  shell answers `{"ok": true, "app": "uFSM", "version": "..."}` or closes the connection. Then each request is
  `{"id", "method": "tools/call", "params": {"name", "arguments"}}`, and the answer is `{"id", "result"}` (an MCP tool
  result) or `{"id", "error"}`. The shell hands each request to the webview (event `agent-request`), which runs it
  with the same `callTool` as the headless server (`apps/editor/src/agent-controller.ts`) and answers through the
  `agents_reply` command. A request that takes more than 300 s is answered with an error. Up to 8 clients at a time.
- **What an agent can reach**: the open machines, through the tools. It cannot reach the file system, except a
  `.ufsm` file it opens or saves by absolute path, which is added to the fs plugin's scope. Generated code is written
  by `write_generated` next to such a model, as for File › Generate Code, and never replaces a file uFSM did not
  generate.

## Design

- `@ufsm/core/agent` (`packages/core/src/agent/`) holds everything but the protocol and the files: the command table,
  references, placement, the outline, simulate, the tool definitions and `callTool` over an `AgentHost`. The
  headless session (`packages/cli/src/mcp/headless.ts`) is one host, and the editor (`agent-controller.ts`) the other.
  So the two modes answer alike, and an edit in the editor is one Immer undo step like any other. In the editor,
  `screenshot` rasterizes the File › Export SVG drawing in the webview.
- Headless, the CLI draws with the editor's own renderer through `@ufsm/editor/drawing` (export-svg, svg, render,
  theme: no DOM, Tauri or Preact; a boundary test checks what it reaches) and rasterizes with
  [resvg](https://github.com/linebender/resvg) compiled to WebAssembly (`@resvg/resvg-wasm`, MPL-2.0). resvg sees no
  system fonts, so DejaVu Sans and DejaVu Sans Mono ship with the CLI (`dejavu-fonts-ttf`, Bitstream Vera licence),
  and text is measured from those fonts' own advance widths (`packages/cli/src/render/font-metrics.ts`), so labels
  fit what is drawn. The same drawing is `ufsm export <model> -o sheet.png` (or `.svg`, `--sheet n`, `--frame`).
- The server (`packages/cli/src/mcp/server.ts`) speaks JSON-RPC 2.0 over stdio, one message per line, protocol
  revisions 2025-06-18, 2025-03-26 and 2024-11-05. Requests are handled one at a time, in order. Tool failures are
  results with `isError`, and protocol errors are JSON-RPC errors.
- The skills are in `skills/` at the repository root (Agent Skills: copy `skills/ufsm-modeling` to
  `~/.claude/skills/` to use them without the server). The server serves only Markdown files directly in a skill's
  folder.
