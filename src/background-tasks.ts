import { randomUUID } from "node:crypto";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

// pi-background-tasks EventBus API v1 (docs/api/eventbus-v1.md in that package).
const REQUEST = "pi-background-tasks:request:v1";
const RESPONSE = "pi-background-tasks:response:v1";

export type RunningTask = { id: string; name?: string; command: string; description?: string; outputPath: string; startTime: number };

// Running tasks at compaction time, like Claude Code's post-compact task_status; [] when the package is absent.
export function runningBackgroundTasks(events: ExtensionAPI["events"], timeoutMs = 1_000): Promise<RunningTask[]> {
  const requestId = `pi-cc-codex-compaction:${randomUUID()}`;
  return new Promise(resolve => {
    let off = () => {};
    const done = (tasks: RunningTask[]) => { clearTimeout(timer); off(); resolve(tasks); };
    const timer = setTimeout(() => done([]), timeoutMs);
    off = events.on(RESPONSE, (frame: any) => {
      if (frame?.request_id !== requestId) return;
      done(frame.ok ? (frame.result?.tasks ?? []).filter((t: any) => t.status === "running")
        .map(({ id, name, command, description, outputPath, startTime }: any) => ({ id, name, command, description, outputPath, startTime })) : []);
    });
    events.emit(REQUEST, { schema_version: "pi-background-tasks.extension-request.v1", request_id: requestId, operation: "status", payload: {} });
  });
}
