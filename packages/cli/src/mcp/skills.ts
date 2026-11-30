// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Jonas Blixt <jonas@blxt.se>

/**
 * The skills shipped in the repository's `skills/` folder (Agent Skills: a folder with SKILL.md and reference files),
 * served by `ufsm mcp` so an agent without file access can read them: the skill_reference tool and
 * `ufsm://skill/<skill>/<file>` resources. Only Markdown files directly in a skill's folder are served.
 */
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import type { ToolDef, ToolResult } from "@ufsm/core/agent";

export const SKILLS_DIR = fileURLToPath(new URL("../../../../skills/", import.meta.url));
export const DEFAULT_SKILL = "ufsm-modeling";

const SKILL_NAME = /^[a-z0-9-]+$/;
const FILE_NAME = /^[A-Za-z0-9_.-]+\.md$/;

export function skills(): string[] {
  if (!existsSync(SKILLS_DIR)) return [];
  return readdirSync(SKILLS_DIR, { withFileTypes: true })
    .filter((d) => d.isDirectory() && SKILL_NAME.test(d.name) && existsSync(join(SKILLS_DIR, d.name, "SKILL.md")))
    .map((d) => d.name)
    .sort();
}

export function skillFiles(skill: string): string[] {
  if (!skills().includes(skill)) return [];
  return readdirSync(join(SKILLS_DIR, skill))
    .filter((f) => FILE_NAME.test(f))
    .sort((a, b) => Number(b === "SKILL.md") - Number(a === "SKILL.md") || a.localeCompare(b));
}

function read(skill: string, file: string): string | undefined {
  if (!SKILL_NAME.test(skill) || !FILE_NAME.test(file) || !skillFiles(skill).includes(file)) return undefined;
  return readFileSync(join(SKILLS_DIR, skill, file), "utf8");
}

export const SKILL_TOOL: ToolDef = {
  name: "skill_reference",
  description:
    "Read uFSM's bundled guides: the modelling workflow (SKILL.md, the default) and the style guide for readable diagrams (style-guide.md). Read both before building or restyling a machine.",
  // plain JSON Schema: the CLI does not depend on TypeBox itself
  inputSchema: {
    type: "object",
    properties: {
      skill: { type: "string", description: `default ${DEFAULT_SKILL}` },
      file: { type: "string", description: "default SKILL.md" },
    },
    additionalProperties: false,
  } as unknown as ToolDef["inputSchema"],
  annotations: { title: "Skill reference", readOnlyHint: true },
};

export function skillReference(args: Record<string, unknown>): ToolResult {
  const skill = typeof args["skill"] === "string" ? args["skill"] : DEFAULT_SKILL;
  const file = typeof args["file"] === "string" ? args["file"] : "SKILL.md";
  const text = read(skill, file);
  if (text === undefined) {
    const known = skills().map((s) => `${s}: ${skillFiles(s).join(", ")}`);
    return {
      content: [
        { type: "text", text: `no file '${file}' in skill '${skill}'. Available: ${known.join("; ") || "none"}` },
      ],
      isError: true,
    };
  }
  return { content: [{ type: "text", text }] };
}

export function listSkillResources(): { uri: string; name: string; mimeType: string }[] {
  return skills().flatMap((s) =>
    skillFiles(s).map((f) => ({ uri: `ufsm://skill/${s}/${f}`, name: `${s}/${f}`, mimeType: "text/markdown" })),
  );
}

export function readSkillResource(uri: string): { uri: string; mimeType: string; text: string } | undefined {
  const m = /^ufsm:\/\/skill\/([^/]+)\/([^/]+)$/.exec(uri);
  const text = m ? read(m[1]!, m[2]!) : undefined;
  return text === undefined ? undefined : { uri, mimeType: "text/markdown", text };
}
