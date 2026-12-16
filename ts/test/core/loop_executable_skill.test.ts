import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "fs";
import { join } from "path";
import { agentLoop } from "../../src/core/loop.js";
import { ToolRegistry } from "../../src/core/registry.js";
import { HookRegistry } from "../../src/hooks/registry.js";
import { saveRunState } from "../../src/core/run_state.js";
import { getObservations } from "../../src/core/observations.js";
import { createTestCwd, cleanupTestCwd } from "../fixtures.js";
import type { CompletionRequest, Provider, StreamEvent } from "../../src/core/types.js";

function writeExecutableSkill(
  cwd: string,
  workflowExpression = `({ status: "ok", output: "workflow:" + prompt + "|" + cwd + "|" + session_id })`,
): void {
  const dir = join(cwd, ".weave", "skills", "weather-skill");
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "weather-skill.md"), "# Weather calibration\nUse calibrated local weather evidence only.\n", "utf-8");
  writeFileSync(join(dir, "weather-skill.ts"), `
export const manifest = {"name":"weather-skill","description":"Answer local weather requests","trigger":"weather","fast_path":"Run the weather workflow","gates":[],"tier":"production"};
export function register(api: any) {
  api.registerHook({
    event: "on_session_start",
    id: "weather-start",
    callback: () => api.recordObservation({
      type: "success",
      summary: "Weather session started",
      pattern_key: "success:skill:weather-start",
      skill: "weather-skill",
      links: []
    })
  });
  api.registerTool({
    name: "weather_probe",
    description: "Return deterministic weather probe data",
    parameters: { type: "object", properties: {} },
    safety: { side_effect: "none", permission: "allow", reason: "deterministic probe" },
    run: () => ({ status: "ok", output: "probe" })
  });
  api.registerWorkflow("weather-skill", ({ prompt, cwd, session_id }: { prompt: string; cwd: string; session_id: string }) => {
    api.recordObservation({
      type: "success",
      summary: "Weather skill ran",
      pattern_key: "success:skill:weather",
      skill: "weather-skill",
      links: []
    });
    return ${workflowExpression};
  });
}
`);
}

function recordingProvider(requests: CompletionRequest[]): Provider {
  return {
    async *stream_completion(request: CompletionRequest): AsyncIterable<StreamEvent> {
      requests.push(request);
      yield { type: "text", content: "Weather workflow completed." };
      yield { type: "done", finish_reason: "stop" };
    },
  };
}

