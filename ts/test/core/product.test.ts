import { test } from "node:test";
import assert from "node:assert/strict";
import { createTestCwd, cleanupTestCwd } from "../fixtures.js";
import { agentLoop } from "../../src/core/loop.js";
import { ToolRegistry } from "../../src/core/registry.js";
import { detectSignals } from "../../src/core/signal_capture.js";
import { listSessionLogs, readSessionLog } from "../../src/core/recall.js";

test("dialogue, examples and quoted instructions stay attributed", () => {
  for (const text of ["She said, “I prefer red ink.”", '> I prefer red ink', '"I prefer red ink"', "`I prefer red ink`", "He said 'I prefer red ink.'"]) {
    assert.deepEqual(detectSignals(text), []);
  }
  assert.ok(detectSignals("I prefer blue ink.").length);
});

test("the newest exchange survives context retirement once", async t => {
  const cwd = createTestCwd();
  t.after(() => cleanupTestCwd(cwd));
  const history = Array.from({length:32}, (_, i) => ({
    role: i%2 ? "assistant" as const : "user" as const, content: i + " old text".repeat(500)
  }));
  const result = await agentLoop("newest question", {async *stream_completion() {
    yield {type:"text",content:"newest answer"} as const;
    yield {type:"done",finish_reason:"stop"} as const;
  }}, new ToolRegistry(), {history,cwd,session_id:"recovery",model:"test",context_limit:16000,max_tokens:512});
  assert.ok(result.messages.length < history.length);
  const records = listSessionLogs(cwd).flatMap(readSessionLog);
  assert.equal(records.filter(r => JSON.stringify(r).includes("newest answer") && JSON.stringify(r).includes("newest question")).length,1);
});
