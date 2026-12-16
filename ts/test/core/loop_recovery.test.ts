import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { agentLoop } from "../../src/core/loop.js";
import { ToolRegistry } from "../../src/core/registry.js";
import { saveRunState, loadRunState } from "../../src/core/run_state.js";
import { createTestCwd, cleanupTestCwd } from "../fixtures.js";
import type { Provider, StreamEvent, Tool } from "../../src/core/types.js";

function countingProvider(counter: { calls: number }): Provider {
  return {
    async *stream_completion(): AsyncIterable<StreamEvent> {
      counter.calls++;
      yield { type: "text", content: "Recovered safely." };
      yield { type: "done", finish_reason: "stop" };
    },
  };
}

describe("agentLoop recovery gate", () => {
  it("makes no provider call without an explicit recovery choice", async () => {
    const cwd = createTestCwd("loop-recovery-gate-");
    const counter = { calls: 0 };
    try {
      saveRunState(cwd, {
        version: 1, sessionId: "old", prompt: "change file", phase: "tool",
        uncertainAction: { kind: "write", display: "target.txt" }, updatedAt: new Date().toISOString(),
      });
      const result = await agentLoop("new prompt", countingProvider(counter), new ToolRegistry(), {
        cwd, model: "test-model",
      });
      assert.equal(result.stop_reason, "recovery_required");
      assert.equal(counter.calls, 0);
      assert.ok(loadRunState(cwd)?.uncertainAction);
    } finally {
      cleanupTestCwd(cwd);
    }
  });

  it("blocks deterministic replay of an uncertain effect without an exact retry choice", async () => {
    const cwd = createTestCwd("loop-recovery-replay-");
    let ran = false;
    let turn = 0;
    const provider: Provider = {
      async *stream_completion(): AsyncIterable<StreamEvent> {
        if (turn++ === 0) {
          yield { type: "tool_call_start", tool_call_id: "c1", tool_name: "bash" };
          yield { type: "tool_call_delta", tool_call_id: "c1", arguments_fragment: '{"command":"npm test"}' };
          yield { type: "done", finish_reason: "tool_calls" };
        } else {
          yield { type: "text", content: "Stopped for operator choice." };
          yield { type: "done", finish_reason: "stop" };
        }
      },
    };
    const registry = new ToolRegistry();
    registry.register({
      name: "bash", description: "shell", parameters: { type: "object", properties: {} },
      safety: { side_effect: "shell", permission: "allow", reason: "test" },
      run: () => { ran = true; return { status: "ok", output: "ran" }; },
    } as Tool);
    try {
      saveRunState(cwd, {
        version: 1, sessionId: "old", prompt: "test", phase: "tool",
        uncertainAction: { kind: "shell", display: "npm test" }, updatedAt: new Date().toISOString(),
      });
      const result = await agentLoop("continue", provider, registry, {
        cwd, model: "test-model", recovery_action: "resume",
      });
      assert.equal(ran, false);
      assert.ok(result.messages.some((message) => message.role === "tool" && /explicit retry choice/.test(message.content)));
    } finally {
      cleanupTestCwd(cwd);
    }
  });

  it("resumes only after an explicit choice and clears state after persistence", async () => {
    const cwd = createTestCwd("loop-recovery-resume-");
    const counter = { calls: 0 };
    try {
      saveRunState(cwd, {
        version: 1, sessionId: "old", prompt: "change file", phase: "tool",
        uncertainAction: { kind: "shell", display: "npm test" }, updatedAt: new Date().toISOString(),
      });
      const result = await agentLoop("continue", countingProvider(counter), new ToolRegistry(), {
        cwd, model: "test-model", recovery_action: "resume",
      });
      assert.equal(result.final_answer, "Recovered safely.");
      assert.equal(counter.calls, 1);
      assert.equal(loadRunState(cwd), null);
    } finally {
      cleanupTestCwd(cwd);
    }
  });
});
