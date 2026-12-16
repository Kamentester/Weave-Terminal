import { describe, it, before, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { createTestCwd, cleanupTestCwd, seedMemoryTree } from "../fixtures.js";
import { parseSkillBody, renderSkillBody, unitKey } from "../../src/core/skill_units.js";
import { runSelfMaintenanceCycle } from "../../src/core/self_maintenance.js";
import { createDefaultProfile, saveUserProfile } from "../../src/core/user_profile.js";

const profileDir = mkdtempSync(join(tmpdir(), "weave-profile-units-"));
process.env.WEAVE_PROFILE_DIR = profileDir;

describe("skill unit schema", () => {
  it("parses well-formed units and preserves prose", () => {
    const body = `# Title\n\nIntro prose.\n\nwhen a test fails\ndo read the error\nin the failing module\nexpect the cause named\n\nwhen cause is named\ndo apply the fix\nin the owning file\nexpect only the cause touched\n`;
    const parsed = parseSkillBody(body);
    assert.equal(parsed.units.length, 2);
    assert.equal(parsed.units[0].when, "a test fails");
    assert.equal(parsed.units[1].expect, "only the cause touched");
    assert.ok(parsed.prose.some((l) => l.includes("Intro prose")));
    assert.equal(parsed.malformed.length, 0);
  });

  it("incomplete unit is malformed, not silently kept", () => {
    const body = `when a test fails\ndo read the error\nexpect the cause named\n`;
    const parsed = parseSkillBody(body);
    assert.equal(parsed.units.length, 0);
    assert.equal(parsed.malformed.length, 1);
    assert.ok(parsed.malformed[0].includes("missing: in"));
  });

  it("legacy numbered steps are reported as malformed", () => {
    const body = `# Old skill\n\n1. Read the file.\n2. Apply the fix.\n`;
    const parsed = parseSkillBody(body);
    assert.equal(parsed.units.length, 0);
    assert.ok(parsed.malformed.length >= 1);
    assert.ok(parsed.malformed[0].includes("1. Read the file."));
  });

  it("round-trips through render", () => {
    const body = `# Title\n\nwhen x happens\ndo y\nin z context\nexpect w outcome\n`;
    const parsed = parseSkillBody(body);
    const rendered = renderSkillBody(parsed.prose, parsed.units);
    const reparsed = parseSkillBody(rendered);
    assert.deepEqual(reparsed.units, parsed.units);
  });
});

describe("unit-based skill merge", () => {
  let cwd: string;

  function writeSkill(name: string, trigger: string, body: string): void {
    const root = join(cwd, ".weave", "skills", name);
    mkdirSync(root, { recursive: true });
    writeFileSync(join(root, "skill.js"),
      `export const manifest = ${JSON.stringify({ name, description: name, trigger, fast_path: "Run the steps", gates: [], tier: "scaffold" })};\nexport function register(api) { return api; }\n`);
    writeFileSync(join(root, `${name}.md`), body);
  }

  before(() => {
    cwd = createTestCwd("weave-unitmerge-");
    seedMemoryTree(cwd);
    saveUserProfile(createDefaultProfile());
  });

  after(() => cleanupTestCwd(cwd));

  it("identical when-clauses dedupe; novel units append as structured variants", async () => {
    writeSkill("fix-test-a", "fix|test fail", `# A\n\nwhen a test fails\ndo read the error\nin the failing module\nexpect the cause named\n`);
    writeSkill("fix-test-b", "fix|test fail", `# B\n\nwhen a test fails\ndo read the error\nin the failing module\nexpect the cause named\n\nwhen the fix is uncertain\ndo try the smallest fix first\nin the owning file\nexpect the tree stays compilable\n`);
    const report = await runSelfMaintenanceCycle(cwd, 1);
    assert.equal(report.learning.merges.length, 1, JSON.stringify(report.learning.merges));
    const aBody = readFileSync(join(cwd, ".weave", "skills", "fix-test-a", "fix-test-a.md"), "utf-8");
    const bBody = readFileSync(join(cwd, ".weave", "skills", "fix-test-b", "fix-test-b.md"), "utf-8");
    const winner = aBody.includes("Variants from fix-test-b") ? aBody : bBody;
    assert.ok(winner.includes("when the fix is uncertain"), winner);
    assert.ok(winner.includes("expect the tree stays compilable"), winner);
    // duplicated unit appears exactly once
    const occurrences = winner.split("when a test fails").length - 1;
    assert.equal(occurrences, 1, winner);
  });

  it("skills with distinct triggers never merge", async () => {
    const cwd2 = createTestCwd("weave-unitmerge-distinct-");
    seedMemoryTree(cwd2);
    saveUserProfile(createDefaultProfile());
    cwd = cwd2;
    writeSkill("fix-test-c", "fix|test fail", `# C\n\nwhen a test fails\ndo read the error\nin the module\nexpect the cause named\n`);
    writeSkill("deploy-d", "deploy|release|publish", `# D\n\nwhen deploying\ndo tag the release\nin git\nexpect the tag pushed\n`);
    const report = await runSelfMaintenanceCycle(cwd2, 1);
    assert.equal(report.learning.merges.length, 0, JSON.stringify(report.learning.merges));
    cleanupTestCwd(cwd2);
  });
});

describe("scaffolder emits unit format", () => {
  it("scaffolded skill parses cleanly and validates", async () => {
    const { scaffoldSkill, validateScaffold } = await import("../../src/core/skill_scaffolder.js");
    const cwd3 = createTestCwd("weave-scaffold-units-");
    const pattern = {
      type: "fix-test-cycle" as const,
      description: "Read the error, fix, rerun.",
      trigger: "fix|test fail",
      tools: ["read_file", "edit_file", "bash"],
      steps: [
        { tool: "read_file", status: "ok", raw: "tool:read_file:ok" },
        { tool: "edit_file", status: "ok", raw: "tool:edit_file:ok" },
        { tool: "bash", status: "ok", raw: "tool:bash:ok" },
      ],
    };
    const skill = scaffoldSkill(pattern as any, cwd3);
    const errors = validateScaffold(skill);
    assert.deepEqual(errors, [], errors.join("; "));
    const parsed = parseSkillBody(skill.content);
    assert.ok(parsed.units.length >= 3, `units: ${parsed.units.length}`);
    assert.equal(parsed.malformed.length, 0, parsed.malformed.join("; "));
    assert.ok(skill.content.includes("when a test fails or an error is reported"));
    assert.ok(!/\n\d+\.\s/.test(skill.content), "no numbered steps");
    cleanupTestCwd(cwd3);
  });
});
