// ─── Core message & tool-call types ──────────────────────────────────────────

export type MessageRole = "system" | "user" | "assistant" | "tool";

export interface Message {
  role: MessageRole;
  content: string;
  tool_calls?: ToolCall[];
  tool_call_id?: string;
  images?: ImageBlock[];
}

export interface ToolCall {
  id: string;
  name: string;
  arguments: string;
}

export interface ImageBlock {
  media_type: string; // e.g. "image/png"
  data: string; // base64-encoded
}

// ─── Tool definitions ────────────────────────────────────────────────────────

export type ToolSideEffect = "none" | "read" | "write" | "shell" | "network";
export type ToolPermission = "allow" | "prompt" | "deny";

/**
 * Permission result from the interactive permission handler.
 * - "allow-once": allow this call only, prompt again next time
 * - "allow-session": allow this tool for the rest of the session
 * - "deny": block the tool call
 */
export type PermissionResult = "allow-once" | "allow-session" | "deny";

export interface ToolSafety {
  side_effect: ToolSideEffect;
  permission: ToolPermission;
  reason: string;
}

export interface ToolSchema {
  type: "object";
  properties: Record<string, PropertySchema>;
  required?: string[];
}

export interface PropertySchema {
  type: string;
  description?: string;
  enum?: string[];
  items?: PropertySchema;
}

export interface ToolResult {
  status: "ok" | "error";
  output: string;
  meta?: Record<string, string>;
  changed_files?: string[];
  /** Stop the current agent run after this result and wait for a real user turn. */
  await_user?: boolean;
}

export interface ToolDefinition {
  name: string;
  description: string;
  parameters: ToolSchema;
}

export interface Tool {
  name: string;
  description: string;
  parameters: ToolSchema;
  safety: ToolSafety;
  run(args: Record<string, unknown>): ToolResult | Promise<ToolResult>;
}

// ─── Provider types ──────────────────────────────────────────────────────────

export type ThinkingEffort = "off" | "low" | "medium" | "high" | "max";

/** Map thinking effort level to a numeric value (0-1) for provider APIs. */
export function thinkingEffortToNumber(effort: ThinkingEffort): number {
  const map: Record<ThinkingEffort, number> = { off: 0, low: 0.1, medium: 0.5, high: 0.7, max: 1 };
  return map[effort] ?? 0.5;
}

export interface CompletionRequest {
  messages: Message[];
  tools: ToolDefinition[];
  model: string;
  /** Reasoning effort level. Providers map this to their API's parameter. */
  thinking?: ThinkingEffort;
}

export type StreamEventType =
  | "text"
  | "tool_call_start"
  | "tool_call_delta"
  | "tool_call_end"
  | "usage"
  | "done"
  | "error";

export interface StreamEvent {
  type: StreamEventType;
  content?: string;
  tool_call_id?: string;
  tool_name?: string;
  arguments_fragment?: string;
  usage?: TokenUsage;
  error?: string;
  finish_reason?: string;
}

export interface TokenUsage {
  input_tokens: number;
  output_tokens: number;
  cached_input_tokens?: number;
}

export interface Provider {
  stream_completion(request: CompletionRequest): AsyncIterable<StreamEvent>;
}

// ─── Config types ────────────────────────────────────────────────────────────

export type ProviderKind = "openai" | "anthropic" | "google" | (string & {});

export interface ProviderProfile {
  name: string;
  kind: ProviderKind;
  base_url?: string;
  api_key?: string;
  api_key_env?: string;
  model: string;
  /** Max output tokens per response. Prevents truncation mid tool-call. */
  max_tokens?: number;
  /** Model context window limit (input + output). When set, overrides the
   *  name-based lookup in context_window.ts. Critical for local models (Ollama)
   *  where the real limit is much smaller than the 128k default. */
  context_limit?: number;
  /** Default reasoning effort for this provider's model. */
  thinking_effort?: ThinkingEffort;
  /** ChatGPT account id (codex kind only); sent as chatgpt-account-id header. */
  account_id?: string;
}

export interface McpServerConfig {
  name: string;
  command?: string;
  args?: string[];
  url?: string;
  env?: Record<string, string>;
}

export interface ZeroConfig {
  active_provider?: string;
  providers: ProviderProfile[];
  max_turns?: number;
  mcp_servers?: McpServerConfig[];
}

// ─── Agent types ─────────────────────────────────────────────────────────────

export type PermissionMode = "auto" | "ask" | "unsafe";

export interface AgentOptions {
  continuity?: import("./continuity.js").Continuity;
  max_turns?: number;
  permission_mode?: PermissionMode;
  enabled_tools?: string[];
  disabled_tools?: string[];
  cwd?: string;
  session_id?: string;
  model?: string;
  /** Max output tokens per response. Used to compute the context input budget. */
  max_tokens?: number;
  /** Higher-budget provider for skill generation (distil, repair, maintenance
   *  propose, behavioural comparison). Cloned from the active profile with
   *  SKILL_GEN_MAX_TOKENS so JSON distillation is not truncated by the chat-turn
   *  cap. Defaults to the main provider when not supplied. */
  distilProvider?: Provider;
  /** Model context window limit. Overrides the name-based lookup in
   *  context_window.ts. Thread from the provider config so retirement and
   *  budget checks use the real limit, not the 128k default. */
  context_limit?: number;
  /** Max milliseconds the model stream may stay silent before the turn ends
   *  with a timeout error. Idle-based, not absolute: a stream that keeps
   *  emitting is never cut. Default 120000. */
  stream_idle_timeout_ms?: number;
  /** Persisted conversation to continue. When provided, the loop appends `prompt`
   *  as a new user turn instead of starting fresh, enabling the rolling window. */
  history?: Message[];
  /** Session start timestamp, used to name the session log on a continuation
   *  call where no session record is created. */
  session_started_at?: string;
  on_text?: (text: string) => void;
  on_tool_call?: (call: ToolCall) => void;
  on_tool_result?: (result: ToolResult) => void;
  /** Reasoning effort level. Providers map this to their API's parameter. */
  thinking?: ThinkingEffort;
  /** Enable subagent delegation. Off by default — tasks run directly. */
  delegation_enabled?: boolean;
  /** Explicit operator disposition for an interrupted run. Omitted means fail closed. */
  recovery_action?: "resume" | "retry-uncertain" | "discard";
  /** Override model tool-calling capability classification. "text" injects a format nudge,
   *  "native" skips pseudo-call recovery, "unknown" uses native path with recovery fallback. */
  tool_call_capability?: "native" | "text" | "unknown";
  /** Startup attention items (from detectAttention). Injected as a self-audit
   *  prompt on the first turn only; never persisted in canonical messages. */
  startup_attention?: Array<{ kind: string; title: string; evidence: string[] }>;
  /** Shared capability graph. When present, executable skill loads declare
   *  their skill node and PROVIDES edges into it. Read-only reflection — the
   *  loop never dispatches through the graph. */
  capability_graph?: import("./capability_graph.js").CapabilityGraph;
}

export interface AgentResult {
  final_answer: string;
  turns: number;
  messages: Message[];
  stop_reason?: string;
}
