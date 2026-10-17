#!/usr/bin/env node
import { spawn } from "node:child_process";
import { appendFileSync, existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join, resolve } from "node:path";

const [mode = "next", bridge = join(homedir(), ".pi/agent/npm/node_modules/pi-claude-bridge")] = process.argv.slice(2);
if (!["next", "mid"].includes(mode)) throw new Error("mode must be next or mid");
const dir = join(tmpdir(), "bridge-context-edit", `${Date.now()}-${mode}`);
const cwd = join(dir, "project"), sessions = join(dir, "sessions");
mkdirSync(cwd, { recursive: true });
mkdirSync(sessions);
writeFileSync(join(cwd, "AGENTS.md"), "# Public synthetic fixture\nOnly use public_fixture and public_tick. Do not access files or network.\n");
const child = spawn("pi", ["--mode", "rpc", "--model", "claude-bridge/claude-haiku-5-5", "--session-dir", sessions,
  "--no-mcp", "--no-skills", "-ne", "-e", join(resolve(bridge), "src/index.ts"),
  "-e", resolve(import.meta.dirname, "bridge-context-edit-fixture.ts")], {
  cwd, stdio: ["pipe", "pipe", "pipe"], env: { ...process.env, BRIDGE_PROBE_MODE: mode,
    CLAUDE_BRIDGE_DEBUG: "1", CLAUDE_BRIDGE_DEBUG_PATH: join(dir, "bridge.log") },
});
let buffer = "", sequence = 0, exited = false;
const waiters = new Set(), records = [];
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
function wait(match) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => waiter.reject(new Error("RPC step exceeded 120 seconds")), 120_000);
    const waiter = { match,
      resolve(value) { clearTimeout(timer); waiters.delete(waiter); resolve(value); },
      reject(error) { clearTimeout(timer); waiters.delete(waiter); reject(error); },
    };
    waiters.add(waiter);
  });
}
async function request(command) {
  const id = `probe-${++sequence}`;
  const pending = wait(record => record.type === "response" && record.id === id);
  child.stdin.write(JSON.stringify({ ...command, id }) + "\n");
  const reply = await pending;
  if (!reply.success) throw new Error(reply.error);
  return reply.data;
}
const bridgeLog = () => existsSync(join(dir, "bridge.log")) ? readFileSync(join(dir, "bridge.log"), "utf8") : "";
async function prompt(message) {
  const logStart = bridgeLog().length;
  const settled = wait(record => record.type === "agent_settled");
  settled.catch(() => {});
  await request({ type: "prompt", message });
  await settled;
  const { messages } = await request({ type: "get_messages" });
  const answer = messages.findLast(m => m.role === "assistant");
  result.providerSteps.push(bridgeLog().slice(logStart).split("\n")
    .filter(line => /syncResult:|context_edit:|history rewritten under|convertAndImportMessages|continuing the turn/.test(line)).join("\n"));
  if (answer.stopReason === "error") throw new Error(answer.errorMessage);
  return answer.content.filter(c => c.type === "text").map(c => c.text).join("\n");
}
const result = { mode, bridge: resolve(bridge), dir, bridgeLog: join(dir, "bridge.log"), answers: [], providerSteps: [] };
try {
  result.answers.push(await prompt("Call public_fixture exactly once. Do not quote or mention its color. Reply only READY."));
  result.answers.push(await prompt(mode === "next"
    ? "Without calling tools, reply only with the color from the public_fixture result."
    : "Call public_tick exactly once. Then reply only with the color from the earlier public_fixture result. Do not repeat that color before calling public_tick."));
  result.answers.push(await prompt("Reply only DONE. Do not call tools."));
} catch (error) { result.error = String(error); }
finally {
  child.stdin.end();
  const killer = setTimeout(() => child.kill("SIGKILL"), 5000);
  if (!exited) await new Promise(resolve => child.once("exit", resolve));
  clearTimeout(killer);
}
const entries = readdirSync(sessions, { recursive: true }).filter(f => f.endsWith(".jsonl"))
  .flatMap(f => readFileSync(join(sessions, f), "utf8").trim().split("\n").map(JSON.parse));
const edit = entries.find(e => e.type === "context_edit");
const original = entries.find(e => e.id === edit?.targetId);
result.original = original;
result.edit = edit;
result.durable = JSON.stringify(original?.message?.content ?? null).includes("amber") && JSON.stringify(edit?.replacement ?? null).includes("violet");
result.uncontaminated = entries.slice(0, entries.indexOf(edit)).filter(e => e.type === "message" && e.id !== original?.id)
  .every(e => !/amber|violet/i.test(JSON.stringify(e.message.content)));
result.observedReplacement = /violet/i.test(result.answers[1] ?? "");
result.projections = records.filter(record => record.type === "extension_ui_request" && record.method === "notify")
  .flatMap(record => {
    try { const value = JSON.parse(record.message); return value.probe === "context" ? [value] : []; }
    catch { return []; }
  });
result.supported = result.projections.length > 0 && result.projections.every(projection =>
  projection.support?.version === 1 && projection.support?.provider === "claude-bridge");
result.rebuilt = /syncResult: path=rebuild/.test(result.providerSteps[1] ?? "");
result.normalAppendReused = /syncResult: path=reuse/.test(result.providerSteps[2] ?? "")
  && !/syncResult: path=rebuild/.test(result.providerSteps[2] ?? "");
result.parkedDiscarded = mode !== "mid" || /history rewritten under a parked query/.test(result.providerSteps[1] ?? "");
result.ok = !result.error && result.durable && result.uncontaminated && result.observedReplacement
  && result.rebuilt && result.normalAppendReused && result.parkedDiscarded && result.supported;
writeFileSync(join(dir, "result.json"), JSON.stringify(result, null, 2));
console.log(join(dir, "result.json"));
process.exitCode = result.ok ? 0 : 1;
