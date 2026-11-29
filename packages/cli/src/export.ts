// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Jonas Blixt <jonas@blxt.se>

/**
 * `ufsm export <model> [-o file.svg|file.png] [--sheet n] [--frame] [--width px]`: one sheet drawn as the editor's
 * File › Export SVG draws it, as SVG or (by the output's extension) PNG. Without -o, `<model>.svg` (`-sheet<n>` for a
 * sheet other than the first) in the current folder.
 */
import { readFileSync, writeFileSync } from "node:fs";
import { basename, resolve } from "node:path";
import { parseArgs } from "node:util";
import { indexV1, loadModel } from "@ufsm/core";
import { screenshotSheet } from "@ufsm/core/agent";
import { sheetInfo } from "@ufsm/core/diagram";
import { svgFileName } from "@ufsm/editor/drawing";
import { machineSvg, rasterize } from "./render/index";

export async function runExport(argv: string[]): Promise<number> {
  const { values, positionals } = parseArgs({
    args: argv,
    allowPositionals: true,
    options: {
      output: { type: "string", short: "o" },
      sheet: { type: "string" },
      frame: { type: "boolean" },
      width: { type: "string" },
    },
  });
  const [file] = positionals;
  if (!file) {
    console.error("usage: ufsm export <model.ufsm> [-o file.svg|file.png] [--sheet n] [--frame] [--width px]");
    return 1;
  }
  const cwd = process.env["INIT_CWD"] ?? process.cwd();
  const { doc } = loadModel(readFileSync(resolve(cwd, file), "utf8"));
  const sheet = values.sheet === undefined ? undefined : Number(values.sheet);
  if (sheet !== undefined && !(Number.isInteger(sheet) && sheet > 0))
    throw new Error(`--sheet: not a sheet number: ${values.sheet}`);
  const width = values.width === undefined ? 1600 : Number(values.width);
  if (!(Number.isInteger(width) && width >= 50 && width <= 20000))
    throw new Error(`--width: 50 to 20000 pixels, got ${values.width}`);
  const index = indexV1(doc);
  const number = sheetInfo(index, screenshotSheet(index, sheet === undefined ? {} : { sheet })).number;
  const out = resolve(cwd, values.output ?? svgFileName(basename(file), number));
  const svg = machineSvg(doc, {
    ...(sheet !== undefined ? { sheet } : {}),
    frame: values.frame === true,
    fileName: basename(file),
  });
  if (/\.png$/i.test(out)) writeFileSync(out, await rasterize(svg, width));
  else if (/\.svg$/i.test(out)) writeFileSync(out, svg);
  else throw new Error(`-o: the file must end in .svg or .png: ${out}`);
  console.log(`wrote ${out}`);
  return 0;
}
