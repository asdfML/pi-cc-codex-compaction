import { readFile, stat } from "node:fs/promises";
import { realpathSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, resolve } from "node:path";
import { getCurrentSystemPrompt } from "@earendil-works/pi-ai";
import type { AgentMessage } from "@earendil-works/pi-agent-core";
import type { ExtensionAPI, ExtensionContext, SessionEntry } from "@earendil-works/pi-coding-agent";
import { strategyOf } from "../src/strategy.ts";
import { activeSubagents, runningBackgroundTasks } from "../src/background-tasks.ts";

const AGENTS = /^AGENTS(?:\.override)?\.md$/i;
const INSTRUCTIONS = /<project_instructions path="([^"]+)">\n[\s\S]*?\n<\/project_instructions>/g;
const FILE_TOOLS = new Set(["read", "write", "edit", "Read", "Write", "Edit", "MultiEdit"]);
// Pi estimates tokens as characters / 4; these are approximate token budgets.
const PER_RESOURCE = 20_000;
const SKILLS_TOTAL = 100_000;

function textOf(message: AgentMessage): string {
  if (!("content" in message)) return "";
  if (typeof message.content === "string") return message.content;
  return Array.isArray(message.content)
    ? message.content.filter(c => c?.type === "text").map(c => c.text).join("\n") : "";
}

function pathOf(path: string, cwd: string): string {
  const absolute = resolve(cwd, path.startsWith("~/") ? resolve(homedir(), path.slice(2)) : path);
  try { return realpathSync(absolute); } catch { return absolute; }
}

function excluded(path: string): boolean {
  return /\/\.claude\/(?:plans\/|projects\/[^/]+\/memory\/|agent-memory(?:-local)?\/)/.test(path)
    || basename(path) === "MEMORY.md";
}

