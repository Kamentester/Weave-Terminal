/**
 * Context window management.
 *
 * The agent loop appends messages unbounded. This module estimates token
 * usage, knows each model's context limit, and compacts history when the
 * conversation approaches the limit. Compaction summarises older turns via
 * the model and trims them, always protecting the most recent turns so the
 * active task stays intact.
 *
 * Token estimation is a chars/4 heuristic. It is deliberately dependency-free
 * and only needs to be accurate enough to trigger compaction before the real
 * API rejects an oversized request. The provider's reported input_tokens
 * (real, exact) is preferred as the trigger signal when available.
 */

import type { Message } from "./types.js";
import { retireTurn, readRecall } from "./recall.js";

// ── Token estimation ─────────────────────────────────────────────────────────

/** Approximate tokens in a string. ~4 chars/token for mixed Latin/code text. */
export function estimateTokens(text: string): number {
  if (!text) return 0;
  // CJK characters compress poorly under char/4; weight them ~2 tokens each.
  const cjk = (text.match(/[\u3000-\u9fff\uff00-\uffef]/g) || []).length;
  const rest = text.length - cjk;
  return Math.ceil(rest / 4) + cjk * 2;
}

/** Tokens used by a single message: role overhead + content + tool calls. */
export function estimateMessageTokens(msg: Message): number {
  // ~4 tokens of role/framing overhead per message.
  let total = 4;
  if (msg.content) total += estimateTokens(msg.content);
  if (msg.tool_calls) {
    for (const tc of msg.tool_calls) {
      total += estimateTokens(tc.name) + estimateTokens(tc.arguments) + 8;
    }
  }
  if (msg.tool_call_id) total += 4;
  return total;
}

export function estimateMessagesTokens(messages: Message[]): number {
  return messages.reduce((sum, m) => sum + estimateMessageTokens(m), 0);
}

// ── Model context limits ────────────────────────────────────────────────────

/** Ordered [prefix, limit] pairs. Most specific prefixes first.
 *  Local/small models (Qwen, Gemma, Phi, Llama, Mistral, DeepSeek, GLM) are
 *  included as conservative backstops. The real limit should come from the
 *  provider config (context_limit override); the table catches unconfigured
 *  models so they don't silently default to 128k. */
const MODEL_CONTEXT_LIMITS: Array<[string, number]> = [
  ["gpt-4o-mini", 128000],
  ["gpt-4o", 128000],
  ["gpt-4-turbo", 128000],
  ["gpt-4-32k", 32768],
  ["gpt-4", 8192],
  ["gpt-3.5", 16385],
  ["o1-mini", 128000],
  ["o1-preview", 128000],
  ["o1", 200000],
  ["o3-mini", 200000],
  ["o3", 200000],
  ["o4", 200000],
  ["claude-3-opus", 200000],
  ["claude-3-5-sonnet", 200000],
  ["claude-3-5-haiku", 200000],
  ["claude-3-7", 200000],
  ["claude-sonnet-4", 200000],
  ["claude-haiku", 200000],
  ["claude-opus", 200000],
  ["gemini-1.5", 1000000],
  ["gemini-2", 1000000],
  ["gemini-2.5", 1000000],
  ["gemini-3", 1000000],
  ["codex-mini", 128000],
  ["codex", 128000],
  // ── Local / small models (conservative backstop) ──
  ["qwen", 32768],
  ["gemma", 8192],
  ["phi", 128000],
  ["llama", 32768],
  ["mistral", 32768],
  ["deepseek", 65536],
  ["glm", 128000],
];

const DEFAULT_CONTEXT_LIMIT = 128000;

export function contextLimitFor(model: string): number {
  const m = (model ?? "").toLowerCase();
  for (const [prefix, limit] of MODEL_CONTEXT_LIMITS) {
    if (m.startsWith(prefix)) return limit;
  }
  return DEFAULT_CONTEXT_LIMIT;
}

/**
 * Output token reservation for a model family. Used to compute the input
 * budget = contextLimit - outputBudget. Defaults mirror the provider defaults
 * so the budget reflects what the agent will actually request.
 */
export function outputBudgetFor(model: string): number {
  const m = (model ?? "").toLowerCase();
  if (m.includes("claude")) return 16384;
  if (m.includes("gemini")) return 8192;
  if (m.includes("o1") || m.includes("o3") || m.includes("o4")) return 32768;
  return 4096;
}

export interface TokenBudget {
  contextLimit: number;
  outputBudget: number;
  inputBudget: number;
  /** Compaction triggers when current input tokens exceed this. */
  compactThreshold: number;
  /** Minimum tokens required: safety baseline + output reserve. Requests
   *  that cannot fit this are rejected before provider call. */
  minimumRequired: number;
}

/**
 * Compute the token budget for a model. `outputBudgetOverride` (the configured
 * max_tokens) wins over the family default, so the reservation matches what the
 * provider will actually consume. The compaction threshold is 75% of the input
 * budget: leaving headroom for the next turn's growth and the response itself.
 */
export function budgetFor(
  model: string,
  outputBudgetOverride?: number,
  contextLimitOverride?: number
): TokenBudget {
  const contextLimit = contextLimitOverride ?? contextLimitFor(model);
  const outputBudget = outputBudgetOverride ?? outputBudgetFor(model);
  const inputBudget = Math.max(0, contextLimit - outputBudget);
  const compactThreshold = Math.floor(inputBudget * 0.75);
  // Minimum: system prompt (~200 tokens) + output reserve. If the request
  // cannot fit this, it is rejected before the provider call.
  const minimumRequired = 200 + outputBudget;
  return { contextLimit, outputBudget, inputBudget, compactThreshold, minimumRequired };
}

