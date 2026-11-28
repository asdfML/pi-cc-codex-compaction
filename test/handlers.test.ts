// Handler-level regressions against the real Pi host modules (peer dependencies, not installed here).
// Uses the local managed Pi install; set PI_HOST_MODULES to another node_modules to override.
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";

const agent = process.env.PI_CODING_AGENT_DIR || join(homedir(), ".pi/agent");
const install = process.env.PI_MANAGED_INSTALL_ROOT || join(agent, "install");
const root = process.env.PI_HOST_MODULES ?? (existsSync(join(install, "current-version"))
  ? join(install, "releases", readFileSync(join(install, "current-version"), "utf8").trim(), "node_modules") : "");
const skip = existsSync(join(root, "jiti")) ? false : "Pi host modules not found";
const hostDist = join(root, "@earendil-works/pi-coding-agent/dist");
const repo = fileURLToPath(new URL("..", import.meta.url));

async function load() {
  const { createJiti } = await import(join(root, "jiti/lib/jiti.mjs"));
  const extensionView = join(hostDist, "core/extensions/pi-ai-extension-view.js");
  // Load factories for direct invocation, but resolve pi-ai like Pi's extension loader does.
  // Toolkit 0.22 imports legacy Type from this view, not from pi-ai's core entry.
  const jiti = createJiti(import.meta.url, { interopDefault: false, alias: {
    "@earendil-works/pi-ai": existsSync(extensionView) ? extensionView : join(root, "@earendil-works/pi-ai/dist/index.js"),
    "@earendil-works/pi-coding-agent": join(hostDist, "index.js"),
    "@earendil-works/pi-agent-core": join(root, "@earendil-works/pi-agent-core/dist/index.js"),
  } });
  return {
    core: { ...await import(join(hostDist, "index.js")),
      ...await import(join(hostDist, "core/compaction/compaction.js")) },
    claude: await jiti.import(join(repo, "extensions/claude-compaction.ts")),
    restore: await jiti.import(join(repo, "extensions/claude-context-restore.ts")),
    codex: await jiti.import(join(repo, "extensions/codex-native-compaction.ts")),
  };
}

test("the Pi extension loader loads every declared extension", { skip }, async () => {
  const { discoverAndLoadExtensions } = await import(join(hostDist, "index.js"));
  const { pi } = JSON.parse(readFileSync(join(repo, "package.json"), "utf8"));
  const paths = pi.extensions.map((path: string) => join(repo, path));
  const scratch = await mkdtemp(join(tmpdir(), "pi-compaction-loader-"));
  try {
    const { extensions, errors } = await discoverAndLoadExtensions(paths, scratch, scratch);
    assert.deepEqual(errors, []);
    assert.equal(extensions.length, paths.length);
  } finally {
    await rm(scratch, { recursive: true, force: true });
  }
});

const user = (text: string) => ({ role: "user", content: text, timestamp: 0 });
const entry = (id: string, message: unknown) => ({ type: "message", id, timestamp: "2026-10-16T00:00:00Z", message });
const chain = (branch: any[]) => branch.map((e, i) => ({ parentId: i ? branch[i - 1].id : null, timestamp: "2026-10-16T00:00:00Z", ...e }));
const checkpoint = (details: object = {}) => ({ type: "compaction", id: "c", summary: "summary", firstKeptEntryId: "tail",
  tokensBefore: 1, fromHook: true, details: { strategy: "claude-continuation-summary-v1", ...details } });

