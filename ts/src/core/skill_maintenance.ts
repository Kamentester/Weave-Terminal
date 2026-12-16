// Step 4 maintenance phase. The existing agent loop triggers one bounded round;
// skill_learning remains the owner of candidate parsing, staging and admission.

import {
  appendFileSync, closeSync, existsSync, lstatSync, mkdirSync, openSync, readFileSync, readdirSync,
  renameSync, rmSync, writeFileSync,
} from "fs";
import { randomUUID } from "crypto";
import { dirname, isAbsolute, join, relative, resolve, basename } from "path";
import { score } from "./directive_judge.js";
import { getObservations, recordObservation } from "./observations.js";
import {
  ADMISSION_FILE, admitSkillCandidate, buildMaintenanceCandidate, buildSkillGateContext, writeSkillAdmission,
  type BehaviourComparator, type SkillMaintenanceAttempt, type SkillMaintenanceInput,
  type SkillMaintenanceResult, type SkillMutationKind,
} from "./skill_learning.js";
import { createModelBehaviourComparator, type BehaviourComparisonResult } from "./skill_comparator.js";
import { findSkillFeature, getSkill, skillBundleFiles } from "./skills.js";
import { skillBundleHash, withStreamTimeout, SKILL_GEN_TIMEOUT_MS, type CandidateTrace, type GateReport, type SkillBundleCandidate } from "./skill_gates.js";
import type { Message, Provider } from "./types.js";

const MAX_PROVIDER_OUTPUT = 200 * 1024;
const HISTORY = "history.jsonl";
const CURRENT = "current.json";
const MUTATION_KINDS = new Set<SkillMutationKind>([
  "calibration-local", "feature-local", "execution-preserving", "append", "replace", "exception", "split",
  "delete-or-subsume", "extract-canonical-invariant", "status-quo",
]);

type Proposal = {
  id: string;
  kind: SkillMutationKind;
  rationale: string;
  candidate?: SkillBundleCandidate;
};
type Admitted = Proposal & {
  candidate: SkillBundleCandidate;
  stage: string;
  report: GateReport;
  measurement: BehaviourComparisonResult;
};

type Selector = { version: 1; revision: string; eventId: string; previousRevision: string | null };

function bounded(value: string, max = 2_000): string {
  return value.length <= max ? value : value.slice(0, max);
}

function skillRoot(cwd: string, name: string): string {
  const root = resolve(cwd, ".weave", "skills");
  const path = resolve(root, name);
  const rel = relative(root, path);
  if (!rel || rel.startsWith("..") || isAbsolute(rel)
    || (existsSync(path) && !lstatSync(path).isDirectory())) throw new Error("maintenance-skill-path-invalid");
  return path;
}

function historyEvents(path: string): Array<Record<string, unknown>> {
  if (!existsSync(path)) return [];
  return readFileSync(path, "utf-8").split(/\r?\n/).filter(Boolean).flatMap((line) => {
    try {
      const value: unknown = JSON.parse(line);
      return value && typeof value === "object" && !Array.isArray(value) ? [value as Record<string, unknown>] : [];
    } catch { return []; }
  });
}

function appendHistory(root: string, event: Record<string, unknown>): void {
  appendFileSync(join(root, HISTORY), `${JSON.stringify({ ...event, timestamp: new Date().toISOString() })}\n`, "utf-8");
}

function selector(root: string): Selector | null {
  const path = join(root, CURRENT);
  if (!existsSync(path)) return null;
  const value = JSON.parse(readFileSync(path, "utf-8")) as Selector;
  return value;
}

function reconcileHistory(root: string): void {
  const current = selector(root);
  if (!current) return;
  const eventPrefix = current.eventId.startsWith("promotion-") ? "promotion" : "maintenance";
  const committed = historyEvents(join(root, HISTORY)).some((event) =>
    (event.type === `${eventPrefix}-committed` || event.type === `${eventPrefix}-committed-recovered`)
      && event.eventId === current.eventId);
  if (!committed) appendHistory(root, { type: `${eventPrefix}-committed-recovered`, eventId: current.eventId, revision: current.revision });
}

