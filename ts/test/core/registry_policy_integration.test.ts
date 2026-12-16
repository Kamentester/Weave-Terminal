import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { ToolRegistry } from "../../src/core/registry.js";
import type { Tool } from "../../src/core/types.js";

describe("ToolRegistry policy integration", () => {
  it("denies unknown side-effect metadata before execution", async () => {
    const registry = new ToolRegistry();
    let ran = false;
    registry.register({
      name: "mystery", description: "unknown", parameters: { type: "object", properties: {} },
      safety: { side_effect: "mystery", permission: "allow", reason: "bad metadata" } as any,
      run: () => { ran = true; return { status: "ok", output: "ran" }; },
    } as Tool);
    const result = await registry.run("mystery", {});
    assert.equal(result.status, "error");
    assert.match(result.output, /unknown effect metadata/);
    assert.equal(ran, false);
  });

  it("honours deny metadata without invoking a handler or tool", async () => {
    const registry = new ToolRegistry();
    let ran = false;
    registry.register({
      name: "disabled", description: "disabled", parameters: { type: "object", properties: {} },
      safety: { side_effect: "none", permission: "deny", reason: "disabled" },
      run: () => { ran = true; return { status: "ok", output: "ran" }; },
    });
    const result = await registry.run("disabled", {});
    assert.equal(result.status, "error");
    assert.equal(ran, false);
  });

  it("maps web_search side-effect to a default URL so it prompts rather than being denied outright", async () => {
    const registry = new ToolRegistry();
    let handlerCalled = false;
    registry.register({
      name: "web_search",
      description: "search",
      parameters: { type: "object", properties: { query: { type: "string" } }, required: ["query"] },
      safety: { side_effect: "network", permission: "prompt", reason: "test search" },
      run: () => { return { status: "ok", output: "search results" }; },
    });
    registry.setPermissionHandler(async (opts) => {
      handlerCalled = true;
      assert.equal(opts.toolName, "web_search");
      return true; // allow
    });

    const result = await registry.run("web_search", { query: "feynman technique" });
    assert.equal(result.status, "ok");
    assert.equal(handlerCalled, true, "permission handler should have been called for web_search");
  });
});
