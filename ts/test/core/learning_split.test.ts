import { describe, it, before, after } from "node:test";
import assert from "node:assert/strict";
import { createTestCwd, cleanupTestCwd, seedMemoryTree } from "../fixtures.js";
import { readMemory } from "../../src/core/memory.js";
import { createRuntimePaths } from "../../src/core/runtime_paths.js";
import { readFileSync } from "fs";
import {
  captureLearning,
  proposeLearning,
  applyLearning,
  recordLearningFailure,
  recordOutcomeStreak,
  findReductionCandidates,
  type LearningProposal,
} from "../../src/core/learning.js";

describe("reduction-first learning", () => {
  let cwd: string;

  before(() => {
    cwd = createTestCwd("weave-learn-test-");
    seedMemoryTree(cwd);
  });

  after(() => cleanupTestCwd(cwd));

  it("captures learning through the banner mailbox", () => {
    const id = captureLearning(cwd, "correction", "prefer direct output", undefined, undefined, undefined, "s1");
    const messages = readFileSync(createRuntimePaths(cwd).mailboxFile, "utf8").trim().split("\\n").map((line) => JSON.parse(line));
    assert.equal(messages.at(-1).kind, "updated");
    assert.match(messages.at(-1).body, new RegExp(id));
  });

  it("opens consolidation only for consecutive keyed failures and resets on success", () => {
    assert.equal(recordOutcomeStreak(cwd, "tool:search", false, "search failed", "timeout", "s1"), null);
    assert.ok(recordOutcomeStreak(cwd, "tool:search", false, "search failed", "timeout", "s1"));
    assert.equal(recordOutcomeStreak(cwd, "tool:search", true, "search recovered", "", "s1"), null);
    assert.equal(recordOutcomeStreak(cwd, "tool:search", false, "search failed again", "timeout", "s1"), null);
  });

  it("captures evidence without mutating durable memory", () => {
    const before = readMemory(cwd, "failures/anti-patterns.md")!.body;
    const first = recordLearningFailure(cwd, "tool bash failed", "permission denied", undefined, "s1");
    const second = recordLearningFailure(cwd, "tool bash failed", "permission denied", undefined, "s1");
    assert.match(first, /^obs_/);
    assert.match(second, /^obs_/);
    assert.notEqual(first, second);
    assert.equal(readMemory(cwd, "failures/anti-patterns.md")!.body, before);
  });

  it("returns canonical candidates before durable learning", () => {
    const candidates = findReductionCandidates(cwd, "avoid known anti patterns");
    assert.ok(candidates.some((candidate) => candidate.ref === "failures/anti-patterns.md"));
  });

  it("keeps unmatched or underspecified evidence provisional", () => {
    assert.equal(proposeLearning(cwd, ["obs_missing"]), null);
  });

  it("requires replacement content for revision", () => {
    const id = captureLearning(cwd, "correction", "be more precise", undefined, undefined, undefined, "s1");
    assert.throws(() => proposeLearning(cwd, [id], {
      choice: "revise-existing",
      targetKind: "memory",
      target: "doctrine/first-principle.md",
      summary: "revise working style",
      requiresApproval: true,
    }), /replacement/);
  });

  it("revises one canonical branch and records evidence IDs", () => {
    const id = captureLearning(cwd, "correction", "be more precise", undefined, undefined, undefined, "s1");
    const proposal = proposeLearning(cwd, [id], {
      choice: "revise-existing",
      targetKind: "memory",
      target: "doctrine/first-principle.md",
      summary: "revise working style",
      replacement: "# First Principle\n\nDo less, but state concrete boundaries.",
      requiresApproval: true,
    });
    assert.ok(proposal);
    applyLearning(cwd, proposal, "explicit");
    const memory = readMemory(cwd, "doctrine/first-principle.md")!;
    assert.match(memory.body, /concrete boundaries/);
    assert.match(memory.body, new RegExp(id));
  });

  it("allows evidence to remain unresolved without durable mutation", () => {
    const id = captureLearning(cwd, "preference", "maybe use warmer prose", undefined, undefined, undefined, "s1");
    const proposal = proposeLearning(cwd, [id], {
      choice: "keep-evidence",
      targetKind: "profile",
      target: "",
      summary: "preference is not settled",
      requiresApproval: false,
    });
    assert.ok(proposal);
    applyLearning(cwd, proposal, "not-required");
  });

  it("blocks a new branch when candidates exist and no incompatibility is stated", () => {
    const id = captureLearning(cwd, "decision", "memory uses organised domains", undefined, undefined, "memory-copy", "s1");
    assert.throws(() => proposeLearning(cwd, [id], {
      choice: "new-branch",
      targetKind: "memory",
      target: "knowledge/memory-copy.md",
      summary: "memory uses organised domains",
      replacement: "# Memory copy\n\nMemory uses organised domains.",
      requiresApproval: true,
    }), /candidate|incompatibility/);
  });

  it("permits a new branch when no candidate fits", () => {
    const id = captureLearning(cwd, "decision", "ZXQ-917 calibration constant", undefined, undefined, "calibration", "s1");
    const proposal = proposeLearning(cwd, [id], {
      choice: "new-branch",
      targetKind: "memory",
      target: "knowledge/calibration.md",
      summary: "ZXQ-917 calibration constant",
      replacement: "# Calibration\n\nZXQ-917 is the calibration constant.",
      requiresApproval: true,
    });
    assert.ok(proposal);
    applyLearning(cwd, proposal, "explicit");
    assert.ok(readMemory(cwd, "knowledge/calibration.md"));
  });

  it("requires operator approval for durable choices", () => {
    const proposal: LearningProposal = {
      choice: "revise-existing",
      targetKind: "memory",
      target: "doctrine/first-principle.md",
      observationIds: ["obs_test"],
      summary: "revise",
      replacement: "# First Principle\n\nDo less.",
      requiresApproval: true,
    };
    assert.throws(() => applyLearning(cwd, proposal, "not-required"), /explicit approval/);
  });
});
