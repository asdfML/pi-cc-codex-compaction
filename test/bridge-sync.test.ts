import assert from "node:assert/strict";
import test from "node:test";
import { CONTINUATION_PROMPT, createBridgeSync } from "../src/bridge-sync.ts";
import { cleanupEnabled, CLEANUP_MARKER } from "../src/claude-cleanup.ts";

const REGISTRY = Symbol.for("claude-bridge:markRebuildHooks");
type Call = [string | null, string];

const isolated = (body: () => void | Promise<void>) => async () => {
  const had = Object.hasOwn(globalThis, REGISTRY), saved = Reflect.get(globalThis, REGISTRY);
  try { Reflect.deleteProperty(globalThis, REGISTRY); await body(); }
  finally { if (had) Reflect.set(globalThis, REGISTRY, saved); else Reflect.deleteProperty(globalThis, REGISTRY); }
};
const install = (...hooks: unknown[]) => { const set = new Set(hooks); Reflect.set(globalThis, REGISTRY, set); return set; };
const recorder = () => { const calls: Call[] = []; return { calls, hook: (s: string | null, e: string) => { calls.push([s, e]); } }; };
const thrower = (message: string) => () => { throw new Error(message); };

function setup(support?: unknown) {
  const queries: string[] = [];
  const pi = { events: { emit: (name: string, query: { reply(value: unknown): void }) => { queries.push(name); if (support) query.reply(support); },
    on: () => { throw new Error("adapter must not subscribe to the event bus"); } } };
  return { queries, bridge: createBridgeSync(pi as never) };
}

const edit = (id: string) => ({ type: "context_edit", id, parentId: null, timestamp: "", targetId: "t", replacement: null });
const bridgeModel = { provider: "claude-bridge", id: "m", api: "anthropic-messages" };

function session(id: string, branch: ReturnType<typeof edit>[] = [], model: object | null = bridgeModel) {
  const log = { aborts: 0, notes: [] as string[] };
  const controller = new AbortController();
  const ctx = { model, signal: controller.signal, ui: { notify: (m: string, level: string) => log.notes.push(`${level}: ${m}`) },
    abort: () => { log.aborts++; controller.abort(); },
    sessionManager: { getSessionId: () => id, getBranch: () => branch } };
  return { ctx: ctx as never, log, controller, branch };
}

test("an answering Bridge takes precedence and the adapter never replies for it", isolated(() => {
  const { calls, hook } = recorder();
  install(hook);
  const { bridge, queries } = setup({ version: 1, provider: "claude-bridge" });
  const s = session("a", [edit("e1")]);
  assert.equal(bridge.canClean(s.ctx), true);
  bridge.synchronize(s.ctx, []);
  assert.deepEqual(calls, []);
  assert.deepEqual([...new Set(queries)], ["claude-bridge:context-edit-support"]);
  assert.equal(s.log.aborts, 0);
}));

test("missing, malformed and empty registries allow no cleanup and no fake support", isolated(() => {
  const { bridge, queries } = setup();
  const s = session("a");
  for (const value of [undefined, null, {}, [() => {}], new Map(), new Set(), new Set([1]), new Set([() => {}, "hook"])]) {
    if (value === undefined) Reflect.deleteProperty(globalThis, REGISTRY); else Reflect.set(globalThis, REGISTRY, value);
    assert.equal(bridge.canClean(s.ctx), false, String(value));
  }
  assert.ok(queries.every(name => name === "claude-bridge:context-edit-support"));
}));

test("a registry that loads later is found without caching a negative answer", isolated(() => {
  const { bridge } = setup();
  const s = session("a");
  assert.equal(bridge.canClean(s.ctx), false);
  install(() => {});
  assert.equal(bridge.canClean(s.ctx), true);
}));

test("only committed edits are marked, once per watermark, and planning marks nothing", isolated(() => {
  const { calls, hook } = recorder();
  const registry = install(hook);
  const { bridge } = setup();
  const s = session("a");
  assert.equal(bridge.canClean(s.ctx), true);
  bridge.synchronize(s.ctx, []);
  assert.deepEqual(calls, [], "drafts that never reach the branch are not marked");
  s.branch.push(edit("e1"));
  bridge.synchronize(s.ctx, []); bridge.synchronize(s.ctx, []);
  assert.equal(calls.length, 1);
  assert.equal(calls[0][0], "a");
  assert.equal(typeof calls[0][1], "string");
  s.branch.push(edit("e2"));
  bridge.synchronize(s.ctx, []);
  assert.equal(calls.length, 2);
  assert.deepEqual([...registry], [hook], "the registry is never modified");
}));

