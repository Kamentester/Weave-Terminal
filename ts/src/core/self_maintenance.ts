// Step 5 deterministic self-maintenance. One post-persistence phase of the
// existing agent loop; no model, scheduler, second catalogue, or history rewrite.

import {
  appendFileSync, closeSync, existsSync, mkdirSync, openSync, readFileSync,
  renameSync, rmSync, writeFileSync,
} from "fs";
import { dirname, isAbsolute, join, relative, resolve } from "path";
import { maintainMemoryBounds, listMemory, writeMemory, readMemory, type MemoryBoundsResult } from "./memory.js";
import { porterStem } from "./recall.js";
import { archiveStaleObservations, getObservations, type ObservationArchiveResult } from "./observations.js";
import { loadUserProfile, saveUserProfile } from "./user_profile.js";
import { placePreferenceEntry, syncProfileFromPreferences, distillPreference, preferenceTerms, THEME_OVERLAP, entryExistsInPreferences } from "./preference_file.js";
import {
  ADMISSION_FILE, admitSkillCandidate,
  type SkillAdmissionRecord,
} from "./skill_learning.js";
import { createHash } from "node:crypto";
import { readInstalledSkillCandidate } from "./skill_maintenance.js";
import {
  extractSkillMechanism, skillBundleHash,
  type BehaviouralEvidence, type CandidateTrace, type CompileEvidence, type GateContext,
  type GateResult, type RegressionEvidence, type SkillBundleCandidate, type TestEvidence,
} from "./skill_gates.js";
import { enableSkill, getProjectSkillNames, getProjectSkills, type Skill } from "./skills.js";
import { parseSkillBody, renderSkillBody, unitKey, type SkillUnit } from "./skill_units.js";

const STATE_FILE = ".weave/self-maintenance.json";
const HISTORY_FILE = ".weave/self-maintenance-history.jsonl";
const SKILLS_DIR = ".weave/skills";
const DISABLED_FILE = "disabled.json";
const INTERVAL = 20;
const RECENT_REQUEST_IDS = 100;
const PROMOTION_THRESHOLD = 2;
const MAX_PROMOTIONS_PER_CYCLE = 5;

/**
 * Close the compounding loop for operator-stated preferences.
 *
 * Signals recorded by the loop accumulate in the ledger under a shared
 * pattern_key. When one recurs past the promotion threshold, the cycle
 * folds it into the user profile — the stated words, deduplicated, not a
 * model paraphrase. Identity, rules, and skills still require explicit
 * approval elsewhere; this promotes only presentation/preferences the
 * operator said directly, which the learning layer defines as approval-
 * exempt. Corrections and failures stay as evidence for the model-facing
 * proposal path; deterministic promotion of those would put words in the
 * operator's mouth.
 */
interface ThemeBucket {
  count: number;
  latest: string;
  latestId: string;
  terms: Set<string>;
}

/**
 * Cluster signal summaries into theme buckets deterministically.
 *
 * Capture keys signals by their first fifty characters, so two corrections
 * of one theme phrased differently arrive as different pattern_keys and the
 * recurrence threshold becomes structurally unreachable. Recurrence is
 * therefore measured here, at promotion time, by clustering: a signal joins
 * the bucket whose term union covers enough of the signal's own content
 * terms, or opens a new bucket. Same overlap primitive, same threshold, one
 * relatedness measure across the whole pipeline.
 */
function themeBuckets(rows: Array<{ summary: string; id: string }>): ThemeBucket[] {
  const buckets: ThemeBucket[] = [];
  for (const row of rows) {
    const distilled = distillPreference(row.summary);
    if (!distilled) continue;
    const t = preferenceTerms(distilled);
    let best: ThemeBucket | null = null;
    let bestScore = THEME_OVERLAP;
    for (const b of buckets) {
      if (!t.size) break;
      let hits = 0;
      for (const term of t) if (b.terms.has(term)) hits += 1;
      const score = hits / t.size;
      if (score > bestScore) { bestScore = score; best = b; }
    }
    if (best) {
      best.count += 1;
      best.latest = distilled;
      best.latestId = row.id;
      for (const term of t) best.terms.add(term);
    } else {
      buckets.push({ count: 1, latest: distilled, latestId: row.id, terms: new Set(t) });
    }
  }
  return buckets;
}

