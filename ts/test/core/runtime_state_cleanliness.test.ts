import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { existsSync, readdirSync, statSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { createTestCwd, cleanupTestCwd } from "../fixtures.js";
import { saveRunState, loadRunState, clearRunState } from "../../src/core/run_state.js";
import { recordObservation } from "../../src/core/observations.js";
import { createSession } from "../../src/core/session.js";

/**
 * Suite-level cleanliness assertion.
 *
 * Stateful subsystems (run-state, observations, sessions) must write only
 * under the cwd they are given. If a test — or a future regression — leaks
 * those writes into the repository, this test fails: it exercises each writer
 * against a temporary cwd and then proves the repository's .weave trees were
 * untouched. This is a guard, not a cleanup script: it does not remove leaked
 * state, it detects it.
 */

const here = dirname(fileURLToPath(import.meta.url));
// test/core -> ts -> repo root
const tsRoot = resolve(here, "..", "..");
const repoRoot = resolve(tsRoot, "..");
const REPO_WEAVE_DIRS = [join(repoRoot, ".weave"), join(tsRoot, ".weave")];

/** Recursively list files under a dir as repo-relative paths with mtime-ms. */
function snapshotWeave(): Map<string, number> {
  const out = new Map<string, number>();
  for (const root of REPO_WEAVE_DIRS) {
    if (!existsSync(root)) continue;
    const stack = [root];
    while (stack.length) {
      const dir = stack.pop()!;
      for (const name of readdirSync(dir)) {
        const full = join(dir, name);
        const st = statSync(full);
        if (st.isDirectory()) stack.push(full);
        else out.set(full, st.mtimeMs);
      }
    }
  }
  return out;
}

describe("runtime state isolation (cleanliness)", () => {
  it("run-state, observation and session writes stay under the temp cwd", () => {
    const before = snapshotWeave();
    const cwd = createTestCwd("cleanliness-");
    try {
      // run-state
      saveRunState(cwd, {
        version: 1,
        sessionId: "session_clean",
        prompt: "cleanliness probe",
        phase: "tool",
        updatedAt: new Date().toISOString(),
      });
      assert.ok(loadRunState(cwd), "run-state must be readable from the temp cwd");

      // observation
      const obs = recordObservation(cwd, {
        type: "trace",
        session_id: "session_clean",
        summary: "cleanliness probe",
        pattern_key: "trace:cleanliness:probe",
        links: [],
      });
      assert.ok(obs.id, "observation must be recorded");

      // session
      const session = createSession(cwd, { session_id: "session_clean", model: "test-model" });
      assert.equal(session.cwd, cwd, "session must record the temp cwd");

      // All writes landed under the temp cwd's .weave, nowhere else.
      assert.ok(existsSync(join(cwd, ".weave", "run.json")), "run.json under temp cwd");
      assert.ok(existsSync(join(cwd, ".weave", "observations.jsonl")), "observations under temp cwd");
      assert.ok(existsSync(join(cwd, ".weave", "sessions.jsonl")), "sessions under temp cwd");

      clearRunState(cwd);
      assert.equal(loadRunState(cwd), null, "run-state cleared from temp cwd");
    } finally {
      cleanupTestCwd(cwd);
    }

    // The repository's .weave trees were not touched: same files, same mtimes.
    const after = snapshotWeave();
    assert.deepEqual(
      [...after.entries()].sort(),
      [...before.entries()].sort(),
      "stateful writes must not touch the repository .weave trees"
    );
  });
});
