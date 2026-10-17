# pi-cc-codex-compaction

Pi compaction that follows the host harness of the active model:

- **Claude** (`claude-bridge` provider): Claude Code-style continuation summary (`prompts/claude-compaction-prompt.md`), then restores AGENTS files, used skills and recently touched files after compaction, like Claude Code does.
- **GPT** (`openai-codex` provider; `gpt-6.1-sol`, `gpt-6-astra`): Codex-native Remote V2 compaction via `pi-openai-toolkit`, reproducing Codex 0.162.1 history rebuilding (64k retained user messages, refreshed developer context/AGENTS, trailing tool-output trimming, retries). Fails closed: on error, history is preserved.

Other models fall through to Pi's default compaction.

## Install (local)

```bash
git clone <repo> && cd pi-cc-codex-compaction
npm install          # .npmrc sets legacy-peer-deps so Pi host packages are not copied
pi install ./        # or add the path to "packages" in ~/.pi/agent/settings.json
```

Do not also load `npm:pi-openai-toolkit` as a separate Pi package: this package registers its runtime itself.

## Notes

- `pi-openai-toolkit` is pinned exactly because internal modules (`src/remote-v2-client.ts`, `src/serializer.ts`, …) are imported.
- Persisted markers (`claude-continuation-summary-v1`, `codex-0.162.1`) are part of session format; changing them orphans existing checkpoints.
