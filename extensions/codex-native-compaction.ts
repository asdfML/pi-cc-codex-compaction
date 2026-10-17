import { readFile, stat } from "node:fs/promises";
import { basename } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { setTimeout as delay } from "node:timers/promises";
import { contentText, getCurrentSystemPrompt, retryDelayMs } from "@earendil-works/pi-ai";
import { buildSessionProjection, parseSkillBlock, type ExtensionAPI, type ExtensionContext } from "@earendil-works/pi-coding-agent";
import registerToolkit from "pi-openai-toolkit/src/extension-runtime.ts";
import { executeRemoteV2Compaction } from "pi-openai-toolkit/src/remote-v2-client.ts";
import { serializeMessagesToResponsesInputWithLimits } from "pi-openai-toolkit/src/serializer.ts";
import { isNativeCompactionDetails } from "pi-openai-toolkit/src/types.ts";
import { strategyOf } from "../src/strategy.ts";

const POLICY = "codex-0.162.1";
const TOKEN_BUDGET = 64_000;
const BASE_SECTIONS = new Set(["tools", "rules", "docs"]);
type Item = Record<string, any>;
const tokens = (text: string) => Math.ceil(Buffer.byteLength(text, "utf8") / 4);

// Codex 0.162.1 utils/string: middle truncation, UTF-8 boundaries, marker outside the budget.
export function truncateText(text: string, budget: number): string {
  const bytes = Buffer.from(text);
  if (tokens(text) <= budget) return text;
  let left = Math.floor(budget * 4 / 2), right = bytes.length - (budget * 4 - left);
  while (left > 0 && (bytes[left] & 0xc0) === 0x80) left--;
  while (right < bytes.length && (bytes[right] & 0xc0) === 0x80) right++;
  return bytes.subarray(0, left).toString() + `…${Math.ceil((bytes.length - budget * 4) / 4)} tokens truncated…`
    + bytes.subarray(right).toString();
}

export function retainUsers(items: Item[], budget = TOKEN_BUDGET): Item[] {
  const kept: Item[] = [];
  for (const source of items.toReversed()) {
    if (!budget) break;
    const item = structuredClone(source);
    const content = typeof item.content === "string" ? [{ type: "input_text", text: item.content }] : item.content;
    const cost = content.reduce((n: number, c: Item) => n + (typeof c.text === "string" ? tokens(c.text) : 0), 0);
    if (Math.max(1, cost) <= budget) {
      kept.push(item); budget -= Math.max(1, cost); continue;
    }
    let remaining = budget;
    item.content = content.flatMap((c: Item) => {
      // shortcut: use Codex's text-only budget; port its optional image budget before relying on large image histories.
      if (typeof c.text !== "string") return [c];
      if (!remaining) return [];
      const text = truncateText(c.text, remaining);
      remaining = Math.max(0, remaining - tokens(c.text));
      return text ? [{ ...c, text }] : [];
    });
    if (item.content.length) kept.push(item);
    budget = 0;
  }
  return kept.reverse();
}

export async function freshPrompt(prompt: string): Promise<{ prefix: string; context: string }> {
  const contexts: string[] = [];
  const sections = [...prompt.matchAll(/^<([a-z][a-z0-9_-]*)>\n[\s\S]*?\n<\/\1>(?=\n\n|$)/gm)];
  let prefix = prompt;
  for (const section of sections) {
    if (BASE_SECTIONS.has(section[1])) continue;
    let body = section[0];
    for (const file of [...body.matchAll(/<project_instructions path="([^"]+)">\n[\s\S]*?\n<\/project_instructions>/g)]) {
      // Only refresh AGENTS files already admitted by Pi's resource loader.
      if (!/^AGENTS(?:\.override)?\.md$/i.test(basename(file[1]))) continue;
      try {
        const info = await stat(file[1]);
        if (!info.isFile() || info.size > 1_048_576) throw new Error(`Cannot safely reload ${file[1]}`);
        const text = await readFile(file[1], "utf8");
        if (text.includes("\0") || text.includes("\uFFFD")) throw new Error(`Invalid UTF-8 in ${file[1]}`);
        body = body.replace(file[0], () => `<project_instructions path="${file[1]}">\n${text}\n</project_instructions>`);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
        body = body.replace(file[0], () => `Project instruction file ${file[1]} no longer exists; its earlier contents no longer apply.`);
      }
    }
    contexts.push(body);
    prefix = prefix.replace(section[0], "");
  }
  return { prefix: prefix.trim(), context: contexts.join("\n\n") };
}

