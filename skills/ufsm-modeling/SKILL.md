---
name: ufsm-modeling
description: Build, change and check uFSM state machines (hierarchical UML statecharts) through the ufsm MCP server, so they behave as intended and read well as diagrams. Use for drawing a new state machine, adding states or transitions, restructuring or tidying a diagram, simulating it, or generating code from it.
---

# Modelling with uFSM

uFSM machines are hierarchical state machines: states contain regions, regions contain states and pseudo states
(initial, final, history, fork, join, terminate), transitions have a trigger, a guard and actions. A machine is one
`.ufsm` file holding both the behaviour and the drawing. The same file generates code for C, C++, C#, Python,
TypeScript, Rust and Go.

A diagram someone can read is part of the job. A machine that simulates correctly but is hard to follow on the
sheet is not done. Read `style-guide.md` (skill_reference `{"file": "style-guide.md"}`) before you place anything.

## Workflow

1. **Plan before drawing.** Write down the states (as a tree), the events, the actions and the guards. Decide the
   happy path: the sequence of states the machine goes through in normal use. It becomes the main line of the
   drawing. Use a composite state wherever several states share a reaction (one transition `eOff` from `On`
   replaces one from each of its children).
2. **Open or start.** Call `open` with a path, or `new_machine`, then `inspect_machine`. Before the first change,
   say what you are about to do: `begin_work` (see "Working beside the user").
3. **Build the behaviour in a few batches, one region at a time.** For each region, add its initial state first, then
   the states in happy-path order, then the transitions, timers and internal transitions. When a state gets several
   regions, decide as you add them whether they stand under each other or side by side (`region.add` with `side`,
   style guide rule 8): the layout keeps that arrangement, and no command changes it afterwards. Don't spend effort on
   positions: step 5 replaces them. Until then the batch replies list many readability warnings (lines through
   states, labels over states, a composite grown over its neighbour); ignore those, but fix every **error** at once:
   an error means the machine cannot run or generate code.
4. **Simulate, and keep it as a trace.** Run each scenario with `simulate` (happy path, every error path, the history
   and timer cases) and compare the enters, exits and action calls with what you planned. Guards are false unless you
   set them. Check each path by hand first, then keep it: `simulate {"as_trace": true}` returns the run as a
   conformance trace; put the scenarios in one file beside the model (`<model>.trace.json`, a `{"reset": true}` step
   starts each, with its guards set). From then on replay it with `run_trace` after every change, a change to the
   drawing included: an edit that looks like tidying can change behaviour (a self-transition made internal no longer
   runs exit and entry actions).
5. **Decide the sheets.** Put every dense region on a sheet of its own before the layout:
   `region.set {"region": "Controller", "own_sheet": true}` for a region with more than about seven states, nested
   composites with contents of their own, or most of the machine's lines. Do it also when everything would fit on one
   sheet: the layout never moves a region to another sheet, and the regions left behind get room to spread.
6. **Lay it out.** Run `layout.region {}` once, after the whole machine is built: it lays out the root and every
   region inside it. Then `screenshot` every sheet (`inspect_machine` lists them) and read the warnings, and the line
   counts the reply gives per sheet (straight lines, jogs, bends, crossings).
7. **Fix what remains, by hand.** The usual cases are a machine wider than the sheet (`outside-frame`) and an error
   state put at the end of the main row; the style guide's "Fixing a layout" says what to do for each. Don't run
   `layout.region` again after fixing by hand: it replaces every position in the region.
8. **Polish.** With no warnings left, make it read as a person would draw it: work through the style guide's
   "Polishing" list in its order (spare height to orthogonal regions, hubs as tall as their lines, straight lines,
   parallel there-and-back pairs, outcomes under their source, labels and notes clear of states). `inspect_machine`
   gives each sheet's line counts: keep a change when straight lines go up and jogs, bends and crossings go down, and
   look at a screenshot. Replay the trace.
9. **Save** (`save`), and `generate` when asked. When a person changes the drawing afterwards, `compare` it with the
   version you made (`{"git": "HEAD~1"}` or a path): it lists what they changed, behaviour first; learn from it.
10. **Say that you are done**: `end_work`, before your final answer.

## Working beside the user

In the editor (`inspect_machine` ends with `mode: the uFSM editor`) the user watches the machine while you change
it, and can change it too. Two rules keep you out of each other's way:

- **Say when you work.** Call `begin_work {"what": "adding the fault states"}` before the first change of a piece of
  work, with a few words the user will read, and `end_work` when it is done. The editor shows that an agent is
  working from one to the other, so the user leaves the machine alone. Call `end_work` every time you hand over to
  the user: before your final answer, before a question you wait for an answer to, and after a failure you stop at.
  Call `begin_work` again when you go on. Never leave work open while you wait for the user.
- **The user's changes stand.** When the user changed the machine between two of your calls, the next reply ends
  with `note: the user changed the machine since your last call` and lists what changed; a call that edits
  (`batch`, `call_command`, `undo`, `redo`) is not run that time. Run `inspect_machine`, work out your commands
  again from what is there now (ids, names and boxes may differ), and send them. Do not put back what the user
  changed, and do not `undo` to get your own state back: it would undo their change. When their change conflicts
  with what you were asked to do, `end_work` and ask.

Headless, both tools answer and nothing is shown; call them all the same.

## Commands

`find_commands` lists every edit command with its parameters; `batch` runs several as one undo step, all or nothing.

