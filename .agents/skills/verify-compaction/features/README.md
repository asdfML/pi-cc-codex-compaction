# pi-cc-codex-compaction verification map

This directory is the maintained source for verifying what a Pi user sees from this package. Read the index, then use the matching feature file as the recipe.

## Baseline preconditions

- Run from the checkout (or worktree) under test. `drive.mjs` loads that checkout's `extensions/*.ts`.
- The Doctor block in `../SKILL.md` passes.
- Every run gets a fresh fixture project and session dir. Never point the driver at the user's sessions.

## Driving conventions

- All commands run from the repo root. `D=.agents/skills/verify-compaction/drive.mjs`.
- Read results with `jq` on the printed `result.json`. Set `R=<printed path minus /result.json>` (the run dir).
- The four standard prompts, used by most recipes:
  - `P1="prompt=Read notes.txt with the read tool, then reply only OK."`
  - `P2="prompt=Remember that my favourite colour is teal. Reply only OK."`
  - `P3="prompt=Do not use any tools. Reply exactly in the form TOKEN COLOUR: the secret token from notes.txt and my favourite colour."`

## Proof and skip reporting

- Proof = the run dir, the `jq` assertions with their output, and the verdict per sub-feature ID.
- If a model or provider is unavailable, report the sub-feature as unverified with the error from `result.json`. Do not swap in a different strategy's model.

## Feature entry contract

Each feature file has an H1, one paragraph of user-visible behavior, then `Sub-features`, `How to get to it (user POV)`, `Driving it with drive.mjs`, and `Gotchas`.

## Features

- [Claude compaction](./claude-compaction.md): Claude Code-style summary for `claude-bridge` models, with recent user messages and file lists.
- [Claude context restore](./claude-context-restore.md): AGENTS, read files, background tasks and subagents come back after a Claude compaction.
- [Codex native compaction](./codex-native-compaction.md): Remote V2 encrypted checkpoint for `openai-codex` models, replayed on the next turn.
- [Strategy routing](./strategy-routing.md): per-model `strategies` setting picks `claude`, `codex` or Pi's default.
