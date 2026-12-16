import { existsSync } from "fs";
import { analyseStructure, type StructuralSignal } from "./structural.js";
import { searchMemory, type MemoryHit } from "./memory.js";
import { getSkills, type Skill } from "./skills.js";

/**
 * Skill Router — classifies prompts and routes over the substrate.
 *
 * Pipeline (internal): classify -> routeMemory -> decideExecution -> buildNudges
 * Public façade: decideRoute() returns a RouteDecision.
 *
 * The router does NOT execute skills. It only suggests.
 * The model reads the Fast Path and decides whether to activate.
 */

// ── Types ────────────────────────────────────────────────────────────────────

export interface RouteDecision {
  semantic: ClassifiedSkill[];
  structural: StructuralSignal;
  memory_hits: MemoryHit[];
  doctrine: string[];
  execution: "inline" | "delegate" | "read-only" | "verify-only";
  warnings: string[];
  nudges: ContextNudge[];
}

export interface ContextNudge {
  file: string;
  reason: string;
  score: number;
  instruction: string;
}

export interface ClassifiedSkill {
  name: string;
  confidence: number;
  fast_path: string;
  source: "builtin" | "custom";
}

export interface ClassificationResult {
  skills: ClassifiedSkill[];
  structural: StructuralSignal;
  warning?: string;
}

// ── Built-in skill triggers ──────────────────────────────────────────────────

interface BuiltInSkill {
  name: string;
  trigger: RegExp;
  fast_path: string;
}

const BUILTINS: BuiltInSkill[] = [
  {
    name: "refactor",
    trigger: /\b(refactor|reorganise|restructure|clean up|tidy|rename.*file|move.*function)\b/i,
    fast_path: "Identify the target. Read before editing. Smallest diff that achieves the goal. Verify tests pass after.",
  },
  {
    name: "debug",
    trigger: /\b(bug|error|fix|broken|crash|fail|issue|exception|stack trace|not working)\b/i,
    fast_path: "Reproduce first. Read the error. Grep for the failing path. Minimal fix at root cause, not symptom.",
  },
  {
    name: "verify",
    trigger: /\b(test|spec|assert|verify|check|validate|pass|fail|coverage)\b/i,
    fast_path: "Run existing tests first. If none, write the smallest test that proves the claim. Exit code 0 means pass.",
  },
  {
    name: "explain",
    trigger: /\b(explain|what does|how does|why does|describe|walk me through|ELI5)\b/i,
    fast_path: "Read the code. Explain what it does, not what it's called. One paragraph unless complexity demands more.",
  },
  {
    name: "search",
    trigger: /\b(search|find|locate|grep|where is|which files|who calls)\b/i,
    fast_path: "Local before remote. Narrow read before broad search. Stop when evidence answers the question.",
  },
  {
    name: "review",
    trigger: /\b(review|audit|check quality|improve|smell|anti-pattern|code review)\b/i,
    fast_path: "Read the code. Name specific issues. Suggest fixes, not opinions. Prioritise by impact.",
  },
  {
    name: "document",
    trigger: /\b(document|readme|doc|comment|javadoc|jsdoc|docstring)\b/i,
    fast_path: "Read the code. Document what it does, not what it's called. Keep it under 10 lines per function.",
  },
  {
    name: "deploy",
    trigger: /\b(deploy|ship|release|publish|build|ci|cd|pipeline)\b/i,
    fast_path: "Check build passes. Check tests pass. Check no uncommitted changes. Then deploy.",
  },
  {
    name: "frame",
    trigger: /\b(frame|reframe|problem|constraint|zeroth law|restat)\b/i,
    fast_path: "Restate the problem so the solution shrinks. Name the core constraint. Derive what must persist.",
  },
  {
    name: "compound",
    trigger: /\b(learn|remember|capture|extract|skill|observe|pattern)\b/i,
    fast_path: "Name the learning. Check if already captured. Write to observations. If pattern repeats 3x, create skill.",
  },
];

// ── Pipeline: classify ───────────────────────────────────────────────────────

/**
 * Load custom skills from the markdown-based skill system.
 */
