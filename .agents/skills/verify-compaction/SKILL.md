---
name: verify-compaction
description: "Prove pi-cc-codex-compaction works in a real Pi session: drives Pi in RPC mode with this checkout's extensions, runs a short conversation, triggers /compact, and checks the stored checkpoint and the next turn. Use after changing extensions/, src/ or prompts/, or when asked to verify Claude compaction, Claude context restore, Codex native compaction, or strategy routing."
---

# Verify pi-cc-codex-compaction

The user-facing surface is a Pi session: a user chats, then compaction runs (`/compact` or automatic) and the next turn must still know what mattered. `drive.mjs` reproduces that with real models. It starts `pi --mode rpc` in a fresh fixture project, sends prompts, sends the RPC `compact` command (the same path as `/compact`), and records every protocol record plus the session file. The feature recipes are in [`features/README.md`](features/README.md).

`npm test` covers units and handlers with fakes. It does not replace this check.

## Launch

There is no server. Each run of `drive.mjs` is its own isolated Pi process:

```bash
.agents/skills/verify-compaction/drive.mjs --model <provider/id[:level]> --label <name> \
  [--project-settings '<json>'] [--timeout <seconds per step, default 300>] [--out <dir>] -- \
  "prompt=<text>" compact "compact=<custom instructions>" ...
```

- Pi runs with `-ne` (no discovered extensions, so pi-lens, permission prompts and the globally installed copy of this package stay out). It loads `pi-claude-bridge` and the three `extensions/*.ts` of **this checkout** with `-e`. Run from a worktree and you test that worktree.
- `--no-mcp --no-skills`, a private `--session-dir`, and a fresh `project/` cwd containing `AGENTS.md` and `notes.txt` with a random `secret token: VERIFY-XXXXXXXX`.
- `--project-settings` writes `project/.pi/settings.json` and adds `--approve`. Project settings merge over `~/.pi/agent/settings.json`; use them for strategy and `compaction.modelOverrides` overrides instead of editing the user's settings.
- Ready means the first `prompt` step returned `stopReason: "stop"`. Steps wait for `agent_settled` (prompt) or the command response (compact).
- Override the bridge location with `PI_CLAUDE_BRIDGE=<package dir>`.

It prints the path of `result.json` and exits `0` when every step succeeded, `1` when any step failed (rejected compact, model error, timeout), `2` on bad arguments. Exit `0` does not prove a feature. Check the feature's assertions.

## Doctor

Read-only. Run it first, and again whenever a run fails strangely:

```bash
pi --version
ls ~/.pi/agent/npm/node_modules/pi-claude-bridge/src/index.ts
pi -ne -e ~/.pi/agent/npm/node_modules/pi-claude-bridge/src/index.ts \
  $(printf -- '-e %s ' extensions/*.ts) --list-models | rg 'claude-haiku-5-5|gpt-6-astra'
pi auth check --provider openai-codex --no-refresh   # expect: ready
node --test test/                                     # extensions still load and unit-level behavior holds
```

Both model rows must appear. If `--list-models` errors, an extension in this checkout fails to load and every drive will too.

## Drive

Use the cheapest models that take each path: `claude-bridge/claude-haiku-5-5` (Claude strategy) and `openai-codex/gpt-6-astra` (Codex strategy). Every run makes real model calls, so keep conversations to the recipe's prompts.

A tiny conversation needs `keepRecentTokens: 1` for the driven model, or Pi answers `Nothing to compact (session too small)`:

```bash
--project-settings '{"compaction":{"modelOverrides":{"openai-codex/gpt-6-astra":{"keepRecentTokens":1}}}}'
```

Feature recipes with the exact steps and assertions: [`features/`](features/README.md).

## Evidence

Each run writes `$TMPDIR/verify-compaction/<UTC timestamp>-<label>/` (or `--out`, or `VERIFY_COMPACTION_OUT`):

- `result.json`: model, the fixture `token`, per step `answer`, `stopReason`, `toolCalls`, `notifies` (extension `ctx.ui.notify` lines), the compact response, plus `compactions[]` read back from the session file (`strategy`, `detailKeys`, `fromHook`, `summary`).
- `rpc.jsonl`: every stdout protocol record, in order.
- `sessions/*.jsonl`: the persisted session, the ground truth for what a later turn or reload sees.
- `stderr.log`: present only when Pi wrote diagnostics.
- `project/`: the fixture cwd the model saw.

Proof standards:

- Use the RPC `compact` command or real threshold compaction. Never call handlers directly or write compaction entries by hand.
- Assert the stored checkpoint (`sessions/*.jsonl`) **and** the next turn's behavior. A summary that looks fine proves nothing if the next turn fails.
- A post-compaction answer only proves retention when the fact was outside the kept tail and absent from the summary. Check both (recipes show how).
- Report the run directory with the verdict.

## Cleanup

`drive.mjs` closes Pi's stdin, waits, and SIGKILLs its own child after 10 s. If the driver itself was killed mid-run, find only that run's Pi by its unique session dir and stop it:

```bash
pgrep -f -- "--session-dir <runDir>/sessions" | xargs kill
```

Never `pkill pi`: the user's own Pi sessions are running. Evidence directories are never deleted by cleanup. Remove old ones by hand when no longer needed.
