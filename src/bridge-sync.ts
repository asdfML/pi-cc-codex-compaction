import type { ContextEvent, ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";

const REGISTRY = Symbol.for("claude-bridge:markRebuildHooks");
const bridgeGlobal: typeof globalThis & { [REGISTRY]?: unknown } = globalThis;
const EVENT = "pi-cc-codex-compaction:context-edit";

type MarkHook = (piSession: string | null, event: string) => void;
type Mode =
  | { kind: "public" }
  | { kind: "private"; hooks: readonly MarkHook[] }
  | { kind: "unsupported"; reason: string };
type Acknowledgement = { editId: string | undefined; hooks: readonly MarkHook[] };
type SessionSync = { acknowledged?: Acknowledgement; failure?: string; continuation?: string };

export const CONTINUATION_PROMPT = "Continue the unfinished user request in the preceding conversation from the latest tool result. " +
  "The host rewrote active context, not the task. Tool calls with results already completed; do not repeat them. " +
  "Perform any remaining steps and give the response the user requested. It is not necessarily a summary.";

const isHook = (value: unknown): value is MarkHook => typeof value === "function";

function publicSupport(pi: ExtensionAPI): boolean {
  let supported = false;
  pi.events.emit("claude-bridge:context-edit-support", { version: 1, reply: (value: unknown) => {
    if (value && typeof value === "object" && "version" in value && "provider" in value)
      supported = value.version === 1 && value.provider === "claude-bridge";
  } });
  return supported;
}

function privateMode(): Mode {
  const registry = bridgeGlobal[REGISTRY];
  if (!(registry instanceof Set)) return { kind: "unsupported", reason: "Bridge mark-rebuild registry not found" };
  const hooks: unknown[] = [...registry];
  if (!hooks.length) return { kind: "unsupported", reason: "Bridge mark-rebuild registry is empty" };
  if (!hooks.every(isHook)) return { kind: "unsupported", reason: "Bridge mark-rebuild registry holds a non-function" };
  return { kind: "private", hooks };
}

const sameHooks = (a: readonly MarkHook[], b: readonly MarkHook[]) => a.length === b.length && a.every(hook => b.includes(hook));

const withContinuation = (messages: ContextEvent["messages"]): ContextEvent["messages"] => [
  ...messages, { role: "user", content: [{ type: "text", text: CONTINUATION_PROMPT }], timestamp: messages.at(-1)!.timestamp }];

function mark(hooks: readonly MarkHook[], sessionId: string): string[] {
  const failures: string[] = [];
  for (const hook of hooks) {
    try { hook(sessionId, EVENT); } catch (error) { failures.push(error instanceof Error ? error.message : String(error)); }
  }
  return failures;
}

export function createBridgeSync(pi: ExtensionAPI) {
  const sessions = new Map<string, SessionSync>();
  const modeNow = (): Mode => publicSupport(pi) ? { kind: "public" } : privateMode();

  return {
    /** Whether new cleanup edits may be planned for this session. */
    canClean(ctx: ExtensionContext): boolean {
      const mode = modeNow();
      return mode.kind === "public"
        || mode.kind === "private" && !sessions.get(ctx.sessionManager.getSessionId())?.failure;
    },

    /**
     * Tells Bridge about committed context edits before the next provider request. Returns the request's messages
     * plus one transient continuation prompt while the tail is the tool result at which marking succeeded.
     */
    synchronize(ctx: ExtensionContext, messages: ContextEvent["messages"]): ContextEvent["messages"] | undefined {
      const model = ctx.model;
      if (!model || model.provider !== "claude-bridge" || model.api === "pi-virtual") return;
      const mode = modeNow();
      if (mode.kind === "public") return;
      const id = ctx.sessionManager.getSessionId();
      const latest = ctx.sessionManager.getBranch().findLast(e => e.type === "context_edit")?.id;
      const state = sessions.get(id);
      const acknowledged = state?.acknowledged;
      const tail = messages.at(-1);
      const tailId = tail?.role === "toolResult" ? tail.toolCallId : undefined;
      const hooks = mode.kind === "private" ? mode.hooks : [];
      const stale = latest === undefined
        ? acknowledged?.editId !== undefined
        : !acknowledged || acknowledged.editId !== latest || !sameHooks(acknowledged.hooks, hooks);
      if (!stale) {
        const continuation = tailId !== undefined && state?.continuation === tailId ? tailId : undefined;
        if (state?.failure || state?.continuation !== continuation) sessions.set(id, { acknowledged, continuation });
        return continuation === undefined ? undefined : withContinuation(messages);
      }
      const failures = mode.kind === "private" ? mark(hooks, id) : [mode.reason];
      if (!failures.length) {
        const continuation = latest === undefined ? undefined : tailId;
        sessions.set(id, { acknowledged: { editId: latest, hooks }, continuation });
        return continuation === undefined ? undefined : withContinuation(messages);
      }
      const failure = failures.join("; ");
      sessions.set(id, { acknowledged, failure });
      ctx.ui.notify(`Claude Bridge context synchronization failed (${failure}). New cleanup is disabled for this session ` +
        "until it succeeds. The next request may still reach Bridge with stale context; see GAPS.md.", "error");
      ctx.abort();
    },

    clear(): void {
      sessions.clear();
    },
  };
}
