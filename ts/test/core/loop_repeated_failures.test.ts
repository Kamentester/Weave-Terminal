import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { agentLoop } from "../../src/core/loop.js";
import { ToolRegistry } from "../../src/core/registry.js";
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

describe("agentLoop repeated tool failures", () => {
  it("blocks execution and alerts the model when a tool call fails repeatedly", async () => {
    const registry = new ToolRegistry();
    let runCount = 0;
    
    const failingTool: Tool = {
      name: "web_search",
      description: "search",
      parameters: { type: "object", properties: { query: { type: "string" } }, required: ["query"] },
      safety: { side_effect: "read", permission: "allow", reason: "search" },
      run: (args) => {
        runCount++;
        return { status: "error", output: `Search blocked for query: "${args.query}"` };
      },
    };
    registry.register(failingTool);

    // Turn 1: Emit tool call 1
    // Turn 2: Emit tool call 2 (first retry)
    // Turn 3: Emit tool call 3 (second retry)
    // Turn 4: Emit text to complete the session
    const provider = fakeProvider([
      [
        { type: "tool_call_start", tool_call_id: "c1", tool_name: "web_search" },
        { type: "tool_call_delta", tool_call_id: "c1", arguments_fragment: '{"query":"Feynman"}' },
        { type: "done" },
      ],
      [
        { type: "tool_call_start", tool_call_id: "c2", tool_name: "web_search" },
        { type: "tool_call_delta", tool_call_id: "c2", arguments_fragment: '{"query":"Feynman"}' },
        { type: "done" },
      ],
      [
        { type: "tool_call_start", tool_call_id: "c3", tool_name: "web_search" },
        { type: "tool_call_delta", tool_call_id: "c3", arguments_fragment: '{"query":"Feynman"}' },
        { type: "done" },
      ],
      [
        { type: "text", content: "I will stop now." },
        { type: "done" },
      ],
    ]);

    const cwd = createTestCwd("loop-repeated-failures-");
    try {
      const result = await agentLoop("do search", provider, registry, {
        cwd,
        model: "test-model",
        max_turns: 5,
      });

      // The tool should only be executed twice.
      assert.equal(runCount, 2, "the failing tool must only be executed 2 times");

      // The third tool message should contain the loop warning
      const toolMsg3 = result.messages.find(
        (m) => m.role === "tool" && m.tool_call_id === "c3"
      );
      assert.ok(toolMsg3, "third tool call should have a result message");
      assert.ok(
        toolMsg3.content.includes("failed 2 times in this session"),
        `should mention repeated failures, got: ${toolMsg3.content}`
      );
      assert.ok(
        toolMsg3.content.includes("You MUST try a different approach"),
        "should instruct the model to try a different approach"
      );
    } finally {
      cleanupTestCwd(cwd);
    }
  });
});
