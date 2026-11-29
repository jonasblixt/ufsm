// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Jonas Blixt <jonas@blxt.se>

/**
 * Drawing a sheet without the editor: the editor's own renderer (@ufsm/editor/drawing, the File › Export SVG drawing in
 * the theme's light colors) gives SVG, and resvg (WebAssembly, MPL-2.0) rasterizes it to PNG for `ufsm export` and the
 * headless `screenshot` of `ufsm mcp`. resvg sees no system fonts, and a headless machine may have none, so the fonts
 * ship with uFSM: DejaVu Sans and DejaVu Sans Mono (the dejavu-fonts-ttf package, Bitstream Vera licence). Text is
 * measured with the same fonts, so labels fit what is drawn.
 */
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { indexV1, type UfsmDocument } from "@ufsm/core";
import { screenshotSheet, type ScreenshotOptions } from "@ufsm/core/agent";
import { DEFAULT_THEME, exportTheme, sheetSvg, type SvgMeasure } from "@ufsm/editor/drawing";
import { initWasm, Resvg } from "@resvg/resvg-wasm";
import { readFontMetrics, textWidth, type FontMetrics } from "./font-metrics";

const require = createRequire(import.meta.url);

/** The font files, by what the renderer asks for. */
const FONT_FILES = {
  sans: "DejaVuSans.ttf",
  bold: "DejaVuSans-Bold.ttf",
  italic: "DejaVuSans-Oblique.ttf",
  boldItalic: "DejaVuSans-BoldOblique.ttf",
  mono: "DejaVuSansMono.ttf",
} as const;
type FontRole = keyof typeof FONT_FILES;

interface Fonts {
  buffers: Uint8Array[];
  metrics: Record<FontRole, FontMetrics>;
}

let fonts: Fonts | undefined;
function loadFonts(): Fonts {
  if (fonts) return fonts;
  const buffers = {} as Record<FontRole, Uint8Array>;
  const metrics = {} as Record<FontRole, FontMetrics>;
  for (const [role, file] of Object.entries(FONT_FILES) as [FontRole, string][]) {
    buffers[role] = new Uint8Array(readFileSync(require.resolve(`dejavu-fonts-ttf/ttf/${file}`)));
    metrics[role] = readFontMetrics(buffers[role]);
  }
  fonts = { buffers: Object.values(buffers), metrics };
  return fonts;
}

/** The font a CSS font shorthand (`[italic] [bold] <n>px <family>`) is drawn in here. */
function roleOf(font: string): { role: FontRole; size: number } {
  const size = Number(/(\d+(?:\.\d+)?)px/.exec(font)?.[1] ?? 12);
  if (/monospace/i.test(font)) return { role: "mono", size };
  const bold = /\bbold\b/.test(font),
    italic = /\bitalic\b/.test(font);
  return { role: bold && italic ? "boldItalic" : bold ? "bold" : italic ? "italic" : "sans", size };
}

/** Widths and baselines from the bundled fonts' own metrics. */
export function fontMeasure(): SvgMeasure {
  const { metrics } = loadFonts();
  return {
    width: (font, text) => {
      const { role, size } = roleOf(font);
      return textWidth(metrics[role], text, size);
    },
    // a canvas's middle baseline is halfway between the font's ascender and descender
    middleToAlphabetic: (font) => {
      const { role, size } = roleOf(font);
      const m = metrics[role];
      return ((m.ascender + m.descender) / 2 / m.unitsPerEm) * size;
    },
  };
}

/** One sheet of a machine as SVG, as File › Export SVG draws it. */
export function machineSvg(doc: UfsmDocument, opts: ScreenshotOptions & { fileName?: string } = {}): string {
  const index = indexV1(doc);
  return sheetSvg(index, screenshotSheet(index, opts), {
    frame: opts.frame === true,
    theme: exportTheme(DEFAULT_THEME),
    measure: fontMeasure(),
    ...(opts.fileName !== undefined ? { fileName: opts.fileName } : {}),
  });
}

let wasmReady: Promise<void> | undefined;

/**
 * Name the bundled fonts in every font-family: resvg (2.6) neither maps the generic `monospace` to its monospace family
 * nor falls back along a list, so the renderer's stack (`ui-monospace, ..., "DejaVu Sans Mono", monospace`) would be
 * drawn in the sans-serif font.
 */
function bundledFamilies(svg: string): string {
  return svg.replace(/font-family="([^"]*)"/g, (_, list: string) =>
    /monospace/i.test(list) ? 'font-family="DejaVu Sans Mono"' : 'font-family="DejaVu Sans"',
  );
}

/** SVG to PNG, `width` pixels wide. */
export async function rasterize(svg: string, width: number): Promise<Uint8Array> {
  wasmReady ??= initWasm(readFileSync(require.resolve("@resvg/resvg-wasm/index_bg.wasm")));
  await wasmReady;
  const r = new Resvg(bundledFamilies(svg), {
    fitTo: { mode: "width", value: Math.round(width) },
    font: {
      fontBuffers: loadFonts().buffers,
      defaultFontFamily: "DejaVu Sans",
      sansSerifFamily: "DejaVu Sans",
      monospaceFamily: "DejaVu Sans Mono",
    },
  });
  try {
    const image = r.render();
    try {
      return image.asPng();
    } finally {
      image.free();
    }
  } finally {
    r.free();
  }
}

/** A sheet as a PNG screenshot for an agent (base64). */
export async function machinePng(
  doc: UfsmDocument,
  opts: ScreenshotOptions,
): Promise<{ data: string; mimeType: "image/png" }> {
  const png = await rasterize(machineSvg(doc, opts), opts.width ?? 1600);
  return { data: Buffer.from(png).toString("base64"), mimeType: "image/png" };
}
