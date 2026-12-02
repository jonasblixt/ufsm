// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Jonas Blixt <jonas@blxt.se>

import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { loadModel, indexV1, type DocIndex } from "@ufsm/core";
import { sheets } from "@ufsm/core/diagram";
import { exportTheme, sheetSvg } from "../src/export-svg";
import { PRINT_PAPER, pageCss, printJob } from "../src/print";
import { DEFAULT_THEME } from "../src/settings";
import { C } from "../src/theme";

const repoRoot = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "..");
const indexOf = (rel: string): DocIndex => indexV1(loadModel(readFileSync(join(repoRoot, rel), "utf8")).doc);
const theme = exportTheme(DEFAULT_THEME);
const texts = (svg: string): string[] => [...svg.matchAll(/<text[^>]*>([^<]*)<\/text>/g)].map((m) => m[1]!);

describe("File › Print", () => {
  it("lays a machine out as one page per sheet, in sheet order, each the whole sheet of paper", () => {
    const index = indexOf("tests/models/canvas.ufsm");
    const all = sheets(index);
    assert.ok(all.length > 1, "canvas.ufsm has off-page regions");
    const job = printJob(index, { theme, fileName: "canvas.ufsm" });
    assert.equal(job.pages.length, all.length);
    job.pages.forEach((svg, i) => {
      const s = all[i]!;
      // the page is the sheet with its frame, as File › Export SVG draws it but for the paper's color
      assert.equal(
        svg,
        sheetSvg(index, s.region, { frame: true, theme, fileName: "canvas.ufsm", paper: PRINT_PAPER }),
        `sheet ${s.number}`,
      );
      assert.match(svg, new RegExp(`width="${job.width}pt" height="${job.height}pt"`));
      // the title block numbers the sheet and names the file
      assert.ok(texts(svg).includes("canvas.ufsm"), `sheet ${s.number} names the file`);
      assert.ok(
        texts(svg).some((t) => t.includes(`${s.number}`) && t.includes(`${all.length}`)),
        `sheet ${s.number} of ${all.length}: ${JSON.stringify(texts(svg).slice(-12))}`,
      );
    });
  });

  it("asks for the model's paper size without margins", () => {
    // dimmer.ufsm is drawn on A3: 420 x 297 mm
    const a3 = printJob(indexOf("examples/dimmer.ufsm"), { theme });
    assert.deepEqual([a3.width, a3.height], [1190, 842]);
    assert.equal(pageCss(a3), "@page { size: 1190pt 842pt; margin: 0; }");
    assert.equal(a3.pages.length, 1);
    assert.match(a3.pages[0]!, /viewBox="0 0 2380 1684"/);
  });

  it("prints on white paper and leaves the theme as it was", () => {
    const before = { ...C };
    const index = indexOf("examples/dimmer.ufsm");
    const page = printJob(index, { theme }).pages[0]!;
    assert.deepEqual({ ...C }, before);
    // the sheet of paper is the first thing drawn
    assert.match(page, new RegExp(`<rect x="0" y="0" width="2380" height="1684" fill="${PRINT_PAPER}"/>`));
    assert.ok(!page.includes(`fill="${theme.canvas.paper}"`), "nothing is filled with the theme's tinted paper");
    // the export keeps the theme's paper
    const exported = sheetSvg(index, sheets(index)[0]!.region, { frame: true, theme });
    assert.ok(exported.includes(`fill="${theme.canvas.paper}"`));
  });
});
