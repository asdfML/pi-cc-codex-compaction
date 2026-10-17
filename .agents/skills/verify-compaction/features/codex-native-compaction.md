# Codex native compaction

When an `openai-codex` model compacts, history is replaced by an OpenAI Remote V2 encrypted checkpoint and rebuilt the way Codex 0.162.1 does it: retained user messages and fresh developer context around the checkpoint. The next turn replays that window and still knows what mattered. On failure the session keeps its history.

## Sub-features

- `cx-checkpoint` the stored entry has `strategy: openai-remote-compaction-v2`, `codexNative.policy: codex-0.162.1`, and ends with a `compaction` item carrying `encrypted_content`.
- `cx-window` the window holds retained user messages and one developer context item (`codexNative.contextIndex`).
- `cx-replay` the next prompt succeeds and answers from the compacted history.
- `cx-fail-closed` on any error the user sees `Codex native compaction: <error>; context preserved` and no checkpoint is written.

## How to get to it (user POV)

- Type `/compact` in a Pi session on an `openai-codex` Responses model with Remote V2 access (`gpt-6-astra`, `gpt-6.1-sol`).
- Automatic compaction at the threshold (not driven here).

## Driving it with drive.mjs

Preconditions:

- Doctor passes, including `pi auth check --provider openai-codex` → `ready`.

- **Run.** `$D --model openai-codex/gpt-6-astra --label codex-native --project-settings '{"compaction":{"modelOverrides":{"openai-codex/gpt-6-astra":{"keepRecentTokens":1}}}}' -- "$P1" "$P2" compact "$P3"`. Exit `0`.
- **cx-checkpoint / cx-window.** `jq -c 'select(.type=="compaction") | {strategy: .details.strategy, window: [.details.compactedWindow[] | {type, role, enc: ((.encrypted_content // "") | length)}], codexNative: .details.codexNative}' $R/sessions/*.jsonl` shows `openai-remote-compaction-v2`, a window like `user, developer, user, compaction(enc > 0)`, and `codexNative: {policy: "codex-0.162.1", retainedUserMessages: 2, retainedTokenBudget: 64000, contextIndex: 1}`.
- **cx-replay.** `jq '.steps[3] | {stopReason, answer, toolCalls}' $R/result.json`: `stop`, the answer holds the run's `token` and `teal`, and `toolCalls` is empty.
- **cx-estimate.** `node .agents/skills/verify-compaction/probe-astra-estimate.mjs` (live, serial). A synthetic whitespace-heavy tool result plus 260000 seeded usage trips the automatic threshold with an estimate above the window. Expect a `compaction_end` with a result, an encrypted checkpoint in the session, and the public marker in the next answer. A remote rejection would instead show `context preserved` with no checkpoint.
- **cx-fail-closed.** Not driven: forcing a Remote V2 failure needs a broken endpoint or a model without Remote V2, and no such model is in the registry. Unit tests in `test/handlers.test.ts` cover it. Report it as not driven.

## Gotchas

- `gpt-6-astra` has `keepRecentTokens: 256` in the user's settings. That still makes a four-message chat "too small". Override to 1.
- The summary text is the placeholder `[OpenAI remote v2 opaque compaction checkpoint]`. That is expected, so assert on `details`, not the summary.
- `notifies` is empty on success. The Codex path only notifies on failure.
- The token answer can come from retained user messages or the encrypted checkpoint. This proves the replay works, not which item carried the fact.
