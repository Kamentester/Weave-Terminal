/**
 * Recall — retirement store + relevance classifier for the rolling context
 * window.
 *
 * When `maybeRetire` evicts old conversation turns, it writes one
 * `RecallRecord` per turn here. Each record keeps the raw messages verbatim
 * plus a precomputed anchor bag and stemmed term/trigram sets so recall is a
 * read + score, never a model call.
 *
 * The classifier is two stages, all lexical, all dependency-free:
 *   1. Anchor gate  — deterministic. File paths, identifiers, quoted
 *      strings, and numbers extracted from the input are intersected with a
 *      record's anchor bag. Any hit flags the record.
 *   2. Fuzzy fallback — Porter-stemmed character trigrams scored by Jaccard
 *      (with an optional TF-IDF cosine blend). Catches paraphrase the
 *      anchor gate misses.
 *
 * This module deliberately does NOT import context_window.ts (no cycle):
 * callers pass token counts in.
 */

import { existsSync, readFileSync, writeFileSync, appendFileSync, mkdirSync, readdirSync } from "fs";
import { join, dirname } from "path";
import { createHash } from "crypto";
import type { Message } from "./types.js";
import { createRuntimePaths } from "./runtime_paths.js";

// ── Store layout ─────────────────────────────────────────────────────────────

const RECALL_FILE = "recall.jsonl";

function recallPath(cwd: string): string {
  return createRuntimePaths(cwd).recallLog;
}

export interface RecallRecord {
  id: string;
  turn: number;
  tokens: number;
  timestamp: string;
  session_id?: string;
  session_started_at?: string;
  roles: string[];
  anchors: string[];
  terms: string[];
  trigrams: string[];
  raw: Message[];
  preview: string;
}

// ── Porter stemmer (Porter 1980) ─────────────────────────────────────────────

const VOWELS = new Set(["a", "e", "i", "o", "u"]);

function isVowel(c: string): boolean {
  return VOWELS.has(c);
}

/** True if `word[i]` is a consonant. 'y' is a consonant unless adjacent to a vowel. */
function isCons(word: string, i: number): boolean {
  const c = word[i];
  if (isVowel(c)) return false;
  if (c === "y") {
    if (i === 0) return true;
    return !isCons(word, i - 1); // y is a vowel if the previous is a consonant
  }
  return true;
}

/** Porter measure m: count of VC runs in `stem` ([C](VC)^m[V]). */
function measure(stem: string): number {
  let m = 0;
  let prevV = false; // was the previous run a vowel run
  let inV = false;
  for (let i = 0; i < stem.length; i++) {
    const v = !isCons(stem, i);
    if (v && !prevV) inV = true; // entering a vowel run
    if (!v && inV) {
      m++; // V-run followed by a consonant = one VC
      inV = false;
      prevV = false;
    }
    if (v) prevV = true;
  }
  return m;
}

/** Stem contains a vowel. */
function hasVowel(stem: string): boolean {
  for (let i = 0; i < stem.length; i++) if (!isCons(stem, i)) return true;
  return false;
}

function endsDoubleCons(word: string): boolean {
  if (word.length < 2) return false;
  const a = word[word.length - 1];
  const b = word[word.length - 2];
  return a === b && isCons(word, word.length - 1);
}

/** *o* condition: ends CVC where the final C is not w, x, or y. */
function endsCvc(word: string): boolean {
  const n = word.length;
  if (n < 3) return false;
  const c3 = isCons(word, n - 1);
  const v2 = !isCons(word, n - 2);
  const c1 = isCons(word, n - 3);
  const last = word[n - 1];
  return c1 && v2 && c3 && !"wxy".includes(last);
}

