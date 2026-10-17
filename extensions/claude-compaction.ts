import { readFile } from "node:fs/promises";
import { isContextOverflow } from "@earendil-works/pi-ai";
import {
  buildSessionProjection, calculateContextTokens, convertToLlm, estimateTokens, parseSkillBlock, serializeConversation, SettingsManager,
  type ExtensionAPI,
} from "@earendil-works/pi-coding-agent";
import { strategyOf } from "../src/strategy.ts";
import { formatUserMessages, recentUserMessages, serializeFull, userPrompts } from "../src/transcript.ts";
import { planClaudeCleanup } from "../src/claude-cleanup.ts";
import { immediateRefillCount, REFILL_LIMIT, type ClaudeCompactionTrigger } from "../src/claude-refill.ts";

const MAX_SUMMARY_TOKENS = 8192;

export default function (pi: ExtensionAPI) {
  pi.on("turn_end", (event, ctx) => {
    const model = ctx.model;
    if (!model || model.api === "pi-virtual" || model.provider !== "claude-bridge"
      || strategyOf(pi, ctx) !== "claude" || event.outcome !== "completed") return;
    const settings = SettingsManager.inMemory(pi.getSettings()).getCompactionSettings(model);
    if (!settings.enabled || event.entries.some(e => e.type !== "custom")) return;
    let supported = false;
    pi.events.emit("claude-bridge:context-edit-support", { version: 1, reply: (value: unknown) => {
      if (value && typeof value === "object" && "version" in value && "provider" in value)
        supported = value.version === 1 && value.provider === "claude-bridge";
    } });
    if (!supported) return;
    const message = event.message;
    if (message.role !== "assistant" || message.provider !== model.provider || message.model !== model.id
      || !message.usage || !["stop", "toolUse"].includes(message.stopReason)) return;
    const used = calculateContextTokens(message.usage);
    if (!Number.isFinite(used) || used <= 0) return;
    const projectedTokens = event.context.contextMessages.reduce((n, m) => n + estimateTokens(m), 0);
    // Usage includes restore's request-local resources. Current tool results arrived after that measurement.
    const pendingTokens = event.context.pendingMessages.reduce((n, m) => n + estimateTokens(m), 0);
    const tokens = pendingTokens + Math.max(projectedTokens, used + event.toolResults.reduce((n, m) => n + estimateTokens(m), 0));
    const readOnlyTools = new Set(["read", "Read", "grep", "find", "ls",
      ...pi.getAllTools().filter(t => t.annotations?.readOnlyHint === true).map(t => t.name)]);
    const plan = planClaudeCleanup({ branch: ctx.sessionManager.getBranch(),
      projected: event.context.contextEntries, drafts: event.entries, currentId: event.messageEntryId,
      readOnlyTools, tokens, contextWindow: model.contextWindow, reserveTokens: settings.reserveTokens });
    if (plan.action === "keep") return;
    ctx.ui.notify(`Claude cleanup cleared ${plan.entries.length} older tool output(s); original evidence remains in session history`, "info");
    return { entries: [...event.entries, ...plan.entries] };
  });

  pi.on("session_before_compact", async (event, ctx) => {
    const model = ctx.model;
    if (!model || strategyOf(pi, ctx) !== "claude") return;
    const { preparation: p, signal } = event;
    if (signal.aborted) return { cancel: true };
    const trigger: ClaudeCompactionTrigger = { version: 1, reason: event.reason ?? "manual", model: `${model.provider}/${model.id}` };
    if (model.api !== "pi-virtual" && event.reason === "threshold"
      && immediateRefillCount(event.branchEntries, trigger.model) >= REFILL_LIMIT) {
      ctx.ui.notify("Claude automatic work stopped after repeated immediate context refills. " +
        "Use /compact to summarize manually, reduce the next tool output, or switch models. Original evidence remains in session history.", "warning");
      ctx.abort();
      return { cancel: true };
    }

    try {
      const systemPrompt = (await readFile(new URL("../prompts/claude-compaction-prompt.md", import.meta.url), "utf8")).trim();
      if (!systemPrompt) throw new Error("Claude compaction prompt is empty");
      const older = convertToLlm(p.messagesToSummarize), prefix = convertToLlm(p.turnPrefixMessages);
      // Pi may cut inside a turn; showing the summarizer what stays verbatim keeps it from treating
      // already-answered requests in splitTurnPrefix as pending. Project the whole branch: the kept span
      // can start inside the previous compaction's tail, where a raw slice would replay that compaction.
      const projected = buildSessionProjection(event.branchEntries).entries;
      const keptAt = projected.findIndex(e => e.sourceEntry.id === p.firstKeptEntryId);
      const retainedMessages = keptAt < 0 ? [] : projected.slice(keptAt).flatMap(e => e.messages).filter(m => m.role !== "system");
      const retained = convertToLlm(retainedMessages);
      const sections = [older, prefix, retained];
      const build = ([o, pr, r]: string[]) => JSON.stringify({
        previousSummary: p.previousSummary ?? null,
        olderConversation: o, splitTurnPrefix: pr, isSplitTurn: p.isSplitTurn, retainedSuffix: r,
      });
      // Full tool results like Claude Code; Pi's truncating serializer when that cannot fit; then, like
      // Claude Code's prompt-too-long retry, the oldest history is dropped until the request fits.
      const fit = (budget: number) => {
        let parts = sections.map(serializeFull), mode = "full tool results";
        if (Buffer.byteLength(build(parts)) > budget) { parts = sections.map(serializeConversation); mode = "truncated tool results"; }
        for (let i = 0; i < parts.length; i++) {
          const excess = Buffer.byteLength(build(parts)) - budget;
          if (excess <= 0) break;
          // Dropping n characters removes at least n bytes; the slack covers the marker.
          const cut = Math.min(parts[i].length, excess + 100);
          parts[i] = `[${cut} oldest characters omitted to fit the summarizer]\n${parts[i].slice(cut)}`;
          mode = "oldest history dropped";
        }
        if (Buffer.byteLength(build(parts)) > budget) throw new Error("History cannot fit the summarizer window");
        return { transcript: build(parts), mode };
      };
      // Bytes, not characters: ~4 per token for ASCII, conservative for Cyrillic (2 bytes per character).
      let budget = (model.contextWindow - MAX_SUMMARY_TOKENS - 10_000) * 4 - Buffer.byteLength(systemPrompt);
      let response;
      for (let attempt = 0; ; attempt++) {
        const { transcript, mode } = fit(budget);
        ctx.ui.notify(`Claude compaction: ${model.id}, ${mode}`, "info");
        response = await ctx.modelRegistry.complete(model, {
          systemPrompt,
          messages: [{
            role: "user", timestamp: Date.now(),
            content: [{ type: "text", text:
              `Summarize this historical evidence:\n${transcript}\n\n` +
              `Additional compaction focus: ${event.customInstructions || "none"}` }],
          }],
        }, {
          signal, maxTokens: MAX_SUMMARY_TOKENS, reasoning: ctx.thinkingLevel,
          // The bridge routes this marker to an isolated, tool-free summary query.
          cacheRetention: "none", sessionId: ctx.sessionManager.getSessionId(),
        });
        // The byte estimate can undercount code-heavy text; Claude Code retries prompt-too-long the same way.
        if (signal.aborted || attempt === 2 || response.stopReason !== "error" || !isContextOverflow(response)) break;
        budget = Math.floor(budget * 0.8);
      }
      if (signal.aborted) return { cancel: true };
      if (response.stopReason !== "stop" || response.content.some(c => c.type === "toolCall")) {
        throw new Error(response.errorMessage || `Incomplete summary (${response.stopReason})`);
      }
      let summary = response.content.filter(c => c.type === "text").map(c => c.text).join("\n").trim();
      if (!summary) throw new Error("Claude returned an empty summary");
      const keepUsers = (pi.getSettings() as { "pi-cc-codex-compaction"?: { claude?: { retainedUserMessages?: number } } })
        ["pi-cc-codex-compaction"]?.claude?.retainedUserMessages;
      summary += formatUserMessages(recentUserMessages(p.previousSummary,
        userPrompts([...p.messagesToSummarize, ...p.turnPrefixMessages], parseSkillBlock),
        userPrompts(retainedMessages, parseSkillBlock),
        typeof keepUsers === "number" && Number.isInteger(keepUsers) ? keepUsers : 5));

      // Preserve Pi's file-operation metadata across subsequent compactions. Pi carries the previous
      // lists forward only for its own checkpoints, so merge ours here.
      const previous = event.branchEntries.findLast(e => e.type === "compaction")?.details as
        { readFiles?: unknown; modifiedFiles?: unknown } | undefined;
      const list = (value: unknown) => Array.isArray(value) ? value.filter(f => typeof f === "string") : [];
      const modified = new Set([...list(previous?.modifiedFiles), ...p.fileOps.edited, ...p.fileOps.written]);
      const readFiles = [...new Set([...list(previous?.readFiles), ...p.fileOps.read])].filter(f => !modified.has(f)).sort();
      const modifiedFiles = [...modified].sort();
      if (readFiles.length) summary += `\n\n<read-files>\n${readFiles.join("\n")}\n</read-files>`;
      if (modifiedFiles.length) summary += `\n\n<modified-files>\n${modifiedFiles.join("\n")}\n</modified-files>`;
      return { compaction: {
        summary, firstKeptEntryId: p.firstKeptEntryId, tokensBefore: p.tokensBefore,
        usage: response.usage,
        details: { readFiles, modifiedFiles, strategy: "claude-continuation-summary-v1", trigger },
      } };
    } catch (error) {
      if (!signal.aborted) ctx.ui.notify(
        `Claude compaction cancelled; history preserved: ${error instanceof Error ? error.message : String(error)}`,
        "error",
      );
      return { cancel: true };
    }
  });
}
