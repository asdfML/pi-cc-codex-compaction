import assert from "node:assert/strict";
import test from "node:test";
import { resolveStrategy } from "../src/strategy.ts";

test("provider wildcard covers new models; exact key overrides it", () => {
  const map = { "openai-codex/*": "codex", "openai-codex/codex-auto-review": "pi", "claude-bridge/*": "claude" };
  assert.equal(resolveStrategy(map, "openai-codex", "gpt-7"), "codex");
  assert.equal(resolveStrategy(map, "openai-codex", "codex-auto-review"), undefined);
  assert.equal(resolveStrategy(map, "claude-bridge", "claude-opus-5-5"), "claude");
  assert.equal(resolveStrategy(map, "anthropic", "claude-opus-5-5"), undefined);
});