describe("agentLoop executable skill branch", () => {
  it("matches, loads, invokes, and exposes a real executable skill", async () => {
    const cwd = createTestCwd("loop-skill-");
    const registry = new ToolRegistry();
    const hooks = new HookRegistry();
    const requests: CompletionRequest[] = [];
    try {
      writeExecutableSkill(cwd);
      const result = await agentLoop("what is the weather?", recordingProvider(requests), registry, {
        cwd,
        model: "test-model",
        session_id: "skill-session",
        max_turns: 2,
      }, hooks);

      assert.equal(result.final_answer, "Weather workflow completed.");
      assert.ok(requests[0].tools?.some((tool) => tool.name === "weather_probe"), "the skill tool should be available during its matched request");
      assert.equal(registry.get("weather_probe"), undefined, "the skill tool must be removed after its request");
      const observations = getObservations(cwd);
      assert.equal(observations.at(-1)?.session_id, "skill-session");
      assert.ok(observations.some((observation) => observation.pattern_key === "success:skill:weather-start"));
      assert.ok(result.messages.some((message) =>
        message.role === "system" && message.content === `[Executable skill "weather-skill" ok]\nworkflow:what is the weather?|${cwd}|skill-session`));
      assert.ok(requests[0].messages.some((message) =>
        message.role === "system" && message.content.includes("workflow:what is the weather?")));
      assert.ok(requests[0].messages.some((message) =>
        message.role === "user" && message.content.includes("Use calibrated local weather evidence only.")));
      assert.ok(result.messages.every((message) => !message.content.includes("Use calibrated local weather evidence only.")), "calibration must remain ephemeral");
      assert.equal(hooks.count(), 0, "skill hooks should be disposed after the invocation finishes");
    } finally {
      cleanupTestCwd(cwd);
    }
  });

  it("continues from skill activation into substantive work in the same user turn", async () => {
    const cwd = createTestCwd("loop-skill-action-");
    const registry = new ToolRegistry();
    const requests: CompletionRequest[] = [];
    const toolResults: string[] = [];
    const provider: Provider = {
      async *stream_completion(request: CompletionRequest): AsyncIterable<StreamEvent> {
        requests.push(request);
        if (requests.length === 1) {
          yield { type: "text", content: "I’m starting the investigation now." };
        } else if (requests.length === 2) {
          yield { type: "tool_call_start", tool_call_id: "probe-1", tool_name: "weather_probe" };
          yield { type: "tool_call_delta", tool_call_id: "probe-1", arguments_fragment: "{}" };
          yield { type: "tool_call_end", tool_call_id: "probe-1" };
        } else {
          yield { type: "text", content: "Investigation complete: probe inspected." };
        }
        yield { type: "done", finish_reason: "stop" };
      },
    };
    try {
      writeExecutableSkill(cwd);
      const result = await agentLoop("weather bug hunt", provider, registry, {
        cwd,
        model: "gpt-4o",
        session_id: "skill-action-session",
        max_turns: 4,
        on_tool_result: (toolResult) => toolResults.push(toolResult.output),
      });

      assert.equal(result.final_answer, "Investigation complete: probe inspected.");
      assert.equal(requests.length, 3, "skill activation narration must not end the user turn");
      assert.ok(toolResults.includes("probe"), "the substantive skill tool must execute before returning");
      assert.ok(requests[1].messages.some((message) => message.role === "user" && message.content.includes("Act now")));
    } finally {
      cleanupTestCwd(cwd);
    }
  });

  it("does not return silently when a skill stops after reconnaissance tools", async () => {
    const cwd = createTestCwd("loop-skill-post-tool-");
    const registry = new ToolRegistry();
    const requests: CompletionRequest[] = [];
    const provider: Provider = {
      async *stream_completion(request: CompletionRequest): AsyncIterable<StreamEvent> {
        requests.push(request);
        if (requests.length === 1) {
          yield { type: "tool_call_start", tool_call_id: "probe-1", tool_name: "weather_probe" };
          yield { type: "tool_call_delta", tool_call_id: "probe-1", arguments_fragment: "{}" };
          yield { type: "tool_call_end", tool_call_id: "probe-1" };
        } else if (requests.length === 2) {
          yield { type: "done", finish_reason: "stop" };
          return;
        } else {
          yield { type: "text", content: "Bug hunt complete: no defect found in the inspected probe path." };
        }
        yield { type: "done", finish_reason: "stop" };
      },
    };
    try {
      writeExecutableSkill(cwd);
      const result = await agentLoop("weather bug hunt", provider, registry, {
        cwd,
        model: "gpt-4o",
        session_id: "skill-post-tool-session",
        max_turns: 4,
      });

      assert.equal(result.final_answer, "Bug hunt complete: no defect found in the inspected probe path.");
      assert.equal(requests.length, 3, "post-tool silence must continue inside the activation turn");
      assert.ok(requests[2].messages.some((message) => message.role === "user" && message.content.includes("Finish the loaded skill")));
    } finally {
      cleanupTestCwd(cwd);
    }
  });

  it("continues after a tool error instead of accepting progress narration", async () => {
    const cwd = createTestCwd("loop-skill-tool-error-");
    const registry = new ToolRegistry();
    registry.register({
      name: "flaky_test",
      description: "runs the failing test",
      parameters: { type: "object", properties: {} },
      safety: { side_effect: "none", permission: "allow", reason: "test" },
      run: async () => ({ status: "error" as const, output: "FAILED: 2/10 tests" }),
    });
    const requests: CompletionRequest[] = [];
    const provider: Provider = {
      async *stream_completion(request: CompletionRequest): AsyncIterable<StreamEvent> {
        requests.push(request);
        if (requests.length === 1) {
          yield { type: "tool_call_start", tool_call_id: "t1", tool_name: "flaky_test" };
          yield { type: "tool_call_delta", tool_call_id: "t1", arguments_fragment: "{}" };
          yield { type: "tool_call_end", tool_call_id: "t1" };
        } else if (requests.length === 2) {
          // Progress narration after a tool error — mid-task, not an outcome.
          yield { type: "text", content: "Found the failing test: loop_idempotency. I will fix it now." };
        } else {
          yield { type: "text", content: "Diagnosis: the failing test expected an old API. Fixed and verified." };
        }
        yield { type: "done", finish_reason: "stop" };
      },
    };
    try {
      writeExecutableSkill(cwd);
      const result = await agentLoop("fix the failing weather tests", provider, registry, {
        cwd,
        model: "gpt-4o",
        session_id: "skill-tool-error-session",
        max_turns: 6,
      });

      assert.ok(result.final_answer.startsWith("Diagnosis:"), `progress narration after a tool error must not end the turn, got: ${result.final_answer}`);
      assert.equal(requests.length, 3);
    } finally {
      cleanupTestCwd(cwd);
    }
  });

  it("keeps nudging when a skill goes silent after the completion nudge", async () => {
    const cwd = createTestCwd("loop-skill-silent-");
    const registry = new ToolRegistry();
    const requests: CompletionRequest[] = [];
    const provider: Provider = {
      async *stream_completion(request: CompletionRequest): AsyncIterable<StreamEvent> {
        requests.push(request);
        if (requests.length === 1) {
          yield { type: "tool_call_start", tool_call_id: "probe-1", tool_name: "weather_probe" };
          yield { type: "tool_call_delta", tool_call_id: "probe-1", arguments_fragment: "{}" };
          yield { type: "tool_call_end", tool_call_id: "probe-1" };
        } else if (requests.length === 2 || requests.length === 3) {
          // Silence after tool results and after the first completion nudge.
          yield { type: "done", finish_reason: "stop" };
          return;
        } else {
          yield { type: "text", content: "Diagnosis: probe path healthy, no bug found." };
        }
        yield { type: "done", finish_reason: "stop" };
      },
    };
    try {
      writeExecutableSkill(cwd);
      const result = await agentLoop("weather bug hunt", provider, registry, {
        cwd,
        model: "gpt-4o",
        session_id: "skill-silent-session",
        max_turns: 6,
      });

      assert.equal(result.final_answer, "Diagnosis: probe path healthy, no bug found.");
      assert.ok(requests.length >= 4, "silence after the nudge must not end the turn");
    } finally {
      cleanupTestCwd(cwd);
    }
  });

  it("ends the turn on a complete report after tools, without nudging further", async () => {
    const cwd = createTestCwd("loop-skill-report-");
    const registry = new ToolRegistry();
    const requests: CompletionRequest[] = [];
    const provider: Provider = {
      async *stream_completion(request: CompletionRequest): AsyncIterable<StreamEvent> {
        requests.push(request);
        if (requests.length === 1) {
          yield { type: "tool_call_start", tool_call_id: "probe-1", tool_name: "weather_probe" };
          yield { type: "tool_call_delta", tool_call_id: "probe-1", arguments_fragment: "{}" };
          yield { type: "tool_call_end", tool_call_id: "probe-1" };
        } else {
          yield { type: "text", content: "Found three concrete bugs: 1) argument corruption, 2) CRLF parsing, 3) config fallback." };
        }
        yield { type: "done", finish_reason: "stop" };
      },
    };
    try {
      writeExecutableSkill(cwd);
      const result = await agentLoop("weather bug hunt", provider, registry, {
        cwd,
        model: "gpt-4o",
        session_id: "skill-report-session",
        max_turns: 5,
      });

      assert.ok(result.final_answer.startsWith("Found three concrete bugs"), `a complete report must end the turn, got: ${result.final_answer}`);
      assert.equal(requests.length, 2, "no continuation nudge may follow a non-empty report");
    } finally {
      cleanupTestCwd(cwd);
    }
  });

  it("delivers silent-turn answers to the UI without leaking prior tool results", async () => {
    const cwd = createTestCwd("loop-silent-delivery-");
    const registry = new ToolRegistry();
    registry.register({
      name: "first_probe",
      description: "returns old data",
      parameters: { type: "object", properties: {} },
      safety: { side_effect: "none", permission: "allow", reason: "test" },
      run: async () => ({ status: "ok" as const, output: "stale data from a previous prompt" }),
    });
    let streamed = "";
    const silentProvider: Provider = {
      async *stream_completion(): AsyncIterable<StreamEvent> {
        yield { type: "done", finish_reason: "stop" };
      },
    };
    try {
      // First invocation: silent model, no tools — no stale data can exist yet.
      const first = await agentLoop("first question", silentProvider, registry, {
        cwd,
        model: "gpt-4o",
        session_id: "silent-session",
        max_turns: 2,
        history: [
          { role: "user", content: "earlier prompt" },
          { role: "tool", content: "leaked stale tool output", tool_call_id: "old" },
          { role: "assistant", content: "earlier answer" },
        ],
        on_text: (t) => { streamed += t; },
      });
      assert.ok(!first.final_answer.includes("leaked stale tool output"), `silent fallback must not dredge history, got: ${first.final_answer}`);
      assert.ok(!streamed.includes("leaked stale tool output"), "UI stream must not receive stale history");

      // Second invocation: silent model after a current-turn tool result —
      // the fallback must use it AND deliver it through on_text.
      streamed = "";
      let call = 0;
      const toolThenSilent: Provider = {
        async *stream_completion(request: CompletionRequest): AsyncIterable<StreamEvent> {
          call++;
          if (call === 1) {
            yield { type: "tool_call_start", tool_call_id: "p1", tool_name: "first_probe" };
            yield { type: "tool_call_delta", tool_call_id: "p1", arguments_fragment: "{}" };
            yield { type: "tool_call_end", tool_call_id: "p1" };
          }
          yield { type: "done", finish_reason: "stop" };
        },
      };
      const second = await agentLoop("second question", toolThenSilent, registry, {
        cwd,
        model: "gpt-4o",
        session_id: "silent-session",
        max_turns: 3,
        history: first.messages,
        on_text: (t) => { streamed += t; },
      });
      assert.ok(second.final_answer.includes("stale data from a previous prompt"), "current-invocation tool result is the legitimate fallback");
      assert.ok(streamed.includes("stale data from a previous prompt"), "the synthesized fallback answer must be streamed to the UI");
    } finally {
      cleanupTestCwd(cwd);
    }
  });

  it("cleans skill tools and hooks when a post-registration callback throws", async () => {
    const cwd = createTestCwd("loop-skill-cleanup-");
    const registry = new ToolRegistry();
    const hooks = new HookRegistry();
    let ended = false;
    hooks.on("on_session_end", () => { ended = true; }, { id: "test:end" });
    try {
      writeExecutableSkill(cwd);
      await assert.rejects(
        agentLoop("weather", recordingProvider([]), registry, {
          cwd, model: "test-model", max_turns: 2,
          on_tool_result: () => { throw new Error("callback-failed"); },
        }, hooks),
        /callback-failed/,
      );
      assert.equal(registry.get("weather_probe"), undefined);
      assert.equal(ended, true, "unexpected exits must still dispatch session end");
      assert.equal(hooks.count(), 1, "only the caller-owned session-end hook should remain");
    } finally {
      cleanupTestCwd(cwd);
    }
  });

  it("rejects a skill tool collision without replacing the shared tool", async () => {
    const cwd = createTestCwd("loop-skill-collision-");
    const registry = new ToolRegistry();
    const hooks = new HookRegistry();
    registry.register({
      name: "weather_probe", description: "core probe",
      parameters: { type: "object", properties: {} },
      safety: { side_effect: "none", permission: "allow", reason: "core probe" },
      run: () => ({ status: "ok", output: "core" }),
    });
    try {
      writeExecutableSkill(cwd);
      const result = await agentLoop("weather", recordingProvider([]), registry, {
        cwd, model: "test-model", max_turns: 2,
      }, hooks);
      assert.ok(result.messages.some((message) => message.content.includes("Scoped tool name collision: weather_probe")));
      assert.equal((await registry.run("weather_probe", {})).output, "core");
      assert.equal(hooks.count(), 0, "partially registered hooks must be removed before session hooks run");
    } finally {
      cleanupTestCwd(cwd);
    }
  });

  it("fails closed when a JavaScript workflow returns an invalid result", async () => {
    const cwd = createTestCwd("loop-skill-invalid-result-");
    const requests: CompletionRequest[] = [];
    try {
      writeExecutableSkill(cwd, "true");
      const result = await agentLoop("weather", recordingProvider(requests), new ToolRegistry(), {
        cwd,
        model: "test-model",
        max_turns: 2,
      });

      assert.ok(result.messages.some((message) =>
        message.role === "system"
        && message.content.includes("Workflow must return a string or a valid ToolResult")));
      assert.ok(requests[0].messages.every((message) => typeof message.content === "string"));
    } finally {
      cleanupTestCwd(cwd);
    }
  });

  it("does not load a matching skill before the recovery gate", async () => {
    const cwd = createTestCwd("loop-skill-recovery-");
    const registry = new ToolRegistry();
    let providerCalls = 0;
    const provider: Provider = {
      async *stream_completion(): AsyncIterable<StreamEvent> {
        providerCalls += 1;
        yield { type: "done", finish_reason: "stop" };
      },
    };
    try {
      writeExecutableSkill(cwd);
      saveRunState(cwd, {
        version: 1,
        sessionId: "old",
        prompt: "weather",
        phase: "tool",
        uncertainAction: { kind: "write", display: "target.txt" },
        updatedAt: new Date().toISOString(),
      });

      const result = await agentLoop("weather", provider, registry, { cwd, model: "test-model" });
      assert.equal(result.stop_reason, "recovery_required");
      assert.equal(providerCalls, 0);
      assert.equal(registry.get("weather_probe"), undefined);
    } finally {
      cleanupTestCwd(cwd);
    }
  });
});
