import { describe, it, after } from "node:test";
import assert from "node:assert/strict";
import { existsSync, readdirSync, readFileSync } from "fs";
import { join } from "path";

const { createTestCwd, cleanupTestCwd } = await import("../fixtures.js");
const { recordObservation } = await import("../../src/core/observations.js");
const { deleteObservationsTool } = await import("../../src/tools/delete_observations.js");

const cwds: string[] = [];
function fresh(prefix: string): string {
  const cwd = createTestCwd(prefix);
  cwds.push(cwd);
  return cwd;
}
after(() => cwds.forEach((c) => cleanupTestCwd(c)));

function seed(cwd: string): void {
  for (let i = 0; i < 3; i++) {
    recordObservation(cwd, {
      type: "failure", session_id: "s1", summary: `noise ${i}`,
      pattern_key: "failure:skill-learning:rejected", links: [],
    } as never);
  }
  recordObservation(cwd, {
    type: "preference", session_id: "s1", summary: "keep answers short",
    pattern_key: "preference:user:short", links: [],
  } as never);
  recordObservation(cwd, {
    type: "correction", session_id: "s1", summary: "user correction: use svg",
    pattern_key: "correction:user:svg", links: [],
  } as never);
}

function readLedger(cwd: string): Array<Record<string, unknown>> {
  return readFileSync(join(cwd, ".weave", "observations.jsonl"), "utf-8")
    .split("\n").filter(Boolean).map((l) => JSON.parse(l));
}

describe("delete_observations: deletion with a protocol, not a shell command", () => {
  it("deletes by type scope with before/after counts and a backup", () => {
    const cwd = fresh("delobs-type-");
    seed(cwd);

    const result = deleteObservationsTool(cwd).run({ type: "failure" });
    assert.equal(result.status, "ok");
    assert.match(result.output, /deleted 3/i, result.output);
    assert.match(result.output, /backup/i, "the backup location must be named");

    const remaining = readLedger(cwd);
    assert.equal(remaining.length, 2, "only the scoped type is removed");
    assert.ok(remaining.every((o) => o.type !== "failure"));

    const backups = readdirSync(join(cwd, ".weave")).filter((f) => f.startsWith("observations-deletion-"));
    assert.equal(backups.length, 1, "one backup file per deletion");
    const backedUp = readFileSync(join(cwd, ".weave", backups[0]), "utf-8")
      .split("\n").filter(Boolean).length;
    assert.equal(backedUp, 5, "the backup is the complete pre-deletion ledger");
  });

  it("deletes by pattern scope", () => {
    const cwd = fresh("delobs-pattern-");
    seed(cwd);

    const result = deleteObservationsTool(cwd).run({ pattern: "failure:skill-learning" });
    assert.equal(result.status, "ok");
    assert.match(result.output, /deleted 3/i);
    assert.equal(readLedger(cwd).length, 2);
  });

  it("writes the audit entry into memory/log.md", () => {
    const cwd = fresh("delobs-log-");
    seed(cwd);

    deleteObservationsTool(cwd).run({ type: "failure" });

    const log = readFileSync(join(cwd, ".weave", "memory", "log.md"), "utf-8");
    assert.ok(/deletion/i.test(log), "the deletion must be recorded");
    assert.ok(log.includes("3"), "the entry carries the count");
  });

  it("refuses an empty scope — there is no delete-everything", () => {
    const cwd = fresh("delobs-empty-");
    seed(cwd);

    const result = deleteObservationsTool(cwd).run({});
    assert.equal(result.status, "error");
    assert.equal(readLedger(cwd).length, 5, "nothing may be deleted without a scope");
  });

  it("reports zero matches honestly instead of pretending", () => {
    const cwd = fresh("delobs-zero-");
    seed(cwd);

    const result = deleteObservationsTool(cwd).run({ type: "decision" });
    assert.equal(result.status, "ok");
    assert.match(result.output, /deleted 0/i);
    assert.equal(readLedger(cwd).length, 5);
  });

  it("the tool is gated for permission, not silently allowed", () => {
    const cwd = fresh("delobs-gate-");
    const tool = deleteObservationsTool(cwd);
    assert.equal(tool.safety.permission, "prompt",
      "a destructive tool must go through the permission selector");
    assert.equal(tool.safety.side_effect, "write");
  });
});