export function readInstalledSkillCandidate(cwd: string, name: string): SkillBundleCandidate {
  const skill = getSkill(name, cwd);
  if (!skill || skill.scope !== "project") throw new Error("maintenance-champion-unavailable");
  const bundleDir = dirname(resolve(skill.source));
  const root = skillRoot(cwd, name);
  const events = historyEvents(join(root, HISTORY));
  const sourceEvent = events.find((event) => (event.type === "source-trace" || event.type === "source-candidate")
    && typeof event.traceId === "string");
  let trace: CandidateTrace;
  let admittedTrace: CandidateTrace | null = null;
  try {
    const admission = JSON.parse(readFileSync(join(bundleDir, ADMISSION_FILE), "utf-8")) as { trace?: Partial<CandidateTrace> };
    const value = admission.trace;
    if (value && typeof value.id === "string" && typeof value.request === "string"
      && Array.isArray(value.steps) && value.steps.every((step) => typeof step === "string")
      && Array.isArray(value.observationIds) && value.observationIds.every((id) => typeof id === "string")
      && (value.outcome === "success" || value.outcome === "failure") && typeof value.sessionId === "string") {
      admittedTrace = value as CandidateTrace;
    }
  } catch { /* source history remains the compatibility fallback */ }
  if (admittedTrace) {
    trace = admittedTrace;
  } else if (sourceEvent && typeof sourceEvent.traceId === "string") {
    const embedded = sourceEvent.trace as Partial<CandidateTrace> | undefined;
    if (embedded && embedded.id === sourceEvent.traceId && typeof embedded.request === "string"
      && Array.isArray(embedded.steps) && embedded.steps.every((step) => typeof step === "string")
      && Array.isArray(embedded.observationIds) && embedded.observationIds.every((id) => typeof id === "string")
      && (embedded.outcome === "success" || embedded.outcome === "failure") && typeof embedded.sessionId === "string") {
      trace = embedded as CandidateTrace;
    } else {
      const observation = getObservations(cwd, { count: 10_000 }).find((entry) => entry.id === sourceEvent.traceId);
      if (!observation?.trace) throw new Error("maintenance-trace-observation-unavailable");
      trace = {
        id: observation.id, request: observation.trace.request, steps: [...observation.trace.steps],
        observationIds: [...observation.trace.observation_ids], outcome: observation.trace.outcome,
        sessionId: observation.session_id,
      };
    }
  } else {
    // Model-authored skills (created via the create_skill tool) have no
    // distillation trace; synthesise a stable one from the source-create event so
    // maintenance and promotion can still load and mutate them. The id derives
    // from the fixed creation timestamp, so it is stable across maintenance runs.
    const createEvent = events.find((event) => event.type === "source-create");
    if (!createEvent) throw new Error("maintenance-source-trace-unavailable");
    const ts = typeof createEvent.timestamp === "string" ? createEvent.timestamp : new Date().toISOString();
    trace = {
      id: `create:${skill.name}:${ts}`, request: skill.description, steps: ["create_skill"],
      observationIds: [], outcome: "success",
      sessionId: typeof createEvent.sessionId === "string" ? createEvent.sessionId : "",
    };
  }
  const testsDir = join(bundleDir, "tests");
  const tests = existsSync(testsDir) ? readdirSync(testsDir, { withFileTypes: true })
    .filter((entry) => entry.isFile() && entry.name.endsWith(".test.ts"))
    .sort((a, b) => a.name.localeCompare(b.name))
    .map((entry) => ({ path: `tests/${entry.name}`, source: readFileSync(join(testsDir, entry.name), "utf-8") })) : [];
  const f = skillBundleFiles(skill.name);
  const executable = join(bundleDir, f.executable);
  const featurePath = findSkillFeature(bundleDir, skill.name);
  if (!featurePath) throw new Error("maintenance-bundle-incomplete");
  // Reconcile the champion feature's Evidence lines to the trace id in-memory so
  // propose and the evidence gate see a consistent provenance anchor. For
  // source-trace skills this is a no-op; for synthesised create_skill traces it
  // rewrites the model's placeholder trace references.
  const rawFeature = readFileSync(featurePath, "utf-8");
  const feature = /^\s*Evidence:/m.test(rawFeature)
    ? rawFeature.replace(/^(\s*Evidence:\s*trace:)[^\n,]+/gm, `$1${trace.id}`)
    : rawFeature;
  return {
    name: skill.name, tier: skill.tier, manifest: {
      name: skill.name, description: skill.description, trigger: skill.trigger,
      fast_path: skill.fast_path, gates: [...skill.gates], tier: skill.tier,
    },
    calibration: readFileSync(join(bundleDir, f.calibration), "utf-8"),
    feature,
    executable: existsSync(executable) ? readFileSync(executable, "utf-8") : "",
    executableFile: existsSync(executable) ? f.executable : "",
    trace,
    tests,
  };
}