function latest(ctx: ExtensionContext): any {
  const entry = ctx.sessionManager.getBranch().findLast(e => e.type === "compaction");
  return entry?.type === "compaction" && isNativeCompactionDetails(entry.details) ? entry : undefined;
}

function owned(entry: any): boolean { return entry?.details?.codexNative?.policy === POLICY; }
const key = (item: Item) => JSON.stringify({ role: item.role, content: item.content });

function skillRequest(item: Item): Item {
  const result = structuredClone(item);
  if (Array.isArray(result.content)) for (const block of result.content) {
    if (block.type !== "input_text") continue;
    const skill = parseSkillBlock(block.text);
    if (skill) block.text = `/skill:${skill.name}${skill.userMessage ? ` ${skill.userMessage}` : ""}`;
  }
  return result;
}

export function makeWindow(sourceUsers: Item[], context: string, checkpoint: Item) {
  const users = retainUsers(sourceUsers.map(skillRequest));
  const window: Item[] = [...users];
  const contextIndex = context ? Math.max(0, window.length - 1) : -1;
  if (context) window.splice(contextIndex, 0, { role: "developer", content: context });
  window.push(structuredClone(checkpoint));
  return { window, metadata: { policy: POLICY, retainedUserMessages: users.length, retainedTokenBudget: TOKEN_BUDGET, contextIndex } };
}

export async function sourceUsers(ctx: ExtensionContext, previous: any, projection: any): Promise<Item[]> {
  let messages = projection.messages;
  if (previous) {
    const branch = ctx.sessionManager.getBranch();
    const index = branch.findIndex(entry => entry.id === previous.id);
    if (index < 0) throw new Error("Previous checkpoint is missing from the branch");
    // The raw Pi retained tail is already represented in the checkpoint window.
    messages = buildSessionProjection(branch.slice(index + 1)).messages;
  }
  const fresh = await serializeMessagesToResponsesInputWithLimits(ctx.model!, messages.filter((m: any) => m.role === "user"));
  const carried = owned(previous) ? previous.details.compactedWindow.filter((item: Item) => item.role === "user") : [];
  return structuredClone([...carried, ...fresh]);
}

export function itemTokens(item: Item): number {
  const encrypted = typeof item.encrypted_content === "string" ? Buffer.byteLength(item.encrypted_content) : undefined;
  // Codex 0.163.0 protocol::estimate_compaction_content_length: checkpoints carry replay caches,
  // ~12 ciphertext bytes per token. The reasoning formula overcounts them ~2x and blocked re-compaction.
  if (item.type === "compaction" && encrypted !== undefined) return Math.ceil(Math.ceil(encrypted / 3) / 4);
  if (item.type === "reasoning" && encrypted !== undefined) {
    return Math.ceil(Math.max(0, Math.floor(encrypted * 3 / 4) - 650) / 4);
  }
  let imageAdjustment = 0;
  const json = JSON.stringify(item, (name, value) => {
    if (name === "image_url" && typeof value === "string" && /^data:image\/[^,]+;base64,/i.test(value)) {
      imageAdjustment += 7373 - Buffer.byteLength(value.slice(value.indexOf(",") + 1));
    }
    return value;
  });
  return Math.ceil(Math.max(0, Buffer.byteLength(json) + imageAdjustment) / 4);
}

export function trimToolOutputs(input: Item[], instructions: string, tools: unknown, window: number): Item[] {
  if (!Number.isFinite(window) || window <= 0) throw new Error("Missing compaction context window");
  const costs = input.map(itemTokens);
  let total = tokens(instructions) + (tools ? tokens(JSON.stringify(tools)) : 0) + costs.reduce((a, b) => a + b, 0);
  const result = structuredClone(input);
  for (let i = result.length - 1; i >= 0 && total > window; i--) {
    const item = result[i];
    // Codex rewrites only the trailing run of tool outputs and preserves their call IDs.
    if (!["function_call_output", "custom_tool_call_output", "tool_search_output"].includes(item.type)) break;
    result[i] = item.type === "tool_search_output" ? { ...item, tools: [] }
      : { ...item, output: "Output exceeded the available model context and was truncated" };
    total += itemTokens(result[i]) - costs[i];
  }
  if (total > window) throw new Error("Compaction input exceeds the context window after trimming tool outputs; history preserved");
  return result;
}

