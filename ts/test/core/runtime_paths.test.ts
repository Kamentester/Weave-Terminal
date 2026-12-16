import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync, mkdirSync, existsSync, rmSync } from "fs";
import { join } from "path";
import { tmpdir } from "os";
import { createRuntimePaths } from "../../src/core/runtime_paths.js";

describe("runtime path service", () => {
  it("defaults state root to workspace when env var is unset", () => {
    const workspace = "/tmp/test-workspace";
    const oldEnv = process.env.WEAVE_STATE_ROOT;
    delete process.env.WEAVE_STATE_ROOT;
    try {
      const paths = createRuntimePaths(workspace);
      assert.equal(paths.state, workspace);
      assert.equal(paths.observationsLog, join(workspace, ".weave", "observations.jsonl"));
      assert.equal(paths.kernel, join(workspace, ".weave", "kernel.md"));
    } finally {
      if (oldEnv !== undefined) process.env.WEAVE_STATE_ROOT = oldEnv;
    }
  });

  it("separates state from workspace when env var is set", () => {
    const workspace = "/tmp/test-workspace";
    const stateRoot = "/tmp/test-state";
    const oldEnv = process.env.WEAVE_STATE_ROOT;
    process.env.WEAVE_STATE_ROOT = stateRoot;
    try {
      const paths = createRuntimePaths(workspace);
      assert.equal(paths.workspace, workspace);
      assert.equal(paths.state, stateRoot);
      
      // Authored content stays in workspace
      assert.equal(paths.kernel, join(workspace, ".weave", "kernel.md"));
      assert.equal(paths.persona, join(workspace, ".weave", "persona.md"));
      assert.equal(paths.memoryDir, join(workspace, ".weave", "memory"));
      assert.equal(paths.skillsDir, join(workspace, ".weave", "skills"));
      
      // Runtime state relocates to state root
      assert.equal(paths.sessionsLog, join(stateRoot, ".weave", "sessions.jsonl"));
      assert.equal(paths.observationsLog, join(stateRoot, ".weave", "observations.jsonl"));
      assert.equal(paths.runState, join(stateRoot, ".weave", "run.json"));
      assert.equal(paths.maintenanceHistory, join(stateRoot, ".weave", "self-maintenance-history.jsonl"));
      assert.equal(paths.mapsDir, join(stateRoot, ".weave", "maps"));
      assert.equal(paths.assessmentsDir, join(stateRoot, ".weave", "assessments"));
      assert.equal(paths.recallLog, join(stateRoot, ".weave", "recall.jsonl"));
      
      // Dynamic paths also relocate
      assert.equal(paths.skillHistory("test-skill"), join(stateRoot, ".weave", "skills", "test-skill", "history.jsonl"));
      assert.equal(paths.skillCache("test-skill"), join(stateRoot, ".weave", "skills", "test-skill", ".cache"));
    } finally {
      if (oldEnv !== undefined) {
        process.env.WEAVE_STATE_ROOT = oldEnv;
      } else {
        delete process.env.WEAVE_STATE_ROOT;
      }
    }
  });

  it("explicit state parameter overrides env var", () => {
    const workspace = "/tmp/test-workspace";
    const explicitState = "/tmp/explicit-state";
    const oldEnv = process.env.WEAVE_STATE_ROOT;
    process.env.WEAVE_STATE_ROOT = "/tmp/env-state";
    try {
      const paths = createRuntimePaths(workspace, explicitState);
      assert.equal(paths.state, explicitState);
      assert.equal(paths.observationsLog, join(explicitState, ".weave", "observations.jsonl"));
    } finally {
      if (oldEnv !== undefined) {
        process.env.WEAVE_STATE_ROOT = oldEnv;
      } else {
        delete process.env.WEAVE_STATE_ROOT;
      }
    }
  });

  it("structural guarantee: modules write to state root, not workspace", () => {
    const workspace = mkdtempSync(join(tmpdir(), "weave-workspace-"));
    const stateRoot = mkdtempSync(join(tmpdir(), "weave-state-"));
    const oldEnv = process.env.WEAVE_STATE_ROOT;
    process.env.WEAVE_STATE_ROOT = stateRoot;
    
    try {
      // Create workspace content
      mkdirSync(join(workspace, ".weave"), { recursive: true });
      writeFileSync(join(workspace, ".weave", "kernel.md"), "# Test Kernel");
      
      const paths = createRuntimePaths(workspace);
      
      // Verify workspace content is accessible
      assert.ok(existsSync(paths.kernel));
      
      // Verify state paths point to state root
      assert.ok(paths.observationsLog.startsWith(stateRoot));
      assert.ok(paths.sessionsLog.startsWith(stateRoot));
      assert.ok(paths.runState.startsWith(stateRoot));
      
      // Verify workspace paths point to workspace
      assert.ok(paths.kernel.startsWith(workspace));
      assert.ok(paths.persona.startsWith(workspace));
      assert.ok(paths.memoryDir.startsWith(workspace));
      
      // Verify no state files accidentally created in workspace
      assert.ok(!existsSync(join(workspace, ".weave", "observations.jsonl")));
      assert.ok(!existsSync(join(workspace, ".weave", "sessions.jsonl")));
      assert.ok(!existsSync(join(workspace, ".weave", "run.json")));
    } finally {
      if (oldEnv !== undefined) {
        process.env.WEAVE_STATE_ROOT = oldEnv;
      } else {
        delete process.env.WEAVE_STATE_ROOT;
      }
      rmSync(workspace, { recursive: true, force: true });
      rmSync(stateRoot, { recursive: true, force: true });
    }
  });
});
