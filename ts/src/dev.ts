#!/usr/bin/env node
/**
 * Dev smoke test — shows the UI + hooks with a mock provider.
 * Run: npx tsx src/dev.ts
 */

import { Renderer } from "./ui/render.js";
import { Input } from "./ui/input.js";
import { ToolRegistry } from "./core/registry.js";
import { createDefaultRegistry } from "./tools/index.js";
import { agentLoop } from "./core/loop.js";
import { HookRegistry } from "./hooks/registry.js";
import { registerBuiltins } from "./hooks/builtins.js";
import type { Provider, CompletionRequest, StreamEvent } from "./core/types.js";
import type { PreLlmCallArgs, TransformToolResultArgs, PostToolCallArgs } from "./hooks/types.js";

// Mock provider that simulates a tool-using agent
function mockProvider(): Provider {
  let callCount = 0;

  return {
    async *stream_completion(req: CompletionRequest): AsyncIterable<StreamEvent> {
      callCount++;

      // First turn: use a tool
      if (callCount === 1) {
        yield { type: "text", content: "Let me read that file for you." };
        yield {
          type: "tool_call_start",
          tool_call_id: "call_1",
          tool_name: "read_file",
        };
        yield {
          type: "tool_call_delta",
          tool_call_id: "call_1",
          arguments_fragment: '{"file_path":"test.ts"}',
        };
        yield { type: "tool_call_end", tool_call_id: "call_1" };
        yield { type: "done" };
        return;
      }

      // Second turn: final answer
      const text = "Here's what I found in the file:\n\n```typescript\nfunction hello() {\n  console.log('hello world');\n}\n```\n\nThe function looks correct.";
      for (const char of text) {
        yield { type: "text", content: char };
        await sleep(10);
      }
      yield { type: "usage", usage: { input_tokens: 1234, output_tokens: 567 } };
      yield { type: "done" };
    },
  };
}

function sleep(ms: number) {
  return new Promise((r) => setTimeout(r, ms));
}

async function main() {
  const ui = new Renderer();
  const provider = mockProvider();
  const cwd = process.cwd();

  // Create a registry with a mock read_file
  const registry = createDefaultRegistry(cwd);
  registry.register({
    name: "read_file",
    description: "Read file (mock)",
    parameters: { type: "object", properties: { file_path: { type: "string" } }, required: ["file_path"] },
    safety: { side_effect: "read", permission: "allow", reason: "" },
    run: () => ({
      status: "ok",
      output: "1: function hello() {\n2:   console.log('hello world');\n3: }",
    }),
  });

  // ─── Set up hooks with built-in + custom example ────────────────────
  const hooks = new HookRegistry();
  registerBuiltins(hooks);

  // Example custom hook: inject context before LLM call
  hooks.on("pre_llm_call", (args: PreLlmCallArgs) => {
    if (args.is_first_turn) {
      return { context: "[system] Session started. Be concise." };
    }
  }, { id: "demo:context-inject", priority: 10 });

  // Example custom hook: transform tool result
  hooks.on("transform_tool_result", (args: TransformToolResultArgs) => {
    if (args.tool_name === "read_file") {
      return args.result + "\n[transformed by hook]";
    }
  }, { id: "demo:transform", priority: 10 });

  // Example custom hook: log tool calls
  hooks.on("post_tool_call", (args: PostToolCallArgs) => {
    ui.info(`Hook: ${args.tool_name} took ${args.duration_ms}ms`);
  }, { id: "demo:log", priority: 10 });

  ui.banner("mock-model", "demo", cwd);
  ui.info(`${hooks.count()} hooks loaded (builtins + demo)`);

  const input = new Input();

  while (true) {
    const text = await input.prompt();
    if (!text || text === "exit") break;

    ui.userMessage(text);

    const result = await agentLoop(text, provider, registry, {
      max_turns: 5,
      cwd,
      model: "mock-model",
      on_text: (t) => ui.streamText(t),
      on_tool_call: (c) => ui.toolCallStart(c),
      on_tool_result: (r) => ui.toolCallResult(r),
    }, hooks);

    ui.streamEnd();
    ui.done(result.turns, result.stop_reason);
  }

  input.close();
}

main();
