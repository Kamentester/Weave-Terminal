import { loadUserProfile, saveUserProfile } from "./user_profile.js";
import {
  recordObservation,
  getObservations,
  patternKey,
  type Observation,
  type ObservationType,
} from "./observations.js";
import {
  listMemory,
  appendLog,
  readMemory,
  writeMemory,
} from "./memory.js";
import { extractAnchors, scoreAll, tokenizeStem, trigrams, type RecallRecord } from "./recall.js";
import { createRuntimePaths } from "./runtime_paths.js";
import { RefinementLedger } from "./refinement_ledger.js";
import { Mailbox } from "./mailbox.js";

export * from "./skill_gates.js";
export * from "./skill_learning.js";
export * from "./skill_maintenance.js";
export * from "./skill_comparator.js";
export * from "./self_maintenance.js";

/**
 * Learning orchestrator — typed observations with deterministic promotion.
 *
 * Split into three phases:
 *   1. captureLearning — record an observation (no side effects)
 *   2. proposeLearning — check if observations warrant a change (read-only)
 *   3. applyLearning — apply the change (requires approval)
 *
 * Identity, rules, permissions, and skills always require explicit approval.
 * Presentation preferences directly stated by the operator may be applied
 * without approval and remain reversible.
 */

// ── Types ────────────────────────────────────────────────────────────────────

export type LearningChoice = "revise-existing" | "keep-evidence" | "new-branch";
export type ReductionTargetKind = "profile" | "skill" | "memory";

export interface LearningProposal {
  choice: LearningChoice;
  targetKind: ReductionTargetKind;
  /** Existing profile entry, skill name, or memory path. New branches use a memory path. */
  target: string;
  observationIds: string[];
  summary: string;
  replacement?: string;
  /** One concrete reason no retrieved candidate can represent the observation. */
  incompatibility?: string;
  requiresApproval: boolean;
}

// ── Recording ────────────────────────────────────────────────────────────────

/** Record evidence only. Durable state changes go through the reduction gate. */
function recordTypedLearning(
  cwd: string,
  type: ObservationType,
  summary: string,
  options: { evidence?: string; skill?: string; branch?: string; sessionId?: string } = {}
): string {
  const domain = options.skill ?? options.branch ?? (type === "correction" || type === "preference" ? "user" : "general");
  const obs = recordObservation(cwd, {
    type,
    session_id: options.sessionId ?? "",
    summary,
    evidence: options.evidence,
    skill: options.skill,
    branch: options.branch,
    pattern_key: patternKey(type, domain, summary.slice(0, 50)),
    links: [],
  });
  new Mailbox(createRuntimePaths(cwd).mailboxFile).append({
    kind: type === "failure" ? "failed" : "updated",
    title: summary.slice(0, 80),
    body: `${type} observation ${obs.id}`,
    priority: type === "failure" ? 3 : 1,
    createdAt: obs.timestamp,
  });
  return obs.id;
}

export function recordLearningCorrection(cwd: string, summary: string, evidence?: string, sessionId = "", skill?: string): string {
  return recordTypedLearning(cwd, "correction", summary, { evidence, sessionId, skill });
}

export function recordLearningPreference(cwd: string, summary: string, sessionId = ""): string {
  return recordTypedLearning(cwd, "preference", summary, { sessionId });
}

export function recordOutcomeStreak(cwd: string, key: string, succeeded: boolean, summary: string, evidence = "", sessionId = "", threshold = 2): string | null {
  const streakKey = `streak:${key}`;
  if (succeeded) {
    recordObservation(cwd, { type: "success", session_id: sessionId, summary, pattern_key: streakKey, links: [] });
    return null;
  }
  const recent = getObservations(cwd, { count: 100 });
  let consecutive = 0;
  for (let index = recent.length - 1; index >= 0; index--) {
    const observation = recent[index];
    if (observation.pattern_key !== streakKey) continue;
    if (observation.type === "success") break;
    if (observation.type === "failure") consecutive++;
  }
  const observation = recordObservation(cwd, { type: "failure", session_id: sessionId, summary, evidence, pattern_key: streakKey, links: [] });
  return consecutive + 1 >= threshold ? observation.id : null;
}

export function recordLearningFailure(cwd: string, summary: string, evidence?: string, skill?: string, sessionId = ""): string {
  return recordTypedLearning(cwd, "failure", summary, { evidence, skill, sessionId });
}

export function recordLearningDecision(cwd: string, summary: string, branch?: string, sessionId = ""): string {
  return recordTypedLearning(cwd, "decision", summary, { branch, sessionId });
}

export function recordLearningSuccess(cwd: string, summary: string, skill?: string, sessionId = ""): string {
  return recordTypedLearning(cwd, "success", summary, { skill, sessionId });
}

// ── Capture / Propose / Apply ────────────────────────────────────────────────

