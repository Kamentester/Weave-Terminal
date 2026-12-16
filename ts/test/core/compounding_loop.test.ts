import { describe, it, before, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { createTestCwd, cleanupTestCwd, seedMemoryTree } from "../fixtures.js";
import { recordLearningPreference } from "../../src/core/learning.js";
import { runSelfMaintenanceCycle } from "../../src/core/self_maintenance.js";
import { createDefaultProfile, saveUserProfile, loadUserProfile } from "../../src/core/user_profile.js";
import { getObservations } from "../../src/core/observations.js";

describe("compounding loop", () => {
  let cwd: string;
  const profileDir = mkdtempSync(join(tmpdir(), "weave-profile-"));
  process.env.WEAVE_PROFILE_DIR = profileDir;

  before(() => {
    cwd = createTestCwd("weave-compound-");
    seedMemoryTree(cwd);
    saveUserProfile(createDefaultProfile());
  });

  after(() => cleanupTestCwd(cwd));

  it("recurring preference observations promote into the profile at maintenance", async () => {
    recordLearningPreference(cwd, "User preference: keep answers under five sentences", "s1");
    recordLearningPreference(cwd, "User preference: keep answers under five sentences", "s2");
    const report = await runSelfMaintenanceCycle(cwd, 1);
    assert.ok(report.learning.recurring >= 1, JSON.stringify(report.learning));
    assert.ok(report.learning.applied >= 1, JSON.stringify(report.learning));
    const profile = loadUserProfile()!;
    assert.ok(profile.preferences.some(p => p.includes("keep answers under five sentences")),
      profile.preferences.join(" | "));
  });

  it("single-occurrence preference stays provisional", async () => {
    const cwd2 = createTestCwd("weave-compound-single-");
    seedMemoryTree(cwd2);
    saveUserProfile(createDefaultProfile());
    recordLearningPreference(cwd2, "User preference: always use tables", "s1");
    const report = await runSelfMaintenanceCycle(cwd2, 1);
    assert.equal(report.learning.applied, 0, JSON.stringify(report.learning));
    const profile = loadUserProfile()!;
    assert.ok(!profile.preferences.some(p => p.includes("always use tables")));
    cleanupTestCwd(cwd2);
  });

  it("already-promoted preference is not duplicated", async () => {
    const cwd3 = createTestCwd("weave-compound-dupe-");
    seedMemoryTree(cwd3);
    const profile = createDefaultProfile();
    profile.preferences.push("User preference: keep answers under five sentences");
    saveUserProfile(profile);
    recordLearningPreference(cwd3, "User preference: keep answers under five sentences", "s1");
    recordLearningPreference(cwd3, "User preference: keep answers under five sentences", "s2");
    const report = await runSelfMaintenanceCycle(cwd3, 1);
    assert.equal(report.learning.applied, 0, JSON.stringify(report.learning));
    const after1 = loadUserProfile()!.preferences.filter(p => p.includes("five sentences"));
    assert.equal(after1.length, 1);
    cleanupTestCwd(cwd3);
  });

  it("signal-shaped observation has pattern key stable across sessions", () => {
    recordLearningPreference(cwd, "User preference: plain language only", "s1");
    recordLearningPreference(cwd, "User preference: plain language only", "s2");
    const obs = getObservations(cwd, { count: 50 }).filter(o => o.summary.includes("plain language"));
    assert.equal(obs.length, 2);
    assert.equal(obs[0].pattern_key, obs[1].pattern_key);
  });
});