async function hidden(provider: Provider, model: string, messages: Message[]): Promise<string> {
  let text = "";
  for await (const event of withStreamTimeout(
    provider.stream_completion({ messages, tools: [], model, thinking: "off" }),
    SKILL_GEN_TIMEOUT_MS, "maintenance",
  )) {
    if (event.type === "error") throw new Error("maintenance-provider-error");
    if (event.type === "tool_call_start" || event.type === "tool_call_delta" || event.type === "tool_call_end") {
      throw new Error("maintenance-tool-event");
    }
    if (event.type === "text") {
      text += event.content ?? "";
      if (Buffer.byteLength(text, "utf-8") > MAX_PROVIDER_OUTPUT) throw new Error("maintenance-output-too-large");
    }
  }
  if (!text.trim()) throw new Error("maintenance-output-empty");
  return text;
}

function exactObject(value: unknown, keys: string[]): value is Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const actual = Object.keys(value).sort();
  return actual.length === keys.length && actual.every((key, index) => key === [...keys].sort()[index]);
}

function parseProposals(
  source: string,
  champion: SkillBundleCandidate,
  max: number,
  targetTier: SkillBundleCandidate["tier"] = champion.tier,
): Proposal[] {
  let value: unknown;
  try { value = JSON.parse(source); } catch { throw new Error("maintenance-json-invalid"); }
  if (!exactObject(value, ["mutations"]) || !Array.isArray(value.mutations)
    || value.mutations.length < 3 || value.mutations.length > max) throw new Error("maintenance-mutation-count-invalid");
  const ids = new Set<string>();
  return value.mutations.map((raw) => {
    if (!exactObject(raw, ["id", "kind", "rationale", "candidate"])
      || typeof raw.id !== "string" || !/^[a-z0-9][a-z0-9_-]{0,63}$/.test(raw.id)
      || ids.has(raw.id) || !MUTATION_KINDS.has(raw.kind as SkillMutationKind)
      || typeof raw.rationale !== "string" || !raw.rationale.trim() || raw.rationale.length > 2_000) {
      throw new Error("maintenance-mutation-schema-invalid");
    }
    ids.add(raw.id);
    const kind = raw.kind as SkillMutationKind;
    if (kind === "status-quo") {
      if (raw.candidate !== null) throw new Error("maintenance-status-quo-candidate");
      return { id: raw.id, kind, rationale: raw.rationale };
    }
    if (raw.candidate === null) throw new Error("maintenance-candidate-missing");
    return {
      id: raw.id, kind, rationale: raw.rationale,
      candidate: buildMaintenanceCandidate(raw.candidate, { name: champion.name, tier: targetTier }, champion.trace),
    };
  });
}