export function porterStem(word: string): string {
  if (word.length < 3) return word.toLowerCase();
  let w = word.toLowerCase();

  // Step 1a
  if (w.endsWith("sses")) w = w.slice(0, -2);
  else if (w.endsWith("ies")) w = w.slice(0, -2);
  else if (w.endsWith("ss")) { /* keep */ }
  else if (w.endsWith("s")) w = w.slice(0, -1);

  // Step 1b
  let step1b = false;
  if (w.endsWith("eed")) {
    if (measure(w.slice(0, -3)) > 0) w = w.slice(0, -1);
  } else if (w.endsWith("ed") && hasVowel(w.slice(0, -2))) {
    w = w.slice(0, -2);
    step1b = true;
  } else if (w.endsWith("ing") && hasVowel(w.slice(0, -3))) {
    w = w.slice(0, -3);
    step1b = true;
  }
  if (step1b) {
    if (w.endsWith("at") || w.endsWith("bl") || w.endsWith("iz")) {
      w += "e";
    } else if (endsDoubleCons(w) && !"lsz".includes(w[w.length - 1])) {
      w = w.slice(0, -1);
    } else if (measure(w) === 1 && endsCvc(w)) {
      w += "e";
    }
  }

  // Step 1c
  if (w.endsWith("y") && hasVowel(w.slice(0, -1))) {
    w = w.slice(0, -1) + "i";
  }

  // Step 2
  w = replaceSuffix(w, [
    ["ational", "ate"], ["tional", "tion"], ["enci", "ence"], ["anci", "ance"],
    ["izer", "ize"], ["abli", "able"], ["alli", "al"], ["entli", "ent"],
    ["eli", "e"], ["ousli", "ous"], ["ization", "ize"], ["ation", "ate"],
    ["ator", "ate"], ["alism", "al"], ["iveness", "ive"], ["fulness", "ful"],
    ["ousness", "ous"], ["aliti", "al"], ["iviti", "ive"], ["biliti", "ble"],
  ], (stem) => measure(stem) > 0);

  // Step 3
  w = replaceSuffix(w, [
    ["icate", "ic"], ["ative", ""], ["alize", "al"], ["iciti", "ic"],
    ["ical", "ic"], ["ful", ""], ["ness", ""],
  ], (stem) => measure(stem) > 0);

  // Step 4
  w = replaceSuffix(w, [
    ["al", ""], ["ance", ""], ["ence", ""], ["er", ""], ["ic", ""],
    ["able", ""], ["ible", ""], ["ant", ""], ["ement", ""], ["ment", ""],
    ["ent", ""], ["ou", ""], ["ism", ""], ["ate", ""], ["iti", ""],
    ["ous", ""], ["ive", ""], ["ize", ""],
  ], (stem) => measure(stem) > 1);

  // Step 4 special case: "ion" only if preceded by s or t
  if (w.endsWith("ion")) {
    const stem = w.slice(0, -3);
    if (measure(stem) > 1 && (stem.endsWith("s") || stem.endsWith("t"))) {
      w = stem;
    }
  }

  // Step 5a
  if (w.endsWith("e")) {
    const stem = w.slice(0, -1);
    const m = measure(stem);
    if (m > 1 || (m === 1 && !endsCvc(stem))) w = stem;
  }

  // Step 5b
  if (measure(w) > 1 && w.endsWith("ll")) {
    w = w.slice(0, -1);
  }

  return w;
}

/** Apply the first matching suffix rule; `guard` must pass on the stem. */
function replaceSuffix(
  word: string,
  rules: Array<[string, string]>,
  guard: (stem: string) => boolean,
): string {
  for (const [suffix, repl] of rules) {
    if (word.endsWith(suffix)) {
      const stem = word.slice(0, -suffix.length);
      if (guard(stem)) return stem + repl;
      return word;
    }
  }
  return word;
}

// ── Text normalisation ──────────────────────────────────────────────────────

const STOPWORDS = new Set([
  "the", "and", "for", "are", "but", "not", "you", "all", "any", "can", "her",
  "was", "one", "our", "out", "has", "have", "had", "his", "how", "its", "may",
  "this", "that", "with", "from", "they", "will", "would", "there", "their",
  "what", "about", "which", "when", "your", "them", "then", "than", "been",
  "into", "such", "some", "also", "more", "only", "very", "just", "like",
  "want", "need", "make", "made", "use", "using", "get", "got", "put", "set",
]);

export function tokenizeStem(text: string): string[] {
  const terms = new Set<string>();
  const matches = text.toLowerCase().match(/[a-z][a-z0-9_]{2,}/g) ?? [];
  for (const tok of matches) {
    if (STOPWORDS.has(tok)) continue;
    const s = porterStem(tok);
    if (s.length >= 2) terms.add(s);
  }
  return [...terms];
}

