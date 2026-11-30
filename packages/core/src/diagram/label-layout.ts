// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Jonas Blixt <jonas@blxt.se>

/** A transition label where it is drawn: the text layout of label-text.ts at the label's place on its route. */
import type { DocIndex } from "../model/doc-index";
import type { Transition } from "../format/model";
import { edgeGeometry, type Box } from "./geometry";
import { estimateLabelWidth, layoutTransitionLabel, type MeasureText } from "./label-text";

export * from "./label-text";

/** The text box of a transition's label (undefined when it has none). */
export function transitionLabelBox(
  index: DocIndex,
  t: Transition,
  measure: MeasureText = estimateLabelWidth,
): Box | undefined {
  const label = edgeGeometry(index, t.id)?.label;
  return label && layoutTransitionLabel(index, t, label, measure).box;
}
