# uFSM diagram style guide

A state machine diagram is read like a page of text: someone follows the normal flow first, then the exceptions.
These rules make that easy. They come from the conventions of statecharts drawn by hand (UML, Harel). Where uFSM has
a feature for one, that feature is named.

## Units

The sheet is laid out on a 10-unit grid, x to the right and y down, from the top-left corner of the drawing area. A
new state is 160×80 and grows for a long name or for its entry and exit lines. An A4 sheet's drawing area is about
1580×1090 units, A3 2280×1580. The title block takes the bottom-right 600×190 of every sheet.

## Flow

1. **One direction of flow per region.** The happy path runs left to right (or top to bottom when it is a long
   chain). Pick one direction for each region and keep it. Readers expect time to move right or down.
2. **The happy path is a straight line.** Put its states in a row (same centre height) or a column (same centre
   x), in the order they are visited, 100 units apart. `layout.region` does this.
3. **The initial state comes first**, top-left of its region, with its target right of or below it.
4. **Exceptions branch to one side.** Error and timeout states go below the main line (or to the right of a
   column), and transitions back to an earlier state run along the other side. Once forward transitions are on one
   side and backward ones on the other, lines do not cross.
5. **Final states end the line**: right of (or below) the last state of the happy path.

## Structure

6. **Use hierarchy to remove transitions.** When several states react to the same event in the same way (a power-off,
   a reset, an error), put them in a composite state and draw that transition once, from the composite. Fewer lines
   say more. The same goes for the other end: a transition into a composite state enters its region through the
   region's initial or history state, so target the composite, not that pseudo state. Several lines into one history
   state crowd it; to the composite they spread along its border and read as "back into it". A transition from the
   composite to itself re-enters it the same way (it exits first, so history is recorded). Target a state inside only
   when the entry must skip the default, such as a fresh start that must not resume through history.
7. **Keep a region small.** Up to about seven states per region reads well. A bigger region or deeper nesting goes on
   its own sheet: `region.set {"region": "...", "own_sheet": true}`. Its state then shows a marker and the contents get a
   sheet of their own. Do this before the layout, and also when everything would fit on one sheet: a region that
   holds most of the machine's lines reads better on a sheet of its own, and the regions left behind get room to
   spread.
8. **Orthogonal regions are stacked top to bottom, or stand side by side.** Each has its own initial state and a name
   saying what it does (`Motor`, `Display`). Stack regions whose flow runs left to right as a long row: each gets
   the state's whole width. Put small regions (two or three states) and regions that flow top to bottom side by
   side (`region.add` with `"side": "right"`), so the state does not grow taller than the sheet; a mix works too,
   two small regions sharing a row above a long one (`"beside"`). Decide it when you add the regions: the layout
   keeps the arrangement it finds.
9. **Use an internal transition, not a self-transition,** for a reaction that should not exit and re-enter the state
   (counting, logging, restarting a timer).

## Spacing and size

10. **Leave room for labels.** 100 units between neighbours along the flow fits a short label. Use more (`gap`) for a
    long one. Rows of states are at least 80 units apart.
11. **Line up siblings.** States in one row share a centre height and states in one column share a centre x. Give
    states in a column the same width (`vertex.resize`).
12. **Composite states hug their contents** with about 40 units of margin. They grow by themselves when you add
    contents. Shrink one with `vertex.resize` when it has grown too large.
13. **Stay inside the frame and out of the title block.** The design rule check reports what sticks out
    (`outside-frame`, `title-block`). Move it, or choose a bigger paper (`machine.set {"paper": "A3"}`).

## Transitions and labels

14. **Prefer S routes** (the default). They route themselves, and their ends attach automatically, unless something
    pinned them: `layout.region` pins the ends of lines it runs around other states. After moving a state, put each
    line `vertex.move`'s reply names back to fully automatic (ends, jog and label):
    `transition.layout {"transition": "t4", "reset": true}`.
15. **Short labels.** A label shows `event [guard] / actions`. Two or three items read well. Move longer action lists
    into the target's entry actions, or into a well-named action.
16. **Two transitions between the same pair of states** (there and back) read best with the states side by side, so
    the two lines run in parallel and do not cross.
17. **No line through a state.** If a transition has to pass a state, move one of them, or route the transition along
    the region's edge.

## Names

18. **States** are short nouns or adjectives in title case: `Idle`, `Connecting`, `Door Open`.
19. **Events** start with `e` (`eButton`, `eTimeout`), **signals** with `s` (`sDone`). Name the occurrence, not the
    reaction.
