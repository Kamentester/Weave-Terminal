import { describe, it, after } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";

process.env.WEAVE_PROFILE_DIR = mkdtempSync(join(tmpdir(), "weave-adm-"));

const { createTestCwd, cleanupTestCwd, seedMemoryTree } = await import("../fixtures.js");
const { runSelfMaintenanceCycle } = await import("../../src/core/self_maintenance.js");

const cwds: string[] = [];
function fresh(prefix: string): string {
  const cwd = createTestCwd(prefix);
  seedMemoryTree(cwd);
  cwds.push(cwd);
  return cwd;
}
after(() => cwds.forEach((c) => cleanupTestCwd(c)));

/**
 * The exact layout create_skill leaves on disc, as seen in the live
 * workspace: a calibration .md and a history.jsonl carrying the
 * source-create event — and nothing else. No admission.json, ever.
 * Tier is production: scaffold skills are already skipped by the
 * tourniquet, so this targets the tier where the churn hole remains.
 */
function writeSourceCreatedSkill(cwd: string, name: string): void {
  const dir = join(cwd, ".weave", "skills", name);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, `${name}.md`), [
    "---",
    `name: ${name}`,
    "description: A model-authored skill.",
    'trigger: "test"',
    'fast_path: "Run the steps"',
    'gates: ["evidence"]',
    "tier: production",
    "---",
    "",
    `# ${name}`,
    "",
    "A model-authored skill.",
    "",
  ].join("\n"));
  writeFileSync(
    join(dir, "history.jsonl"),
    `${JSON.stringify({ type: "source-create", success: true, timestamp: new Date().toISOString() })}\n`,
  );
}

/** No source-create history, no admission: the pre-existing disable path. */
function writeOrphanSkill(cwd: string, name: string): void {
  const dir = join(cwd, ".weave", "skills", name);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, `${name}.md`), [
    "---",
    `name: ${name}`,
    "description: An orphan skill.",
    'trigger: "test"',
    'fast_path: "Run the steps"',
    'gates: ["evidence"]',
    "tier: production",
    "---",
    "",
    `# ${name}`,
    "",
    "An orphan skill.",
    "",
  ].join("\n"));
  writeFileSync(join(dir, "history.jsonl"), "");
}

describe("skill admission: source-created skills must not churn", () => {
  it("a source-created skill without admission is not disabled", async () => {
    const cwd = fresh("weave-adm-exempt-");
    writeSourceCreatedSkill(cwd, "created-skill");

    const report = await runSelfMaintenanceCycle(cwd, 1);

    assert.ok(!report.skills.disabled.some((d) => d.name === "created-skill"),
      `source-created skill was disabled: ${JSON.stringify(report.skills.disabled)}`);
    assert.equal(existsSync(join(cwd, ".weave", "skills", "created-skill", "disabled.json")), false,
      "no disabled marker may be written");
  });

  it("the skill survives repeated cycles — no disable/recover churn", async () => {
    const cwd = fresh("weave-adm-churn-");
    writeSourceCreatedSkill(cwd, "created-skill");

    await runSelfMaintenanceCycle(cwd, 1);
    const report2 = await runSelfMaintenanceCycle(cwd, 2);

    assert.ok(!report2.skills.disabled.some((d) => d.name === "created-skill"));
    assert.equal(existsSync(join(cwd, ".weave", "skills", "created-skill", "disabled.json")), false,
      "churn loop: disabled on one cycle, re-enabled on the next, forever");
  });

  it("the exemption is visible in the audit report", async () => {
    const cwd = fresh("weave-adm-visible-");
    writeSourceCreatedSkill(cwd, "created-skill");

    const report = await runSelfMaintenanceCycle(cwd, 1);
    assert.ok(report.skills.exempted.includes("created-skill"),
      "an exemption that is not recorded is an exemption that cannot be audited");
  });

  it("a skill with neither source-create history nor admission is still disabled", async () => {
    const cwd = fresh("weave-adm-orphan-");
    writeOrphanSkill(cwd, "orphan-skill");

    const report = await runSelfMaintenanceCycle(cwd, 1);
    assert.ok(report.skills.disabled.some((d) => d.name === "orphan-skill"),
      "the pre-existing disable path must survive for genuinely broken bundles");
  });
});