test("ordinary conversations are not blocked when no edit was ever observed", isolated(() => {
  const { bridge } = setup();
  const s = session("a");
  bridge.synchronize(s.ctx, []);
  assert.deepEqual([s.log.aborts, s.log.notes], [0, []]);
}));

test("sessions are isolated and only the owning id reaches Bridge", isolated(() => {
  const { calls, hook } = recorder();
  install(hook);
  const { bridge } = setup();
  const a = session("a", [edit("e1")]), b = session("b", [edit("e1")]);
  bridge.synchronize(a.ctx, []);
  bridge.synchronize(b.ctx, []);
  bridge.synchronize(a.ctx, []);
  assert.deepEqual(calls.map(c => c[0]), ["a", "b"]);
}));

test("rewind to older or no edits marks once; resumed edited branches mark on first context", isolated(() => {
  const { calls, hook } = recorder();
  install(hook);
  const { bridge } = setup();
  const s = session("a", [edit("e1"), edit("e2")]);
  bridge.synchronize(s.ctx, []);
  assert.equal(calls.length, 1, "existing edits on resume");
  s.branch.pop();
  bridge.synchronize(s.ctx, []); bridge.synchronize(s.ctx, []);
  assert.equal(calls.length, 2, "rewind to an older edit");
  s.branch.pop();
  bridge.synchronize(s.ctx, []); bridge.synchronize(s.ctx, []);
  assert.equal(calls.length, 3, "rewind to no edits");
}));

test("registry replacement or membership changes re-mark an unchanged watermark", isolated(() => {
  const first = recorder(), second = recorder(), third = recorder();
  const registry = install(first.hook);
  const { bridge } = setup();
  const s = session("a", [edit("e1")]);
  bridge.synchronize(s.ctx, []);
  install(second.hook);
  bridge.synchronize(s.ctx, []); bridge.synchronize(s.ctx, []);
  assert.deepEqual([first.calls.length, second.calls.length], [1, 1]);
  const current: Set<unknown> = Reflect.get(globalThis, REGISTRY);
  current.add(third.hook);
  bridge.synchronize(s.ctx, []); bridge.synchronize(s.ctx, []);
  assert.deepEqual([second.calls.length, third.calls.length], [2, 1]);
  current.delete(second.hook);
  bridge.synchronize(s.ctx, []);
  assert.deepEqual([second.calls.length, third.calls.length], [2, 2]);
  assert.equal(registry.size, 1);
}));

test("every hook runs despite a throwing one; failure is explicit, never acknowledged, and recoverable", isolated(() => {
  const survivor = recorder(), repaired = recorder();
  install(thrower("boom"), survivor.hook);
  const { bridge } = setup();
  const s = session("a");
  bridge.synchronize(s.ctx, []);
  s.branch.push(edit("e1"));
  assert.doesNotThrow(() => bridge.synchronize(s.ctx, []));
  assert.equal(survivor.calls.length, 1);
  assert.equal(s.log.aborts, 1);
  assert.equal(s.controller.signal.aborted, true, "the adapter invoked the fake ctx.abort; this is not evidence of real Pi cancellation");
  assert.match(s.log.notes.join("\n"), /error: .*boom/);
  assert.equal(bridge.canClean(s.ctx), false, "new cleanup is disabled for the failed session");
  assert.equal(bridge.canClean(session("other").ctx), true, "other sessions keep cleaning");
  bridge.synchronize(s.ctx, []);
  assert.equal(survivor.calls.length, 2, "failure was not acknowledged, so the next context retries");
  assert.equal(s.log.aborts, 2);
  install(repaired.hook);
  bridge.synchronize(s.ctx, []);
  assert.equal(repaired.calls.length, 1);
  assert.equal(s.log.aborts, 2);
  assert.equal(bridge.canClean(s.ctx), true);
  bridge.synchronize(s.ctx, []);
  assert.equal(repaired.calls.length, 1);
}));

test("committed edits with a vanished registry fail explicitly and recover when it returns", isolated(() => {
  const { bridge } = setup();
  const s = session("a", [edit("e1")]);
  bridge.synchronize(s.ctx, []);
  assert.equal(s.log.aborts, 1);
  assert.match(s.log.notes[0], /registry not found/);
  const { calls, hook } = recorder();
  install(hook);
  bridge.synchronize(s.ctx, []);
  assert.equal(calls.length, 1);
  assert.equal(s.log.aborts, 1);
}));

test("a failure on a branch that is rewound to the acknowledged state clears itself", isolated(() => {
  const { hook } = recorder();
  install(hook);
  const { bridge } = setup();
  const s = session("a", [edit("e1")]);
  bridge.synchronize(s.ctx, []);
  install(thrower("boom"));
  s.branch.push(edit("e2"));
  bridge.synchronize(s.ctx, []);
  assert.equal(bridge.canClean(s.ctx), false);
  s.branch.pop();
  install(hook);
  bridge.synchronize(s.ctx, []);
  assert.equal(bridge.canClean(s.ctx), true);
}));

