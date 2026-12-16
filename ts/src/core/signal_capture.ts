/**
 * Signal-based learning capture.
 *
 * Scans the user's text for high-signal markers and returns typed observations
 * using the user's own words as the summary. No model call, no model decision.
 *
 * The harness is the judgement layer for small models: it detects the signal,
 * records the observation, and the 2+ promotion threshold filters noise. The
 * model never has to decide "should I record this" — that decision is moved
 * here, deterministically.
 *
 * Markers are deliberately conservative. False positives in memory are worse
 * than misses for a small-model target: the model can't tell the difference
 * and will act on garbage. Single-hit noise sits harmlessly in the ledger and
 * never reaches the profile (promotion requires 2+ hits).
 */

import type { ObservationType } from "./observations.js";

type SignalType = ObservationType | "rule" | "identity";

export interface DetectedSignal {
  type: SignalType;
  summary: string;
}

// ── Markers ──────────────────────────────────────────────────────────────────

/**
 * Correction markers — the user tells me I did something wrong or should do
 * it differently. High signal, low false-positive rate.
 */
const CORRECTION_MARKERS: RegExp[] = [
  /\bno[,.]?\s+don't\b/i,
  /\bstop doing\b/i,
  /\bnot that\b/i,
  /\bthat's wrong\b/i,
  /\bthat's not what\b/i,
  /\byou should have\b/i,
  /\bi didn't (ask|want|say)\b/i,
  /\bi said\b/i,
  /\bdon't use\b/i,
  /\bi don't want\b/i,
  /\binstead of\b/i,
  /\bactually,?\s/i,
  /\bno,?\s+(use|do|put|write|make)\b/i,
];

/**
 * Rule markers — standing directives about how to behave. These nudge the
 * model to edit .weave/kernel.md, not record a memory observation.
 */
const RULE_MARKERS: RegExp[] = [
  /\bfrom now on\b/i,
  /\balways (use|keep|write|do|put|format|spell)\b/i,
  /\bnever (use|add|put|write|do|include)\b/i,
  /\bi want you to\b/i,
  /\bmake sure you\b/i,
  /\bdon't ever\b/i,
];

/**
 * Identity markers — changes to who the agent or user is. These nudge the
 * model to edit .weave/persona.md.
 */
const IDENTITY_MARKERS: RegExp[] = [
  /\byour name is\b/i,
  /\bmy name is\b/i,
  /\bcall me\b/i,
  /\bbe more (formal|casual|direct|concise|friendly|professional|informal)\b/i,
];

/**
 * Preference markers — one-time preferences that aren't standing rules.
 * These stay as memory observations (current behaviour).
 */
const PREFERENCE_MARKERS: RegExp[] = [
  /\bi prefer\b/i,
  /\bi like (it|them|things|my|the)?\s+(when|if|without|with|to)\b/i,
  /\bremember that\b/i,
  /\bremember:\s/i,
  /\bkeep it\b/i,
];

/**
 * Decision markers — the user makes a settled choice.
 */
const DECISION_MARKERS: RegExp[] = [
  /\blet'?s go with\b/i,
  /\blet'?s use\b/i,
  /\blet'?s do\b/i,
  /\bgoing with\b/i,
  /\bwe'?ll use\b/i,
  /\bi'?ll go with\b/i,
  /\bdecided on\b/i,
  /\bdecision:\s/i,
  /\bthe plan is\b/i,
];

// ── Detection ────────────────────────────────────────────────────────────────

/**
 * Extract the clause containing a match: from the match start to the next
 * sentence boundary (. ! ? ; newline) or end of string, capped at 140 chars.
 */
function extractClause(text: string, match: RegExp): string {
  const m = text.match(match);
  if (!m || m.index === undefined) return "";
  const matchStart = m.index;
  // Walk backwards to the start of the sentence (previous boundary or start).
  let sentenceStart = 0;
  for (let i = matchStart - 1; i >= 0; i--) {
    if (/[.!?\n]/.test(text[i])) {
      sentenceStart = i + 1;
      break;
    }
  }
  // Walk forward to the next sentence boundary, capped at 140 chars.
  let end = sentenceStart;
  while (end < text.length && end < sentenceStart + 140) {
    if (/[.!?\n]/.test(text[end])) break;
    end++;
  }
  return text.slice(sentenceStart, end).trim();
}

/**
 * Detect typed learning signals in the user's message. Returns at most one
 * observation per type (deduped within a single call). The user's own words
 * form the summary — no model generation.
 */
export function detectSignals(userMessage: string): DetectedSignal[] {
  // Quoted examples and code belong to the source, even on a direct user turn.
  userMessage = userMessage
    .replace(/^\s*>.*$/gm, "")
    .replace(/```[\s\S]*?(?:```|$)|`[^`\n]*`/g, "")
    .replace(/“[^”]*”|‘[^’]*’|"[^"]*"|(?:^|\s)'[^'\n]*'(?=\s|$|[.,!?])/g, " ");
  const found = new Map<SignalType, DetectedSignal>();

  const scan = (
    markers: RegExp[],
    type: SignalType,
    prefix: string
  ): void => {
    if (found.has(type)) return;
    for (const marker of markers) {
      const clause = extractClause(userMessage, marker);
      if (clause) {
        found.set(type, { type, summary: `${prefix}: ${clause}` });
        return;
      }
    }
  };

  scan(CORRECTION_MARKERS, "correction", "User correction");
  scan(PREFERENCE_MARKERS, "preference", "User preference");
  scan(DECISION_MARKERS, "decision", "Decision");
  scan(RULE_MARKERS, "rule", "Standing rule");
  scan(IDENTITY_MARKERS, "identity", "Identity change");

  return Array.from(found.values());
}