/**
 * Capture an observation. No side effects beyond recording to the ledger.
 * Returns the observation ID for later proposal grouping.
 */
export function captureLearning(
  cwd: string,
  type: ObservationType,
  summary: string,
  evidence?: string,
  skill?: string,
  branch?: string,
  sessionId = ""
): string {
  const key = patternKey(type, skill ?? branch ?? "general", summary.slice(0, 50));
  const obs = recordObservation(cwd, {
    type,
    session_id: sessionId,
    summary,
    evidence,
    skill,
    branch,
    pattern_key: key,
    links: [],
  });
  new Mailbox(createRuntimePaths(cwd).mailboxFile).append({
    kind: type === "failure" ? "failed" : "updated",
    title: summary.slice(0, 80),
    body: `${type} observation ${obs.id}`,
    priority: type === "failure" ? 3 : 1,
    createdAt: obs.timestamp,
  });
  return obs.id;
}

/** Candidate canonical models for model-side generator inference. */
export interface ReductionCandidate {
  kind: ReductionTargetKind;
  ref: string;
  content: string;
}

export function findReductionCandidates(cwd: string, query: string): ReductionCandidate[] {
  const candidates: ReductionCandidate[] = listMemory(cwd)
    .filter((memory) => memory.frontmatter.status === "active")
    .map((memory) => ({ kind: "memory" as const, ref: memory.path, content: memory.body }));

  const profile = loadUserProfile();
  if (profile) {
    for (const preference of profile.preferences) {
      candidates.push({ kind: "profile", ref: preference, content: preference });
    }
  }

  const records = candidates.map((candidate, index) => {
    const text = `${candidate.ref} ${candidate.content}`;
    return {
      id: String(index), anchors: extractAnchors(text), terms: tokenizeStem(text),
      trigrams: trigrams(tokenizeStem(text).join(" ")), preview: text,
    } as RecallRecord;
  });
  return scoreAll(query, records, { jaccardFloor: 0.12 })
    .filter((match) => match.jaccard >= 0.12 || match.anchorHits > 0)
    .map((match) => candidates[Number(match.record.id)])
    .filter((candidate): candidate is ReductionCandidate => Boolean(candidate))
    .slice(0, 8);
}

/**
 * Validate one bounded model choice against captured evidence.
 * No draft means the evidence stays provisional.
 */
export function proposeLearning(
  cwd: string,
  observationIds: string[],
  draft?: Omit<LearningProposal, "observationIds">
): LearningProposal | null {
  const matched = getObservations(cwd, { count: 500 })
    .filter((observation) => observationIds.includes(observation.id));
  if (matched.length !== observationIds.length || matched.length === 0 || !draft) return null;

  if (draft.choice === "revise-existing" && !draft.replacement?.trim()) {
    throw new Error("Revision requires replacement content");
  }
  if (draft.choice === "new-branch") {
    if (draft.targetKind !== "memory") throw new Error("New branches must target memory");
    const candidates = findReductionCandidates(cwd, matched.map((observation) => observation.summary).join(" "));
    if (candidates.length > 0 && !draft.incompatibility?.trim()) {
      throw new Error("New branch blocked: revise a retrieved candidate or state one concrete incompatibility");
    }
  }

  return { ...draft, observationIds };
}

function observationProvenance(proposal: LearningProposal): string {
  return `Evidence: ${proposal.observationIds.join(", ")}.`;
}

function applyProfileRevision(proposal: LearningProposal): void {
  const profile = loadUserProfile();
  if (!profile) throw new Error("User profile not found");
  const index = profile.preferences.indexOf(proposal.target);
  if (index < 0) throw new Error(`Profile target not found: ${proposal.target}`);
  profile.preferences[index] = proposal.replacement!.trim();
  profile.preferences = [...new Set(profile.preferences)].slice(-30);
  profile.updated_at = new Date().toISOString();
  saveUserProfile(profile);
}

function applyMemoryChoice(cwd: string, proposal: LearningProposal): void {
  const existing = readMemory(cwd, proposal.target);
  const today = new Date().toISOString().slice(0, 10);

  if (proposal.choice === "new-branch") {
    if (existing) throw new Error(`Branch already exists: ${proposal.target}`);
    const [domain, filename] = proposal.target.split("/");
    if (!domain || !filename?.endsWith(".md")) throw new Error(`Invalid memory target: ${proposal.target}`);
    writeMemory(cwd, proposal.target, {
      type: "memory",
      domain: domain as "user" | "doctrine" | "failures" | "knowledge" | "projects" | "sources",
      branch: filename.slice(0, -3),
      created: today,
      updated: today,
      status: "active",
      confidence: "medium",
    }, `${proposal.replacement ?? proposal.summary}\n\n${observationProvenance(proposal)}`);
    return;
  }

  if (!existing) throw new Error(`Memory target not found: ${proposal.target}`);
  writeMemory(cwd, proposal.target, {
    ...existing.frontmatter,
    updated: today,
    status: "active",
  }, `${proposal.replacement!.trim()}\n\n${observationProvenance(proposal)}`);
}

