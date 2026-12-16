import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { agentLoop } from "../../src/core/loop.js";
import { ToolRegistry } from "../../src/core/registry.js";
import { readFileTool } from "../../src/tools/read_file.js";
import type { CompletionRequest, Provider, StreamEvent } from "../../src/core/types.js";

/** Provider that replays a scripted list of turns, capturing every request. */
function scriptedProvider(turns: StreamEvent[][]): { provider: Provider; requests: CompletionRequest[] } {
  const requests: CompletionRequest[] = [];
  let turn = 0;
  const provider: Provider = {
    async *stream_completion(request: CompletionRequest): AsyncIterable<StreamEvent> {
      requests.push(request);
      const evs = turns[turn++] ?? [{ type: "done" }];
      for (const e of evs) yield e;
    },
  };
  return { provider, requests };
}

function lastUserContent(request: CompletionRequest): string {
  for (let i = request.messages.length - 1; i >= 0; i--) {
    if (request.messages[i].role === "user") return request.messages[i].content;
  }
  return "";
}

describe("capability downgrade on observed protocol failure", () => {
  it("downgrades a GLM-labelled model after one protocol failure, nudges, and recovers", async () => {
    const tmp = mkdtempSync(join(tmpdir(), "weave-cap-"));
    const registry = new ToolRegistry();
    registry.register(readFileTool(tmp));

    const { provider, requests } = scriptedProvider([
      // Turn 1: native-classified GLM emits a malformed native call (truncated
      // JSON, no complete object) — a native protocol failure.
      [
        { type: "tool_call_start", tool_call_id: "c1", tool_name: "read_file" },
        { type: "tool_call_delta", tool_call_id: "c1", arguments_fragment: '{"file_path":"/etc/hos' },
        { type: "done", finish_reason: "tool_calls" },
      ],
      // Turn 2: model recovers with a well-formed native call.
      [
        { type: "tool_call_start", tool_call_id: "c2", tool_name: "read_file" },
        { type: "tool_call_delta", tool_call_id: "c2", arguments_fragment: '{"file_path":"/etc/hosts"}' },
        { type: "done", finish_reason: "tool_calls" },
      ],
      // Turn 3: final text.
      [{ type: "text", content: "done" }, { type: "done", finish_reason: "stop" }],
    ]);

    await agentLoop("read the hosts file", provider, registry, {
      cwd: tmp,
      model: "glm-4", // classified "native" by name
      max_turns: 6,
    });

    // requests[0] is the first turn (before any failure): no format nudge.
    assert.ok(requests.length >= 2, "provider should have been called at least twice");
    assert.ok(!lastUserContent(requests[0]).includes("[Tool calling]"),
      "first turn must not carry the format nudge — model starts native");

    // requests[1] is the turn after the failure: the format nudge is injected
    // via the ephemeral channel so the model can fall back to text tool: form.
    assert.ok(lastUserContent(requests[1]).includes("[Tool calling]"),
      "turn after a protocol failure must carry the format nudge");
    assert.ok(lastUserContent(requests[1]).includes("tool:"),
      "nudge must teach the recoverable tool: prefix format");
  });

  it("does not downgrade on a well-formed native call", async () => {
    const tmp = mkdtempSync(join(tmpdir(), "weave-cap-"));
    const registry = new ToolRegistry();
    registry.register(readFileTool(tmp));

    const { provider, requests } = scriptedProvider([
      // Turn 1: a clean, well-formed native call.
      [
        { type: "tool_call_start", tool_call_id: "c1", tool_name: "read_file" },
        { type: "tool_call_delta", tool_call_id: "c1", arguments_fragment: '{"file_path":"/etc/hosts"}' },
        { type: "done", finish_reason: "tool_calls" },
      ],
      // Turn 2: final text.
      [{ type: "text", content: "done" }, { type: "done", finish_reason: "stop" }],
    ]);

    await agentLoop("read the hosts file", provider, registry, {
      cwd: tmp,
      model: "glm-4",
      max_turns: 6,
    });

    // No turn should ever carry the format nudge — the model stayed native.
    for (const req of requests) {
      assert.ok(!lastUserContent(req).includes("[Tool calling]"),
        "a successful native call must not trigger a downgrade nudge");
    }
  });
});