function loadCustomSkills(cwd: string = process.cwd()): Array<{ name: string; trigger: string; fast_path: string }> {
  return getSkills(cwd).map((s) => ({
    name: s.name,
    trigger: s.trigger,
    fast_path: s.fast_path,
  }));
}

/**
 * Stage 1: Classify — semantic (skill matching) x structural (execution shape).
 */
export function classify(prompt: string, cwd: string = process.cwd()): ClassificationResult {
  const matches: ClassifiedSkill[] = [];
  const structural = analyseStructure(prompt);

  for (const builtin of BUILTINS) {
    if (builtin.trigger.test(prompt)) {
      matches.push({
        name: builtin.name,
        confidence: 0.85,
        fast_path: builtin.fast_path,
        source: "builtin",
      });
    }
  }

  const customSkills = loadCustomSkills(cwd);
  for (const skill of customSkills) {
    if (skill.trigger) {
      try {
        if (new RegExp(skill.trigger, "i").test(prompt)) {
          matches.push({
            name: skill.name,
            confidence: 0.9,
            fast_path: skill.fast_path,
            source: "custom",
          });
        }
      } catch {
        // Invalid regex, skip
      }
    }
  }

  const seen = new Set<string>();
  const skills = matches
    .filter((m) => {
      if (seen.has(m.name)) return false;
      seen.add(m.name);
      return true;
    })
    .sort((a, b) => b.confidence - a.confidence);

  let warning: string | undefined;
  if (skills.length > 0 && structural.shape === "inline-simple") {
    const highRisk = skills.some((s) => ["debug", "deploy", "compound"].includes(s.name));
    if (highRisk) {
      warning = `Semantic suggests high-risk skill but structural says inline-simple. Verify scope.`;
    }
  }

  return { skills, structural, warning };
}

// ── Pipeline: routeMemory ────────────────────────────────────────────────────

/**
 * Stage 2: Route memory — search the memory substrate for relevant entries.
 */
function routeMemory(cwd: string, prompt: string): MemoryHit[] {
  if (!cwd) return [];
  return searchMemory(cwd, prompt).slice(0, 5);
}

// ── Pipeline: decideExecution ────────────────────────────────────────────────

/**
 * Stage 3: Decide execution mode from structural and semantic signals.
 */
function decideExecution(
  structural: StructuralSignal,
  semantic: ClassifiedSkill[]
): "inline" | "delegate" | "read-only" | "verify-only" {
  // Read-only tasks
  if (structural.shape === "read-only") return "read-only";

  // Broad/risky scope → delegate
  if (structural.shape === "subagent" || structural.risky_scope) return "delegate";

  // Verify skills → verify-only
  if (semantic.some((s) => s.name === "verify")) return "verify-only";

  // Everything else → inline
  return "inline";
}

// ── Pipeline: buildNudges ────────────────────────────────────────────────────

/**
 * Stage 4: Build nudges — compact file pointers with reasons.
 */
function buildNudges(
  semantic: ClassifiedSkill[],
  memoryHits: MemoryHit[],
  doctrine: string[]
): ContextNudge[] {
  const nudges: ContextNudge[] = [];

  // Memory hits as nudges
  for (const hit of memoryHits) {
    nudges.push({
      file: hit.path,
      reason: `Memory match: ${hit.branch} (${hit.domain})`,
      score: hit.score,
      instruction: `Read .weave/memory/${hit.path} if acting on ${hit.domain} knowledge.`,
    });
  }

  // Doctrine nudges
  for (const doc of doctrine) {
    nudges.push({
      file: doc,
      reason: "Active doctrine",
      score: 0.8,
      instruction: `Read ${doc} before proceeding.`,
    });
  }

  return nudges.sort((a, b) => b.score - a.score).slice(0, 8);
}

// ── Pipeline: detectDisagreement ─────────────────────────────────────────────

/**
 * Surface semantic/structural disagreement as warnings.
 */