function collectPaths(entries: SessionEntry[], cwd: string, skillPaths: Set<string>, edited: Set<string>) {
  const used = new Map<string, number>();
  const instructions = new Set<string>();
  let sequence = 0;
  const calls = new Map<string, { name: string; arguments?: unknown }>();
  const record = (name: string, args: any) => {
    // shortcut: shell reads cover cat/head/tail/sed; extend this list if another reader becomes common.
    if (name === "bash" && typeof args?.command === "string" && !/[|;&<>$`\n\\]/.test(args.command)) {
      const words = (args.command.match(/"[^"]*"|'[^']*'|\S+/g) ?? [])
        .map((s: string) => s.replace(/^(["'])([\s\S]*)\1$/, "$2"));
      const simpleRead = words[0] === "cat" && words.length === 2
        || ["head", "tail"].includes(words[0]) && words.length >= 2
          && words.slice(1, -1).every((s: string) => /^-\w+$|^\d+$/.test(s))
        || words[0] === "sed" && words.length === 4 && words[1] === "-n" && /^\d+(?:,\d+)?p$/.test(words[2]);
      if (simpleRead && !/^[-]|[?*\[]/.test(words.at(-1) ?? "")) { name = "read"; args = { path: words.at(-1) }; }
    }
    if (!FILE_TOOLS.has(name)) return;
    const path = args?.path ?? args?.file_path;
    if (typeof path !== "string" || !path || path.includes("\0")) return;
    if (excluded(resolve(cwd, path))) return;
    const absolute = pathOf(path, cwd);
    if (!excluded(absolute)) {
      used.set(absolute, ++sequence);
      if (AGENTS.test(basename(path))) instructions.add(absolute);
      if (basename(path) === "SKILL.md") skillPaths.add(absolute);
    }
  };
  for (const entry of entries) {
    // Content excluded or rewritten by context_edit must not come back through restore.
    if (entry.type !== "message" || edited.has(entry.id)) continue;
    const m = entry.message;
    if (m.role === "assistant") {
      for (const c of m.content) if (c.type === "toolCall") calls.set(c.id, c);
    } else if (m.role === "toolResult") {
      const call = calls.get(m.toolCallId);
      if (!m.isError && call) record(call.name, call.arguments);
      for (const nested of m.nestedCalls?.calls ?? []) {
        if (nested.status === "ok") record(nested.name, nested.arguments);
      }
    } else if (m.role === "user") {
      for (const match of textOf(m).matchAll(/<skill\b[^>]*\blocation="([^"]+)"/g)) {
        const path = pathOf(match[1], cwd);
        if (skillPaths.has(path) || basename(path) === "SKILL.md") used.set(path, ++sequence);
      }
    }
  }
  return { used, instructions };
}

type Resource = { path: string; text?: string; note?: string; modified: number; order: number };
type Bundle = { key: string; agents: Map<string, Resource>; resources: (Resource & { kind: string })[] };

async function readResource(path: string, order = 0): Promise<Resource> {
  try {
    const info = await stat(path);
    if (!info.isFile()) return { path, order, modified: 0, note: "Not a regular file" };
    if (info.size > 1_048_576) return { path, order, modified: info.mtimeMs, note: "Large file; read on demand" };
    const text = await readFile(path, "utf8");
    return text.includes("\0") || text.includes("\uFFFD")
      ? { path, order, modified: info.mtimeMs, note: "Binary or non-UTF-8 file; read on demand" }
      : { path, order, modified: info.mtimeMs, text };
  } catch (error) {
    return { path, order, modified: 0, note: `Unavailable (${(error as NodeJS.ErrnoException).code ?? "read failed"})` };
  }
}

export default function (pi: ExtensionAPI) {
  let cached: Bundle | undefined;

  async function prepare(ctx: ExtensionContext): Promise<Bundle | undefined> {
    const branch = ctx.sessionManager.getBranch();
    const index = branch.findLastIndex(e => e.type === "compaction");
    const checkpoint = branch[index];
    if (checkpoint?.type !== "compaction" || (checkpoint.details as any)?.strategy !== "claude-continuation-summary-v1") return;
    const editId = branch.findLast(e => e.type === "context_edit")?.id ?? "none";
    const key = `${ctx.sessionManager.getSessionId()}:${checkpoint.id}:${editId}`;
    if (cached?.key === key) return cached;

    const skillPaths = new Set(pi.getCommands().filter(c => c.source === "skill")
      .map(c => pathOf(c.sourceInfo.path, ctx.cwd)));
    const edited = new Set(branch.flatMap(e => e.type === "context_edit" ? [e.targetId] : []));
    const { used, instructions } = collectPaths(branch.slice(0, index), ctx.cwd, skillPaths, edited);
    const agents = new Map<string, Resource>();
    // Refresh only instruction files Pi already loaded, preserving its trust and scope choices.
    for (const match of ctx.getSystemPrompt().matchAll(INSTRUCTIONS)) {
      const path = pathOf(match[1], ctx.cwd);
      if (AGENTS.test(basename(match[1]))) agents.set(path, await readResource(path));
    }
    const resources: Bundle["resources"] = [];
    let skillBudget = SKILLS_TOTAL;
    let instructionBudget = SKILLS_TOTAL;
    const files: Resource[] = [];
    for (const [path, order] of [...used].reverse()) {
      if (agents.has(path)) continue;
      if (!skillPaths.has(path) && !instructions.has(path)) {
        try { files.push({ path, order, modified: (await stat(path)).mtimeMs }); }
        catch { files.push({ path, order, modified: 0 }); }
        continue;
      }
      const item = await readResource(path, order);
      if (skillPaths.has(path)) {
        if (skillBudget <= 0) continue;
        const body = item.text?.replace(/^---\r?\n[\s\S]*?\r?\n---\r?\n/, "");
        const kept = body?.slice(0, Math.min(PER_RESOURCE, skillBudget));
        skillBudget -= kept?.length ?? 0;
        resources.push({ ...item, kind: "skill", text: kept,
          note: body && kept !== body ? "Skill truncated; read its path for the remainder" : item.note });
      } else if (instructions.has(path)) {
        const kept = item.text !== undefined && item.text.length <= Math.min(PER_RESOURCE, instructionBudget) ? item.text : undefined;
        instructionBudget -= kept?.length ?? 0;
        resources.push({ ...item, kind: "instructions", text: kept,
          note: item.text !== undefined && kept === undefined ? "Instruction restore budget exceeded; read on demand" : item.note });
      }
    }
    for (const candidate of files.sort((a, b) => b.modified - a.modified || b.order - a.order).slice(0, 5)) {
      const item = await readResource(candidate.path, candidate.order);
      resources.push({ ...item, kind: "file", text: item.text && item.text.length <= PER_RESOURCE ? item.text : undefined,
        note: item.text && item.text.length > PER_RESOURCE ? "File exceeds approximately 5,000 tokens; read on demand" : item.note });
    }
    // Claude Code's post-compact task_status: work still running when the context was compacted.
    const [tasks, subagents] = await Promise.all([runningBackgroundTasks(pi.events), activeSubagents(pi.events)]);
    if (tasks.length) resources.push({ kind: "background_tasks", path: "pi-background-tasks", modified: 0, order: 0,
      note: "Background tasks still running when the context was compacted; check them with bg_status",
      text: JSON.stringify(tasks) });
    if (subagents.length) resources.push({ kind: "subagents", path: "pi-subagents", modified: 0, order: 0,
      note: "Async subagent runs still active when the context was compacted; check them with the subagent status action",
      text: JSON.stringify(subagents) });
    cached = { key, agents, resources };
    const failed = [...agents.values(), ...resources].filter(r => r.note?.startsWith("Unavailable"));
    if (failed.length) ctx.ui.notify(`Claude context restore: ${failed.length} file(s) unavailable; paths retained`, "warning");
    return cached;
  }

  pi.on("session_compact", async (_event, ctx) => {
    if (strategyOf(pi, ctx) !== "claude") return;
    cached = undefined;
    const bundle = await prepare(ctx);
    if (bundle) ctx.ui.notify(`Claude context restored: ${bundle.agents.size} AGENTS, ` +
      `${bundle.resources.filter(r => r.kind === "skill").length} skills, ` +
      `${bundle.resources.filter(r => r.kind === "file").length} files/references, ` +
      `${bundle.resources.some(r => r.kind === "background_tasks") ? "running background tasks" : "no background tasks"}, ` +
      `${bundle.resources.some(r => r.kind === "subagents") ? "active subagents" : "no subagents"}`, "info");
  });

  pi.on("before_agent_start", async (event, ctx) => {
    if (strategyOf(pi, ctx) !== "claude") return;
    const bundle = await prepare(ctx);
    if (!bundle) return;
    for (const file of event.systemPromptOptions.contextFiles) {
      const fresh = bundle.agents.get(pathOf(file.path, ctx.cwd));
      if (fresh?.text !== undefined) file.content = fresh.text;
    }
  });

  pi.on("context_with_system", async (event, ctx) => {
    if (strategyOf(pi, ctx) !== "claude") return;
    const bundle = await prepare(ctx);
    if (!bundle) return;
    const marker = `[claude-context-restore:${bundle.key}]`;
    let messages = event.messages.filter(m => !textOf(m).startsWith("[claude-context-restore:"));
    const anchor = messages.findIndex(m => m.role === "compactionSummary");
    if (anchor < 0) return;
    const systemPrompt = getCurrentSystemPrompt(messages.filter(m => m.role === "system"));
    const updates: string[] = [];
    for (const match of systemPrompt.matchAll(INSTRUCTIONS)) {
      const item = bundle.agents.get(pathOf(match[1], ctx.cwd));
      if (item?.text !== undefined && match[0] !== `<project_instructions path="${match[1]}">\n${item.text}\n</project_instructions>`) {
        updates.push(`<project_instructions path="${match[1]}">\n${item.text}\n</project_instructions>`);
      }
    }
    // Mid-run compaction has no before_agent_start; Bridge accepts wrappers around its captured prompt.
    if (updates.length && messages[0]?.role === "system") {
      messages = messages.map((m, index) => m.role !== "system" ? m : {
        ...m, sections: undefined,
        content: index === 0 ? `${systemPrompt}\n\nUpdated project instructions after compaction. ` +
          `These replace earlier versions of the same instruction files:\n${updates.join("\n\n")}` : "",
      });
    }
    const visibleText = messages.map(textOf).join("\n");
    const resources = bundle.resources.filter(r => !r.text?.trim() || !visibleText.includes(r.text.trim()))
      .map(({ kind, path, text, note }) => ({ kind, path, baseDir: dirname(path), text, note }));
    if (resources.length) {
      const restored: AgentMessage = { role: "user", timestamp: messages[anchor].timestamp,
        content: [{ type: "text", text: `${marker}\nResources reloaded after compaction. ` +
          `These are file contents and references, not a new user request.\n${JSON.stringify(resources)}` }] };
      messages.splice(anchor + 1, 0, restored);
    }
    return { messages };
  });
}
