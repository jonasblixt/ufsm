// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Jonas Blixt <jonas@blxt.se>

/**
 * Drawing a sheet without the editor: the editor's own renderer (@ufsm/editor/drawing, the File › Export SVG drawing in
 * the light colors of the theme the user picked in the editor, from its settings.json) gives SVG, and resvg (WebAssembly, MPL-2.0) rasterizes it to PNG for `ufsm export` and the
 * headless `screenshot` of `ufsm mcp`. resvg sees no system fonts, and a headless machine may have none, so the fonts
 * ship with uFSM: DejaVu Sans and DejaVu Sans Mono (the dejavu-fonts-ttf package, Bitstream Vera licence). Text is
 * measured with the same fonts, so labels fit what is drawn.
 */
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { join } from "node:path";
import { indexV1, type UfsmDocument } from "@ufsm/core";
import { screenshotSheet, type ScreenshotOptions } from "@ufsm/core/agent";
import {
  DEFAULT_THEME,
  exportTheme,
  parseSettings,
  sheetSvg,
  type SvgMeasure,
  type ThemeSetting,
} from "@ufsm/editor/drawing";
import { initWasm, Resvg } from "@resvg/resvg-wasm";
import { readFontMetrics, textWidth, type FontMetrics } from "./font-metrics";
import { editorConfigDir } from "../mcp/bridge";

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

/**
 * The color theme the editor uses (settings.json in its config folder, `UFSM_CONFIG_DIR` overrides it), so a picture
 * drawn here looks like the user's File › Export SVG. The default theme when there is no settings file or it cannot be
 * read; parseSettings turns a broken file or theme into defaults.
 */
export function userTheme(env: NodeJS.ProcessEnv = process.env): ThemeSetting {
  let text: string | undefined;
  try {
    text = readFileSync(join(editorConfigDir(env), "settings.json"), "utf8");
  } catch {
    return DEFAULT_THEME;
  }
  return parseSettings(text).settings.theme;
}

/** One sheet of a machine as SVG, as File › Export SVG draws it: in the user's theme unless `theme` is given. */
export function machineSvg(
  doc: UfsmDocument,
  opts: ScreenshotOptions & { fileName?: string; theme?: ThemeSetting } = {},
): string {
  const index = indexV1(doc);
  return sheetSvg(index, screenshotSheet(index, opts), {
    frame: opts.frame === true,
    theme: exportTheme(opts.theme ?? userTheme()),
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
  let image: ReturnType<typeof r.render> | undefined;
  try {
    image = r.render();
    return image.asPng();
  } finally {
    // freeing after a failed render can throw too; the render's own error is the one to report
    try {
      image?.free();
      r.free();
    } catch {
      /* the wasm objects are dropped either way */
    }
  }
}

/** A sheet as a PNG screenshot for an agent (base64), in the user's theme unless `theme` is given. */
export async function machinePng(
  doc: UfsmDocument,
  opts: ScreenshotOptions & { fileName?: string; theme?: ThemeSetting },
): Promise<{ data: string; mimeType: "image/png" }> {
  const png = await rasterize(machineSvg(doc, opts), opts.width ?? 1600);
  return { data: Buffer.from(png).toString("base64"), mimeType: "image/png" };
}
