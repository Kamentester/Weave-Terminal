import { describe, it, after } from "node:test";
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "fs";
import { mkdtempSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";

process.env.WEAVE_PROFILE_DIR = mkdtempSync(join(tmpdir(), "weave-budget-"));

const { createTestCwd, cleanupTestCwd, seedMemoryTree } = await import("../fixtures.js");
const { createDefaultProfile, saveUserProfile, loadUserProfile } = await import("../../src/core/user_profile.js");
const {
  placePreferenceEntry, readPreferenceFile, getPreferenceProposals,
  applyPreferenceProposal, maintainPreferenceBudget, writePreferenceFile, WORD_CAP,
} = await import("../../src/core/preference_file.js");

const cwds: string[] = [];
function fresh(prefix: string): string {
  const cwd = createTestCwd(prefix);
  saveUserProfile(createDefaultProfile());
  cwds.push(cwd);
  return cwd;
}

after(() => cwds.forEach((c) => cleanupTestCwd(c)));

function scriptedProvider(responses: string[]): any {
  let callCount = 0;
  return {
    stream_completion() {
      const text = responses[callCount] ?? "";
      callCount += 1;
      return (async function* () {
        yield { type: "text" as const, content: text };
        yield { type: "done" as const };
      })();
    },
  };
}

function failingProvider(): any {
  return {
    stream_completion() {
      return (async function* () { yield { type: "error" as const, error: "provider-down" }; })();
    },
  };
}

/** One paragraph whose entries sum past the word cap, seeded directly —
 * budget pressure is about compression, not placement. */
function overBudgetEntries(): string[] {
  return [
    "Keep answers under five sentences and avoid preamble entirely in all replies you write",
    "Skip acknowledgements and go straight to the answer without restating the question back",
    "Do not narrate tool usage, only report what changed and why it actually matters",
    "Never end with a summary paragraph or a follow-up question back to the user",
    "Treat every word as costly and cut anything that does not change the meaning",
  ];
}

function seedOverBudget(cwd: string): void {
  writePreferenceFile(cwd, [overBudgetEntries()]);
}

describe("budget pressure: the reconciliation drive", () => {
  it("an over-cap paragraph gets a gated compression proposal, file untouched until approval", async () => {
    const cwd = fresh("weave-budget-prop-");
    seedOverBudget(cwd);

    const file = readPreferenceFile(cwd);
    const fat = file.paragraphs.find((p) => p.join(" ").split(/\s+/).length > WORD_CAP);
    assert.ok(fat, "precondition: one paragraph is over the word cap");

    const provider = scriptedProvider([JSON.stringify({ compressed: "Be brief: no preamble, no narration, no closing summaries." })]);
    const report = await maintainPreferenceBudget(cwd, provider, "test-model");
    assert.equal(report.proposals, 1, JSON.stringify(report));

    assert.equal(readPreferenceFile(cwd).paragraphs.flat().length, overBudgetEntries().length,
      "the file is not rewritten before approval");

    const [proposal] = getPreferenceProposals(cwd);
    assert.equal(proposal.kind, "compress-paragraph");
    assert.ok(proposal.requiresApproval);
  });

  it("approving the proposal folds the paragraph into one distilled entry and re-syncs the cache", async () => {
    const cwd = fresh("weave-budget-apply-");
    seedOverBudget(cwd);
    const provider = scriptedProvider([JSON.stringify({ compressed: "Be brief: no preamble, no narration, no closing summaries." })]);
    await maintainPreferenceBudget(cwd, provider, "test-model");

    const [proposal] = getPreferenceProposals(cwd);
    applyPreferenceProposal(cwd, proposal.id, true);

    const flat = readPreferenceFile(cwd).paragraphs.flat();
    assert.ok(flat.includes("Be brief: no preamble, no narration, no closing summaries."));
    assert.ok(loadUserProfile()!.preferences.includes(proposal.draft),
      "the derived cache follows the file after approval");
    assert.equal(getPreferenceProposals(cwd).length, 0, "the question is closed");
  });

  it("rejecting the proposal leaves the file exactly as it was", async () => {
    const cwd = fresh("weave-budget-reject-");
    seedOverBudget(cwd);
    const before = readPreferenceFile(cwd);
    const provider = scriptedProvider([JSON.stringify({ compressed: "Be brief." })]);
    await maintainPreferenceBudget(cwd, provider, "test-model");

    const [proposal] = getPreferenceProposals(cwd);
    applyPreferenceProposal(cwd, proposal.id, false);

    assert.deepEqual(readPreferenceFile(cwd), before, "rejection is a no-op on the file");
    assert.equal(getPreferenceProposals(cwd).length, 0);
  });

  it("a paragraph under the cap produces no proposal", async () => {
    const cwd = fresh("weave-budget-calm-");
    placePreferenceEntry(cwd, "Prefer British English");
    const provider = scriptedProvider([JSON.stringify({ compressed: "never called" })]);
    const report = await maintainPreferenceBudget(cwd, provider, "test-model");
    assert.equal(report.proposals, 0);
    assert.equal(getPreferenceProposals(cwd).length, 0);
  });

  it("fail-closed: provider error leaves the file untouched", async () => {
    const cwd = fresh("weave-budget-fail-");
    seedOverBudget(cwd);
    const report = await maintainPreferenceBudget(cwd, failingProvider(), "test-model");
    assert.equal(report.proposals, 0);
    assert.ok(report.error, "the failure is named");
    assert.equal(getPreferenceProposals(cwd).length, 0);
  });

  it("fail-closed: malformed model output writes nothing", async () => {
    const cwd = fresh("weave-budget-malformed-");
    seedOverBudget(cwd);
    const provider = scriptedProvider(["I think these are all about brevity!"]);
    const report = await maintainPreferenceBudget(cwd, provider, "test-model");
    assert.equal(report.proposals, 0);
    assert.equal(getPreferenceProposals(cwd).length, 0);
  });

  it("a paragraph already pending compression is not proposed twice", async () => {
    const cwd = fresh("weave-budget-dedup-");
    seedOverBudget(cwd);
    const provider = scriptedProvider([
      JSON.stringify({ compressed: "Be brief: no preamble, no narration, no closing summaries." }),
      JSON.stringify({ compressed: "Should never be requested." }),
    ]);
    await maintainPreferenceBudget(cwd, provider, "test-model");
    await maintainPreferenceBudget(cwd, provider, "test-model");
    assert.equal(getPreferenceProposals(cwd).length, 1, "one pending question per paragraph");
  });
});