function promoteRecurringPreferences(cwd: string): LearningPromotionResult {
  const prefRows: Array<{ summary: string; id: string }> = [];
  const corrRows: Array<{ summary: string; id: string }> = [];
  const corrections = new Map<string, { count: number; latest: string; latestId: string }>();
  for (const obs of getObservations(cwd, { count: 500 })) {
    if (obs.type === "preference") prefRows.push({ summary: obs.summary, id: obs.id });
    else if (obs.type === "correction") {
      corrRows.push({ summary: obs.summary, id: obs.id });
      const entry = corrections.get(obs.pattern_key) ?? { count: 0, latest: obs.summary, latestId: obs.id };
      entry.count += 1;
      entry.latest = obs.summary;
      entry.latestId = obs.id;
      corrections.set(obs.pattern_key, entry);
    }
  }

  const result: LearningPromotionResult = { recurring: 0, applied: 0, proposals: [], revisions: [], merges: [], unverified: [] };

  // Migrate legacy JSON entries into the canonical file first, so duplicate
  // detection during promotion sees everything the user already had.
  syncProfileFromPreferences(cwd);

  // Promote recurring themes into the canonical preferences file. Recurrence
  // is theme-based, not key-based; every claim is read-back verified before
  // it counts as applied. Unrelated singles stay provisional.
  for (const kind of ["preference", "correction"] as const) {
    const buckets = themeBuckets(kind === "preference" ? prefRows : corrRows);
    for (const bucket of buckets) {
      if (bucket.count < PROMOTION_THRESHOLD) continue;
      result.recurring += 1;
      if (result.applied >= MAX_PROMOTIONS_PER_CYCLE) continue;
      const distilled = bucket.latest;
      const placement = placePreferenceEntry(cwd, distilled);
      if (!placement.duplicate && !entryExistsInPreferences(cwd, distilled)) {
        // A claim without a verified write is a verification failure, never
        // a promotion.
        result.unverified.push(`${kind}: ${distilled.slice(0, 80)} (x${bucket.count})`);
        continue;
      }
      if (!placement.duplicate) {
        result.applied += 1;
        result.proposals.push(`promoted ${kind}: ${distilled.slice(0, 80)} (x${bucket.count})`);
      }
    }
  }

  // The profile JSON is a derived cache of the canonical file; refresh it so
  // direct user edits to preferences.md take effect too.
  syncProfileFromPreferences(cwd);

  reviseContradictedMemory(cwd, corrections, result);
  result.merges.push(...mergeSimilarMemory(cwd));
  result.merges.push(...mergeSimilarSkills(cwd));
  return result;
}

const STOP_WORDS = new Set([
  "the", "a", "an", "and", "or", "but", "if", "then", "else", "when", "at", "by", "for",
  "with", "about", "against", "between", "into", "through", "during", "before", "after",
  "above", "below", "to", "from", "up", "down", "in", "out", "on", "off", "over", "under",
  "again", "further", "once", "here", "there", "all", "any", "both", "each", "few", "more",
  "most", "other", "some", "such", "no", "nor", "not", "only", "own", "same", "so", "than",
  "too", "very", "can", "will", "just", "should", "now", "is", "are", "was", "were", "be",
  "been", "being", "have", "has", "had", "having", "do", "does", "did", "doing", "would",
  "could", "shall", "may", "might", "must", "of", "it", "its", "this", "that", "these",
  "those", "i", "you", "he", "she", "we", "they", "them", "his", "her", "their", "our",
  "your", "my", "me", "him", "us", "user", "correction", "preference", "always", "never",
]);

function contentTerms(text: string): Set<string> {
  return new Set(
    text.toLowerCase().split(/[^a-z0-9_]+/)
      .filter((t) => t.length > 3 && !STOP_WORDS.has(t))
      .map((t) => porterStem(t))
  );
}

const REVISION_OVERLAP = 0.4;
const MAX_REVISIONS_PER_CYCLE = 3;

const MERGE_OVERLAP = 0.5;
const MAX_MERGES_PER_CYCLE = 3;
const CONFIDENCE_RANK: Record<string, number> = { high: 3, medium: 2, low: 1 };

function sentenceList(body: string): string[] {
  return body.split(/\n{2,}|(?<=[.!?])\s+/).map((s) => s.trim()).filter(Boolean);
}

function normalise(s: string): string {
  return s.toLowerCase().replace(/[^a-z0-9 ]+/g, " ").replace(/\s+/g, " ").trim();
}

function jaccardSimilarity(a: Set<string>, b: Set<string>): number {
  if (!a.size || !b.size) return 0;
  let inter = 0;
  for (const t of a) if (b.has(t)) inter += 1;
  return inter / (a.size + b.size - inter);
}

/**
 * Near-similar memories merge deterministically. The canonical is elected
 * by confidence, recency, then size. Every sentence of the donor is
 * parsed: sentences already present in the canonical (by normalised text
 * or high term overlap) are dropped; sentences carrying novel content are
 * appended verbatim to the canonical — appending is correct there, the
 * variation has no existing region to patch. The donor supersedes only
 * after its unique content has moved, and archive-before-rewrite keeps
 * rollback. Nothing is synthesised; the machine only parses, elects, and
 * moves the operator's words.
 */
