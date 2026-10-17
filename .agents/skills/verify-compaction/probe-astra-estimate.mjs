#!/usr/bin/env node
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdirSync, mkdtempSync, writeFileSync, appendFileSync, readFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

const install = join(homedir(), '.pi/agent/install');
const modules = process.env.PI_HOST_MODULES ?? join(install, 'releases', readFileSync(join(install, 'current-version'), 'utf8').trim(), 'node_modules');
const { SessionManager } = await import(join(modules, '@earendil-works/pi-coding-agent/dist/index.js'));
const repo = resolve(import.meta.dirname, '../../..');
const dir = mkdtempSync(join(tmpdir(), 'astra-estimate-'));
const cwd = join(dir, 'project');
mkdirSync(join(cwd, '.pi'), { recursive: true });
writeFileSync(join(cwd, '.pi/settings.json'), JSON.stringify({ compaction: { modelOverrides: { 'openai-codex/gpt-6-astra': { keepRecentTokens: 1, reserveTokens: 16000 } } } }));
writeFileSync(join(cwd, 'AGENTS.md'), '# Public synthetic compaction fixture\nDo not use tools or access files.\n');
const session = SessionManager.create(cwd, join(dir, 'sessions'));
session.appendModelChange('openai-codex', 'gpt-6-astra');
let timestamp = Date.now() - 10000;
const usage = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } };
const assistant = (content, stopReason, input = 0) => ({ role: 'assistant', content, stopReason, provider: 'openai-codex', model: 'gpt-6-astra', api: 'openai-codex-responses', timestamp: timestamp++, usage: { ...usage, input, totalTokens: input } });
session.appendMessage({ role: 'user', content: 'The following synthetic tool result contains a public marker. Retain it for the next question.', timestamp: timestamp++ });
session.appendMessage(assistant([{ type: 'toolCall', id: 'call_public', name: 'read', arguments: { path: 'public-fixture.txt' } }], 'toolUse'));
session.appendMessage({ role: 'toolResult', toolCallId: 'call_public', toolName: 'read', content: [{ type: 'text', text: 'Public marker: ASTRA-PUBLIC-CHECK\n' + ' '.repeat(1200000) }], isError: false, timestamp: timestamp++ });
session.appendMessage(assistant([{ type: 'text', text: 'READY' }], 'stop', 260000));
const sessionFile = session.getSessionFile();
const child = spawn('pi', ['--mode', 'rpc', '--model', 'openai-codex/gpt-6-astra', '--session', sessionFile, '--approve', '--no-mcp', '--no-skills', '-ne', '-e', resolve(repo, 'extensions/codex-native-compaction.ts')], { cwd, stdio: ['pipe', 'pipe', 'pipe'] });
const records = [], waiters = new Set();
let buffer = '', sequence = 0, exited = false;
child.stderr.on('data', data => appendFileSync(join(dir, 'stderr.log'), data));
child.stdout.on('data', data => {
  buffer += data;
  let newline;
  while ((newline = buffer.indexOf('\n')) >= 0) {
    const line = buffer.slice(0, newline); buffer = buffer.slice(newline + 1);
    appendFileSync(join(dir, 'rpc.jsonl'), line + '\n');
    let record; try { record = JSON.parse(line); } catch { continue; }
    records.push(record);
    for (const waiter of waiters) if (waiter.match(record)) waiter.resolve(record);
  }
});
child.on('exit', code => { exited = true; for (const waiter of waiters) waiter.reject(new Error(`Pi exited ${code}`)); });
function wait(match) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => waiter.reject(new Error('RPC timeout')), 180000);
    const waiter = { match, resolve(value) { clearTimeout(timer); waiters.delete(waiter); resolve(value); }, reject(error) { clearTimeout(timer); waiters.delete(waiter); reject(error); } };
    waiters.add(waiter);
  });
}
async function request(command) {
  const id = `repro-${++sequence}`;
  const pending = wait(record => record.type === 'response' && record.id === id);
  child.stdin.write(JSON.stringify({ ...command, id }) + '\n');
  return pending;
}
const result = { dir, sessionFile, model: 'openai-codex/gpt-6-astra', synthetic: true, seededUsage: 260000, payloadBytes: 1200032 };
try {
  const settled = wait(record => record.type === 'agent_settled'); settled.catch(() => {});
  result.prompt = await request({ type: 'prompt', message: 'Without tools, reply only with the public marker from the earlier synthetic tool result.' });
  result.settled = await settled;
  const messages = await request({ type: 'get_messages' });
  const last = messages.data.messages.findLast(message => message.role === 'assistant');
  result.answer = last?.content.filter(c => c.type === 'text').map(c => c.text).join('\n');
  result.stopReason = last?.stopReason;
} catch (error) { result.error = String(error); }
finally {
  child.stdin.end();
  const killer = setTimeout(() => child.kill('SIGKILL'), 5000);
  if (!exited) await new Promise(resolve => child.once('exit', resolve));
  clearTimeout(killer);
}
result.notifications = records.filter(r => r.type === 'extension_ui_request' && r.method === 'notify').map(r => r.message);
result.events = records.filter(r => r.type === 'compaction_start' || r.type === 'compaction_end').map(r => ({ type: r.type, reason: r.reason, aborted: r.aborted, errorMessage: r.errorMessage, hasResult: Boolean(r.result) }));
const entries = readFileSync(sessionFile, 'utf8').trim().split('\n').map(JSON.parse);
result.checkpoints = entries.filter(e => e.type === 'compaction').map(e => ({ id: e.id, strategy: e.details?.strategy, encrypted: e.details?.compactedWindow?.some(item => item.type === 'compaction' && Boolean(item.encrypted_content)) }));
result.ok = !result.error && result.prompt?.success && !result.settled?.aborted && result.stopReason === 'stop'
  && result.events.some(e => e.type === 'compaction_end' && e.reason === 'threshold' && e.hasResult && !e.aborted)
  && result.checkpoints.some(e => e.strategy === 'openai-remote-compaction-v2' && e.encrypted)
  && result.answer?.trim() === 'ASTRA-PUBLIC-CHECK';
writeFileSync(join(dir, 'result.json'), JSON.stringify(result, null, 2));
console.log(join(dir, 'result.json'));
console.log(JSON.stringify({ ok: result.ok, notifications: result.notifications, events: result.events, answer: result.answer }));
assert.ok(result.ok, 'automatic native compaction must reach Remote V2 and preserve the public marker');
