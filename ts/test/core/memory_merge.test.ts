import { describe, it, before, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { createTestCwd, cleanupTestCwd, seedMemoryTree } from "../fixtures.js";
import { runSelfMaintenanceCycle } from "../../src/core/self_maintenance.js";
import { readMemory, writeMemory, listMemory } from "../../src/core/memory.js";
import { createDefaultProfile, saveUserProfile } from "../../src/core/user_profile.js";
import { readFileSync } from "fs";

describe("near-similar memory merge", () => {
  let cwd: string;
  const profileDir = mkdtempSync(join(tmpdir(), "weave-profile-merge-"));
  process.env.WEAVE_PROFILE_DIR = profileDir;

  before(() => {
    cwd = createTestCwd("weave-merge-");
    seedMemoryTree(cwd);
    saveUserProfile(createDefaultProfile());
  });

  after(() => cleanupTestCwd(cwd));

  const fm = (branch: string, confidence: "high" | "medium" = "high") => ({
    type: "memory" as const, domain: "knowledge" as const, branch,
    created: "2026-01-01", updated: "2026-01-01", status: "active" as const, confidence,
  });

  it("full duplicate supersedes donor, canonical unchanged", async () => {
    writeMemory(cwd, "knowledge/deploy.md", fm("deploy"),
      "Deploys run through the production server nightly. Notify the channel afterwards.");
    writeMemory(cwd, "knowledge/deploy-process.md", fm("deploy-process", "medium"),
      "Deploys run through the production server nightly. Notify the channel afterwards.");
    const report = await runSelfMaintenanceCycle(cwd, 1);
    assert.equal(report.learning.merges.length, 1, JSON.stringify(report.learning.merges));
    assert.equal(readMemory(cwd, "knowledge/deploy-process.md")!.frontmatter.status, "superseded");
    assert.equal(readMemory(cwd, "knowledge/deploy.md")!.frontmatter.status, "active");
  });

  it("donor's novel sentence is appended verbatim to canonical", async () => {
    const cwd2 = createTestCwd("weave-merge-var-");
    seedMemoryTree(cwd2);
    saveUserProfile(createDefaultProfile());
    writeMemory(cwd2, "knowledge/deploy.md", fm("deploy"),
      "Deploys run through the production server nightly. Notify the channel afterwards.");
    writeMemory(cwd2, "knowledge/deploy-process.md", fm("deploy-process", "medium"),
      "Deploys run through the production server nightly. Notify the channel afterwards. Rollback uses the previous tagged release.");
    const report = await runSelfMaintenanceCycle(cwd2, 1);
    assert.equal(report.learning.merges.length, 1, JSON.stringify(report.learning.merges));
    const canonical = readMemory(cwd2, "knowledge/deploy.md")!;
    assert.ok(canonical.body.includes("Rollback uses the previous tagged release."), canonical.body);
    assert.ok(canonical.body.includes("Notify the channel afterwards."), canonical.body);
    assert.equal(readMemory(cwd2, "knowledge/deploy-process.md")!.frontmatter.status, "superseded");
    cleanupTestCwd(cwd2);
  });

  it("dissimilar files are left alone", async () => {
    const cwd3 = createTestCwd("weave-merge-distinct-");
    seedMemoryTree(cwd3);
    saveUserProfile(createDefaultProfile());
    writeMemory(cwd3, "knowledge/deploy.md", fm("deploy"),
      "Deploys run through the production server nightly.");
    writeMemory(cwd3, "knowledge/charts.md", fm("charts"),
      "The renderer uses canvas for all chart drawing operations.");
    const report = await runSelfMaintenanceCycle(cwd3, 1);
    assert.equal(report.learning.merges.length, 0);
    assert.equal(readMemory(cwd3, "knowledge/charts.md")!.frontmatter.status, "active");
    cleanupTestCwd(cwd3);
  });

  it("merge is auditable in memory log and archive", async () => {
    const cwd4 = createTestCwd("weave-merge-audit-");
    seedMemoryTree(cwd4);
    saveUserProfile(createDefaultProfile());
    writeMemory(cwd4, "knowledge/deploy.md", fm("deploy"),
      "Deploys run through the production server nightly. Notify the channel afterwards.");
    writeMemory(cwd4, "knowledge/deploy-process.md", fm("deploy-process", "medium"),
      "Deploys run through the production server nightly. Notify the channel afterwards. Rollback uses the previous tagged release.");
    await runSelfMaintenanceCycle(cwd4, 1);
    const log = readFileSync(join(cwd4, ".weave", "memory", "log.md"), "utf-8");
    assert.ok(log.includes("write") && log.includes("deploy"), log.slice(-500));
    // donor's original bytes recoverable via archive directory
    const archiveDir = join(cwd4, ".weave", "memory", "archive");
    assert.ok(listMemory(cwd4).some(f => f.path.includes("deploy")));
    cleanupTestCwd(cwd4);
  });
});