test("physical non-Bridge and virtual models are untouched", isolated(() => {
  const { calls, hook } = recorder();
  install(hook);
  const { bridge } = setup();
  for (const model of [{ provider: "openai-codex", id: "gpt", api: "openai-codex-responses" }, { ...bridgeModel, api: "pi-virtual" }, null]) {
    const s = session("a", [edit("e1")], model);
    bridge.synchronize(s.ctx, []);
    assert.equal(s.log.aborts, 0);
  }
  assert.deepEqual(calls, []);
}));

test("shutdown forgets acknowledgements and failures", isolated(() => {
  const { calls, hook } = recorder();
  install(hook);
  const { bridge } = setup();
  const s = session("a", [edit("e1")]);
  bridge.synchronize(s.ctx, []);
  bridge.clear();
  bridge.synchronize(s.ctx, []);
  assert.equal(calls.length, 2);
}));

test("only an explicit boolean false opts out of cleanup", () => {
  const settings = (cleanup: unknown) => ({ "pi-cc-codex-compaction": { claude: { cleanup } } });
  assert.equal(cleanupEnabled(settings(false)), false);
  for (const value of [true, undefined, "false", 0, null]) assert.equal(cleanupEnabled(settings(value)), true, String(value));
  for (const value of [{}, { "pi-cc-codex-compaction": null }, { "pi-cc-codex-compaction": { claude: "off" } }, null, undefined]) {
    assert.equal(cleanupEnabled(value), true);
  }
});

test("the cleanup notice is a plain notice without behavioral instructions", () => {
  assert.equal(CLEANUP_MARKER, "[Older tool output cleared from active context. Original evidence remains in session history.]");
});

const result = (id: string) => ({ role: "toolResult", toolCallId: id, toolName: "read", content: [], isError: false, timestamp: 7 });
const user = (text: string) => ({ role: "user", content: text, timestamp: 1 });
const assistant = () => ({ role: "assistant", content: [], timestamp: 2 });
const continuations = (messages: any[] | undefined) => messages?.filter(m => m.role === "user" && m.content?.[0]?.text === CONTINUATION_PROMPT).length;
const request = (...tail: object[]): any[] => [user("task"), assistant(), ...tail];

test("the first request after a successful mark gets one transient continuation, without mutating the input", isolated(() => {
  const { calls, hook } = recorder();
  install(hook);
  const { bridge } = setup();
  const s = session("a", [edit("e1")]);
  const input = request(result("c1"));
  const before = structuredClone(input);
  const out = bridge.synchronize(s.ctx, input) as any[];
  assert.deepEqual(input, before);
  assert.notEqual(out, input);
  assert.equal(out.length, input.length + 1);
  assert.deepEqual(out.slice(0, -1), input);
  assert.equal(continuations(out), 1);
  assert.deepEqual(out.at(-1), { role: "user", content: [{ type: "text", text: CONTINUATION_PROMPT }], timestamp: 7 });
  assert.match(CONTINUATION_PROMPT, /host rewrote active context, not the task/);
  assert.equal(calls.length, 1);
}));

test("a retry of the same tool-result request gets the same prompt without another mark", isolated(() => {
  const { calls, hook } = recorder();
  install(hook);
  const { bridge } = setup();
  const s = session("a", [edit("e1")]);
  const first = bridge.synchronize(s.ctx, request(result("c1")));
  const retry = bridge.synchronize(s.ctx, request(result("c1")));
  const again = bridge.synchronize(s.ctx, request(result("c1")));
  assert.deepEqual(retry, first);
  assert.equal(continuations(again), 1);
  assert.equal(calls.length, 1);
}));

test("the next tool step, a user tail or an assistant tail is never the original anchor", isolated(() => {
  const { hook } = recorder();
  install(hook);
  const { bridge } = setup();
  const s = session("a", [edit("e1")]);
  assert.equal(continuations(bridge.synchronize(s.ctx, request(result("c1")))), 1);
  assert.equal(bridge.synchronize(s.ctx, request(result("c1"), assistant(), result("c2"))), undefined);
  assert.equal(bridge.synchronize(s.ctx, request(result("c1"))), undefined, "progression ended the anchor for good");
  const t = session("b", [edit("e1")]);
  assert.equal(continuations(bridge.synchronize(t.ctx, request(result("c1")))), 1);
  assert.equal(bridge.synchronize(t.ctx, request(result("c1"), user("follow-up"))), undefined);
  assert.equal(bridge.synchronize(t.ctx, request(result("c1"))), undefined);
  const u = session("c", [edit("e1")]);
  assert.equal(bridge.synchronize(u.ctx, request(result("c1"), assistant())), undefined);
  assert.equal(bridge.synchronize(u.ctx, request(result("c1"))), undefined, "a mark at a non-tool tail never anchors");
}));