20. **Actions** are verbs in snake_case: `lamp_on`, `start_retry_timer`. **Guards** are predicates: `is_ready`,
    `has_credit`.

## Check your work

The design rule check measures some of this for you: every batch reply lists new findings. They are warnings, never
errors, but a finished diagram has none of them:

Before `layout.region` most of these come from the provisional placement; read them after it.

| Finding | What to do |
|---|---|
| `outside-frame`: something past the sheet's edge | See "Fixing a layout" below. |
| `title-block`: something on the title block | Move it, or make the sheet roomier as for `outside-frame`. |
| `label-overlap`: two labels on top of each other | Move one of the states, so the two lines (and their labels) get apart. |
| `label-over-state`: a label running into a state, often its own target | Move the states further apart (`vertex.move`), or shorten the label (move actions into entry actions). |
| `route-jog`: a line that steps sideways a little | Line the two states up (same centre height, or same centre x). |
| `line-through-state`: a line drawn through a state that is not one of its ends | Move the state out of the way, or the ends so the line has a clear path; an S route goes straight between facing sides, so put the two states side by side with nothing between them. If the line loops around for no reason, its ends are pinned: reset it (rule 14). |
| `lines-overlap`: two lines drawn on top of each other for a stretch, so a reader cannot tell which goes where | Give them different ends: move one of the states, or reset a line whose ends are pinned (rule 14). Two lines between the same states run as parallel straight lines when the facing sides overlap enough. |
| `line-over-label`: a line running through another transition's label | Move a state so the line takes another way, or the label's transition so its label moves with it; a label placed by hand goes back next to its own line with `transition.layout {"transition": "...", "reset_label": true}`. |
| `label-across-border`: a label drawn across the border of a state around its transition, half inside and half outside | Make room for the label on one side: move the inner state away from the border, or lay the composite out again (`layout.region`); else shorten the label. |
| `line-along-border`: a line running along a state's border, or through a composite's name, for a stretch | Pin the line's ends so it crosses the border instead (`transition.layout` with `from`/`to` sides, see "Fixing a layout"), or move the state; a line out of a composite to a state beside it leaves the side facing that state. |
| `states-too-close`: two states less than 20 apart, or over each other | Move one of them (`vertex.move`); leave 100 along the flow. A composite that grew over a neighbour is fixed by `layout.region`. |
| `actions-clipped`: a state too small for its action lines | `state.fit {"state": "..."}`, or `layout.region`. |

The check does not see everything. Look on the screenshot for lines crossing each other (not reported: often
unavoidable), a line cutting straight across one line of a label's text, and a line that loops around its own source or
target.

## Fixing a layout

`layout.region` (the root by default, inner regions too) puts each region's states in columns along the flow from
the initial state, sizes states and composites, leaves room for every label (wrapping long ones) and routes the
lines; transitions back to an earlier state run in lanes beside the row. A side trip (`A -> B -> C` beside `A -> C`)
goes beside the line. It also fits the paper: regions are turned top to bottom or folded into two rows (out along one,
back along the other), choosing among the drawings that fit the one with the fewest readability findings; an error
state entered from a composite or from several states on the same event goes below the main line, not at its end.

Its reply says, per sheet, how big the drawing is against the paper's drawing area and whether it fits. When a sheet
still does not fit, the reply names what would: put the widest composite on its own sheet
(`region.set {"region": "Established", "own_sheet": true}`) or take a bigger paper (`machine.set {"paper": "A3"}`),
then run `layout.region {}` again. The layout never changes the paper or the sheets itself, so decide the sheets first
(rule 7): a dense region on its own sheet before the layout, even when the reply says the sheet fits. Nor does it
change how a state's regions are arranged (rule 8): a state too tall for the sheet because its regions are stacked
needs them side by side from the start, or one of them on its own sheet.

