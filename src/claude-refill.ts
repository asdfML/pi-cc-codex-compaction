import type { SessionEntry } from "@earendil-works/pi-coding-agent";

export const REFILL_LIMIT = 3;
export type ClaudeCompactionTrigger = {
  version: 1;
  reason: "manual" | "threshold" | "overflow";
  model: string;
};

export function immediateRefillCount(branch: SessionEntry[], model: string): number {
  let count = 0, responses = 0;
  for (let index = branch.length - 1; index >= 0; index--) {
    const entry = branch[index];
    if (entry.type === "model_change") break;
    if (entry.type === "message") {
      const message = entry.message;
      if (message.role === "user") break;
      if (message.role === "assistant") {
        if (message.stopReason === "aborted" || `${message.provider}/${message.model}` !== model) break;
        if (message.stopReason === "stop" || message.stopReason === "toolUse") responses++;
        if (responses > 1) break;
      }
    }
    if (entry.type !== "compaction") continue;
    const details = entry.details as { strategy?: unknown; trigger?: Partial<ClaudeCompactionTrigger> } | undefined;
    if (details?.strategy !== "claude-continuation-summary-v1" || details.trigger?.version !== 1
      || details.trigger.reason !== "threshold" || details.trigger.model !== model) break;
    count++;
    responses = 0;
  }
  return count;
}
