import { describe, it, after } from "node:test";
import assert from "node:assert/strict";
import { existsSync, readFileSync, readdirSync } from "fs";
import { join } from "path";
import {
  createTestCwd,
  cleanupTestCwd,
  writeTestConfig,
  writeTestKernel,
  writeTestPersona,
  seedMemoryTree,
  writeTestObservations,
  writeTestSessions,
  writeTestSessionLogs,
  writeTestSkill,
  writeTestSubagentManifest,
  createFullFixture,
  SAMPLE_OBSERVATIONS,
  SAMPLE_SESSIONS,
  SAMPLE_SKILL,
} from "../fixtures.js";

describe("test fixtures", () => {
  describe("individual writers", () => {
    let cwd: string;
    after(() => cleanupTestCwd(cwd));

    it("writeTestConfig creates .weave/config.json", () => {
      cwd = createTestCwd();
      const path = writeTestConfig(cwd);
      assert.ok(existsSync(path));
      const raw = JSON.parse(readFileSync(path, "utf-8"));
      assert.equal(raw.agent_name, "weave");
      assert.equal(raw.version, "0.1.0");
      assert.ok(raw.settings.max_turns > 0);
    });

    it("writeTestConfig accepts overrides", () => {
      const c = createTestCwd();
      const path = writeTestConfig(c, { custom: true });
      const raw = JSON.parse(readFileSync(path, "utf-8"));
      assert.equal(raw.custom, true);
      cleanupTestCwd(c);
    });

    it("writeTestKernel creates .weave/kernel.md", () => {
      cwd = createTestCwd();
      const path = writeTestKernel(cwd);
      assert.ok(existsSync(path));
      const content = readFileSync(path, "utf-8");
      assert.ok(content.includes("# My Rules"));
      assert.ok(content.includes("no emojis"));
    });

    it("writeTestPersona creates .weave/persona.md", () => {
      cwd = createTestCwd();
      const path = writeTestPersona(cwd);
      assert.ok(existsSync(path));
      const content = readFileSync(path, "utf-8");
      assert.ok(content.includes("Weave"));
      assert.ok(content.includes("Don"));
    });
  });

  describe("memory tree", () => {
    let cwd: string;
    after(() => cleanupTestCwd(cwd));

    it("seedMemoryTree creates all 6 domains with one file each", () => {
      cwd = createTestCwd();
      seedMemoryTree(cwd);
      const base = join(cwd, ".weave", "memory");
      for (const domain of ["user", "doctrine", "failures", "knowledge", "projects", "sources"]) {
        const dir = join(base, domain);
        assert.ok(existsSync(dir), `domain dir ${domain} exists`);
        const files = readdirSync(dir);
        assert.ok(files.length >= 1, `domain ${domain} has at least 1 file`);
      }
      assert.ok(existsSync(join(base, "INDEX.md")));
      assert.ok(existsSync(join(base, "SCHEMA.md")));
      assert.ok(existsSync(join(base, "log.md")));
    });

    it("memory files have valid frontmatter", () => {
      cwd = createTestCwd();
      seedMemoryTree(cwd);
      const path = join(cwd, ".weave", "memory", "user", "preferences.md");
      const raw = readFileSync(path, "utf-8");
      assert.ok(raw.startsWith("---"));
      assert.ok(raw.includes("domain: user"));
      assert.ok(raw.includes("branch: preferences"));
      assert.ok(raw.includes("type: memory"));
    });
  });

  describe("observations", () => {
    let cwd: string;
    after(() => cleanupTestCwd(cwd));

    it("writeTestObservations creates .weave/observations.jsonl", () => {
      cwd = createTestCwd();
      const path = writeTestObservations(cwd, SAMPLE_OBSERVATIONS);
      assert.ok(existsSync(path));
      const lines = readFileSync(path, "utf-8").trim().split("\n");
      assert.equal(lines.length, SAMPLE_OBSERVATIONS.length);
      const first = JSON.parse(lines[0]);
      assert.equal(first.type, "correction");
      assert.ok(first.id.startsWith("obs_"));
      assert.ok(first.timestamp);
    });
  });

  describe("sessions", () => {
    let cwd: string;
    after(() => cleanupTestCwd(cwd));

    it("writeTestSessions creates .weave/sessions.jsonl", () => {
      cwd = createTestCwd();
      const path = writeTestSessions(cwd, SAMPLE_SESSIONS);
      assert.ok(existsSync(path));
      const lines = readFileSync(path, "utf-8").trim().split("\n");
      assert.equal(lines.length, SAMPLE_SESSIONS.length);
    });

    it("writeTestSessionLogs creates .weave/sessions/ directory", () => {
      cwd = createTestCwd();
      writeTestSessionLogs(cwd);
      assert.ok(existsSync(join(cwd, ".weave", "sessions")));
    });
  });

  describe("skills", () => {
    let cwd: string;
    after(() => cleanupTestCwd(cwd));

    it("writeTestSkill creates .weave/skills/<name>/SKILL.md", () => {
      cwd = createTestCwd();
      const path = writeTestSkill(cwd, SAMPLE_SKILL);
      assert.ok(existsSync(path));
      const content = readFileSync(path, "utf-8");
      assert.ok(content.includes("name: test-skill"));
      assert.ok(content.includes("description:"));
      assert.ok(content.includes("# Test Skill"));
    });
  });

  describe("subagents", () => {
    let cwd: string;
    after(() => cleanupTestCwd(cwd));

    it("writeTestSubagentManifest creates .weave/subagents/<name>/AGENT.md", () => {
      cwd = createTestCwd();
      const path = writeTestSubagentManifest(cwd, "my-agent");
      assert.ok(existsSync(path));
      const content = readFileSync(path, "utf-8");
      assert.ok(content.includes("Identity"));
      assert.ok(content.includes("Objectives"));
      assert.ok(content.includes("Directives"));
      assert.ok(content.includes("Output Contract"));
    });
  });

  describe("createFullFixture", () => {
    it("creates a complete .weave/ tree", () => {
      const cwd = createFullFixture();
      try {
        assert.ok(existsSync(join(cwd, ".weave", "config.json")));
        assert.ok(existsSync(join(cwd, ".weave", "kernel.md")));
        assert.ok(existsSync(join(cwd, ".weave", "persona.md")));
        assert.ok(existsSync(join(cwd, ".weave", "observations.jsonl")));
        assert.ok(existsSync(join(cwd, ".weave", "sessions.jsonl")));
        assert.ok(existsSync(join(cwd, ".weave", "sessions")));
        assert.ok(existsSync(join(cwd, ".weave", "memory")));
        assert.ok(existsSync(join(cwd, ".weave", "skills")));
        assert.ok(existsSync(join(cwd, ".weave", "subagents")));
      } finally {
        cleanupTestCwd(cwd);
      }
    });

    it("respects memory=false option", () => {
      const cwd = createFullFixture({ memory: false });
      try {
        assert.ok(!existsSync(join(cwd, ".weave", "memory")));
      } finally {
        cleanupTestCwd(cwd);
      }
    });

    it("respects custom observations", () => {
      const cwd = createFullFixture({
        observations: [{ type: "failure", session_id: "s1", summary: "test fail", pattern_key: "f:1", links: [] }],
      });
      try {
        const raw = readFileSync(join(cwd, ".weave", "observations.jsonl"), "utf-8").trim();
        const line = JSON.parse(raw);
        assert.equal(line.summary, "test fail");
      } finally {
        cleanupTestCwd(cwd);
      }
    });
  });
});
