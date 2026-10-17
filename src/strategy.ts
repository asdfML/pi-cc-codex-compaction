import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";

export type Strategy = "claude" | "codex";

// Used when settings.json has no "pi-cc-codex-compaction.strategies".
const DEFAULTS: Record<string, string> = { "claude-bridge/*": "claude", "openai-codex/*": "codex" };

// Exact "provider/model" wins over "provider/*"; any other value (e.g. "pi") leaves Pi/Toolkit defaults.
export function resolveStrategy(strategies: Record<string, string>, provider: string, id: string): Strategy | undefined {
  const value = strategies[`${provider}/${id}`] ?? strategies[`${provider}/*`];
  return value === "claude" || value === "codex" ? value : undefined;
}

export function strategyOf(pi: ExtensionAPI, ctx: ExtensionContext): Strategy | undefined {
  if (!ctx.model) return;
  const config = (pi.getSettings() as Record<string, any>)["pi-cc-codex-compaction"]?.strategies;
  return resolveStrategy(config && typeof config === "object" ? config : DEFAULTS, ctx.model.provider, ctx.model.id);
}