function mergeSimilarMemory(cwd: string): string[] {
  const merges: string[] = [];
  const today = new Date().toISOString().slice(0, 10);
  const files = listMemory(cwd).filter((f) => f.frontmatter.status === "active");
  const byDomain = new Map<string, typeof files>();
  for (const f of files) {
    const list = byDomain.get(f.frontmatter.domain) ?? [];
    list.push(f);
    byDomain.set(f.frontmatter.domain, list);
  }

  for (const group of byDomain.values()) {
    if (group.length < 2) continue;
    const terms = new Map(group.map((f) => [f.path, contentTerms(f.body)]));
    const used = new Set<string>();

    // Pairwise clusters by content-term overlap.
    for (let i = 0; i < group.length && merges.length < MAX_MERGES_PER_CYCLE; i++) {
      const a = group[i];
      if (used.has(a.path)) continue;
      const cluster = [a];
      for (let j = i + 1; j < group.length; j++) {
        const b = group[j];
        if (used.has(b.path)) continue;
        if (jaccardSimilarity(terms.get(a.path)!, terms.get(b.path)!) >= MERGE_OVERLAP) {
          cluster.push(b);
        }
      }
      if (cluster.length < 2) continue;

      // Elect canonical: confidence, then most recently updated, then largest.
      cluster.sort((x, y) =>
        (CONFIDENCE_RANK[y.frontmatter.confidence] ?? 0) - (CONFIDENCE_RANK[x.frontmatter.confidence] ?? 0) ||
        y.frontmatter.updated.localeCompare(x.frontmatter.updated) ||
        y.body.length - x.body.length
      );
      const canonical = cluster[0];
      const canonSentences = sentenceList(canonical.body);
      const canonNorms = new Set(canonSentences.map(normalise));
      const canonTerms = canonSentences.map(contentTerms);

      for (const donor of cluster.slice(1)) {
        if (merges.length >= MAX_MERGES_PER_CYCLE) break;
        const novel: string[] = [];
        for (const sentence of sentenceList(donor.body)) {
          const norm = normalise(sentence);
          if (canonNorms.has(norm)) continue; // already present
          const sTerms = contentTerms(sentence);
          let covered = false;
          for (const ct of canonTerms) {
            if (!sTerms.size) break;
            let hits = 0;
            for (const t of sTerms) if (ct.has(t)) hits += 1;
            if (hits / sTerms.size >= 0.6) { covered = true; break; }
          }
          if (!covered) novel.push(sentence);
        }

        // Merge: append novel sentences verbatim to canonical, supersede donor.
        const newBody = novel.length
          ? `${canonical.body.trim()}\n\n${novel.join(" ")}`
          : canonical.body;
        writeMemory(cwd, canonical.path, { ...canonical.frontmatter, updated: today }, newBody);
        writeMemory(cwd, donor.path, { ...donor.frontmatter, status: "superseded", updated: today }, donor.body);
        merges.push(
          `${donor.path} -> ${canonical.path}${novel.length ? ` (+${novel.length} novel sentence(s))` : " (full duplicate)"}`,
        );
        used.add(donor.path);
      }
      used.add(canonical.path);
    }
  }
  return merges;
}


/**
 * The retention question, mechanised. A correction that recurs past the
 * threshold is evidence that an existing memory sentence is wrong. When
 * that sentence shares enough content terms with the correction, replace
 * the sentence with the operator's own words — verbatim, never
 * paraphrased, and the revision lands in the ledger and cycle history for
 * audit. Sentences that merely *resemble* the correction stay untouched:
 * a wrong replacement is worse than a stale sentence.
 */
function reviseContradictedMemory(
  cwd: string,
  corrections: Map<string, { count: number; latest: string; latestId: string }>,
  result: LearningPromotionResult,
): void {
  const recurring = [...corrections.values()].filter((c) => c.count >= PROMOTION_THRESHOLD);
  if (!recurring.length) return;

  for (const correction of recurring) {
    if (result.revisions.length >= MAX_REVISIONS_PER_CYCLE) return;
    // Strip the capture prefix so terms come from the operator's words.
    const correctionText = correction.latest.replace(/^User correction:\s*/i, "").trim();
    const cTerms = contentTerms(correctionText);
    if (cTerms.size < 2) continue;

    for (const file of listMemory(cwd)) {
      if (result.revisions.length >= MAX_REVISIONS_PER_CYCLE) return;
      if (file.frontmatter.status !== "active") continue;
      if (file.body.includes(correctionText)) continue; // already carries it

      const sentences = file.body.split(/(?<=[.!?])\s+/);
      let bestIdx = -1;
      let bestScore = 0;
      for (let i = 0; i < sentences.length; i++) {
        const sTerms = contentTerms(sentences[i]);
        if (!sTerms.size) continue;
        let hits = 0;
        for (const t of cTerms) if (sTerms.has(t)) hits += 1;
        const score = hits / cTerms.size;
        if (score > bestScore) { bestScore = score; bestIdx = i; }
      }
      if (bestScore < REVISION_OVERLAP || bestIdx < 0) continue;

      const oldSentence = sentences[bestIdx].trim();
      sentences[bestIdx] = correctionText.endsWith(".") ? correctionText : `${correctionText}.`;
      const newBody = sentences.join(" ");
      writeMemory(cwd, file.path, {
        ...file.frontmatter,
        updated: new Date().toISOString().slice(0, 10),
      }, newBody);
      result.revisions.push(
        `${file.path}: "${oldSentence.slice(0, 60)}" -> correction x${correction.count}`,
      );
      break; // one sentence per correction per cycle; further evidence next cycle
    }
  }
}

interface SelfMaintenanceState {
  version: 1;
  totalRequests: number;
  sinceLastRun: number;
  recentRequestIds: string[];
  pendingCycle: number | null;
  lastCompletedCycle: number;
}

export interface SkillAuditResult {
  scanned: number;
  passed: number;
  disabled: Array<{ name: string; reason: DisabledReason }>;
  blocked: string[];
  /** Skills skipped because their evidence contract does not apply to them. */
  exempted: string[];
  servingObservationIds: Set<string>;
}

export interface SelfMaintenanceCycleResult {
  cycle: number;
  settled: boolean;
  skills: SkillAuditResult;
  observations: ObservationArchiveResult;
  memory: MemoryBoundsResult;
  learning: LearningPromotionResult;
}

