// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Jonas Blixt <jonas@blxt.se>

/**
 * File › Print: every sheet of a machine as one page each, the whole sheet of paper with its drawing frame and title
 * block, drawn as File › Export SVG draws it (export-svg.ts) but on white paper. The pages go into the window's
 * print root as images (style.css shows nothing else when printing) and the system's print dialog does the rest:
 * which pages, which printer, or a PDF. The page size asked for is the model's paper, so it prints 1:1 on that paper
 * and is scaled to fit another.
 */
import type { DocIndex } from "@ufsm/core";
import { PAPER_SIZES } from "@ufsm/core";
import { paperOf, sheets } from "@ufsm/core/diagram";
import { sheetSvg, type SvgExportOptions } from "./export-svg";

/**
 * Paper as a printer sees it: left blank. The one diagram color that is not the theme's (its light paper is tinted,
 * which would cost ink over the whole page).
 */
export const PRINT_PAPER = "#ffffff";

export interface PrintJob {
  /** Page size in pt (the model's paper, landscape). */
  width: number;
  height: number;
  /** One SVG document per sheet, in sheet order. */
  pages: string[];
}

/** The pages of a machine. */
export function printJob(index: DocIndex, opts: Pick<SvgExportOptions, "theme" | "fileName" | "measure">): PrintJob {
  const { w, h } = PAPER_SIZES[paperOf(index)];
  return {
    // 2 sheet units per pt, as the SVG export
    width: w / 2,
    height: h / 2,
    pages: sheets(index).map((s) => sheetSvg(index, s.region, { ...opts, frame: true, paper: PRINT_PAPER })),
  };
}

/** The page rule of a job: the model's paper, no margins (the sheet has its own). */
export function pageCss(job: PrintJob): string {
  return `@page { size: ${job.width}pt ${job.height}pt; margin: 0; }`;
}

/**
 * Put a job's pages into the print root, replacing what was there, and wait until they can be drawn. Each page is an
 * image, not inline SVG: the pages' clip path ids would clash in one document, and the window's styles stay out.
 * Returns what takes them out again.
 */
export async function mountPrintJob(root: HTMLElement, job: PrintJob): Promise<() => void> {
  const style = document.createElement("style");
  style.textContent = pageCss(job);
  const urls: string[] = [];
  const pages = job.pages.map((svg) => {
    const img = document.createElement("img");
    const url = URL.createObjectURL(new Blob([svg], { type: "image/svg+xml" }));
    urls.push(url);
    img.className = "print-page";
    img.alt = "";
    img.src = url;
    return img;
  });
  root.replaceChildren(style, ...pages);
  const unmount = (): void => {
    if (style.parentNode === root) root.replaceChildren();
    for (const u of urls.splice(0)) URL.revokeObjectURL(u);
  };
  try {
    await Promise.all(pages.map((p) => p.decode()));
  } catch (e) {
    unmount();
    throw e;
  }
  return unmount;
}
