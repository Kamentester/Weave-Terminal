import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { ToolCallAssembler } from "../../src/core/stream_tool_calls.js";
import type { StreamEvent } from "../../src/core/types.js";

function feed(assembler: ToolCallAssembler, events: StreamEvent[]): void {
  for (const e of events) assembler.ingest(e);
}

describe("ToolCallAssembler", () => {
  it("assembles a single call from sequential fragments", () => {
    const a = new ToolCallAssembler();
    feed(a, [
      { type: "tool_call_start", tool_call_id: "c1", tool_name: "read_file" },
      { type: "tool_call_delta", tool_call_id: "c1", arguments_fragment: '{"file_' },
      { type: "tool_call_delta", tool_call_id: "c1", arguments_fragment: 'path":"a.txt"}' },
      { type: "tool_call_end", tool_call_id: "c1" },
    ]);
    assert.deepEqual(a.calls(), [
      { id: "c1", name: "read_file", arguments: '{"file_path":"a.txt"}' },
    ]);
  });

  it("keeps interleaved calls' argument bytes separate", () => {
    // Two calls start, then their argument fragments alternate. Associating
    // each fragment with the most recently started call would splice call B's
    // bytes onto call A (or vice versa). Identity keying must keep them apart.
    const a = new ToolCallAssembler();
    feed(a, [
      { type: "tool_call_start", tool_call_id: "A", tool_name: "read_file" },
      { type: "tool_call_start", tool_call_id: "B", tool_name: "write_file" },
      { type: "tool_call_delta", tool_call_id: "A", arguments_fragment: '{"file_p' },
      { type: "tool_call_delta", tool_call_id: "B", arguments_fragment: '{"path' },
      { type: "tool_call_delta", tool_call_id: "A", arguments_fragment: 'ath":"a.txt"}' },
      { type: "tool_call_delta", tool_call_id: "B", arguments_fragment: '":"b.txt","content":"x"}' },
      { type: "tool_call_end", tool_call_id: "A" },
      { type: "tool_call_end", tool_call_id: "B" },
    ]);

    const calls = a.calls();
    assert.equal(calls.length, 2);
    const byId = Object.fromEntries(calls.map((c) => [c.id, c]));

    // Each call retains its own name, id and complete valid arguments.
    assert.equal(byId.A.name, "read_file");
    assert.equal(byId.A.arguments, '{"file_path":"a.txt"}');
    assert.deepEqual(JSON.parse(byId.A.arguments), { file_path: "a.txt" });

    assert.equal(byId.B.name, "write_file");
    assert.equal(byId.B.arguments, '{"path":"b.txt","content":"x"}');
    assert.deepEqual(JSON.parse(byId.B.arguments), { path: "b.txt", content: "x" });
  });

  it("preserves first-appearance order of calls", () => {
    const a = new ToolCallAssembler();
    feed(a, [
      { type: "tool_call_start", tool_call_id: "second", tool_name: "b" },
      { type: "tool_call_start", tool_call_id: "first", tool_name: "a" },
      { type: "tool_call_delta", tool_call_id: "first", arguments_fragment: "{}" },
    ]);
    assert.deepEqual(a.calls().map((c) => c.id), ["second", "first"]);
  });

  it("opens a call for a delta whose start event was never seen", () => {
    // Some providers omit tool_call_start; a lone delta must not be dropped.
    const a = new ToolCallAssembler();
    feed(a, [
      { type: "tool_call_delta", tool_call_id: "orphan", arguments_fragment: '{"x":1}' },
    ]);
    assert.deepEqual(a.calls(), [{ id: "orphan", name: "", arguments: '{"x":1}' }]);
  });

  it("drops a fragment with no identity and no open call", () => {
    const a = new ToolCallAssembler();
    feed(a, [{ type: "tool_call_delta", arguments_fragment: "stray" }]);
    assert.equal(a.size, 0);
    assert.deepEqual(a.calls(), []);
  });
});
