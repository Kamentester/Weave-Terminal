import { existsSync, readFileSync, writeFileSync, mkdirSync, appendFileSync, renameSync, rmSync } from "fs";
import { dirname } from "path";
import { createHash, randomUUID } from "crypto";
import { appendLog } from "./memory.js";
import { createRuntimePaths } from "./runtime_paths.js";

/**
 * Typed observation ledger — append-only event log.
 *
 * Each observation has a type and a pattern_key for deterministic
 * promotion. No embeddings, no clustering. Just explicit keys.
 */

// ── Types ────────────────────────────────────────────────────────────────────

export type ObservationType = "correction" | "failure" | "success" | "decision" | "preference" | "trace";

export type TraceOutcome = "success" | "failure";

export interface TracePayload {
  readonly request: string;
  readonly steps: readonly string[];
  readonly observation_ids: readonly string[];
  readonly outcome: TraceOutcome;
  readonly final_output: string;
  readonly non_trivial: boolean;
}

export interface Observation {
  id: string;
  type: ObservationType;
  timestamp: string;
  session_id: string;
  summary: string;
  evidence?: string;
  lesson?: string;
  pattern_key: string;
  skill?: string;
  branch?: string;
  links: string[];
  trace?: TracePayload;
}

export interface MaintenanceTrigger {
  observationId: string;
  skillName: string;
  sessionId: string;
  type: "correction" | "failure";
  summary: string;
  evidence?: string;
}

export interface ObservationArchiveResult {
  status: "ok" | "blocked";
  scanned: number;
  archived: number;
  retained: number;
  reason?: string;
}

// ── Constants ────────────────────────────────────────────────────────────────

const OBSERVATION_TYPES = new Set<ObservationType>(["correction", "failure", "success", "decision", "preference", "trace"]);

// ── CRUD ─────────────────────────────────────────────────────────────────────

function ensureDir(path: string): void {
  const dir = dirname(path);
  if (!existsSync(dir)) {
    mkdirSync(dir, { recursive: true });
  }
}

/** Resolve the observations ledger path via the central runtime-path service. */
function obsPath(cwd: string): string {
  return createRuntimePaths(cwd).observationsLog;
}

/** Resolve the observations archive path via the central runtime-path service. */
function obsArchivePath(cwd: string): string {
  return createRuntimePaths(cwd).observationsArchive;
}

/**
 * Append a typed observation to the ledger.
 */
export function recordObservation(
  cwd: string,
  obs: Omit<Observation, "id" | "timestamp">
): Observation {
  ensureDir(obsPath(cwd));
  const entry: Observation = {
    ...obs,
    id: `obs_${Date.now().toString(36)}_${randomUUID().slice(0, 8)}`,
    timestamp: new Date().toISOString(),
  };
  appendFileSync(obsPath(cwd), JSON.stringify(entry) + "\n");
  // Disciplined log: every observation is audit-trailed, not just file writes.
  try {
    appendLog(cwd, `observe:${obs.type}`, `#${entry.id}`);
  } catch {
    // log.md may not exist yet (memory tree not scaffolded) — non-fatal
  }
  return entry;
}

/**
 * Record a bounded execution trace as a dedicated observation.
 */
