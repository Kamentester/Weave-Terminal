import { describe, it, after } from "node:test";
import assert from "node:assert/strict";

const { agentLoop } = await import("../../src/core/loop.js");
const { ToolRegistry } = await import("../../src/core/registry.js");
const { createTestCwd, cleanupTestCwd } = await import("../fixtures.js");

const cwds: string[] = [];
function fresh(p: string): string { const c = createTestCwd(p); cwds.push(c); return c; }
after(() => cwds.forEach((c) => cleanupTestCwd(c)));

/** A provider whose stream goes completely silent after the request. */
function silentProvider(): { provider: any } {
  return {
    provider: {
      stream_completion() {
        return (async function* () {
          // Emit nothing. Never resolve. The stream is a dead socket.
          await new Promise(() => {});
        })();
      },
    },
  };
}

/** A provider that keeps emitting text slowly but never goes idle beyond the cap. */
function slowButAliveProvider(chunks: number, gapMs: number): { provider: any } {
  return {
    provider: {
      stream_completion() {
        return (async function* () {
          for (let i = 0; i < chunks; i++) {
            await new Promise((r) => setTimeout(r, gapMs));
            yield { type: "text", content: `chunk ${i}` };
          }
          yield { type: "done", finish_reason: "stop" };
        })();
      },
    },
  };
}

describe("stream idle timeout: a silent model stream must end, not hang", () => {
  it("a completely silent stream terminates with an actionable error", { timeout: 6000 }, async () => {
    const cwd = fresh("loop-idle-hang-");
    const { provider } = silentProvider();
    const registry = new ToolRegistry();

    const start = Date.now();
    const result = await agentLoop("find me a girlfriend", provider, registry, {
      cwd, model: "test-model", tool_call_capability: "native",
      stream_idle_timeout_ms: 300,
    });
    const elapsed = Date.now() - start;

    // It must end promptly — not hang for the test's 6s ceiling.
    assert.ok(elapsed < 3000, `a silent stream must time out quickly, took ${elapsed}ms`);
    // The user gets a message they can act on, not an empty answer.
    assert.ok(result.stop_reason === "error" || /timed? ?out|no response|silent/i.test(result.final_answer ?? ""),
      `expected a timeout error surfaced to the user, got stop=${result.stop_reason} answer=${result.final_answer}`);
  });

  it("a slow but continuously emitting stream is NOT cut by the idle timeout", { timeout: 8000 }, async () => {
    const cwd = fresh("loop-idle-alive-");
    // 5 chunks, 200ms apart — total 1s, but never idle beyond 300ms.
    const { provider } = slowButAliveProvider(5, 200);
    const registry = new ToolRegistry();

    const result = await agentLoop("do a thing", provider, registry, {
      cwd, model: "test-model", tool_call_capability: "native",
      stream_idle_timeout_ms: 300,
    });

    assert.equal(result.stop_reason, "stop",
      `a stream that keeps producing must not be killed, got stop=${result.stop_reason}`);
    assert.ok(result.final_answer?.includes("chunk 4"), "the full answer must arrive");
  });
});
