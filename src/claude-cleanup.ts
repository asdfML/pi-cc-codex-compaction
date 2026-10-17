import type { ProjectedSessionEntry, SessionBoundaryDraft, SessionEntry } from "@earendil-works/pi-coding-agent";

export const CLEANUP_HEADROOM = 8192;
export const RECENT_OBSERVATIONS = 2;
export const CLEANUP_MARKER = "[Older tool output cleared from active context. Original evidence remains in session history.]";

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null;

/** Only an explicit boolean `false` under `pi-cc-codex-compaction.claude.cleanup` opts out. */
export function cleanupEnabled(settings: unknown): boolean {
  const config = isRecord(settings) ? settings["pi-cc-codex-compaction"] : undefined;
  const claude = isRecord(config) ? config.claude : undefined;
  return !(isRecord(claude) && claude.cleanup === false);
}

export type CleanupInput = {
  branch: SessionEntry[];
  projected: ProjectedSessionEntry[];
  drafts: SessionBoundaryDraft[];
  currentId: string;
  readOnlyTools: Set<string>;
  tokens: number;
  contextWindow: number;
  reserveTokens: number;
};
export type CleanupDecision = { action: "keep" } | {
  action: "replace";
  entries: SessionBoundaryDraft[];
  reclaimed: number;
};

const instructionText = /(?:AGENTS(?:\.override)?\.md|CLAUDE\.md|SKILL\.md|MEMORY\.md|<\/?(?:skill|project_instructions|system|instructions)\b|\binstructions\b)/i;

/** Reclaim estimates deliberately credit half Pi's character-based token estimate. */
export function planClaudeCleanup(input: CleanupInput): CleanupDecision {
  const { branch, projected, drafts, currentId, tokens, contextWindow, reserveTokens } = input;
  const threshold = contextWindow - reserveTokens;
  if (!Number.isFinite(tokens) || tokens <= threshold || threshold <= CLEANUP_HEADROOM) return { action: "keep" };
  const edited = new Set([...branch, ...drafts].flatMap(e => e.type === "context_edit" ? [e.targetId] : []));
  const calls = new Map<string, { name: string; arguments: unknown }>();
  const observations: number[] = [];
  const positions = new Map(branch.map((e, i) => [e.id, i]));
  for (const [i, entry] of branch.entries()) {
    if (entry.type !== "message" || edited.has(entry.id)) continue;
    const message = entry.message;
    if (message.role !== "assistant") continue;
    for (const block of message.content) if (block.type === "toolCall") calls.set(block.id, block);
    if (message.stopReason === "stop" || message.stopReason === "toolUse") observations.push(i);
  }
  const cutoff = observations.at(-RECENT_OBSERVATIONS);
  if (cutoff === undefined) return { action: "keep" };
  const entries: SessionBoundaryDraft[] = [];
  let reclaimed = 0;
  const required = tokens - threshold + CLEANUP_HEADROOM;
  for (const entry of projected) {
    const source = entry.sourceEntry;
    const position = positions.get(source.id);
    if (source.type !== "message" || source.id === currentId || edited.has(source.id)
      || position === undefined || position >= cutoff) continue;
    const message = source.message;
    if (message.role !== "toolResult" || message.isError || message.nestedCalls
      || entry.messages.length !== 1 || entry.messages[0].role !== "toolResult") continue;
    const call = calls.get(message.toolCallId);
    if (!call || !input.readOnlyTools.has(call.name) || call.name !== message.toolName
      || instructionText.test(JSON.stringify(call.arguments))) continue;
    if (!message.content.length || message.content.some(c => c.type !== "text")) continue;
    const text = message.content.map(c => c.type === "text" ? c.text : "").join("\n");
    if (instructionText.test(text)) continue;
    const credit = Math.floor((text.length - CLEANUP_MARKER.length) / 8);
    if (credit < 1024) continue;
    entries.push({ type: "context_edit", targetId: source.id,
      replacement: { content: [{ type: "text", text: CLEANUP_MARKER }] } });
    reclaimed += credit;
    if (reclaimed >= required) return { action: "replace", entries, reclaimed };
  }
  return { action: "keep" };
}
