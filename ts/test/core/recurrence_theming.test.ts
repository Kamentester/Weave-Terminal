import { describe, it, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";

process.env.WEAVE_PROFILE_DIR = mkdtempSync(join(tmpdir(), "weave-theme-"));

const { createTestCwd, cleanupTestCwd } = await import("../fixtures.js");
const { createDefaultProfile, saveUserProfile } = await import("../../src/core/user_profile.js");
const { recordLearningPreference, recordLearningCorrection } = await import("../../src/core/learning.js");
const { runSelfMaintenanceCycle } = await import("../../src/core/self_maintenance.js");
const { readPreferenceFile, entryExistsInPreferences } = await import("../../src/core/preference_file.js");

const cwds: string[] = [];
function fresh(prefix: string): string {
  const cwd = createTestCwd(prefix);
  saveUserProfile(createDefaultProfile());
  cwds.push(cwd);
  return cwd;
}
after(() => cwds.forEach((c) => cleanupTestCwd(c)));

describe("theme-based recurrence: differently phrased signals cluster and promote", () => {
  it("two differently phrased preferences of one theme promote into one entry", async () => {
    const cwd = fresh("weave-theme-pref-");
    // Same theme, different wording, different pattern_keys at capture:
    // shared stems {answer, sentenc, five} lift overlap above threshold.
    recordLearningPreference(cwd, "User preference: keep answers under five sentences", "s1");
    recordLearningPreference(cwd, "User preference: make responses short, five sentences maximum", "s2");

    const report = await runSelfMaintenanceCycle(cwd, 1);
    assert.ok(report.learning.applied >= 1,
      `differently phrased same-theme signals never promoted: ${JSON.stringify(report.learning)}`);

    const flat = readPreferenceFile(cwd).paragraphs.flat();
    assert.equal(flat.length, 1, `one theme must yield one entry, got: ${JSON.stringify(flat)}`);
  });

  it("two differently phrased corrections of one theme promote into one entry", async () => {
    const cwd = fresh("weave-theme-corr-");
    recordLearningCorrection(cwd, "User correction: the canvas renderer for charts is wrong", "", "s1");
    recordLearningCorrection(cwd, "User correction: charts renderer canvas pipeline is incorrect", "", "s2");

    const report = await runSelfMaintenanceCycle(cwd, 1);
    assert.ok(report.learning.applied >= 1,
      `differently phrased corrections never promoted: ${JSON.stringify(report.learning)}`);

    const flat = readPreferenceFile(cwd).paragraphs.flat();
    assert.equal(flat.filter((e) => /canvas/.test(e)).length, 1);
  });

  it("unrelated singles stay provisional — clustering must not over-merge", async () => {
    const cwd = fresh("weave-theme-apart-");
    recordLearningPreference(cwd, "User preference: keep answers under five sentences", "s1");
    recordLearningPreference(cwd, "User preference: database backups must run nightly", "s2");

    const report = await runSelfMaintenanceCycle(cwd, 1);
    assert.equal(report.learning.applied, 0,
      `unrelated singles must not promote: ${JSON.stringify(report.learning)}`);
    assert.equal(readPreferenceFile(cwd).paragraphs.flat().length, 0);
  });

  it("promotion claims are verified against the file", async () => {
    const cwd = fresh("weave-theme-verify-");
    recordLearningPreference(cwd, "User preference: keep answers under five sentences", "s1");
    recordLearningPreference(cwd, "User preference: keep answers under five sentences", "s2");
    await runSelfMaintenanceCycle(cwd, 1);

    assert.equal(entryExistsInPreferences(cwd, "keep answers under five sentences"), true,
      "a claimed promotion must be read-back verifiable in the file");
    assert.equal(entryExistsInPreferences(cwd, "never actually written"), false,
      "a missing entry must verify false");
  });
});
