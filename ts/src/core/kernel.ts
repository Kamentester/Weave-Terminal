/**
 * Kernel — harness-controlled safety baseline (always-on, not user-editable).
 *
 * The user's .weave/kernel.md carries their personal rules (communication
 * style, workflow preferences). Those are injected contextually by the
 * overlay router, line by line, when the prompt touches them. The safety
 * baseline here is the non-negotiable layer the harness mandates regardless
 * of what the user writes in kernel.md. Users cannot remove it by editing
 * their files.
 */

import { existsSync, readFileSync } from "fs";
import { join } from "path";

export interface LinguisticBoundary {
  name: string;
  pattern: RegExp;
  description: string;
}

/**
 * Named anti-slop boundaries. Reusable data, not prose blob.
 * Hooks can enforce the same list mechanically.
 */
export const LINGUISTIC_BOUNDARIES: LinguisticBoundary[] = [
  {
    name: "servant-drift",
    pattern: /\b(Want me to|Shall I|Feel free to|Let me know if you need anything else)\b/gi,
    description: "Do not ask permission to do your job",
  },
  {
    name: "permission-seeking",
    pattern: /\b(Would you like me to|Need me to|Don't hesitate to|I'd be happy to|Happy to help)\b/gi,
    description: "Do not hedge or seek approval",
  },
  {
    name: "recap-openers",
    pattern: /^(Now,|Next,|Moving on,|Additionally,|Furthermore,|Moreover,|In addition,)\s*/gim,
    description: "No dramatic pivots or transition filler",
  },
  {
    name: "generic-closers",
    pattern: /\b(Let me know if|Happy to help|Feel free to reach out|Don't hesitate)\b/gi,
    description: "No corporate closers",
  },
  {
    name: "ai-vocabulary",
    pattern: /\b(delve|tapestry|landscape|testament|pivotal|crucial|seamless|robust|comprehensive|synergy|leverage|utilise|facilitate|holistic|paradigm|ecosystem|nuanced|multifaceted|unprecedented|transformative|innovative|groundbreaking)\b/gi,
    description: "No AI slop vocabulary",
  },
  {
    name: "dash-punctuation",
    pattern: /[—–]/g,
    description: "No em dashes or en dashes. use commas or periods",
  },
  {
    name: "exclamations",
    pattern: /(!{2,}|^[^!]*!)\s*$/gm,
    description: "No excessive exclamation marks",
  },
];

/**
 * Render linguistic boundaries into a compact block for the kernel.
 */
export function renderBoundaries(): string {
  const lines = LINGUISTIC_BOUNDARIES.map(
    (b) => `- ${b.name}: ${b.description}`
  );
  return lines.join("\n");
}

/**
 * The safety baseline — harness-controlled, always-on, not user-editable.
 * These are the non-negotiable rules the harness mandates. The user's
 * kernel.md carries personal rules (style, workflow) injected contextually;
 * this baseline covers safety regardless of what the user writes.
 */
export const SAFETY_BASELINE = `## Safety baseline (always-on)

Ask before deleting, moving, or significantly changing files.
Do not send data anywhere except the prompts you give the provider.
Do not pretend to know something you don't. Say so instead.
Read a file before editing it. Verify after changing.
When in doubt, ask.`;

// ── Compiled kernel ──────────────────────────────────────────────────────────

/**
 * Compile the kernel — returns the harness safety baseline only.
 *
 * The user's .weave/kernel.md is no longer compiled into the system prompt.
 * It is chunked line-by-line by the overlay router and injected contextually
 * when the prompt touches behavioural topics. The safety baseline here is
 * the always-on layer the harness mandates.
 */
export function compileKernel(_cwd: string): string {
  return SAFETY_BASELINE + "\n\n" + renderBoundaries();
}