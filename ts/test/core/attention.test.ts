import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { writeFileSync, mkdirSync, readFileSync } from "fs";
import { join } from "path";
import { createTestCwd, cleanupTestCwd, writeTestObservations } from "../fixtures.js";
import { saveRunState, clearRunState } from "../../src/core/run_state.js";
import { detectAttention } from "../../src/core/attention.js";
import { fileURLToPath } from "url";

describe("attention", () => {
  it("empty workspace returns no items", () => {
    const cwd = createTestCwd("att-empty-");
    try {
      assert.equal(detectAttention(cwd).length, 0);
    } finally {
      cleanupTestCwd(cwd);
    }
  });

  it("detects interrupted run in tool phase", () => {
    const cwd = createTestCwd("att-int-");
    try {
      saveRunState(cwd, {
        version: 1, sessionId: "s1", prompt: "p", phase: "tool",
        lastConfirmedAction: "bash(npm test)", updatedAt: "",
      });
      const items = detectAttention(cwd);
      const found = items.find((i) => i.kind === "interrupted-run");
      assert.ok(found);
      assert.equal(found!.severity, 8);
      assert.ok(found!.evidence.some((e) => e.includes("s1")));
      assert.ok(found!.evidence.some((e) => e.includes("bash(npm test)")));
    } finally {
      clearRunState(cwd);
      cleanupTestCwd(cwd);
    }
  });

  it("does not alert for admitted phase", () => {
    const cwd = createTestCwd("att-adm-");
    try {
      saveRunState(cwd, {
        version: 1, sessionId: "s2", prompt: "p", phase: "admitted", updatedAt: "",
      });
      const found = detectAttention(cwd).find((i) => i.kind === "interrupted-run");
      assert.equal(found, undefined);
    } finally {
      clearRunState(cwd);
      cleanupTestCwd(cwd);
    }
  });

  it("detects repeated failures with 3+ hits", () => {
    const cwd = createTestCwd("att-fail-");
    try {
      writeTestObservations(cwd, Array.from({ length: 4 }, () => ({
        type: "failure" as const, session_id: "s", summary: "web_fetch timeout",
        evidence: "ETIMEDOUT", pattern_key: "failure:general:web-fetch-timeout", links: [],
      })));
      const found = detectAttention(cwd).find((i) => i.kind === "repeated-failure");
      assert.ok(found);
      assert.ok(found!.evidence.some((e) => e.includes("4 occurrences")));
    } finally {
      cleanupTestCwd(cwd);
    }
  });

  it("detects memory near 5KB limit", () => {
    const cwd = createTestCwd("att-mem-");
    try {
      const dir = join(cwd, ".weave", "memory", "knowledge");
      mkdirSync(dir, { recursive: true });
      writeFileSync(join(dir, "big.md"),
        `---\ntype: memory\ndomain: knowledge\nbranch: big\ncreated: 2026-07-10\nupdated: 2026-07-10\nstatus: active\nconfidence: high\n---\n\n${"x".repeat(Math.floor(5120 * 0.9))}`);
      const found = detectAttention(cwd).find((i) => i.kind === "memory-limit");
      assert.ok(found);
      assert.ok(found!.evidence.some((e) => e.includes("big")));
    } finally {
      cleanupTestCwd(cwd);
    }
  });

  it("detects stale project goals older than 14 days", () => {
    const cwd = createTestCwd("att-stale-");
    try {
      const dir = join(cwd, ".weave", "memory", "projects");
      mkdirSync(dir, { recursive: true });
      const old = new Date(Date.now() - 20 * 86400000).toISOString().slice(0, 10);
      writeFileSync(join(dir, "old.md"),
        `---\ntype: memory\ndomain: projects\nbranch: old-goal\ncreated: ${old}\nupdated: ${old}\nstatus: active\nconfidence: medium\n---\n\n# Old Goal\n\nFinish the migration before the release freeze.`);
      const found = detectAttention(cwd).find((i) => i.kind === "stale-goal");
      assert.ok(found, "found stale goal");
    } finally {
      cleanupTestCwd(cwd);
    }
  });

  it("returns at most three items", () => {
    const cwd = createTestCwd("att-max-");
    try {
      saveRunState(cwd, {
        version: 1, sessionId: "s", prompt: "p", phase: "tool", updatedAt: "",
      });
      writeTestObservations(cwd, Array.from({ length: 5 }, () => ({
        type: "failure" as const, session_id: "s", summary: "f", pattern_key: "f:x", links: [],
      })));
      const dir = join(cwd, ".weave", "memory", "knowledge");
      mkdirSync(dir, { recursive: true });
      writeFileSync(join(dir, "big.md"),
        `---\ntype: memory\ndomain: knowledge\nbranch: big\ncreated: 2026-07-10\nupdated: 2026-07-10\nstatus: active\nconfidence: high\n---\n\n${"x".repeat(Math.floor(5120 * 0.9))}`);
      assert.ok(detectAttention(cwd).length <= 3);
    } finally {
      clearRunState(cwd);
      cleanupTestCwd(cwd);
    }
  });

  it("sorts by severity descending", () => {
    const cwd = createTestCwd("att-sort-");
    try {
      saveRunState(cwd, {
        version: 1, sessionId: "s", prompt: "p", phase: "tool", updatedAt: "",
      });
      writeTestObservations(cwd, Array.from({ length: 4 }, () => ({
        type: "failure" as const, session_id: "s", summary: "f", pattern_key: "f:z", links: [],
      })));
      const items = detectAttention(cwd);
      for (let i = 1; i < items.length; i++) {
        assert.ok(
          items[i - 1].severity >= items[i].severity,
          `sort order: ${items[i - 1].title}(${items[i - 1].severity}) before ${items[i].title}(${items[i].severity})`
        );
      }
    } finally {
      clearRunState(cwd);
      cleanupTestCwd(cwd);
    }
  });

  it("no provider imports in attention module", () => {
    const selfPath = fileURLToPath(new URL("../../src/core/attention.ts", import.meta.url));
    const src = readFileSync(selfPath, "utf-8");
    assert.ok(!src.includes("providers/"), "no provider path imports");
    assert.ok(!src.includes("stream_completion"), "no provider calls");
  });
});