async function propose(
  input: Pick<SkillMaintenanceInput, "provider" | "model">,
  champion: SkillBundleCandidate,
  max: number,
  trigger: unknown,
  targetTier: SkillBundleCandidate["tier"] = champion.tier,
): Promise<Proposal[]> {
  const text = await hidden(input.provider, input.model, [
    {
      role: "system",
      content: `Return only strict JSON {"mutations":[...]}, with 3-${max} entries. Every entry has exactly id,kind,rationale,candidate. Allowed kinds: ${[...MUTATION_KINDS].join(", ")}. status-quo requires candidate:null. Every other candidate is a complete object with exactly description,trigger,fast_path,calibration,feature,executable,tests; executable exports register and check_<rule> functions but never manifest. Preserve every Evidence: trace:${champion.trace.id}, rule, scenario and pass/fail test unless the trigger evidence requires a gated change. ${targetTier !== champion.tier ? `This is recurrence-gated promotion to ${targetTier}; propose only bounded candidates intended to improve measured behaviour while preserving every control.` : ""} No patches or extra keys.`,
    },
    {
      role: "user",
      content: JSON.stringify({
        trigger,
        target_tier: targetTier,
        champion: {
          description: champion.manifest.description, trigger: champion.manifest.trigger,
          fast_path: champion.manifest.fast_path, calibration: bounded(champion.calibration, 20_000),
          feature: bounded(champion.calibration, 30_000), executable: bounded(champion.executable, 100_000),
          tests: champion.tests,
        },
      }),
    },
  ]);
  return parseProposals(text, champion, max, targetTier);
}

function copyBundle(source: string, target: string): void {
  mkdirSync(target, { recursive: false });
  const f = skillBundleFiles(basename(source));
  const feature = findSkillFeature(source, basename(source));
  if (!feature || !existsSync(join(source, f.calibration))) throw new Error("maintenance-copy-incomplete");
  writeExclusive(join(target, f.calibration), readFileSync(join(source, f.calibration), "utf-8"));
  writeExclusive(join(target, basename(feature)), readFileSync(feature, "utf-8"));
  if (existsSync(join(source, f.executable))) {
    writeExclusive(join(target, f.executable), readFileSync(join(source, f.executable), "utf-8"));
  }
  const admission = join(source, ADMISSION_FILE);
  if (existsSync(admission)) writeExclusive(join(target, ADMISSION_FILE), readFileSync(admission, "utf-8"));
  const tests = join(source, "tests");
  if (!existsSync(tests)) return;
  for (const entry of readdirSync(tests, { withFileTypes: true })) {
    if (!entry.isFile() || !entry.name.endsWith(".test.ts")) continue;
    writeExclusive(join(target, "tests", entry.name), readFileSync(join(tests, entry.name), "utf-8"));
  }
}

function writeExclusive(path: string, content: string): void {
  mkdirSync(dirname(path), { recursive: true });
  const fd = openSync(path, "wx");
  try { writeFileSync(fd, content, "utf-8"); } finally { closeSync(fd); }
  if (readFileSync(path, "utf-8") !== content) throw new Error("maintenance-readback-mismatch");
}

function proxy(candidate: SkillBundleCandidate): number {
  const result = score(candidate.calibration);
  return result.total / Math.max(result.words, 1);
}

function comparableScenarioCount(candidate: SkillBundleCandidate): number {
  return (candidate.calibration.match(/^(?:^|\n)\s*\d+\.\s+\S/gm) ?? []).length;
}

