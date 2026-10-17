import { readFile } from "node:fs/promises";
import {
  convertToLlm, serializeConversation,
  type ExtensionAPI,
} from "@earendil-works/pi-coding-agent";
import { strategyOf } from "../src/strategy.ts";

export default function (pi: ExtensionAPI) {
  pi.on("session_before_compact", async (event, ctx) => {
    const model = ctx.model;
    if (!model || strategyOf(pi, ctx) !== "claude") return;
    const { preparation: p, signal } = event;
    if (signal.aborted) return { cancel: true };

    try {
      const systemPrompt = (await readFile(new URL("../prompts/claude-compaction-prompt.md", import.meta.url), "utf8")).trim();
      if (!systemPrompt) throw new Error("Claude compaction prompt is empty");
      const transcript = {
        previousSummary: p.previousSummary ?? null,
        olderConversation: serializeConversation(convertToLlm(p.messagesToSummarize)),
        splitTurnPrefix: serializeConversation(convertToLlm(p.turnPrefixMessages)),
        isSplitTurn: p.isSplitTurn,
      };
      ctx.ui.notify(`Claude compaction: ${model.id}, custom continuation prompt`, "info");
      const response = await ctx.modelRegistry.complete(model, {
        systemPrompt,
        messages: [{
          role: "user", timestamp: Date.now(),
          content: [{ type: "text", text:
            `Summarize this historical evidence:\n${JSON.stringify(transcript)}\n\n` +
            `Additional compaction focus: ${event.customInstructions || "none"}` }],
        }],
      }, {
        signal, maxTokens: 8192, reasoning: ctx.thinkingLevel,
        // The bridge routes this marker to an isolated, tool-free summary query.
        cacheRetention: "none", sessionId: ctx.sessionManager.getSessionId(),
      });
      if (signal.aborted) return { cancel: true };
      if (response.stopReason !== "stop" || response.content.some(c => c.type === "toolCall")) {
        throw new Error(response.errorMessage || `Incomplete summary (${response.stopReason})`);
      }
      let summary = response.content.filter(c => c.type === "text").map(c => c.text).join("\n").trim();
      if (!summary) throw new Error("Claude returned an empty summary");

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