test("a real user tail at the marking request is left untouched", isolated(() => {
  const { calls, hook } = recorder();
  install(hook);
  const { bridge } = setup();
  const s = session("a", [edit("e1")]);
  const input = request(result("c1"), user("steer"));
  assert.equal(bridge.synchronize(s.ctx, input), undefined);
  assert.equal(calls.length, 1);
}));

test("continuation state is per session", isolated(() => {
  const { hook } = recorder();
  install(hook);
  const { bridge } = setup();
  const a = session("a", [edit("e1")]), b = session("b", [edit("e1")]);
  assert.equal(continuations(bridge.synchronize(a.ctx, request(result("c1")))), 1);
  assert.equal(bridge.synchronize(b.ctx, request(result("c9"), user("x"))), undefined);
  assert.equal(continuations(bridge.synchronize(a.ctx, request(result("c1")))), 1, "b's progression did not clear a");
  assert.equal(continuations(bridge.synchronize(b.ctx, request(result("c1")))), undefined);
}));

test("no prompt on the public path, for non-Bridge or virtual models, or without committed edits", isolated(() => {
  const { calls, hook } = recorder();
  install(hook);
  const input = request(result("c1"));
  assert.equal(setup({ version: 1, provider: "claude-bridge" }).bridge.synchronize(session("a", [edit("e1")]).ctx, input), undefined);
  const { bridge } = setup();
  for (const model of [{ provider: "openai-codex", id: "gpt", api: "openai-codex-responses" }, { ...bridgeModel, api: "pi-virtual" }, null]) {
    assert.equal(bridge.synchronize(session("a", [edit("e1")], model).ctx, input), undefined);
  }
  assert.equal(bridge.synchronize(session("n", []).ctx, input), undefined);
  const rewound = session("r", [edit("e1")]);
  bridge.synchronize(rewound.ctx, request(user("x")));
  rewound.branch.pop();
  assert.equal(bridge.synchronize(rewound.ctx, input), undefined, "rewinding to no edits rewrites nothing");
  assert.deepEqual(calls.map(c => c[0]), ["r", "r"]);
}));

test("a failed mark gives no prompt; recovery on the same tail does", isolated(() => {
  install(thrower("boom"));
  const { bridge } = setup();
  const s = session("a", [edit("e1")]);
  assert.equal(bridge.synchronize(s.ctx, request(result("c1"))), undefined);
  assert.equal(bridge.synchronize(s.ctx, request(result("c1"))), undefined, "still failing");
  const { hook } = recorder();
  install(hook);
  assert.equal(continuations(bridge.synchronize(s.ctx, request(result("c1")))), 1);
  assert.equal(bridge.canClean(s.ctx), true);
}));

test("a new edit at a later step anchors that step; shutdown forgets the anchor", isolated(() => {
  const { calls, hook } = recorder();
  install(hook);
  const { bridge } = setup();
  const s = session("a", [edit("e1")]);
  assert.equal(continuations(bridge.synchronize(s.ctx, request(result("c1")))), 1);
  s.branch.push(edit("e2"));
  assert.equal(continuations(bridge.synchronize(s.ctx, request(result("c1"), assistant(), result("c2")))), 1);
  assert.equal(bridge.synchronize(s.ctx, request(result("c1"), assistant(), result("c2"), assistant(), result("c3"))), undefined);
  bridge.clear();
  assert.equal(bridge.synchronize(s.ctx, request(result("c3")))?.length, 4, "a restart re-marks the existing edits and anchors the tail");
  assert.equal(calls.length, 3);
}));

test("switching to Codex, committing another edit and switching back marks again", isolated(() => {
  const { calls, hook } = recorder();
  install(hook);
  const { bridge } = setup();
  const branch = [edit("e1")];
  const onBridge = session("a", branch), onCodex = session("a", branch, { provider: "openai-codex", id: "gpt", api: "openai-codex-responses" });
  bridge.synchronize(onBridge.ctx, request(result("c1")));
  assert.equal(calls.length, 1);
  branch.push(edit("e2"));
  assert.equal(bridge.synchronize(onCodex.ctx, request(result("c2"))), undefined);
  assert.equal(calls.length, 1, "Codex never reaches Bridge hooks");
  assert.equal(continuations(bridge.synchronize(onBridge.ctx, request(result("c2")))), 1);
  assert.equal(calls.length, 2, "the edit committed while away is marked on return");
}));
