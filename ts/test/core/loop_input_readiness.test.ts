import { describe, it, after } from "node:test";
import assert from "node:assert/strict";

const { agentLoop } = await import("../../src/core/loop.js");
const { ToolRegistry } = await import("../../src/core/registry.js");
const { createTestCwd, cleanupTestCwd } = await import("../fixtures.js");

/**
 * Provider scripted by call number, modelling a real native-codex session:
 *   call 1: model issues one tool call (makes the trace non-trivial)
 *   call 2: model answers
 *   call 3+: any post-answer model call — hangs for `hangMs`
 *
 * If any post-answer model call is awaited, agentLoop resolves only after
 * the hang. Detached, it resolves as soon as the answer is assembled.
 */
function answerThenHang(hangMs: number): { provider: any; calls: () => number } {
  let callCount = 0;
  const provider = {
    stream_completion() {
      callCount += 1;
      const n = callCount;
      return (async function* () {
        if (n === 1) {
          yield { type: "tool_call_start", tool_call_id: "c1", tool_name: "bash" };
          yield { type: "tool_call_delta", tool_call_id: "c1", arguments_fragment: '{"command":"echo ok"}' };
          yield { type: "done", finish_reason: "tool_calls" };
        } else if (n === 2) {
          yield { type: "text", content: "Done." };
          yield { type: "done", finish_reason: "stop" };
        } else {
          // Post-answer call: hang long enough to be unmistakable.
          await new Promise((r) => setTimeout(r, hangMs));
          yield { type: "text", content: "{}" };
          yield { type: "done" };
        }
      })();
    },
  };
  return { provider, calls: () => callCount };
}

describe("input readiness: post-answer learning must not block the prompt", () => {
  const cwds: string[] = [];
  const fresh = (p: string) => { const c = createTestCwd(p); cwds.push(c); return c; };
  after(() => cwds.forEach((c) => cleanupTestCwd(c)));

  it("agentLoop returns promptly even when distillation hangs", { timeout: 8000 }, async () => {
    const cwd = fresh("loop-lag-");
    const { provider } = answerThenHang(5000);

    const registry = new ToolRegistry();
    registry.register({
      name: "bash", description: "shell", parameters: { type: "object", properties: {} },
      safety: { side_effect: "shell", permission: "allow", reason: "test" },
      run: () => ({ status: "ok", output: "ok" }),
    } as never);

    const start = Date.now();
    const result = await agentLoop("do a thing", provider, registry, {
      cwd, model: "test-model", tool_call_capability: "native",
    });
    const elapsed = Date.now() - start;

    assert.equal(result.stop_reason, "stop");
    assert.ok(elapsed < 2000,
      `agentLoop blocked ${elapsed}ms on post-answer work; the user must get their prompt back`);
  });
});
