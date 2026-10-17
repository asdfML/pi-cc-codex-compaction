import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import test from "node:test";
import { runningBackgroundTasks } from "../src/background-tasks.ts";

function bus() {
  const e = new EventEmitter();
  return { emit: (c: string, d: unknown) => e.emit(c, d), on: (c: string, h: (d: unknown) => void) => (e.on(c, h), () => e.off(c, h)) } as any;
}

test("returns only running tasks from pi-background-tasks", async () => {
  const events = bus();
  events.on("pi-background-tasks:request:v1", (req: any) => events.emit("pi-background-tasks:response:v1", { request_id: req.request_id, ok: true,
    result: { tasks: [{ id: "a", command: "npm test", status: "running", outputPath: "/o", startTime: 1 }, { id: "b", command: "ls", status: "completed", outputPath: "/p", startTime: 2 }] } }));
  assert.deepEqual((await runningBackgroundTasks(events)).map(t => t.id), ["a"]);
});

test("no provider → empty after timeout", async () => {
  assert.deepEqual(await runningBackgroundTasks(bus(), 20), []);
});

test("returns only active pi-subagents runs", async () => {
  const { activeSubagents } = await import("../src/background-tasks.ts");
  const events = bus();
  events.on("subagents:rpc:v1:request", (req: any) => events.emit(`subagents:rpc:v1:reply:${req.requestId}`, { version: 1, requestId: req.requestId, success: true,
    data: { asyncSnapshot: { runs: [{ id: "r1", kind: "subagent", label: "reviewer", state: "running" }, { id: "r2", kind: "subagent", label: "x", state: "complete" }] } } }));
  assert.deepEqual((await activeSubagents(events)).map(r => r.id), ["r1"]);
});
