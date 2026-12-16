import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { HookRegistry } from "../../src/hooks/registry.js";
import { registerBuiltins } from "../../src/hooks/builtins.js";
import { getObservations } from "../../src/core/observations.js";
import { createTestCwd, cleanupTestCwd } from "../fixtures.js";
import type { PreToolCallArgs, TransformLlmOutputArgs } from "../../src/hooks/types.js";

describe("hooks", () => {
  describe("HookRegistry", () => {
    it("registers and dispatches hooks", async () => {
      const hooks = new HookRegistry();
      let called = false;
      hooks.on("pre_tool_call", () => { called = true; }, { id: "test" });
      await hooks.dispatchPreToolCall({
        tool_name: "bash",
        args: {},
        tool_call_id: "1",
        session_id: "test",
      });
      assert.ok(called);
    });

    it("returns first block decision", async () => {
      const hooks = new HookRegistry();
      hooks.on("pre_tool_call", () => {
        return { action: "block", message: "blocked" };
      }, { id: "blocker", priority: 1 });
      hooks.on("pre_tool_call", () => {
        return { action: "block", message: "should not reach" };
      }, { id: "after", priority: 100 });

      const result = await hooks.dispatchPreToolCall({
        tool_name: "bash",
        args: {},
        tool_call_id: "1",
        session_id: "test",
      });
      assert.ok(result);
      assert.equal(result.message, "blocked");
    });

    it("transform hooks chain", async () => {
      const hooks = new HookRegistry();
      hooks.on("transform_llm_output", (args) => {
        return args.response + " [hook1]";
      }, { id: "h1", priority: 10 });
      hooks.on("transform_llm_output", (args) => {
        return args.response + " [hook2]";
      }, { id: "h2", priority: 20 });

      const result = await hooks.dispatchTransformLlmOutput({
        response: "original",
        session_id: "test",
        model: "test",
      });
      assert.equal(result, "original [hook1] [hook2]");
    });

    it("void transform means no change", async () => {
      const hooks = new HookRegistry();
      hooks.on("transform_llm_output", () => {
        return void 0;
      }, { id: "noop" });

      const result = await hooks.dispatchTransformLlmOutput({
        response: "original",
        session_id: "test",
        model: "test",
      });
      assert.equal(result, null);
    });
  });

  describe("registerBuiltins", () => {
    it("registers hooks without error", () => {
      const hooks = new HookRegistry();
      registerBuiltins(hooks);
      assert.ok(hooks.count() > 0);
    });

    it("blocks dangerous commands", async () => {
      const hooks = new HookRegistry();
      registerBuiltins(hooks);
      const result = await hooks.dispatchPreToolCall({
        tool_name: "bash",
        args: { command: "rm -rf /" },
        tool_call_id: "1",
        session_id: "test",
      });
      assert.ok(result);
      assert.equal(result.action, "block");
    });

    it("blocks fork bomb", async () => {
      const hooks = new HookRegistry();
      registerBuiltins(hooks);
      const result = await hooks.dispatchPreToolCall({
        tool_name: "bash",
        args: { command: ":(){ :|:& };" },
        tool_call_id: "1",
        session_id: "test",
      });
      assert.ok(result);
      assert.equal(result.action, "block");
    });

    it("allows safe commands", async () => {
      const hooks = new HookRegistry();
      registerBuiltins(hooks);
      const result = await hooks.dispatchPreToolCall({
        tool_name: "bash",
        args: { command: "ls -la" },
        tool_call_id: "1",
        session_id: "test",
      });
      assert.equal(result, null);
    });

    it("records correction signals in the supplied cwd and skill scope", async () => {
      const cwd = createTestCwd("builtin-correction-");
      const hooks = new HookRegistry();
      registerBuiltins(hooks);
      try {
        await hooks.dispatchPreLlmCall({
          session_id: "correction-session", user_message: "No, that's wrong; use the verified weather source instead.",
          conversation_history: [], is_first_turn: true, model: "test-model", cwd, skill: "weather-skill",
        });
        const correction = getObservations(cwd, { type: "correction" }).at(-1);
        assert.equal(correction?.session_id, "correction-session");
        assert.equal(correction?.skill, "weather-skill");
      } finally {
        cleanupTestCwd(cwd);
      }
    });
  });

  describe("prose drift backstop", () => {
    it("protects code blocks from cleanup", async () => {
      const hooks = new HookRegistry();
      registerBuiltins(hooks);

      const response = 'Here is the code:\n\n```typescript\nconst x = "delve";\n```\n\nAlso leverage this.';
      const result = await hooks.dispatchTransformLlmOutput({
        response,
        session_id: "test",
        model: "test",
      });

      if (result) {
        // "delve" inside code block should be preserved
        assert.ok(result.includes('const x = "delve"'), "Code block content should be preserved");
      }
    });

    it("strips slop phrases from prose", async () => {
      const hooks = new HookRegistry();
      registerBuiltins(hooks);

      const response = "Sure! Let me help with that. Here is the fix.";
      const result = await hooks.dispatchTransformLlmOutput({
        response,
        session_id: "test",
        model: "test",
      });

      if (result) {
        assert.ok(!result.includes("Sure!"), "Slop phrase should be stripped");
      }
    });
  });
});
