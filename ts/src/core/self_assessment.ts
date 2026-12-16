/**
 * Self-assessment output contract.
 *
 * When Weave inspects and diagnoses its own harness, the output must be
 * actionable: a fixed contract that separates demonstrated failures from
 * hypotheses, names an owner and smallest fix for each, and records
 * verification commands. Scoring is secondary to demonstrated failures.
 *
 * The assessment is recorded as a session artefact under .weave/assessments/
 * for handoff to Eigen. It is never promoted to a durable skill or doctrine
 * until the corresponding fix passes and the learning has provenance.
 */
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createRuntimePaths } from "./runtime_paths.js";

export interface AssessmentFailure {
  /** What was demonstrated to fail, with reproduction steps. */
  description: string;
  /** Evidence paths: test files, logs, source locations. */
  evidence: string[];
  /** Who owns the fix: "eigen", "weave", "provider", etc. */
  owner: string;
  /** The smallest change that resolves the failure. */
  smallestFix: string;
  /** Commands that verify the fix. */
  verification: string[];
}

export interface AssessmentHypothesis {
  /** What is suspected but not yet demonstrated. */
  description: string;
  /** What would confirm or refute it. */
  howToVerify: string;
}

export interface SelfAssessment {
  /** Architecture quality, 0–10. Secondary to demonstrated failures. */
  architectureScore: number;
  /** Runtime/reliability quality, 0–10. Secondary to demonstrated failures. */
  runtimeScore: number;
  /** Demonstrated failures with evidence, owner, fix, verification. */
  confirmedFailures: AssessmentFailure[];
  /** Suspected issues not yet demonstrated. */
  hypotheses: AssessmentHypothesis[];
  /** Evidence paths for the overall assessment. */
  evidencePaths: string[];
  /** Always false: Weave may not modify its own source. */
  sourceChangesMade: false;
}

export function formatSelfAssessment(a: SelfAssessment): string {
  const lines: string[] = [];
  lines.push("# Self-Assessment");
  lines.push("");
  lines.push(`Architecture: ${a.architectureScore}/10`);
  lines.push(`Runtime/reliability: ${a.runtimeScore}/10`);
  lines.push("");
  lines.push("No source changes made.");
  lines.push("");

  lines.push("## Confirmed Failures");
  lines.push("");
  if (a.confirmedFailures.length > 0) {
    for (const f of a.confirmedFailures) {
      lines.push(`### ${f.description}`);
      lines.push("");
      lines.push(`Evidence: ${f.evidence.join(", ")}`);
      lines.push(`Owner: ${f.owner}`);
      lines.push(`Smallest fix: ${f.smallestFix}`);
      lines.push(`Verification: ${f.verification.join("; ")}`);
      lines.push("");
    }
  } else {
    lines.push("None.");
    lines.push("");
  }

  if (a.hypotheses.length > 0) {
    lines.push("## Hypotheses");
    lines.push("");
    for (const h of a.hypotheses) {
      lines.push(`- ${h.description} — verify: ${h.howToVerify}`);
    }
    lines.push("");
  }

  if (a.evidencePaths.length > 0) {
    lines.push("## Evidence Paths");
    lines.push("");
    for (const p of a.evidencePaths) {
      lines.push(`- ${p}`);
    }
    lines.push("");
  }

  return lines.join("\n");
}

/** Save the assessment as a session artefact. Returns the file path. */
export function saveSelfAssessment(cwd: string, assessment: SelfAssessment): string {
  const dir = createRuntimePaths(cwd).assessmentsDir;
  if (!existsSync(dir)) mkdirSync(dir, { recursive: true });
  const timestamp = new Date().toISOString().replace(/[:.]/g, "-");
  const filename = `assessment-${timestamp}.md`;
  const path = join(dir, filename);
  writeFileSync(path, formatSelfAssessment(assessment), "utf-8");
  return path;
}
