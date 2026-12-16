import type {
  CompletionRequest,
  Message,
  Provider,
  StreamEvent,
  ToolDefinition,
} from "../core/types.js";

interface OpenAIOptions {
  api_key: string;
  base_url?: string;
  model: string;
  max_tokens?: number;
}

/**
 * OpenAI-compatible provider. Works with OpenAI, Azure, and any
 * OpenAI-compatible API (Ollama, LM Studio, vLLM, etc.)
 */

import { thinkingEffortToNumber } from "../core/types.js";
export function openaiProvider(opts: OpenAIOptions): Provider {
  const base = opts.base_url ?? "https://api.openai.com/v1";

  return {
    async *stream_completion(request: CompletionRequest): AsyncIterable<StreamEvent> {
      const body: any = {
        model: opts.model,
        messages: formatMessages(request.messages),
        tools: request.tools.length > 0 ? formatTools(request.tools) : undefined,
        stream: true,
        max_tokens: opts.max_tokens ?? 4096,
      };

      // OpenRouter exposes reasoning controls on OpenAI-compatible chat.
      // Do not send this to every OpenAI-compatible server: unknown fields can
      // hard-fail strict providers.
      if (base.includes("openrouter.ai")) {
        const effort = request.thinking ?? "medium";
        if (effort === "off") {
          body.reasoning = { exclude: true };
        } else {
          // Send numeric effort (0-1) — some models respect this better than strings
          body.reasoning = { effort: thinkingEffortToNumber(effort) };
        }
      }

      if (request.thinking && /(^|[-_/])(o\d|o\d-mini|o\d-preview)([-_/]|$)/i.test(opts.model)) {
        if (request.thinking === "off") {
          body.reasoning_effort = "low";
        } else if (request.thinking === "max") {
          body.reasoning_effort = "high";
        } else {
          body.reasoning_effort = request.thinking;
        }
      }

      const res = await fetch(`${base}/chat/completions`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${opts.api_key}`,
        },
        body: JSON.stringify(body),
      });

      if (!res.ok) {
        const text = await res.text();
        yield { type: "error", error: `OpenAI API error ${res.status}: ${text}` };
        return;
      }

      const reader = res.body?.getReader();
      if (!reader) {
        yield { type: "error", error: "No response body" };
        return;
      }

      const decoder = new TextDecoder();
      let buffer = "";

      // Track tool call state
      const toolCallState = new Map<number, { id: string; name: string; args: string }>();
      let inReasoningBlock = false;

      while (true) {
        const { done, value } = await reader.read();
        if (done) break;

        buffer += decoder.decode(value, { stream: true });
        const lines = buffer.split("\n");
        buffer = lines.pop() ?? "";

        for (const line of lines) {
          if (!line.startsWith("data: ")) continue;
          const data = line.slice(6).trim();
          if (data === "[DONE]") {
            if (inReasoningBlock) {
              yield { type: "text", content: `</${"think"}>\n` };
              inReasoningBlock = false;
            }
            yield { type: "done" };
            return;
          }

          try {
            const parsed = JSON.parse(data);
            const choice = parsed.choices?.[0];
            if (!choice) continue;

            const delta = choice.delta;
            if (!delta) continue;

            // Reasoning deltas. OpenRouter and several OpenAI-compatible
            // providers stream these outside `content`; surface them as think
            // blocks so the TUI can render them when /thinking is on.
            const reasoning = firstString(
              delta.reasoning,
              delta.reasoning_content,
              delta.thinking
            );
            if (reasoning) {
              if (!inReasoningBlock) {
                yield { type: "text", content: `<${"think"}>` };
                inReasoningBlock = true;
              }
              yield { type: "text", content: reasoning };
            }

            // Text content
            if (delta.content) {
              if (inReasoningBlock) {
                yield { type: "text", content: `</${"think"}>\n` };
                inReasoningBlock = false;
              }
              yield { type: "text", content: delta.content };
            }

            // Tool calls
            if (delta.tool_calls) {
              for (const tc of delta.tool_calls) {
                const idx = tc.index ?? 0;
                if (!toolCallState.has(idx)) {
                  const id = tc.id ?? `call_${Date.now()}_${idx}`;
                  const name = tc.function?.name ?? "";
                  toolCallState.set(idx, { id, name, args: "" });
                  yield { type: "tool_call_start", tool_call_id: id, tool_name: name };
                }
                const state = toolCallState.get(idx)!;
                if (tc.function?.arguments) {
                  state.args += tc.function.arguments;
                  yield {
                    type: "tool_call_delta",
                    tool_call_id: state.id,
                    arguments_fragment: tc.function.arguments,
                  };
                }
              }
            }

            // Finish reason
            if (choice.finish_reason) {
              if (inReasoningBlock) {
                yield { type: "text", content: `</${"think"}>\n` };
                inReasoningBlock = false;
              }
              yield { type: "done", finish_reason: choice.finish_reason };
            }

            // Usage
            if (parsed.usage) {
              yield {
                type: "usage",
                usage: {
                  input_tokens: parsed.usage.prompt_tokens ?? 0,
                  output_tokens: parsed.usage.completion_tokens ?? 0,
                },
              };
            }
          } catch {
            // skip malformed JSON
          }
        }
      }

      if (inReasoningBlock) {
        yield { type: "text", content: `</${"think"}>\n` };
      }

      // End any pending tool calls
      for (const [, state] of toolCallState) {
        yield { type: "tool_call_end", tool_call_id: state.id };
      }
      yield { type: "done" };
    },
  };
}

function firstString(...values: unknown[]): string {
  for (const value of values) {
    if (typeof value === "string" && value) return value;
  }
  return "";
}

function formatMessages(messages: Message[]): any[] {
  return messages.map((m) => {
    const out: any = { role: m.role };

    // Build content — plain string or array with images
    if (m.images && m.images.length > 0) {
      const parts: any[] = [{ type: "text", text: m.content }];
      for (const img of m.images) {
        parts.push({
          type: "image_url",
          image_url: { url: `data:${img.media_type};base64,${img.data}` },
        });
      }
      out.content = parts;
    } else {
      out.content = m.content;
    }

    if (m.tool_calls) {
      out.tool_calls = m.tool_calls.map((tc) => ({
        id: tc.id,
        type: "function",
        function: {
          name: tc.name,
          arguments: tc.arguments,
        },
      }));
    }
    if (m.tool_call_id) {
      out.tool_call_id = m.tool_call_id;
    }
    return out;
  });
}

function formatTools(tools: ToolDefinition[]): any[] {
  return tools.map((t) => ({
    type: "function",
    function: {
      name: t.name,
      description: t.description,
      parameters: t.parameters,
    },
  }));
}