export function recordExecutionTrace(
  cwd: string,
  input: {
    session_id: string;
    request: string;
    steps: string[];
    observation_ids: string[];
    outcome: TraceOutcome;
    final_output: string;
    non_trivial: boolean;
  }
): Observation {
  if (typeof input.session_id !== "string" || input.session_id.trim().length === 0) {
    throw new Error("Trace session_id must be a non-empty string.");
  }
  if (typeof input.request !== "string" || input.request.trim().length === 0) {
    throw new Error("Trace request must be a non-empty string.");
  }
  if (!Array.isArray(input.steps) || !input.steps.every((step) => typeof step === "string")) {
    throw new Error("Trace steps must be an array of strings.");
  }
  if (
    !Array.isArray(input.observation_ids) ||
    !input.observation_ids.every((id) => typeof id === "string")
  ) {
    throw new Error("Trace observation_ids must be an array of strings.");
  }
  if (new Set(input.observation_ids).size !== input.observation_ids.length) {
    throw new Error("Trace observation_ids must be unique.");
  }
  if (input.outcome !== "success" && input.outcome !== "failure") {
    throw new Error("Trace outcome must be either \"success\" or \"failure\".");
  }
  if (typeof input.final_output !== "string") {
    throw new Error("Trace final_output must be a string.");
  }
  if (input.outcome === "success" && input.final_output.trim().length === 0) {
    throw new Error("Trace final_output must be non-empty when outcome is \"success\".");
  }
  if (typeof input.non_trivial !== "boolean") {
    throw new Error("Trace non_trivial must be a boolean.");
  }

  const request = input.request.slice(0, 12_000);
  const steps = input.steps.slice(0, 100).map((step) => step.slice(0, 500));
  const observationIds = input.observation_ids.slice(0, 100);
  const finalOutput = input.final_output.slice(0, 12_000);
  const requestPreview = request.slice(0, 120);
  const normalisedRequest = request
    .trim()
    .toLowerCase()
    .replace(/\s+/g, "-")
    .slice(0, 50);

  return recordObservation(cwd, {
    type: "trace",
    session_id: input.session_id,
    summary: `Trace ${input.outcome}: ${requestPreview}`,
    pattern_key: `trace:request:${normalisedRequest}`,
    links: observationIds,
    trace: {
      request,
      steps,
      observation_ids: observationIds,
      outcome: input.outcome,
      final_output: finalOutput,
      non_trivial: input.non_trivial,
    },
  });
}

/**
 * Get recent observations, optionally filtered by type.
 */
export function getObservations(
  cwd: string,
  opts: { count?: number; type?: ObservationType; since?: string } = {}
): Observation[] {
  const file = obsPath(cwd);
  if (!existsSync(file)) return [];

  const lines = readFileSync(file, "utf-8").trim().split("\n").filter(Boolean);
  let obs = lines.map((l) => JSON.parse(l) as Observation);

  if (opts.type) {
    obs = obs.filter((o) => o.type === opts.type);
  }
  const since = opts.since;
  if (since) {
    obs = obs.filter((o) => o.timestamp >= since);
  }

  return obs.slice(-(opts.count ?? 20));
}

function validObservation(value: unknown): value is Observation {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const observation = value as Record<string, unknown>;
  if (typeof observation.id !== "string" || !observation.id
    || typeof observation.type !== "string" || !OBSERVATION_TYPES.has(observation.type as ObservationType)
    || typeof observation.timestamp !== "string" || !Number.isFinite(Date.parse(observation.timestamp))
    || typeof observation.session_id !== "string" || typeof observation.summary !== "string"
    || typeof observation.pattern_key !== "string" || !Array.isArray(observation.links)
    || !observation.links.every((link) => typeof link === "string")) return false;
  if (observation.skill !== undefined && typeof observation.skill !== "string") return false;
  if (observation.type === "trace" && observation.trace === undefined) return false;
  if (observation.trace !== undefined) {
    if (!observation.trace || typeof observation.trace !== "object" || Array.isArray(observation.trace)) return false;
    const trace = observation.trace as Record<string, unknown>;
    if (typeof trace.request !== "string" || !Array.isArray(trace.steps) || !trace.steps.every((step) => typeof step === "string")
      || !Array.isArray(trace.observation_ids) || !trace.observation_ids.every((id) => typeof id === "string")
      || (trace.outcome !== "success" && trace.outcome !== "failure")
      || typeof trace.final_output !== "string" || typeof trace.non_trivial !== "boolean") return false;
  }
  return true;
}

type ObservationArchiveFrame = {
  version: 1; operationId: string; path: string; byteLength: number; sha256: string; payloadBase64: string;
};

function digest(value: Buffer | string): string {
  return createHash("sha256").update(value).digest("hex");
}

