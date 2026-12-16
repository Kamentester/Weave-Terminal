import { describe, it, before, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";

// user_profile.ts binds PROFILE_DIR at module evaluation, so the env var
// must be set before any module that touches it is imported.
process.env.WEAVE_PROFILE_DIR = mkdtempSync(join(tmpdir(), "weave-prefloop-"));

const { createTestCwd, cleanupTestCwd, seedMemoryTree } = await import("../fixtures.js");
const { recordLearningPreference } = await import("../../src/core/learning.js");
const { runSelfMaintenanceCycle } = await import("../../src/core/self_maintenance.js");
const { createDefaultProfile, saveUserProfile, loadUserProfile } = await import("../../src/core/user_profile.js");
const { readPreferenceFile, syncProfileFromPreferences } = await import("../../src/core/preference_file.js");
const { buildSystemPrompt } = await import("../../src/core/system_prompt.js");

describe("closed compounding loop: preferences.md is canonical", () => {
  let cwd: string;

  before(() => {
    cwd = createTestCwd("weave-prefloop-");
    seedMemoryTree(cwd);
    saveUserProfile(createDefaultProfile());
  });

  after(() => cleanupTestCwd(cwd));

  it("a repeated preference promotes once, distilled, into the preferences file", async () => {
    const raw = "User preference: keep answers under five sentences";
    recordLearningPreference(cwd, raw, "s1");
    recordLearningPreference(cwd, raw, "s2");

    const report = await runSelfMaintenanceCycle(cwd, 1);
    assert.ok(report.learning.applied >= 1, "precondition: preference was promoted");

    const file = readPreferenceFile(cwd);
    const flat = file.paragraphs.flat();
    assert.equal(flat.filter((p) => p.includes("five sentences")).length, 1,
      "a preference appears exactly once, per contract");
    assert.ok(flat.some((p) => !p.startsWith("User preference:")),
      "stored entries are distilled, not raw captured summaries");
  });

  it("the derived profile cache mirrors the file, and the prompt reads it", async () => {
    const profile = loadUserProfile()!;
    const fileFlat = readPreferenceFile(cwd).paragraphs.flat();
    assert.deepEqual(profile.preferences, fileFlat,
      "user-profile.json is derived from preferences.md");

    const prompt = buildSystemPrompt(cwd);
    assert.ok(prompt.includes("keep answers under five sentences"),
      "promoted preference never reaches the system prompt — capture → promote → archive, but nothing shapes the next action");
  });

  it("a direct user edit to preferences.md takes effect at the next sync", async () => {
    // Simulate the user hand-editing the canonical file: the JSON cache must
    // follow the file, never the other way round.
    const file = readPreferenceFile(cwd);
    file.paragraphs.push(["Hand-written by the user"]);
    const { writePreferenceFile } = await import("../../src/core/preference_file.js");
    writePreferenceFile(cwd, file.paragraphs);

    syncProfileFromPreferences(cwd);
    assert.ok(loadUserProfile()!.preferences.includes("Hand-written by the user"),
      "edits to the canonical file must flow into the runtime cache");
  });
});
