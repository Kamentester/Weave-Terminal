import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync, mkdirSync, chmodSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import { createRuntimePaths } from "../../src/core/runtime_paths.js";

const snapshotScript = fileURLToPath(new URL("../../scripts/hermetic-snapshot.sh", import.meta.url));

function temporaryRepo(): string {
  const repo = mkdtempSync(join(tmpdir(), "weave-hermetic-") );
  execFileSync("git", ["init", "-q", repo]);
  execFileSync("git", ["-C", repo, "config", "user.email", "test@example.com"]);
  execFileSync("git", ["-C", repo, "config", "user.name", "Weave test"]);
  writeFileSync(join(repo, "tracked.txt"), "initial\n");
  execFileSync("git", ["-C", repo, "add", "tracked.txt"]);
  execFileSync("git", ["-C", repo, "commit", "-qm", "initial"]);
  return repo;
}

function snapshot(repo: string): string {
  const output = join(repo, "snapshot.txt");
  execFileSync(snapshotScript, [repo, output], { encoding: "utf8" });
  const result = readFileSync(output, "utf8");
  rmSync(output, { force: true });
  return result;
}

test("runtime paths keep separate workspaces isolated and honour explicit precedence", () => {
  const first = "/tmp/weave-first";
  const second = "/tmp/weave-second";
  const previous = process.env.WEAVE_STATE_ROOT;
  try {
    delete process.env.WEAVE_STATE_ROOT;
    assert.notEqual(createRuntimePaths(first).observationsLog, createRuntimePaths(second).observationsLog);
    process.env.WEAVE_STATE_ROOT = "/tmp/weave-env";
    assert.equal(createRuntimePaths(first).observationsLog, "/tmp/weave-env/.weave/observations.jsonl");
    assert.equal(createRuntimePaths(first, "/tmp/weave-explicit").observationsLog, "/tmp/weave-explicit/.weave/observations.jsonl");
  } finally {
    if (previous === undefined) delete process.env.WEAVE_STATE_ROOT;
    else process.env.WEAVE_STATE_ROOT = previous;
  }
});

test("snapshot detects mutations to already-dirty tracked content", () => {
  const repo = temporaryRepo();
  try {
    writeFileSync(join(repo, "tracked.txt"), "dirty before\n");
    const before = snapshot(repo);
    writeFileSync(join(repo, "tracked.txt"), "dirty after\n");
    assert.notEqual(snapshot(repo), before);
  } finally { rmSync(repo, { recursive: true, force: true }); }
});

test("snapshot detects staged and untracked content changes", () => {
  const repo = temporaryRepo();
  try {
    writeFileSync(join(repo, "tracked.txt"), "staged\n");
    execFileSync("git", ["-C", repo, "add", "tracked.txt"]);
    writeFileSync(join(repo, "new.txt"), "before\n");
    const before = snapshot(repo);
    writeFileSync(join(repo, "new.txt"), "after\n");
    assert.notEqual(snapshot(repo), before);
  } finally { rmSync(repo, { recursive: true, force: true }); }
});

test("snapshot allowlist is anchored to repository roots", () => {
  const repo = temporaryRepo();
  try {
    mkdirSync(join(repo, "dist"), { recursive: true });
    writeFileSync(join(repo, "dist", "result.txt"), "one\n");
    const allowed = snapshot(repo);
    writeFileSync(join(repo, "dist", "result.txt"), "two\n");
    assert.equal(snapshot(repo), allowed);

    mkdirSync(join(repo, "test", "dist"), { recursive: true });
    writeFileSync(join(repo, "test", "dist", "result.txt"), "one\n");
    const before = snapshot(repo);
    writeFileSync(join(repo, "test", "dist", "result.txt"), "two\n");
    assert.notEqual(snapshot(repo), before);
  } finally { rmSync(repo, { recursive: true, force: true }); }
});

test("failed hermetic commands still run the mutation audit", () => {
  const root = mkdtempSync(join(tmpdir(), "weave-runner-"));
  const tsRoot = join(root, "ts");
  const scripts = join(tsRoot, "scripts");
  mkdirSync(scripts, { recursive: true });
  try {
    execFileSync("git", ["init", "-q", root]);
    execFileSync("git", ["-C", root, "config", "user.email", "test@example.com"]);
    execFileSync("git", ["-C", root, "config", "user.name", "Weave test"]);
    writeFileSync(join(tsRoot, "marker.txt"), "before\n");
    execFileSync("git", ["-C", root, "add", "ts/marker.txt"]);
    execFileSync("git", ["-C", root, "commit", "-qm", "initial"]);
    const runner = join(scripts, "test-hermetic.sh");
    const snapshot = join(scripts, "hermetic-snapshot.sh");
    writeFileSync(runner, readFileSync(fileURLToPath(new URL("../../scripts/test-hermetic.sh", import.meta.url))));
    writeFileSync(snapshot, readFileSync(snapshotScript));
    chmodSync(runner, 0o755);
    chmodSync(snapshot, 0o755);
    assert.throws(() => execFileSync(runner, { cwd: tsRoot, env: { ...process.env, HERMETIC_TEST_COMMAND: "printf after > marker.txt; exit 7" }, encoding: "utf8", stdio: "pipe" }), (error: any) => {
      const output = `${error.stdout ?? ""}${error.stderr ?? ""}`;
      return output.includes("test suite failed") && output.includes("hermetic audit failed");
    });
  } finally { rmSync(root, { recursive: true, force: true }); }
});