export async function retryCompact(execute: typeof executeRemoteV2Compaction, options: Parameters<typeof executeRemoteV2Compaction>[0]) {
  const aborted = { ok: false as const, reason: "aborted" as const };
  for (let attempt = 0; ; attempt++) {
    if (options.signal?.aborted) return aborted;
    const result = await execute(options);
    if (result.ok || attempt === 2 || result.reason === "aborted" || result.errorCategory === "auth"
      || result.errorCategory === "quota" && result.errorCode !== "rate_limit_exceeded"
      || result.errorCode === "insufficient_quota" || result.errorType === "insufficient_quota") return result;
    const transient = result.reason === "network-error" || result.errorType === "server_error"
      || result.errorCode === "rate_limit_exceeded" || [408, 429, 500, 502, 503, 504].includes(result.status ?? 0)
      || ["missing-completed-event", "incomplete-response"].includes(result.reason);
    if (!transient) return result;
    try { await delay(retryDelayMs({ baseDelayMs: 200 }, attempt + 1), undefined, { signal: options.signal }); }
    catch (error) { if (options.signal?.aborted) return aborted; throw error; }
  }
}

function withoutOldContext(input: Item[], previous: any): Item[] {
  const result = structuredClone(input);
  if (!owned(previous)) return result;
  const index = previous.details.codexNative.contextIndex;
  if (index < 0) return result;
  if (!isDeepStrictEqual(result[index], previous.details.compactedWindow[index])) throw new Error("Toolkit checkpoint layout changed");
  result.splice(index, 1);
  return result;
}

function insertContext(input: Item[], context: string): Item[] {
  if (!context) return input;
  const index = input.findLastIndex(i => i.role === "user");
  const fallback = input.findLastIndex(i => i.type === "compaction");
  input.splice(index >= 0 ? index : fallback >= 0 ? fallback : input.length, 0, { role: "developer", content: context });
  return input;
}

async function prefixMessage(message: any) {
  return { ...message, content: (await freshPrompt(contentText(message.content))).prefix,
    sections: message.sections && Object.fromEntries(Object.entries(message.sections)
      .filter(([name]) => name === "preamble" || BASE_SECTIONS.has(name))) };
}

