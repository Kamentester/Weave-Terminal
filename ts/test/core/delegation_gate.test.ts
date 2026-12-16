import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  decideDelegation,
  assessDelegationReasons,
  detectsNoSubagents,
  isBoundedLocalTask,
  type DelegationInput,
} from "../../src/core/delegation_gate.js";

function baseInput(overrides: Partial<DelegationInput> = {}): DelegationInput {
  return {
    enabled: false,
    explicitNoSubagents: false,
    boundedLocalTask: false,
    reasons: [],
    configuredMaxWorkers: 3,
    ...overrides,
  };
}

describe("delegation gate", () => {
  describe("decideDelegation", () => {
    it("delegation disabled → direct", () => {
      const d = decideDelegation(baseInput({ enabled: false }));
      assert.equal(d.mode, "direct");
      assert.ok(d.reason.includes("disabled"));
    });

    it("explicit no-subagents → direct regardless of other inputs", () => {
      const d = decideDelegation(baseInput({
        enabled: true,
        explicitNoSubagents: true,
        reasons: ["context-isolation"],
      }));
      assert.equal(d.mode, "direct");
      assert.ok(d.reason.includes("declined"));
    });

    it("bounded local task → direct", () => {
      const d = decideDelegation(baseInput({
        enabled: true,
        boundedLocalTask: true,
        reasons: ["context-isolation"],
      }));
      assert.equal(d.mode, "direct");
      assert.ok(d.reason.includes("Bounded"));
    });

    it("no concrete delegation reason → direct", () => {
      const d = decideDelegation(baseInput({
        enabled: true,
        reasons: [],
      }));
      assert.equal(d.mode, "direct");
      assert.ok(d.reason.includes("No delegation reason"));
    });

    it("enabled + reason → delegate within worker limit", () => {
      const d = decideDelegation(baseInput({
        enabled: true,
        reasons: ["independent-review"],
        configuredMaxWorkers: 2,
      }));
      assert.equal(d.mode, "delegate");
      assert.equal(d.reason, "independent-review");
      assert.equal(d.maxWorkers, 2);
    });

    it("configured worker limit zero → delegate with minimum 1", () => {
      const d = decideDelegation(baseInput({
        enabled: true,
        reasons: ["specialist"],
        configuredMaxWorkers: 0,
      }));
      assert.equal(d.mode, "delegate");
      assert.equal(d.maxWorkers, 1);
    });

    it("worker limit capped at 3", () => {
      const d = decideDelegation(baseInput({
        enabled: true,
        reasons: ["parallel-work"],
        configuredMaxWorkers: 10,
      }));
      assert.equal(d.mode, "delegate");
      assert.equal(d.maxWorkers, 3);
    });
  });

  describe("assessDelegationReasons", () => {
    it("returns empty for a simple prompt", () => {
      const reasons = assessDelegationReasons("fix the typo in readme.md");
      assert.equal(reasons.length, 0);
    });

    it("detects context-isolation for broad scope", () => {
      const reasons = assessDelegationReasons("refactor the entire codebase");
      assert.ok(reasons.includes("context-isolation"));
    });

    it("detects context-isolation for many files", () => {
      const reasons = assessDelegationReasons(
        "update all these files",
        ["a.ts", "b.ts", "c.ts", "d.ts"]
      );
      assert.ok(reasons.includes("context-isolation"));
    });

    it("detects independent-review", () => {
      const reasons = assessDelegationReasons("review this PR for security issues");
      assert.ok(reasons.includes("independent-review"));
    });

    it("detects specialist for domain-specific task", () => {
      const reasons = assessDelegationReasons("run a security audit on the auth module");
      assert.ok(reasons.includes("specialist"));
    });

    it("detects parallel only when another reason exists", () => {
      const reasons = assessDelegationReasons(
        "simultaneously check performance and security"
      );
      // parallel-work requires at least one other reason
      assert.ok(!reasons.includes("parallel-work") || reasons.length > 1);
    });

    it("broad architecture prompt remains direct when delegation off", () => {
      const reasons = assessDelegationReasons(
        "restructure the entire project into a monorepo"
      );
      // Even with context-isolation, the gate blocks it when delegation is off
      const d = decideDelegation(baseInput({
        enabled: false,
        reasons,
      }));
      assert.equal(d.mode, "direct");
    });

    it("bounded task remains direct even when delegation available", () => {
      const reasons = assessDelegationReasons(
        "explain the auth flow",
        ["auth.ts"]
      );
      const d = decideDelegation(baseInput({
        enabled: true,
        boundedLocalTask: true,
        reasons,
      }));
      assert.equal(d.mode, "direct");
    });
  });

  describe("detectsNoSubagents", () => {
    it("detects explicit opt-out", () => {
      assert.ok(detectsNoSubagents("fix this bug, no subagent"));
      assert.ok(detectsNoSubagents("do not delegate this"));
      assert.ok(detectsNoSubagents("handle this yourself"));
    });

    it("returns false for normal prompts", () => {
      assert.equal(detectsNoSubagents("fix the typo in readme.md"), false);
      assert.equal(detectsNoSubagents("refactor the auth module"), false);
    });
  });

  describe("isBoundedLocalTask", () => {
    it("returns true for short read-only prompts", () => {
      assert.ok(isBoundedLocalTask("explain the auth flow"));
      assert.ok(isBoundedLocalTask("find all uses of readFileSync"));
    });

    it("returns false for long prompts", () => {
      const longPrompt = "a".repeat(300);
      assert.equal(isBoundedLocalTask(longPrompt), false);
    });

    it("returns false when multiple files targeted", () => {
      assert.equal(
        isBoundedLocalTask("update these files", ["a.ts", "b.ts", "c.ts"]),
        false
      );
    });
  });
});