function validArchiveFrame(value: unknown): value is ObservationArchiveFrame {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const frame = value as Record<string, unknown>;
  const expected = ["byteLength", "operationId", "path", "payloadBase64", "sha256", "version"];
  const keys = Object.keys(frame).sort();
  if (keys.length !== expected.length || !keys.every((key, index) => key === expected[index])
    || frame.version !== 1 || typeof frame.operationId !== "string" || typeof frame.path !== "string"
    || typeof frame.byteLength !== "number" || !Number.isSafeInteger(frame.byteLength) || frame.byteLength < 0
    || typeof frame.sha256 !== "string" || typeof frame.payloadBase64 !== "string") return false;
  const payload = Buffer.from(frame.payloadBase64, "base64");
  return payload.byteLength === frame.byteLength && digest(payload) === frame.sha256;
}

function hasArchiveOperation(path: string, operationId: string): boolean {
  if (!existsSync(path)) return false;
  return readFileSync(path, "utf-8").split("\n").some((line) => {
    if (!line) return false;
    try { const value: unknown = JSON.parse(line); return validArchiveFrame(value) && value.operationId === operationId; }
    catch { return false; }
  });
}

function atomicObservationWrite(path: string, content: string): void {
  const temp = `${path}.tmp`;
  try { writeFileSync(temp, content, "utf-8"); renameSync(temp, path); }
  catch (error) { rmSync(temp, { force: true }); throw error; }
}

/** Archive stale, unreferenced evidence before atomically reducing the active ledger. */
export function archiveStaleObservations(
  cwd: string,
  servingIds: ReadonlySet<string>,
  recentCount = 100,
): ObservationArchiveResult {
  const activePath = obsPath(cwd);
  if (!existsSync(activePath)) return { status: "ok", scanned: 0, archived: 0, retained: 0 };
  const original = readFileSync(activePath, "utf-8");
  const lines = original.split(/\n/).filter((line) => line.length > 0);
  const records: Array<{ line: string; observation: Observation }> = [];
  const ids = new Set<string>();
  try {
    for (const line of lines) {
      const value: unknown = JSON.parse(line);
      if (!validObservation(value) || ids.has(value.id)) throw new Error("observation-ledger-invalid");
      ids.add(value.id);
      records.push({ line, observation: value });
    }
  } catch {
    return { status: "blocked", scanned: lines.length, archived: 0, retained: lines.length, reason: "observation-ledger-invalid" };
  }

  const byId = new Map(records.map((record) => [record.observation.id, record.observation]));
  const resolved = new Set<string>();
  for (const { observation: decision } of records) {
    if (decision.type !== "decision") continue;
    for (const linkedId of decision.links) {
      const target = byId.get(linkedId);
      if (!target) continue;
      const sameSkill = (decision.skill ?? null) === (target.skill ?? null);
      const sameSession = !decision.session_id || decision.session_id === target.session_id;
      if (sameSkill && sameSession) resolved.add(linkedId);
    }
  }

  const recentStart = Math.max(0, records.length - Math.max(0, recentCount));
  const retained: typeof records = [];
  const archived: typeof records = [];
  records.forEach((record, index) => {
    const observation = record.observation;
    const protectedRecord = index >= recentStart || servingIds.has(observation.id) || observation.type === "decision";
    const unresolvedAuthority = (observation.type === "correction" || observation.type === "failure" || observation.type === "preference")
      && !resolved.has(observation.id);
    if (protectedRecord || unresolvedAuthority) retained.push(record);
    else if (resolved.has(observation.id) || observation.type === "trace" || observation.type === "success") archived.push(record);
    else retained.push(record);
  });
  if (archived.length === 0) return { status: "ok", scanned: records.length, archived: 0, retained: retained.length };

  const retainedBytes = retained.map((record) => record.line).join("\n") + (retained.length ? "\n" : "");
  const archivedBytes = Buffer.from(archived.map((record) => record.line).join("\n") + "\n", "utf-8");
  const operationId = digest(`observations.jsonl\0${original}\0${retainedBytes}`);
  const archivePath = obsArchivePath(cwd);
  ensureDir(archivePath);
  try {
    if (!hasArchiveOperation(archivePath, operationId)) {
      let prefix = "";
      if (existsSync(archivePath)) {
        const bytes = readFileSync(archivePath);
        if (bytes.byteLength > 0 && bytes[bytes.byteLength - 1] !== 0x0a) prefix = "\n";
      }
      const frame: ObservationArchiveFrame = {
        version: 1, operationId, path: "observations.jsonl", byteLength: archivedBytes.byteLength,
        sha256: digest(archivedBytes), payloadBase64: archivedBytes.toString("base64"),
      };
      appendFileSync(archivePath, `${prefix}${JSON.stringify(frame)}\n`, "utf-8");
      if (!hasArchiveOperation(archivePath, operationId)) throw new Error("observation-archive-verification-failed");
    }
    atomicObservationWrite(activePath, retainedBytes);
    return { status: "ok", scanned: records.length, archived: archived.length, retained: retained.length };
  } catch {
    return { status: "blocked", scanned: records.length, archived: 0, retained: records.length, reason: "observation-archive-write-failed" };
  }
}

