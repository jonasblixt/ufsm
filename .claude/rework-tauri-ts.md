# Rework: C/GTK + Python → TypeScript + Tauri

Living plan for the rewrite on branch `ts-rewrite`, imported into every session by `CLAUDE.md`. It holds what is
needed for day-to-day work: the old-generator bugs (2), the strategy (4), the task list (7), known issues (8) and
handy facts (9). Section numbers are kept from when everything was one file; the rest lives in files that are only
read when needed:

- `.claude/rework-decisions.md`: 5. Decisions log (every design decision with its reason)
- `.claude/rework-log.md`: 1. Starting point, 3. v0 format findings, 6. Progress log (dated history)

Update section 7 here, and the progress log in `rework-log.md`, whenever work lands.

---

## 2. Bugs found in the old generator (verified 2026-10-08)

All 14 old C tests pass; these were found with extra models and by running
the generated code. Status refers to the new implementation.

| # | Bug | Evidence | Status |
|---|-----|----------|--------|
| B1 | **No transition priority/conflict resolution.** Parent and child handling the same event both fire; two transitions from one state on the same event both fire. All transitions are evaluated against `csv` and nothing marks a region as consumed. | Model P{C}, P –e1→ X, C –e1→ Y: sending e1 printed `xC xP eX xC xP eY`. | Fixed in the interpreter (S3); `tests/models/test_priority*.ufsm` + traces; flat tables, IR and C backend follow (differential tests). |
| B2 | **Signal queue never drained.** `sq_count` only reset in `_init()`; old signals replay on every later event. | `test_chained_signals`: after the first e1, every further e1 replays `xC eD xD eC`. | Fixed in the interpreter (S5); trace step + unit test; IR and C backend follow. |
| B3 | **Off-by-one queue overflow**: `if (sq_count > N)` should be `>=`; writes `sq[N]`. | `c_generator.py` `_emit_sq_push`. | Fixed in the C backend (ring buffer, full at exactly N); unit test + small-queue differential runs. |
| B4 | **`m->user` only set when `--sq_length > 0`**; actions get a garbage pointer otherwise. | `_gen_process_func`. | Fixed: `init` always stores it; the C test driver checks the pointer in every action and guard. |
| B5 | **Exit-action parser bug**: exit loop reads `entry_data`/`action_kind` from the entry loop → wrong ids, or `UnboundLocalError` when a state with exits but no entries comes first. | Reordered model crashed the generator. | Fixed by design: new v0 reader/migrator parses exits independently. |
| B6 | `_sc_expr_helper` concatenates csv and wsv conditions without `&&` → `(a)(b)` in C when a rule has both (completion events + orthogonal finals). | Code reading. | Fixed by design: conditions are IR expressions printed with precedence; `expressionModel` in `test/harness.ts` covers an or inside an and. |
| B7 | Deep history and terminate are drawable and parsed but silently ignored by the flattener. | `grep DeepHistory flattener.py` → nothing. | Fixed in the interpreter (S6), flattener (S7), IR and C backend. |
| B8 | `_build_join` passes a single `State` where a list is expected (`explicit_target_states`); only works when the join target has no regions. | Code reading. | Fixed in the interpreter (S4, unit test), flattener (S7), IR and C backend. |
| B9 | Transitions with a trigger but no `trigger-kind` (19 in the legacy models, 13 in dhcpclient) are treated as trigger-less by the Python parser. | Model census. | Fixed: migrator resolves them by id and reports each. |
| B10 | Generated C: events are bare `#define`s without prefix (name clashes); 152 `-Wunused-parameter` warnings. | gcc -Wall -Wextra on generated tests. | Fixed: prefixed enums and functions, clash check; generated files compile with gcc/clang `-Wall -Wextra -Wpedantic -Wconversion -Werror` (also as C++). |
| B11 | Names never validated: trigger `completion-event` yields invalid C; action `canvas_focus_selection` declared twice. | Model census. | Fixed: v1 check rejects; migrator renames/merges with notes. |
| B12 | **Completion ignores regions without a final state**: `find_orth_finals` only looks for finals directly in sibling regions, so a composite completes while a region without its own final state is still busy. | `test_nested_finals`: e1 alone left A (`xA11 xA121 xA12 xA eEnd`). | Fixed in the interpreter: every region must rest in a final state; trace documents the old result. |

## 4. Strategy (proposed 2026-10-08, accepted)

```
 .ufsm (v1)  ──►  core: parse/migrate → check (DRC) → flatten → IR
                       │                                  │
                       ├─ reference interpreter ◄─────────┤  (simulator + test oracle)
                       │                                  ▼
                       │        backends = IR printers: C │ Python │ TS/JS │ (Rust, C#, Go…)
                       ▼
                 editor (canvas, undo, DRC panel, live code preview, simulator)
```

1. **One TypeScript core** shared by editor, CLI and tests. Platform neutral.
2. **Semantics decided once** in a lowering from the flat model to a small
   imperative **IR** (`if cond`, `call action`, `guard compare`, `push signal`,
   `set region state`, `mark auto`), so each backend is a ~200–300 line
   printer.
3. **Correct priority cheaply**: order transitions innermost-first, compute a
   static `conflict_mask[t]` from exit scopes, and track a per-step `fired`
   bitmask: fire only if `(fired & conflict_mask[t]) == 0`. Reference
   semantics: W3C SCXML algorithm (optimal enabled transition set).
4. **Reference interpreter** in core, used by the editor's simulator and as a
   test oracle.
5. **Language-neutral conformance tests**: traces as data
   (`send: event` → `expect: [actions…]`), replayed by a small runner per
   backend; plus **differential fuzzing** (random event sequences, compare
   action traces of interpreter vs generated C/Python/TS).
6. **Backend binding styles**: C — prefixed enums, static dispatch,
   `void *user`, no unused-parameter warnings; Python — generated base class
   or delegate; TS/JS — `interface Actions` + class, ESM with `.d.ts`.
7. **Editor**: Tauri shell (small installers, native webview), TS frontend,
   Canvas 2D ported from `render.c`; undo via immutable document + patches;
   simulation by running the interpreter / generated JS.
8. CLI distributed later as a single binary (`bun build --compile` or
   `deno compile`), optional thin pip wrapper.

## 7. Tasks

### Housekeeping (now)
- [x] `.github/workflows/ci.yml` in the repo (tracked since commit 518e6bd)
- [x] `npm install` re-run and `package-lock.json` committed (518e6bd)
- [x] First commit on `ts-rewrite`: move to `old/` + scaffold + v1 (518e6bd "wip", 2026-10-09, 311 files)
- [x] Commit the work since 518e6bd (20 modified, 38 new files: C and Python backends, conformance suite, IR
      simplifier, CLI, docs); suggested split: C backend / conformance suite / Python backend
- [x] Add `build/` to `.gitignore` (generated C/Python and test scratch land there)
- [x] Confirm CI green on Windows/macOS/Linux (green at 8cc5061, 2026-10-11) (Rust shell has only been built on Jonas's machine; tests run on
      Ubuntu only and now require gcc, Python and pyright)
- [ ] Merge `ts-rewrite` into master with a merge commit (never squash or rebase: `.git-blame-ignore-revs` names
      c861e89); readthedocs: turn the project off or set its default version to v0.5.3 (`.readthedocs.yml` was in `old/`, tag v0.5.3)

### Phase S — semantics (done; one review open)
- [ ] Jonas: review the remaining semantics choices in `docs/semantics.md` ("Changes from v0.5"): B12 and
      eventless timing, before backends depend on them (entry/exit order confirmed 2026-10-09)
