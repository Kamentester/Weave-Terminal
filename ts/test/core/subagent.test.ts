import { describe, it, before, after } from "node:test";
import assert from "node:assert/strict";
import { decomposeTask, spawnSubagent, validateAtomicToolCall, type SubagentTask } from "../../src/core/subagent.js";
import type { Provider, CompletionRequest, StreamEvent, Message } from "../../src/core/types.js";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from "fs";
import { join } from "path";
import { tmpdir } from "os";

// Mock provider that captures the messages sent and returns dummy responses
class MockProvider implements Provider {
  public lastRequestModel: string = "";
  public lastRequestMessages: Message[] = [];
  public requestCount: number = 0;
  public mockText: string = "dummy response";
  public mockToolCalls: boolean = false;

  async *stream_completion(request: CompletionRequest): AsyncIterable<StreamEvent> {
    this.lastRequestModel = request.model;
    this.lastRequestMessages = request.messages;
    this.requestCount++;
    if (this.mockToolCalls && this.requestCount === 1) {
      yield { type: "tool_call_start", tool_call_id: "call_1", tool_name: "read_file" };
      yield { type: "tool_call_delta", tool_call_id: "call_1", arguments_fragment: '{"file_path":"test"}' };
      yield { type: "tool_call_end", tool_call_id: "call_1" };
    } else {
      yield { type: "text", content: this.mockText };
    }
    yield { type: "done" };
  }
}

describe("subagent", () => {
  let tempCwd: string;

  before(() => {
    tempCwd = mkdtempSync(join(tmpdir(), "weave-test-"));
    const agentDir = join(tempCwd, ".weave", "subagents", "worker");
    mkdirSync(agentDir, { recursive: true });
    writeFileSync(
      join(agentDir, "AGENT.md"),
      `---
name: test-agent
description: A test agent with step limit
role: worker
max_steps: 1
---

## Identity
You are a worker.
`
    );
  });

  after(() => {
    rmSync(tempCwd, { recursive: true, force: true });
  });

  describe("decomposeTask atomic slicing", () => {
    it("slices a uniquely matched heading into worker and reviewer tasks", () => {
      const file = join(tempCwd, "notes.md");
      writeFileSync(file, "# Alpha\nalpha-only content\n# Beta\nbeta-only content\n");
      const plan = decomposeTask("Edit the Alpha section", ["notes.md"], tempCwd);
      assert.deepEqual(plan.tasks.map((task) => task.type), ["worker", "reviewer"]);
      for (const task of plan.tasks) assert.deepEqual(task.files, [file]);
      const worker = plan.tasks[0];
      assert.match(worker.prompt, /ATOMIC UNIT/);
      assert.match(worker.prompt, /alpha-only content/);
      assert.doesNotMatch(worker.prompt, /beta-only content/);
    });

    it("keeps an ambiguous edit as one recon task", () => {
      const file = join(tempCwd, "sections.md");
      writeFileSync(file, "# Alpha\nalpha text\n# Beta\nbeta text\n");
      const plan = decomposeTask("Edit the Gamma section", ["sections.md"], tempCwd);
      assert.equal(plan.tasks.length, 1);
      assert.equal(plan.tasks[0].type, "recon");
      assert.ok(!plan.tasks.some((task) => task.type === "worker"));
    });

    it("keeps read-only work as one recon task", () => {
      const file = join(tempCwd, "readme.md");
      writeFileSync(file, "# Alpha\nalpha text\n# Beta\nbeta text\n");
      const plan = decomposeTask("Read and summarize the file", ["readme.md"], tempCwd);
      assert.deepEqual(plan.tasks.map((task) => task.type), ["recon"]);
    });

    it("keeps mutations without one target read-only", () => {
      const plan = decomposeTask("Delete the old configuration", undefined, tempCwd);
      assert.deepEqual(plan.tasks.map((task) => task.type), ["recon"]);
    });
  });

  describe("atomic tool enforcement", () => {
    it("enforces the worker atomic edit boundary", () => {
      const file = join(tempCwd, "atomic.md");
      writeFileSync(file, "# Alpha\nalpha-only content\n# Beta\nbeta-only content\n");
      const worker = decomposeTask("Replace alpha-only content in the Alpha section", ["atomic.md"], tempCwd).tasks.find((task) => task.type === "worker");
      assert.ok(worker);
      const valid = { file_path: file, old_string: "alpha-only content", new_string: "updated alpha" };
      assert.equal(validateAtomicToolCall(worker, "edit_file", valid), null);
      assert.ok(validateAtomicToolCall(worker, "edit_file", { ...valid, old_string: "beta-only content" }));
      assert.ok(validateAtomicToolCall(worker, "edit_file", { ...valid, file_path: join(tempCwd, "other.md") }));
      assert.ok(validateAtomicToolCall(worker, "write_file", valid));
      assert.ok(validateAtomicToolCall(worker, "bash", { command: "true" }));
      writeFileSync(file, "# Alpha\nchanged content\n# Beta\nbeta-only content\n");
      assert.ok(validateAtomicToolCall(worker, "edit_file", valid));
    });
  });

  describe("spawnSubagent model fallback", () => {
    it("uses parent model when manifest has no model", async () => {
      const provider = new MockProvider();
      const task: SubagentTask = {
        id: "test-task",
        type: "recon",
        prompt: "find something",
      };

      await spawnSubagent(task, provider, { model: "parent-model-id" });
      assert.equal(provider.lastRequestModel, "parent-model-id");
    });
  });

  describe("spawnSubagent maxSteps limit", () => {
    it("stops calling tools and requests summary when max_steps limit is reached", async () => {
      const provider = new MockProvider();
      provider.mockToolCalls = true;
      provider.mockText = "Concise summary: task completed.";

      const task: SubagentTask = {
        id: "test-limit",
        type: "worker",
        prompt: "do something",
      };

      const result = await spawnSubagent(task, provider, { cwd: tempCwd, model: "test-model" });

      // Count includes the first turn (tool call) + final turn (summary request)
      assert.equal(provider.requestCount, 2);

      // Verify the final user message asked for summary
      const lastMsg = provider.lastRequestMessages[provider.lastRequestMessages.length - 1];
      assert.equal(lastMsg.role, "user");
      assert.ok(lastMsg.content.includes("step limit"));

      // Verify output contains the final summary
      assert.equal(result.output, "Concise summary: task completed.");
    });
  });
});
