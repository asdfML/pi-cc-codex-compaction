import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";

export default function (pi: ExtensionAPI) {
  let edited = false;
  pi.registerTool({
    name: "public_fixture",
    label: "Public fixture",
    description: "Return a static public color fixture. No files or network are accessed.",
    parameters: Type.Object({}),
    async execute() {
      return { content: [{ type: "text", text: "Public fixture color: amber." }], details: undefined };
    },
  });
  pi.registerTool({
    name: "public_tick",
    label: "Public tick",
    description: "Return a static public acknowledgement without accessing files or network.",
    parameters: Type.Object({}),
    async execute() {
      return { content: [{ type: "text", text: "Acknowledged." }], details: undefined };
    },
  });
  pi.on("session_start", () => {
    pi.setActiveTools(["public_fixture", "public_tick"]);
    edited = false;
  });
  pi.on("context", (event, ctx) => {
    let support: unknown = null;
    pi.events.emit("claude-bridge:context-edit-support", { version: 1, reply: (value: unknown) => { support = value; } });
    ctx.ui.notify(JSON.stringify({ probe: "context", sessionId: ctx.sessionManager.getSessionId(), support,
      messageCount: event.messages.length,
      fixtures: event.messages.flatMap(message => message.role === "toolResult" && message.toolName === "public_fixture"
        ? [message.content] : []),
    }), "info");
  });
  pi.on("turn_end", (event, ctx) => {
    if (edited) return;
    if (process.env.BRIDGE_PROBE_MODE === "next" ? event.toolResults.length > 0
      : !event.toolResults.some(result => result.toolName === "public_tick")) return;
    const target = ctx.sessionManager.getBranch().find(entry =>
      entry.type === "message" && entry.message.role === "toolResult" && entry.message.toolName === "public_fixture");
    if (!target) return;
    edited = true;
    return { entries: [{ type: "context_edit", targetId: target.id,
      replacement: { content: [{ type: "text", text: "Public fixture color: violet." }] } }] };
  });
}