function host(branch: any[], complete = async (..._: any[]) => ({ stopReason: "stop", content: [{ type: "text", text: "<summary>ok</summary>" }] })) {
  const handlers: Record<string, Function> = {}, notes: string[] = [];
  const pi = { on: (n: string, f: Function) => { handlers[n] = f; }, getSettings: () => ({}), getCommands: () => [],
    getAllTools: () => [], events: { on: () => () => {}, emit(..._args: any[]) {} } };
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

test("restore invalidates cached resources after an edit and on branch rollback", { skip }, async () => {
  const { core, restore } = await load();
  const path = join(await mkdtemp(join(tmpdir(), "restore-edit-")), "public.txt");
  await writeFile(path, "PUBLIC_ARCHIVE");
  const branch = chain([
    entry("call", { role: "assistant", content: [{ type: "toolCall", id: "r1", name: "read", arguments: { path } }], timestamp: 0 }),
    entry("result", { role: "toolResult", toolCallId: "r1", toolName: "read", content: [{ type: "text", text: "PUBLIC_ARCHIVE" }], timestamp: 0 }),
    entry("tail", user("tail")), checkpoint(),
  ]);
  const h = host(branch);
  restore.default(h.pi);
  const first = await h.handlers.context_with_system({ messages: core.buildSessionProjection(branch).messages }, h.ctx);
  assert.match(JSON.stringify(first), /PUBLIC_ARCHIVE/);
  branch.push({ type: "context_edit", id: "edit", parentId: "c", timestamp: "", targetId: "result", replacement: null });
  const edited = await h.handlers.context_with_system({ messages: first.messages }, h.ctx);
  assert.ok(!JSON.stringify(edited).includes("PUBLIC_ARCHIVE"));
  assert.ok(!JSON.stringify(core.buildSessionProjection(branch).messages).includes("Resources reloaded"));
  branch.pop();
  const forked = await h.handlers.context_with_system({ messages: core.buildSessionProjection(branch).messages }, h.ctx);
  assert.match(JSON.stringify(forked), /PUBLIC_ARCHIVE/);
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

test("cleanup gates provider support, settings and chained drafts against the host", { skip }, async () => {
  const { core, claude } = await load();
  const assistant = (content: any[], input = 190_000) => ({ role: "assistant", content, provider: "claude-bridge", model: "test",
    api: "anthropic-messages", stopReason: "stop", timestamp: 0,
    usage: { input, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: input + 1 } });
  const branch = chain([
    entry("call", assistant([{ type: "toolCall", id: "r", name: "read", arguments: { path: "ordinary.txt" } }])),
    entry("result", { role: "toolResult", toolCallId: "r", toolName: "read", content: [{ type: "text", text: "public ".repeat(40_000) }], timestamp: 0 }),
    entry("observed", assistant([])), entry("current", assistant([])),
  ]);
  const h = host(branch);
  claude.default(h.pi);
  const projected = core.buildSessionProjection(branch);
  const event = { entries: [{ type: "custom", customType: "earlier", data: 1 }], messageEntryId: "current", outcome: "completed",
    message: branch.at(-1).message, toolResults: [], context: { contextEntries: projected.entries, contextMessages: projected.messages, pendingMessages: [] } };
  assert.equal(await h.handlers.turn_end(event, h.ctx), undefined);
  h.pi.events.emit = (_name: string, query: any) => query.reply({ version: 2, provider: "claude-bridge" });
  assert.equal(await h.handlers.turn_end(event, h.ctx), undefined);
  h.pi.events.emit = (_name: string, query: any) => query.reply({ version: 1, provider: "claude-bridge" });
  const replacement = await h.handlers.turn_end(event, h.ctx);
  assert.equal(replacement.entries.length, 2);
  assert.deepEqual(replacement.entries[0], event.entries[0]);
  assert.equal(replacement.entries[1].targetId, "result");
  assert.equal(await h.handlers.turn_end({ ...event, entries: replacement.entries }, h.ctx), undefined);
  assert.equal(await h.handlers.turn_end({ ...event, entries: [{ type: "custom_message", customType: "other", content: "new context", display: false }] }, h.ctx), undefined);
  assert.equal(await h.handlers.turn_end({ ...event, context: { ...event.context, pendingMessages: [user("queued ".repeat(40_000))] } }, h.ctx), undefined);
  for (const input of [0, Number.NaN, 260_000]) {
    const message = { ...event.message, usage: { ...event.message.usage, input, output: 0, totalTokens: input } };
    assert.equal(await h.handlers.turn_end({ ...event, message }, h.ctx), undefined,
      "invalid usage or restored request context beyond available reclaim must preserve evidence");
  }
  h.pi.getSettings = () => ({ "pi-cc-codex-compaction": { strategies: { "claude-bridge/*": "pi" } } });
  assert.equal(await h.handlers.turn_end(event, h.ctx), undefined);
  for (const settings of [
    { compaction: { enabled: false } },
    { compaction: { reserveTokens: 1000 } },
    { compaction: { reserveTokens: 100_000, modelOverrides: { "claude-bridge/test": { reserveTokens: 1000 } } } },
  ]) {
    h.pi.getSettings = () => settings;
    const resolved = core.SettingsManager.inMemory(settings).getCompactionSettings(h.ctx.model);
    assert.ok(!resolved.enabled || !core.shouldCompact(190_001, 200_000, resolved));
    assert.equal(await h.handlers.turn_end(event, h.ctx), undefined);
  }
  h.pi.getSettings = () => ({});
  h.pi.events.emit = () => {};
  assert.equal(await h.handlers.turn_end(event, h.ctx), undefined, "capability is queried again rather than cached");
  h.pi.events.emit = (_name: string, query: any) => query.reply({ version: 1, provider: "claude-bridge" });
  for (const model of [{ ...h.ctx.model, provider: "anthropic" }, { ...h.ctx.model, api: "pi-virtual" }]) {
    assert.equal(await h.handlers.turn_end(event, { ...h.ctx, model }), undefined);
  }
});

test("private Bridge hooks gate cleanup, mark committed edits only, and survive opt-out or strategy changes", { skip }, async () => {
  const registry = Symbol.for("claude-bridge:markRebuildHooks");
  const had = Object.hasOwn(globalThis, registry), saved = Reflect.get(globalThis, registry);
  try {
    const { core, claude } = await load();
    const marks: unknown[][] = [];
    Reflect.set(globalThis, registry, new Set([(...args: unknown[]) => { marks.push(args); }]));
    const assistant = (content: any[]) => ({ role: "assistant", content, provider: "claude-bridge", model: "test",
      api: "anthropic-messages", stopReason: "stop", timestamp: 0,
      usage: { input: 190_000, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 190_001 } });
    const branch = chain([
      entry("call", assistant([{ type: "toolCall", id: "r", name: "read", arguments: { path: "ordinary.txt" } }])),
      entry("result", { role: "toolResult", toolCallId: "r", toolName: "read", content: [{ type: "text", text: "public ".repeat(40_000) }], timestamp: 0 }),
      entry("observed", assistant([])), entry("current", assistant([])),
    ]);
    const h = host(branch);
    let aborted = 0;
    const ctx = { ...h.ctx, abort: () => { aborted++; } };
    claude.default(h.pi);
    const projected = core.buildSessionProjection(branch);
    const event = { entries: [], messageEntryId: "current", outcome: "completed", message: branch.at(-1).message, toolResults: [],
      context: { contextEntries: projected.entries, contextMessages: projected.messages, pendingMessages: [] } };

    const plan = await h.handlers.turn_end(event, ctx);
    assert.equal(plan.entries.length, 1, "the private registry makes an otherwise eligible cleanup possible");
    await h.handlers.context({ messages: [] }, ctx);
    assert.deepEqual(marks, [], "planned drafts that are not on the branch are not marked");

    h.pi.getSettings = () => ({ "pi-cc-codex-compaction": { claude: { cleanup: false } } });
    assert.equal(await h.handlers.turn_end(event, ctx), undefined, "explicit false disables new cleanup");
    for (const cleanup of ["false", 0, null]) {
      h.pi.getSettings = () => ({ "pi-cc-codex-compaction": { claude: { cleanup } } });
      assert.equal((await h.handlers.turn_end(event, ctx)).entries.length, 1, `${JSON.stringify(cleanup)} is not an opt-out`);
    }

    branch.push({ type: "context_edit", id: "edit", parentId: "current", timestamp: "", targetId: "result", replacement: plan.entries[0].replacement });
    await h.handlers.context({ messages: [] }, ctx);
    await h.handlers.context({ messages: [] }, ctx);
    assert.deepEqual(marks.map(m => m[0]), ["s"], "the committed edit is marked once for the owning session");

    h.pi.getSettings = () => ({ "pi-cc-codex-compaction": { strategies: { "claude-bridge/*": "pi" }, claude: { cleanup: false } } });
    const fresh = host(branch);
    fresh.pi.getSettings = h.pi.getSettings;
    claude.default(fresh.pi);
    const tool = { role: "toolResult", toolCallId: "r", toolName: "read", content: [], isError: false, timestamp: 0 };
    const messages = [user("task"), tool];
    const continued = await fresh.handlers.context({ messages }, { ...fresh.ctx, abort: () => { aborted++; } });
    assert.equal(marks.length, 2, "already committed edits synchronize despite opt-out and a changed strategy");
    assert.deepEqual(continued.messages.slice(0, 2), messages);
    assert.equal(continued.messages.length, 3, "one transient continuation after the marked tool-result tail");
    assert.equal(continued.messages[2].role, "user");
    assert.equal(messages.length, 2, "the event's own array is not mutated");
    const retried = await fresh.handlers.context({ messages }, { ...fresh.ctx, abort: () => { aborted++; } });
    assert.deepEqual(retried.messages, continued.messages);
    assert.equal(marks.length, 2);
    assert.equal(await fresh.handlers.context({ messages: [user("task"), tool, user("steer")] }, { ...fresh.ctx, abort: () => { aborted++; } }), undefined);

    const codex = host(branch);
    codex.ctx.model = { provider: "openai-codex", id: "gpt-6-astra", api: "openai-codex-responses", contextWindow: 100 } as typeof codex.ctx.model;
    claude.default(codex.pi);
    await codex.handlers.context({ messages: [] }, { ...codex.ctx, abort: () => { aborted++; } });
    assert.equal(marks.length, 2, "Codex sessions never reach Bridge hooks");

    await fresh.handlers.session_shutdown({ type: "session_shutdown", reason: "quit" });
    await fresh.handlers.context({ messages: [] }, { ...fresh.ctx, abort: () => { aborted++; } });
    assert.equal(marks.length, 3, "shutdown clears owned acknowledgements");
    assert.equal(aborted, 0);
  } finally {
    if (had) Reflect.set(globalThis, registry, saved); else Reflect.deleteProperty(globalThis, registry);
  }
});

test("refill guard aborts threshold continuation but allows manual and overflow summaries", { skip }, async () => {
  const { claude } = await load();
  const branch = chain([entry("tail", user("tail")), ...[0, 1, 2].map(n => ({ ...checkpoint(), id: `c${n}`,
    details: { strategy: "claude-continuation-summary-v1", trigger: { version: 1, reason: "threshold", model: "claude-bridge/test" } } }))]);
  let summaries = 0, aborted = 0;
  const h = host(branch, async () => { summaries++; return { stopReason: "stop", content: [{ type: "text", text: "public summary" }] }; });
  const ctx = { ...h.ctx, abort: () => { aborted++; } };
  claude.default(h.pi);
  const event = { branchEntries: branch, signal: new AbortController().signal, reason: "threshold",
    preparation: { messagesToSummarize: [user("old")], turnPrefixMessages: [], firstKeptEntryId: "tail", tokensBefore: 10,
      fileOps: { read: new Set(), edited: new Set(), written: new Set() } } };
  assert.deepEqual(await h.handlers.session_before_compact(event, ctx), { cancel: true });
  assert.equal(aborted, 1);
  assert.equal(summaries, 0);
  for (const reason of ["manual", "overflow"]) {
    const result = await h.handlers.session_before_compact({ ...event, reason }, ctx);
    assert.equal(result.compaction.details.trigger.reason, reason);
    assert.equal(result.compaction.details.trigger.model, "claude-bridge/test");
  }
  assert.equal(summaries, 2);
  assert.equal(aborted, 1);
  const controller = new AbortController(); controller.abort();
  assert.deepEqual(await h.handlers.session_before_compact({ ...event, signal: controller.signal }, ctx), { cancel: true });
  assert.equal(aborted, 1);
});

test("Codex 0.163.0 checkpoint estimate does not block re-compaction", { skip }, async () => {
  const { codex } = await load();
  const item = { type: "compaction", encrypted_content: "A".repeat(1_200_000) };
  assert.equal(codex.itemTokens(item), 100_000);
  assert.doesNotThrow(() => codex.trimToolOutputs([item], "", undefined, 200_000));
});

const hugeText = "x".repeat(2_000);
const toolTail = () => [
  { role: "user", content: [{ type: "input_text", text: "keep me" }] },
  { type: "function_call", call_id: "call_a", name: "read", arguments: "{}" },
  { type: "function_call_output", call_id: "call_a", output: hugeText },
  { type: "custom_tool_call_output", call_id: "call_b", output: hugeText },
  { type: "tool_search_output", call_id: "call_c", tools: [{ name: "t", description: hugeText }] },
];

test("over-budget estimate with a non-tool tail returns unchanged cloned input for the remote call to judge", { skip }, async () => {
  const { codex } = await load();
  const input = [...toolTail(), { role: "assistant", content: [{ type: "output_text", text: hugeText }] }];
  const before = structuredClone(input);
  const result = codex.trimToolOutputs(input, "", undefined, 100);
  assert.deepEqual(result, before);
  assert.notEqual(result, input);
  assert.notEqual(result[0], input[0]);
  assert.deepEqual(input, before);
});

test("only the trailing tool outputs are rewritten and call IDs are kept", { skip }, async () => {
  const { codex } = await load();
  const input = toolTail();
  const before = structuredClone(input);
  const result = codex.trimToolOutputs(input, "", undefined, 100);
  assert.deepEqual(input, before, "source is not mutated");
  assert.deepEqual(result.slice(0, 2), before.slice(0, 2), "user message and call are untouched");
  assert.deepEqual(result.slice(2).map((i: any) => i.call_id), ["call_a", "call_b", "call_c"]);
  assert.match(result[2].output, /truncated/);
  assert.match(result[3].output, /truncated/);
  assert.deepEqual(result[4].tools, []);
  assert.throws(() => codex.trimToolOutputs(input, "", undefined, 0), /Missing compaction context window/);
  assert.throws(() => codex.trimToolOutputs(input, "", undefined, Number.NaN), /Missing compaction context window/);
});

for (const fallback of [false, true]) {
  test(`a remote rejection after best-effort trimming cancels compaction${fallback ? " even if the toolkit returns a text fallback" : ""}`, { skip }, async () => {
    const { codex } = await load();
    const sent: any[] = [];
    let remote: any, beforeCompact: any;
    const pi = { on: (name: string, handler: any) => { if (name === "session_before_compact") beforeCompact = handler; },
      getSettings: () => ({}), getCommands: () => [], getAllTools: () => [], events: { on: () => () => {}, emit() {} } };
    const registerToolkit = (wrapped: any, options: any) => {
      remote = options.remoteCompact;
      wrapped.on("session_before_compact", async (event: any) => {
        const input = [...toolTail(), { role: "assistant", content: [{ type: "output_text", text: hugeText }] }];
        const result = await remote({ signal: event.signal, settings: {}, runtime: { currentModel: { contextWindow: 100 } },
          request: { input, instructions: "", tools: undefined } });
        if (result.ok) return { compaction: {} };
        return fallback ? { compaction: { summary: "text fallback", firstKeptEntryId: "x", tokensBefore: 1, details: {} } } : { cancel: true };
      });
    };
    const rejected = { ok: false, reason: "non-2xx", status: 400, errorCode: "context_length_exceeded" };
    codex.default(pi, { registerToolkit, remoteCompact: async (options: any) => { sent.push(options.request.input); return rejected; } });
    const notes: string[] = [];
    const model = { provider: "openai-codex", id: "gpt-6-astra", api: "openai-codex-responses", contextWindow: 100 };
    const ctx = { model, ui: { notify: (m: string) => notes.push(m) }, getSystemPrompt: () => "system",
      sessionManager: { getBranch: () => [], buildSessionProjection: () => ({ messages: [] }) } };
    const result = await beforeCompact({ signal: new AbortController().signal }, ctx);
    assert.deepEqual(result, { cancel: true });
    assert.equal(sent.length, 1, "the remote service was asked even though the estimate exceeds the window");
    assert.equal(sent[0].length, 6);
    if (fallback) assert.match(notes.join("\n"), /text fallback rejected; context preserved/);
    else assert.deepEqual(notes, [], "the toolkit's own cancellation is passed through unchanged");
  });
}
