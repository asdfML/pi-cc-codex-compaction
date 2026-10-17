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

// The last `count` user prompts, verbatim, carried forward across compactions.
export function recentUserMessages(previousSummary: string | undefined, messages: Message[], count: number): string[] {
  const block = previousSummary?.match(new RegExp(`<${TAG}>\\n([\\s\\S]*?)\\n</${TAG}>`))?.[1];
  let carried: string[] = [];
  try { carried = block ? JSON.parse(block) : []; } catch {}
  const fresh = messages.filter(m => m.role === "user").map(m => contentText(m.content, "").trim()).filter(Boolean).map(clip);
  return count > 0 ? [...carried, ...fresh].slice(-count) : [];
}

export function formatUserMessages(items: string[]): string {
  return items.length ? `\n\n<${TAG}>\n${JSON.stringify(items, null, 1)}\n</${TAG}>` : "";
}
