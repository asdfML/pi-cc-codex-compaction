import assert from "node:assert/strict";
import test from "node:test";
import { planClaudeCleanup, CLEANUP_MARKER } from "../src/claude-cleanup.ts";
import type { CleanupInput } from "../src/claude-cleanup.ts";

function fixture(): CleanupInput {
  const message = (id: string, value: object) => ({ type: "message", id, parentId: null, timestamp: "2026-10-16T00:00:00Z", message: value });
  const branch = [
    message("call", { role: "assistant", stopReason: "toolUse", content: [{ type: "toolCall", id: "tool", name: "read", arguments: { path: "ordinary.txt" } }] }),
    message("result", { role: "toolResult", toolCallId: "tool", toolName: "read", isError: false, content: [{ type: "text", text: "public sample ".repeat(20_000) }] }),
    message("observed", { role: "assistant", stopReason: "stop", content: [] }),
    message("current", { role: "assistant", stopReason: "stop", content: [] }),
  ] as CleanupInput["branch"];
  return { branch, projected: branch.map(e => ({ sourceEntry: e, messages: e.type === "message" ? [e.message] : [] })),
    drafts: [], currentId: "current", readOnlyTools: new Set(["read"]), tokens: 95_000, contextWindow: 100_000, reserveTokens: 10_000 };
}

test("cleanup is all-or-nothing and retains original evidence", () => {
  const input = fixture();
  const original = JSON.stringify(input);
  const plan = planClaudeCleanup(input);
  assert.equal(plan.action, "replace");
  if (plan.action !== "replace") return;
  assert.deepEqual(plan.entries, [{ type: "context_edit", targetId: "result", replacement: { content: [{ type: "text", text: CLEANUP_MARKER }] } }]);
  assert.equal(JSON.stringify(input), original);
  assert.deepEqual(planClaudeCleanup({ ...input, tokens: 130_000 }), { action: "keep" });
  assert.deepEqual(planClaudeCleanup({ ...input, tokens: 90_000 }), { action: "keep" });
});

test("cleanup protects unread, recent, failed, prior-edited and non-text evidence", () => {
  for (const change of [
    (i: CleanupInput) => { i.branch.splice(2, 1); },
    (i: CleanupInput) => { i.drafts.push({ type: "context_edit", targetId: "result", replacement: null }); },
    (i: CleanupInput) => { i.branch.push({ type: "context_edit", id: "edit", parentId: "current", timestamp: "", targetId: "result", replacement: null }); },
    (i: CleanupInput) => { const e = i.branch[1]; if (e.type === "message" && e.message.role === "toolResult") e.message.isError = true; },
    (i: CleanupInput) => { const e = i.branch[2]; if (e.type === "message" && e.message.role === "assistant") e.message.stopReason = "error"; },
    (i: CleanupInput) => { const e = i.branch[1]; if (e.type === "message" && e.message.role === "toolResult") e.message.content.push({ type: "image", data: "x", mimeType: "image/png" }); },
    (i: CleanupInput) => { i.readOnlyTools.clear(); },
  ]) {
    const input = fixture(); change(input);
    assert.deepEqual(planClaudeCleanup(input), { action: "keep" });
  }
});

test("cleanup preserves instruction-bearing reads and outputs", () => {
  for (const text of ["AGENTS.md", "SKILL.md", "<project_instructions", "follow these instructions"]) {
    const input = fixture();
    const result = input.branch[1];
    if (result.type === "message" && result.message.role === "toolResult") result.message.content.push({ type: "text", text });
    assert.equal(planClaudeCleanup(input).action, "keep");
  }
});
