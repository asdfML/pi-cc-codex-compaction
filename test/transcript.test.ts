import assert from "node:assert/strict";
import test from "node:test";
import { formatUserMessages, recentUserMessages, serializeFull } from "../src/transcript.ts";

const user = (text: string) => ({ role: "user", content: text, timestamp: 0 }) as any;

test("tool results are not truncated", () => {
  const big = "x".repeat(10_000);
  const out = serializeFull([{ role: "toolResult", toolCallId: "1", toolName: "read", content: [{ type: "text", text: big }], isError: false, timestamp: 0 } as any]);
  assert.equal(out, `[Tool result]: ${big}`);
});

test("recent user messages carry forward across compactions and keep the last N", () => {
  const first = formatUserMessages(recentUserMessages(undefined, [user("a"), user("b")], [], 3));
  assert.deepEqual(recentUserMessages(`summary${first}`, [user("c"), user("d")], [], 3).items, ["b", "c", "d"]);
  assert.match(recentUserMessages(undefined, [user("y".repeat(20_000))], [], 1).items[0], /characters truncated/);
});

test("prompts kept verbatim after the summary are listed once, not duplicated next time", () => {
  const first = recentUserMessages(undefined, [user("a")], [user("b"), user("c")], 5);
  assert.deepEqual(first, { items: ["a", "b", "c"], kept: 2 });
  // Next compaction re-reads the kept tail (b, c) as summarized history.
  const next = recentUserMessages(`s${formatUserMessages(first)}`, [user("b"), user("c"), user("d")], [user("e")], 5);
  assert.deepEqual(next, { items: ["a", "b", "c", "d", "e"], kept: 1 });
  // Old-format block without kept="" still parses.
  assert.deepEqual(recentUserMessages(`s\n\n<recent-user-messages>\n["x"]\n</recent-user-messages>`, [], [], 5).items, ["x"]);
});
