import { readFile } from "node:fs/promises";
import {
  buildSessionProjection, convertToLlm, parseSkillBlock, serializeConversation,
  type ExtensionAPI,
} from "@earendil-works/pi-coding-agent";
import { strategyOf } from "../src/strategy.ts";
import { formatUserMessages, recentUserMessages, serializeFull, userPrompts } from "../src/transcript.ts";

const MAX_SUMMARY_TOKENS = 8192;

export default function (pi: ExtensionAPI) {
  pi.on("session_before_compact", async (event, ctx) => {
    const model = ctx.model;
    if (!model || strategyOf(pi, ctx) !== "claude") return;
    const { preparation: p, signal } = event;
    if (signal.aborted) return { cancel: true };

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
      const build = (serialize: typeof serializeFull) => JSON.stringify({
        previousSummary: p.previousSummary ?? null,
        olderConversation: serialize(older),
        splitTurnPrefix: serialize(prefix),
        isSplitTurn: p.isSplitTurn,
        retainedSuffix: serialize(retained),
      });
      // Full tool results like Claude Code; Pi's truncating serializer only when that cannot fit.
      // Bytes, not characters: ~4 per token for ASCII, conservative for Cyrillic (2 bytes per character).
      const budget = (model.contextWindow - MAX_SUMMARY_TOKENS - 10_000) * 4 - Buffer.byteLength(systemPrompt);
      let transcript = build(serializeFull), mode = "full tool results";
      if (Buffer.byteLength(transcript) > budget) { transcript = build(serializeConversation); mode = "truncated tool results"; }
      ctx.ui.notify(`Claude compaction: ${model.id}, ${mode}`, "info");
      const response = await ctx.modelRegistry.complete(model, {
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
      if (signal.aborted) return { cancel: true };
      if (response.stopReason !== "stop" || response.content.some(c => c.type === "toolCall")) {
        throw new Error(response.errorMessage || `Incomplete summary (${response.stopReason})`);
      }
      let summary = response.content.filter(c => c.type === "text").map(c => c.text).join("\n").trim();
      if (!summary) throw new Error("Claude returned an empty summary");
      const keepUsers = (pi.getSettings() as Record<string, any>)["pi-cc-codex-compaction"]?.claude?.retainedUserMessages;
      summary += formatUserMessages(recentUserMessages(p.previousSummary,
        userPrompts([...p.messagesToSummarize, ...p.turnPrefixMessages], parseSkillBlock),
        userPrompts(retainedMessages, parseSkillBlock),
        Number.isInteger(keepUsers) ? keepUsers : 5));

      // Preserve Pi's file-operation metadata across subsequent compactions.
      const modified = new Set([...p.fileOps.edited, ...p.fileOps.written]);
      const readFiles = [...p.fileOps.read].filter(f => !modified.has(f)).sort();
      const modifiedFiles = [...modified].sort();
      if (readFiles.length) summary += `\n\n<read-files>\n${readFiles.join("\n")}\n</read-files>`;
      if (modifiedFiles.length) summary += `\n\n<modified-files>\n${modifiedFiles.join("\n")}\n</modified-files>`;
      return { compaction: {
        summary, firstKeptEntryId: p.firstKeptEntryId, tokensBefore: p.tokensBefore,
        usage: response.usage,
        details: { readFiles, modifiedFiles, strategy: "claude-continuation-summary-v1" },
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
