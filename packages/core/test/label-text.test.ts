// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Jonas Blixt <jonas@blxt.se>

import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { checkV1, indexV1 } from "../src";
import { newDocument } from "../src/edit";
import { runSteps } from "../src/agent";
import { layoutTransitionLabel, transitionLabelItems } from "../src/diagram";

/** A transition with a trigger, two guards and two actions. */
function labelled() {
  const doc = newDocument("l");
  runSteps(doc, [
    { command: "state.add", params: { name: "A" } },
    { command: "state.add", params: { name: "B", right_of: "A", gap: 300 } },
    {
      command: "transition.add",
      params: { from: "A", to: "B", on: "eGo", guard: ["ready", "!busy"], do: ["start", "emit:sGo"] },
    },
  ]);
  const index = indexV1(doc);
  return { doc, index, t: index.transitions.get("t1")! };
}

describe("transition label text", () => {
  it("items carry no spaces at their ends; a line puts one space between them", () => {
    const { doc, index, t } = labelled();
    assert.deepEqual(
      checkV1(doc).filter((d) => d.severity === "error"),
      [],
    );
    const items = transitionLabelItems(index, t);
    assert.deepEqual(items, ["eGo", "[ready(),", "!busy()]", "/ start(),", "^sGo"]);
    // on one line the label reads as the text form, single spaced
    const one = layoutTransitionLabel(index, t, { x: 0, y: 0, w: 1000 }, (s) => s.length * 7);
    assert.deepEqual(
      one.items.map((i) => i.x),
      [0, 28, 98, 161, 238],
    );
    let text = "";
    for (const i of one.items) text = text.padEnd(i.x / 7, " ") + i.text;
    assert.equal(text, "eGo [ready(), !busy()] / start(), ^sGo");
    assert.equal(one.box.w, text.length * 7);
  });

  it("a wrapped line starts at the label's left edge and counts the item that starts it", () => {
    const { index, t } = labelled();
    // 22 cells wide: "eGo [ready()," fits (13), "!busy()]" wraps, "/ start()," joins it (19), "^sGo" wraps
    const wrapped = layoutTransitionLabel(index, t, { x: 0, y: 0, w: 22 * 7 }, (s) => s.length * 7);
    assert.deepEqual(
      wrapped.items.map((i) => [i.x / 7, (i.y - wrapped.items[0]!.y) / 20]),
      [
        [0, 0],
        [4, 0],
        [0, 1],
        [9, 1],
        [0, 2],
      ],
    );
  });
});