export default function register(pi: ExtensionAPI, dependencies = { registerToolkit, remoteCompact: executeRemoteV2Compaction }) {
  const targeted = (ctx: ExtensionContext) => strategyOf(pi, ctx) === "codex";
  const active = new WeakMap<AbortSignal, { previous: any; prompt: string; prefix: string; context: string;
    systemRewrites: Map<string, Item | undefined>; users: Item[]; window: number; completed?: boolean }>();
  const requestPrompts = new Map<string, string>();
  const fail = (ctx: ExtensionContext, error: unknown) => {
    ctx.ui.notify(`Codex native compaction: ${error instanceof Error ? error.message : String(error)}; context preserved`, "error");
    return { cancel: true };
  };
  const wrapped = new Proxy(pi, {
    get(target, property) {
      if (property !== "on") return Reflect.get(target, property);
      return (name: string, handler: any) => target.on(name as any, async (event: any, ctx: ExtensionContext) => {
        if (!targeted(ctx)) return handler(event, ctx);
        if (name === "session_before_compact") {
          try {
            const prompt = ctx.getSystemPrompt();
            const fresh = await freshPrompt(prompt);
            const previous = latest(ctx);
            const projection = ctx.sessionManager.buildSessionProjection();
            const users = await sourceUsers(ctx, previous, projection);
            const systemRewrites = new Map<string, Item | undefined>();
            for (const message of projection.messages.filter(m => m.role === "system")) {
              const prefix = await prefixMessage(message);
              for (const firstSystemMessageIsUpdate of [false, true]) {
                const options = { firstSystemMessageIsUpdate };
                const before = await serializeMessagesToResponsesInputWithLimits(ctx.model!, [message], options);
                const after = await serializeMessagesToResponsesInputWithLimits(ctx.model!, [prefix], options);
                if (before[0]) systemRewrites.set(key(before[0]), after[0]);
              }
            }
            const state = { previous, prompt, ...fresh, systemRewrites, users, window: ctx.model!.contextWindow, completed: false };
            active.set(event.signal, state);
            const result = await handler(event, ctx);
            if (result?.cancel) return result;
            const compaction = result?.compaction, details = compaction?.details;
            if (!state.completed || !isNativeCompactionDetails(details) || details.strategy !== "openai-remote-compaction-v2"
              || details.compactedWindow.length !== 1) throw new Error("Remote V2 did not produce a checkpoint; text fallback rejected");
            const checkpoint = details.compactedWindow[0] as Item;
            if (checkpoint.type !== "compaction" || typeof checkpoint.encrypted_content !== "string" || !checkpoint.encrypted_content)
              throw new Error("Invalid encrypted checkpoint");
            const built = makeWindow(state.users, fresh.context, checkpoint);
            return { ...result, compaction: { ...compaction, details: { ...details, compactedWindow: built.window, codexNative: built.metadata } } };
          } catch (error) { return fail(ctx, error); }
          finally { active.delete(event.signal); }
        }
        const result = await handler(event, ctx);
        if (name !== "before_provider_request") return result;
        const previous = latest(ctx);
        if (!owned(previous)) return result;
        try {
          const payload = result ?? event.payload;
          if (!Array.isArray(payload?.input)) throw new Error("Missing provider input");
          const window = previous.details.compactedWindow;
          const checkpoint = window.at(-1);
          const end = payload.input.findIndex((i: Item) => i.type === "compaction" && i.encrypted_content === checkpoint.encrypted_content);
          const start = end - window.length + 1;
          if (start < 0 || !isDeepStrictEqual(payload.input.slice(start, end + 1), window)) throw new Error("Toolkit replay layout changed");
          const sessionId = ctx.sessionManager.getSessionId();
          const fresh = await freshPrompt(requestPrompts.get(sessionId) ?? ctx.getSystemPrompt());
          requestPrompts.delete(sessionId);
          const input = [...payload.input];
          const replacement = structuredClone(window);
          const index = previous.details.codexNative.contextIndex;
          if (index >= 0) replacement.splice(index, 1);
          insertContext(replacement, fresh.context);
          input.splice(start, window.length, ...replacement);
          return { ...payload, instructions: fresh.prefix || "You are a helpful assistant.", input };
        } catch (error) { ctx.abort(); fail(ctx, error); throw error; }
      });
    },
  });
  dependencies.registerToolkit(wrapped, {
    remoteCompact: async options => {
      const state = options.signal && active.get(options.signal);
      if (!state) return dependencies.remoteCompact(options);
      if (options.settings?.remoteV2ContextSource === "pi-context-hook") {
        throw new Error("Origin-safe user retention requires Toolkit's configured legacy input source");
      }
      const cleaned = withoutOldContext(options.request.input, state.previous).flatMap(item =>
        state.systemRewrites.has(key(item)) ? (state.systemRewrites.get(key(item)) ? [state.systemRewrites.get(key(item))!] : []) : [item]);
      const contextual = insertContext(cleaned, state.context);
      const instructions = options.request.instructions.startsWith(state.prompt)
        ? state.prefix + options.request.instructions.slice(state.prompt.length) : options.request.instructions;
      const input = trimToolOutputs(contextual, instructions, options.request.tools, options.runtime.currentModel?.contextWindow ?? state.window);
      const result = await retryCompact(dependencies.remoteCompact, { ...options, request: { ...options.request, input, instructions } });
      if (result.ok) state.completed = true;
      return result;
    },
  });
  pi.on("context_with_system", async (event, ctx) => {
    if (!targeted(ctx) || !owned(latest(ctx))) return;
    requestPrompts.set(ctx.sessionManager.getSessionId(), getCurrentSystemPrompt(event.messages));
    try {
      // Pi's world-state deltas must not override the fresh context inside the native window.
      const messages = await Promise.all(event.messages.map(async message => {
        if (message.role !== "system") return message;
        return prefixMessage(message);
      }));
      return { messages };
    } catch (error) { ctx.abort(); fail(ctx, error); throw error; }
  });
}
