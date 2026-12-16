import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { classify, decideRoute, bestMatch, formatClassification, formatRouteDecision } from "../../src/core/router.js";

describe("router", () => {
  describe("classify", () => {
    it("matches debug skill", () => {
      const result = classify("fix the bug in main.ts");
      assert.ok(result.skills.some((s) => s.name === "debug"));
    });

    it("matches refactor skill", () => {
      const result = classify("refactor the authentication module");
      assert.ok(result.skills.some((s) => s.name === "refactor"));
    });

    it("matches search skill", () => {
      const result = classify("find all uses of the parse function");
      assert.ok(result.skills.some((s) => s.name === "search"));
    });

    it("returns structural signal", () => {
      const result = classify("explain how the router works");
      assert.equal(result.structural.shape, "read-only");
    });

    it("detects broad scope", () => {
      const result = classify("refactor the entire codebase architecture");
      assert.ok(result.structural.broad_scope);
    });

    it("extracts folder targets and non-technical read-only intents", () => {
      const result = classify("summarise ./customer-notes/archive");
      assert.equal(result.structural.shape, "read-only");
      assert.deepEqual(result.structural.file_targets, ["./customer-notes/archive"]);
    });
  });

  describe("decideRoute", () => {
    it("returns a full RouteDecision", () => {
      const decision = decideRoute("fix the bug in main.ts");
      assert.ok(decision.semantic.length > 0);
      assert.ok(decision.structural);
      assert.ok(Array.isArray(decision.memory_hits));
      assert.ok(["inline", "delegate", "read-only", "verify-only"].includes(decision.execution));
      assert.ok(Array.isArray(decision.warnings));
      assert.ok(Array.isArray(decision.nudges));
    });

    it("returns read-only execution for explain tasks", () => {
      const decision = decideRoute("explain how the parser works");
      assert.equal(decision.execution, "read-only");
    });

    it("returns inline execution for simple edits", () => {
      const decision = decideRoute("fix the typo in main.ts");
      assert.equal(decision.execution, "inline");
    });
  });

  describe("bestMatch", () => {
    it("returns a skill above threshold", () => {
      const match = bestMatch("fix the bug in main.ts");
      assert.ok(match);
      assert.equal(match.name, "debug");
    });

    it("returns null for no match", () => {
      const match = bestMatch("hello world");
      assert.equal(match, null);
    });
  });

  describe("formatClassification", () => {
    it("formats skill matches", () => {
      const result = classify("fix the bug");
      const formatted = formatClassification(result);
      assert.ok(formatted.includes("Structural:"));
      assert.ok(formatted.includes("debug"));
    });
  });

  describe("formatRouteDecision", () => {
    it("formats a full decision", () => {
      const decision = decideRoute("fix the bug");
      const formatted = formatRouteDecision(decision);
      assert.ok(formatted.includes("Execution:"));
    });
  });
});
