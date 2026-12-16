import type {
  CompletionRequest,
  Message,
  Provider,
  StreamEvent,
  ToolDefinition,
} from "../core/types.js";

interface AnthropicOptions {
  api_key: string;
  base_url?: string;
  model: string;
  max_tokens?: number;
}

/**
 * Anthropic (Claude) provider.
 * Uses the Messages API with streaming.
 */

import { thinkingEffortToNumber } from "../core/types.js";
export function anthropicProvider(opts: AnthropicOptions): Provider {
  const base = opts.base_url ?? "https://api.anthropic.com";

  return {
    async *stream_completion(request: CompletionRequest): AsyncIterable<StreamEvent> {
      // Anthropic requires system as a separate field
      const messages = convertMessages(request.messages);

      const body: any = {
        model: opts.model,
        max_tokens: opts.max_tokens ?? 16384,
        messages: messages.messages,
        stream: true,
      };

      if (messages.system) {
        body.system = messages.system;
      }

      if (request.tools.length > 0) {
        body.tools = formatTools(request.tools);
      }

      // Anthropic extended thinking — budget scales with effort level (0-1 → tokens)
      if (request.thinking && request.thinking !== "off") {
        const budget = Math.round(thinkingEffortToNumber(request.thinking) * 32000);
        const budgetTokens = Math.max(1024, budget);
        body.thinking = { type: "enabled", budget_tokens: budgetTokens };
        // Ensure max_tokens is greater than budget_tokens (reserve at least 4096 tokens for output text)
        body.max_tokens = Math.max(body.max_tokens ?? 16384, budgetTokens + 4096);
      }

      const res = await fetch(`${base}/v1/messages`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "x-api-key": opts.api_key,
          "anthropic-version": "2023-06-01",
        },
        body: JSON.stringify(body),
      });

      if (!res.ok) {
        const text = await res.text();
        yield { type: "error", error: `Anthropic API error ${res.status}: ${text}` };
        return;
      }

      const reader = res.body?.getReader();
      if (!reader) {
        yield { type: "error", error: "No response body" };
        return;
      }

      const decoder = new TextDecoder();
      let buffer = "";

      // Track tool use blocks
      const toolBlocks = new Map<string, { name: string; args: string }>();
      let activeToolBlockId: string | null = null;
      let inThinkingBlock = false;

      while (true) {
        const { done, value } = await reader.read();
        if (done) break;

        buffer += decoder.decode(value, { stream: true });
        const lines = buffer.split("\n");
        buffer = lines.pop() ?? "";

        for (const line of lines) {
          if (!line.startsWith("data: ")) continue;
          const data = line.slice(6).trim();

          try {
            const event = JSON.parse(data);

            switch (event.type) {
              case "content_block_start":
                if (event.content_block?.type === "tool_use") {
                  const id = event.content_block.id;
                  toolBlocks.set(id, {
                    name: event.content_block.name,
                    args: "",
                  });
                  activeToolBlockId = id;
                  yield {
                    type: "tool_call_start",
                    tool_call_id: id,
                    tool_name: event.content_block.name,
                  };
                }
                break;

              case "content_block_delta":
                if (event.delta?.type === "text_delta") {
                  if (inThinkingBlock) {
                    yield { type: "text", content: `</${"think"}>\n` };
                    inThinkingBlock = false;
                  }
                  yield { type: "text", content: event.delta.text };
                } else if (event.delta?.type === "thinking_delta" && typeof event.delta.thinking === "string") {
                  if (!inThinkingBlock) {
                    yield { type: "text", content: `<${"think"}>` };
                    inThinkingBlock = true;
                  }
                  yield { type: "text", content: event.delta.thinking };
                } else if (event.delta?.type === "input_json_delta" && activeToolBlockId) {
                  const block = toolBlocks.get(activeToolBlockId);
                  if (block) {
                    block.args += event.delta.partial_json;
                    yield {
                      type: "tool_call_delta",
                      tool_call_id: activeToolBlockId,
                      arguments_fragment: event.delta.partial_json,
                    };
                  }
                }
                break;

              case "content_block_stop":
                if (activeToolBlockId && toolBlocks.has(activeToolBlockId)) {
                  yield { type: "tool_call_end", tool_call_id: activeToolBlockId };
                  toolBlocks.delete(activeToolBlockId);
                  activeToolBlockId = null;
                }
                break;

              case "message_delta":
                if (event.delta?.stop_reason) {
                  if (inThinkingBlock) {
                    yield { type: "text", content: `</${"think"}>\n` };
                    inThinkingBlock = false;
                  }
                  yield { type: "done", finish_reason: event.delta.stop_reason };
                }
                if (event.usage) {
                  yield {
                    type: "usage",
                    usage: {
                      input_tokens: event.usage.input_tokens ?? 0,
                      output_tokens: event.usage.output_tokens ?? 0,
                    },
                  };
                }
                break;

              case "message_stop":
                if (inThinkingBlock) {
                  yield { type: "text", content: `</${"think"}>\n` };
                  inThinkingBlock = false;
                }
                yield { type: "done" };
                return;
            }
          } catch {
            // skip malformed JSON
          }
        }
      }

      if (inThinkingBlock) {
        yield { type: "text", content: `</${"think"}>\n` };
      }
      yield { type: "done" };
    },
  };
}

function convertMessages(messages: Message[]): {
  system?: string;
  messages: any[];
} {
  let system: string | undefined;
  const converted: any[] = [];

  for (const msg of messages) {
    if (msg.role === "system") {
      system = msg.content;
    } else if (msg.role === "tool") {
      const content: any[] = [
        {
          type: "tool_result",
          tool_use_id: msg.tool_call_id,
          content: msg.images && msg.images.length > 0
            ? [
                { type: "text", text: msg.content },
                ...msg.images.map((img) => ({
                  type: "image",
                  source: { type: "base64", media_type: img.media_type, data: img.data },
                })),
              ]
            : msg.content,
        },
      ];
      converted.push({ role: "user", content });
    } else if (msg.role === "assistant" && msg.tool_calls?.length) {
      const content: any[] = [];
      if (msg.images && msg.images.length > 0) {
        content.push({ type: "text", text: msg.content });
        for (const img of msg.images) {
          content.push({
            type: "image",
            source: { type: "base64", media_type: img.media_type, data: img.data },
          });
        }
      } else if (msg.content) {
        content.push({ type: "text", text: msg.content });
      }
      for (const tc of msg.tool_calls) {
        let input: Record<string, unknown> = {};
        try {
          const parsed = JSON.parse(tc.arguments || "{}");
          if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) input = parsed;
        } catch {
          // Keep malformed historical tool calls recoverable. The paired
          // tool_result carries the error text; Anthropic still requires an
          // object-shaped tool_use input when replaying conversation history.
        }
        content.push({
          type: "tool_use",
          id: tc.id,
          name: tc.name,
          input,
        });
      }
      converted.push({ role: "assistant", content });
    } else if (msg.images && msg.images.length > 0) {
      const content: any[] = [
        { type: "text", text: msg.content },
        ...msg.images.map((img) => ({
          type: "image",
          source: { type: "base64", media_type: img.media_type, data: img.data },
        })),
      ];
      converted.push({ role: msg.role, content });
    } else {
      converted.push({ role: msg.role, content: msg.content });
    }
  }

  return { system, messages: converted };
}

function formatTools(tools: ToolDefinition[]): any[] {
  return tools.map((t) => ({
    name: t.name,
    description: t.description,
    input_schema: t.parameters,
  }));
}
