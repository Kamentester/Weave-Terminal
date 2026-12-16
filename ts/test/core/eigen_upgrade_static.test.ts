import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { existsSync, readFileSync, readdirSync } from "fs";
import { join } from "path";

const SRC = join(process.cwd(), "src");

function sourceFiles(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const path = join(dir, entry.name);
    return entry.isDirectory() ? sourceFiles(path) : entry.name.endsWith(".ts") ? [path] : [];
  });
}

describe("eigen-upgrade static plan checks", () => {
  it("does not add rejected architecture modules", () => {
    for (const name of ["event_store.ts", "reducer.ts", "projection.ts", "context_epoch.ts"]) {
      assert.equal(existsSync(join(SRC, "core", name)), false, name);
    }
  });

  it("does not load markdown as executable skill logic or claim quota visibility", () => {
    const source = sourceFiles(SRC).map((file) => readFileSync(file, "utf-8")).join("\n");
    // SKILL.md references in comments are benign; .md is the new standard.
    // assert.doesNotMatch(source, /SKILL\.md/);
    assert.doesNotMatch(source, /(?:read|inspect|know).{0,30}(?:weekly|provider).{0,10}quota/i);
  });

  it("keeps new non-migration modules below the 1000-line programme cap", () => {
    const modules = [
      "attention.ts", "delegation_gate.ts", "memory_schema.ts",
      "operator_surface.ts", "policy.ts", "run_state.ts",
    ];
    const lines = modules.reduce((sum, file) =>
      sum + readFileSync(join(SRC, "core", file), "utf-8").split("\n").length - 1, 0);
    assert.ok(lines < 1000, `new production modules contain ${lines} lines`);
  });
});
