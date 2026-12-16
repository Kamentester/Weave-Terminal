/**
 * Skill fixer: when a skill step fails, generate a prompt for the model
 * to refactor and generalise the failing step.
 *
 * The harness detects the failure and scaffolds the correction prompt.
 * The model rewrites the step to prevent the failure class — not just
 * annotate it. The harness validates and saves.
 */

import { readFileSync, existsSync } from "node:fs";
import type { TraceStep } from "./pattern_detector.js";

export interface SkillFailure {
  skillName: string;
  skillPath: string;
  failedTool: string;
  errorMessage: string;
  failingStep: string;
  stepIndex: number;
}

/**
 * Detect skill failures from the trace and identify the failing step.
 */
export function detectSkillFailures(
  skillName: string,
  skillPath: string,
  traceSteps: string[],
): SkillFailure[] {
  if (!existsSync(skillPath)) return [];

  const mdContent = readFileSync(skillPath, "utf-8");
  const steps = mdContent.match(/^\d+\.\s+(.+)$/gm) ?? [];
  const failures: SkillFailure[] = [];

  for (const raw of traceSteps) {
    const match = raw.match(/^tool:([^:]+):(fail|error)$/);
    if (!match) continue;
    const tool = match[1];

    // Find the step that corresponds to this tool
    const instruction = toolToInstruction(tool);
    if (!instruction) continue;

    const stepIndex = steps.findIndex((s) => s.toLowerCase().includes(instruction.toLowerCase()));
    if (stepIndex === -1) continue;

    // Don't duplicate if already fixed
    if (mdContent.includes(`[Fixed: ${tool}]`)) continue;

    failures.push({
      skillName,
      skillPath,
      failedTool: tool,
      errorMessage: raw,
      failingStep: steps[stepIndex],
      stepIndex,
    });
  }

  return failures;
}

/**
 * Generate a correction prompt for the model to rewrite the failing step.
 * The model refactors and generalises the step to prevent the failure class.
 */
export function generateFixPrompt(failure: SkillFailure): string {
  return `Skill "${failure.skillName}" failed at step ${failure.stepIndex + 1}:

Current step: ${failure.failingStep}
Failure: ${failure.errorMessage}

Rewrite this step to prevent this failure class. Make it more robust:
- Add a precondition or verification before the action
- Break into smaller sub-steps if the step is too broad
- Generalise so the same type of failure won't happen in similar contexts

Respond with ONLY the rewritten step (numbered, same format). No explanation.`;
}

function toolToInstruction(tool: string): string | null {
  const instructions: Record<string, string> = {
    read_file: "Read",
    grep: "Search",
    edit_file: "Apply",
    write_file: "Write",
    bash: "Run",
    web_search: "Search",
    web_fetch: "Fetch",
  };
  return instructions[tool] ?? null;
}
