import { describe, it, after } from "node:test";
import assert from "node:assert/strict";

const { createTestCwd, cleanupTestCwd, seedMemoryTree } = await import("../fixtures.js");
const { recordObservation } = await import("../../src/core/observations.js");
const { detectAttention } = await import("../../src/core/attention.js");
const { writeMemory } = await import("../../src/core/memory.js");

const cwds: string[] = [];
function fresh(prefix: string): string {
  const cwd = createTestCwd(prefix);
  cwds.push(cwd);
  return cwd;
}
after(() => cwds.forEach((c) => cleanupTestCwd(c)));

function fail(cwd: string, patternKey: string, summary: string): void {
  recordObservation(cwd, {
    type: "failure", session_id: "s1", summary,
    pattern_key: patternKey, links: [],
  } as never);
}

describe("attention: first-turn injection must not surface machinery noise", () => {
  it("internal skill-learning failures never become first-turn attention", () => {
    const cwd = fresh("att-noise-");
    // Six identical internal rejections — the exact pattern that injected
    // staging-collision noise into a 'hey there' turn.
    for (let i = 0; i < 6; i++) {
      fail(cwd, "failure:skill-learning:rejected",
        "Skill learning rejected: EEXIST: file already exists, open 'staging/x.md'");
    }
    const items = detectAttention(cwd);
    assert.ok(!items.some((i) => i.kind === "repeated-failure"),
      `internal machinery noise reached first-turn attention: ${JSON.stringify(items)}`);
  });

  it("user-facing tool failures still surface", () => {
    const cwd = fresh("att-real-");
    for (let i = 0; i < 3; i++) {
      fail(cwd, "failure:general:tool", "tool 'bash' errored: Command failed with exit code 1");
    }
    const items = detectAttention(cwd);
    assert.ok(items.some((i) => i.kind === "repeated-failure"),
      "a genuinely repeated tool failure must still get attention");
  });

  it("internal skill-gates and skill-maintenance noise is excluded too", () => {
    const cwd = fresh("att-noise2-");
    for (let i = 0; i < 4; i++) {
      fail(cwd, "failure:skill-gates:admission", "Admission evidence incomplete");
      fail(cwd, "failure:skill-maintenance:mutation", "maintenance-mutation-schema-invalid");
    }
    const items = detectAttention(cwd);
    assert.ok(!items.some((i) => i.kind === "repeated-failure"));
  });
});

describe("attention: stale-goal evidence must be actionable", () => {
  it("names the cwd-relative memory path, so the model reads it instead of globbing", () => {    const cwd = fresh("att-goal-");
    seedMemoryTree(cwd);
    // Seed a project memory file with a stale updated date.
    writeMemory(cwd, "projects/current.md", {
      type: "memory", domain: "projects", branch: "current",
      created: "2026-07-07", updated: "2026-07-07", status: "active", confidence: "high",
    } as never, "Ship the Q3 report to the client by Friday.");

    const items = detectAttention(cwd, new Date("2026-08-04"));
    const stale = items.find((i) => i.kind === "stale-goal");
    assert.ok(stale, "a 28-day-stale project goal must be flagged");
    const all = stale.evidence.join(" ");
    assert.ok(all.includes(".weave/memory/projects/current.md"),
      `evidence must carry the cwd-relative path read_file can open, got: ${all}`);
    assert.ok(!all.includes(" memory/projects/current.md"),
      `a bare memory/ prefix is not openable by read_file: ${all}`);
  });

  it("an empty template is not a stale goal — only real content goes stale", () => {
    // The live failure: the seeded template body ("What the user has told
    // me they prefer. Add sections as needed.") fired stale-goal and cost
    // the session a turn discovering there were no goals at all.
    const cwd = fresh("att-goal-template-");
    seedMemoryTree(cwd);
    writeMemory(cwd, "projects/current.md", {
      type: "memory", domain: "projects", branch: "current",
      created: "2026-07-07", updated: "2026-07-07", status: "active", confidence: "high",
    } as never, "# Current Project\n\n*Add a short description of what you're working on here.*\n\n## Goals\n\n- \n\n## Next Actions\n\n- ");

    const items = detectAttention(cwd, new Date("2026-08-04"));
    assert.ok(!items.some((i) => i.kind === "stale-goal"),
      `an empty template must never be flagged stale: ${JSON.stringify(items)}`);
  });
});
