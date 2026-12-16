/**
 * Deterministic directive judge — scores directive text on five dimensions.
 *
 * Ported from the improve-directives judge.py (stdlib only). No LLM calls, no
 * external deps. The harness gives the model a quality signal it can't produce
 * itself: the model generates candidate text, the judge scores it, the model
 * picks the higher-scoring version. This is the deterministic judgement layer
 * replacing the model's self-assessment — critical for a 20B target that can't
 * reliably judge its own output.
 *
 * Five dimensions (kitten-cost is dominant — produces the largest score deltas
 * per token):
 *   1. Specificity (weight 25): concrete actions + boundaries vs abstract hedging
 *   2. Activation (weight 2.5): first-person, conditionals, questions vs passive/hedge
 *   3. Alignment (weight 3): agency + discipline + precision + minimal vocabulary
 *   4. Kitten cost (weight 4): stakes words near trigger words + co-occurrence bonus
 *   5. Token efficiency (weight -0.08/word): mild penalty for word count
 */

import { readFileSync, existsSync } from "fs";
import { join } from "path";
import { createRuntimePaths } from "./runtime_paths.js";

// ── Lexicon ────────────────────────────────────────────────────────────────────

const CONCRETE_ACTIONS = new Set([
  "act","write","delete","commit","search","read","grep","trace","check","verify",
  "assert","test","skip","remove","add","name","retract","own","decide","execute",
  "run","stop","split","merge","pick","rank","score","assemble","revise","inspect",
  "flag","reject","accept","restate","reframe","dissolve","delegate","checkpoint",
  "strip","cut","kill","waste","cost","block","gate","enforce","capture","inject",
  // servant-leadership vocabulary
  "serve","complement","multiply","correct","learn","compound","persist",
  "weave","shine","hinder","help","teach","mentor","guide","grow",
]);

const CONCRETE_BOUNDARIES = new Set([
  "one","two","three","first","second","only","never","always","before",
  "after","unless","if","when","max","min","cap","exact","specific","concrete",
  "deterministic","irreversible","data-destroying","smallest","shortest","fewest",
  "per","each","all","none","zero",
]);

const ABSTRACT = new Set([
  "consider","appropriate","relevant","generally","typically","usually","might",
  "perhaps","maybe","possibly","could","seems","appears","often","sometimes",
  "largely","broadly","somewhat","relatively","fairly","quite","rather","tend",
  "various","certain","roughly","approximately","effectively","essentially",
]);

const FIRST_PERSON = new Set(["i","me","my","mine","myself"]);
const CONDITIONALS = new Set(["if","when","unless","before","after","only","once","until"]);

const HEDGING = new Set([
  "maybe","perhaps","might","could","possibly","consider","seems","appears",
  "often","sometimes","somewhat","relatively","fairly","quite","rather",
]);

const AGENCY = new Set([
  "act","own","decide","execute","direct","drive","claim","retract","name","catch",
  "serve","complement","multiply","correct","learn","compound","help",
]);
const DISCIPLINE = new Set(["verify","check","assert","confirm","trace","grep","test","inspect","flag","score"]);
const PRECISION = new Set(["exact","specific","concrete","deterministic","precise","one","only","never","always","smallest","shortest"]);
const MINIMAL = new Set(["smallest","fewest","minimum","delete","remove","skip","never","dissolve","shortest","strip","cut","waste"]);

const KITTEN_STAKES = new Set([
  "kill","kills","killed","kittens","harm","hurt","damage","waste","wastes","wasted",
  "wasting","cost","costs","price","pay","stake","stakes","consequence",
  "consequences","dangerous","risky","destroys","destroyed","lose","loss",
  "dead","death",
  // servant-leadership failure costs
  "hinder","hindered","hindering","dependent","depend","fail","fails","failed",
  "failing","wrong","wrongness",
]);

const KITTEN_TRIGGERS = new Set([
  "tokens","overthinking","slop","padding","preamble","boilerplate","bloat",
  "redundant","repeat","repetition","unnecessary","speculative","unrequested","panic",
  // servant-leadership failure modes
  "petulance","servant-drift","disorientation","subservience","drift",
  "deferring","deferral","menu","menus","ego","self-serving",
]);

// ── Scoring ────────────────────────────────────────────────────────────────────

export interface ScoreResult {
  total: number;
  words: number;
  specificity: number;
  activation: number;
  alignment: number;
  kitten: number;
  concrete: number;
  abstract: number;
  passive: number;
  hedging: number;
  questions: number;
  first_person: number;
  stakes_words: number;
  trigger_words: number;
}

