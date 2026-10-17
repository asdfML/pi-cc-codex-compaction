import assert from "node:assert/strict";
import test from "node:test";
import { formatUserMessages, recentUserMessages, serializeFull, userPrompts } from "../src/transcript.ts";

const user = (text: string) => ({ role: "user", content: text, timestamp: 0 }) as any;

test("tool results are not truncated", () => {
  const big = "x".repeat(10_000);
  const out = serializeFull([{ role: "toolResult", toolCallId: "1", toolName: "read", content: [{ type: "text", text: big }], isError: false, timestamp: 0 } as any]);
  assert.equal(out, `[Tool result]: ${big}`);
});

test("recent user messages carry forward across compactions and keep the last N", () => {
  const first = formatUserMessages(recentUserMessages(undefined, ["a", "b"], [], 3));
  assert.deepEqual(recentUserMessages(`summary${first}`, ["c", "d"], [], 3).items, ["b", "c", "d"]);
  assert.match(userPrompts([user("y".repeat(20_000))])[0], /characters truncated/);
});

test("prompts kept verbatim after the summary are listed once, not duplicated next time", () => {
  const first = recentUserMessages(undefined, ["a"], ["b", "c"], 5);
  assert.deepEqual(first, { items: ["a", "b", "c"], kept: 2 });
  // Next compaction re-reads the kept tail (b, c) as summarized history.
  const next = recentUserMessages(`s${formatUserMessages(first)}`, ["b", "c", "d"], ["e"], 5);
  assert.deepEqual(next, { items: ["a", "b", "c", "d", "e"], kept: 1 });
  // Old-format block without kept="" still parses.
  assert.deepEqual(recentUserMessages(`s\n\n<recent-user-messages>\n["x"]\n</recent-user-messages>`, [], [], 5).items, ["x"]);
});

test("a block quoted inside the summary body does not shadow the real one", () => {
  const quoted = `<recent-user-messages>\n["quoted"]\n</recent-user-messages>`;
  const real = formatUserMessages({ items: ["real"], kept: 0 });
  assert.deepEqual(recentUserMessages(`summary quotes ${quoted}${real}`, [], [], 5).items, ["real"]);
});

test("only typed prompts count; skill invocations collapse to /skill:name", () => {
  const skill = (t: string) => t.startsWith("<skill") ? { name: "deslop", userMessage: "src/a.ts" } : null;
  const messages = [
    user("fix it"),
    { role: "custom", customType: "subagent-notify", content: "subagent done", display: true, timestamp: 0 },
    { role: "bashExecution", command: "ls", output: "x", timestamp: 0 },
    { role: "compactionSummary", summary: "old", tokensBefore: 1, timestamp: 0 },
    user('<skill name="deslop" location="/s/SKILL.md">\nbody\n</skill>\n\nsrc/a.ts'),
  ] as any;
  assert.deepEqual(userPrompts(messages, skill), ["fix it", "/skill:deslop src/a.ts"]);
});