/** Character trigrams of a (stemmed) string, padded. */
export function trigrams(text: string): string[] {
  const s = ` ${text} `;
  if (s.length < 3) return [s];
  const out: string[] = [];
  for (let i = 0; i <= s.length - 3; i++) out.push(s.slice(i, i + 3));
  return out;
}

function trigramSet(text: string): Set<string> {
  return new Set(trigrams(text));
}

export function jaccard(a: Set<string>, b: Set<string>): number {
  if (a.size === 0 && b.size === 0) return 0;
  let inter = 0;
  for (const t of a) if (b.has(t)) inter++;
  const union = a.size + b.size - inter;
  return union === 0 ? 0 : inter / union;
}

/** Containment: what fraction of b's trigrams appear in a. Unlike Jaccard,
 *  this is invariant to the query (a) length — a longer query can only
 *  increase the intersection, never inflate the denominator. This lets the
 *  recall query include full recent context (tool results, prose) without
 *  sinking the score. */
export function containment(a: Set<string>, b: Set<string>): number {
  if (b.size === 0) return 0;
  let inter = 0;
  for (const t of b) if (a.has(t)) inter++;
  return inter / b.size;
}

/** TF-IDF-style cosine over stemmed term vectors (the optional "cosine maybe"). */
export function cosineTerms(queryTerms: string[], recordTerms: string[]): number {
  const tf = (list: string[]): Map<string, number> => {
    const m = new Map<string, number>();
    for (const t of list) m.set(t, (m.get(t) ?? 0) + 1);
    return m;
  };
  const q = tf(queryTerms);
  const r = tf(recordTerms);
  let dot = 0;
  for (const [t, v] of q) {
    const rv = r.get(t);
    if (rv) dot += v * rv;
  }
  let qn = 0;
  for (const v of q.values()) qn += v * v;
  let rn = 0;
  for (const v of r.values()) rn += v * v;
  if (qn === 0 || rn === 0) return 0;
  return dot / (Math.sqrt(qn) * Math.sqrt(rn));
}

// ── Anchor extraction ────────────────────────────────────────────────────────

const PATH_RE = /(?:[.\/~]?[\w-]+\/)+[\w.-]+/g;
const FILE_EXT_RE = /\b[\w./-]+\.[a-z0-9]{1,8}\b/g;
const CAMEL_RE = /\b[a-z]+(?:[A-Z][a-z0-9]+)+\b/g;
const SNAKE_RE = /\b[a-z]+(?:_[a-z0-9]+)+\b/g;
const CAPS_RE = /\b[A-Z][A-Z0-9_]{2,}\b/g;
const QUOTED_RE = /["'`][^"'`]{2,}["'`]/g;
const NUM_RE = /\b\d{2,}\b/g;

export function extractAnchors(text: string, toolNames: string[] = []): string[] {
  const anchors = new Set<string>();
  const add = (s: string) => { const t = s.trim().toLowerCase(); if (t) anchors.add(t); };

  for (const m of text.match(PATH_RE) ?? []) add(m);
  for (const m of text.match(FILE_EXT_RE) ?? []) add(m);
  for (const m of text.match(CAMEL_RE) ?? []) add(m);
  for (const m of text.match(SNAKE_RE) ?? []) add(m);
  for (const m of text.match(CAPS_RE) ?? []) add(m);
  for (const m of text.match(QUOTED_RE) ?? []) add(m.replace(/^["'`]|["'`]$/g, ""));
  for (const m of text.match(NUM_RE) ?? []) add(m);
  for (const t of toolNames) add(t);

  // Filter out very common noise anchors (single words that match everything).
  return [...anchors].filter((a) => a.length >= 3 && a.length <= 64);
}

// ── Record building ──────────────────────────────────────────────────────────

/** Render a message body to a short preview line. */
function renderMessageBody(m: Message): string {
  if (m.role === "assistant" && m.tool_calls?.length) {
    const calls = m.tool_calls
      .map((tc) => {
        let args = tc.arguments;
        try {
          const parsed = JSON.parse(tc.arguments);
          const firstVal = Object.values(parsed)[0];
          if (typeof firstVal === "string") args = firstVal;
          else args = JSON.stringify(parsed);
        } catch { /* keep raw */ }
        return `${tc.name}(${truncate(args, 60)})`;
      })
      .join("; ");
    return `${m.content ? truncate(m.content, 40) + " " : ""}[${calls}]`;
  }
  if (m.role === "tool") return `[tool ${m.tool_call_id ?? ""}] ${truncate(m.content, 100)}`;
  return truncate(m.content ?? "", 100);
}

