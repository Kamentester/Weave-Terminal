import { describe, it, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";

process.env.WEAVE_PROFILE_DIR = mkdtempSync(join(tmpdir(), "weave-cluster-"));

const { createTestCwd, cleanupTestCwd } = await import("../fixtures.js");
const { createDefaultProfile, saveUserProfile } = await import("../../src/core/user_profile.js");
const { placePreferenceEntry, readPreferenceFile, writePreferenceFile } = await import("../../src/core/preference_file.js");

const cwds: string[] = [];
function fresh(prefix: string): string {
  // No seedMemoryTree: the fixture's seeded preferences entry would pollute
  // placement assertions. writeMemory creates the directory tree itself.
  const cwd = createTestCwd(prefix);
  saveUserProfile(createDefaultProfile());
  cwds.push(cwd);
  return cwd;
}

after(() => cwds.forEach((c) => cleanupTestCwd(c)));

describe("preference clustering: related entries cohabit, never classified", () => {
  it("an overlapping entry joins the matching paragraph deterministically", () => {
    const cwd = fresh("weave-cluster-place-");
    placePreferenceEntry(cwd, "Prefer rendering charts through the canvas pipeline");
    placePreferenceEntry(cwd, "Charts should render in dark mode");

    const file = readPreferenceFile(cwd);
    assert.equal(file.paragraphs.length, 1, "overlapping entries share one paragraph");
    assert.equal(file.paragraphs[0].length, 2);
  });

  it("an unrelated entry opens a new paragraph", () => {
    const cwd = fresh("weave-cluster-apart-");
    placePreferenceEntry(cwd, "Prefer rendering charts through the canvas pipeline");
    placePreferenceEntry(cwd, "Database backups run nightly");

    const file = readPreferenceFile(cwd);
    assert.equal(file.paragraphs.length, 2, "unrelated entries live apart");
  });

  it("placement is deterministic: same sequence, same layout", () => {
    const a = fresh("weave-cluster-det-a-");
    const b = fresh("weave-cluster-det-b-");
    const entries = [
      "Prefer terse wording in reviews",
      "Database backups run nightly",
      "Prefer terse summaries over long ones",
    ];
    for (const e of entries) placePreferenceEntry(a, e);
    for (const e of entries) placePreferenceEntry(b, e);
    assert.deepEqual(readPreferenceFile(a), readPreferenceFile(b));
  });

  it("morphological variants cluster together via stemming", () => {
    const cwd = fresh("weave-cluster-stem-");
    placePreferenceEntry(cwd, "Prefer rendering charts through the canvas pipeline");
    // renderer → render, rendering → render: stemming bridges the forms.
    placePreferenceEntry(cwd, "Charts renderer should stay responsive");

    const file = readPreferenceFile(cwd);
    assert.equal(file.paragraphs.length, 1,
      `morphological variants must cohabit: ${JSON.stringify(file.paragraphs)}`);
  });

  it("pure synonyms open separate paragraphs — pressure, not detection, reconciles them", () => {
    const cwd = fresh("weave-cluster-syn-");
    placePreferenceEntry(cwd, "Stay terse");
    placePreferenceEntry(cwd, "Cut the waffle");

    const file = readPreferenceFile(cwd);
    // No shared terms: placement cannot link them. That is by design — the
    // budget pressure at file level is what eventually forces reconciliation,
    // not any similarity classifier.
    assert.equal(file.paragraphs.length, 2);
  });

  it("duplicate entries are rejected outright", () => {
    const cwd = fresh("weave-cluster-dup-");
    const first = placePreferenceEntry(cwd, "Prefer terse wording");
    const second = placePreferenceEntry(cwd, "Prefer terse wording");
    assert.equal(first.duplicate, false);
    assert.equal(second.duplicate, true);
    assert.equal(readPreferenceFile(cwd).paragraphs.flat().length, 1);
  });

  it("file overflow archives the oldest paragraph before losing meaning", () => {
    const cwd = fresh("weave-cluster-overflow-");
    // Build paragraphs large enough that together they exceed the 5KB bound.
    const paragraphs: string[][] = [];
    for (let i = 0; i < 40; i++) {
      paragraphs.push([`Topic ${i} paragraph with enough filler content about its domain to occupy meaningful space in the file. ${"Padding sentence for volume. ".repeat(4)}`]);
    }
    const { archived } = writePreferenceFile(cwd, paragraphs);
    assert.ok(archived > 0, "overflow must archive before discarding");

    const file = readPreferenceFile(cwd);
    const flat = file.paragraphs.flat().join("\n");
    assert.ok(!flat.includes("Topic 0"), "the oldest paragraph was shed first");
    assert.ok(flat.includes("Topic 39"), "recent content survives");
  });
});
