# Claude compaction

When a `claude-bridge` model compacts, the user gets a Claude Code-style continuation summary instead of Pi's default one, followed by their recent prompts verbatim and the lists of files read and modified. The next turn continues from it.

## Sub-features

- `cc-summary` the checkpoint is produced by this extension (`strategy: claude-continuation-summary-v1`, `fromHook: true`).
- `cc-recent-users` the summary ends with `<recent-user-messages>` holding the last prompts.
- `cc-file-lists` `<read-files>` / `<modified-files>` list files touched before the cut.
- `cc-notify` the user sees `Claude compaction: <model>, <mode>` while it runs.
- `cc-custom` `/compact <instructions>` passes the focus to the summarizer.

## How to get to it (user POV)

- Type `/compact` (optionally with focus text) in a Pi session on a `claude-bridge` model.
- Automatic compaction when the context crosses the threshold (same handler; not driven here because it needs a huge context).

## Driving it with drive.mjs

Preconditions:

- Doctor passes; `claude-bridge/claude-haiku-5-5` is listed.

- **Run.** `$D --model claude-bridge/claude-haiku-5-5 --label claude-compaction --project-settings '{"compaction":{"modelOverrides":{"claude-bridge/claude-haiku-5-5":{"keepRecentTokens":1}}}}' -- "$P1" "$P2" compact "$P3"`. Exit `0`.
- **cc-summary.** `jq '.compactions[] | {strategy, fromHook}' $R/result.json` gives `"claude-continuation-summary-v1"` and `true`.
- **cc-recent-users / cc-file-lists.** `jq -r '.compactions[0].summary' $R/result.json | tail -12` shows `<recent-user-messages>` with both P1 and P2 texts and `<read-files>` containing `notes.txt`.
- **cc-notify.** `jq '.steps[2].notifies' $R/result.json` contains `info: Claude compaction: claude-haiku-5-5, full tool results`.
- **Next turn.** `jq '.steps[3] | {stopReason, answer, toolCalls}' $R/result.json`: `stop`, the answer holds `teal`, `toolCalls` is empty.
- **cc-custom.** Same run with `"compact=Mention the word FLAMINGO in the summary"` instead of `compact`. `jq -r '.compactions[0].summary' $R/result.json | rg FLAMINGO` matches.

## Gotchas

- Without `keepRecentTokens: 1` the compact step fails with `Nothing to compact (session too small)`. The user's settings give Claude models 8000.
- `pi auth check --provider claude-bridge` prints `not_ready` even when the bridge works. The bridge authenticates itself, so trust a successful P1 instead.
- Mode `full tool results` is the normal path. `truncated tool results` / `oldest history dropped` only appear near the model's window and are covered by unit tests, not here.
- A failed summary shows `error: Claude compaction cancelled; history preserved: ...` in `notifies` and `success: false`. That is the fail-closed path, not a pass.
