/**
 * Skill scaffolder: generates .md skill files from detected patterns.
 *
 * Takes a DetectedPattern and produces a .md skill file with numbered
 * steps pulled directly from the trace — concrete, not abstracted.
 *
 * The model's only involvement: one call to generalise the wording
 * slightly ("grep for the failing function" → "search for the relevant code").
 * The harness validates the result before saving.
 */

import { join } from "node:path";
import { appendFileSync, existsSync, mkdirSync, writeFileSync } from "node:fs";
import type { DetectedPattern } from "./pattern_detector.js";
import { SCAFFOLD_MD_ONLY_GATES } from "./skill_gates.js";
import { createRuntimePaths } from "./runtime_paths.js";

export interface ScaffoldedSkill {
  name: string;
  path: string; // .md file path
  content: string; // full .md file content
  trigger: string;
  saved: boolean;
}

/** Generate a .md skill from a detected pattern. */
export function scaffoldSkill(
  pattern: DetectedPattern,
  cwd: string,
  skillName?: string,
): ScaffoldedSkill {
  const name = skillName ?? generateName(pattern);
  const steps = generateSteps(pattern);
  const content = formatSkillMd(name, pattern, steps);
  const paths = createRuntimePaths(cwd);
  const skillDir = join(paths.skillsDir, name);
  const mdPath = join(skillDir, `${name}.md`);

  return {
    name,
    path: mdPath,
    content,
    trigger: pattern.trigger,
    saved: false,
  };
}

/** Validate a scaffolded skill before saving. */
export function validateScaffold(skill: ScaffoldedSkill): string[] {
  const errors: string[] = [];
  if (!skill.name || skill.name.length < 3) {
    errors.push("name must be at least 3 characters");
  }
  if (!skill.trigger || skill.trigger.length < 3) {
    errors.push("trigger must be at least 3 characters");
  }
  if (skill.content.length > 4000) {
    errors.push("content exceeds 4000 char budget");
  }
  if (skill.content.length < 50) {
    errors.push("content too short — pattern may not be meaningful");
  }
  // Unit structure: every step must parse as a when/do/in/expect unit.
  const parsed = parseSkillBody(skill.content);
  if (parsed.units.length === 0) {
    errors.push("no atomic units — steps must be written as when/do/in/expect");
  }
  for (const m of parsed.malformed) {
    errors.push(`malformed step: ${m.slice(0, 80)}`);
  }
  return errors;
}

/** Save a scaffolded skill to disk. Returns true on success. */
export function saveScaffold(skill: ScaffoldedSkill, cwd: string): boolean {
  const errors = validateScaffold(skill);
  if (errors.length > 0) return false;

  // Don't overwrite existing skills
  if (existsSync(skill.path)) return false;

  const dir = skill.path.substring(0, skill.path.lastIndexOf("/"));
  if (!existsSync(dir)) mkdirSync(dir, { recursive: true });
  writeFileSync(skill.path, skill.content, "utf-8");
  // Write a source-create history event so readInstalledSkillCandidate can
  // build a candidate for maintenance and promotion. Without this, the skill
  // is permanently stuck — promotion throws maintenance-source-trace-unavailable.
  const historyPath = createRuntimePaths(cwd).skillHistory(skill.name);
  appendFileSync(historyPath, JSON.stringify({
    type: "source-create", success: true, sessionId: "",
    timestamp: new Date().toISOString(),
  }) + "\n", "utf-8");
  skill.saved = true;
  return true;
}

/** Generate a skill name from the pattern type. */
function generateName(pattern: DetectedPattern): string {
  const names: Record<DetectedPattern["type"], string> = {
    "fix-test-cycle": "fix-test-cycle",
    "search-fix": "search-and-fix",
    "failure-recovery": "failure-recovery",
    "read-then-act": "read-and-edit",
  };
  return names[pattern.type] ?? "detected-pattern";
}

import { parseSkillBody } from "./skill_units.js";

/** Generate atomic units from the pattern's trace.
 *  Each trace step maps to a when/do/in/expect unit; the pattern type
 *  supplies the framing condition, the trace supplies the actions. */
function generateSteps(pattern: DetectedPattern): string[] {
  const units: string[] = [];
  const seen = new Set<string>();

  const CONDITION: Record<DetectedPattern["type"], string> = {
    "fix-test-cycle": "a test fails or an error is reported",
    "search-fix": "the relevant code must be found before changing it",
    "failure-recovery": "an operation fails",
    "read-then-act": "a change to an existing file is requested",
  };
  const condition = CONDITION[pattern.type] ?? "the pattern applies";
  let first = true;

  for (const traceStep of pattern.steps) {
    const instruction = toolToInstruction(traceStep.tool, pattern.type);
    if (instruction && !seen.has(instruction.action)) {
      seen.add(instruction.action);
      units.push(
        `when ${first ? condition : "the previous step completed"}\n` +
        `do ${instruction.action}\n` +
        `in ${instruction.context}\n` +
        `expect ${instruction.outcome}`,
      );
      first = false;
    }
  }

  // Pattern-specific closing unit
  switch (pattern.type) {
    case "fix-test-cycle":
      units.push(
        `when the test still fails with the same error\n` +
        `do revert the last fix and try a different one\n` +
        `in the same file, one fix at a time\n` +
        `expect each attempt leaves the tree compilable`,
      );
      break;
    case "failure-recovery":
      units.push(
        `when the failure cause is fixed\n` +
        `do retry the original operation\n` +
        `in the same invocation as before\n` +
        `expect it succeeds or fails differently`,
      );
      break;
  }

  return units;
}

/** Map a tool name to an atomic action with context and outcome. */
function toolToInstruction(tool: string, patternType: DetectedPattern["type"]): { action: string; context: string; outcome: string } | null {
  const instructions: Record<string, { action: string; context: string; outcome: string }> = {
    read_file: { action: "read the relevant file", context: "full, not a guessed region", outcome: "the current content and any conflicting sections named" },
    grep: { action: "search for the relevant code", context: "the narrowest scope that contains it", outcome: "the matching file and line named" },
    edit_file: { action: "apply the fix", context: "the affected region only", outcome: "the diff shows only the intended change" },
    write_file: { action: "write the changes", context: "the owning file", outcome: "the file parses and matches the intent" },
    bash: { action: "run the test", context: "the same invocation as before", outcome: "the test passes, or the new error differs from the old one" },
    web_search: { action: "search for information about the error", context: "the exact error message first", outcome: "a matching known issue or doc found" },
    web_fetch: { action: "fetch the relevant documentation", context: "the authoritative source", outcome: "the relevant section quoted" },
  };
  return instructions[tool] ?? null;
}

/** Format the complete .md skill file. */
function formatSkillMd(
  name: string,
  pattern: DetectedPattern,
  steps: string[],
): string {
  const stepText = steps.join("\n\n");

  return `---
name: ${name}
description: ${pattern.description}
trigger: "${pattern.trigger}"
fast_path: "Run the steps"
gates: [${SCAFFOLD_MD_ONLY_GATES.map((g) => JSON.stringify(g)).join(", ")}]
tier: scaffold
---

# ${name.replace(/-/g, " ").replace(/\b\w/g, (c) => c.toUpperCase())}

${pattern.description}

${stepText}
`;
}