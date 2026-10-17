import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";

export default function (pi: ExtensionAPI) {
  const large = process.env.CLAUDE_POLICY_MODE !== "insufficient";
  for (const [name, length] of [["public_archive", large ? 160_000 : 32_000], ["public_pressure", large ? 160_000 : 288_000]] as const) {
    pi.registerTool({ name, label: name, description: "Return a public synthetic sample. No file or network access.",
      annotations: { readOnlyHint: true }, parameters: Type.Object({}),
      async execute() {
        return { content: [{ type: "text", text: `Public sample ${name}. ` + "public sample ".repeat(Math.ceil(length / 14)) }], details: undefined };
      },
    });
  }
  pi.registerTool({ name: "public_finish", label: "Public finish", description: "Complete the final public synthetic step. No file or network access.",
    parameters: Type.Object({}), async execute() {
      return { content: [{ type: "text", text: "Final public step completed." }], details: undefined };
    },
  });
  let calls = 0;
  pi.registerTool({ name: "public_refill", label: "Public refill", description: "Return the next numbered public synthetic sample. No file or network access.",
    parameters: Type.Object({}), async execute() {
      return { content: [{ type: "text", text: `Public refill ${++calls} of 6. ` + "public sample ".repeat(23_000) }], details: undefined };
    },
  });
  if (process.env.CLAUDE_POLICY_MODE === "restore") pi.registerTool({
    name: "read", label: "Synthetic public read", description: "Return static public resource text. This fixture does not read the filesystem.",
    parameters: Type.Object({ path: Type.Literal("public-resource.txt") }),
    async execute() { return { content: [{ type: "text", text: "Public resource word: ORCHID." }], details: undefined }; },
  });
  const registryKey = Symbol.for("claude-bridge:markRebuildHooks");
  const bridgeGlobal: typeof globalThis & { [registryKey]?: unknown } = globalThis;
  if (process.env.CLAUDE_POLICY_MODE === "unsupported") Reflect.deleteProperty(globalThis, registryKey);
  pi.on("session_start", () => pi.setActiveTools(process.env.CLAUDE_POLICY_MODE === "guard"
    ? ["public_refill"] : process.env.CLAUDE_POLICY_MODE === "restore" ? ["read"]
      : process.env.CLAUDE_POLICY_MODE === "multistep" ? ["public_archive", "public_pressure", "public_finish"] : ["public_archive", "public_pressure"]));
  pi.on("context", (event, ctx) => {
    let support: unknown = null;
    pi.events.emit("claude-bridge:context-edit-support", { version: 1, reply: (value: unknown) => { support = value; } });
    const registry = bridgeGlobal[registryKey];
    ctx.ui.notify(JSON.stringify({ probe: "policy-context", support, hooks: registry instanceof Set ? registry.size : null, tools: event.messages.flatMap(m => m.role === "toolResult"
      ? [{ name: m.toolName, length: JSON.stringify(m.content).length, cleared: JSON.stringify(m.content).includes("Older tool output cleared") }] : []) }), "info");
  });
}
