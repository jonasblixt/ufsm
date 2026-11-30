// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Jonas Blixt <jonas@blxt.se>

/**
 * @ufsm/editor/drawing: how the editor draws a sheet, for use outside the webview (`ufsm export` and the headless
 * screenshot of `ufsm mcp`). It is the same renderer as the canvas and File › Export SVG, through the SVG recording
 * context, with no DOM, Tauri or Preact behind it (test/boundaries.test.ts in core checks what it reaches). Text is
 * measured by the caller's SvgMeasure: the CLI measures the fonts it rasterizes with. parseSettings reads the user's
 * settings.json, so the CLI draws in the theme the editor uses.
 */
export { exportBox, exportTheme, sheetSvg, svgFileName, type SvgExportOptions } from "./export-svg";
export { estimatedMeasure, type SvgMeasure } from "./svg";
export { DEFAULT_THEME, parseSettings, type ThemeSetting } from "./settings";
