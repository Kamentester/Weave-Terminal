import { describe, it, before, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { createTestCwd, cleanupTestCwd, seedMemoryTree } from "../fixtures.js";
import { recordLearningCorrection } from "../../src/core/learning.js";
import { runSelfMaintenanceCycle } from "../../src/core/self_maintenance.js";
import { readMemory, writeMemory, listMemory } from "../../src/core/memory.js";
import { createDefaultProfile, saveUserProfile } from "../../src/core/user_profile.js";
import { existsSync, readFileSync } from "fs";

describe("memory revision from recurring corrections", () => {
  let cwd: string;
  const profileDir = mkdtempSync(join(tmpdir(), "weave-profile-rev-"));
  process.env.WEAVE_PROFILE_DIR = profileDir;

  before(() => {
    cwd = createTestCwd("weave-revise-");
    seedMemoryTree(cwd);
    saveUserProfile(createDefaultProfile());
  });

  after(() => cleanupTestCwd(cwd));

  function seedDoctrine(body: string): void {
    writeMemory(cwd, "doctrine/deploy.md", {
      type: "memory", domain: "doctrine", branch: "deploy-process",
      created: "2026-01-01", updated: "2026-01-01", status: "active", confidence: "high",
    }, body);
  }

  it("recurring correction replaces the contradicted sentence verbatim", async () => {
    seedDoctrine("Deploys run through the staging server every Friday afternoon. Notify the channel afterwards.");
    recordLearningCorrection(cwd, "User correction: deploys run through the production server", "", "s1");
    recordLearningCorrection(cwd, "User correction: deploys run through the production server", "", "s2");
    const report = await runSelfMaintenanceCycle(cwd, 1);
    assert.equal(report.learning.revisions.length, 1, JSON.stringify(report.learning));
    const body = readMemory(cwd, "doctrine/deploy.md")!.body;
    assert.ok(body.includes("deploys run through the production server"), body);
    assert.ok(!body.includes("staging server"), body);
    assert.ok(body.includes("Notify the channel afterwards."), "untouched sentence survives");
  });

  it("single correction never revises", async () => {
    const cwd2 = createTestCwd("weave-revise-single-");
    seedMemoryTree(cwd2);
    saveUserProfile(createDefaultProfile());
    writeMemory(cwd2, "doctrine/deploy.md", {
      type: "memory", domain: "doctrine", branch: "deploy-process",
      created: "2026-01-01", updated: "2026-01-01", status: "active", confidence: "high",
    }, "Deploys run through the staging server every Friday afternoon.");
    recordLearningCorrection(cwd2, "User correction: deploys run through the production server", "", "s1");
    const report = await runSelfMaintenanceCycle(cwd2, 1);
    assert.equal(report.learning.revisions.length, 0);
    assert.ok(readMemory(cwd2, "doctrine/deploy.md")!.body.includes("staging server"));
    cleanupTestCwd(cwd2);
  });

  it("correction matching no sentence leaves memory untouched", async () => {
    const cwd3 = createTestCwd("weave-revise-nomatch-");
    seedMemoryTree(cwd3);
    saveUserProfile(createDefaultProfile());
    writeMemory(cwd3, "knowledge/stack.md", {
      type: "memory", domain: "knowledge", branch: "stack",
      created: "2026-01-01", updated: "2026-01-01", status: "active", confidence: "high",
    }, "The renderer uses canvas for all chart drawing operations.");
    recordLearningCorrection(cwd3, "User correction: the database backup runs nightly", "", "s1");
    recordLearningCorrection(cwd3, "User correction: the database backup runs nightly", "", "s2");
    const report = await runSelfMaintenanceCycle(cwd3, 1);
    assert.equal(report.learning.revisions.length, 0);
    assert.ok(readMemory(cwd3, "knowledge/stack.md")!.body.includes("canvas"));
    cleanupTestCwd(cwd3);
  });

  it("memory already carrying the correction is not re-revised", async () => {
    const cwd4 = createTestCwd("weave-revise-idem-");
    seedMemoryTree(cwd4);
    saveUserProfile(createDefaultProfile());
    writeMemory(cwd4, "doctrine/deploy.md", {
      type: "memory", domain: "doctrine", branch: "deploy-process",
      created: "2026-01-01", updated: "2026-01-01", status: "active", confidence: "high",
    }, "deploys run through the production server");
    recordLearningCorrection(cwd4, "User correction: deploys run through the production server", "", "s1");
    recordLearningCorrection(cwd4, "User correction: deploys run through the production server", "", "s2");
    const report = await runSelfMaintenanceCycle(cwd4, 1);
    assert.equal(report.learning.revisions.length, 0, JSON.stringify(report.learning));
    cleanupTestCwd(cwd4);
  });

  it("revision is auditable in the report and memory log", async () => {
    const cwd5 = createTestCwd("weave-revise-audit-");
    seedMemoryTree(cwd5);
    saveUserProfile(createDefaultProfile());
    writeMemory(cwd5, "doctrine/deploy.md", {
      type: "memory", domain: "doctrine", branch: "deploy-process",
      created: "2026-01-01", updated: "2026-01-01", status: "active", confidence: "high",
    }, "Deploys run through the staging server every Friday afternoon.");
    recordLearningCorrection(cwd5, "User correction: deploys run through the production server", "", "s1");
    recordLearningCorrection(cwd5, "User correction: deploys run through the production server", "", "s2");
    const report = await runSelfMaintenanceCycle(cwd5, 1);
    assert.equal(report.learning.revisions.length, 1, JSON.stringify(report.learning));
    assert.ok(report.learning.revisions[0].includes("doctrine/deploy.md"), report.learning.revisions[0]);
    const log = readFileSync(join(cwd5, ".weave", "memory", "log.md"), "utf-8");
    assert.ok(log.includes("write") && log.includes("doctrine/deploy.md"), log.slice(-400));
    cleanupTestCwd(cwd5);
  });
});
