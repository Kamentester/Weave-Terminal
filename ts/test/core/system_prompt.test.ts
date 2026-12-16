import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { buildSystemPrompt } from "../../src/core/system_prompt.js";
import { existsSync, mkdirSync, writeFileSync, rmSync } from "fs";
import { join } from "path";

describe("buildSystemPrompt", () => {
  it("returns a non-empty string", () => {
    const result = buildSystemPrompt("/tmp");
    assert.ok(result.length > 0);
  });

  it("includes harness safety baseline (always-on, not user-editable)", () => {
    const result = buildSystemPrompt("/tmp");
    assert.ok(result.includes("Safety baseline"));
    assert.ok(result.includes("Ask before deleting"));
    assert.ok(result.includes("Do not send data anywhere"));
  });

  it("includes working directory", () => {
    const result = buildSystemPrompt("/Users/test/project");
    assert.ok(result.includes("/Users/test/project"));
  });

  it("returns safety baseline regardless of kernel.md content", () => {
    const tmpDir = "/tmp/weave-test-kernel";
    const weaveDir = join(tmpDir, ".weave");
    try {
      mkdirSync(weaveDir, { recursive: true });
      writeFileSync(join(weaveDir, "kernel.md"), "# My Rules\n\nAlways be concise.");
      const result = buildSystemPrompt(tmpDir);
      // Safety baseline is always present
      assert.ok(result.includes("Safety baseline"));
      assert.ok(result.includes("Ask before deleting"));
      // User kernel.md content is NOT in the always-on system prompt
      // (it's injected contextually by the overlay router)
      assert.ok(!result.includes("Always be concise."));
      // Overlays still appear
      assert.ok(result.includes(tmpDir));
    } finally {
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("does not include old kernel sections in always-on prompt", () => {
    const result = buildSystemPrompt("/tmp");
    // These were in the old KERNEL_PROMPT, now contextual via overlay router
    assert.ok(!result.includes("How I Grow"));
    assert.ok(!result.includes("Self-Check"));
    assert.ok(!result.includes("Before Starting a Task"));
  });
});