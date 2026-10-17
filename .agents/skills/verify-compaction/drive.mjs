#!/usr/bin/env node
// Drives a real Pi session in RPC mode with this checkout's extensions and records evidence.
// Usage: drive.mjs --model <provider/id[:level]> [--label name] [--out dir] [--project-settings json]
//                  [--timeout seconds] -- <step>...
// Steps: prompt=<text> | compact | compact=<custom instructions>
import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { appendFileSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join, resolve } from "node:path";

const repo = resolve(import.meta.dirname, "../../..");
const argv = process.argv.slice(2);
const split = argv.indexOf("--");
const flags = {}, steps = split < 0 ? [] : argv.slice(split + 1);
for (let i = 0; i < (split < 0 ? argv.length : split); i += 2) flags[argv[i].replace(/^--/, "")] = argv[i + 1];
if (!flags.model || !steps.length) {
  console.error("usage: drive.mjs --model <provider/id> [--label x] [--out dir] [--project-settings json] [--timeout s] -- prompt=<text> | compact[=<instructions>] ...");
  process.exit(2);
}
const stepTimeout = Number(flags.timeout ?? 300) * 1000;
const root = resolve(flags.out ?? process.env.VERIFY_COMPACTION_OUT ?? join(tmpdir(), "verify-compaction"));
const runDir = join(root, `${new Date().toISOString().replace(/[:.]/g, "-")}-${flags.label ?? "run"}`);
const cwd = join(runDir, "project"), sessions = join(runDir, "sessions");
mkdirSync(cwd, { recursive: true }); mkdirSync(sessions, { recursive: true });

// Fixture project: an AGENTS file and a file whose token the model cannot guess.
const token = `VERIFY-${randomBytes(4).toString("hex").toUpperCase()}`;
writeFileSync(join(cwd, "AGENTS.md"), "# Fixture project\n\nWhen asked for the fixture word, answer PELICAN.\n");
writeFileSync(join(cwd, "notes.txt"), `secret token: ${token}\n`);
const args = ["--mode", "rpc", "--model", flags.model, "--session-dir", sessions, "--no-mcp", "--no-skills", "-ne",
  "-e", join(process.env.PI_CLAUDE_BRIDGE ?? join(homedir(), ".pi/agent/npm/node_modules/pi-claude-bridge"), "src/index.ts"),
  ...["claude-compaction", "claude-context-restore", "codex-native-compaction"].flatMap(n => ["-e", join(repo, "extensions", `${n}.ts`)])];
if (flags["project-settings"]) {
  let settings;
  try { settings = JSON.parse(flags["project-settings"]); } catch (error) {
    console.error(`--project-settings is not valid JSON: ${error.message}`);
    process.exit(2);
  }
  mkdirSync(join(cwd, ".pi"));
  writeFileSync(join(cwd, ".pi/settings.json"), JSON.stringify(settings, null, 2));
  args.push("--approve");
}

const child = spawn("pi", args, { cwd, stdio: ["pipe", "pipe", "pipe"] });
child.stderr.on("data", d => appendFileSync(join(runDir, "stderr.log"), d));
const waiters = [];
const records = [];
let buffer = "";
child.stdout.on("data", chunk => {
  buffer += chunk;
  let nl;
  while ((nl = buffer.indexOf("\n")) >= 0) { // split on LF only; JSON strings may hold U+2028
    const line = buffer.slice(0, nl).replace(/\r$/, ""); buffer = buffer.slice(nl + 1);
    if (!line) continue;
    appendFileSync(join(runDir, "rpc.jsonl"), line + "\n");
    const record = parse(line);
    if (!record) continue; // stdout is protocol-only; a stray line stays in rpc.jsonl as evidence
    records.push(record);
    // Dialogs would block forever without a client; cancel them and keep the record as evidence.
    if (record.type === "extension_ui_request" && ["select", "confirm", "input", "editor"].includes(record.method)) {
      send({ type: "extension_ui_response", id: record.id, cancelled: true });
    }
    for (const w of [...waiters]) if (w.match(record)) { waiters.splice(waiters.indexOf(w), 1); w.resolve(record); }
  }
});
let exited = false;
child.on("exit", code => { exited = true; for (const w of waiters.splice(0)) w.reject(new Error(`pi exited (${code})`)); });

function send(command) { child.stdin.write(JSON.stringify(command) + "\n"); }
function waitFor(match, what) {
  return new Promise((resolve, reject) => {
    if (exited) return reject(new Error("pi already exited"));
    const w = { match, resolve, reject };
    waiters.push(w);
    setTimeout(() => { waiters.splice(waiters.indexOf(w), 1); reject(new Error(`timeout waiting for ${what}`)); }, stepTimeout);
  });
}
let nextId = 0;
async function request(command) {
  const id = `req-${++nextId}`;
  const reply = waitFor(r => r.type === "response" && r.id === id, command.type);
  send({ ...command, id });
  return reply;
}
const parse = text => { try { return JSON.parse(text); } catch { return undefined; } };
const textOf = m => typeof m?.content === "string" ? m.content
  : (m?.content ?? []).filter(c => c.type === "text").map(c => c.text).join("\n");

const result = { runDir, model: flags.model, token, steps: [], ok: true };
try {
  for (const step of steps) {
    const [kind, ...rest] = step.split("="), value = rest.join("=");
    const from = records.length, entry = { step };
    if (kind === "prompt") {
      const settled = waitFor(r => r.type === "agent_settled", "agent_settled");
      const reply = await request({ type: "prompt", message: value });
      if (!reply.success) throw new Error(`prompt rejected: ${reply.error}`);
      entry.settled = await settled;
      const { data } = await request({ type: "get_messages" });
      const last = data.messages.findLast(m => m.role === "assistant");
      Object.assign(entry, { stopReason: last?.stopReason, errorMessage: last?.errorMessage, answer: textOf(last) });
      if (last?.stopReason === "error" || entry.settled.aborted) result.ok = false;
    } else if (kind === "compact") {
      const reply = await request(value ? { type: "compact", customInstructions: value } : { type: "compact" });
      Object.assign(entry, { success: reply.success, error: reply.error, data: reply.data });
      if (!reply.success) result.ok = false;
    } else throw new Error(`unknown step ${step}`);
    const window = records.slice(from);
    entry.toolCalls = window.filter(r => r.type === "tool_execution_start").map(r => r.toolName);
    entry.notifies = window.filter(r => r.method === "notify").map(r => `${r.notifyType ?? "info"}: ${r.message}`);
    result.steps.push(entry);
  }
} catch (error) {
  result.ok = false;
  result.error = String(error?.message ?? error);
} finally {
  child.stdin.end();
  const killer = setTimeout(() => child.kill("SIGKILL"), 10_000);
  if (!exited) await new Promise(r => child.once("exit", r));
  clearTimeout(killer);
}
result.compactions = readdirSync(sessions, { recursive: true }).filter(f => String(f).endsWith(".jsonl"))
  .flatMap(f => readFileSync(join(sessions, String(f)), "utf8").split("\n").filter(Boolean).map(parse))
  .filter(e => e?.type === "compaction")
  .map(e => ({ id: e.id, fromHook: e.fromHook, strategy: e.details?.strategy, detailKeys: Object.keys(e.details ?? {}), summary: e.summary }));
writeFileSync(join(runDir, "result.json"), JSON.stringify(result, null, 2));
console.log(join(runDir, "result.json"));
process.exit(result.ok ? 0 : 1);
