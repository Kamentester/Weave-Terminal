import { afterEach, beforeEach, describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync, mkdirSync, existsSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { createSkill, getSkills, loadExecutableSkill, matchRelevantSkill } from "../../src/core/skills.js";

describe("executable skills", () => {
  let cwd: string;
  let previous: string;

  beforeEach(() => {
    previous = process.cwd();
    cwd = mkdtempSync(join(tmpdir(), "weave-skills-script-"));
    process.chdir(cwd);
  });

  afterEach(() => {
    process.chdir(previous);
    rmSync(cwd, { recursive: true, force: true });
  });

  it("scaffolds executable TypeScript rather than markdown", () => {
    const skill = createSkill("Check Build", "Checks a build", "check build", "Run checks");
    assert.ok(skill.source.endsWith("check-build.ts"));
    assert.ok(existsSync(skill.source));
    assert.ok(!existsSync(join(cwd, ".weave/skills/check-build/SKILL.md")));
  });

  it("loads and registers exported functions", async () => {
    const skill = createSkill("register-test", "Registers a workflow", "register", "Register it");
    let registered = false;
    writeFileSync(skill.source,
      `export const manifest = {"name":"register-test","description":"Registers a workflow","trigger":"register","fast_path":"Register it","gates":[],"tier":"scaffold"};\n`
      + `export function register(api: any) { api.registerWorkflow("register-test", () => "done"); }\n`,
    );
    const manifest = await loadExecutableSkill(skill.source, {
      registerWorkflow() { registered = true; },
    });
    assert.equal(manifest.name, "register-test");
    assert.equal(registered, true);
  });

  it("matches trigger regex before description tokens with stable name ordering", () => {
    const triggerMatch = createSkill("z-trigger-check", "Inspect release build status", "build\\s+status", "Run trigger check");
    createSkill("a-description-check", "Inspect release build status", "never-match", "Run description check");

    assert.equal(matchRelevantSkill("show build status", cwd)?.name, triggerMatch.name);
    assert.equal(matchRelevantSkill("please inspect the release build", cwd)?.name, "a-description-check");
    assert.equal(getSkills(cwd).some((skill) => skill.name === triggerMatch.name), true);
  });

  it("treats invalid trigger regex as a non-match and does not match one description token", () => {
    createSkill("invalid-trigger", "Analyse deployment readiness", "[", "Run check");
    assert.equal(matchRelevantSkill("analyse this", cwd), null);
    assert.equal(matchRelevantSkill("analyse deployment readiness", cwd)?.name, "invalid-trigger");
  });

  it("rejects markdown as executable logic", async () => {
    const dir = join(cwd, ".weave/skills/prose");
    mkdirSync(dir, { recursive: true });
    const file = join(dir, "SKILL.md");
    writeFileSync(file, "# prose procedure\n");
    await assert.rejects(loadExecutableSkill(file, {}), /executable \.js or \.ts/);
  });
});