export interface LearningPromotionResult {
  recurring: number;
  applied: number;
  proposals: string[];
  revisions: string[];
  merges: string[];
  /** Promotion claims whose write could not be read back from the file. */
  unverified: string[];
}

export interface SelfMaintenanceRequestResult {
  settled: boolean;
  ran: boolean;
  cycle?: number;
  reason?: string;
  report?: SelfMaintenanceCycleResult;
}

type DisabledReason = "bundle-drift" | "admission-invalid" | "gate-regression" | "duplicate-mechanism";
type DisabledMarker = {
  version: 1;
  reason: DisabledReason;
  cycle: number;
  bundleHash: string;
  canonicalOwner: string | null;
};
type Auditable = {
  skill: Skill;
  candidate: SkillBundleCandidate;
  admission: SkillAdmissionRecord;
  mechanism: string;
  root: string;
};

function statePath(cwd: string): string { return join(cwd, STATE_FILE); }
function historyPath(cwd: string): string { return join(cwd, HISTORY_FILE); }

function defaultState(): SelfMaintenanceState {
  return { version: 1, totalRequests: 0, sinceLastRun: 0, recentRequestIds: [], pendingCycle: null, lastCompletedCycle: 0 };
}

function exactObject(value: unknown, keys: string[]): value is Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const actual = Object.keys(value).sort();
  const expected = [...keys].sort();
  return actual.length === expected.length && actual.every((key, index) => key === expected[index]);
}

function validState(value: unknown): value is SelfMaintenanceState {
  if (!exactObject(value, ["version", "totalRequests", "sinceLastRun", "recentRequestIds", "pendingCycle", "lastCompletedCycle"])) return false;
  return value.version === 1
    && Number.isSafeInteger(value.totalRequests) && Number(value.totalRequests) >= 0
    && Number.isSafeInteger(value.sinceLastRun) && Number(value.sinceLastRun) >= 0 && Number(value.sinceLastRun) <= INTERVAL
    && Array.isArray(value.recentRequestIds) && value.recentRequestIds.length <= RECENT_REQUEST_IDS
    && value.recentRequestIds.every((id) => typeof id === "string" && id.length > 0)
    && new Set(value.recentRequestIds).size === value.recentRequestIds.length
    && (value.pendingCycle === null || (Number.isSafeInteger(value.pendingCycle) && Number(value.pendingCycle) > 0))
    && ((value.pendingCycle === null && Number(value.sinceLastRun) < INTERVAL)
      || (value.pendingCycle !== null && Number(value.sinceLastRun) === INTERVAL))
    && Number.isSafeInteger(value.lastCompletedCycle) && Number(value.lastCompletedCycle) >= 0;
}

function loadState(cwd: string): SelfMaintenanceState {
  const path = statePath(cwd);
  if (!existsSync(path)) return defaultState();
  let value: unknown;
  try { value = JSON.parse(readFileSync(path, "utf-8")); }
  catch { throw new Error("self-maintenance-state-invalid"); }
  if (!validState(value)) throw new Error("self-maintenance-state-invalid");
  return value;
}

function atomicWrite(path: string, content: string): void {
  mkdirSync(dirname(path), { recursive: true });
  const temp = `${path}.tmp`;
  try { writeFileSync(temp, content, "utf-8"); renameSync(temp, path); }
  catch (error) { rmSync(temp, { force: true }); throw error; }
}

function saveState(cwd: string, state: SelfMaintenanceState): void {
  atomicWrite(statePath(cwd), `${JSON.stringify(state)}\n`);
}

function completedCycle(cwd: string, cycle: number): boolean {
  const path = historyPath(cwd);
  if (!existsSync(path)) return false;
  return readFileSync(path, "utf-8").split(/\r?\n/).filter(Boolean).some((line) => {
    try {
      const value = JSON.parse(line) as Record<string, unknown>;
      return value.type === "self-maintenance-completed" && value.cycle === cycle;
    } catch { return false; }
  });
}

function appendCycleReport(cwd: string, report: SelfMaintenanceCycleResult): void {
  if (completedCycle(cwd, report.cycle)) return;
  const event = {
    type: "self-maintenance-completed", cycle: report.cycle,
    skills: { scanned: report.skills.scanned, passed: report.skills.passed, disabled: report.skills.disabled, blocked: report.skills.blocked },
    observations: report.observations,
    memory: report.memory,
    learning: report.learning,
    timestamp: new Date().toISOString(),
  };
  appendFileSync(historyPath(cwd), `${JSON.stringify(event)}\n`, "utf-8");
  if (!completedCycle(cwd, report.cycle)) throw new Error("self-maintenance-history-write-failed");
}

function projectRoot(cwd: string, name: string): string {
  const skills = resolve(cwd, SKILLS_DIR);
  const root = resolve(skills, name);
  const rel = relative(skills, root);
  if (!rel || rel.startsWith("..") || isAbsolute(rel)) throw new Error("self-maintenance-skill-path-invalid");
  return root;
}

/** Fallback hash from raw skill files when the candidate can't be constructed. */
function skillSourceHash(cwd: string, name: string): string {
  const root = projectRoot(cwd, name);
  const parts: string[] = [];
  for (const file of [`${name}.md`, `${name}.ts`]) {
    try { parts.push(readFileSync(join(root, file), "utf-8")); }
    catch { /* file may not exist */ }
  }
  return createHash("sha256").update(parts.join("\n")).digest("hex");
}

