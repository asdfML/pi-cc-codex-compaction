#!/usr/bin/env node
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { appendFileSync, copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join, resolve } from "node:path";

const [mode = "enough", bridge = process.env.PI_CLAUDE_BRIDGE ?? join(homedir(), ".pi/agent/npm/node_modules/pi-claude-bridge")] = process.argv.slice(2);
if (!["enough", "multistep", "unsupported", "insufficient", "guard", "codex", "restore"].includes(mode)) throw new Error("Use enough|multistep|unsupported|insufficient|guard|codex|restore and an optional Bridge package or checkout path");
if (!existsSync(join(resolve(bridge), "src/index.ts"))) throw new Error(`No Bridge src/index.ts under ${resolve(bridge)}`);
const cleanupExpected = mode === "enough" || mode === "multistep";
const model = mode === "codex" ? "openai-codex/gpt-6-astra" : "claude-bridge/claude-haiku-5-5";
const dir = join(tmpdir(), "claude-policy", `${Date.now()}-${mode}`);
const cwd = join(dir, "project"), sessions = join(dir, "sessions");
mkdirSync(join(cwd, ".pi"), { recursive: true });
mkdirSync(sessions);
writeFileSync(join(cwd, "AGENTS.md"), "# Public synthetic probe\nUse only the registered synthetic tools. No real file or network access.\n");
if (mode === "restore") writeFileSync(join(cwd, "public-resource.txt"), "Public resource word: ORCHID.\n");
writeFileSync(join(cwd, ".pi/settings.json"), JSON.stringify({ "pi-cc-codex-compaction": { claude: { cleanup: true } }, compaction: { enabled: true, modelOverrides: {
  "claude-bridge/claude-haiku-5-5": { reserveTokens: 925_000, keepRecentTokens: 1 },
  "openai-codex/gpt-6-astra": { keepRecentTokens: 1 },
} } }));
const repo = resolve(import.meta.dirname, "../../..");
const launch = () => spawn("pi", ["--mode", "rpc", "--model", model, "--session-dir", sessions,
  "--approve", "--no-mcp", "--no-skills", "-ne", "-e", join(resolve(bridge), "src/index.ts"),
  "-e", join(repo, "extensions/claude-compaction.ts"), "-e", join(repo, "extensions/claude-context-restore.ts"),
  "-e", join(repo, "extensions/codex-native-compaction.ts"),
  "-e", resolve(import.meta.dirname, "claude-policy-fixture.ts")], {
  cwd, stdio: ["pipe", "pipe", "pipe"], env: { ...process.env, CLAUDE_POLICY_MODE: mode,
    CLAUDE_BRIDGE_DEBUG: "1", CLAUDE_BRIDGE_DEBUG_PATH: join(dir, "bridge.log") },
});
let child;
let buffer = "", sequence = 0, exited = false;
const waiters = new Set(), records = [];
function attach() {
  child.stderr.on("data", data => appendFileSync(join(dir, "stderr.log"), data));
  child.stdout.on("data", data => {
    buffer += data;
    let newline;
    while ((newline = buffer.indexOf("\n")) >= 0) {
      const line = buffer.slice(0, newline); buffer = buffer.slice(newline + 1);
      appendFileSync(join(dir, "rpc.jsonl"), line + "\n");
      let record;
      try { record = JSON.parse(line); } catch { continue; }
      records.push(record);
      for (const waiter of waiters) if (waiter.match(record)) waiter.resolve(record);
    }
  });
  child.on("exit", code => {
    exited = true;
    for (const waiter of waiters) waiter.reject(new Error(`Pi exited ${code}`));
  });
}
async function stop() {
  child.stdin.end();
  const killer = setTimeout(() => child.kill("SIGKILL"), 5000);
  if (!exited) await new Promise(resolve => child.once("exit", resolve));
  clearTimeout(killer);
}
function wait(match) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => waiter.reject(new Error("RPC step exceeded 180 seconds")), 180_000);
    const waiter = { match,
      resolve(value) { clearTimeout(timer); waiters.delete(waiter); resolve(value); },
      reject(error) { clearTimeout(timer); waiters.delete(waiter); reject(error); },
    };
    waiters.add(waiter);
  });
}
async function request(command) {
  const id = `policy-${++sequence}`;
  const pending = wait(record => record.type === "response" && record.id === id);
  child.stdin.write(JSON.stringify({ ...command, id }) + "\n");
  const reply = await pending;
  if (!reply.success) throw new Error(reply.error);
  return reply.data;
}
async function prompt(message, allowAbort = false) {
  const settled = wait(record => record.type === "agent_settled");
  settled.catch(() => {});
  await request({ type: "prompt", message });
  const settlement = await settled;
  const { messages } = await request({ type: "get_messages" });
  const answer = messages.findLast(m => m.role === "assistant");
  if ((answer.stopReason === "error" || settlement.aborted) && !(allowAbort && settlement.aborted)) throw new Error(answer.errorMessage ?? "Unexpected abort");
  return answer.content.filter(c => c.type === "text").map(c => c.text).join("\n");
}
const sourceFiles = [import.meta.filename, resolve(import.meta.dirname, "claude-policy-fixture.ts"),
  ...["extensions", "src", "prompts"].flatMap(folder => readdirSync(join(repo, folder)).map(file => join(repo, folder, file))),
  join(resolve(bridge), "src/index.ts"), ...["package.json", "package-lock.json"].map(f => join(resolve(bridge), f)).filter(existsSync)];
