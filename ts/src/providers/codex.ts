import type {
  CompletionRequest,
  Message,
  Provider,
  StreamEvent,
  ToolDefinition,
} from "../core/types.js";

interface CodexProviderOptions {
  api_key: string;
  base_url: string;
  model: string;
  /** ChatGPT account id from the ID token; sent as chatgpt-account-id,
   *  matching Codex CLI / pi-ai behaviour on the backend. */
  account_id?: string;
  originator?: string;
  /** Max output tokens. Maps to the Responses API max_output_tokens. */
  max_tokens?: number;
}

/**
 * Codex provider — speaks the OpenAI Responses API, NOT Chat Completions.
 *
 * Endpoint: POST {base_url}/responses
 * The Responses API uses different request/response shapes from Chat Completions.
 */
export function codexProvider(opts: CodexProviderOptions): Provider {
  const base = opts.base_url.replace(/\/$/, "");

  return {
    async *stream_completion(request: CompletionRequest): AsyncIterable<StreamEvent> {
      // Build Responses API input from messages
      const input = buildInput(request.messages);
      const instructions = extractInstructions(request.messages);

      const body: Record<string, unknown> = {
        model: request.model || opts.model,
        input,
        stream: true,
        store: false,
      };

      if (opts.max_tokens) {
        body.max_output_tokens = opts.max_tokens;
      }

      if (instructions) {
        body.instructions = instructions;
      }

      if (request.tools.length > 0) {
        body.tools = formatTools(request.tools);
      }

      let res: Response;
      try {
        res = await fetch(`${base}/codex/responses`, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Authorization: `Bearer ${opts.api_key}`,
            "OpenAI-Beta": "responses=experimental",
            "originator": opts.originator ?? "pi",
            ...(opts.account_id ? { "chatgpt-account-id": opts.account_id } : {}),
          },
          body: JSON.stringify(body),
        });
      } catch {
        // Connection-level failure (server unreachable, network down).
        // Undici's raw "fetch failed" is meaningless to the user — yield a
        // structured error the loop can surface cleanly instead.
        yield { type: "error", error: "Cannot reach the model service. Check your internet connection and try again." };
        return;
      }

      if (!res.ok) {
        const text = await res.text();
        yield { type: "error", error: `Codex API error ${res.status}: ${text}` };
        return;
      }

      const reader = res.body?.getReader();
      if (!reader) {
        yield { type: "error", error: "No response body" };
        return;
      }

      const decoder = new TextDecoder();
      let buffer = "";

      // Track response items
      // Stream fragments use the item id. Follow-up requests use the call id.
      const calls = new Map<string,{id:string;args:string}>();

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
            yield { type: "done" };
            return;
          }

          let event: Record<string, unknown>;
          try {
            event = JSON.parse(data);
          } catch {
            continue;
          }

          const eventType = event.type as string;

          // Response output items
          if (eventType === "response.output_item.added") {
            const item = event.item as Record<string, unknown> | undefined;
            if (item) {
              if (item.type === "function_call") {
                const key = String(item.id ?? item.call_id ?? "");
                const id = String(item.call_id ?? key);
                if (!key || calls.has(key)) throw Error("Invalid function call identity");
                calls.set(key,{id,args:""});
                yield {
                  type: "tool_call_start",
                  tool_call_id: id,
                  tool_name: String(item.name ?? ""),
                };
              }
            }
          }

          // Content deltas — Responses API uses "response.output_text.delta" with raw string delta
          if (eventType === "response.output_text.delta" && typeof event.delta === "string") {
            yield { type: "text", content: event.delta };
          }

          // Function call argument deltas — delta is a raw string
          if (eventType === "response.function_call_arguments.delta" && typeof event.delta === "string") {
            const call = event.item_id ? calls.get(String(event.item_id)) :
              calls.size === 1 ? calls.values().next().value : undefined;
            if (!call) throw Error("Unmatched function arguments");
            call.args += event.delta;
            yield {
              type: "tool_call_delta",
              tool_call_id: call.id,
              arguments_fragment: event.delta,
            };
          }

          // Output item done
          if (eventType === "response.output_item.done") {
            const item = event.item as Record<string, unknown> | undefined;
            if (item?.type === "function_call") {
              const key = String(item.id ?? item.call_id ?? "");
              const call = calls.get(key);
              if (!call) throw Error("Unmatched function result");
              if (call.args && typeof item.arguments === "string" && item.arguments !== call.args) {
                throw Error("Inconsistent function arguments");
              }
              if (typeof item.arguments === "string" && !call.args) {
                yield { type:"tool_call_delta", tool_call_id:call.id, arguments_fragment:item.arguments };
              }
              calls.delete(key);
              yield { type: "tool_call_end", tool_call_id: call.id };
            }
          }

          if (eventType === "response.failed" || eventType === "error" || eventType === "response.incomplete") {
            yield { type: "error", error: "The response was interrupted." };
            return;
          }
          // Response completed
          if (eventType === "response.completed") {
            yield { type: "done", finish_reason: "stop" };
            return;
          }

          // Usage
          if (eventType === "response.completed") {
            const resp = event.response as Record<string, unknown> | undefined;
            const usage = resp?.usage as Record<string, unknown> | undefined;
            if (usage) {
              yield {
                type: "usage",
                usage: {
                  input_tokens: (usage.input_tokens as number) ?? 0,
                  output_tokens: (usage.output_tokens as number) ?? 0,
                },
              };
            }
          }
        }
      }

      yield { type: "done" };
    },
  };
}

