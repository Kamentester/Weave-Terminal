import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { agentLoop } from "../../src/core/loop.js";
import { ToolRegistry } from "../../src/core/registry.js";
import { HookRegistry } from "../../src/hooks/registry.js";
import type { Provider, StreamEvent, Tool } from "../../src/core/types.js";
import { createTestCwd, cleanupTestCwd } from "../fixtures.js";

function fakeProvider(eventsPerTurn: StreamEvent[][]): Provider {
  let turn = 0;
  return {
    async *stream_completion(): AsyncIterable<StreamEvent> {
      const evs = eventsPerTurn[turn++] ?? [{ type: "done" }];
      for (const e of evs) yield e;
    },
  };
}

describe("continue nudge user-question guard", () => {
  it("does not nudge when the model asks the user a question", async () => {
    const cwd = createTestCwd("nudge-question-");
    const registry = new ToolRegistry();
    const spy: Tool = {
      name: "probe",
      description: "probe",
      parameters: { type: "object", properties: {}, required: [] },
      safety: { side_effect: "none", permission: "allow", reason: "test" },
      run: () => ({ status: "ok", output: "probed" }),
    };
    registry.register(spy);

    const provider = fakeProvider([
      [
        { type: "tool_call_start", tool_call_id: "c1", tool_name: "probe" },
        { type: "tool_call_delta", tool_call_id: "c1", arguments_fragment: "{}" },
        { type: "done", finish_reason: "tool_calls" },
      ],
      [
        { type: "text", content: "Give me more context and I'll proceed." },
        { type: "done", finish_reason: "stop" },
      ],
    ]);

    const noOpDistil: Provider = {
      async *stream_completion() { yield { type: "done", finish_reason: "stop" } as const; },
    };

    try {
      const result = await agentLoop("run the probe then ask me", provider, registry, {
        cwd,
        model: "test-model",
        max_turns: 5,
        tool_call_capability: "text",
        distilProvider: noOpDistil,
      });

      assert.equal(result.final_answer, "Give me more context and I'll proceed.");
      const nudge = result.messages.find(
        (m) => m.role === "user" && m.content.includes("stopped without making a tool call"),
      );
      assert.equal(nudge, undefined, "continue nudge must not fire on a user question");
    } finally {
      cleanupTestCwd(cwd);
    }
  });

  it("does not let pre-verify override a request for user input", async () => {
    const cwd = createTestCwd("verify-question-");
    const registry = new ToolRegistry();
    const hooks = new HookRegistry();
    let providerTurns = 0;
    const edit: Tool = {
      name: "edit",
      description: "edit",
      parameters: { type: "object", properties: {}, required: [] },
      safety: { side_effect: "write", permission: "allow", reason: "test" },
      run: () => ({ status: "ok", output: "edited", changed_files: ["example.txt"] }),
    };
    registry.register(edit);
    hooks.on("pre_verify", () => ({
      action: "continue",
      message: "Check the edit before finishing.",
    }), { id: "test:pre-verify", priority: 1 });

    const provider: Provider = {
      async *stream_completion() {
        providerTurns++;
        if (providerTurns === 1) {
          yield { type: "tool_call_start", tool_call_id: "edit-1", tool_name: "edit" } as const;
          yield { type: "tool_call_delta", tool_call_id: "edit-1", arguments_fragment: "{}" } as const;
          yield { type: "done", finish_reason: "tool_calls" } as const;
          return;
        }
        yield { type: "text", content: "Should I continue?" } as const;
        yield { type: "done", finish_reason: "stop" } as const;
      },
    };
    const noOpDistil: Provider = {
      async *stream_completion() { yield { type: "done", finish_reason: "stop" } as const; },
    };

    try {
      const result = await agentLoop("make one edit then ask me", provider, registry, {
        cwd,
        model: "test-model",
        max_turns: 5,
        tool_call_capability: "text",
        distilProvider: noOpDistil,
      }, hooks);

      assert.equal(providerTurns, 2, "pre-verify must not schedule another model turn");
      assert.equal(result.final_answer, "Should I continue?");
      assert.equal(result.messages.some((m) => m.content === "Check the edit before finishing."), false);
    } finally {
      cleanupTestCwd(cwd);
    }
  });

  it("still nudges when the model narrates without acting or asking", async () => {
    const cwd = createTestCwd("nudge-narrate-");
    const registry = new ToolRegistry();
    const spy: Tool = {
      name: "probe",
      description: "probe",
      parameters: { type: "object", properties: {}, required: [] },
      safety: { side_effect: "none", permission: "allow", reason: "test" },
      run: () => ({ status: "ok", output: "probed" }),
    };
    registry.register(spy);

    const provider = fakeProvider([
      [
        { type: "tool_call_start", tool_call_id: "c1", tool_name: "probe" },
        { type: "tool_call_delta", tool_call_id: "c1", arguments_fragment: "{}" },
        { type: "done", finish_reason: "tool_calls" },
      ],
      [
        { type: "text", content: "Let me write the file now." },
        { type: "done", finish_reason: "stop" },
      ],
      [
        { type: "text", content: "Done." },
        { type: "done", finish_reason: "stop" },
      ],
    ]);

    const noOpDistil: Provider = {
      async *stream_completion() { yield { type: "done", finish_reason: "stop" } as const; },
    };

    try {
      const result = await agentLoop("run the probe then write a file", provider, registry, {
        cwd,
        model: "test-model",
        max_turns: 5,
        tool_call_capability: "text",
        distilProvider: noOpDistil,
      });

      const nudge = result.messages.find(
        (m) => m.role === "user" && m.content.includes("stopped without making a tool call"),
      );
      assert.ok(nudge, "nudge must fire when the model narrates without acting or asking");
    } finally {
      cleanupTestCwd(cwd);
    }
  });
});
