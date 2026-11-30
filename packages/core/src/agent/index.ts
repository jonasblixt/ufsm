// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Jonas Blixt <jonas@blxt.se>

/**
 * @ufsm/core/agent: what an AI agent drives a machine with, shared by `ufsm mcp` (headless) and the editor (live):
 * the edit commands, the tool definitions and callTool over an AgentHost, the outline an agent reads.
 */
export * from "./refs";
export * from "./place";
export * from "./commands";
export * from "./describe";
export * from "./simulate";
export * from "./tools";
export * from "./compare";
