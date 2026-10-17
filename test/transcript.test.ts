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
  const first = formatUserMessages(recentUserMessages(undefined, [user("a"), user("b")], 3));
  const second = recentUserMessages(`summary${first}`, [user("c"), user("d")], 3);
  assert.deepEqual(second, ["b", "c", "d"]);
  assert.match(recentUserMessages(undefined, [user("y".repeat(20_000))], 1)[0], /characters truncated/);
});