function truncate(s: string, max: number): string {
  s = s.replace(/\s+/g, " ").trim();
  return s.length > max ? s.slice(0, max) + "…" : s;
}

function buildPreview(turn: number, messages: Message[]): string {
  const lines = messages.map((m) => `• turn ${turn} (${m.role}): ${renderMessageBody(m)}`);
  return lines.join("\n");
}

/** Build a RecallRecord from an evicted turn. */
export function buildRecord(
  turn: number,
  messages: Message[],
  tokens: number,
  sessionId?: string,
): RecallRecord {
  const transcript = messages
    .map((m) => `${m.role}: ${m.content ?? ""}${m.tool_calls ? " " + m.tool_calls.map((t) => t.name).join(" ") : ""}`)
    .join("\n");

  const toolNames = messages.flatMap((m) => m.tool_calls?.map((t) => t.name) ?? []);
  const anchors = extractAnchors(transcript, toolNames);
  const terms = tokenizeStem(transcript);
  const tris = trigrams(terms.join(" "));

  const id = createHash("sha1").update(transcript).digest("hex").slice(0, 12);

  return {
    id,
    turn,
    tokens,
    timestamp: new Date().toISOString(),
    session_id: sessionId,
    roles: messages.map((m) => m.role),
    anchors,
    terms,
    trigrams: [...new Set(tris)],
    raw: messages,
    preview: buildPreview(turn, messages),
  };
}

// ── Store CRUD ───────────────────────────────────────────────────────────────

export function appendRecall(cwd: string, record: RecallRecord): void {
  const dir = dirname(recallPath(cwd));
  if (!existsSync(dir)) mkdirSync(dir, { recursive: true });
  appendFileSync(recallPath(cwd), JSON.stringify(record) + "\n", "utf-8");
}

export function readRecall(cwd: string): RecallRecord[] {
  const file = recallPath(cwd);
  if (!existsSync(file)) return [];
  return readFileSync(file, "utf-8")
    .trim()
    .split("\n")
    .filter(Boolean)
    .map((l) => JSON.parse(l) as RecallRecord);
}

export function clearRecall(cwd: string): void {
  const file = recallPath(cwd);
  if (existsSync(file)) writeFileSync(file, "", "utf-8");
}

/** Retire a whole turn to the store. Public entry for maybeRetire. */
export function retireTurn(
  cwd: string,
  turn: number,
  messages: Message[],
  tokens: number,
  sessionId?: string,
): RecallRecord {
  const record = buildRecord(turn, messages, tokens, sessionId);
  appendRecall(cwd, record);
  return record;
}

// ── Session logs (durable, cross-session) ────────────────────────────────────

// ── Session logs (durable, cross-session) ────────────────────────────────────────────

const RECALL_MARKER_RE = /^Earlier conversation retired to the recall store/;

function sessionsDir(cwd: string): string {
  return createRuntimePaths(cwd).sessionsDir;
}

/** Sanitise a session id and UTC timestamp into a filesystem-safe log name. */
function sessionLogName(sessionId: string, startedAt: string): string {
  const parsed = new Date(startedAt || Date.now());
  const iso = Number.isNaN(parsed.getTime()) ? new Date().toISOString() : parsed.toISOString();
  const ts = `${iso.slice(0, 19).replace(/:/g, "-")}Z`;
  const id = sessionId.replace(/[^a-zA-Z0-9_-]/g, "_").slice(0, 48);
  return `${ts}-${id}.jsonl`;
}

/** Group a conversation into turns (user + its assistant/tool messages). */
export function groupTurns(messages: Message[]): Message[][] {
  const turns: Message[][] = [];
  let current: Message[] = [];
  for (const m of messages) {
    if (m.role === "system") continue;
    if (m.role === "assistant" && RECALL_MARKER_RE.test(m.content ?? "")) continue;
    if (m.role === "user") {
      if (current.length > 0) turns.push(current);
      current = [m];
    } else {
      if (current.length === 0) continue; // orphaned non-user before any user
      current.push(m);
    }
  }
  if (current.length > 0) turns.push(current);
  return turns;
}

