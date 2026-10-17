import type { Message } from "@earendil-works/pi-ai";

function contentText(content: unknown, separator = "\n"): string {
  if (typeof content === "string") return content;
  return Array.isArray(content) ? content.filter(c => c?.type === "text").map(c => c.text).join(separator) : "";
}

// Pi's serializeConversation format, minus its 2,000-character tool-result cut:
// Claude Code summarizes from full tool results.
export function serializeFull(messages: Message[]): string {
  const parts: string[] = [];
  for (const m of messages) {
    if (m.role === "user") {
      const text = contentText(m.content, "");
      if (text) parts.push(`[User]: ${text}`);
    } else if (m.role === "assistant") {
      if (m.content.some(c => c.type === "text")) parts.push(`[Assistant]: ${contentText(m.content)}`);
      const calls = m.content.flatMap(c => c.type === "toolCall"
        ? [`${c.name}(${Object.entries(c.arguments).map(([k, v]) => `${k}=${JSON.stringify(v)}`).join(", ")})`] : []);
      if (calls.length) parts.push(`[Assistant tool calls]: ${calls.join("; ")}`);
    } else if (m.role === "toolResult") {
      const text = contentText(m.content, "");
      if (text) parts.push(`[Tool result]: ${text}`);
    }
  }
  return parts.join("\n\n");
}

const TAG = "recent-user-messages";
const PER_MESSAGE_CHARS = 8_000; // ~2k tokens, middle-truncated

function clip(text: string): string {
  if (text.length <= PER_MESSAGE_CHARS) return text;
  const half = PER_MESSAGE_CHARS / 2;
  return `${text.slice(0, half)}\n…[${text.length - PER_MESSAGE_CHARS} characters truncated]…\n${text.slice(-half)}`;
}

// Prompts the user typed. Takes Pi's AgentMessages (before convertToLlm): there, extension notifications,
// `!bash` runs and branch/compaction summaries are not role "user". A skill invocation keeps only
// `/skill:name args`, not the expanded SKILL.md (`parseSkill` is Pi's parseSkillBlock).
export function userPrompts(messages: { role: string; content?: unknown }[],
  parseSkill: (text: string) => { name: string; userMessage?: string } | null = () => null): string[] {
  return messages.filter(m => m.role === "user").map(m => {
    const text = contentText(m.content, "").trim();
    const skill = parseSkill(text);
    return skill ? `/skill:${skill.name}${skill.userMessage ? ` ${skill.userMessage}` : ""}` : text;
  }).filter(Boolean).map(clip);
}

// The last `count` user prompts, verbatim, carried forward across compactions. `retained` is the
// tail Pi keeps after the summary; it is listed too, and `kept` marks how many block items came from
// it, since the next compaction re-reads that tail as fresh history.
export function recentUserMessages(previousSummary: string | undefined, summarized: string[], retained: string[], count: number) {
  // Last match: the summary body may itself quote such a block.
  const match = [...previousSummary?.matchAll(new RegExp(`<${TAG}(?: kept="(\\d+)")?>\n([\\s\\S]*?)\n</${TAG}>`, "g")) ?? []].at(-1);
  let carried: string[] = [];
  try { carried = match ? JSON.parse(match[2]) : []; } catch {}
  carried = carried.slice(0, Math.max(0, carried.length - Number(match?.[1] ?? 0)));
  const items = count > 0 ? [...carried, ...summarized, ...retained].slice(-count) : [];
  return { items, kept: Math.min(retained.length, items.length) };
}

export function formatUserMessages({ items, kept }: { items: string[]; kept: number }): string {
  return items.length ? `\n\n<${TAG}${kept ? ` kept="${kept}"` : ""}>\n${JSON.stringify(items, null, 1)}\n</${TAG}>` : "";
}