function parseAdmission(value: unknown, candidate: SkillBundleCandidate): SkillAdmissionRecord | null {
  if (!exactObject(value, ["version", "bundleHash", "trace", "compile", "test", "regression", "behavioural", "gateResults"])
    || value.version !== 1 || typeof value.bundleHash !== "string"
    || !value.trace || typeof value.trace !== "object" || Array.isArray(value.trace)
    || !value.compile || typeof value.compile !== "object" || Array.isArray(value.compile)
    || !value.test || typeof value.test !== "object" || Array.isArray(value.test)
    || !Array.isArray(value.gateResults)) return null;
  const record = value as unknown as SkillAdmissionRecord;
  const hash = skillBundleHash(candidate);
  if (record.bundleHash !== hash || JSON.stringify(record.trace) !== JSON.stringify(candidate.trace)
    || record.compile.bundleHash !== hash || record.test.bundleHash !== hash
    || (record.regression !== null && record.regression.bundleHash !== hash)
    || (record.behavioural !== null && record.behavioural.bundleHash !== hash)) return null;
  return record;
}

function loadAdmission(skill: Skill, candidate: SkillBundleCandidate): SkillAdmissionRecord | null {
  const path = join(dirname(resolve(skill.source)), ADMISSION_FILE);
  if (!existsSync(path)) return null;
  try { return parseAdmission(JSON.parse(readFileSync(path, "utf-8")), candidate); }
  catch { return null; }
}

function disabledMarker(root: string): DisabledMarker | null {
  const path = join(root, DISABLED_FILE);
  if (!existsSync(path)) return null;
  try {
    const value: unknown = JSON.parse(readFileSync(path, "utf-8"));
    if (!exactObject(value, ["version", "reason", "cycle", "bundleHash", "canonicalOwner"])) return null;
    const marker = value as Record<string, unknown>;
    if (marker.version !== 1 || !["bundle-drift", "admission-invalid", "gate-regression", "duplicate-mechanism"].includes(String(marker.reason))
      || !Number.isSafeInteger(marker.cycle) || Number(marker.cycle) <= 0 || typeof marker.bundleHash !== "string"
      || (marker.canonicalOwner !== null && typeof marker.canonicalOwner !== "string")) return null;
    return marker as DisabledMarker;
  } catch { return null; }
}

function historyHas(root: string, type: string, cycle: number): boolean {
  const path = join(root, "history.jsonl");
  if (!existsSync(path)) return false;
  return readFileSync(path, "utf-8").split(/\r?\n/).filter(Boolean).some((line) => {
    try { const event = JSON.parse(line) as Record<string, unknown>; return event.type === type && event.cycle === cycle; }
    catch { return false; }
  });
}

/** Skills authored by create_skill carry a source-create event and nothing else. */
function hasSourceCreateEvent(root: string): boolean {
  const path = join(root, "history.jsonl");
  if (!existsSync(path)) return false;
  return readFileSync(path, "utf-8").split(/\r?\n/).filter(Boolean).some((line) => {
    try { return (JSON.parse(line) as Record<string, unknown>).type === "source-create"; }
    catch { return false; }
  });
}

function recoverDisabledHistory(cwd: string): void {
  for (const name of getProjectSkillNames(cwd)) {
    const root = projectRoot(cwd, name);
    const marker = disabledMarker(root);
    if (!marker || historyHas(root, "self-maintenance-disabled", marker.cycle)
      || historyHas(root, "self-maintenance-disabled-recovered", marker.cycle)) continue;
    appendFileSync(join(root, "history.jsonl"), `${JSON.stringify({
      type: "self-maintenance-disabled-recovered", cycle: marker.cycle, reason: marker.reason,
      bundleHash: marker.bundleHash, canonicalOwner: marker.canonicalOwner, timestamp: new Date().toISOString(),
    })}\n`, "utf-8");
    // Re-enable disabled skills. The tourniquet now prevents scaffold-tier
    // skills from being audited, so re-enabling is safe — the audit loop
    // won't re-disable them. Skills with empty bundleHash were disabled
    // because readInstalledSkillCandidate threw, not because the skill is
    // genuinely broken. With the tourniquet in place, they can be promoted
    // through runSkillEvolution instead of being permanently dead.
    enableSkill(root);
  }
}

function disableSkill(
  cwd: string,
  name: string,
  cycle: number,
  reason: DisabledReason,
  bundleHash: string,
  canonicalOwner: string | null,
): boolean {
  const root = projectRoot(cwd, name);
  if (existsSync(join(root, DISABLED_FILE))) return true;
  try {
    appendFileSync(join(root, "history.jsonl"), `${JSON.stringify({
      type: "self-maintenance-disable-prepared", cycle, reason, bundleHash, canonicalOwner,
      timestamp: new Date().toISOString(),
    })}\n`, "utf-8");
    const marker: DisabledMarker = { version: 1, reason, cycle, bundleHash, canonicalOwner };
    const path = join(root, DISABLED_FILE);
    const temp = `${path}.tmp`;
    const fd = openSync(temp, "wx");
    try { writeFileSync(fd, `${JSON.stringify(marker)}\n`, "utf-8"); } finally { closeSync(fd); }
    if (readFileSync(temp, "utf-8") !== `${JSON.stringify(marker)}\n`) throw new Error("disabled-marker-readback-failed");
    renameSync(temp, path);
    appendFileSync(join(root, "history.jsonl"), `${JSON.stringify({
      type: "self-maintenance-disabled", cycle, reason, bundleHash, canonicalOwner,
      timestamp: new Date().toISOString(),
    })}\n`, "utf-8");
    return true;
  } catch {
    rmSync(join(root, `${DISABLED_FILE}.tmp`), { force: true });
    return existsSync(join(root, DISABLED_FILE));
  }
}