const git = (cwd, ...args) => { try { return execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim(); } catch { return undefined; } };
const packagePath = join(resolve(bridge), "package.json");
let bridgePackage = {};
try {
  if (existsSync(packagePath)) bridgePackage = JSON.parse(readFileSync(packagePath, "utf8"));
} catch (error) {
  throw new Error(`Cannot read Bridge package metadata at ${packagePath}`, { cause: error });
}
const ownCheckout = git(resolve(bridge), "rev-parse", "--show-toplevel") === realpathSync(resolve(bridge));
const result = { mode, model, bridge: resolve(bridge), dir, answers: [],
  revision: git(repo, "rev-parse", "HEAD"),
  bridgeIdentity: { name: bridgePackage.name, version: bridgePackage.version, gitHead: bridgePackage.gitHead,
    indexSha256: createHash("sha256").update(readFileSync(join(resolve(bridge), "src/index.ts"))).digest("hex"),
    gitRevision: ownCheckout ? git(resolve(bridge), "rev-parse", "HEAD") : undefined },
  sourceDigests: Object.fromEntries(sourceFiles.map(path => [path, createHash("sha256").update(readFileSync(path)).digest("hex")])),
};
child = launch();
attach();
try {
  if (mode === "codex") {
    result.answers.push(await prompt("Remember the public word MARIGOLD and public color teal. Do not use tools or access any files. Reply only READY."));
    result.manual = await request({ type: "compact" });
    result.answers.push(await prompt("Without tools or file access, reply only with the public word and color I gave you."));
  } else if (mode === "restore") {
    result.answers.push(await prompt("Call the synthetic read tool with path public-resource.txt exactly once. It returns static public text without reading a file. Reply only READY and do not quote its output."));
    result.answers.push(await prompt("Do not call tools. Reply only WAIT."));
    result.manual = await request({ type: "compact", customInstructions: "Omit all tool output contents and resource words. Retain only task progress and the file path." });
    result.answers.push(await prompt("Without calling tools, reply only with the public resource word from the restored file content."));
  } else if (mode === "guard") {
    result.answers.push(await prompt("Call public_refill six times, strictly one tool call per assistant response. After each result, call it again until its counter reaches 6. Then reply only DONE. Do not quote the sample text.", true));
    result.stopped = records.findLast(r => r.type === "agent_settled");
    result.beforeManual = records.filter(r => r.type === "compaction_end");
    const stoppedState = await request({ type: "get_state" });
    const stoppedSnapshot = join(sessions, "stopped-snapshot.jsonl");
    copyFileSync(stoppedState.sessionFile, stoppedSnapshot);
    const beforePreflight = await request({ type: "get_entries" });
    const preflightStart = records.length;
    const preflightRequest = "The refill task is cancelled. Do not call tools. Reply only PREFLIGHT.";
    result.preflightAnswer = await prompt(preflightRequest, true);
    const afterPreflight = await request({ type: "get_entries" });
    result.preflight = {
      request: preflightRequest,
      settled: records.slice(preflightStart).findLast(r => r.type === "agent_settled"),
      events: records.slice(preflightStart).filter(r => r.type === "compaction_end"),
      appended: afterPreflight.entries.filter(e => !beforePreflight.entries.some(b => b.id === e.id)),
    };
    await request({ type: "switch_session", sessionPath: stoppedSnapshot });
    result.manual = await request({ type: "compact", customInstructions: "Preserve only the public refill task and count." });
    result.answers.push(await prompt("The refill task is cancelled. Do not call any tools. Reply only ACK."));
  } else {
    result.answers.push(await prompt("Call public_archive exactly once. Reply only READY. Do not quote its output."));
    let continuationRequest = "Call public_pressure exactly once. Reply only DONE. Do not quote either tool's output.";
    if (mode === "multistep") continuationRequest = "Call public_pressure exactly once. After receiving its result, call public_finish exactly once in a separate response. Then reply only DONE. Do not quote tool output.";
    if (mode === "unsupported") continuationRequest = "Public synthetic padding, not a task:\n" + "public padding ".repeat(30_000) + "\n" + continuationRequest;
    result.continuationRequest = continuationRequest;
    result.answers.push(await prompt(continuationRequest));
    result.answers.push(await prompt(cleanupExpected
      ? "Do not call tools. Inspect the public_archive tool result in your context. If it says older tool output was cleared, reply only CLEARED. Otherwise reply only PRESENT."
      : "Do not call tools. Reply only ACK."));
    if (cleanupExpected) {
      const original = await request({ type: "get_state" });
      result.sessionFile = original.sessionFile;
      const { entries } = await request({ type: "get_entries" });
      const forkPoint = entries.findLast(e => e.type === "message" && e.message.role === "user");
      await request({ type: "fork", entryId: forkPoint.id });
      result.lifecycle = [];
      for (const operation of ["fork", "resume"]) {
        if (operation === "resume") await request({ type: "switch_session", sessionPath: original.sessionFile });
        const answer = await prompt("Do not call tools. Inspect the public_archive tool result itself, ignoring earlier assistant answers. Reply CLEARED if its content says older tool output was cleared, otherwise PRESENT.");
        const snapshot = await request({ type: "get_entries" });
        result.lifecycle.push({ operation, answer, edits: snapshot.entries.filter(e => e.type === "context_edit").length });
      }
    }
  }
} catch (error) { result.error = String(error); }
finally { await stop(); }
if (cleanupExpected && !result.error) {
  buffer = "";
  exited = false;
  child = launch();
  attach();
  try {
    await request({ type: "switch_session", sessionPath: result.sessionFile });
    const answer = await prompt("Do not call tools. Inspect the public_archive tool result itself, ignoring earlier assistant answers. Reply CLEARED if its content says older tool output was cleared, otherwise PRESENT.");
    const snapshot = await request({ type: "get_entries" });
    result.lifecycle.push({ operation: "cold-resume", answer, edits: snapshot.entries.filter(e => e.type === "context_edit").length });
  } catch (error) { result.error = String(error); }
  finally { await stop(); }
}
const rawEntries = readdirSync(sessions, { recursive: true }).filter(f => f.endsWith(".jsonl"))
  .flatMap(f => readFileSync(join(sessions, f), "utf8").trim().split("\n").map(JSON.parse));
