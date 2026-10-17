# Strategy routing

The `pi-cc-codex-compaction.strategies` setting decides per model which compaction runs: `claude`, `codex`, or anything else (e.g. `pi`) for Pi's default. An exact `provider/id` key wins over `provider/*`, and without the setting `claude-bridge/*` → `claude` and `openai-codex/*` → `codex`.

## Sub-features

- `rt-default` with no override, each provider gets its strategy (covered by the Claude and Codex recipes).
- `rt-exact-pi` an exact key set to `pi` overrides `claude-bridge/*` and the model gets Pi's default compaction with no Claude notifies.

## How to get to it (user POV)

- Edit `~/.pi/agent/settings.json` or the project's `.pi/settings.json`, then `/compact`.

## Driving it with drive.mjs

Preconditions:

- Doctor passes.

- **rt-exact-pi.** `$D --model claude-bridge/claude-haiku-5-5 --label strategy-pi --project-settings '{"pi-cc-codex-compaction":{"strategies":{"claude-bridge/claude-haiku-5-5":"pi"}},"compaction":{"modelOverrides":{"claude-bridge/claude-haiku-5-5":{"keepRecentTokens":1}}}}' -- "$P1" "$P2" compact`. Exit `0`.
- **Assert.** `jq '{notifies: .steps[2].notifies, c: [.compactions[] | {strategy, fromHook, detailKeys}]}' $R/result.json`: `notifies` is `[]`, `strategy` is `null`, `fromHook` is `false`, `detailKeys` is `["readFiles","modifiedFiles"]`. The summary uses Pi's `## Goal` format.
- **rt-default.** A Claude run must show `claude-continuation-summary-v1` and a Codex run `openai-remote-compaction-v2`. Reuse those recipes' results.

## Gotchas

- The project override merges over the user's global `strategies` (`claude-bridge/*: claude`, `openai-codex/*: codex`, `openai-codex/codex-auto-review: pi`). The exact key wins, which is the behavior under test.
- Project settings load only with `--approve`. `drive.mjs` adds it whenever `--project-settings` is given.