function commitRevision(
  input: Pick<SkillMaintenanceInput, "cwd">,
  champion: SkillBundleCandidate,
  selected: Admitted,
  provenance: { kind: "maintenance" | "promotion"; triggerId: string },
): { eventId: string; historyPending: boolean } {
  const root = skillRoot(input.cwd, champion.name);
  const initialSelector = existsSync(join(root, CURRENT)) ? readFileSync(join(root, CURRENT), "utf-8") : null;
  const currentChampion = readInstalledSkillCandidate(input.cwd, champion.name);
  if (skillBundleHash(currentChampion) !== skillBundleHash(champion)) throw new Error("champion-changed");
  const currentSelector = existsSync(join(root, CURRENT)) ? readFileSync(join(root, CURRENT), "utf-8") : null;
  if (currentSelector !== initialSelector) throw new Error("champion-selector-changed");

  const revisions = join(root, "revisions");
  mkdirSync(revisions, { recursive: true });
  const championHash = skillBundleHash(champion);
  const oldRevision = join(revisions, championHash);
  if (!existsSync(oldRevision)) {
    const preparing = join(revisions, `.prepare-${randomUUID()}`);
    try {
      copyBundle(dirname(resolve(getSkill(champion.name, input.cwd)!.source)), preparing);
      renameSync(preparing, oldRevision);
    } catch (error) {
      rmSync(preparing, { recursive: true, force: true });
      throw error;
    }
  }
  const newHash = selected.report.bundleHash;
  if (newHash === championHash) throw new Error("candidate-unchanged");
  writeSkillAdmission(selected.stage, selected.candidate, selected.report);
  const eventId = `${provenance.kind}-${randomUUID()}`;
  const newRevision = join(revisions, newHash);
  if (existsSync(newRevision)) rmSync(selected.stage, { recursive: true, force: true });
  else renameSync(selected.stage, newRevision);
  appendHistory(root, {
    type: `${provenance.kind}-prepared`, eventId, triggerId: provenance.triggerId,
    oldHash: championHash, newHash, mutationId: selected.id, mutationKind: selected.kind,
    meanDelta: selected.measurement.meanDelta,
    gates: selected.report.results.map((gate) => ({ gate: gate.gate, status: gate.status, code: gate.code })),
  });

  const beforeCommit = existsSync(join(root, CURRENT)) ? readFileSync(join(root, CURRENT), "utf-8") : null;
  if (beforeCommit !== initialSelector) throw new Error("champion-selector-changed");
  const previous = selector(root)?.revision ?? championHash;
  const next: Selector = { version: 1, revision: newHash, eventId, previousRevision: previous };
  const temp = join(root, `.current-${randomUUID()}.tmp`);
  const bytes = `${JSON.stringify(next)}\n`;
  try {
    writeExclusive(temp, bytes);
    renameSync(temp, join(root, CURRENT));
  } catch (error) {
    rmSync(temp, { force: true });
    throw error;
  }
  let historyPending = false;
  try { appendHistory(root, { type: `${provenance.kind}-committed`, eventId, revision: newHash }); }
  catch { historyPending = true; }
  return { eventId, historyPending };
}

function audit(
  input: Pick<SkillMaintenanceInput, "cwd" | "sessionId">,
  operation: "maintenance" | "promotion",
  skillName: string,
  triggerId: string,
  disposition: SkillMaintenanceResult["disposition"],
  reasons: string[],
): void {
  try {
    recordObservation(input.cwd, {
      type: "decision", session_id: input.sessionId, skill: skillName,
      summary: bounded(`Skill ${operation} ${disposition}: ${reasons.join(", ")}`, 500),
      pattern_key: `decision:skill-${operation}:${skillName}:${disposition}`,
      links: triggerId ? [triggerId] : [], lesson: bounded(reasons.join("\n"), 5_000),
    });
  } catch { /* post-answer audit remains best effort */ }
}

interface SkillEvolutionInput {
  cwd: string;
  sessionId: string;
  skillName: string;
  provider: Provider;
  model: string;
  comparator?: BehaviourComparator;
  maxMutations?: number;
}

interface SkillEvolutionConfig {
  kind: "maintenance" | "promotion";
  triggerId: string;
  triggerContext: unknown;
  sourceTiers: SkillBundleCandidate["tier"][];
  targetTier?: SkillBundleCandidate["tier"];
}

export interface SkillPromotionInput extends SkillEvolutionInput {
  successSessions: string[];
  triggerObservationId: string;
}