/**
 * Build Responses API input from internal messages.
 * Strips system messages (handled via instructions) and tool calls.
 */
function buildInput(messages: Message[]): any[] {
  const input: any[] = [];

  for (const msg of messages) {
    if (msg.role === "system") continue; // handled via instructions

    if (msg.role === "assistant") {
      if (msg.tool_calls && msg.tool_calls.length > 0) {
        // Include text content if any
        if (msg.content) {
          input.push({
            type: "message",
            role: "assistant",
            content: [{ type: "output_text", text: msg.content }],
          });
        }
        // Include function calls
        for (const tc of msg.tool_calls) {
          input.push({
            type: "function_call",
            name: tc.name,
            arguments: tc.arguments,
            call_id: tc.id,
          });
        }
      } else {
        input.push({
          type: "message",
          role: "assistant",
          content: [{ type: "output_text", text: msg.content }],
        });
      }
    } else if (msg.role === "tool") {
      // Tool output — include images if present
      if (msg.images && msg.images.length > 0) {
        const contentParts: any[] = [{ type: "input_text", text: msg.content }];
        for (const img of msg.images) {
          contentParts.push({
            type: "input_image",
            image_url: `data:${img.media_type};base64,${img.data}`,
          });
        }
        input.push({
          type: "function_call_output",
          call_id: msg.tool_call_id,
          output: contentParts,
        });
      } else {
        input.push({
          type: "function_call_output",
          call_id: msg.tool_call_id,
          output: msg.content,
        });
      }
    } else {
      const contentParts: any[] = [{ type: "input_text", text: msg.content }];
      if (msg.images && msg.images.length > 0) {
        for (const img of msg.images) {
          contentParts.push({
            type: "input_image",
            image_url: `data:${img.media_type};base64,${img.data}`,
          });
        }
      }
      input.push({
        type: "message",
        role: msg.role,
        content: contentParts,
      });
    }
  }

  return input;
}

/**
 * Extract system prompt from messages for the instructions field.
 */
function extractInstructions(messages: Message[]): string {
  for (const msg of messages) {
    if (msg.role === "system") return msg.content;
  }
  return "";
}

function formatTools(tools: ToolDefinition[]): any[] {
  return tools.map((t) => ({
    type: "function",
    name: t.name,
    description: t.description,
    parameters: t.parameters,
  }));
}
