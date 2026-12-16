import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, existsSync } from "node:fs";
import { createTestCwd, cleanupTestCwd } from "../fixtures.js";
import {
  formatSelfAssessment,
  saveSelfAssessment,
  type SelfAssessment,
} from "../../src/core/self_assessment.js";

const SAMPLE: SelfAssessment = {
  architectureScore: 8,
  runtimeScore: 4,
  confirmedFailures: [
    {
      description: "Malformed streamed tool arguments fail the contract",
      evidence: ["test/core/loop_malformed_args.test.ts", "ts/src/core/loop.ts:885"],
      owner: "eigen",
      smallestFix: "Sanitise historical args via parseToolCallArgs before request build",
      verification: ["node --import tsx --test test/core/loop_malformed_args.test.ts"],
    },
  ],
  hypotheses: [
    {
      description: "GLM endpoint wrappers may not complete native tool protocol",
      howToVerify: "Run against a live GLM endpoint and observe tool_call events",
    },
  ],
  evidencePaths: [".weave/sessions/2026-08-01T13-34-38Z-session.jsonl"],
  sourceChangesMade: false,
};

describe("self-assessment output contract", () => {
  it("renders all required fields in structured markdown", () => {
    const output = formatSelfAssessment(SAMPLE);
    assert.ok(output.includes("Architecture: 8/10"), "architecture score");
    assert.ok(output.includes("Runtime/reliability: 4/10"), "runtime score");
    assert.ok(output.includes("No source changes made."), "explicit no-source-changes statement");
    assert.ok(output.includes("Malformed streamed tool arguments"), "failure description");
    assert.ok(output.includes("loop_malformed_args.test.ts"), "failure evidence");
    assert.ok(output.includes("Owner: eigen"), "failure owner");
    assert.ok(output.includes("Smallest fix:"), "smallest fix");
    assert.ok(output.includes("Verification:"), "verification commands");
    assert.ok(output.includes("GLM endpoint wrappers"), "hypothesis");
    assert.ok(output.includes("2026-08-01T13-34-38Z"), "evidence paths");
  });

  it("saves to .weave/assessments/ as a session artefact", () => {
    const cwd = createTestCwd("assessment-");
    try {
      const path = saveSelfAssessment(cwd, SAMPLE);
      assert.ok(existsSync(path), "assessment file must exist");
      assert.ok(path.includes(".weave/assessments/"), "must be under .weave/assessments/");
      const content = readFileSync(path, "utf-8");
      assert.ok(content.includes("No source changes made."), "saved content includes contract");
    } finally {
      cleanupTestCwd(cwd);
    }
  });

  it("handles empty failures and hypotheses gracefully", () => {
    const empty: SelfAssessment = {
      architectureScore: 10,
      runtimeScore: 10,
      confirmedFailures: [],
      hypotheses: [],
      evidencePaths: [],
      sourceChangesMade: false,
    };
    const output = formatSelfAssessment(empty);
    assert.ok(output.includes("None."), "empty failures renders None");
    assert.ok(!output.includes("## Hypotheses"), "no hypotheses section when empty");
  });
});
