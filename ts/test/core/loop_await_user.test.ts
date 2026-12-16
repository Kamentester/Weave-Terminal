import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { agentLoop } from "../../src/core/loop.js";
import { ToolRegistry } from "../../src/core/registry.js";
import type { Provider, Tool } from "../../src/core/types.js";
import { cleanupTestCwd, createTestCwd } from "../fixtures.js";

describe("agentLoop await_user tool results", () => {
  it("ends the run and blocks later calls from the same model batch", async () => {
    const cwd = createTestCwd("await-user-");
    const registry = new ToolRegistry();
    let providerTurns = 0;
    let distilTurns = 0;
    let laterToolRuns = 0;

    const pause: Tool = {
      name: "pause",
      description: "Ask for user input",
      parameters: { type: "object", properties: {} },
      safety: { side_effect: "write", permission: "allow", reason: "test" },
      run: () => ({ status: "ok", output: "Is this behaviour right?", await_user: true }),
    };
    const later: Tool = {
      name: "later",
      description: "Must not run before the user responds",
      parameters: { type: "object", properties: {} },
      safety: { side_effect: "write", permission: "allow", reason: "test" },
      run: () => {
        laterToolRuns++;
        return { status: "ok", output: "ran" };
      },
    };
    registry.register(pause);
    registry.register(later);

    const provider: Provider = {
      async *stream_completion() {
        providerTurns++;
        yield { type: "tool_call_start", tool_call_id: "pause-1", tool_name: "pause" } as const;
        yield { type: "tool_call_delta", tool_call_id: "pause-1", arguments_fragment: "{}" } as const;
        yield { type: "tool_call_start", tool_call_id: "later-1", tool_name: "later" } as const;
        yield { type: "tool_call_delta", tool_call_id: "later-1", arguments_fragment: "{}" } as const;
        yield { type: "done", finish_reason: "tool_calls" } as const;
      },
    };
    const noOpDistilProvider: Provider = {
      async *stream_completion() {
        distilTurns++;
        yield { type: "done", finish_reason: "stop" } as const;
      },
    };

    try {
      const result = await agentLoop("draft something and ask me", provider, registry, {
        cwd,
        model: "test-model",
        max_turns: 3,
        distilProvider: noOpDistilProvider,
      });

      assert.equal(providerTurns, 1, "must not ask the model for another turn");
      assert.equal(distilTurns, 0, "an incomplete interaction must not enter no-skill learning");
      assert.equal(laterToolRuns, 0, "later calls in the same batch must be blocked");
      assert.equal(result.final_answer, "Is this behaviour right?");
      assert.equal(result.stop_reason, "await_user");
      assert.equal(result.messages.at(-1)?.role, "assistant");
      assert.equal(result.messages.at(-1)?.content, "Is this behaviour right?");
      const blocked = result.messages.find((message) => message.tool_call_id === "later-1");
      assert.match(blocked?.content ?? "", /Blocked until the user responds/);
    } finally {
      cleanupTestCwd(cwd);
    }
  });
});