/** Apply one validated choice. Evidence is never removed. */
export function applyLearning(
  cwd: string,
  proposal: LearningProposal,
  approval: "explicit" | "not-required"
): void {
  if (proposal.requiresApproval && approval !== "explicit") {
    throw new Error(`Proposal requires explicit approval: ${proposal.summary}`);
  }
  if (proposal.choice === "keep-evidence") {
    appendLog(cwd, "learn:keep-evidence", proposal.observationIds.join(","));
    return;
  }

  const targetBefore = proposal.targetKind === "memory" ? readMemory(cwd, proposal.target)?.body ?? "" : "";

  if (proposal.choice === "new-branch") {
    const observations = getObservations(cwd, { count: 500 })
      .filter((observation) => proposal.observationIds.includes(observation.id));
    const candidates = findReductionCandidates(cwd, observations.map((observation) => observation.summary).join(" "));
    if (candidates.length > 0 && !proposal.incompatibility?.trim()) {
      throw new Error("Cannot create branch while compatible candidates exist");
    }
  }

  if (proposal.targetKind === "profile") {
    applyProfileRevision(proposal);
  } else if (proposal.targetKind === "memory") {
    applyMemoryChoice(cwd, proposal);
  } else {
    recordObservation(cwd, {
      type: "decision",
      session_id: "",
      summary: `Skill revision proposed for ${proposal.target}: ${proposal.summary}`,
      lesson: proposal.replacement,
      pattern_key: `decision:skill-revision:${proposal.target}`,
      skill: proposal.target,
      links: proposal.observationIds,
    });
  }

  recordObservation(cwd, {
    type: "decision",
    session_id: "",
    summary: `Applied ${proposal.choice} to ${proposal.targetKind}:${proposal.target}`,
    lesson: proposal.replacement,
    pattern_key: `decision:learning:${proposal.targetKind}:${proposal.target}`,
    links: proposal.observationIds,
  });
  appendLog(cwd, `learn:${proposal.choice}>${proposal.targetKind}`, proposal.target);
  if (proposal.targetKind === "memory") {
    const targetAfter = readMemory(cwd, proposal.target)?.body ?? proposal.replacement ?? "";
    const ledger = new RefinementLedger(createRuntimePaths(cwd).refinementLedger);
    const record = ledger.record({ owner: `.weave/memory/${proposal.target}`, before: targetBefore, after: targetAfter, choice: proposal.choice });
    new Mailbox(createRuntimePaths(cwd).mailboxFile).append({ kind: "refined", title: proposal.target, body: proposal.choice, priority: 2, createdAt: record.createdAt });
  }
}

// ── Context injection ────────────────────────────────────────────────────────

/**
 * Compact typed learning context: the observation body (no header).
 * The learning overlay in context_overlays.ts owns the [Learning] framing.
 */
export function getLearningContext(cwd?: string): string {
  if (!cwd) return "";

  const parts: string[] = [];

  // Only unresolved corrections remain as provisional evidence. The reduced
  // user model is injected separately by the profile overlay.
  const decisions = getObservations(cwd, { type: "decision", count: 100 });
  const resolvedIds = new Set(decisions.flatMap((decision) => decision.links));
  const corrections = getObservations(cwd, { type: "correction", count: 20 })
    .filter((correction) => !resolvedIds.has(correction.id))
    .slice(-5);
  if (corrections.length > 0) {
    parts.push(`Unresolved correction evidence:\n${corrections.map((c) => `- [${c.id}] ${c.summary}`).join("\n")}`);
  }

  // Open failure patterns (2+ hits, not yet resolved)
  const failures = getObservations(cwd, { type: "failure", count: 100 });
  const failureGroups = new Map<string, Observation[]>();
  for (const f of failures) {
    const existing = failureGroups.get(f.pattern_key) ?? [];
    existing.push(f);
    failureGroups.set(f.pattern_key, existing);
  }
  const openFailures: string[] = [];
  for (const [key, obs] of failureGroups) {
    if (obs.length >= 2) {
      const skill = obs[0].skill ?? "general";
      openFailures.push(`${key}: ${obs[0].summary}. ${obs.length} hits.`);
    }
  }
  if (openFailures.length > 0) {
    parts.push(`Open failure patterns:\n${openFailures.map((f) => `- ${f}`).join("\n")}`);
  }

  // Recent decisions
  const recentDecisions = decisions.slice(-3);
  if (recentDecisions.length > 0) {
    parts.push(`Recent decisions:\n${recentDecisions.map((d) => `- ${d.summary}`).join("\n")}`);
  }

  if (parts.length === 0) return "";
  return parts.join("\n\n");
}