/** Shared bounded mutation, comparison, admission, and atomic selection phase. */
async function runSkillEvolution(
  input: SkillEvolutionInput,
  config: SkillEvolutionConfig,
): Promise<SkillMaintenanceResult> {
  const attempts: SkillMaintenanceAttempt[] = [];
  const admitted: Admitted[] = [];
  const reject = (reasons: string[]): SkillMaintenanceResult => {
    audit(input, config.kind, input.skillName, config.triggerId, "rejected", reasons);
    return { disposition: "rejected", championName: input.skillName, attempts, reasons };
  };
  try {
    const max = input.maxMutations ?? 3;
    if (!Number.isInteger(max) || max < 3 || max > 5) return reject([`${config.kind}-budget-invalid`]);
    const champion = readInstalledSkillCandidate(input.cwd, input.skillName);
    if (!config.sourceTiers.includes(champion.tier)) {
      return { disposition: "not-triggered", championName: champion.name, attempts, reasons: [`tier-not-${config.kind}`] };
    }
    const root = skillRoot(input.cwd, champion.name);
    reconcileHistory(root);
    const targetTier = config.targetTier ?? champion.tier;
    const proposals = await propose(input, champion, max, config.triggerContext, targetTier);
    const comparator: BehaviourComparator = input.comparator ?? createModelBehaviourComparator(input.provider, input.model);
    const observationIds = getObservations(input.cwd, { count: 10_000 }).map((entry) => entry.id);
    const context = buildSkillGateContext(input.cwd, observationIds, champion.name);

    for (const proposal of proposals) {
      if (!proposal.candidate) {
        attempts.push({ id: proposal.id, kind: proposal.kind, status: "status-quo", reasons: [] });
        continue;
      }
      let measurement: BehaviourComparisonResult | undefined;
      const admission = await admitSkillCandidate(input.cwd, proposal.candidate, context, async (candidate) => {
        measurement = await comparator.compare(champion, candidate);
        candidate.behavioural = measurement.behavioural;
        candidate.regression = measurement.regression;
      });
      if (!admission.ok || !measurement) {
        const reasons = admission.ok ? ["comparison-unavailable"] : admission.reasons;
        attempts.push({ id: proposal.id, kind: proposal.kind, status: "rejected", reasons });
        try { appendHistory(root, { type: `${config.kind}-candidate-rejected`, mutationId: proposal.id, mutationKind: proposal.kind, reasons }); } catch { /* terminal selection remains gate-owned */ }
        if (admission.ok) rmSync(admission.stage, { recursive: true, force: true });
        continue;
      }
      admitted.push({ ...proposal, candidate: proposal.candidate, stage: admission.stage, report: admission.report, measurement });
      attempts.push({ id: proposal.id, kind: proposal.kind, status: "admitted", reasons: [] });
    }

    admitted.sort((a, b) => b.measurement.meanDelta - a.measurement.meanDelta
      || proxy(b.candidate) - proxy(a.candidate) || a.id.localeCompare(b.id));
    const championProxy = proxy(champion);
    const selected = admitted.find((candidate) => candidate.measurement.meanDelta > 0
      || (candidate.measurement.meanDelta === 0 && proxy(candidate.candidate) > championProxy));
    if (!selected) {
      appendHistory(root, { type: `${config.kind}-status-quo`, triggerId: config.triggerId, reason: "no-verified-win" });
      audit(input, config.kind, champion.name, config.triggerId, "status-quo", ["no-verified-win"]);
      return { disposition: "status-quo", championName: champion.name, attempts, reasons: ["no-verified-win"] };
    }
    const commit = commitRevision(input, champion, selected, { kind: config.kind, triggerId: config.triggerId });
    for (const candidate of admitted) {
      if (candidate === selected) continue;
      try { rmSync(candidate.stage, { recursive: true, force: true }); } catch { /* selection already committed */ }
    }
    const selectedAttempt = attempts.find((attempt) => attempt.id === selected.id);
    if (selectedAttempt) selectedAttempt.status = "selected";
    const reasons = commit.historyPending ? ["installed", "history-commit-pending"] : ["installed"];
    audit(input, config.kind, champion.name, config.triggerId, "installed", reasons);
    return {
      disposition: "installed", championName: champion.name, selectedMutationId: selected.id,
      attempts, reasons,
    };
  } catch (error) {
    for (const candidate of admitted) {
      try { if (existsSync(candidate.stage)) rmSync(candidate.stage, { recursive: true, force: true }); } catch { /* owned stage */ }
    }
    return reject([error instanceof Error ? error.message : `${config.kind}-failed`]);
  }
}



