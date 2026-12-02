# uFSM for AI agents (MCP)

`ufsm mcp` is a [Model Context Protocol](https://modelcontextprotocol.io) server: an AI agent (Claude Code, Claude
Desktop, any MCP client) uses it to build, change, simulate and generate code from uFSM machines. It runs the same
core as the editor and the CLI. Edits go through the editor's own edit functions, files are written by the canonical
writer, and every finding is the design rule check's.

The point is diagrams that people can read, not only machines that run. Agents name things instead of computing
coordinates (elements by path, placement next to another state, composite states that grow to fit), read the design
rule check after every change, and follow a bundled style guide.

## Setup

`ufsm mcp setup` registers the server with the AI clients on this computer, under the name `ufsm`:

```sh
npm run ufsm -- mcp setup              # every client found: Claude Code, Claude Desktop, Cursor, VS Code
npm run ufsm -- mcp setup --client claude-code --headless
npm run ufsm -- mcp setup --dry-run    # show what would change, write nothing
npm run ufsm -- mcp remove             # take the entry out again
```

It registers the command of this install. From a checkout (Node 22.18 or later, `npm install` once) that is
`node <repo>/node_modules/tsx/dist/cli.mjs <repo>/packages/cli/src/main.ts mcp` with absolute paths (run setup again
after moving the checkout or upgrading Node); from a single binary, `ufsm mcp`. `--headless` adds `--headless`.

