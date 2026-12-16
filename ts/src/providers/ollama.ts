import type {
  CompletionRequest,
  Message,
  Provider,
  StreamEvent,
  ToolDefinition,
} from "../core/types.js";

interface OllamaOptions {
  base_url?: string;
  model: string;
  num_ctx?: number;
  /** Max output tokens. Maps to Ollama's num_predict. */
  max_tokens?: number;
}

/**
 * Ollama native chat API provider.
 * Uses POST /api/chat (not the OpenAI-compat shim) to avoid silent
 * context truncation from the shim's default 2048-token window.
 */

import { thinkingEffortToNumber } from "../core/types.js";
export function ollamaProvider(opts: OllamaOptions): Provider {
  const base = opts.base_url ?? "http://localhost:11434";
  const numCtx =
    opts.num_ctx ??
    (parseInt(process.env.WEAVE_OLLAMA_NUM_CTX ?? process.env.OLLAMA_CONTEXT_LENGTH ?? "", 10) ||
    32768);

  return {
    async *stream_completion(request: CompletionRequest): AsyncIterable<StreamEvent> {
      const body: Record<string, unknown> = {
        model: opts.model,
        messages: formatMessages(request.messages),
        stream: true,
        think: request.thinking !== "off",
        options: { num_ctx: numCtx, ...(opts.max_tokens ? { num_predict: opts.max_tokens } : {}) },
        ...(request.thinking && request.thinking !== "off" ? { thinking_effort: thinkingEffortToNumber(request.thinking) } : {}),
      };

      if (request.tools.length > 0) {
        body.tools = formatTools(request.tools);
      }

      let res: Response;
      try {
        res = await fetch(`${base}/api/chat`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(body),
        });
      } catch {
        // Connection-level failure: the local Ollama server is almost always
        // the cause. Name it plainly instead of leaking "fetch failed".
        yield { type: "error", error: `Cannot reach the Ollama server at ${base}. Is it running?` };
        return;
      }

      if (!res.ok) {
        const text = await res.text();
        yield { type: "error", error: `Ollama API error ${res.status}: ${text}` };
        return;
      }

      const reader = res.body?.getReader();
      if (!reader) {
        yield { type: "error", error: "No response body" };
        return;
      }

      const decoder = new TextDecoder();
      let buffer = "";
      let toolCallId = "";
      let toolCallName = "";
      let toolCallArgs = "";
      let emittedToolStart = false;
      let inReasoningBlock = false;

      while (true) {
        const { done, value } = await reader.read();
        if (done) break;

        buffer += decoder.decode(value, { stream: true });
        const lines = buffer.split("\n");
        buffer = lines.pop() ?? "";

        for (const line of lines) {
          if (!line.trim()) continue;

          let parsed: Record<string, unknown>;
          try {
            parsed = JSON.parse(line);
          } catch {
            continue;
          }

          // Text content delta
          const msg = parsed.message as Record<string, unknown> | undefined;
          if (msg && typeof msg.thinking === "string" && msg.thinking) {
            if (!inReasoningBlock) {
              yield { type: "text", content: `<${"think"}>` };
              inReasoningBlock = true;
            }
            yield { type: "text", content: msg.thinking };
          }
          if (msg && typeof msg.content === "string" && msg.content) {
            if (inReasoningBlock) {
              yield { type: "text", content: `</${"think"}>\n` };
              inReasoningBlock = false;
            }
            yield { type: "text", content: msg.content };
          }

          // Tool calls — Ollama sends them in a single message (not streamed incrementally)
          if (msg && Array.isArray(msg.tool_calls)) {
            for (const tc of msg.tool_calls) {
              const fn = (tc as Record<string, unknown>).function as Record<string, unknown> | undefined;
              if (!fn) continue;

              toolCallId = `call_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`;
              toolCallName = (fn.name as string) ?? "";
              // Ollama may return arguments as an object or a string
              const rawArgs = fn.arguments;
              toolCallArgs = typeof rawArgs === "object" ? JSON.stringify(rawArgs) : String(rawArgs ?? "{}");

              yield { type: "tool_call_start", tool_call_id: toolCallId, tool_name: toolCallName };
              yield { type: "tool_call_delta", tool_call_id: toolCallId, arguments_fragment: toolCallArgs };
              yield { type: "tool_call_end", tool_call_id: toolCallId };
            }
          }

          // Done flag
          if (parsed.done === true) {
            if (inReasoningBlock) {
              yield { type: "text", content: `</${"think"}>\n` };
              inReasoningBlock = false;
            }
            yield { type: "done" };
            return;
          }
        }
      }

      if (inReasoningBlock) {
        yield { type: "text", content: `</${"think"}>\n` };
        inReasoningBlock = false;
      }
      yield { type: "done" };
    },
  };
}

function formatMessages(messages: Message[]): any[] {
  return messages.map((m) => {
    const out: Record<string, unknown> = { role: m.role, content: m.content };
    if (m.tool_calls) {
      out.tool_calls = m.tool_calls.map((tc) => {
        let parsedArgs = {};
        try {
          parsedArgs = JSON.parse(tc.arguments);
        } catch {
          parsedArgs = tc.arguments;
        }
        return {
          function: {
            name: tc.name,
            arguments: parsedArgs,
          },
        };
      });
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
