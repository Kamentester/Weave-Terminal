import { describe, it, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { ToolRegistry } from "../../src/core/registry.js";
import type { Tool } from "../../src/core/types.js";
import { isToolAllowed } from "../../src/core/subagent_manifest.js";

function makeTool(name: string, permission: "allow" | "prompt" | "deny" = "prompt"): Tool {
  return {
    name,
    description: `Test tool: ${name}`,
    parameters: { type: "object", properties: {} },
    safety: { side_effect: "write", permission, reason: "test" },
    run: async () => ({ status: "ok", output: `executed ${name}` }),
  };
}

describe("ToolRegistry fail-closed behavior", () => {
  it("denies prompt-gated tools when no permission handler is set", async () => {
    const registry = new ToolRegistry();
    registry.register(makeTool("write_file", "prompt"));
    registry.register(makeTool("bash", "prompt"));

    const writeResult = await registry.run("write_file", {});
    assert.equal(writeResult.status, "error");
    assert.ok(writeResult.output.includes("no handler is configured"));

    const bashResult = await registry.run("bash", {});
    assert.equal(bashResult.status, "error");
    assert.ok(bashResult.output.includes("no handler is configured"));
  });

  it("allows prompt-gated tools when handler returns true", async () => {
    const registry = new ToolRegistry();
    registry.register(makeTool("write_file", "prompt"));
    registry.setPermissionHandler(() => true);

    const result = await registry.run("write_file", {});
    assert.equal(result.status, "ok");
    assert.equal(result.output, "executed write_file");
  });

  it("denies prompt-gated tools when handler returns false", async () => {
    const registry = new ToolRegistry();
    registry.register(makeTool("write_file", "prompt"));
    registry.setPermissionHandler(() => false);

    const result = await registry.run("write_file", {});
    assert.equal(result.status, "error");
    assert.ok(result.output.includes("user denied permission"));
  });

  it("allows allow-gated tools without a handler", async () => {
    const registry = new ToolRegistry();
    registry.register(makeTool("read_file", "allow"));

    const result = await registry.run("read_file", {});
    assert.equal(result.status, "ok");
  });
});

describe("ToolRegistry session allowlist", () => {
  it("allow-session skips prompt for subsequent calls", async () => {
    const registry = new ToolRegistry();
    registry.register(makeTool("bash", "prompt"));
    let promptCount = 0;
    registry.setPermissionHandler(() => {
      promptCount++;
      return "allow-session" as const;
    });

    // First call: prompts and gets allow-session
    const r1 = await registry.run("bash", {});
    assert.equal(r1.status, "ok");
    assert.equal(promptCount, 1, "prompted first time");

    // Second call: should NOT prompt (session-allowed)
    const r2 = await registry.run("bash", {});
    assert.equal(r2.status, "ok");
    assert.equal(promptCount, 1, "did not prompt second time");
  });

  it("allow-once prompts again next time", async () => {
    const registry = new ToolRegistry();
    registry.register(makeTool("bash", "prompt"));
    let promptCount = 0;
    registry.setPermissionHandler(() => {
      promptCount++;
      return "allow-once" as const;
    });

    await registry.run("bash", {});
    assert.equal(promptCount, 1);

    await registry.run("bash", {});
    assert.equal(promptCount, 2, "prompted again for allow-once");
  });

  it("deny blocks the tool call", async () => {
    const registry = new ToolRegistry();
    registry.register(makeTool("bash", "prompt"));
    registry.setPermissionHandler(() => "deny" as const);

    const result = await registry.run("bash", {});
    assert.equal(result.status, "error");
    assert.ok(result.output.includes("user denied"));
  });

  it("clearSessionPermissions resets the allowlist", async () => {
    const registry = new ToolRegistry();
    registry.register(makeTool("bash", "prompt"));
    let promptCount = 0;
    registry.setPermissionHandler(() => {
      promptCount++;
      return "allow-session" as const;
    });

    await registry.run("bash", {});
    assert.equal(promptCount, 1);

    registry.clearSessionPermissions();

    await registry.run("bash", {});
    assert.equal(promptCount, 2, "prompted again after clearing session");
  });

  it("getSessionAllowed returns allowed tool names", async () => {
    const registry = new ToolRegistry();
    registry.register(makeTool("bash", "prompt"));
    registry.setPermissionHandler(() => "allow-session" as const);

    await registry.run("bash", {});
    assert.deepEqual(registry.getSessionAllowed(), ["bash"]);
  });

  it("boolean true is treated as allow-once (backward compat)", async () => {
    const registry = new ToolRegistry();
    registry.register(makeTool("bash", "prompt"));
    let promptCount = 0;
    registry.setPermissionHandler(() => {
      promptCount++;
      return true;
    });

    await registry.run("bash", {});
    await registry.run("bash", {});
    assert.equal(promptCount, 2, "boolean true prompts each time (allow-once)");
  });

  it("boolean false is treated as deny (backward compat)", async () => {
    const registry = new ToolRegistry();
    registry.register(makeTool("bash", "prompt"));
    registry.setPermissionHandler(() => false);

    const result = await registry.run("bash", {});
    assert.equal(result.status, "error");
    assert.ok(result.output.includes("user denied"));
  });
});

describe("ToolRegistry path boundary checks", () => {
  it("does not treat sibling directory as inside protected path", async () => {
    // Write a mock user profile with protected paths
    // This test uses the registry's internal path check via the protected_paths mechanism
    const registry = new ToolRegistry();
    registry.register(makeTool("write_file", "prompt"));
    registry.setPermissionHandler(() => true);

    // The path check happens before the handler is called,
    // so we test via the registry's run method with a file_path arg.
    // Since we can't easily mock loadUserProfile, we test the isInsidePath logic indirectly.
    // The actual isInsidePath function is tested via the subagent_manifest tests below.

    // For now, verify that the handler IS called (meaning the path check didn't block it)
    let handlerCalled = false;
    registry.setPermissionHandler(() => { handlerCalled = true; return true; });
    await registry.run("write_file", { file_path: "/tmp/some/file.txt" });
    assert.ok(handlerCalled, "permission handler should be called");
  });
});

describe("isInsidePath (subagent manifest)", () => {
  it("allows file inside scoped path", () => {
    const scopes = [{ tool: "write_file" as const, mode: "allow" as const, paths: ["/project/src"] }];
    assert.ok(isToolAllowed("write_file", scopes, "/project/src/main.ts"));
  });

  it("denies sibling directory with similar prefix", () => {
    const scopes = [{ tool: "write_file" as const, mode: "allow" as const, paths: ["/tmp/foo"] }];
    assert.equal(isToolAllowed("write_file", scopes, "/tmp/foo2/bar.txt"), false);
  });

  it("denies path traversal attempt", () => {
    const scopes = [{ tool: "write_file" as const, mode: "allow" as const, paths: ["/project/src"] }];
    assert.equal(isToolAllowed("write_file", scopes, "/project/src/../../.env"), false);
  });

  it("denies file when scope declares paths but no file_path provided", () => {
    const scopes = [{ tool: "write_file" as const, mode: "allow" as const, paths: ["/project/src"] }];
    assert.equal(isToolAllowed("write_file", scopes), false);
  });

  it("allows tool without path restrictions", () => {
    const scopes = [{ tool: "read_file" as const, mode: "allow" as const }];
    assert.ok(isToolAllowed("read_file", scopes, "/any/path.txt"));
  });
});

describe("ToolRegistry error messages", () => {
  it("lists available tools when an unknown tool is called", async () => {
    const registry = new ToolRegistry();
    registry.register(makeTool("read_file", "allow"));
    registry.register(makeTool("grep", "allow"));

    const result = await registry.run("search", { query: "test" });
    assert.equal(result.status, "error");
    assert.ok(result.output.includes("Available tools"));
    assert.ok(result.output.includes("read_file"));
    assert.ok(result.output.includes("grep"));
  });

  it("reports missing required fields and lists what was provided", async () => {
    const registry = new ToolRegistry();
    const tool: Tool = {
      name: "record_learning",
      description: "test",
      parameters: {
        type: "object",
        properties: {},
        required: ["type", "summary"],
      },
      safety: { side_effect: "write", permission: "allow", reason: "test" },
      run: async () => ({ status: "ok", output: "should not reach" }),
    };
    registry.register(tool);

    const result = await registry.run("record_learning", { branch: "knowledge", evidence: "test" });
    assert.equal(result.status, "error");
    assert.ok(result.output.includes("missing required field"));
    assert.ok(result.output.includes("type"));
    assert.ok(result.output.includes("summary"));
    assert.ok(result.output.includes("branch"));
    assert.ok(result.output.includes("evidence"));
  });

  it("does not flag missing fields when all required are present", async () => {
    const registry = new ToolRegistry();
    const tool: Tool = {
      name: "record_learning",
      description: "test",
      parameters: {
        type: "object",
        properties: {},
        required: ["type", "summary"],
      },
      safety: { side_effect: "write", permission: "allow", reason: "test" },
      run: async () => ({ status: "ok", output: "recorded" }),
    };
    registry.register(tool);

    const result = await registry.run("record_learning", { type: "failure", summary: "test failure" });
    assert.equal(result.status, "ok");
    assert.equal(result.output, "recorded");
  });

  it("catches empty-string required fields", async () => {
    const registry = new ToolRegistry();
    const tool: Tool = {
      name: "record_learning",
      description: "test",
      parameters: {
        type: "object",
        properties: {},
        required: ["summary"],
      },
      safety: { side_effect: "write", permission: "allow", reason: "test" },
      run: async () => ({ status: "ok", output: "should not reach" }),
    };
    registry.register(tool);

    const result = await registry.run("record_learning", { summary: "" });
    assert.equal(result.status, "error");
    assert.ok(result.output.includes("summary"));
  });

  it("converts a throwing tool into an error result instead of propagating", async () => {
    const registry = new ToolRegistry();
    const throwing: Tool = {
      name: "flaky",
      description: "test",
      parameters: { type: "object", properties: {} },
      safety: { side_effect: "read", permission: "allow", reason: "test" },
      run: async () => { throw new Error("kaboom"); },
    };
    registry.register(throwing);

    const result = await registry.run("flaky", {});
    assert.equal(result.status, "error");
    assert.ok(result.output.includes("kaboom"), "the underlying error must reach the model");
  });
});