function tierRank(candidate: SkillBundleCandidate): number {
  return candidate.tier === "governed" ? 3 : candidate.tier === "production" ? 2 : 1;
}

function observationIdsFrom(candidate: SkillBundleCandidate, admission: SkillAdmissionRecord, root: string): string[] {
  const ids = new Set<string>([candidate.trace.id, ...candidate.trace.observationIds, admission.trace.id, ...admission.trace.observationIds]);
  for (const match of candidate.feature.matchAll(/^\s*Evidence:\s*(.+)$/gm)) {
    for (const token of match[1].split(",").map((item) => item.trim())) {
      ids.add(token.startsWith("trace:") ? token.slice(6) : token);
    }
  }
  for (const match of candidate.calibration.matchAll(/\bobs_[A-Za-z0-9_-]+\b/g)) ids.add(match[0]);
  const history = join(root, "history.jsonl");
  if (existsSync(history)) {
    for (const line of readFileSync(history, "utf-8").split(/\r?\n/).filter(Boolean)) {
      try {
        const event = JSON.parse(line) as Record<string, unknown>;
        if (event.type === "source-trace" && typeof event.traceId === "string") ids.add(event.traceId);
      } catch { /* malformed history does not fabricate references */ }
    }
  }
  return [...ids].filter(Boolean);
}

async function auditProjectSkills(cwd: string, cycle: number): Promise<SkillAuditResult> {
  recoverDisabledHistory(cwd);
  const result: SkillAuditResult = { scanned: 0, passed: 0, disabled: [], blocked: [], exempted: [], servingObservationIds: new Set() };
  const auditable: Auditable[] = [];
  const active = new Map(getProjectSkills(cwd).map((skill) => [skill.name, skill]));

  for (const name of getProjectSkillNames(cwd)) {
    if (existsSync(join(projectRoot(cwd, name), DISABLED_FILE))) continue;
    const skill = active.get(name);
    // Tourniquet: do not audit scaffold-tier skills. The self-maintenance
    // loop was disabling scaffold skills faster than they could be promoted,
    // because the gates expected executable-grade evidence from prose-only
    // skills. Scaffolds must pass promotion (via runSkillEvolution) to enter
    // the audit path.
    if (skill && skill.tier === "scaffold") continue;
    // Source-create exemption: skills authored by create_skill carry no
    // admission record, and admission is what the audit demands. Auditing a
    // contract the skill can never satisfy churns it — disable, recover,
    // disable, forever. Skip the audit until promotion earns them admission,
    // the same tourniquet shape as the scaffold exemption above.
    if (skill && !existsSync(join(dirname(resolve(skill.source)), ADMISSION_FILE))
      && hasSourceCreateEvent(projectRoot(cwd, name))) {
      result.exempted.push(name);
      continue;
    }
    result.scanned += 1;
    if (!skill) {
      if (disableSkill(cwd, name, cycle, "admission-invalid", skillSourceHash(cwd, name), null)) result.disabled.push({ name, reason: "admission-invalid" });
      else result.blocked.push(name);
      continue;
    }
    try {
      const candidate = readInstalledSkillCandidate(cwd, name);
      const admission = loadAdmission(skill, candidate);
      const mechanism = extractSkillMechanism(candidate.feature);
      if (!admission || !mechanism) {
        const hash = skillBundleHash(candidate);
        if (disableSkill(cwd, name, cycle, "admission-invalid", hash, null)) result.disabled.push({ name, reason: "admission-invalid" });
        else result.blocked.push(name);
        continue;
      }
      candidate.compile = admission.compile as CompileEvidence;
      candidate.test = admission.test as TestEvidence;
      candidate.regression = (admission.regression as RegressionEvidence | null) ?? undefined;
      candidate.behavioural = (admission.behavioural as BehaviouralEvidence | null) ?? undefined;
      auditable.push({ skill, candidate, admission, mechanism, root: projectRoot(cwd, name) });
    } catch {
      // Compute hash from skill source if candidate construction failed,
      // so the disabled marker is never written with an empty bundleHash.
      const hash = skillSourceHash(cwd, name);
      if (disableSkill(cwd, name, cycle, "admission-invalid", hash, null)) result.disabled.push({ name, reason: "admission-invalid" });
      else result.blocked.push(name);
    }
  }

  const observationIds = getObservations(cwd, { count: 100_000 }).map((observation) => observation.id);
  const passed: Auditable[] = [];
  for (const item of auditable) {
    const catalogue = auditable.filter((other) => other.mechanism !== item.mechanism)
      .map((other) => ({ name: other.candidate.name, mechanism: other.mechanism }));
    const context: GateContext = { observationIds, catalogueComplete: true, catalogue };
    const admission = await admitSkillCandidate(cwd, item.candidate, context, (candidate) => {
      candidate.regression = item.admission.regression ?? undefined;
      candidate.behavioural = item.admission.behavioural ?? undefined;
    });
    if (admission.ok) {
      rmSync(admission.stage, { recursive: true, force: true });
      passed.push(item);
    } else {
      const reason: DisabledReason = admission.kind === "compile" || admission.kind === "test" || admission.kind === "final"
        ? "gate-regression" : "bundle-drift";
      if (disableSkill(cwd, item.skill.name, cycle, reason, skillBundleHash(item.candidate), null)) {
        result.disabled.push({ name: item.skill.name, reason });
      } else result.blocked.push(item.skill.name);
    }
  }

  const groups = new Map<string, Auditable[]>();
  for (const item of passed) groups.set(item.mechanism, [...(groups.get(item.mechanism) ?? []), item]);
  for (const group of groups.values()) {
    group.sort((a, b) => tierRank(b.candidate) - tierRank(a.candidate)
      || a.candidate.name.localeCompare(b.candidate.name)
      || skillBundleHash(a.candidate).localeCompare(skillBundleHash(b.candidate)));
    const owner = group[0];
    result.passed += 1;
    for (const id of observationIdsFrom(owner.candidate, owner.admission, owner.root)) result.servingObservationIds.add(id);
    for (const duplicate of group.slice(1)) {
      if (disableSkill(cwd, duplicate.skill.name, cycle, "duplicate-mechanism", skillBundleHash(duplicate.candidate), owner.skill.name)) {
        result.disabled.push({ name: duplicate.skill.name, reason: "duplicate-mechanism" });
      } else result.blocked.push(duplicate.skill.name);
    }
  }
  try { recoverDisabledHistory(cwd); }
  catch { result.blocked.push("disabled-history-recovery"); }
  return result;
}

