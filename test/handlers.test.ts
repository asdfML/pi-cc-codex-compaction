// Handler-level regressions against the real Pi host modules (peer dependencies, not installed here).
// Uses the local managed Pi install; set PI_HOST_MODULES to another node_modules to override.
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { mkdtemp, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

const install = join(homedir(), ".pi/agent/install");
const root = process.env.PI_HOST_MODULES ?? (existsSync(join(install, "current-version"))
  ? join(install, "releases", readFileSync(join(install, "current-version"), "utf8").trim(), "node_modules") : "");
const skip = existsSync(join(root, "jiti")) ? false : "Pi host modules not found";

async function load() {
  const { createJiti } = await import(join(root, "jiti/lib/jiti.mjs"));
  const jiti = createJiti(import.meta.url, { interopDefault: false, alias: Object.fromEntries(
    ["pi-ai", "pi-coding-agent", "pi-agent-core"].map(n => [`@earendil-works/${n}`, join(root, "@earendil-works", n)])) });
  const repo = new URL("..", import.meta.url).pathname;
  return {
    core: { ...await import(join(root, "@earendil-works/pi-coding-agent/dist/index.js")),
      ...await import(join(root, "@earendil-works/pi-coding-agent/dist/core/compaction/compaction.js")) },
    claude: await jiti.import(join(repo, "extensions/claude-compaction.ts")),
    restore: await jiti.import(join(repo, "extensions/claude-context-restore.ts")),
    codex: await jiti.import(join(repo, "extensions/codex-native-compaction.ts")),
  };
}

const user = (text: string) => ({ role: "user", content: text, timestamp: 0 });
const entry = (id: string, message: unknown) => ({ type: "message", id, timestamp: "2026-10-16T00:00:00Z", message });
const chain = (branch: any[]) => branch.map((e, i) => ({ parentId: i ? branch[i - 1].id : null, timestamp: "2026-10-16T00:00:00Z", ...e }));
const checkpoint = (details: object = {}) => ({ type: "compaction", id: "c", summary: "summary", firstKeptEntryId: "tail",
  tokensBefore: 1, fromHook: true, details: { strategy: "claude-continuation-summary-v1", ...details } });

function host(branch: any[], complete = async (..._: any[]) => ({ stopReason: "stop", content: [{ type: "text", text: "<summary>ok</summary>" }] })) {
  const handlers: Record<string, Function> = {}, notes: string[] = [];
  const pi = { on: (n: string, f: Function) => { handlers[n] = f; }, getSettings: () => ({}), getCommands: () => [],
    events: { on: () => () => {}, emit() {} } };
  const ctx = { model: { provider: "claude-bridge", id: "test", contextWindow: 200_000 }, cwd: tmpdir(),
    ui: { notify: (m: string) => notes.push(m) }, getSystemPrompt: () => "system",
    sessionManager: { getBranch: () => branch, getSessionId: () => "s" }, modelRegistry: { complete } };
  return { pi, ctx, handlers, notes };
}

test("restore does not bring back a read excluded by context_edit", { skip }, async () => {
  const { core, restore } = await load();
  const path = join(await mkdtemp(join(tmpdir(), "restore-")), "secret.txt");
  await writeFile(path, "OMITTED_CONTENT");
  const branch = chain([
    entry("call", { role: "assistant", content: [{ type: "toolCall", id: "r1", name: "read", arguments: { path } }], timestamp: 0 }),
    entry("result", { role: "toolResult", toolCallId: "r1", toolName: "read", content: [{ type: "text", text: "OMITTED_CONTENT" }], isError: false, timestamp: 0 }),
    { type: "context_edit", id: "e1", targetId: "result", replacement: null },
    entry("tail", user("tail")),
    checkpoint(),
  ]);
  const h = host(branch);
  restore.default(h.pi);
  const result = await h.handlers.context_with_system({ messages: core.buildSessionProjection(branch).messages }, h.ctx);
  assert.ok(!JSON.stringify(result?.messages ?? []).includes("OMITTED_CONTENT"));
});

test("file lists carry over from the previous Claude checkpoint", { skip }, async () => {
  const { core, claude } = await load();
  const branch = chain([entry("old", user("old")), entry("tail", user("tail")),
    checkpoint({ readFiles: ["important.ts"], modifiedFiles: ["edited.ts"] }), entry("next", user("next")),
    entry("last", { role: "assistant", content: [{ type: "text", text: "x" }], timestamp: 0, usage: {}, stopReason: "stop" })]);
  const preparation = core.prepareCompaction(branch, { enabled: true, reserveTokens: 16_384, keepRecentTokens: 1 });
  const h = host(branch);
  claude.default(h.pi);
  const r = await h.handlers.session_before_compact({ preparation, branchEntries: branch, signal: new AbortController().signal }, h.ctx);
  assert.deepEqual([r.compaction.details.readFiles, r.compaction.details.modifiedFiles], [["important.ts"], ["edited.ts"]]);
});

test("oversized history is cut to the window and prompt-too-long is retried with a smaller budget", { skip }, async () => {
  const { claude } = await load();
  const sizes: number[] = [];
  const h = host(chain([entry("tail", user("tail"))]), async (_m, request) => {
    sizes.push(Buffer.byteLength(request.messages[0].content[0].text));
    return { stopReason: "error", errorMessage: "prompt is too long: 213462 tokens > 200000 maximum", content: [] };
  });
  claude.default(h.pi);
  const text = "0123456789".repeat(90_000); // 900k bytes of user text, beyond any tool-result truncation
  const preparation = { messagesToSummarize: [user(text)], turnPrefixMessages: [], isSplitTurn: false, firstKeptEntryId: "tail",
    fileOps: { read: new Set(), edited: new Set(), written: new Set() }, tokensBefore: 1 };
  const r = await h.handlers.session_before_compact({ preparation, branchEntries: [], signal: new AbortController().signal }, h.ctx);
  assert.deepEqual(r, { cancel: true });
  assert.equal(sizes.length, 3);
  assert.ok(sizes[0] < (200_000 - 8_192 - 10_000) * 4 && sizes[1] < sizes[0] && sizes[2] < sizes[1], String(sizes));
});

test("Codex 0.163.0 checkpoint estimate does not block re-compaction", { skip }, async () => {
  const { codex } = await load();
  const item = { type: "compaction", encrypted_content: "A".repeat(1_200_000) };
  assert.equal(codex.itemTokens(item), 100_000);
  assert.doesNotThrow(() => codex.trimToolOutputs([item], "", undefined, 200_000));
});
