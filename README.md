# pi-cc-codex-compaction

Pi compaction that follows the host harness of the active model:

- **Claude** (`claude-bridge` provider): Claude Code-style continuation summary (`prompts/claude-compaction-prompt.md`), then restores AGENTS files, used skills and recently touched files after compaction, like Claude Code does.
- **GPT** (`openai-codex` provider; `gpt-6.1-sol`, `gpt-6-astra`): Codex-native Remote V2 compaction via `pi-openai-toolkit`, reproducing Codex 0.162.1 history rebuilding (64k retained user messages, refreshed developer context/AGENTS, trailing tool-output trimming, retries). Fails closed: on error, history is preserved.

Other models fall through to Pi's default compaction.

## Codex input estimate versus remote admission

Before the remote call, the Codex path rewrites only the trailing run of tool outputs (call IDs kept) while a rough bytes/4 estimate exceeds the model window. The estimate only decides how much to trim. If the estimate still exceeds the window, the best-effort history is sent anyway, as in Codex 0.162.1. User and assistant messages and earlier checkpoints are never dropped to make it fit. Only the actual Remote V2 response decides admission. A rejection, or any response without an encrypted checkpoint, cancels compaction and keeps the session history. `.agents/skills/verify-compaction/probe-astra-estimate.mjs` is a live probe for the whitespace-heavy case (real Remote V2 call, synthetic data).

## Configuration

Choose the strategy per model in `~/.pi/agent/settings.json` (or project `.pi/settings.json`):

```json
{
  "pi-cc-codex-compaction": {
    "strategies": {
      "claude-bridge/*": "claude",
      "openai-codex/*": "codex",
      "openai-codex/codex-auto-review": "pi"
    }
  }
}
```

- Keys are `provider/model-id` or `provider/*` (all current and future models of the provider). An exact key wins over `provider/*`.
- Values: `claude`, `codex`, or anything else (e.g. `pi`) to leave the model to Pi's/Toolkit's default compaction.
- Without the setting, the defaults are `claude-bridge/*` → `claude` and `openai-codex/*` → `codex`.
- `codex` needs an `openai-codex-responses` model with Remote V2 access; otherwise compaction is cancelled and history is kept.

Claude options (same settings block):

```json
{ "pi-cc-codex-compaction": { "claude": { "retainedUserMessages": 5, "cleanup": true } } }
```

- `cleanup` (default `true`): only the boolean `false` stops new staged cleanup. See [GAPS.md](GAPS.md).

- `retainedUserMessages` (default 5): the last N user prompts are appended verbatim to the summary in `<recent-user-messages>` (each capped at ~2k tokens, carried forward across compactions), including prompts Pi keeps verbatim after the summary; `kept="k"` marks those so the next compaction does not list them twice. `0` disables.
- After compaction, still-running `pi-background-tasks` tasks and active `pi-subagents` async runs are listed for the model (their public event-bus APIs), like Claude Code's post-compact `task_status`.
- The summarizer also sees the part Pi keeps verbatim (`retainedSuffix`, not summarized), so a turn split by Pi's cut point is not mistaken for pending work.
- The summarizer sees full tool results (Claude Code behaviour). If the history cannot fit the model window, it falls back to Pi's serializer, which cuts each tool result to 2,000 characters; if that still does not fit, the oldest history is dropped (marked in the transcript). A prompt-too-long answer is retried twice with a 20% smaller budget, like Claude Code.
- How much recent history stays verbatim is Pi's `compaction.keepRecentTokens` (per model via `compaction.modelOverrides`). Claude Code's full compact keeps almost nothing; ~8000 keeps roughly the last exchange.

## Claude staged cleanup

With a compatible Claude Bridge, automatic compaction first clears eligible older tool outputs at `turn_end`. The source entries stay in session history. Durable `context_edit` entries replace their active content with a short notice. Call IDs and result metadata stay intact.

Cleanup requires the effective `claude` strategy, a physical `claude-bridge` model, valid provider usage, and `claude.cleanup` not set to `false`. It also needs a way to tell Bridge about committed edits. Either Bridge answers the version 1 `claude-bridge:context-edit-support` query, which this package takes first and never answers for it, or the stock Bridge's private mark-rebuild hooks are present and usable. The private path has no upstream compatibility guarantee, can break on any Bridge update, and is not fail-closed. Read [GAPS.md](GAPS.md) before relying on it. Without either path, the model uses summary compaction without cleanup. Other providers and virtual models also use that fallback.

Cleared outputs are replaced by a short notice. On the private path, a request that synchronizes committed edits also gets one transient user message after its final tool result, telling the model that the host rewrote active context, not the task, so it should continue without repeating completed calls. This is request-local. It is not saved to Pi's session, is skipped when the last message is a real user or assistant message, and may stay in Bridge's own mirror until its next rebuild. Whether it makes Bridge continue unfinished work is checked by the `enough` and `multistep` probes, not assumed. See [GAPS.md](GAPS.md).

