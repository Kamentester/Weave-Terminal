/**
 * Model capability gate — classify a model's function-calling ability and
 * adapt the harness before the first failure.
 *
 * The harness was built assuming the model can produce structured tool_calls
 * via the provider API. Models that can't (Gemma, Phi, other small models
 * without function-calling training) emit calls as text in whatever format
 * they guess. The pseudo-call recovery catches most of these, but each model
 * guesses a different format and some aren't caught. Each new model triggers
 * another whack-a-mole patch.
 *
 * The gate fixes the root cause: classify the model once, and for models that
 * can't do native function-calling, inject a format-reminder nudge every turn
 * so the model emits calls in arrow notation — the one format the parser is
 * guaranteed to catch. One gate, one adaptation, applied where all turns
 * route through.
 *
 * Classification is by model name pattern. The operator can override via
 * `tool_call_capability` in AgentOptions (set from config or CLI). Models not
 * known to lack function-calling are "unknown" — they get the native path with
 * pseudo-call recovery as the safety net.
 */

export type ToolCallCapability = "native" | "text" | "unknown";

/**
 * Classify a model's function-calling capability from its name.
 *
 * - "native": the model produces structured tool_calls via the provider API.
 * - "text": the model cannot produce structured tool_calls; it emits calls
 *   as text. The harness injects a format nudge so it uses arrow notation.
 * - "unknown": the model might support function-calling. The harness uses
 *   the native path with pseudo-call recovery as the safety net.
 */
export function classifyToolCallCapability(model: string): ToolCallCapability {
  const m = model.toLowerCase();

  // Frontier/cloud models always support function-calling.
  // OpenAI GPT models (gpt-4o, gpt-4o-mini, gpt-5, etc.) — not gpt-oss.
  if (/^gpt-[0-9]/.test(m)) return "native";
  if (/^(claude|o1|o3|o4)/.test(m)) return "native";
  if (/^gemini/.test(m)) return "native";
  // GLM (Zhipu AI) supports function calling across the GLM-4+ family.
  if (/glm/.test(m)) return "native";

  // Known text-only models — no function-calling training in their
  // instruction-tuning data. These emit calls as text regardless of the
  // tools parameter sent by the provider.
  if (/gemma/.test(m)) return "text";
  if (/^phi/.test(m)) return "text";

  // Ollama local models that usually support function-calling when
  // instruction-tuned. Classified "unknown" because support depends on
  // the specific variant and size — let runtime detection handle gaps.
  // (llama, mistral, qwen, deepseek, gpt-oss, etc.)

  // Default: unknown — native path with pseudo-call recovery fallback.
  return "unknown";
}

/**
 * Build the format-reminder nudge for models that can't do native
 * function-calling. Injected via the ephemeral channel (same path as
 * recall + overlays) so it never bloats canonical history.
 *
 * The nudge tells the model exactly how to emit tool calls as text — arrow
 * notation, the one format the pseudo-call parser is guaranteed to catch.
 * Without it, each model guesses a different format (Python code blocks,
 * bracket syntax, XML, free text) and some aren't caught, causing silent
 * failures. With it, the model uses one consistent format from the first
 * turn.
 */
export function buildToolFormatNudge(): string {
  return `[Tool calling]
You cannot use native function calling. To call a tool or skill, write it on its own line using the tool: or skill: prefix — NOT arrows:
tool: tool_name key=value key=value
Example: tool: read_file file_path=/etc/hosts
For skills: skill: skill_name parameter_value
Do NOT use arrow notation (→). Always use tool: or skill: prefix.
After writing a tool call, stop and wait for the result. Do not write the result yourself — the system provides it.\n\nIMPORTANT: After a tool returns results, you MUST write a response to the user. Summarise what the tool found. Do not stay silent — the user is waiting for your answer. Put all arguments on the SAME LINE as the tool: prefix.`;
}