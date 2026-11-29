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
   x), in the order they are visited, 100 units apart. `right_of` and `below` do this.
3. **The initial state comes first**, top-left of its region, with its target right of or below it.
4. **Exceptions branch to one side.** Error and timeout states go below the main line (or to the right of a
   column), and transitions back to an earlier state run along the other side. Once forward transitions are on one
   side and backward ones on the other, lines do not cross.
5. **Final states end the line**: right of (or below) the last state of the happy path.

## Structure

6. **Use hierarchy to remove transitions.** When several states react to the same event in the same way (a power-off,
   a reset, an error), put them in a composite state and draw that transition once, from the composite. Fewer lines
   say more.
7. **Keep a region small.** Up to about seven states per region reads well. A bigger region or deeper nesting goes on
   its own sheet: `region.set {"region": "...", "own_sheet": true}`. Its state then shows a marker and the contents get a
   sheet of their own.
8. **Orthogonal regions are stacked top to bottom.** Each has its own initial state and a name saying what it does
   (`Motor`, `Display`).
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

14. **Prefer S routes** (the default). They route themselves, and their ends attach automatically. Use
    `transition.layout {"reset_label": true}` after moving states, so the label goes back next to its line.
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

Take a `screenshot` of every sheet and look at it the way a reviewer would:

- Can you follow the happy path in one sweep, left to right or top to bottom?
- Does any line cross another line, or run through a state?
- Does any label sit on a line it doesn't belong to, or on another label?
- Is anything clipped, outside the frame, or on the title block?
- Is any region so dense it needs its own sheet?

Fix what you find, then look again.