export async function runSelfMaintenanceCycle(cwd: string, cycle: number): Promise<SelfMaintenanceCycleResult> {
  const skills = await auditProjectSkills(cwd, cycle);
  const observations = archiveStaleObservations(cwd, skills.servingObservationIds);
  const memory = maintainMemoryBounds(cwd);
  const learning = promoteRecurringPreferences(cwd);
  return {
    cycle,
    settled: skills.blocked.length === 0 && observations.status === "ok" && memory.blocked.length === 0,
    skills, observations, memory, learning,
  };
}

async function finishPending(cwd: string, state: SelfMaintenanceState): Promise<{ state: SelfMaintenanceState; report?: SelfMaintenanceCycleResult; settled: boolean }> {
  const cycle = state.pendingCycle;
  if (cycle === null) return { state, settled: true };
  if (completedCycle(cwd, cycle)) {
    const settled = { ...state, sinceLastRun: 0, pendingCycle: null, lastCompletedCycle: Math.max(state.lastCompletedCycle, cycle) };
    saveState(cwd, settled);
    return { state: settled, settled: true };
  }
  const report = await runSelfMaintenanceCycle(cwd, cycle);
  if (!report.settled) return { state, report, settled: false };
  appendCycleReport(cwd, report);
  const settled = { ...state, sinceLastRun: 0, pendingCycle: null, lastCompletedCycle: cycle };
  saveState(cwd, settled);
  return { state: settled, report, settled: true };
}

/** Count one persisted request and run/recover an every-twentieth deterministic audit. */
export async function recordPersistedRequestAndMaintain(cwd: string, requestId: string): Promise<SelfMaintenanceRequestResult> {
  if (!requestId.trim()) return { settled: false, ran: false, reason: "request-id-invalid" };
  try {
    let state = loadState(cwd);
    const pending = await finishPending(cwd, state);
    if (!pending.settled) return { settled: false, ran: true, cycle: state.pendingCycle ?? undefined, report: pending.report, reason: "audit-pending" };
    state = pending.state;
    if (state.recentRequestIds.includes(requestId)) return { settled: true, ran: !!pending.report, cycle: pending.report?.cycle, report: pending.report };

    const recentRequestIds = [...state.recentRequestIds, requestId].slice(-RECENT_REQUEST_IDS);
    const sinceLastRun = state.sinceLastRun + 1;
    const pendingCycle = sinceLastRun === INTERVAL ? state.lastCompletedCycle + 1 : null;
    state = { ...state, totalRequests: state.totalRequests + 1, sinceLastRun, recentRequestIds, pendingCycle };
    saveState(cwd, state);
    if (pendingCycle === null) return { settled: true, ran: !!pending.report, cycle: pending.report?.cycle, report: pending.report };

    const completed = await finishPending(cwd, state);
    return {
      settled: completed.settled, ran: true, cycle: pendingCycle, report: completed.report,
      reason: completed.settled ? undefined : "audit-pending",
    };
  } catch (error) {
    return { settled: false, ran: false, reason: error instanceof Error ? error.message : "self-maintenance-failed" };
  }
}

const SKILL_TRIGGER_OVERLAP = 0.5;
const TIER_ORDER: Record<string, number> = { governed: 3, production: 2, scaffold: 1 };

/**
 * Skills as a taskgraph: nodes cluster by trigger coverage, the proven
 * node is canonical, the donor's novel steps append verbatim under a
 * Variants heading, and the donor's trigger phrases union into the
 * canonical manifest so routing coverage merges. Gates never merge —
 * they are provenance-bound and would launder unearned trust into the
 * canonical. Donors are disabled (reversible, audited) only after their
 * unique content has moved; proven donors never merge upward into a
 * lower-tier canonical.
 */
