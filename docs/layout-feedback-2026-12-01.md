# Layout feedback: what a person changed after `layout.region` (2026-12-01)

A controller machine (29 vertices, 48 transitions; four orthogonal regions, the first with nine states and two nested
composites, the other three small) was laid out with `layout.region {}` on A2. It fit, so the reply suggested nothing.
A person then touched it up by hand: `compare` reports 0 model changes and 50 drawing changes. `drawingMetrics`, before
and after:

| | After `layout.region` | After the person |
|---|---|---|
| Straight lines (of 48) | 23 | 31 |
| Jogs | 14 | 3 |
| Corners | 49 | 27 |
| Crossings | 17 | 14 |
| Line length | 25,490 | 28,690 |
| Readability warnings | 19 | 1 |

A second machine (69 transitions, three sheets) got only small changes: three labels moved off a composite's border,
one composite grown 80 units to make room for a label, one jog set.

The lessons for whoever draws by hand are in the style guide (`skills/ufsm-modeling/style-guide.md`, rule 7 and
*Polishing*). Two of the changes had no agent command and now do: a band's height (`region.set {"height": ...}`)
and moving a note (`vertex.move` with its id). What follows is what the layout could do itself, in order of effect.

## 1. Put a dense region on a sheet of its own, also when everything fits

The person's first change was `region.set {"region": ".../Control", "own_sheet": true}`: the region with about 35 of
the 48 lines got a sheet of its own, the three small regions stayed on the first sheet with room to spare. Everything
else followed from that space.

Today the layout never changes the sheets. It suggests an own sheet only when a sheet does not fit, and then for the
widest composite, not the densest. Rule 7 asks for an own sheet for a region above about seven states, or with deeper
nesting, whether it fits or not.

Proposal: `layout.region` puts a composite's region on its own sheet when it is dense, by default or with an option
(`sheets: "auto"`): more than about seven states, or nested composites, or most of the parent's lines. It prefers that
to a bigger paper. Its reply says which regions it moved, as it says today which rows it folded. A region the person
brought back inline (`own_sheet: false`) stays inline: the choice is theirs from then on.

## 2. Share out spare height among orthogonal regions

With the dense region gone, the person made the remaining bands taller (one from 280 to 470, another from 180 to 350)
and spread their states. The layout packs bands at their minimum height even when the sheet has room. It could give the
spare height to the bands, in proportion to their contents, and space their rows to match.

## 3. Size a hub state to the lines that meet it

The person made a state that eleven lines meet go from 200 to 490 tall, and another with seven lines from 240 to 550,
so that every line meets a side at a height of its own and runs straight. *Polishing* says this already ("a state twice
as tall to catch a line reads better than a jog"); the layout doesn't do it. It could size each side to the lines that
meet it, about 40 units per line with its label, and give each line its own height on that side, lined up with the
other end where it can.

## 4. Put a composite's there-and-back children level with the state they return to

Idle went to Opening and back and to Closing and back, Opening and Closing being the children of a composite. The
person put the composite right of Idle, with its children level with Idle, so that the four lines are straight and run
two by two, each label above its own line. Rule 16 asks for this between two states; the layout could apply it through a
composite's border.

## 5. Keep labels off borders

Labels were moved to just outside their source, never across a border. On the second machine the only changes were
labels moved off a composite's border (`label-across-border`) and a composite grown to take one. The layout could treat
a state's border as an obstacle when it places a label, or grow the composite as the person did.

## 6. Run a composite's outcomes along one lane

Two lines from one composite to the same error state (a time-out and invalid inputs) were taken out of the composite's
bottom and run together along a lane below the row. The layout ran them across the region.

## 7. Move notes off states

A note was left over a state. The person moved it clear of the region's contents. The layout could move notes, or
avoid placing states under them.
