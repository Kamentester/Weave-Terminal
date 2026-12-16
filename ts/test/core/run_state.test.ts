import { describe, it, before, after } from "node:test";
import assert from "node:assert/strict";
import { existsSync, readFileSync, writeFileSync, mkdirSync, readdirSync } from "fs";
import { join } from "path";
import { createTestCwd, cleanupTestCwd } from "../fixtures.js";
import {
  loadRunState,
  saveRunState,
  clearRunState,
  buildRecoveryPrompt,
  type ActiveRun,
} from "../../src/core/run_state.js";

function baseRun(overrides?: Partial<ActiveRun>): ActiveRun {
  return {
    version: 1,
    sessionId: "sess_test",
    prompt: "test prompt",
    phase: "admitted",
    updatedAt: "2026-07-10T00:00:00.000Z",
    ...overrides,
  };
}

describe("run_state", () => {
  let cwd: string;

  before(() => {
    cwd = createTestCwd("weave-run-test-");
  });

  after(() => {
    cleanupTestCwd(cwd);
  });

  describe("saveRunState + loadRunState", () => {
    it("atomic save: valid run.json replaces temporary file", () => {
      const state = baseRun();
      saveRunState(cwd, state);

      assert.ok(existsSync(join(cwd, ".weave", "run.json")));
      assert.ok(!existsSync(join(cwd, ".weave", "run.json.tmp")));

      const loaded = loadRunState(cwd);
      assert.ok(loaded);
      assert.equal(loaded.sessionId, "sess_test");
      assert.equal(loaded.phase, "admitted");
      assert.equal(loaded.prompt, "test prompt");
    });

    it("invalid state: original bytes are preserved and error is visible", () => {
      const dir = join(cwd, ".weave");
      mkdirSync(dir, { recursive: true });
      // Write invalid JSON
      writeFileSync(join(dir, "run.json"), "{ not valid json");

      const loaded = loadRunState(cwd);
      assert.equal(loaded, null);

      // Original should be moved to run.invalid.<ts>.json
      const files = readdirSync(dir);
      const invalidFile = files.find((f: string) => f.startsWith("run.invalid.") && f.endsWith(".json"));
      assert.ok(invalidFile, "invalid state file preserved");
      assert.ok(!existsSync(join(dir, "run.json")), "original run.json removed");
    });

    it("missing version field: preserved as invalid", () => {
      const dir = join(cwd, ".weave");
      mkdirSync(dir, { recursive: true });
      writeFileSync(join(dir, "run.json"), JSON.stringify({ sessionId: "x", prompt: "y", phase: "admitted" }));

      const loaded = loadRunState(cwd);
      assert.equal(loaded, null);
    });

    it("bad phase value: preserved as invalid", () => {
      const dir = join(cwd, ".weave");
      mkdirSync(dir, { recursive: true });
      writeFileSync(join(dir, "run.json"), JSON.stringify({ version: 1, sessionId: "x", prompt: "y", phase: "invalid_phase" }));

      const loaded = loadRunState(cwd);
      assert.equal(loaded, null);
    });
  });

  describe("clearRunState", () => {
    it("clean completion: active state is removed", () => {
      saveRunState(cwd, baseRun());
      assert.ok(existsSync(join(cwd, ".weave", "run.json")));

      clearRunState(cwd);
      assert.ok(!existsSync(join(cwd, ".weave", "run.json")));
    });

    it("clearing when no file exists: no error", () => {
      clearRunState(cwd); // should not throw
    });
  });

  describe("buildRecoveryPrompt", () => {
    it("crash before provider completion: prompt and phase survive", () => {
      const state = baseRun({ phase: "model", prompt: "refactor auth module" });
      const recovery = buildRecoveryPrompt(state);
      assert.ok(recovery);
      assert.ok(recovery.includes("model"));
      assert.ok(recovery.includes("refactor auth module"));
      assert.ok(recovery.includes("Recovery"));
    });

    it("crash during tool execution: uncertain action marked", () => {
      const state = baseRun({
        phase: "tool",
        lastConfirmedAction: "read_file(src/main.ts)",
        uncertainAction: { kind: "write", display: "src/auth.ts" },
      });
      const recovery = buildRecoveryPrompt(state);
      assert.ok(recovery);
      assert.ok(recovery.includes("read_file(src/main.ts)"));
      assert.ok(recovery.includes("uncertain"));
      assert.ok(recovery.includes("Completion is unknown"));
      assert.ok(recovery.includes("Do not repeat"));
    });

    it("admitted phase preserves the original prompt", () => {
      const state = baseRun({ phase: "admitted", prompt: "original task" });
      const recovery = buildRecoveryPrompt(state);
      assert.match(recovery, /original task/);
      assert.match(recovery, /admitted/);
    });

    it("an interrupted recovery remains recoverable", () => {
      const state = baseRun({ phase: "recovering" });
      const recovery = buildRecoveryPrompt(state);
      assert.match(recovery, /recovering/);
    });

    it("recovery completion: recovered run clears state after clean persistence", () => {
      // Simulate: save → crash → load → build recovery → clear
      saveRunState(cwd, baseRun({ phase: "tool" }));
      const loaded = loadRunState(cwd);
      assert.ok(loaded);
      const recovery = buildRecoveryPrompt(loaded!);
      assert.ok(recovery);
      clearRunState(cwd);
      assert.ok(!existsSync(join(cwd, ".weave", "run.json")));
    });
  });

  describe("state transitions", () => {
    it("phase transitions: admitted → model → tool → clear", () => {
      const state = baseRun();
      saveRunState(cwd, state);

      // admitted → model
      state.phase = "model";
      saveRunState(cwd, state);
      let loaded = loadRunState(cwd);
      assert.equal(loaded!.phase, "model");

      // model → tool
      state.phase = "tool";
      state.lastConfirmedAction = "read_file(test.ts)";
      saveRunState(cwd, state);
      loaded = loadRunState(cwd);
      assert.equal(loaded!.phase, "tool");
      assert.equal(loaded!.lastConfirmedAction, "read_file(test.ts)");

      // tool → clear
      clearRunState(cwd);
      assert.ok(!existsSync(join(cwd, ".weave", "run.json")));
    });

    it("uncertain action lifecycle: set → cleared on confirmation", () => {
      const state = baseRun({ phase: "tool" });
      state.uncertainAction = { kind: "shell", display: "npm test" };
      saveRunState(cwd, state);

      let loaded = loadRunState(cwd);
      assert.ok(loaded!.uncertainAction);
      assert.equal(loaded!.uncertainAction!.kind, "shell");

      // Confirm the action
      state.uncertainAction = undefined;
      state.lastConfirmedAction = "bash(npm test)";
      saveRunState(cwd, state);

      loaded = loadRunState(cwd);
      assert.equal(loaded!.uncertainAction, undefined);
      assert.equal(loaded!.lastConfirmedAction, "bash(npm test)");
    });
  });
});