```json
{"commands": [
  {"command": "pseudo.add", "params": {"kind": "initial"}},
  {"command": "state.add", "params": {"name": "Idle", "right_of": "$0", "entry": ["led_off"]}},
  {"command": "state.add", "params": {"name": "Running", "right_of": "Idle"}},
  {"command": "transition.add", "params": {"from": "$0", "to": "Idle"}},
  {"command": "transition.add", "params": {"from": "Idle", "to": "Running", "on": "eStart", "guard": ["is_ready"], "do": ["motor_on"]}},
  {"command": "transition.add", "params": {"from": "Running", "to": "Idle", "on": "eStop", "do": ["motor_off"]}}
]}
```

- **Refer to things by name.** A vertex is an id (`s3`) or a path of state names from the root (`Running/Fast`).
  A single name works anywhere when it is unique. A pseudo state without a name is matched by its kind
  (`Running/initial`). Where a state has several regions, name the region in the path (`Door/Lock/Locked`).
  `$N` is the id that step N of the same batch created (counting from 0).
- **Declarations come by themselves.** Name an event, action, guard or signal and it is declared on first use.
  Names are C identifiers and are unique across all four kinds.
- **Actions** are `"name"` (call an action function) or `"emit:name"` (emit a signal the machine itself handles).
  **Guards** are lists of terms, all of which must hold: `"name"`, `"!name"`, `"in:Path"`, `"!in:Path"`.
- **Triggers**: `on` (an event or signal), `auto: true` (taken as soon as its guard holds), `completion: true` (taken
  when the source state's regions have all reached a final state). Give at most one.
- **Placement**: `right_of` / `left_of` / `below` / `above` a vertex, with `gap` (default 100), or `at: {x, y}`
  (absolute, on the sheet). With neither, a vertex goes right of the region's last vertex. `in` names the region (a
  state with no regions gets one).
- `state.set` changes a state's name or its entry and exit actions. `internal.add` adds a reaction that does not
  leave the state. `delete` removes elements with their contents.
- `timer.add` adds a timer that starts on entry, stops on exit and sends its event: `after` (once) or `every`
  (repeating) a number with `unit`. Give `"app"` instead of the number, without `unit`, when the time is not known
  in the model (a retry delay that grows, a value from configuration): the application sets it, and finds the timer
  by its name, so give such a timer a `name` that says what it is (`retry`).
- `transition.set` changes a transition's trigger, guard or actions, and moves an end to another vertex:
  `{"transition": "t4", "to": "Fault"}` (or `from`). The transition keeps its id, trigger, guard and actions, and
  the moved end is routed automatically. Use it rather than `delete` and `transition.add` when a transition should
  start or end somewhere else. An initial state is never a target, and an internal transition has no ends to move.
- `region.add` adds a region to a state. They are stacked top to bottom by default; `"side"` (`below`, `above`,
  `right`, `left`) puts the new one along that edge of the state, next to all the others. With
  `"beside": "<region>"` only that region is split, and the new one takes its half on that side: this is how a
  state gets two regions side by side above a third. Regions are entered in reading order, top to bottom and left
  to right.
- `region.set` names a region, puts it on a sheet of its own (`own_sheet`) or sets the size of its cell among the
  state's regions (`height`, `width`).
- `vertex.move` and `vertex.resize` place states and pseudo states; `vertex.move` also moves a note or frame by
  its id.

A composite state with two orthogonal regions side by side, history in one of them, a timer and an internal
transition (a fragment: the root still needs its initial state):

```json
{"commands": [
  {"command": "state.add", "params": {"name": "On"}},
  {"command": "region.add", "params": {"state": "On", "name": "Playback"}},
  {"command": "region.add", "params": {"state": "On", "name": "Volume", "side": "right"}},
  {"command": "pseudo.add", "params": {"kind": "shallow-history", "in": "On/Playback"}},
  {"command": "state.add", "params": {"name": "Stopped", "in": "On/Playback"}},
  {"command": "transition.add", "params": {"from": "$3", "to": "On/Playback/Stopped"}},
  {"command": "pseudo.add", "params": {"kind": "initial", "in": "On/Volume"}},
  {"command": "state.add", "params": {"name": "Unmuted", "in": "On/Volume"}},
  {"command": "transition.add", "params": {"from": "$6", "to": "On/Volume/Unmuted"}},
  {"command": "internal.add", "params": {"state": "On/Volume/Unmuted", "on": "eVolUp", "do": ["volume_up"]}},
  {"command": "timer.add", "params": {"state": "On/Playback/Stopped", "event": "eIdleTimeout", "after": 5, "unit": "min"}},
  {"command": "layout.region", "params": {}}
]}
```

The history state takes the place of the initial state (a region has one or the other); its transition names the
default state, entered the first time. A timer only sends its event: add the transition (or internal transition) on
that event as well.

## Semantics to keep in mind

- Entering a composite state enters its region at the initial state (or a history state). Every region of a
  composite state needs one, except a region that is only ever entered by explicit targets.
- A transition from a composite state leaves whatever child is active. Inner transitions win over outer ones for the
  same event.
- Signals emitted by actions are queued and handled after the current event, in order.
- Each state's exit actions run innermost first, entry actions outermost first.

## Things that go wrong

- A region whose initializer is a history state resumes on every entry by default, a fresh one included: a
  transition meant to start the composite over (a new job, a new release) targets the state inside it to start in,
  and only the transitions meant to resume target the composite.

- Moving a transition's source (`transition.set` with `from`) does not look at its trigger: when it does not fit the
  new source, the reply's problems say so. Fix the error at once.
- A timer set by the application (`"app"`) starts with no time in `simulate` (`start retry (app)`); its event is
  sent like any other timer's.
- Each region has at most one initial state, and an initial state is never the target of a transition.
- A state name is free text but must be unique in its region; give states short names (a word or two).
- Long action lists on a transition make wide labels. Move them into the target's entry actions when they belong
  there.
- `simulate` starts with a reset, which stops every timer (a `stop` line per timer): that is expected.
