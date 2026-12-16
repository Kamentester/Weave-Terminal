import { existsSync, readFileSync, writeFileSync, renameSync, rmSync, appendFileSync, mkdirSync } from "fs";
import { join, dirname } from "path";
import { createRuntimePaths } from "./runtime_paths.js";

/**
 * Session continuity — persistent session store.
 *
 * JSONL for v1. Each session is one line. Continuity suggests where
 * to look; it does not replace reading files.
 */

// ── Types ────────────────────────────────────────────────────────────────────

export interface SessionRecord {
  session_id: string;
  started_at: string;
  updated_at: string;
  cwd: string;
  model: string;
  summary: string;
  message_count: number;
  files_changed: string[];
  last_user_message: string;
  /** Path to the full per-session log under .weave/sessions/, written on end. */
  log_file?: string;
}

// ── Storage ──────────────────────────────────────────────────────────────────

function ensureDir(cwd: string): void {
  const dir = dirname(createRuntimePaths(cwd).sessionsLog);
  if (!existsSync(dir)) {
    mkdirSync(dir, { recursive: true });
  }
}

function filePath(cwd: string): string {
  return createRuntimePaths(cwd).sessionsLog;
}

// ── CRUD ─────────────────────────────────────────────────────────────────────

/**
 * Create a new session record and append to the store.
 */
export function createSession(
  cwd: string,
  opts: { session_id: string; model: string }
): SessionRecord {
  ensureDir(cwd);
  const now = new Date().toISOString();
  const record: SessionRecord = {
    session_id: opts.session_id,
    started_at: now,
    updated_at: now,
    cwd,
    model: opts.model,
    summary: "",
    message_count: 0,
    files_changed: [],
    last_user_message: "",
  };
  appendFileSync(filePath(cwd), JSON.stringify(record) + "\n");
  return record;
}

/**
 * Update an existing session record (atomic write: tmp + rename).
 * Non-atomic writeFileSync would lose data under concurrent access —
 * a reader could see a half-written file or a stale view could clobber a
 * concurrent update. The tmp-then-rename pattern (already used by
 * memory.ts and run_state.ts) makes the update crash-safe and race-resistant.
 */
export function updateSession(cwd: string, record: SessionRecord): void {
  const file = filePath(cwd);
  if (!existsSync(file)) return;

  const lines = readFileSync(file, "utf-8").trim().split("\n").filter(Boolean);
  const updated = lines.map((l) => {
    const parsed = JSON.parse(l) as SessionRecord;
    if (parsed.session_id === record.session_id) {
      return JSON.stringify({ ...record, updated_at: new Date().toISOString() });
    }
    return l;
  });

  const tmp = `${file}.tmp`;
  try {
    writeFileSync(tmp, updated.join("\n") + "\n", "utf-8");
    renameSync(tmp, file);
  } catch (err) {
    try { rmSync(tmp, { force: true }); } catch { /* tmp may not exist */ }
    throw err;
  }
}

/**
 * Get all sessions for a project, newest last.
 */
export function getSessions(cwd: string, count = 20): SessionRecord[] {
  const file = filePath(cwd);
  if (!existsSync(file)) return [];

  const lines = readFileSync(file, "utf-8").trim().split("\n").filter(Boolean);
  return lines
    .map((l) => JSON.parse(l) as SessionRecord)
    .slice(-count);
}

/**
 * Get the most recent session.
 */
export function getLatestSession(cwd: string): SessionRecord | null {
  const sessions = getSessions(cwd, 1);
  return sessions.length > 0 ? sessions[0] : null;
}

/**
 * Get sessions matching a query (searches summary and last_user_message).
 */
export function searchSessions(cwd: string, query: string, count = 5): SessionRecord[] {
  const sessions = getSessions(cwd, 50);
  const queryLower = query.toLowerCase();

  return sessions
    .filter((s) => {
      const searchable = `${s.summary} ${s.last_user_message}`.toLowerCase();
      return searchable.includes(queryLower);
    })
    .slice(-count);
}

/**
 * Prune old sessions, keeping the most recent N.
 */
export function pruneSessions(cwd: string, keep = 50): void {
  const file = filePath(cwd);
  if (!existsSync(file)) return;

  const lines = readFileSync(file, "utf-8").trim().split("\n").filter(Boolean);
  if (lines.length <= keep) return;

  const pruned = lines.slice(-keep);
  writeFileSync(file, pruned.join("\n") + "\n", "utf-8");
}

// ── Progress ledger ───────────────────────────────────────────────────────────

function progressPath(cwd: string): string {
  return createRuntimePaths(cwd).progressFile;
}

/** Read the progress ledger. Returns an array of completed-task lines, or empty. */
export function readProgress(cwd: string): string[] {
  const file = progressPath(cwd);
  if (!existsSync(file)) return [];
  return readFileSync(file, "utf-8").trim().split("\n").filter(Boolean);
}

/** Append one line per completed task. */
export function appendProgress(cwd: string, line: string): void {
  ensureDir(cwd);
  appendFileSync(progressPath(cwd), line + "\n", "utf-8");
}

/** Clear the progress ledger (call on session end or clean start). */
export function clearProgress(cwd: string): void {
  const file = progressPath(cwd);
  if (existsSync(file)) rmSync(file, { force: true });
}

/**
 * Build a brief, user-facing greeting for session return.
 * Reads recent sessions and observations to construct a friendly summary.
 * Returns null if there's nothing to greet with (first-ever session).
 */
export function buildGreeting(cwd: string, currentSessionId: string): string | null {
  const sessions = getSessions(cwd, 5);
  const previous = sessions.filter((s) => s.session_id !== currentSessionId);
  if (previous.length === 0) return null;

  const latest = previous[previous.length - 1];
  const parts: string[] = [];

  // Date of last session
  const date = latest.started_at ? latest.started_at.slice(0, 10) : "recently";
  parts.push(`Welcome back. Last session (${date})`);

  // Summary if available
  if (latest.summary) {
    parts.push(`: ${latest.summary}`);
  } else if (latest.last_user_message) {
    parts.push(`: last request was "${latest.last_user_message.slice(0, 80)}${latest.last_user_message.length > 80 ? "..." : ""}"`);
  } else {
    parts.push(".");
  }

  // Files changed
  if (latest.files_changed.length > 0) {
    parts.push(` Worked on: ${latest.files_changed.slice(0, 5).join(", ")}`);
  }

  return parts.join("");
}