/** Return the most recently matched executable skill in one durable session. */
export function findLatestSessionSkill(cwd: string, sessionId: string): string | null {
  if (!sessionId.trim()) return null;
  const observations = getObservations(cwd, { count: 10_000 });
  for (let index = observations.length - 1; index >= 0; index -= 1) {
    const observation = observations[index];
    if (observation.session_id === sessionId
      && observation.skill?.trim()
      && /^(?:success|failure):skill-invocation:/.test(observation.pattern_key)) {
      return observation.skill;
    }
  }
  return null;
}

/** Return the newest concrete adverse observation for one matched skill and session. */
export function findMaintenanceTrigger(
  cwd: string,
  sessionId: string,
  skillName: string,
): MaintenanceTrigger | null {
  if (!sessionId.trim() || !skillName.trim()) return null;
  const observations = getObservations(cwd, { count: 10_000 });
  const resolved = new Set(observations
    .filter((observation) => observation.type === "decision"
      && observation.pattern_key.startsWith("decision:skill-maintenance:"))
    .flatMap((observation) => observation.links));
  for (let index = observations.length - 1; index >= 0; index -= 1) {
    const observation = observations[index];
    if (resolved.has(observation.id)
      || (observation.type !== "correction" && observation.type !== "failure")
      || observation.session_id !== sessionId
      || observation.skill !== skillName
      || (!observation.summary.trim() && !observation.evidence?.trim())) continue;
    return {
      observationId: observation.id,
      skillName,
      sessionId,
      type: observation.type,
      summary: observation.summary,
      evidence: observation.evidence,
    };
  }
  return null;
}

/**
 * Count observations matching a pattern_key (optionally within a time window).
 */
export function countByPatternKey(
  cwd: string,
  patternKey: string,
  withinHours?: number
): number {
  const file = obsPath(cwd);
  if (!existsSync(file)) return 0;

  const lines = readFileSync(file, "utf-8").trim().split("\n").filter(Boolean);
  const cutoff = withinHours
    ? new Date(Date.now() - withinHours * 3600_000).toISOString()
    : undefined;

  return lines.filter((l) => {
    const obs = JSON.parse(l) as Observation;
    if (obs.pattern_key !== patternKey) return false;
    if (cutoff && obs.timestamp < cutoff) return false;
    return true;
  }).length;
}

/**
 * Get observations matching a pattern_key.
 */
export function findByPatternKey(
  cwd: string,
  patternKey: string,
  count = 5
): Observation[] {
  const file = obsPath(cwd);
  if (!existsSync(file)) return [];

  const lines = readFileSync(file, "utf-8").trim().split("\n").filter(Boolean);
  return lines
    .map((l) => JSON.parse(l) as Observation)
    .filter((o) => o.pattern_key === patternKey)
    .slice(-count);
}

// ── Pattern key helpers ──────────────────────────────────────────────────────

/**
 * Build a pattern key from components.
 * Format: type:domain:specific
 */
export function patternKey(type: ObservationType, domain: string, specific: string): string {
  return `${type}:${domain}:${specific}`.toLowerCase().replace(/\s+/g, "-");
}

/**
 * Extract domain from a pattern key.
 */
export function patternDomain(patternKey: string): string {
  const parts = patternKey.split(":");
  return parts[1] ?? "";
}
