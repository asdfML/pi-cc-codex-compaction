# Known gaps

## Staged cleanup depends on unsupported Bridge internals

Claude staged cleanup integrates with stock `pi-claude-bridge` 0.9.3 through a private hook, not a public contract. This project owns compatibility checks for that use. It has no upstream compatibility guarantee.

- `src/bridge-sync.ts` reads `globalThis[Symbol.for("claude-bridge:markRebuildHooks")]`, a `Set` of `(piSession: string | null, event: string) => void` functions, and calls every hook with the owning Pi session id after a `context_edit` is committed. This tells Bridge to rebuild that session's mirror and discard a parked query.
- The adapter never answers `claude-bridge:context-edit-support`. If Bridge itself answers with version 1, the public path wins and the private hooks are not used.
- Cleanup is planned only when the public reply or a nonempty registry of functions exists. A missing, malformed or empty registry leaves summary compaction in place.
- Verified identity: `pi-claude-bridge` 0.9.3, `src/index.ts` SHA-256 `7c5d684cf5a82c5b7b1d38559af3125de6b6098342eeecb1ff61eca1f583e052`, source commit `874fa7c`. Shape checks can pass while the meaning changes, so a matching registry shape in a later release proves nothing.

### Failure behavior is not fail-closed

If a hook throws, or committed edits cannot be synchronized because the registry vanished, the adapter calls the remaining hooks, does not record success, disables new cleanup for that session, notifies, and calls `ctx.abort()`. It retries on the next `context` event and clears the block once every hook succeeds.

`ctx.abort()` is not a provider barrier. Pi can still dispatch the current request, and that request may reach Bridge with context that does not match Pi's edited history. Synchronization is not proven fail-closed. Never treat a run with a notification of this kind as a successful cleanup.

### Other costs and limits

- Marking a rebuild forces Bridge to rebuild its mirror from Pi history and resend the retained context. Bridge documents that the next request usually loses prompt-cache reuse past the system prompt.
- After a rebuild, Bridge's own continuation prompt calls rewritten history a summary. A first trial that only extended the cleanup notice failed the stock 0.9.3 `enough` probe: the model said nothing was pending instead of giving the requested answer. The notice is again the short original text. Instead, when synchronization succeeds at a request whose last message is a tool result, the adapter appends one transient user message to that request's context (`CONTINUATION_PROMPT` in `src/bridge-sync.ts`). It says the host rewrote active context, not the task, and tells the model to continue from the latest tool result without repeating completed calls. It is never added when the last message is a user or assistant message, so real prompts and steering are not overridden, and it is never added on the public path or for Codex.
- The transient message is not a Pi session entry and never reaches Pi's saved history. It is visible to the model, and Bridge may keep it in its own mirror until the mirror next rebuilds, so a later request can still show it. Retries of the same tool-result request get the same message again without another mark. The next tool step does not inherit that continuation anchor. The repaired path passed two `enough` and two `multistep` runs on stock 0.9.3 with Pi 1.3.0 and `claude-haiku-5-5`. Each checked the requested answer, exact tool counts, preserved originals, fork, resume, and cold resume. Bridge logs confirmed mark, rebuild, and dispatch of the transient instruction instead of its summary fallback. This covers the probe scenarios, not every model, retry race, or history. Keep those assertions when checking an update.
- Any `context_edit` entry on the branch, including one written by another extension, triggers one synchronization. A resumed session with existing edits is marked once on its first request.
- Edits already committed are still synchronized when `claude.cleanup` is `false` or the strategy changes, because skipping them would leave Bridge stale.

### Emergency disable

Set `"claude": { "cleanup": false }` under `pi-cc-codex-compaction` in settings and reload Pi. Only the boolean `false` disables new cleanup. The default is `true`, and any other value, including the string `"false"`, leaves cleanup on. Summaries, the refill guard and restore are unchanged, and synchronization of already committed edits continues. A session that already holds committed edits and cannot synchronize them keeps reporting the failure until its Bridge hooks work again, or until you continue it on a branch without those edits.

### Required after every Bridge update

Run these checks from this project's source checkout. The npm distribution contains this warning but not the test suite or RPC probes. The adapter does not enforce a version allowlist. Disable new cleanup before updating and keep it disabled in your working sessions until verification passes. The probe uses a separate synthetic session and explicitly enables cleanup in that session's project settings. It does not change your working settings.

1. Compare the SHA-256 of the installed `src/index.ts` with the value above. If it differs, review the diff for `markRebuildHooks`, `MARK_REBUILD_HOOKS_KEY`, `markRebuildForSession`, `historyRewrittenBySession`, and the continuation prompt text.
2. Run `npm test`.
3. Run these against the updated package, serially, with the probe's recorded package version, `gitHead` when present and `index.ts` digest:
   `enough`, `multistep`, `insufficient`, `unsupported`, `guard`, `codex`, `restore`.
   Example: `node .agents/skills/verify-compaction/probe-claude-policy.mjs enough`.
4. Record a new version and hash here only after those results pass. Until then, assume cleanup may be unsafe and use the emergency disable.
