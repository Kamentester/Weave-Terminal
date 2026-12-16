/**
 * Hook event types and callback signatures.
 *
 * Modeled after Hermes' hook system — hooks fire at every stage of the
 * agent lifecycle, some can block/rewrite/inject, others are observers.
 *
 * Key design: hooks that return a value change behavior. Hooks that
 * return void/undefined are fire-and-forget observers.
 */

import type { Message, ToolCall, ToolResult, ToolDefinition } from "../core/types.js";

// ─── Event names ─────────────────────────────────────────────────────────────

export type HookEvent =
  // Tool lifecycle
  | "pre_tool_call"        // Before tool executes — can block
  | "post_tool_call"       // After tool returns — observer
  // LLM lifecycle
  | "pre_llm_call"         // Before API call — can inject context
  | "post_llm_call"        // After LLM response — observer
  // Transform hooks — rewrite what the model/agent sees
  | "transform_tool_result"  // Rewrite tool output before model sees it
  | "transform_llm_output"   // Rewrite final response before delivery
  // Session lifecycle
  | "on_session_start"     // New session created
  | "on_session_end"       // Session ended
  // Verification
  | "pre_verify"           // After edits, before agent finishes — can keep going

// ─── Callback argument shapes ────────────────────────────────────────────────

export interface PreToolCallArgs {
  tool_name: string;
  args: Record<string, unknown>;
  tool_call_id: string;
  session_id: string;
  cwd?: string;
  skill?: string;
  source?: "user" | "extension" | "command";
}

export interface PostToolCallArgs {
  tool_name: string;
  args: Record<string, unknown>;
  result: string;
  /** Outcome status of the tool call, when known from the runner. */
  status?: "ok" | "error";
  /** Files changed by this tool call, if any. */
  changed_files?: string[];
  tool_call_id: string;
  session_id: string;
  cwd?: string;
  skill?: string;
  duration_ms: number;
}

export interface PreLlmCallArgs {
  session_id: string;
  user_message: string;
  conversation_history: Message[];
  is_first_turn: boolean;
  model: string;
  cwd?: string;
  skill?: string;
  source?: "user" | "extension" | "command";
}

export interface PostLlmCallArgs {
  session_id: string;
  user_message: string;
  assistant_response: string;
  conversation_history: Message[];
  model: string;
  cwd?: string;
  skill?: string;
}

export interface TransformToolResultArgs {
  tool_name: string;
  arguments: Record<string, unknown>;
  result: string;
  /** Process exit code, when the tool wraps a process (e.g. bash). */
  exit_code?: number;
  /** Termination signal, if the process was killed. */
  signal?: string;
}

export interface TransformLlmOutputArgs {
  response: string;
  session_id: string;
  model: string;
}

export interface OnSessionStartArgs {
  session_id: string;
  model: string;
  cwd?: string;
}

export interface OnSessionEndArgs {
  session_id: string;
  completed: boolean;
  cwd?: string;
  model: string;
}

export interface PreVerifyArgs {
  session_id: string;
  model: string;
  attempt: number;
  final_response: string;
  changed_paths: string[];
}

// ─── Return types ────────────────────────────────────────────────────────────

/** pre_tool_call can block the tool call */
export interface PreToolCallResult {
  action: "block";
  message: string;
}

/** pre_llm_call can inject context into the user message */
export interface PreLlmCallResult {
  context: string;
}

/** pre_verify can keep the agent going */
export interface PreVerifyResult {
  action: "continue";
  message: string;
}

// ─── Callback types ──────────────────────────────────────────────────────────

export type PreToolCallHook = (args: PreToolCallArgs) => PreToolCallResult | void | Promise<PreToolCallResult | void>;
export type PostToolCallHook = (args: PostToolCallArgs) => void | Promise<void>;
export type PreLlmCallHook = (args: PreLlmCallArgs) => PreLlmCallResult | string | void | Promise<PreLlmCallResult | string | void>;
export type PostLlmCallHook = (args: PostLlmCallArgs) => void | Promise<void>;
export type TransformToolResultHook = (args: TransformToolResultArgs) => string | void | Promise<string | void>;
export type TransformLlmOutputHook = (args: TransformLlmOutputArgs) => string | void | Promise<string | void>;
export type OnSessionStartHook = (args: OnSessionStartArgs) => void | Promise<void>;
export type OnSessionEndHook = (args: OnSessionEndArgs) => void | Promise<void>;
export type PreVerifyHook = (args: PreVerifyArgs) => PreVerifyResult | void | Promise<PreVerifyResult | void>;

/** Union of all hook callback types */
export type HookCallback =
  | PreToolCallHook
  | PostToolCallHook
  | PreLlmCallHook
  | PostLlmCallHook
  | TransformToolResultHook
  | TransformLlmOutputHook
  | OnSessionStartHook
  | OnSessionEndHook
  | PreVerifyHook;

// ─── Registration ────────────────────────────────────────────────────────────

export interface HookRegistration {
  id: string;
  event: HookEvent;
  callback: HookCallback;
  /** Priority — lower fires first. Default: 100 */
  priority: number;
  /** Optional description for debugging */
  description?: string;
}