After the layout, fix what remains by hand. The layout pins some line ends (lanes, straight parallel lines); after
moving a state, `vertex.move`'s reply names the lines that kept pinned ends: `transition.layout {"transition": "t4",
"reset": true}` makes such a line automatic again. Positions are absolute on each sheet (`inspect_machine` gives
every box as `[x,y wxh]` and shows pinned ends); compute moves from those. Running `layout.region` again replaces
every position in the region, so make it the last automatic step before the hand fixes.

To draw one line by hand, pin its ends and place its movable segment: `transition.layout {"transition": "t9", "from":
{"side": "bottom"}, "to": {"side": "bottom", "offset": 40}, "jog": 1240}` leaves the source's bottom (at its middle),
enters the target's bottom 40 from its left end, and runs the segment between them at y 1240 (an x for a vertical
segment). Use it for a line out of a nested state that would otherwise run along its composite's border: take it out
below the composite, along the gap, and up into its target. A straight line or an L has no movable segment.

## Polishing

A person touching up a diagram after the layout makes it read clearly better. Measured on two machines: on a 26-state
one, straight lines went from 39 to 45 of 52 and corners from 23 to 11; on a 29-vertex one in four orthogonal regions,
straight lines from 23 to 31 of 48, jogs from 14 to 3, corners from 49 to 27 and readability warnings from 19 to 1.
This is what they did, in order of effect; work through it in this order. `inspect_machine` gives each sheet's line
counts under `sheets:`: straight lines should go up, jogs, bends and crossings down. Replay the trace when done.

1. **Sheets first.** The dense regions are on sheets of their own before the layout (rule 7). If a sheet still looks
   crowded after it, put the region with the most lines on its own sheet and run `layout.region {}` again: the rest
   follows from the room that gives.
2. **Spare room to orthogonal regions.** The layout packs bands at their minimum height. When the sheet has room,
   share it out among the bands, roughly by how many states and lines each holds:
   `region.set {"region": "Controller/Display", "height": 350}` (the state grows, the bands below move with their
   contents; `inspect_machine` shows each band as `band [x,y wxh]`). Regions side by side take `"width"` the same
   way. Then spread the band's states into the room.
3. **A hub as tall as its lines.** A state that many lines meet (an idle state, "nothing pending") needs about 40 units
   of side per line with its label, often two or three times its height: `vertex.resize {"vertex": "Idle", "h": 480}`.
   Then give each line a height of its own on that side, level with its other end, so it runs straight: move the other
   end level with it, or pin the end, `transition.layout {"transition": "t7", "to": {"side": "left", "offset": 60}}`
   (the offset counts from the side's top, or its left end).
4. **Straight lines by moving or stretching, not by routing.** A line that steps sideways between two states is made
   straight by moving one end level with the other (`vertex.move`), or by stretching the target a little so the line
   meets its side (`vertex.resize`): a state twice as tall to catch a line reads better than a jog. This holds across a
   composite's border too: line up the state inside with the state outside.
5. **There and back as two parallel lines.** A state left for a while and returned from (a back-off, a pause) stands
   beside the line it leaves from, its two lines straight and parallel; several such states side by side, the same
   size, rather than one under the other. When a state goes to each child of a composite and back (Idle to Opening and
   back, Idle to Closing and back), the composite stands beside the state with those children level with it: the
   four lines run straight, two by two, each label above its own line.
6. **Outcomes under their source.** A state that a line from inside a composite leads to (a result, an error, a retry)
   stands right under the state the line leaves, so the line drops straight; outcomes of one composite stand in a row
   in the order of their sources, so no lines cross. Several lines from one composite to the same state (a time-out
   and invalid input, both to an error) leave its bottom and run together along a lane below the row, rather than
   across the region: pin each `from` to the bottom, 40 apart, and give their jogs 20 apart with `transition.layout`,
   `{"transition": "t12", "from": {"side": "bottom", "offset": 60}, "to": {"side": "top"}, "jog": 620}`.
7. **A side trip across the flow.** A state on a detour (`A -> B -> C` beside `A -> C`) stands next to `A`, across the
   flow, and its line on to `C` runs parallel to `A -> C`.
8. **Siblings in a row share their size**, and states in a column their width.
9. **Labels next to their source, off every border.** A label half across a composite's border
   (`label-across-border`) goes just outside the line's source,
   `transition.layout {"transition": "t3", "label": {"x": 820, "y": 300}}`, or the composite grows to take it
   (`vertex.resize`).
10. **Notes out of the way.** `inspect_machine` lists notes and marks one drawn over a state (`over ...`): move it
    clear of the region's contents, `vertex.move {"vertex": "n1", "x": 40, "y": 900}`.

One thing a tidy-up must not change by accident: an internal transition draws no loop, but it is not the same as a
self-transition, because it runs no exit and entry actions. Keep the loop when those actions do the work (asking
again, restarting a timer).

## Looking at it

Take a `screenshot` of every sheet and look at it the way a reviewer would:

- Can you follow the happy path in one sweep, left to right or top to bottom?
- Does any line cross another line, or run through a state?
- Does any label sit on a line it doesn't belong to, or on another label?
- Is anything clipped, outside the frame, or on the title block?
- Is any region so dense it needs its own sheet?
- Does a state meet more lines than its sides have room for, so they bunch up or jog into it?
- Does a band or the sheet have room the drawing could use?
- Is a note over a state?

Fix what you find, then look again.