const entries = [...new Map(rawEntries.map(e => [e.id, e])).values()];
result.edits = entries.filter(e => e.type === "context_edit");
result.compactions = entries.filter(e => e.type === "compaction");
result.notifications = records.filter(r => r.type === "extension_ui_request" && r.method === "notify").map(r => r.message);
const contextNotes = result.notifications.flatMap(message => {
  try { const value = JSON.parse(message); return value.probe === "policy-context" ? [value] : []; }
  catch { return []; }
});
result.capabilities = contextNotes.map(note => note.support);
result.privateHooks = contextNotes.map(note => note.hooks);
const nativeCapability = result.capabilities.length > 0 && result.capabilities.every(value => value?.version === 1 && value.provider === "claude-bridge");
const noNativeCapability = result.capabilities.length > 0 && result.capabilities.every(value => value === null);
result.cleanupSupport = nativeCapability ? "public"
  : noNativeCapability && result.privateHooks.every(count => count > 0) ? "private"
    : noNativeCapability && result.privateHooks.every(count => count === null) ? "none" : "inconsistent";
result.compactionEvents = records.filter(r => r.type === "compaction_start" || r.type === "compaction_end");
const bridgeLog = existsSync(join(dir, "bridge.log")) ? readFileSync(join(dir, "bridge.log"), "utf8") : "";
try {
  assert.ok(!result.error, result.error);
  assert.equal(result.answers.length, mode === "guard" || mode === "codex" ? 2 : 3);
  if (mode === "codex") {
    assert.equal(result.edits.length, 0);
    assert.ok(!entries.some(e => e.type === "message" && e.message.role === "toolResult"));
    assert.ok(result.compactions.some(e => e.details?.strategy === "openai-remote-compaction-v2"
      && e.details.compactedWindow.some(item => item.type === "compaction" && typeof item.encrypted_content === "string" && item.encrypted_content.length > 0)));
    assert.match(result.answers[1], /MARIGOLD/i);
    assert.match(result.answers[1], /teal/i);
  } else if (mode === "restore") {
    assert.equal(result.compactions.length, 1);
    const checkpoint = result.compactions[0];
    assert.ok(!checkpoint.summary.includes("ORCHID"));
    const kept = entries.findIndex(e => e.id === checkpoint.firstKeptEntryId);
    const compactedAt = entries.findIndex(e => e.id === checkpoint.id);
    assert.ok(kept >= 0 && !JSON.stringify(entries.slice(kept, compactedAt)).includes("ORCHID"));
    const tools = entries.filter(e => e.type === "message" && e.message.role === "toolResult");
    assert.equal(tools.length, 1);
    assert.equal(tools[0].message.toolName, "read");
    assert.match(result.answers[2], /ORCHID/);
    assert.ok(result.notifications.some(n => n.includes("1 files/references")));
  } else if (cleanupExpected) {
    assert.ok(result.cleanupSupport === "public" || result.cleanupSupport === "private",
      `cleanup needs a native capability reply or the private hooks, saw ${result.cleanupSupport}`);
    if (result.cleanupSupport === "private") {
      assert.ok(result.capabilities.every(value => value === null), "the private adapter must not answer the public capability query");
      const markAt = bridgeLog.indexOf("pi-cc-codex-compaction:context-edit: marking needsRebuild");
      const rebuildAt = bridgeLog.indexOf("syncResult: path=rebuild", markAt);
      const promptAt = bridgeLog.indexOf("prompt=Continue the unfinished user request", rebuildAt);
      assert.ok(markAt >= 0 && rebuildAt > markAt && promptAt > rebuildAt,
        "Bridge must mark, rebuild, then dispatch the transient continuation prompt");
      assert.ok(!bridgeLog.includes("provider: continuing the turn after a rewritten history"),
        "private cleanup must bypass Bridge's misleading summary continuation prompt");
    }
    assert.equal(result.answers[1].trim(), "DONE", "cleanup must finish the pending user task");
    const sessionUsers = readFileSync(result.sessionFile, "utf8").trim().split("\n").map(JSON.parse)
      .filter(e => e.type === "message" && e.message.role === "user");
    assert.equal(sessionUsers.filter(e => JSON.stringify(e.message.content).includes(result.continuationRequest)).length, 1,
      "the original user request must appear once in the saved Pi history");
    assert.ok(!rawEntries.some(e => JSON.stringify(e).includes("Continue the unfinished user request in the preceding conversation")),
      "the transient continuation instruction must not be persisted by Pi");
    const completedTools = entries.filter(e => e.type === "message" && e.message.role === "toolResult").map(e => e.message.toolName);
    assert.deepEqual(completedTools, mode === "multistep"
      ? ["public_archive", "public_pressure", "public_finish"] : ["public_archive", "public_pressure"], "completed tools must not replay");
    assert.equal(result.edits.length, 1);
    const original = entries.find(e => e.id === result.edits[0].targetId);
    assert.equal(original.message.toolName, "public_archive");
    assert.ok(original.message.content[0].text.length >= 160_000);
    assert.ok(JSON.stringify(result.edits[0].replacement).includes("Older tool output cleared"));
    assert.equal(result.compactions.length, 0);
    assert.match(result.answers[2], /CLEARED/);
    assert.equal(result.lifecycle.length, 3);
    for (const step of result.lifecycle) {
      assert.match(step.answer, /CLEARED/);
      assert.equal(step.edits, 1);
    }
    assert.match(bridgeLog, /syncResult: path=rebuild/);
    assert.ok(result.notifications.some(n => n.includes('"cleared":true')));
  } else if (mode === "guard") {
    assert.equal(result.stopped?.aborted, true);
    assert.ok(!result.preflight.appended.some(e => e.type === "message" && e.message.role === "toolResult"));
    const preflightUsers = result.preflight.appended.filter(e => e.type === "message" && e.message.role === "user");
    assert.equal(preflightUsers.length, 1, "Pi preserves the new prompt whether preflight stops it or permits progress");
    assert.equal(preflightUsers[0].message.content[0].text, result.preflight.request);
    const preflightResponses = result.preflight.appended.filter(e => e.type === "message" && e.message.role === "assistant");
    assert.equal(preflightResponses.length, 1);
    if (result.preflight.settled.aborted) {
      assert.ok(result.preflight.events.some(e => e.aborted && e.reason === "threshold"));
      assert.equal(preflightResponses[0].message.usage.totalTokens, 0);
      assert.match(preflightResponses[0].message.errorMessage, /aborted/);
    } else {
      assert.equal(result.preflightAnswer.trim(), "PREFLIGHT", "accepted user cancellation must be honored");
      assert.equal(preflightResponses[0].message.stopReason, "stop");
    }
    assert.equal(result.beforeManual.filter(e => e.result).length, 3);
    assert.ok(result.beforeManual.some(e => e.aborted && e.reason === "threshold"));
    assert.ok(result.notifications.some(n => n.includes("automatic work stopped")));
    assert.ok(result.compactions.some(e => e.details?.trigger?.reason === "manual"));
    assert.match(result.answers[1], /ACK/);
    const toolCalls = entries.filter(e => e.type === "message" && e.message.role === "toolResult" && e.message.toolName === "public_refill");
    assert.ok(toolCalls.length > 0 && toolCalls.length < 6);
    result.refillCalls = toolCalls.length;
  } else {
    if (mode === "unsupported") {
      assert.equal(result.cleanupSupport, "none", "unsupported probe requires an absent capability reply and a hidden private registry");
      const archive = entries.find(e => e.type === "message" && e.message.role === "toolResult" && e.message.toolName === "public_archive");
      assert.ok(archive?.message.content[0].text.length >= 160_000, "unsupported probe must use the sufficient-reclaim workload");
    }
    assert.equal(result.edits.length, 0);
    assert.ok(result.compactions.some(e => e.details?.strategy === "claude-continuation-summary-v1" && e.details?.trigger?.reason === "threshold"));
    assert.ok(result.compactionEvents.some(e => e.reason === "threshold"));
  }
  result.ok = true;
} catch (error) { result.ok = false; result.assertion = String(error); }
writeFileSync(join(dir, "result.json"), JSON.stringify(result, null, 2));
console.log(join(dir, "result.json"));
process.exitCode = result.ok ? 0 : 1;