// ── Turn boundaries ──────────────────────────────────────────────────────────

/**
 * Indices in `messages` where a new conversation turn begins. A turn starts at
 * each genuine user message. Tool-result messages (role "tool") are part of the
 * current turn, not a new one.
 */
export function findTurnBoundaries(messages: Message[]): number[] {
  const boundaries: number[] = [];
  for (let i = 0; i < messages.length; i++) {
    if (messages[i].role === "user") boundaries.push(i);
  }
  return boundaries;
}

// ── Rolling window: retire-and-recall ────────────────────────────────────────

export interface RetireOptions {
  /** Number of recent messages to keep intact. Default 10. */
  protectMessages?: number;
  /** Minimum number of recent turns to protect regardless of message count. Default 2. */
  minProtectedTurns?: number;
  /** Override the retirement threshold (tokens). */
  threshold?: number;
  /** Override the output budget used to compute the input budget. */
  outputBudget?: number;
  /** Override the model's context limit, bypassing the name-based table. */
  contextLimitOverride?: number;
  /** Session id tagging retired records for provenance. */
  sessionId?: string;
}

export interface RetireResult {
  messages: Message[];
  retired: boolean;
  retiredTurns: number;
}

const RECALL_MARKER_RE = /^Earlier conversation retired to the recall store/;

function isRecallMarker(m: Message): boolean {
  return m.role === "assistant" && RECALL_MARKER_RE.test(m.content ?? "");
}

/**
 * Retire the oldest conversation turns to the recall store when the history
 * approaches the model's context limit.
 *
 * - Keeps the system message (index 0).
 * - Protects the turns spanning the last `protectMessages` messages, with a
 *   floor of `minProtectedTurns` turns (so one verbose turn can't shrink the
 *   protected zone to nothing).
 * - Retires whole turns from the front, oldest first, into `.weave/recall.jsonl`
 *   via `retireTurn` until under the threshold.
 * - Leaves a single marker where the turns were removed. No model call — the
 *   raw turns are kept in the store and recalled lexically when relevant.
 * - No-op when under the threshold, or when too few turns exist to retire.
 */
export async function maybeRetire(
  messages: Message[],
  cwd: string,
  model: string,
  lastInputTokens: number,
  opts: RetireOptions = {}
): Promise<RetireResult> {
  const protectMessages = opts.protectMessages ?? 10;
  const minProtectedTurns = opts.minProtectedTurns ?? 2;
  const budget = budgetFor(model, opts.outputBudget, opts.contextLimitOverride);
  const threshold = opts.threshold ?? budget.compactThreshold;

  // Prefer the provider's real reported input tokens; fall back to the estimate.
  const currentTokens = Math.max(lastInputTokens, estimateMessagesTokens(messages));

  if (currentTokens <= threshold) {
    return { messages, retired: false, retiredTurns: 0 };
  }

  const boundaries = findTurnBoundaries(messages);
  if (boundaries.length === 0) {
    return { messages, retired: false, retiredTurns: 0 };
  }

  // Protected turn count: cover >= protectMessages, floored at minProtectedTurns.
  let count = 0;
  let turns = 0;
  for (let i = boundaries.length - 1; i >= 0; i--) {
    turns++;
    const end = i + 1 < boundaries.length ? boundaries[i + 1] : messages.length;
    count += end - boundaries[i];
    if (turns >= minProtectedTurns && count >= protectMessages) break;
    if (i === 0) break;
  }
  const protectedTurnCount = turns;

  // Need at least one unprotected turn to retire.
  if (boundaries.length <= protectedTurnCount) {
    return { messages, retired: false, retiredTurns: 0 };
  }

  // Monotonic turn labels across retirement calls: base = records already stored.
  const baseTurn = readRecall(cwd).length;

  let work = messages.slice();
  let curTokens = currentTokens;
  let retiredTurns = 0;

  while (curTokens > threshold) {
    const b = findTurnBoundaries(work);
    if (b.length <= protectedTurnCount) break;

    const start = b[0]; // first user message (system, if any, sits before it)
    const end = b[1] ?? work.length; // up to the next turn boundary
    if (start >= end) break;

    const turnMessages = work.slice(start, end);
    const turnTokens = estimateMessagesTokens(turnMessages);
    retireTurn(cwd, baseTurn + retiredTurns + 1, turnMessages, turnTokens, opts.sessionId);

    work = work.slice(0, start).concat(work.slice(end));
    retiredTurns++;
    curTokens -= turnTokens;
  }

  if (retiredTurns === 0) {
    return { messages, retired: false, retiredTurns: 0 };
  }

  // Refresh a single marker (drop any prior one so they don't stack).
  work = work.filter((m) => !isRecallMarker(m));
  const total = baseTurn + retiredTurns;
  const marker: Message = {
    role: "assistant",
    content: `[Earlier conversation retired to the recall store — ${total} turn(s) available. Mention relevant topics and they are recalled automatically.]`,
  };
  const insertAt = work[0]?.role === "system" ? 1 : 0;
  const result = work.slice(0, insertAt).concat(marker, work.slice(insertAt));

  return { messages: result, retired: true, retiredTurns };
}