// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Jonas Blixt <jonas@blxt.se>

/** Drawing without the editor: the bundled fonts' metrics, SVG and PNG, `ufsm export`, the headless screenshot. */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { loadModel } from "@ufsm/core";
import { callTool } from "@ufsm/core/agent";
import { readFontMetrics, textWidth } from "../src/render/font-metrics";
import { fontMeasure, machinePng, machineSvg, rasterize, userTheme } from "../src/render/index";
import { DEFAULT_THEME } from "@ufsm/editor/drawing";
import { runExport } from "../src/export";
import { HeadlessHost } from "../src/mcp/headless";

// never the user's own settings.json: every drawing here reads the editor's settings from this folder
const configDir = mkdtempSync(join(tmpdir(), "ufsm-config-"));
process.env["UFSM_CONFIG_DIR"] = configDir;

const repo = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "..");
const require = createRequire(import.meta.url);
const font = (f: string) => readFontMetrics(new Uint8Array(readFileSync(require.resolve(`dejavu-fonts-ttf/ttf/${f}`))));
const model = (p: string) => loadModel(readFileSync(join(repo, p), "utf8")).doc;

/** Width and height from a PNG's IHDR. */
function pngSize(png: Uint8Array): [number, number] {
  assert.deepEqual([...png.subarray(0, 8)], [137, 80, 78, 71, 13, 10, 26, 10], "a PNG signature");
  const v = new DataView(png.buffer, png.byteOffset);
  return [v.getUint32(16), v.getUint32(20)];
}

describe("font metrics", () => {
  it("read advances from the TrueType tables", () => {
    const sans = font("DejaVuSans.ttf");
    assert.equal(sans.unitsPerEm, 2048);
    assert.ok(sans.advance("W".codePointAt(0)!) > 2 * sans.advance("i".codePointAt(0)!), "proportional");
    // DejaVu Sans: 'a' is 1255 units, 'H' 1540 (from its hmtx)
    assert.equal(sans.advance("a".codePointAt(0)!), 1255);
    assert.equal(sans.advance("H".codePointAt(0)!), 1540);
    const mono = font("DejaVuSansMono.ttf");
    const w = (s: string) => textWidth(mono, s, 10);
    assert.equal(w("iiii"), w("WWWW"), "monospace");
    assert.ok(Math.abs(w("0") - 6.02) < 0.01, `0.602 em, got ${w("0")}`);
    assert.ok(sans.advance(0x2192) > 0, "the arrow the action block draws is in the font");
  });

  it("the measure tells the fonts apart", () => {
    const m = fontMeasure();
    assert.ok(m.width("bold 14px sans-serif", "State") > m.width("14px sans-serif", "State"));
    assert.equal(
      m.width('12px ui-monospace, "DejaVu Sans Mono", monospace', "abc"),
      3 * m.width("12px monospace", "x"),
    );
    assert.ok(Math.abs(m.middleToAlphabetic("20px sans-serif") - 20 * 0.346) < 0.05);
  });
});

describe("drawing headless", () => {
  it("draws a sheet as SVG and PNG, with the requested width", async () => {
    const doc = model("examples/dimmer.ufsm");
    const svg = machineSvg(doc);
    assert.match(svg, /^(<\?xml[^>]*>\s*)?<svg[^>]*xmlns="http:\/\/www.w3.org\/2000\/svg"/);
    for (const t of ["Off", "On", "10%", "eButton"]) assert.ok(svg.includes(`>${t}<`), t);
    const [w, h] = pngSize(await rasterize(svg, 640));
    const [, , vw, vh] = /viewBox="([^"]*)"/.exec(svg)![1]!.split(" ").map(Number);
    assert.equal(w, 640);
    assert.equal(h, Math.round((640 * vh!) / vw!), "the sheet's proportions");
  });

  it("picks the sheet by number or element, and refuses one that does not exist", () => {
    const doc = model("tests/models/canvas.ufsm");
    const second = machineSvg(doc, { sheet: 2 });
    assert.notEqual(second, machineSvg(doc, { sheet: 1 }));
    assert.throws(() => machineSvg(doc, { sheet: 99 }), /there is no sheet 99/);
  });

  it("ufsm export writes SVG or PNG by the extension", async () => {
    const dir = mkdtempSync(join(tmpdir(), "ufsm-export-"));
    const log = console.log;
    console.log = () => undefined;
    try {
      const model = join(repo, "examples", "dimmer.ufsm");
      assert.equal(await runExport([model, "-o", join(dir, "d.png"), "--width", "500", "--frame"]), 0);
      assert.equal(pngSize(new Uint8Array(readFileSync(join(dir, "d.png"))))[0], 500);
      assert.equal(await runExport([model, "-o", join(dir, "d.svg")]), 0);
      assert.match(
        readFileSync(join(dir, "d.svg"), "utf8"),
        /font-family="ui-monospace/,
        "the SVG keeps the editor's fonts",
      );
      await assert.rejects(runExport([model, "-o", join(dir, "d.gif")]), /\.svg or \.png/);
    } finally {
      console.log = log;
    }
  });

  it("draws in the theme of the editor's settings.json, the default one without it", () => {
    const doc = model("examples/dimmer.ufsm");
    const settings = join(configDir, "settings.json");
    const solarized = { name: "solarized", appearance: "system" as const, inputs: {} };
    const fills = (svg: string) => new Set(svg.match(/#[0-9a-f]{6}\b/gi));
    try {
      assert.deepEqual(userTheme(), DEFAULT_THEME, "no settings file");
      const plain = machineSvg(doc);
      assert.equal(plain, machineSvg(doc, { theme: DEFAULT_THEME }));
      assert.notDeepEqual(fills(machineSvg(doc, { theme: solarized })), fills(plain), "the themes differ");

      writeFileSync(settings, JSON.stringify({ theme: { name: "solarized", appearance: "dark" }, zoom: 125 }));
      assert.equal(userTheme().name, "solarized");
      assert.equal(
        machineSvg(doc),
        machineSvg(doc, { theme: solarized }),
        "the export colors: light, whatever the appearance",
      );
      assert.equal(userTheme({ UFSM_CONFIG_DIR: join(configDir, "nope") }), DEFAULT_THEME, "another folder");

      writeFileSync(settings, "{ not json");
      assert.deepEqual(userTheme(), DEFAULT_THEME, "a broken file");
      assert.equal(machineSvg(doc), plain);
      writeFileSync(settings, JSON.stringify({ theme: { name: "nope" } }));
      assert.equal(machineSvg(doc), plain, "an unknown theme draws in the fallback");
    } finally {
      rmSync(settings, { force: true });
    }
  });

  it("gives the headless MCP session a screenshot", async () => {
    const host = new HeadlessHost();
    host.render = (doc, opts) => machinePng(doc, opts);
    host.newMachine("lamp");
    await callTool(host, "batch", {
      commands: [
        { command: "pseudo.add", params: { kind: "initial" } },
        { command: "state.add", params: { name: "Off", right_of: "$0" } },
        { command: "transition.add", params: { from: "$0", to: "Off" } },
      ],
    });
    const r = await callTool(host, "screenshot", { width: 400 });
    assert.equal(r.isError, undefined);
    const img = r.content[0] as { type: string; data: string; mimeType: string };
    assert.equal(img.type, "image");
    assert.equal(img.mimeType, "image/png");
    assert.equal(pngSize(new Uint8Array(Buffer.from(img.data, "base64")))[0], 400);
  });
});