| Client | `--client` | File (Windows / macOS / Linux) |
|---|---|---|
| Claude Code (user scope) | `claude-code` | `~/.claude.json` (`$CLAUDE_CONFIG_DIR/.claude.json` when set) |
| Claude Desktop | `claude-desktop` | `%APPDATA%\Claude\` / `~/Library/Application Support/Claude/` / `~/.config/Claude/`, file `claude_desktop_config.json` |
| Cursor | `cursor` | `~/.cursor/mcp.json` |
| VS Code (user) | `vscode` | `%APPDATA%\Code\User\` / `~/Library/Application Support/Code/User/` / `~/.config/Code/User/`, file `mcp.json` |

Without `--client` it sets up every client whose folder exists; a client named with `--client` gets its file created
when it has none. Only the `ufsm` entry changes: the rest of the file stays as it was, byte for byte, and setup checks
that before writing (it also refuses when the file changed while it worked: run it again). The original is kept as
`<file>.ufsm-setup.bak` (numbered when another backup with other contents is there; an existing backup is never
overwritten), and the edit is checked token by token, comments included. A file that is not valid JSON is left alone
and reported. Restart the client afterwards; close Claude
Desktop first, as it rewrites its own file. `UFSM_SETUP_HOME` puts every path under one folder (for trying it out).

By hand, the entry is the same command in the client's server list (VS Code: `servers`, with `"type": "stdio"`):

```json
{ "mcpServers": { "ufsm": { "command": "node", "args": ["<repo>/node_modules/tsx/dist/cli.mjs", "<repo>/packages/cli/src/main.ts", "mcp"] } } }
```

`ufsm mcp --in model.ufsm` opens a model at start. Don't use `npm run ufsm -- mcp` as the client's command: npm prints
its own lines to stdout, which carries the protocol (`npm run ufsm -- mcp setup` is fine: it only writes the config).

## Modes

- **Editor**: when the editor runs with **Settings › Agents › Let AI agents connect** on, the server works on the
  editor's active tab. You see every change as it happens, each batch is one undo step and selects what it created
  or changed (switching to their sheet when none is on the one shown, never while you are dragging or typing), the
  status line says what the agent did, the status bar shows a green dot and "MCP" while one is connected, and `inspect_machine`
  tells the agent what you have selected. The dot pulses while an agent works and may change the machine (see
  [Working at the same time](#working-at-the-same-time)), and blinks quickly while a call runs. An agent cannot save over a file that is open in another tab. Models the agent opens or saves by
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
| `inspect_machine` | The machine as an outline: the state tree with ids and boxes (and the bands of orthogonal |
| | regions), transitions with labels, declarations with use counts, notes and frames (with the states a |
| | note is drawn over), the sheets with their line counts (straight, jogs, bends, crossings), and the |
| | design rule check's findings with sheet and zone. Read-only. |
| `compare` | The open machine against another version of it (`path`: a `.ufsm` file; `git`: a revision of |
| | the machine's own file, or of `path`'s): model changes first, then documentation, then drawing changes, |
| | and a summary. Read-only. |
| `begin_work`, `end_work` | The agent says that it starts a piece of work (`what`: a few words for the status line) and that it is done; the editor shows an agent as working between the two. |
| `find_commands` | The edit commands and their parameters (`detail: true` adds each one's JSON Schema). |
| `batch` | Runs edit commands as one undo step, all or nothing. The reply lists what each step did and the findings the batch added. `dry_run` keeps nothing. |
| `call_command` | One edit command. |
| `simulate` | Runs the reference interpreter: reset, then events, printing every exit, enter, transition, call, signal and timer, and the active states. `as_trace: true` returns the run as a conformance trace (the `tests/traces` format: each step's expected calls and active states) to keep. |
| `run_trace` | Replays a conformance trace on the current machine (its `model` is ignored) and reports `passed: N steps`, or every difference. Read-only. |
| `screenshot` | A PNG of a sheet, as File › Export SVG draws it (the light variant of your color theme from settings.json): in the editor's webview, or headless by the same renderer and resvg with bundled fonts. |
| `undo`, `redo` | One change (a batch is one change). |
| `new_machine`, `open`, `save` | Files. Save writes canonical v1, and a converted v0 file must be saved under a new name. |
| `generate` | Code for the machine's target or a given one, into `out`, else the target's configured folder, else the model's folder. It never replaces a file uFSM did not generate. `preview` returns the code instead. |

### Working at the same time

In the editor you and the agent work on the same machine. Two things keep that safe:

- **You see when the agent works.** The status bar's dot pulses from the agent's `begin_work` (the status line says
  what it works on, and so does the marker's tooltip) until its `end_work`. An agent that leaves out `begin_work`
  counts as working from its first call of any tool. The work also ends when the agent disconnects, and when it has
  called nothing for two minutes (it was interrupted, or forgot `end_work`). A steady dot means no agent is about to
  change anything.
- **The agent learns what you changed.** When you edit the machine, undo something or switch tabs between two of the
  agent's calls, its next reply ends with a note listing what changed (as `compare` words it). A call that would edit
  the machine (`batch`, `call_command`, `undo`, `redo`) is not run that time: the agent's ids and positions may be
  out of date, and its `undo` would take back your change instead of its own. It is told to look again and send the
  call again. Nothing of yours is lost either way: every batch is one undo step.

Headless there is no user: the two tools answer and nothing else happens.

### compare

`compare` tells an agent what changed between another version of the machine (before) and the open one (after): what
the user changed by hand since the agent last looked (`git: "HEAD"`, or `path` of the saved file for the unsaved
changes), or whether an edit meant as tidying kept the behaviour. Elements are matched by id and named as
`inspect_machine` names them (path and id, labels as drawn). The reply has three groups:

- **Model changes**, which change behaviour or the generated code: states and pseudo states added, removed, renamed
  or moved to another region; transitions added, removed or changed (source, target, trigger, guard, actions);
  internal transitions, entry and exit actions, timers, declarations, options, the code generator and its settings,
  and a changed order where document order decides (a state's outgoing transitions, a region's vertices, a state's
  regions). A transition turned into an internal transition (or back) is one line that says what now happens
  differently: a self-transition made internal no longer runs the state's exit and entry actions, and an outgoing one
  no longer leaves the state.
- **Documentation**: doc texts added, changed or removed.
- **Drawing changes**: the paper and title block; per vertex moved (dx, dy) and/or resized (dw, dh) with the old and
  new box, absolute on its sheet (a vertex that only moved with its state is counted on that state's line); per
  transition the route kind, ends pinned or unpinned (side and offset), the jog and the label (absolute, as
  `transition.layout` takes them); regions put on a sheet of their own or back; notes, frames and arrows.

The last line counts them and says plainly when only the drawing changed. With `git`, the server runs
`git show <rev>:<file>` in the file's folder and refuses when the machine has no file or the file is not in a git work
tree. The comparison itself is `compareDocuments` in `packages/core/src/agent/compare.ts`; the server reads the other
version (`readVersion` of the host, `packages/cli/src/mcp/versions.ts`), also for the editor, whose webview reads no
files: there it hands the text over as `content`.

### A server older than its checkout

A client starts `ufsm mcp` once and keeps it running for the whole session, so a server started from a source
checkout keeps the code it loaded while the checkout is pulled or switched under it. At start the server records the
checkout's commit (and whether tracked files had changes); `initialize` reports it in `serverInfo.version`
(`0.12.0+1a2b3c4`, `.dirty` with changes) and in the instructions. Before tool calls, at most every 5 seconds, it
compares the checkout's `HEAD` with that commit; when they differ, the next reply ends with one line, once per new
commit, saying that the server runs older code than its checkout (started at one commit, checkout now at another) and
that the client must reconnect the server to use it (in Claude Code: `/mcp`, then reconnect `ufsm`). A server run from
a released binary has nothing to compare and says nothing. The code is in `packages/cli/src/mcp/code-version.ts`.

## Edit commands

`state.add`, `pseudo.add`, `transition.add`, `region.add` (a row or column along a side of the state, or with `beside` a split of one of its
regions), `internal.add`, `timer.add`, `note.add`, `state.set`,
`transition.set` (also `from`/`to`: move the source or target to another vertex), `transition.layout`, `region.set` (also a band's height and width), `state.fit`, `vertex.move` (also notes and
frames), `vertex.resize`, `delete`,
`decl.add`, `decl.rename`, `decl.delete`, `machine.set`, `options.set` (signal queue, livelock bound, debug info, trace
hooks), `target.set` (the code generator, its output folder and settings), `layout.region` (automatic layout of a
region). They live in `packages/core/src/agent/commands.ts`, each with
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
  `agents_reply` command. A request that takes more than 300 s is answered with an error. The hello must arrive
  within 5 s and be at most 4 kB; up to 8 clients past the token check at a time, and at most 16 connections still
  in their handshake. Every connection is closed when its client goes away or the setting is turned off.
- **What an agent can reach**: the open machines, through the tools. It cannot reach the file system, except a
  `.ufsm` file it opens or saves by absolute path, which is added to the fs plugin's scope (any other path is
  refused, also one you picked in a dialog this run). A file already open in a tab is shown, never opened twice, and
  an agent cannot save over a file another tab has open. Generated code is written by `write_generated` next to such
  a model, as for File › Generate Code, and never replaces a file uFSM did not generate.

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
  revisions 2025-06-18, 2025-03-26 and 2024-11-05. Tool calls and resource reads are handled one at a time, in order; everything else (`initialize`, `ping`, the
  lists) is answered at once, so a long call never makes a client think the server hung. Tool failures are
  results with `isError`, and protocol errors are JSON-RPC errors.
- The skills are in `skills/` at the repository root (Agent Skills: copy `skills/ufsm-modeling` to
  `~/.claude/skills/` to use them without the server). The server serves only Markdown files directly in a skill's
  folder.