- [x] S1 Trace format + runner: `tests/traces/*.json` from `old/tests/C/*.c` (2026-10-09)
- [x] S2 Reference interpreter over the v1 model; passes S1 traces (2026-10-09)
- [x] S3 Priority/conflict resolution (fixes B1); `test_priority*.ufsm` regression models (2026-10-09)
- [x] S4 Fork/join incl. join targets with regions (B8), in the interpreter (2026-10-09)
- [x] S5 Signal queue semantics: drained per `process()` call, optional bound (B2), in the interpreter;
      bound from `targets.c.signalQueue` and B3 belong to B-C (2026-10-09)
- [x] S6 Deep history and terminate (B7), in the interpreter (2026-10-09)
- [x] S7 Flattening into static tables (`semantics/flatten.ts`) + a table runner (`semantics/flat-run.ts`) that
      matches the interpreter on all traces, all repo models and 1800 random models (2026-10-09)
- [x] S8 IR (`ir/ir.ts`), lowering from the flat tables (`ir/lower.ts`), evaluator (`ir/eval.ts`), pseudo-code
      printer (`ir/print.ts`, `ufsm ir`); IR matches the interpreter on all traces, repo models and 1800 random
      models (2026-10-09)
- [x] S9 Conformance coverage: models + hand-checked traces for every rule in semantics.md, `inactive` and
      `maxMicrosteps` in traces, wider random models, planted-bug check (2026-10-09)
- [ ] Rerun the planted-bug check (16 interpreter mutants, see progress log) whenever semantics.md changes; consider
      committing it as a script under `packages/core/test/`
- [ ] Optional: a short canvas.ufsm trace as a real-world regression (it is only covered by differential runs);
      not added because its expectations would have to be checked by hand over 127 states

### Phase B — backends
- [x] B-C C backend = printer for the IR (prefix from `targets.c`, enums, static dispatch, fixes B3/B4/B6/B10);
      traces + differential runs against the interpreter with gcc/clang (2026-10-09)
- [ ] B-C follow-up: CI needs a C compiler on all three OSes (Linux/macOS: `cc`; Windows: check that `gcc` is on
      PATH on the runner, else set `CC`); add an MSVC step (`cl /W4 /WX /c` on the generated repo models)
- [x] B-PY Python backend + trace runner (2026-10-09)
- [ ] B-PY follow-up: also check the generated Python with `mypy --strict` (only pyright is checked so far)
- [x] B-TS TypeScript backend + trace runner (2026-10-09)
- [x] B-RS Rust backend + trace runner (`no_std`, no heap; warning-, clippy- and rustfmt-clean) (2026-10-09)
- [ ] B-RS follow-ups: Jonas to run `npm test` on Windows (rustc via MSVC; `clippy-driver` and `rustfmt` from rustup) and
      review the API choices (decisions log); check the oldest supported Rust (1.81) in CI, not only stable; a
      `State` enum / `is_active()` would need the state `ident` question settled (open questions); a build.rs recipe
      (generate into `OUT_DIR`) once the single-binary CLI exists?
- [x] B-GO Go backend + driver (package per machine, no imports, gofmt- and vet-clean, Go 1.20+) (2026-10-11)
- [ ] B-GO follow-ups: Jonas to review the API (first letter capitalized, `Machine`/`New`, `*Error` sentinels, package
      per machine) in `npm run ufsm -- generate go examples/dimmer.ufsm -o build/dimmer`; CI checks only Go stable, not
      1.20; staticcheck on the output?
- [x] B-CPP C++ backend + driver (header-only C++11 class template over the handler type; no heap, exceptions or RTTI;
      warning-free as C++11/C++20 with g++/clang++ strict flags) (2026-10-11)
- [ ] B-CPP follow-ups: Jonas to review the API (`Status` codes, handler by reference, keyword names with `_`) in
      `npm run ufsm -- generate cpp examples/dimmer.ufsm -o build`; an MSVC step (`cl /W4 /WX /permissive-`); a
      `std::optional`/`[[nodiscard]]` flavour for C++17 users?
- [x] B-CS C# backend + driver (one file, C# 8+, only `global::System`, sealed partial class, XML docs; warnings as
      errors and the analyzers' recommended set but naming) (2026-10-11)
- [ ] B-CS follow-ups: Jonas to review the API (`I<Class>Handler`, `<Class>Exception.Code`, model names as written,
      `TimerStart`/`TimerStop`/`Trace` in PascalCase) in `npm run ufsm -- generate csharp examples/dimmer.ufsm -o build`;
      .NET is not on Jonas's PATH (the tests find the per-user install in `%LOCALAPPDATA%\Microsoft\dotnet`, installed
      2026-10-11 with dotnet-install); a netstandard2.0 / .NET Framework build check?
- [ ] B-FZ Differential fuzzer: the per-backend differential runs exist (C, C++, C#, Python, TypeScript, Rust and Go,
      300 random models each, `UFSM_<LANG>_RANDOM` for more); left: a long-running fuzz command or nightly CI job that
      saves failing seeds
- [x] Busy latch: a failed call (error, exception, caught panic, longjmp) or a nested `process()` leaves/meets the
      machine busy, `process()` fails with `busy` until `reset()`; interpreter, runners and all four backends; trace keys
      `raise`/`reenter`, `test_busy.json` (2026-10-10)
- [x] Busy follow-ups: Jonas reviewed the semantics (2026-10-10: fine as written); the simulator stays as it is (after
      an error, Stop/Start or Reset)
- [ ] Later, optional: SCXML-style `error.execution` as an opt-in (catch, finish the transition, queue an error event
      the model can handle)
- [x] `ufsm generate c` in the CLI (2026-10-09)
- [x] `ufsm generate python` (2026-10-09)
- [x] `ufsm generate ts` (2026-10-09)
- [x] `ufsm generate rust` (2026-10-09)
- [ ] Single-binary CLI build
- [x] Timers (decisions log 2026-10-10/11): `timers` on states in format v1 (schema, reader, writer, design rules),
      semantics.md "Timers" + interpreter + flat runner + hand-derived `test_timers` trace, IR statements and lowering,
      C/Python/TS/Rust APIs (traces + random models with timers in every differential pass), CLI (`run`, `info`, `list`),
      editor (action block, Properties › Timers, Edit › Add Timer, clipboard, search, simulator Timers with Fire), docs incl.
      the Zephyr example in backend-c.md (2026-10-11)
- [x] Timers whose time the application sets (decisions log 2026-12-02): `"after": "app"` / `"every": "app"` in format
      v1 (schema, reader, writer, check), traces `start:retry(app)`, 0 ms through the flat tables, IR and all seven
      backends (API docs say it when the model has one), action block names every timer (`travel (20 s) → eTimeout`,
      `retry → eRetry`), Properties › Timers "set by the application", `timer.add` in the MCP, docs, test_timers_app
      model and trace, random models with them in every differential pass (2026-12-02)
- [ ] Timers follow-ups: Jonas to review the generated APIs (C and Python reviewed 2026-10-12; `npm run ufsm -- generate c tests/models/test_timers.ufsm -o build
      --debug-info`, also python/ts/rust) and try Properties › Timers and the simulator's Fire in `npm run dev`; an `e` key for
      Add Timer (needs editor.ufsm and a regenerated editor-fsm.ts); reorder timers in Properties (as for other lists);
      a "restart" action (decided: not for now); a wall-clock mode in the simulator?; a host-side check that a late expiry
      cannot reach the wrong state (generation counter recipe in backend-c.md)