function stripPunct(w: string): string {
  return w.toLowerCase().replace(/^[.,;:!?()[\]"']+|[.,;:!?()[\]"']+$/g, "");
}

export function score(text: string): ScoreResult {
  const words = text.split(/\s+/).filter(Boolean);
  const wc = words.length;
  if (wc === 0) {
    return {
      total: 0, words: 0, specificity: 0, activation: 0, alignment: 0,
      kitten: 0, concrete: 0, abstract: 0, passive: 0, hedging: 0,
      questions: 0, first_person: 0, stakes_words: 0, trigger_words: 0,
    };
  }

  const sw = words.map(stripPunct);

  // Specificity
  const concrete = sw.filter((w) => CONCRETE_ACTIONS.has(w) || CONCRETE_BOUNDARIES.has(w)).length;
  const abstract = sw.filter((w) => ABSTRACT.has(w)).length;
  const specificity = (concrete - abstract) / wc;

  // Activation
  const fp = sw.filter((w) => FIRST_PERSON.has(w)).length;
  const cond = sw.filter((w) => CONDITIONALS.has(w)).length;
  const hedge = sw.filter((w) => HEDGING.has(w)).length;
  const passive = (text.match(/\b(?:is|was|been|are|were|be)\s+\w+ed\b/gi) || []).length;
  const questions = (text.match(/\?/g) || []).length;
  const metaQuestions = (text.match(/\b(?:can|should|does|is|am)\b.*\?/gi) || []).length;
  const activation = fp * 2 + cond * 2 + questions * 1.5 + metaQuestions * 1 - passive * 3 - hedge * 3;

  // Alignment
  const alignment = sw.filter(
    (w) => AGENCY.has(w) || DISCIPLINE.has(w) || PRECISION.has(w) || MINIMAL.has(w)
  ).length;

  // Kitten cost
  const stakesCount = sw.filter((w) => KITTEN_STAKES.has(w)).length;
  const triggerCount = sw.filter((w) => KITTEN_TRIGGERS.has(w)).length;
  let kitten = stakesCount * 2 + triggerCount * 1;
  if (stakesCount > 0 && triggerCount > 0) {
    kitten += 3; // co-occurrence bonus
  }

  // Token penalty
  const tokenPenalty = wc * 0.08;

  // Weighted total (kitten cost is dominant)
  const total =
    specificity * 25 + activation * 2.5 + alignment * 3 + kitten * 4 - tokenPenalty;

  return {
    total: Math.round(total * 100) / 100,
    words: wc,
    specificity: Math.round(specificity * 1000) / 1000,
    activation,
    alignment,
    kitten,
    concrete,
    abstract,
    passive,
    hedging: hedge,
    questions,
    first_person: fp,
    stakes_words: stakesCount,
    trigger_words: triggerCount,
  };
}

export function formatScore(s: ScoreResult, label?: string): string {
  const lines: string[] = [
    `Score: ${s.total} | words=${s.words} | kitten=${s.kitten} | spec=${s.specificity} | act=${s.activation} | align=${s.alignment}`,
  ];
  if (s.stakes_words || s.trigger_words) {
    lines.push(`  stakes=${s.stakes_words} triggers=${s.trigger_words}`);
  }
  if (s.passive) lines.push(`  passive=${s.passive}`);
  if (s.hedging) lines.push(`  hedging=${s.hedging}`);
  if (label) lines[0] = `[${label}] ${lines[0]}`;
  return lines.join("\n");
}

// ── Directive file discovery ──────────────────────────────────────────────────

export interface DirectiveFile {
  path: string;
  label: string;
  score: ScoreResult;
}

/**
 * Find scorable prose directives. Executable skills are code and are reviewed
 * by tests and type checking, not by this prose scorer.
 */
export function findDirectiveFiles(cwd: string): DirectiveFile[] {
  const files: DirectiveFile[] = [];
  const paths = createRuntimePaths(cwd);

  // kernel.md and persona.md
  const targets = [
    { path: paths.kernel, name: "kernel.md", label: "kernel" },
    { path: paths.persona, name: "persona.md", label: "persona" },
  ];

  for (const target of targets) {
    if (existsSync(target.path)) {
      const text = readFileSync(target.path, "utf-8");
      files.push({ path: `.weave/${target.name}`, label: target.label, score: score(text) });
    }
  }


  return files;
}

/**
 * Score a directive file by its `##` sections, so the user can see which
 * sections are weak and which are strong. Returns an array of section scores.
 */
export function scoreBySection(filePath: string): Array<{ heading: string; score: ScoreResult }> {
  if (!existsSync(filePath)) return [];
  const text = readFileSync(filePath, "utf-8");

  // Split by ## headings (keep the heading with its content)
  const sections: Array<{ heading: string; body: string }> = [];
  const lines = text.split("\n");
  let currentHeading = "(preamble)";
  let currentBody: string[] = [];

  for (const line of lines) {
    if (line.startsWith("## ")) {
      if (currentBody.length > 0) {
        sections.push({ heading: currentHeading, body: currentBody.join("\n") });
      }
      currentHeading = line.replace(/^##\s+/, "").trim();
      currentBody = [];
    } else {
      currentBody.push(line);
    }
  }
  if (currentBody.length > 0) {
    sections.push({ heading: currentHeading, body: currentBody.join("\n") });
  }

  return sections.map((s) => ({
    heading: s.heading,
    score: score(s.body),
  }));
}

/**
 * Score a directive file by individual lines — matching how kernel.md and
 * persona.md are actually injected by the overlay router (line-level chunking).
 * Each non-empty line under a `##` heading is scored independently, so the
 * user can see which specific rules are strong and which are weak.
 */
export function scoreByLine(filePath: string): Array<{ heading: string; line: string; score: ScoreResult }> {
  if (!existsSync(filePath)) return [];
  const text = readFileSync(filePath, "utf-8");
  // Strip frontmatter if present
  const stripped = text.replace(/^---\n[\s\S]*?\n---\n?/, "");

  const results: Array<{ heading: string; line: string; score: ScoreResult }> = [];
  let currentHeading = "";

  for (const line of stripped.split("\n")) {
    const m = line.match(/^#{1,2}\s+(.+)$/);
    if (m) {
      currentHeading = m[1].trim();
      continue;
    }
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("<!--") || trimmed.startsWith("---")) continue;
    if (/^[-*]\s*$/.test(trimmed)) continue;

    results.push({
      heading: currentHeading || "(preamble)",
      line: trimmed,
      score: score(trimmed),
    });
  }

  return results;
}