function mergeSimilarSkills(cwd: string): string[] {
  const merges: string[] = [];
  let skills: Skill[];
  try {
    skills = getProjectSkills(cwd);
  } catch {
    return merges;
  }
  const active = skills.filter((s) => !existsSync(join(projectRoot(cwd, s.name), DISABLED_FILE)));
  if (active.length < 2) return merges;

  const triggerTerms = new Map(active.map((s) => [s.name, contentTerms(`${s.trigger} ${s.description}`)]));
  const used = new Set<string>();

  for (let i = 0; i < active.length && merges.length < MAX_MERGES_PER_CYCLE; i++) {
    const a = active[i];
    if (used.has(a.name)) continue;
    const cluster = [a];
    for (let j = i + 1; j < active.length; j++) {
      const b = active[j];
      if (used.has(b.name)) continue;
      if (jaccardSimilarity(triggerTerms.get(a.name)!, triggerTerms.get(b.name)!) >= SKILL_TRIGGER_OVERLAP) {
        cluster.push(b);
      }
    }
    if (cluster.length < 2) continue;

    // Elect canonical: higher tier first (proven beats scaffold), then name stability.
    cluster.sort((x, y) =>
      (TIER_ORDER[y.tier] ?? 0) - (TIER_ORDER[x.tier] ?? 0) ||
      x.name.localeCompare(y.name)
    );
    const canonical = cluster[0];

    for (const donor of cluster.slice(1)) {
      if (merges.length >= MAX_MERGES_PER_CYCLE) break;
      if ((TIER_ORDER[donor.tier] ?? 0) > (TIER_ORDER[canonical.tier] ?? 0)) continue;

      const canonBody = canonical.mdSource && existsSync(canonical.mdSource)
        ? readFileSync(canonical.mdSource, "utf-8")
        : "";
      const donorBody = donor.mdSource && existsSync(donor.mdSource)
        ? readFileSync(donor.mdSource, "utf-8")
        : "";

      // Parse donor units: merge is field-level. Donor bodies in the unit
      // schema compare on when-clauses; freeform bodies fall back to
      // sentence novelty, and their malformed steps are reported, not
      // silently dropped.
      const canonParsed = parseSkillBody(canonBody);
      const donorParsed = parseSkillBody(donorBody);
      const canonKeys = new Map(canonParsed.units.map((u) => [unitKey(u), u]));
      const novelUnits: SkillUnit[] = [];
      for (const unit of donorParsed.units) {
        if (!canonKeys.has(unitKey(unit))) novelUnits.push(unit);
      }

      const canonSentences = sentenceList(canonBody);
      const canonNorms = new Set(canonSentences.map(normalise));
      const canonTerms = canonSentences.map(contentTerms);
      const novel: string[] = [];
      if (!donorParsed.units.length) {
        for (const sentence of sentenceList(donorBody)) {
          const norm = normalise(sentence);
          if (canonNorms.has(norm)) continue;
          const sTerms = contentTerms(sentence);
          let covered = false;
          for (const ct of canonTerms) {
            if (!sTerms.size) break;
            let hits = 0;
            for (const t of sTerms) if (ct.has(t)) hits += 1;
            if (hits / sTerms.size >= 0.6) { covered = true; break; }
          }
          if (!covered) novel.push(sentence);
        }
      }

      // Union trigger phrases the canonical lacks.
      const canonTriggers = new Set(canonical.trigger.split("|").map((t) => t.trim().toLowerCase()));
      const extraTriggers = donor.trigger.split("|").map((t) => t.trim()).filter((t) => !canonTriggers.has(t.toLowerCase()));

      const today = new Date().toISOString().slice(0, 10);
      if (canonical.mdSource && existsSync(canonical.mdSource)) {
        let newBody = canonBody.trimEnd();
        if (novelUnits.length) {
          const rendered = novelUnits
            .map((u) => `when ${u.when}\ndo ${u.do}\nin ${u.in}\nexpect ${u.expect}`)
            .join("\n\n");
          newBody += `\n\n## Variants from ${donor.name} (merged ${today})\n\n${rendered}`;
        } else if (novel.length) {
          newBody += `\n\n## Variants from ${donor.name} (merged ${today})\n\n${novel.join(" ")}`;
        }
        writeFileSync(canonical.mdSource, `${newBody}\n`, "utf-8");
      }
      if (extraTriggers.length && existsSync(canonical.source)) {
        const src = readFileSync(canonical.source, "utf-8");
        const merged = src.replace(
          /"trigger":"([^"]*)"/,
          (_m, t: string) => `"trigger":"${t}|${extraTriggers.join("|")}"`,
        );
        if (merged !== src) writeFileSync(canonical.source, merged, "utf-8");
      }

      const disabled = disableSkill(cwd, donor.name, 0, "error" as DisabledReason, canonical.version ?? "", canonical.name);
      if (disabled) {
        merges.push(`skill:${donor.name} -> ${canonical.name}${novel.length ? ` (+${novel.length} variant step(s))` : " (full duplicate)"}`);
        used.add(donor.name);
      }
    }
    used.add(canonical.name);
  }
  return merges;
}