/** Stable id for a turn (the same transcript hash buildRecord uses). */
export function turnId(messages: Message[]): string {
  const transcript = messages
    .map((m) => `${m.role}: ${m.content ?? ""}`)
    .join("\n");
  return createHash("sha1").update(transcript).digest("hex").slice(0, 12);
}

/** Filesystem path of the active session log. */
export function activeSessionLogPath(cwd: string, sessionId: string, startedAt: string): string {
  return join(sessionsDir(cwd), sessionLogName(sessionId, startedAt));
}

/** Dedupe-append records to a session log by record id. Creates the file/dir. */
export function appendSessionLog(
  cwd: string,
  sessionId: string,
  startedAt: string,
  records: RecallRecord[],
): string {
  const dir = sessionsDir(cwd);
  if (!existsSync(dir)) mkdirSync(dir, { recursive: true });
  const file = activeSessionLogPath(cwd, sessionId, startedAt);

  const existing = new Set(readSessionLog(file).map((r) => r.id));
  const lines: string[] = [];
  for (const r of records) {
    if (existing.has(r.id)) continue;
    existing.add(r.id);
    if (!r.session_started_at) r.session_started_at = startedAt;
    lines.push(JSON.stringify(r));
  }
  if (lines.length > 0) appendFileSync(file, lines.join("\n") + "\n", "utf-8");
  return file;
}

/** Timestamp of the last record in the active session log, or null. */
export function activeLogLastTimestamp(cwd: string, sessionId: string, startedAt: string): string | null {
  const file = activeSessionLogPath(cwd, sessionId, startedAt);
  const records = readSessionLog(file);
  if (records.length === 0) return null;
  return records[records.length - 1].timestamp ?? null;
}

/** UTC calendar date (YYYY-MM-DD) of an ISO timestamp. */
function utcDate(iso: string): string {
  const d = new Date(iso);
  return Number.isNaN(d.getTime()) ? new Date().toISOString().slice(0, 10) : d.toISOString().slice(0, 10);
}

/** True if `nowIso` falls on a later UTC day than `lastIso`. */
export function dayBoundaryCrossed(lastIso: string, nowIso: string): boolean {
  return utcDate(lastIso) !== utcDate(nowIso);
}

/** Resolve the session to resume on a fresh launch: the most recent session
 *  log whose last prompt was today (same UTC day). Returns its session_id +
 *  started_at so the caller can keep appending to the same file. Returns null
 *  if there is no log, or the most recent one is from a previous UTC day (the
 *  previous session is left as history and a new one should start). */
export function resolveActiveSession(cwd: string): { sessionId: string; startedAt: string } | null {
  const logs = listSessionLogs(cwd);
  if (logs.length === 0) return null;
  const latest = logs[logs.length - 1];
  const records = readSessionLog(latest);
  if (records.length === 0) return null;
  const last = records[records.length - 1];
  if (dayBoundaryCrossed(last.timestamp ?? new Date().toISOString(), new Date().toISOString())) {
    return null; // previous day — leave it as history, start a new session
  }
  const sessionId = last.session_id ?? latest.replace(/\.jsonl$/, "").split("-").slice(-1)[0];
  const startedAt = last.session_started_at ?? new Date().toISOString();
  return { sessionId, startedAt };
}

export function listSessionLogs(cwd: string): string[] {
  const dir = sessionsDir(cwd);
  if (!existsSync(dir)) return [];
  return readdirSync(dir)
    .filter((f) => f.endsWith(".jsonl"))
    .sort()
    .map((f) => join(dir, f));
}

export function readSessionLog(file: string): RecallRecord[] {
  if (!existsSync(file)) return [];
  return readFileSync(file, "utf-8")
    .trim()
    .split("\n")
    .filter(Boolean)
    .map((l) => JSON.parse(l) as RecallRecord);
}

// ── Classifier ───────────────────────────────────────────────────────────────

