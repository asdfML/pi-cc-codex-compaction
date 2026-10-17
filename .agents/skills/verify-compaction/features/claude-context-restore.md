# Claude context restore

After a Claude compaction, the next turn gets back the current AGENTS files, used skills, the most recently touched files, and any still-running background tasks or async subagents. The user can ask about a file read before compaction and the model answers without re-reading it.

## Sub-features

- `cr-notify` the user sees `Claude context restored: N AGENTS, S skills, F files/references, ...`.
- `cr-files` contents of recently read files reach the model after compaction.
- `cr-agents` AGENTS files are re-read from disk, so an edit made before the next turn is what the model sees.

## How to get to it (user POV)

- Any compaction on a `claude-bridge` model, then the next prompt.

## Driving it with drive.mjs

Preconditions:

- Doctor passes. Use the same run as [Claude compaction](./claude-compaction.md) or repeat it.

- **Run.** `$D --model claude-bridge/claude-haiku-5-5 --label claude-restore --project-settings '{"compaction":{"modelOverrides":{"claude-bridge/claude-haiku-5-5":{"keepRecentTokens":1}}}}' -- "$P1" "$P2" compact "$P3"`.
- **cr-notify.** `jq '.steps[2].notifies' $R/result.json` contains `Claude context restored: 2 AGENTS, 0 skills, 1 files/references, no background tasks, no subagents` (2 AGENTS = `~/.pi/agent/AGENTS.md` + fixture).
- **cr-files.** `jq '{token, answer: .steps[3].answer, tools: .steps[3].toolCalls}' $R/result.json`: the answer contains the token and `tools` is empty.
- **Rule out other sources.** The token must be outside both the summary and the kept tail:
  - `jq -r '.compactions[0].summary' $R/result.json | rg -c "$(jq -r .token $R/result.json)"` prints nothing (exit 1).
  - `jq -c '{id, type, role: .message.role}' $R/sessions/*.jsonl` shows that the compaction's `firstKeptEntryId` (`jq -r '.steps[2].data.firstKeptEntryId' $R/result.json`) comes **after** the `toolResult` entry. Only then does the answer prove the restore.
- **cr-agents.** Not driven automatically: `drive.mjs` writes the fixture before launch and has no step to edit files mid-run. To check it, add a P1 that asks the model to append a line to `AGENTS.md` with the edit tool, compact, then ask for that line with tools disabled.

## Gotchas

- The restore message is injected per request in `context_with_system` and is never written to the session file. Searching `sessions/` for `claude-context-restore` finds nothing. Prove it by behavior, as above.
- If the kept tail still contains the `read` result, a correct answer proves nothing. Keep `keepRecentTokens: 1`.
- Background-task and subagent restore need `pi-background-tasks` / `pi-subagents` loaded, and `drive.mjs` runs with `-ne`. It reports `no background tasks, no subagents` by design.
