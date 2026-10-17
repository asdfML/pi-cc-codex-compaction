import assert from "node:assert/strict";
import test from "node:test";
import type { SessionEntry } from "@earendil-works/pi-coding-agent";
import { immediateRefillCount, REFILL_LIMIT } from "../src/claude-refill.ts";

const model = "claude-bridge/test";
const checkpoint = (reason = "threshold", identity = model) => ({ type: "compaction", id: "c", parentId: null, timestamp: "",
  summary: "public summary", firstKeptEntryId: "tail", tokensBefore: 100,
  details: { strategy: "claude-continuation-summary-v1", trigger: { version: 1, reason, model: identity } } }) as SessionEntry;
const response = (stopReason = "stop") => ({ type: "message", id: "a", parentId: null, timestamp: "",
  message: { role: "assistant", provider: "claude-bridge", model: "test", content: [], stopReason } }) as SessionEntry;
const streak = () => [checkpoint(), response(), checkpoint(), response(), checkpoint()];

test("refills are branch-derived successful summaries with at most one intervening response", () => {
  assert.equal(immediateRefillCount(streak(), model), REFILL_LIMIT);
  assert.equal(immediateRefillCount([...streak(), response()], model), REFILL_LIMIT);
  assert.equal(immediateRefillCount([...streak(), response(), response()], model), 0);
  assert.equal(immediateRefillCount(streak().slice(0, 3), model), 2);
  assert.equal(immediateRefillCount(JSON.parse(JSON.stringify(streak())), model), REFILL_LIMIT);
});

test("manual compaction, overflow, model changes and user progress reset refills", () => {
  for (const tail of [checkpoint("manual"), checkpoint("overflow"), checkpoint("threshold", "another/model"), response("aborted"),
    { type: "model_change", provider: "claude-bridge", modelId: "test" } as SessionEntry,
    { type: "message", message: { role: "user", content: "new request" } } as SessionEntry,
  ]) assert.equal(immediateRefillCount([...streak(), tail], model), 0);
});

test("failed attempts do not create successful cycles", () => {
  assert.equal(immediateRefillCount([checkpoint(), response("error"), response("error")], model), 1);
  assert.equal(immediateRefillCount([response("error"), response("aborted")], model), 0);
  const unrelated = { ...checkpoint(), details: { strategy: "other" } } as SessionEntry;
  assert.equal(immediateRefillCount([...streak(), unrelated], model), 0);
});
