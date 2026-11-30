// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Jonas Blixt <jonas@blxt.se>

/** Settings › Agents in settings.json: off unless set, written only when on. The tool calls are in the browser check. */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { defaultSettings, parseSettings, serializeSettings } from "../src/settings";

describe("settings.json agents", () => {
  it("is off by default and left out while off", () => {
    assert.equal(defaultSettings().agents, false);
    assert.doesNotMatch(serializeSettings(defaultSettings()), /agents/);
  });

  it("is read and written when on", () => {
    const on = parseSettings('{"theme": {"name": "gruvbox", "appearance": "dark"}, "agents": true}');
    assert.deepEqual(on.problems, []);
    assert.equal(on.settings.agents, true);
    assert.match(serializeSettings(on.settings), /"agents": true/);
    assert.equal(parseSettings(serializeSettings(on.settings)).settings.agents, true);
  });

  it("anything but a boolean is a problem, and off", () => {
    const bad = parseSettings('{"agents": "yes"}');
    assert.equal(bad.settings.agents, false);
    assert.match(bad.problems.join(), /agents must be true or false/);
    assert.equal("agents" in bad.settings.other, false, "not kept as an unknown key");
  });
});