export interface MatchOptions {
  topK?: number;
  tokenCap?: number;
  jaccardFloor?: number;
  /** Containment floor: records whose trigrams are at least this fraction
   *  covered by the query pass the fuzzy gate. Length-invariant, so the query
   *  can include full recent context without sinking the score. Default 0.3. */
  containmentFloor?: number;
  cosineBlend?: boolean;
  /** Active session id — records from this session rank above cross-session ones. */
  currentSessionId?: string;
  /** Record ids to exclude from recall (turns already in the active window). */
  excludeIds?: string[];
}

export interface ScoredRecord {
  record: RecallRecord;
  anchorHits: number;
  jaccard: number;
  containment: number;
  cosine: number;
  score: number; // final blended score
}

function estimateTextTokens(text: string): number {
  return Math.ceil(text.length / 4);
}

/**
 * Score every retired record against the query. Anchor hits dominate (stage 1);
 * among anchor hits, more hits rank higher. Fuzzy Jaccard (stage 2) is the
 * fallback for records with no anchor hit, gated by `jaccardFloor`.
 */
export function scoreAll(query: string, records: RecallRecord[], opts: MatchOptions = {}): ScoredRecord[] {
  const anchors = extractAnchors(query);
  const qTerms = tokenizeStem(query);
  const qTri = trigramSet(qTerms.join(" "));
  const blend = opts.cosineBlend ?? false;

  const scored: ScoredRecord[] = [];
  for (const record of records) {
    const anchorSet = new Set(record.anchors);
    let hits = 0;
    for (const a of anchors) if (anchorSet.has(a)) hits++;

    const rTri = new Set(record.trigrams);
    const j = jaccard(qTri, rTri);
    const cont = containment(qTri, rTri);
    const c = blend ? cosineTerms(qTerms, record.terms) : 0;

    let score: number;
    if (hits > 0) {
      // Anchor hit: rank by hit count, nudged by fuzzy.
      score = 1 + hits + j * 0.1;
    } else {
      score = j + (blend ? c * 0.4 : 0);
    }

    scored.push({ record, anchorHits: hits, jaccard: j, containment: cont, cosine: c, score });
  }
  return scored;
}

/** Gather all recallable records: the active scratch (recall.jsonl, mid-session
 *  retirements) plus every completed session log. Deduped by record id. */
export function collectAllRecords(cwd: string): RecallRecord[] {
  const byId = new Map<string, RecallRecord>();
  for (const r of readRecall(cwd)) byId.set(r.id, r);
  for (const file of listSessionLogs(cwd)) {
    for (const r of readSessionLog(file)) byId.set(r.id, r);
  }
  return [...byId.values()];
}

/**
 * Match the query against all recallable records (active scratch + completed
 * session logs) and return a bounded, formatted recall block (or null). Anchor
 * hits dominate; fuzzy Jaccard is the fallback. Records from the current
 * session (`opts.currentSessionId`) get a provenance boost so within-session
 * recall ranks above cross-session. Top-K, capped at `tokenCap` tokens.
 */
export function matchRecall(cwd: string, query: string, opts: MatchOptions = {}): string | null {
  const records = collectAllRecords(cwd);
  if (records.length === 0) return null;

  const topK = opts.topK ?? 3;
  const tokenCap = opts.tokenCap ?? 1500;
  const floor = opts.jaccardFloor ?? 0.15;
  const contFloor = opts.containmentFloor ?? 0.3;
  const cur = opts.currentSessionId;
  const exclude = opts.excludeIds ? new Set(opts.excludeIds) : null;

  const scored = scoreAll(query, records, opts)
    .filter((s) => (s.anchorHits > 0 || s.jaccard >= floor || s.containment >= contFloor) && !(exclude && exclude.has(s.record.id)))
    .map((s) => {
      const boost = cur && s.record.session_id === cur ? 0.5 : 0;
      return { ...s, score: s.score + boost };
    })
    .sort((a, b) => b.score - a.score)
    .slice(0, topK);

  if (scored.length === 0) return null;

  const parts: string[] = [];
  let tokens = 0;
  for (const s of scored) {
    const block = s.record.preview;
    const t = estimateTextTokens(block);
    if (tokens + t > tokenCap && parts.length > 0) break;
    parts.push(block);
    tokens += t;
  }

  if (parts.length === 0) return null;
  return `[Recalled earlier context — ${parts.length} turn(s), ~${tokens} tokens]\n${parts.join("\n")}`;
}