function detectDisagreement(
  semantic: ClassifiedSkill[],
  structural: StructuralSignal
): string[] {
  const warnings: string[] = [];

  if (structural.shape === "inline-simple") {
    const highRisk = semantic.some((s) =>
      ["debug", "deploy", "compound"].includes(s.name)
    );
    if (highRisk) {
      warnings.push(
        "Semantic suggests high-risk skill but structural says inline-simple. Verify scope."
      );
    }
  }

  if (structural.shape === "subagent" && !structural.broad_scope) {
    if (semantic.every((s) => s.name === "explain" || s.name === "search")) {
      warnings.push(
        "Structural suggests subagent but task is read-only. Consider inline execution."
      );
    }
  }

  return warnings;
}

// ── Public façade ────────────────────────────────────────────────────────────

/**
 * Full routing pipeline. Returns a RouteDecision with all signals.
 */
export function decideRoute(prompt: string, cwd: string = ""): RouteDecision {
  const { skills, structural } = classify(prompt, cwd || process.cwd());
  const memory_hits = routeMemory(cwd, prompt);
  const execution = decideExecution(structural, skills);
  const warnings = detectDisagreement(skills, structural);
  const nudges = buildNudges(skills, memory_hits, []);

  return {
    semantic: skills,
    structural,
    memory_hits,
    doctrine: [],
    execution,
    warnings,
    nudges,
  };
}

/**
 * Get the best single match for a prompt.
 */
export function bestMatch(
  prompt: string,
  threshold = 0.7
): ClassifiedSkill | null {
  const result = classify(prompt);
  const { skills } = result;
  return skills.length > 0 && skills[0].confidence >= threshold
    ? skills[0]
    : null;
}

// ── Display ──────────────────────────────────────────────────────────────────

/**
 * Format classification results for display.
 */
export function formatClassification(result: ClassificationResult): string {
  const { skills, structural, warning } = result;

  const lines: string[] = [];
  lines.push(`Structural: ${structural.compact}`);

  if (skills.length === 0) {
    lines.push("No matching skills.");
  } else {
    lines.push("Matching skills:");
    for (const m of skills) {
      const src = m.source === "builtin" ? "" : " [custom]";
      lines.push(
        `  ${m.name}${src} (${Math.round(m.confidence * 100)}%) — ${m.fast_path.slice(0, 80)}`
      );
    }
  }

  if (warning) {
    lines.push(`\nWarning: ${warning}`);
  }

  return lines.join("\n");
}

/**
 * Compact nudge for ephemeral injection into the agent loop. Skills (fast
 * paths) + warnings + non-trivial execution shape. Memory hits are omitted:
 * overlay_router already injects memory, so including them here would
 * duplicate. Returns "" when there is nothing to nudge on.
 */
export function formatRouteNudge(decision: RouteDecision): string {
  const lines: string[] = [];

  if (decision.semantic.length > 0) {
    lines.push("[Skill router]");
    for (const s of decision.semantic) {
      lines.push(`${s.name} (${Math.round(s.confidence * 100)}%): ${s.fast_path}`);
    }
  }

  if (decision.warnings.length > 0) {
    if (lines.length) lines.push("");
    lines.push("[Route warnings]");
    for (const w of decision.warnings) lines.push(`- ${w}`);
  }

  if (decision.execution !== "inline") {
    if (lines.length) lines.push("");
    lines.push(`[Execution shape: ${decision.execution}]`);
  }

  return lines.join("\n");
}

/**
 * Format a RouteDecision for display.
 */
export function formatRouteDecision(decision: RouteDecision): string {
  const lines: string[] = [];

  lines.push(formatClassification({
    skills: decision.semantic,
    structural: decision.structural,
    warning: decision.warnings[0],
  }));

  lines.push(`\nExecution: ${decision.execution}`);

  if (decision.memory_hits.length > 0) {
    lines.push(`\nMemory matches:`);
    for (const hit of decision.memory_hits) {
      lines.push(`  ${hit.path} [${hit.domain}] — ${hit.snippet.slice(0, 60)}`);
    }
  }

  if (decision.nudges.length > 0) {
    lines.push(`\nContext nudges:`);
    for (const nudge of decision.nudges) {
      lines.push(`  ${nudge.file}: ${nudge.reason}`);
    }
  }

  if (decision.warnings.length > 1) {
    lines.push(`\nWarnings:`);
    for (const w of decision.warnings.slice(1)) {
      lines.push(`  ${w}`);
    }
  }

  return lines.join("\n");
}
