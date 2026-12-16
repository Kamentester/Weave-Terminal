import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { validateMemory, validateMemoryFrontmatter } from "../../src/core/memory_schema.js";

describe("memory_schema", () => {
  describe("validateMemory", () => {
    it("valid memory passes", () => {
      const result = validateMemory({
        schema_version: 1,
        type: "memory",
        domain: "knowledge",
        branch: "test",
        status: "active",
        confidence: "high",
        created: "2026-07-10",
        updated: "2026-07-10",
      });
      assert.ok(result.ok);
      assert.equal(result.data!.schema_version, 1);
      assert.equal(result.data!.domain, "knowledge");
    });

    it("missing schema_version backfills to 1", () => {
      const result = validateMemory({
        type: "memory",
        domain: "doctrine",
        branch: "test",
        status: "active",
        confidence: "medium",
        created: "2026-07-10",
        updated: "2026-07-10",
      });
      assert.ok(result.ok);
      assert.equal(result.data!.schema_version, 1);
    });

    it("invalid domain fails", () => {
      const result = validateMemory({
        type: "memory",
        domain: "knwoledge",
        branch: "test",
        status: "active",
        confidence: "high",
        created: "2026-07-10",
        updated: "2026-07-10",
      });
      assert.equal(result.ok, false);
      assert.ok(result.errors!.some((e) => e.includes("domain")));
    });

    it("invalid status fails", () => {
      const result = validateMemory({
        schema_version: 1,
        type: "memory",
        domain: "knowledge",
        branch: "test",
        status: "activ",
        confidence: "high",
        created: "2026-07-10",
        updated: "2026-07-10",
      });
      assert.equal(result.ok, false);
      assert.ok(result.errors!.some((e) => e.includes("status")));
    });

    it("invalid confidence fails", () => {
      const result = validateMemory({
        schema_version: 1,
        type: "memory",
        domain: "knowledge",
        branch: "test",
        status: "active",
        confidence: "super-high",
        created: "2026-07-10",
        updated: "2026-07-10",
      });
      assert.equal(result.ok, false);
      assert.ok(result.errors!.some((e) => e.includes("confidence")));
    });

    it("empty branch fails", () => {
      const result = validateMemory({
        schema_version: 1,
        type: "memory",
        domain: "knowledge",
        branch: "",
        status: "active",
        confidence: "high",
        created: "2026-07-10",
        updated: "2026-07-10",
      });
      assert.equal(result.ok, false);
    });

    it("wrong type fails", () => {
      const result = validateMemory({
        schema_version: 1,
        type: "skill",
        domain: "knowledge",
        branch: "test",
        status: "active",
        confidence: "high",
        created: "2026-07-10",
        updated: "2026-07-10",
      });
      assert.equal(result.ok, false);
    });
  });

  describe("validateMemoryFrontmatter", () => {
    it("null frontmatter fails", () => {
      const result = validateMemoryFrontmatter(null);
      assert.equal(result.ok, false);
    });

    it("valid frontmatter passes", () => {
      const result = validateMemoryFrontmatter({
        type: "memory",
        domain: "user",
        branch: "prefs",
        status: "active",
        confidence: "medium",
        created: "2026-07-10",
        updated: "2026-07-10",
      });
      assert.ok(result.ok);
    });
  });
});