- [x] Common `options` section (format v1): `signalQueue`/`maxMicrosteps` moved out of `targets.*`; behaviour options
      only there, API options overridable per target (resolution `options` -> `targets.<name>` -> CLI flags); interpreter,
      trace runner, simulator and `ufsm run` honour it; Project tab shows it once; design rules `signal-queue` and
      `target-option`; `test_options` model + two traces (2026-10-10)
- [x] State ids, `debugInfo` and `trace` (decisions log 2026-10-10/11): state enum and fingerprint always; `debugInfo` and
      `trace` API options in all four backends, decided in the lowering; hooks documented in semantics.md; differential
      pass per backend with both on; Project tab, CLI flags, `ufsm info` fingerprint (2026-10-11)
- [ ] Debug/trace follow-ups: Jonas to review the generated API (C reviewed 2026-10-12; `npm run ufsm -- generate c examples/dimmer.ufsm -o build
      --debug-info --trace`) and the Project tab in `npm run dev`; a host decoder (`ufsm decode <model> <log>`: kind/id
      records -> names, checking the fingerprint), maybe with the simulator replaying a recorded log (docs/live-trace.md);
      a `reset` trace kind (today a host infers a reset from enter reports at the root); a state `ident` override
      (open question) instead of generated identifiers like `s10_` for "10%"
- [x] Code generator settings and Generate (Jonas 2026-10-11): `target` + `targets.<name>.out` in format v1, CLI
      `ufsm generate <model>`, Project › Behaviour and Code generator, File › Generate Code (Ctrl+Shift+B), Generate in
      the Code tab, `write_generated` in the Rust shell with an overwrite guard (2026-10-11)
