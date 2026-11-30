// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Jonas Blixt <jonas@blxt.se>

/**
 * Layout of a transition's label: its text items (trigger, guards, actions, with the old editor's bracket and comma
 * rules) wrapped at the label's width, 20 units per line. The label's position (`edgeGeometry(...).label`, x/y/w) is
 * the top-left of an area whose first text line is drawn LABEL_FIRST_LINE below it; the text box starts LABEL_TOP below.
 *
 * Labels use a proportional font, so the width of a text is measured by the caller: the editor passes its canvas's
 * measureText (what it draws), everything without a canvas (the design rule check) takes `estimateLabelWidth`, a
 * fixed cell per character close to the editor's 14 px sans-serif.
 *
 * Text only: where a label goes is geometry.ts's (which uses this to keep wrapped default labels off their line);
 * label-layout.ts adds the box of a placed label.
 */
import type { DocIndex } from "../model/doc-index";
import { transitionLabelParts } from "../model/labels";
import type { Transition } from "../format/model";
import type { Box } from "./geometry";

/** Font size of label text, in diagram units. */
export const LABEL_FONT_SIZE = 14;
/** From the label position down to the baseline of the first line. */
export const LABEL_FIRST_LINE = 40;
/** From the label position down to the top of the text box. */
export const LABEL_TOP = 26;
/** Line pitch. */
export const LABEL_LINE_H = 20;
/** The least room a line must have left after an item (items are one space apart, measured in the label's font). */
export const LABEL_GAP = 10;
/** The cell estimateLabelWidth gives one character. */
export const LABEL_CHAR_W = 7;

/** Width of a text in diagram units, at LABEL_FONT_SIZE. */
export type MeasureText = (text: string) => number;

/** A width without a canvas: LABEL_CHAR_W per character. */
export const estimateLabelWidth: MeasureText = (text) => text.length * LABEL_CHAR_W;

export interface TransitionLabelLayout {
  /** Text items and where their baselines start. */
  items: { text: string; x: number; y: number }[];
  /** Where the text is drawn (from the top of the first line to the bottom of the last). */
  box: Box;
}

/**
 * The label's items, the places a line may wrap: the trigger, then the guards in brackets, then `/ ` and the actions,
 * a comma after every guard and action but the last (`eGo`, `[ready(),`, `armed()]`, `/ start(),`, `^sGo`). Items
 * carry no spaces at their ends: the layout puts one space between items on a line, none at the start of a line.
 */
export function transitionLabelItems(index: DocIndex, t: Transition): string[] {
  const p = transitionLabelParts(index, t);
  const items = p.trigger ? [p.trigger] : [];
  p.guards.forEach((txt, i) => items.push(`${i === 0 ? "[" : ""}${txt}${i === p.guards.length - 1 ? "]" : ","}`));
  p.actions.forEach((txt, i) => items.push(`${i === 0 ? "/ " : ""}${txt}${i === p.actions.length - 1 ? "" : ","}`));
  return items;
}

/**
 * Lay out a label at `at` (absolute position and wrap width): items one space apart, an item wraps when less than
 * LABEL_GAP would be left after it.
 */
export function layoutTransitionLabel(
  index: DocIndex,
  t: Transition,
  at: { x: number; y: number; w: number },
  measure: MeasureText = estimateLabelWidth,
): TransitionLabelLayout {
  const gap = measure(" ");
  let x = at.x;
  let line = 0;
  let space = at.w;
  let right = at.x;
  const items = transitionLabelItems(index, t).map((text, i) => {
    const w = measure(text);
    if (i > 0) {
      space -= w + gap;
      if (space < LABEL_GAP) {
        line++;
        space = at.w - w;
        x = at.x;
      }
    } else {
      space -= w;
    }
    const item = { text, x, y: at.y + LABEL_FIRST_LINE + LABEL_LINE_H * line };
    right = Math.max(right, x + w);
    x += w + gap;
    return item;
  });
  return {
    items,
    box: { x: at.x, y: at.y + LABEL_TOP, w: Math.max(right - at.x, LABEL_GAP), h: LABEL_LINE_H * line + LABEL_LINE_H },
  };
}
