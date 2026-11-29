// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Jonas Blixt <jonas@blxt.se>

/**
 * Advance widths and vertical metrics read from a TrueType font, so text is measured with the font it is drawn in
 * (the renderer lays out labels by their width). Only what that needs: `head` (units per em), `hhea` (ascender,
 * descender, number of metrics), `hmtx` (advances) and a Unicode `cmap` subtable of format 4 (the Basic Multilingual
 * Plane). Kerning is ignored, as a canvas's measureText does for these fonts at these sizes near enough.
 */

export interface FontMetrics {
  unitsPerEm: number;
  ascender: number;
  descender: number;
  /** Advance of a character in font units; the font's default glyph for one it lacks. */
  advance(codePoint: number): number;
}

export function readFontMetrics(bytes: Uint8Array): FontMetrics {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const tables = new Map<string, number>();
  const numTables = view.getUint16(4);
  for (let i = 0; i < numTables; i++) {
    const rec = 12 + 16 * i;
    const tag = String.fromCharCode(...bytes.subarray(rec, rec + 4));
    tables.set(tag, view.getUint32(rec + 8));
  }
  const table = (tag: string): number => {
    const at = tables.get(tag);
    if (at === undefined) throw new Error(`not a TrueType font with a '${tag}' table`);
    return at;
  };
  const head = table("head"),
    hhea = table("hhea"),
    hmtx = table("hmtx"),
    cmap = table("cmap");
  const unitsPerEm = view.getUint16(head + 18);
  const ascender = view.getInt16(hhea + 4);
  const descender = view.getInt16(hhea + 6);
  const metrics = view.getUint16(hhea + 34);
  const advanceOf = (glyph: number): number => view.getUint16(hmtx + 4 * Math.min(glyph, metrics - 1));

  // the Unicode BMP subtable: (3, 1) Windows, or (0, x) Unicode, of format 4
  let sub: number | undefined;
  const n = view.getUint16(cmap + 2);
  for (let i = 0; i < n; i++) {
    const platform = view.getUint16(cmap + 4 + 8 * i);
    const encoding = view.getUint16(cmap + 6 + 8 * i);
    const at = cmap + view.getUint32(cmap + 8 + 8 * i);
    if (view.getUint16(at) === 4 && ((platform === 3 && encoding === 1) || platform === 0)) {
      sub = at;
      if (platform === 3) break;
    }
  }
  if (sub === undefined) throw new Error("the font has no Unicode cmap of format 4");
  const segX2 = view.getUint16(sub + 6);
  const ends = sub + 14,
    starts = ends + segX2 + 2,
    deltas = starts + segX2,
    ranges = deltas + segX2;
  const glyphOf = (c: number): number => {
    for (let s = 0; s < segX2; s += 2) {
      if (view.getUint16(ends + s) < c) continue;
      const start = view.getUint16(starts + s);
      if (start > c) return 0;
      const delta = view.getInt16(deltas + s);
      const range = view.getUint16(ranges + s);
      if (range === 0) return (c + delta) & 0xffff;
      const g = view.getUint16(ranges + s + range + 2 * (c - start));
      return g === 0 ? 0 : (g + delta) & 0xffff;
    }
    return 0;
  };
  const cache = new Map<number, number>();
  return {
    unitsPerEm,
    ascender,
    descender,
    advance: (c) => {
      let a = cache.get(c);
      if (a === undefined) {
        a = advanceOf(c > 0xffff ? 0 : glyphOf(c));
        cache.set(c, a);
      }
      return a;
    },
  };
}

/** Width of `text` at `size` px. */
export function textWidth(m: FontMetrics, text: string, size: number): number {
  let units = 0;
  for (const ch of text) units += m.advance(ch.codePointAt(0)!);
  return (units * size) / m.unitsPerEm;
}