- [ ] Generate follow-ups: Jonas to try it in `npm run dev` (Browse…, first Generate on an unsaved machine: Save As, then
      the folder; a folder outside the model's folder asks once; a hand-written file of the same name is refused);
      reopening a model in a later run needs its dialog grant (File › Open Recent grants it again); generate on
      save?; several targets at once (firmware C + host TS)?; File › Generate Code To… and the Code tab's Save both… still
      overwrite anything in the picked folder (the fs plugin)
- [ ] Options follow-ups: Jonas to try the Project tab's Behaviour section and the Simulator's options (model's values,
      session overrides, saved traces) in `npm run dev`

### Phase E — editor (plan agreed 2026-10-09)
Principles: the document is the only state (every edit is a command with an inverse: undo/redo); geometry is derived
in core; input goes through the editor's own uFSM model (generated with the TS backend); every milestone ships working,
tested behaviour (unit tests, traces of the editor model, headless browser checks via `window.ufsm`).
- [x] E1 Foundations: `apps/editor/src/fsm/editor.ufsm` (interaction model, old key map) + committed generated
      `editor-fsm.ts` + freshness test + a conformance trace (replayed by every backend); today's select, lasso, pan,
      zoom, navigation and file keys ported onto it; Preact 11 and Immer 11 added, JSX configured (2026-10-09)
- [x] E2 Transition routing in core (E-ROUTE): `route` (`"s"` | `"free"`) + absolute jog in the v1 diagram section (spec,
      schema, reader, canonical writer; migrator keeps converted files `"free"`), S geometry with L/U variants and automatic
      sides, labels anchored to the route, free bend points mapped when an end moves; property tests; renderer uses it
      (2026-10-09; `followPolyline` is in core and tested, the editor calls it once E3 can move states)
- [x] E3 Commands + undo/redo (Immer patches); move states and multi-selections, resize states and region heights,
      children stay inside, 10-unit grid always on; transitions follow; handles for the S jog, pinning an end, free bend
      points; labels movable (2026-10-09)
- [ ] E3 follow-ups: moving a vertex into another region (reparenting) by dropping it there; arrow-key nudging?; drag
      cost (each preview re-indexes and re-derives every route twice: fine at ~16 ms on canvas.ufsm, cache per route if
      it grows). ("Convert to S" landed with E4 as Add › Convert to S Route, no key.)
- [x] E-UI Window layout after VS Code: title bar with menus and search field, machines in tabs, explorer, tabbed
      right panel (Properties, Project) toggled with `p`, status bar, resizable side panels (2026-10-09)
- [x] File › New: empty machine in a new tab, Ctrl+N, named after its file on the first save (2026-10-09)
- [x] Search after VS Code (Ctrl+P, Ctrl+Shift+P / F1, prefixes `>` `@` `#` `?`): elements of every open machine (the
      focused one first), menu commands, settings and the focused machine's Project settings (2026-10-10)
- [ ] Search follow-ups: Jonas to try it in `npm run dev` (WebView2 must not open its print dialog on Ctrl+P; macOS: Cmd+P
      and Cmd+Shift+P reach the same keys); "find references" of a declaration (the transitions and states using it,
      VS Code's Shift+F12) instead of only the declaration; while simulating, events as rows ("Simulator: Send eButton");
      `:` sheet and zone (VS Code's go to line) once the drawing frame has zones; show Cmd instead of Ctrl on macOS
      (menus too); search the documentation texts?; frequency as well as recency (VS Code's MRU only)
- [x] File › Open Recent: the last 10 machines opened or saved (desktop; `recent.json` kept by the Rust shell), a submenu
      with each file's folder and Clear Recently Opened, also in the command palette (2026-10-11)
- [ ] Open Recent follow-ups: Jonas to try it in `npm run dev` (open, restart, reopen from the list, then Save and
      Generate on it; a moved file is taken off the list); a key for the last machine (needs editor.ufsm); recent machines
      in the empty explorer and in the Ctrl+P search without `>`; restore the machines open at exit (uses the same list)
- [ ] File › New follow-ups: Jonas to try the first save in `npm run dev` (native dialog; machine renamed to the file);
      a starting template (an initial state and one state) instead of an empty sheet?; choose the paper size on New?
- [ ] E-UI follow-ups: Jonas to check in `npm run dev` on Windows (drag the title bar, double-click maximizes, resize at
      the window edges of the frameless window, window buttons, close with unsaved changes) and on macOS (traffic lights
      fit the 34 px bar); a real project format (folder or project file)
      for the Project tab and the explorer; remember open machines and panel visibility between runs; keyboard
      navigation of the menus (Alt, arrows)
- [x] E4 Create/delete: palette tools and the old `a` + key map (state, region, transition, initial, final, histories,
      fork, join, terminate, bend point), delete with cascade, copy/cut/paste (Ctrl+c/x/v), id generation (2026-10-09)
- [x] Move a transition's end to another vertex (Jonas 2026-12-02, decisions log): core `cannotReconnect` /
      `reconnectTransition`, the end handle's drag (slides near its own vertex's outline, moves beyond it; target
      outlined, reason in the status line), agent `transition.set {from, to}` (2026-12-02)
- [ ] Reconnect follow-ups: Jonas to try it in `npm run dev` (the 10 px keep distance, `RECONNECT_KEEP_PX` in hit.ts;
      nested states, a child close to its parent's border); the browser check has no checks for it (no Playwright on
      the machine used); From/To pickers in Properties; a free route dropped without bend points keeps its other end
      where it was (not re-aimed along the centre line as a new straight transition is)
- [ ] E4 follow-ups: Jonas to try it in `npm run dev`; the system clipboard (JSON text) so fragments survive a restart and
      reach other windows; macOS: its "delete" key sends Backspace (up one level), so Delete needs fn+Delete or the
      Edit menu (make Backspace delete when something is selected, on macOS only?); delete a region from the canvas
      (today only via Properties); a region added to a nested state can stick out of its parent band (grow ancestors
      too?); paste could follow the pointer until a click places it (the old editor's paste mode)
- [x] E5 Properties and declarations (Preact panels): names, entry/exit, triggers, guards, actions, declarations with
      rename propagation; `e` + key edit map; live problems panel with jump-to (2026-10-09)
- [ ] E5 follow-ups: Jonas to try it in `npm run dev`; edit an action in place (today: remove and add); drag to reorder
      list rows; change a declaration's kind (event <-> signal); documentation of declarations (shown as a tooltip only);
      a region selected on the canvas (today regions are edited through their state); keyboard navigation inside the
      panel (Tab moves between fields; no shortcut back to the canvas but Esc/Enter in a field); canvas badges can cover a
      transition label
- [x] E6 Simulator (interpreter in the editor: events, guard values, active-state highlight, action log, record a trace)
      and live code preview (C, Python, TS) (2026-10-09)
- [ ] E6 follow-ups: Jonas to try it in `npm run dev` (Save trace…, Save…, Save both…, File › Generate into a folder and Copy
      through Tauri's dialogs and clipboard); replay a saved trace in the simulator (step through it, show failures);
      mark active states in the explorer tree and on breadcrumbs of off-page regions; send an event by double-clicking a
      transition or its label while simulating; jump from the selection to its code in the preview; an IR view; the Code
      tab wants a wider panel (remember a width per tab?); simulate on the generated TypeScript as a second engine
- [x] E7 Light theme: DTCG color themes (gruvbox dark/light × hard/medium/soft), Settings tab, settings.json, follows
      the OS by default (2026-10-09)
- [x] UI zoom: Ctrl++/-/0, View menu, Settings tab, settings.json; the canvas is never zoomed (2026-10-09)
- [x] More themes: Everforest, Solarized, Catppuccin (2026-10-09)
- [ ] More-themes follow-ups: Jonas to look at them in `npm run dev`; accept the low-contrast spots of the light variants (Everforest light's orange selection and text on orange, Solarized's secondary text) or give ufsm's selection a darker accent there; Catppuccin's accent is peach (ufsm's orange role); most Catppuccin ports let the user pick an accent (mauve, lavender, ...): an `accent` modifier?; show "Frappé" with its accent (contexts are identifiers; a display name would need `$extensions`); copy the upstream MIT notices into the theme folders (today: README credits, as for gruvbox)
- [ ] UI zoom follow-ups: Jonas to try it in `npm run dev` (WebView2; macOS/Linux WebKit render CSS `zoom` too, not yet
      checked there); Ctrl+wheel over the panels to zoom the UI?; a separate font size for the diagram's texts?
- [ ] Themes follow-ups: Jonas to try in `npm run dev` (the Rust settings commands compile and write
      `%APPDATA%\se.blxt.ufsm\settings.json`; System follows Windows' dark/light switch live; macOS/Linux too); a key to
      toggle dark/light (the old `t`; needs editor.ufsm); Ctrl+, for Settings; user themes: load `*.resolver.json` from a
      `themes/` folder next to settings.json; separate contrast per appearance (gruvbox.vim has both); import VS Code
      color themes?; the native window theme (`setTheme`) for the macOS title bar overlay
- [x] Jonas's feedback 2026-10-09: clip texts in small states; zoom while panning; paper size in the Project tab; resize
      from whole sides and corners instead of handle boxes; selection drawn as the state's color; initial state never a
      target; new transitions on the grid; S and straight transition tools (2026-10-09)
- [ ] Feedback follow-ups: Jonas to try them in `npm run dev`; zoom during other drags too (moving, rubber band, drawing a
      transition already zooms)?; a design rule for transitions into an initial state (semantics.md still allows entering
      through one); resize an unselected state from its sides too?; snap labels of new S routes to the grid?; the selection
      color for selected transitions too (today a thick orange line over them)
- [x] Sheet frame and title block: frame with zone references, title block from the model + free fields in
      `diagram.titleBlock`, fit as design rule warnings, sheet and zone in Problems, the status line and `ufsm check`,
      off-page markers name their sheet (2026-10-10)
- [x] Paper size: one per file, not per sheet (decided 2026-10-11)
- [ ] Sheet follow-ups: portrait sheets?; a "move to its own sheet"
      command so hitting the edge is cheap; `:` in the search to go to "sheet 2, B4"; the zone under the pointer in the
      status bar; the light print palette comes with E7's export/print; a uFSM version/logo cell in the title block?
      (not deterministic across versions, so only when printing); a second free line for the description (only the
      first line of `doc` is shown)
- [x] Mouse back button goes up one level (2026-10-10)
- [ ] Mouse-button follow-ups: Jonas to try it in `npm run dev` (WebView2 reports the side buttons as 3/4; macOS WKWebView
      and Linux WebKitGTK not yet checked); forward button: enter the selected state (Enter), or a page history (back/forward
      through visited sheets, as VS Code's Alt+Left/Right) instead of the hierarchy?
- [x] E-AB Action block rework: icon gutter instead of `e/` `x/` `t/`, entry and exit lists wrapped on their own lines,
      timers packed, 10-unit padding, resizable block (`actionsHeight`, whole lines, double-click = automatic), marker
      with hidden counts per kind, one-line summary at the minimum, design rules `actions-clipped`/`actions-overlap`
      (2026-10-11)
- [ ] E-AB follow-ups: Jonas to try it in `npm run dev` on Windows (the monospace font there is Cascadia Mono or
      Consolas; `npm test` and the browser check were run in the cloud workspace only); the timer's name is not drawn on
      the canvas (only in Properties, search and the CLI): show it dimmed when the state is selected?; resizing a state
      narrower re-wraps the block, which can push it over the first region's contents (reported as `actions-overlap`,
      not prevented); an ellipsis on a cut line can be clipped at the right edge when the line is full
- [x] SVG export (Jonas 2026-10-24): File › Export SVG… writes the sheet shown, drawn by render.ts on an SVG recording
      context (`svg.ts`), in the active theme's light colors, at the paper's scale (2 units per pt); the drawing frame and
      title block optional, on by default (File › Export with Drawing Frame, Settings › Export, `exportFrame` in
      settings.json) (2026-10-24)
- [ ] SVG export follow-ups: Jonas to try it in `npm run dev` (Tauri's save dialog; open the file in Inkscape and a
      browser); every sheet at once (one file per sheet, or a multi-page PDF); a "colors as the editor" choice; text as
      outlines or embedded fonts (today the viewer's fonts: monospace advances other than the editor's widen or narrow
      action lines a little); export from the CLI (needs a text measure without a canvas)
- [x] Print (Jonas 2026-12-02, decisions log): File › Print… sends every sheet of the machine to the system's print
      dialog, one page each (the SVG export's drawing with the frame, on white paper, as images in `#print-root`; print
      media shows nothing else), `@page` at the model's paper size without margins, scaled to fit other paper; the
      shell's `print_window` opens the dialog; PDF through the dialog's own "save as PDF" (2026-12-02)
- [ ] Print follow-ups: Jonas to try it in `npm run dev` (WebView2's dialog: pages, a real printer with A4 paper, Save
      as PDF); macOS and Linux not tried (the shell prints natively there: WKWebView and WebKitGTK may ignore `@page`
      size, so pick landscape in the dialog; on macOS the pages stay in the window until the next print); no key
      (Ctrl+P is the search, as in VS Code); print only the sheet shown or a selection?; `ufsm export` to PDF from the
      CLI; a CSP later must allow `img-src blob:`
- [ ] E7 Polish: Tauri hardening (CSP; dialog-picked paths only is done: fs plugin, 2026-10-10),
      autosave/recovery
- [x] Updates after VS Code (decisions log 2026-10-14): tauri-plugin-updater behind the shell's `update_*` commands,
      `latest.json` from the newest GitHub release, checked 10 s after start and every 6 h (`updates: "auto"`) or only on
      Help › Check for Updates (`"manual"`), background download, title bar button and Help › Restart to Update (asks about
      unsaved changes), Settings › Updates; CI signs the update packages on tag builds when the key secret exists and
      attaches `latest.json` to the draft release (`apps/editor/scripts/release-assets.ts`); docs/releasing.md (2026-10-14)
- [ ] Updater follow-ups: signing key set up 2026-10-22 (`~/.tauri/ufsm.key` on Jonas's machine, password in
      `ufsm.key.password` next to it: Jonas to keep both somewhere safe besides GitHub; pubkey in tauri.conf.json, secrets
      `TAURI_SIGNING_PRIVATE_KEY` and `_PASSWORD` set); the Rust side compiles on
      Windows (2026-10-15, `Cargo.lock` with the updater crates committed; lockfile format v4); with the key in, Help › Check for Updates reports a failed check (404) until the
      first signed release is published, and after that that the version is the newest; a real update with two local
      builds worked on Windows (2026-10-22, NSIS; MSI, macOS and Linux not tried); the first signed release can only update
      copies installed from it or later (0.9.0 has the updater but no key, so it cannot update); code-sign the installers (Windows SmartScreen, macOS
      notarization) some day; release notes in `latest.json` are a link only
- [x] File access through `tauri-plugin-fs` instead of own read/write commands: only paths picked in a dialog this run
      (2026-10-10)
- [ ] fs-plugin follow-ups: Jonas to try open, save, Save As, File › Generate into a folder and Save trace in `npm run dev`;
      dialog grants last only until the app exits; File › Open Recent grants a listed file again (`open_recent`), and
      restoring the open machines could go the same way
- [x] One schema source for format v1: TypeBox definitions in `core/src/v1/schema.ts` drive the reader and generate
      `schema/ufsm-v1.schema.json`; `model.ts` checked against them at compile time (2026-10-10)
- [ ] Later: live tracing from a target (compact replay log of events + guard bits, keyframes, timeline in the
      simulator); proposal in `docs/live-trace.md`, needs a fixed guard call order first
- [ ] Later: `"auto"` route via libavoid-js (trial on canvas.ufsm first; LGPL-2.1+, compatible with uFSM's GPL-3; keep its
      licence notice and source link)

### Phase R — review 2026-10-11 (`docs/review-2026-10-11.md`, section 6; all done 2026-10-11)
- [x] R1 One validity gate: the structural rules of `semantics/` are design rules (`fork-no-outgoing`, `fork-cycle`,
      `join-incoming`, `initial-target`); throws in structure/flatten are assertions; mutation test (2026-10-11)
- [x] R2 Human documentation: `docs/architecture.md`, `docs/glossary.md`, `docs/contributing.md`; CLAUDE.md points
      there; summary at the top of the decisions log (2026-10-11)
- [x] R3 Runtime contract out of the interpreter (`runtime/contract.ts`; `MachineHost`, `RunOptions`, `MachineError`,
      `RunningMachine`) (2026-10-11)
- [x] R4 Shared backend layer (`ir/analyze.ts`, `backends/common.ts`, resolved options, printers in named parts)
      (2026-10-11)
- [x] R5 Public surface of core (subpath exports; oracles out of the main entry) (2026-10-11)
- [x] R6 Core folders by domain (2026-10-11)
- [x] R7 Transition label layout in core (`diagram/label-layout.ts`) (2026-10-11)
- [x] R8 Split the editor's `main.ts` (workspace, sessions, shell, commands, canvas parts, controllers; panel by tab)
      (2026-10-11)
- [x] R9 Key map generated from editor.ufsm (`apps/editor/src/fsm/KEYMAP.md`) (2026-10-11)
- [x] R10 Vocabulary: StepEvent/onStep, sheet not page, hidden marker not pill (2026-10-11)
- [x] R11 Formatter (Prettier, printWidth 120, CI `format:check`, `.git-blame-ignore-revs`) and import-boundary
      check (`test/boundaries.test.ts`) (2026-10-11)
- [x] R12 One backend contract suite (`test/backend-contract.ts`) (2026-10-11)

### Phase M — modelling additions (2026-10-11)
- [ ] Choice pseudo-state (decisions log 2026-10-11): format (`kind: "choice"`, `else: true` on a branch), design rules
      (else required, no trigger on branches, no cycles, allowed targets), semantics.md + hand-derived traces, interpreter,
      flat tables, IR, every backend, editor tool and drawing
- [ ] Junction pseudo-state (decisions log 2026-10-11): format, design rules, expansion in flattening, numbering, editor
      tool (drawn distinct from an initial state); junction then choice must work
- [x] M-DOC Notes, group frames and arrows (documentation only; decisions log 2026-10-12): format, core geometry and
      edits, design rules (+ info severity for TODO), editor tools `a n`/`a c`/`a g`, in-place text, Properties, search,
      CLI, docs (2026-10-12)
- [ ] M-DOC follow-ups: Jonas to try it in `npm run dev` (place, type, Ctrl+Enter/Esc, attach an arrow to a state, a
      transition and a note, move them, delete what an arrow points at, TODO in Problems, light themes); a dropped note
      or frame takes the region under its top-left corner (vertices still do not); a frame does not move its contents (lasso them);
      a note's `{id}` is not clickable on the canvas (Properties › Refers to jumps); `{id}` only completes by hand (a
      picker?); arrows have no bend points; print/export will need the note color in the light print palette
- [x] M-SPLIT Regions side by side (decisions log 2026-12-02): `split` on a state in format v1 (a tree of `rows` and
      `cols`, sizes on the items; schema, reader, canonical writer, design rule `split-regions`), geometry over the tree
      (`regionTree`, `regionBoxes`, `regionDividers`), edits (`splitRegion`, `addRegion {side}`, `moveDivider`, resize,
      action block, delete with collapsing, copy/paste, off-page, `growRegion`/`setRegionSize`, make room), automatic
      layout sizes a composite by its tree, editor (vertical dividers, a drag where two dividers meet moves both), agent commands (`region.add
      {side, beside}`, `region.set {width}`), docs, `test/split.test.ts` (2026-12-02)
- [x] M-SPLIT second round (Jonas 2026-12-02, decisions log): a state's region can be selected (second click inside
      the selected state; outline, Esc back to the state, Delete, Properties, `e O`, status line); Add › Region Below /
      Above / to the Left / to the Right act on the state, Split Region Left / Right / Up / Down on the selected region
      (`s r u`, `s r d`, `s r l`, `s r r`; state Split in editor.ufsm, plain `s` no longer saves); core sides
      `above` and `left`, a split halves the region (2026-12-02)
- [ ] M-SPLIT follow-ups: Jonas to try it in `npm run dev` and then decide whether "the tree read top-down, left to
      right is document order" becomes a checked rule (it holds by construction today); the browser check was not run
      (no Playwright on the machine used: its new checks for selecting and splitting a region have never run) and has
      no checks for dragging a vertical divider; no command for the level between a state and one region (a column
      beside two of three rows: select several regions and split the group?); regions are not listed in the explorer
      tree and Problems › jump still selects a region's state; keys for Region Above / Left / Right; rearranging existing regions (move one beside another: skipped on
      purpose for the first version); Properties › Add region only adds below; the automatic layout keeps the tree it
      finds (it could put regions side by side itself to fit the paper); `sizeLeaf` in auto-layout (a state whose regions are all off-page) still sizes them
      as a stack
### Phase V — verifier (decisions log 2026-10-11)
- [ ] V1 Outer search in core (`analysis/` or similar; boundaries test updated): configuration + history graph over the
      flat-table or IR runner with a branching guard oracle; inner per-macrostep search for livelock and queue size; state
      budget with a partial report. First measure the state-space size on every repo model (canvas.ufsm, deep history)
- [ ] V2 Findings: states never active, transitions never fired / always losing, unused events, actions, signals and
      timers, impossible completions and joins, state and system dead ends (SCCs), livelock, signal queue size needed
      ("can be N", "overflow reachable", "unbounded")
- [ ] V3 Witness traces: shortest path per finding and `--trace-to <state>…`, written as trace JSON; trace format
      extension for a guard that needs several values in one step (a list consumed in call order)
- [ ] V4 `ufsm verify <model> [--json] [--strict-timers] [--max-states N] [--trace-to …] [-o dir]`; docs page
- [ ] V5 Tests: every witness replays on the interpreter and reaches its claim; random simulation never reaches what the
      verifier calls unreachable; hand-derived small models, one concept each; generated code with exactly the reported
      queue size never overflows on random sequences
- [ ] V6 Editor: run in a Web Worker, "Verification" section in Problems, Show trace opens simulator replay (needs the E6
      replay follow-up)
- [ ] V7 Later: guard exclusion declarations (fewer impossible witnesses); simple properties ("never A and B",
      "Idle always reachable"); a "verified" generation profile that drops run-time checks the verifier proved
      unnecessary; optional SMV/Promela export, checked against the interpreter on random models

### Phase A — AI agents (MCP; decisions log 2026-11-29)
Goal (Jonas): an experience like SolidCraft's MCP, and diagrams that agents draw readably, not only correctly.
- [x] A1 Shared agent layer `@ufsm/core/agent` (commands by name and path with TypeBox schemas, placement, room via
      `edit/fit.ts`, outline, simulate, tools over an `AgentHost`) and `ufsm mcp` on stdio, headless; skills
      `skills/ufsm-modeling/` (workflow + style guide) served as `skill_reference` and resources; docs/mcp.md (2026-11-29)
- [ ] A1 follow-ups: Jonas to register it (`claude mcp add --scope user ufsm -- node <repo>/node_modules/tsx/dist/cli.mjs
      <repo>/packages/cli/src/main.ts mcp`) and have Claude draw a few machines; collect the ones that read badly (they
      decide A4's rules); option.set / target settings commands; a `trace` tool (record or replay a conformance trace)
- [x] A2 Live bridge: `agents.rs` in the shell (127.0.0.1:27870 or a free port, opt-in Settings › Agents, token per
      start in `control/token` + `control/current.port`, removed on exit; requests to the webview as `agent-request`,
      answers through `agents_reply`; `.ufsm` paths an agent opens or saves join the fs scope); `agent-controller.ts`
      (AgentHost over the active session, one undo step per batch, status line, selection, screenshots by rasterizing
      the SVG export); `ufsm mcp` auto mode (`bridge.ts`: editor when listening, headless otherwise, moves to a later
      editor only while untouched, `--headless`/`--connect`) (2026-11-29)
- [ ] A2 follow-ups: tried on Windows by Jonas (2026-11-29: Claude drew TrafficLight.ufsm in the editor; works); still
      to try: turn Settings › Agents off mid-session, quit the editor while connected; macOS/Linux (the token file's permissions, WebKit rasterizing the SVG); an "agent connected"
      marker in the status bar (the shell knows the client count); agent cursor/highlight of what a batch changed;
      `pending`/`cancel` for long calls; ask before an agent saves over a file the user has open with unsaved changes?
- [x] A3 Screenshot headless: `@ufsm/editor/drawing` (the editor's renderer on the SVG context; boundary test), CLI
      `render/` (DejaVu fonts from `dejavu-fonts-ttf`, advances read from the TTFs, resvg-wasm with the families
      rewritten to the bundled names), the headless host's screenshot, `ufsm export <model> -o x.svg|x.png` (closes the
      SVG export follow-up "export from the CLI") (2026-11-29)
- [ ] A3 follow-ups: headless pictures use the default theme (light gruvbox), not the user's settings.json theme; the
      CLI now depends on the editor workspace for drawing: move render/svg/theme/hit into a package of their own if a
      third user appears; the single-binary CLI must embed the wasm and the fonts (and the DejaVu licence)
- [x] A4a First readability rules and routing fixes (2026-11-29): `check/readability.ts` (`label-overlap`,
      `label-over-state` incl. the own ends, `route-jog`), measured on every repo model (examples clean; the hand-made
      test models' findings checked by eye); S routes between facing sides run straight (ends spread over the sides'
      overlap; a lone end lines up with its partner); a straight pair's labels on the outer sides; wrapped labels lifted
      off their line; `state.add` re-centres a grown state on the neighbour it was placed beside
- [x] A4b (2026-11-30, with subagents): rules `line-through-state` and `states-too-close` (crossings, fan-out and dense
      regions measured and rejected: they fire on diagrams that read fine, editor.ufsm has 227 crossing pairs); label
      items single-spaced and a wrapping bug fixed (the item starting a wrapped line was not counted); automatic layout
      `edit/auto-layout.ts` (layered: ranks by longest path with DFS back-edges, barycenter order, lanes, label-sized
      gaps, composites bottom-up, S routes with a repair pass), agent command `layout.region`, Edit › Tidy Up / Tidy Up
      Top to Bottom
- [x] A4c (2026-11-30, second and third rounds: an evaluator agent drew four machines through the headless server,
      a reviewer agent read the branch): layout fits the paper (long cycles folded into two rows, a region turned,
      exception states below the main line, long labels wrapped, a second run is a fixed point; the reply reports
      size against the drawing area and what would make it fit), editor Tidy Up says when a sheet does not fit; rules
      `lines-overlap`, `line-over-label`, `label-across-border`; routing fixes (3+ facing routes, U routes in
      route-jog, zero-size boxes, pinned ends kept clear); agent placement fixes (above/left_of on the right side,
      exact centring, labels fit their composite), `transition.layout {reset}`, pinned ends shown, quieter batch
      replies, a `machine` guard on batch/call_command, bounds on coordinates
- [ ] A4 follow-ups: a hub with many successors (canvas sheet 4) does not fit any paper (wrap a hub's successors into
      columns); folded rows share column widths; an odd number of folded ranks closes with an L; the editor model laid
      out automatically is still worse than by hand (12 warnings); notes and frames do not move with the layout;
      `line-over-label` ignores a line straight across one text line (two real cases in editor.ufsm: Jonas to decide
      whether to report them and move those labels); the hand-made test models could be tidied
- [x] A4d (2026-11-30, driven by poetato's jota.ufsm, a 26-state machine with 7 regions, 3 levels deep): the fit search
      scores what it changes (turning a region costs little, folding more, both by size) in a beam search, and of the
      cheapest drawings that fit keeps the one with the fewest readability findings (weighted); a transition from a
      composite into its own contents is routed inside it (the composite's side nearest the inner vertex whose gap is
      clear, its end turned inward, level with the inner end); a side trip (A -> B -> C beside A -> C) stays off the
      main line; vertices off the main lane move back towards what they connect to (lanes were as thick as their
      thickest vertex in any rank), and the region shrinks to what they take; the route repair counts a line along a
      composite's border or name as bad; rule `line-along-border`; `transition.layout` takes `from`/`to` sides,
      `jog` and `label` (an agent could not draw a line by hand before); the style guide says how
- [x] A4e (2026-11-30, from comparing jota.ufsm as laid out with a person's touch-up of it): the layout places vertices
      off the main line where their lines attach (a least-squares fit in order, both ways, within the row) and orders
      a rank by where lines leave a composite; a straightening pass after the layout moves a line's end vertex level
      with the other end or stretches the target (twice its size at most, +120), kept when the drawing scores better
      and every vertex stays on its side of its siblings; `drawingMetrics` (lines, straight, jogs, bends, crossings,
      length) in the layout's score and in `layout.region`'s reply per sheet; tests/models/jota.ufsm (the touched-up
      drawing) with tests/traces/jota.json, and a ratchet test against it; `compare` tool (the open machine against a
      file or git revision, behaviour first) and a stale-server notice (subagent); skill: keep a trace beside a model
      and replay it after every change, a polish step, compare after a person's touch-up; style guide: Polishing
- [x] A4f (2026-12-01, from docs/layout-feedback-2026-12-01.md): the skill asks for dense regions on their own sheet
      before the layout and polishes in the order of effect, each step with its command; `region.set {height}` for a
      band, `vertex.move` on notes and frames, `inspect_machine` with bands, notes (over a state: marked) and line
      counts per sheet
- [ ] A4f follow-ups: what layout.region could do itself (the feedback doc's list: own sheets for dense regions, spare
      height to bands, hubs sized to their lines, labels off borders, notes moved); try the skill on the controller
      machine of the feedback (not in the repo) and compare with the person's touch-up
- [ ] A4d/A4e follow-ups: the straightening's guard (each vertex keeps its side of every sibling) also refuses moves a
      person makes (Committing down level with a state inside Waiting): narrow it to the siblings it could pass; jota's
      ratchet stands at 40 straight, 5 jogs, 3 crossings, 6 findings against the person's 45, 3, 0, 0;
      test_completion has one finding more (3); the fit search is slow on big sheets (jota 3 s, canvas 4 s): each candidate it scores is a full
      layout with repair, and the best drawing of jota on A2 (one row per region) still falls outside the 8 kept; the
      router knows no composite borders as obstacles, so a line out of a nested state to a neighbour of its composite
      still runs in the margin when its best way is around (jota needed six lines pinned by hand); sibling columns of
      the input regions are not lined up across regions (sheet 1 of jota); `canvas.ufsm` got 2 findings worse, and
      `test_fork_join3.ufsm` no longer fits A4 (was it fitting by folding?)
- [x] A5 (2026-11-30, with subagents): `ufsm mcp setup` / `remove` (Claude Code, Claude Desktop, Cursor, VS Code; only
      the `ufsm` entry changes, byte-exact elsewhere via a position-keeping JSON(C) reader, `.ufsm-setup.bak` never overwritten, atomic, refuses a file
      that changed meanwhile); "Agent" marker in the status bar (shell counts clients, event `agent-clients`), the count
      in Settings › Agents; a batch selects what it changed; an agent cannot save over a file open in another tab;
      `options.set`, `target.set`, `simulate {as_trace}`, `run_trace`; headless pictures and `ufsm export` in the
      user's theme; `pending`/`cancel` judged unnecessary (calls are short, the shell times out at 300 s);
      History.edit no longer leaves an edit open when its recipe throws (found by the editor agent)
- [x] A5b (2026-11-30, review fixes): agent channel closes every connection, hello within 5 s / 4 kB, only authenticated
      clients count (8) plus 16 pending handshakes, Rust unit tests; editor refuses non-.ufsm open/save, one path
      comparison (no double tabs), serialized enable/disable; setup keeps JSONC comments (token-level check), backup
      `.ufsm-setup.bak` before the last check and never overwritten, BOM kept, Store/APPDATA Claude Desktop folder by
      which has a config; server survives malformed lines and answers ping/initialize outside the queue; headless
      generated names checked and saves atomic
- [x] A6 Working at the same time (Jonas 2026-12-02, decisions log): the status bar's marker is a green dot and "MCP",
      pulsing while an agent works and blinking while a call runs; tools `begin_work {what}` / `end_work` (any call
      starts the work, it ends on `end_work`, after 2 min without a call, or when the last agent disconnects); what
      the user changed between two of the agent's calls is told with the next reply (as compare words it), and an
      editing call (`batch`, `call_command`, `undo`, `redo`) is refused once; skill section "Working beside the
      user", server instructions, docs/mcp.md (2026-12-02)
- [ ] A6 follow-ups: Jonas to try it in `npm run dev` with Claude (does it call `begin_work`/`end_work`; is 2 min
      (`WORK_IDLE_MS`) right for the pauses between its calls; the pulse and the blink told apart); the browser check's
      9 new checks have never run (no Playwright on the machine used); nothing warns the user at the moment of
      editing while an agent works (only the marker and its tooltip); the work is one state for all connected agents;
      a user's change during a call that is still running (a screenshot) is not noticed
- [ ] A5 follow-ups: Jonas to check `setup` against the clients (CLAUDE_CONFIG_DIR handling, Claude Desktop's MSIX
      folder) and try the marker in `npm run dev` (a green dot and "MCP" since 2026-12-02, blinking while a call runs;
      its two browser checks have not run); setup registers the absolute node path (re-run after a Node
      upgrade); VS Code Insiders and profiles are not covered

### Open questions
- Event parameters, machine variables, expression guards (`&&`/`||`/`!`)? Guards are bool-only
  (decided 2026-10-09); conditions on data beyond named predicates would come with model-owned variables, not with
  arguments or typed return values on guard functions.
- Optional code identifier for states (`ident`) for languages that emit state enums?
- Multiple machines per file / includes?
- Minimum macOS (currently Safari 15 / macOS 12 assumed)?
- Completion as a condition (current) vs UML's one-shot completion event: matters only for guarded completion transitions.
- Should guard functions be called at most once per microstep (cache values) so backends can't differ on side effects?
- C: action/guard functions carry the prefix (`dimmer_lamp_off`); `--prefix ""` gives v0.5-style bare names. Keep, or
  add a separate `targets.c.userPrefix` for the application functions?

## 8. Known issues / caveats in the new code
- Traces that never fire some transitions on purpose: the losers in `test_priority*`, `B -s3-> Wrong` in test_signals
  (would show LIFO order), `X -s1-> X2` in test_terminate (the queue is dropped), and `A -completion-> End` in
  test_nested_finals (A can never complete: region Ar2 has no final state of its own; the model must stay equal to
  the converter output, so it is not changed).
- CSP is `null` (fine for local use, revisit before release). File access is limited to dialog-picked paths (fs plugin).
- Updates: until a published release carries `latest.json`, a check fails ("could not check for updates": GitHub answers
  404); an automatic check fails quietly (Settings › Updates shows it), only Help › Check for Updates says so in the status
  line. Installs from a `.deb` update through `pkexec` (a password prompt). `.rpm` packages are not published (an rpm
  install would find the AppImage under the plain `linux-x86_64` key and fail to install it).
- The published schema no longer requires declaration names to be identifiers (it did, the reader never did); the design
  rule check reports them (`bad-name`), so such a file still opens.
- `@ufsm/core` depends on TypeBox at run time: about +140 kB minified (+38 kB gzipped) in the editor bundle.
- A `model.ts`/schema mismatch shows as `Type 'true' is not assignable to type 'false'` at the definition's row of
  `agree` in `v1/schema.ts`; compare the two definitions named there.
- `icon.ico` uses PNG entries for all sizes (works on modern Windows). Regenerate the set from `icons/icon.svg`
  (`npx tauri icon apps/editor/src-tauri/icons/icon.svg` resizes one render; the committed small sizes are rendered per size).
- Tree view lists normal states only (pseudo-states omitted on purpose).
- Label height is not stored; page bounds assume ~60 units.
- Automatic S labels can overlap on dense diagrams (dhcpclient converted to S: two labels between Requesting and Init);
  the default placement doesn't look at other labels.
- Writing files on Jonas's machine: tar must extract with `--overwrite` (deleting is not allowed there, so tar cannot
  replace a file by unlinking it); `.claude/` is writable that way (2026-10-09).
- A stored S jog is kept when only one end moves, even when it no longer lies between the ends (the route then folds
  back); double-click the jog to reset it. Automatic ends of parallel U routes are spread in document order on both
  sides, so their U's can cross; pin the ends to nest them (the editor model's Dragging returns do).
- Dragging a composite state with a transition line over it grabs the line (no move): the line wins the hit test.
- The same file opened twice in the browser build (`dev:web`) gives two tabs: without a path there is nothing to compare.
  In Tauri an already open path just activates its tab.
- The explorer tree is rebuilt whenever an edit, undo or redo changes the machine section (fine at canvas.ufsm's size;
  collapsed/expanded rows are not remembered across a rebuild).
- Paste allows what the design rule check then reports: a second initial state in a region, state names repeated in a
  region. Placing and connecting refuse these up front.
- Palette clicks while drawing a transition (pointer in Linking) are ignored; Esc first.
- Putting a region back inline keeps its contents where they were relative to the band; a band smaller than its contents
  then shows them sticking out until the state or band is resized.
- Notes, frames and arrows are drawn by the editor only; the CLI has no renderer, and `ufsm check`'s fit check measures
  note boxes as stored (the editor sizes a note's height to its text with the canvas font). A note or frame
  dragged out of a state's band joins the region under its top-left corner (nothing clamps it); the fit check only
  looks at the sheet.

- `maxMicrosteps: 0` means "no livelock check" to the generators but makes the interpreter fail at the first microstep;
  `options` and the trace format accept 0; no model or trace uses it. The simulator only allows 1 and up. Decide one
  meaning (semantics.md).
- Differential runs of generated code against the interpreter set a queue of 4096 (`DIFF_QUEUE` in test/harness.ts) on
  both sides unless a test sets one; the interpreter no longer has an unbounded queue (it takes the model's options).
- The simulator log shows the last 400 steps (the recorded trace keeps all of them).
- `reset()` called from inside an action or guard is not detected (only `process()` is refused while busy): the outer
  call goes on with the new configuration. Rust cannot do it (borrow); the other languages document it.
- The busy flag in C is a plain `bool`, not a lock: it detects a call from an interrupt handler on one core, not
  concurrent calls from two threads or cores.
- State enum identifiers are generated from free-text names (`10%` -> `s10_`, repeated names qualified with parent states:
  `Door_Open`, as a last resort the id appended); renaming a state renames its constant and changes the fingerprint.
- Transition numbers follow `machine.transitions`, then internal transitions in state post-order (children first), not
  strictly document order; stable for a given model, listed in a comment in every file generated with `trace`.
- The trace hook reports no `reset` and no exits on reset or terminate (no exit actions run there either); a host sees a
  reset only as enter reports for the root's states.
- `generateFiles` lowers once per `trace` value; the editor's code preview passes its cached IR, which is lowered again
  for a target whose resolved `trace` differs.
- Timers: every `reset()` stops every timer first (by design, also at the first reset), so reset steps in traces list one
  `stop:` per timer. An expiry the application queued before a stop arrives as an ordinary event; uFSM adds no generation
  counter (backend-c.md says how an application can). The simulator runs on virtual time only (Fire sends the event).
- Timer numbers and timers are not part of the fingerprint and not reported by the trace hook (the application sees
  start/stop itself).
- In the Properties panel, Esc in the "Add timer" event picker leaves an empty event button until the state is reselected
  (internal transitions behave the same).
- The action block's height follows the state's width (lines wrap), so adding an action, or making a state narrower,
  moves the first region band's top; contents do not move with it. The design rule check reports a block drawn over a
  vertex (`actions-overlap`); only dragging the block's own handle keeps the bands below in place.
- Action block text assumes a monospace font is available (`ui-monospace`, Cascadia Mono, Consolas, Menlo, DejaVu Sans
  Mono, `monospace`); the font size is derived from the measured advance, so a fallback to a proportional font would
  show uneven spacing but still fit roughly.
- The sheet fit check measures transition labels with `estimateLabelWidth` (7 units per character), not the editor's
  font, so a label near the edge can be reported a little early or late. test_external_transitions has one such
  finding (t6's label past the right edge; the converted file stays as it is). The title block is drawn under the diagram, so a state over it hides it
  (and gets a `title-block` warning).
- Print: the dialog's own options decide the rest (Chromium's "Background graphics" does not matter: the pages are
  images). A theme whose state fill differs from its paper prints states tinted; only colors equal to the theme's
  paper turn white.

## 9. Handy facts
- Old generator CLI: `ufsm-generate c --sq_length 16 <model> <outdir>` (subcommand before positionals). Run without installing by stubbing `importlib.metadata.version`.
- The old CMake test build always used signal queue length 16.
- v0 transitions are stored under their source state; no transitions cross sheets in the legacy models.
- Old editor colours: gruvbox dark (v0.5.3 `compose/src/render.c`, `ufsmm_color_set`).
- Downloading from GitHub in the cloud workspace: `git clone --depth 1 https://github.com/<owner>/<repo>` works; raw.githubusercontent.com
  and `gh api` are refused (2026-10-09).
- Claude's shell on Jonas's machine is a Linux VM where npm is blocked and the Windows `node_modules` can't run
  (native esbuild). It tests in a copy outside the repo (`~/w`) with pure-JS packages copied over, Node 22's
  `--experimental-transform-types` and a resolve hook for extensionless imports, then rsyncs results back.
  Never run `npm install` there.
- UI checks run in the cloud workspace instead (npm is blocked there too, but `/opt/npm-tools/node_modules` has
  esbuild, tsx, typescript and playwright): stage `packages/core/src`, `apps/editor/src` and `index.html` from the device, bundle
  `main.ts` with an alias for `@ufsm/core` and a stub for `@tauri-apps/*`, serve, drive with Playwright.
- The browser check also runs directly on Jonas's Windows machine (2026-10-10): `npm i playwright esbuild` in a scratch folder,
  `npx playwright install chromium` there, then `UFSM_NODE_TOOLS=<folder>/node_modules node apps/editor/test/browser/check.mjs`
  from the repo. The first run after installing can fail a dozen drag checks (cold start); rerun.
- Fastest full setup in the cloud workspace (2026-10-09): on the device `tar czf build/sync.tgz` the repo without
  `node_modules`/`.git`/`build`/`src-tauri/target`, plus the pure-JS packages (`node_modules/{@types,@tauri-apps,ajv,
  fast-deep-equal,fast-uri,json-schema-traverse,require-from-string,immer,preact,typescript}`); stage it, extract,
  symlink `node_modules/@ufsm/*` to the workspaces and `tsx`/`esbuild` from `/opt/npm-tools`. The cloud workspace has
  gcc, clang, Python 3 and pyright, so `npm test` runs with nothing skipped; then
  `UFSM_NODE_TOOLS=/opt/npm-tools node apps/editor/test/browser/check.mjs`. Copy results back file by file.
