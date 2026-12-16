import { loadUserProfile } from "./user_profile.js";
import { getPreferenceProposals } from "./preference_file.js";

/**
 * Context overlays — routed, not permanent.
 *
 * Each overlay is a named function that returns a string or null.
 * They are assembled after kernel + persona in the prompt.
 *
 * The heavy context — architecture.md, global docs, memory doctrine/failures, and
 * skills — is injected per-turn by the targeted overlay router
 * (overlay_router.ts), scored by the same engine as recall, so a low-context
 * model only gets the sections relevant to the current prompt instead of the
 * full slab every turn.
 */

export interface Overlay {
  name: string;
  content: string;
}

/**
 * CWD overlay — current working directory.
 */
export function cwdOverlay(cwd: string): Overlay {
  return { name: "cwd", content: `## Current working directory\n\`${cwd}\`` };
}

/**
 * Learning overlay — the user's distilled, reconciled preferences, always-on.
 *
 * Preferences are about when to behave differently, so keyword routing can't
 * know when to inject them; they ride along with the persona instead. Bounded
 * to the most recent 30 entries (the profile cap).
 */
export function buildLearningOverlay(): Overlay | null {
  const profile = loadUserProfile();
  const prefs = (profile?.preferences ?? []).slice(-30);
  if (prefs.length === 0) return null;
  const lines = prefs.map((p) => `- ${p}`).join("\n");
  return { name: "learning", content: `## Your learned preferences\n${lines}` };
}

/**
 * Preference-budget overlay — gated compression decisions awaiting the
 * user's call. The model drafted the compression under budget pressure;
 * the user approves it.
 */
export function preferenceBudgetOverlay(cwd: string): Overlay | null {
  const pending = getPreferenceProposals(cwd);
  if (pending.length === 0) return null;
  const lines = pending.map((p) =>
    `- ${p.kind}: ${p.targets.flat().slice(0, 3).map((t) => `"${t}"`).join(" + ")} \u2192 "${p.draft}" (confirm or reject)`).join("\n");
  return {
    name: "preference-budget",
    content: `## Pending preference compressions\nAsk the user to confirm or reject each:\n${lines}`,
  };
}

/**
 * Build the always-on overlays: a minimal core only.
 */
export function buildOverlays(cwd: string): Overlay[] {
  // Minimal always-on: CWD plus the distilled preference list. Everything
  // else is injected contextually by the overlay router, scored against the
  // prompt, within a token budget.
  const overlays = [cwdOverlay(cwd)];
  const learning = buildLearningOverlay();
  if (learning) overlays.push(learning);
  const budget = preferenceBudgetOverlay(cwd);
  if (budget) overlays.push(budget);
  return overlays;
}