To stop new cleanup without removing the package, set `"claude": { "cleanup": false }` and reload Pi. Only the boolean `false` disables it. Summaries, the refill guard, restore, and synchronization of edits that are already committed stay on.

Local policy constants are not upstream Claude Code constants:

- An output needs two later successful assistant observations. Current, unread, failed, previously edited, nested-tool, and non-text outputs stay intact.
- Eligible tools are `read`, `Read`, `grep`, `find`, `ls`, and tools that declare `readOnlyHint`. Instruction-bearing arguments and outputs, including AGENTS and skill reads, stay intact.
- Each candidate must reclaim at least 1,024 estimated tokens. Reclaim credit is one token per eight removed characters, half Pi's character estimate.
- A batch must leave at least 8,192 tokens below the automatic threshold. Otherwise no edits are written, and the summarizer sees the full evidence.

The threshold uses Pi's exact `compaction.enabled`, `reserveTokens`, and model override resolution. Usage includes already-sent restored resources. Cleanup adds pending messages to the larger of that usage plus new tool results and the projected message estimate. It defers cleanup when an earlier boundary handler has proposed context-changing drafts, since those invalidate the usage snapshot. Restored resources are request-local, not part of Pi's persistent projection. Resource caches invalidate when the branch's context-edit watermark changes.

Three successful threshold summaries with at most one successful assistant response between them stop the next automatic threshold continuation. The guard derives its count from branch entries and records the trigger and model in successful checkpoints. A persisted user message, two successful responses, a successful manual or overflow checkpoint, an assistant `aborted` response, or a model change resets the streak. Failed attempts do not count. The stop aborts automatic work and leaves `/compact` available. Explicit overflow still follows Pi's separate bounded recovery path. Virtual models do not use the guard.

A resumed or imported session can already exceed threshold before any `turn_end`. Pi can summarize it during preflight. This extension does not promise sweep-first behavior on that path. If the guard fires during preflight, Pi still stores the new user prompt but aborts its execution. Manual `/compact` clears the streak so work can continue.

The reusable RPC probe takes an optional Bridge package or checkout path. Without one it uses `PI_CLAUDE_BRIDGE`, then the npm-installed `pi-claude-bridge` under `~/.pi/agent/npm/node_modules`:

```bash
for mode in enough multistep insufficient unsupported guard codex restore; do
  node .agents/skills/verify-compaction/probe-claude-policy.mjs $mode
done
```

Run probes serially. They use synthetic public tool results and a 75K threshold on the registered 1M `claude-haiku-5-5` model. Each result records the Bridge `package.json` version, `gitHead` when the metadata has one, the SHA-256 of `src/index.ts`, and a git revision only when the path is itself the root of a git checkout. It also records digests of the production sources and whether cleanup ran through a public reply or the private hooks. The `enough` probe requires the immediate requested answer after cleanup and checks exact tool counts. The `multistep` probe also requires a remaining tool step. Both fork the saved session and resume it in the same process and in a new Pi process. With stock Bridge the native capability reply is null and the private hooks must be present. The probe asserts that and that this package never sent a reply of its own.

The `unsupported` mode hides the private registry inside the probe's own Pi process after Bridge loads, without editing any installed file. That simulates a Bridge update that removes or renames the hooks. It adds public prompt padding to reach the threshold, and checks an absent capability reply, no context edits, and a threshold summary. The padding does not itself prove the eligible-cleanup gate. Handler and unit tests separately prove that a missing registry blocks an otherwise eligible cleanup. The `codex` probe uses public words without tools and checks a native encrypted checkpoint plus the next turn. The `restore` probe checks a public resource word absent from both the summary and retained tail. Each run writes its RPC log, persisted sessions, provider log when available, and assertions under the temporary `claude-policy` directory.

## Claude Bridge maintenance

Stock Bridge 0.9.3 is the target. This package does not patch, install or depend on any Bridge fork. Cleanup there runs through private Bridge hooks that are not a public API. Every Bridge update needs the checks listed in [GAPS.md](GAPS.md) before cleanup can be trusted again. If a future Bridge answers `claude-bridge:context-edit-support`, that public path takes precedence over the private one.

## Install (local)

```bash
git clone <repo> && cd pi-cc-codex-compaction
npm install          # .npmrc sets legacy-peer-deps so Pi host packages are not copied
pi install ./        # or add the path to "packages" in ~/.pi/agent/settings.json
```

Do not also load `npm:pi-openai-toolkit` as a separate Pi package: this package registers its runtime itself.

## Notes

- `npm test`: handler tests load the Pi host from the managed install (`~/.pi/agent/install`) or `PI_HOST_MODULES`; they are skipped without it.

- `pi-openai-toolkit` is pinned exactly because internal modules (`src/remote-v2-client.ts`, `src/serializer.ts`, …) are imported.
- Persisted markers (`claude-continuation-summary-v1`, `codex-0.162.1`) are part of session format; changing them orphans existing checkpoints.