/** Run one finite, hidden maintenance round. Never throws to the agent loop. */
export async function runSkillMaintenance(input: SkillMaintenanceInput): Promise<SkillMaintenanceResult> {
  if (input.trigger.skillName.trim() === "" || input.trigger.sessionId !== input.sessionId) {
    return { disposition: "rejected", championName: input.trigger.skillName, attempts: [], reasons: ["maintenance-trigger-invalid"] };
  }
  return runSkillEvolution(
    { ...input, skillName: input.trigger.skillName },
    {
      kind: "maintenance", triggerId: input.trigger.observationId, triggerContext: input.trigger,
      sourceTiers: ["production", "governed"],
    },
  );
}

/** Attempt one recurrence-gated scaffold promotion through the same bounded champion pipeline. */
export async function runSkillPromotion(input: SkillPromotionInput): Promise<SkillMaintenanceResult> {
  const sessions = [...new Set(input.successSessions.filter(Boolean))].sort();
  if (!input.skillName.trim() || sessions.length < 2 || !input.triggerObservationId.trim()) {
    return { disposition: "rejected", championName: input.skillName, attempts: [], reasons: ["promotion-trigger-invalid"] };
  }
  try {
    const champion = readInstalledSkillCandidate(input.cwd, input.skillName);
    if (champion.tier !== "scaffold") {
      return { disposition: "not-triggered", championName: input.skillName, attempts: [], reasons: ["tier-not-promotion"] };
    }
    const root = skillRoot(input.cwd, input.skillName);
    const sessionSet = sessions.join(",");
    const championHash = skillBundleHash(champion);
    const priorEvents = historyEvents(join(root, HISTORY));
    const alreadyAttempted = priorEvents.some((event) =>
      event.type === "promotion-deferred" && event.session_set === sessionSet && event.champion_hash === championHash);
    if (alreadyAttempted) {
      return { disposition: "not-triggered", championName: input.skillName, attempts: [], reasons: ["promotion-already-attempted"] };
    }
    if (comparableScenarioCount(champion) < 5) {
      const reasons = ["promotion-controls-insufficient"];
      appendHistory(root, {
        type: "promotion-deferred", status: "recurrence-ready", session_set: sessionSet,
        champion_hash: championHash, reasons,
      });
      return { disposition: "rejected", championName: input.skillName, attempts: [], reasons };
    }
    const result = await runSkillEvolution(input, {
      kind: "promotion", triggerId: input.triggerObservationId,
      triggerContext: { type: "recurrence", success_sessions: sessions },
      sourceTiers: ["scaffold"], targetTier: "production",
    });
    if (result.disposition !== "installed") {
      appendHistory(root, {
        type: "promotion-deferred", status: "recurrence-ready", session_set: sessionSet,
        champion_hash: championHash, reasons: result.reasons,
      });
    }
    return result;
  } catch (error) {
    const reason = error instanceof Error ? error.message : "promotion-failed";
    const isChampionUnavailable = reason.includes("source-trace-unavailable") || reason.includes("champion-unavailable") || reason.includes("maintenance-champion-unavailable");
    return {
      disposition: "rejected", championName: input.skillName, attempts: [],
      reasons: [isChampionUnavailable ? "champion-unavailable" : reason],
    };
  }
}
