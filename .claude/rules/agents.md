---
paths:
  - "packages/core/src/agent/**"
  - "packages/cli/src/mcp/**"
  - "skills/**"
  - "docs/mcp.md"
  - "apps/editor/src/agent-controller.ts"
---

# AI agents: the MCP server and its skill

`skills/ufsm-modeling/` (`SKILL.md`: the workflow and the commands; `style-guide.md`: how a diagram should read) is
what an agent reads before it draws: `ufsm mcp` serves both files as `skill_reference` and as resources. An agent
only uses what the skill tells it about, so a feature that is not in the skill does not exist for it.

## Keep the skill current (Jonas, 2026-12-02)

Part of every change, not a later task. Before calling a task done, ask whether an agent drawing a machine would act
differently because of it, and update the skill in the same change when:

- a command in `packages/core/src/agent/commands.ts` is added or removed, or gets a parameter, a new meaning or a new
  reply (`SKILL.md` › Commands; an example when the use is not obvious);
- a tool is added or changed in `agent/tools.ts` (`SKILL.md` › Workflow, where it is used);
- the format or the semantics gain something a modeller chooses (a pseudo-state kind, a timer form, an arrangement
  of regions): the skill says when to use it, not only that it exists;
- a design rule or readability rule is added, removed or renamed (`style-guide.md` › Check your work: the finding
  and what to do about it);
- the automatic layout or the routing changes what it does or leaves undone (`style-guide.md` › Fixing a layout,
  Polishing);
- a default changes (sizes, gaps, paper, grid: `style-guide.md` › Units).

Nothing to do for what an agent cannot reach or choose: editor-only features (menus, keys, print, themes), backends,
internal refactoring. Say in the summary to Jonas that the skill was checked, and what changed in it or why nothing did.

## How to write it

- The skill is instructions for a model with no other knowledge of uFSM: say what to do and when, with the command
  as it is typed. A sentence that is no longer true is worse than a missing one: fix rule numbers and cross-references
  ("rule 8", "see Fixing a layout") when a section moves.
- Keep it short. A new feature replaces or extends the sentence it belongs to; it does not get a paragraph of its own
  unless an agent would get it wrong without one. `find_commands` already lists every parameter.
- A rule of thumb that is a guess (not measured on real machines) is said to Jonas as such.
- `docs/mcp.md` is for people (setup, the tools, what the editor shows); change it when a tool or the editor's side
  changes.

## Check it

Run every example in the skill, and every command form it newly mentions, on the headless host before reporting; the
replies must be free of errors and say what the skill claims:

```ts
// a scratch file under packages/cli/test/ (deleted after), run with `npx tsx <file>`
import { callTool } from "@ufsm/core/agent";
import { HeadlessHost } from "../src/mcp/headless";
const host = new HeadlessHost();
host.newMachine("m");
const r = await callTool(host, "batch", { commands: [/* the example */] });
// then "call_command" {id, params}, "inspect_machine" {}, "simulate" {events: [...]}
```

`packages/cli/test/mcp.test.ts` checks that both files are served; nothing checks their contents.
