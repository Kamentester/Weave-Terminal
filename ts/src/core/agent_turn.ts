import type { CompletionRequest, Provider, ToolCall } from "./types.js";
import { ToolCallAssembler } from "./stream_tool_calls.js";
import { withIdleTimeout } from "./skill_gates.js";

interface Completion {
  textContent: string;
  toolCalls: ToolCall[];
  stopReason?: string;
  failed: boolean;
  timedOut: boolean;
  inputTokens?: number;
  incomplete: boolean;
}

interface AgentHost {
  maxTurns: number;
  idleMs?: number;
  onText?: (chunk: string) => void;
  prepare(): Promise<CompletionRequest | undefined>;
  receive(result: Completion, turn: number): Promise<"stop" | "retry" | "execute">;
  execute(call: ToolCall): Promise<void>;
  afterTools(): boolean;
}

// The host owns context, policy, and persistence. Only this driver advances
// the model, assembles calls, and sequences each batch before another turn.
export async function runAgentTurns(provider: Provider, host: AgentHost) {
  for (let turn = 0; turn < host.maxTurns; turn++) {
    const request = await host.prepare();
    if (!request) return;
    const assembler = new ToolCallAssembler();
    const ended = new Set<string>();
    const result: Completion = {
      textContent: "", toolCalls: [], failed: false, timedOut: false, incomplete: false,
    };
    try {
      for await (const event of withIdleTimeout(provider.stream_completion(request), host.idleMs ?? 120_000, "stream")) {
        switch (event.type) {
          case "text":
            result.textContent += event.content ?? "";
            host.onText?.(event.content ?? "");
            break;
          case "tool_call_start":
          case "tool_call_delta":
            if (event.tool_call_id && ended.has(event.tool_call_id)) result.incomplete = true;
            assembler.ingest(event);
            break;
          case "tool_call_end":
            if (!event.tool_call_id || ended.has(event.tool_call_id)) result.incomplete = true;
            else ended.add(event.tool_call_id);
            break;
          case "usage":
            if (event.usage?.input_tokens) result.inputTokens = event.usage.input_tokens;
            break;
          case "done":
            result.stopReason = event.finish_reason;
            break;
          case "error":
            result.failed = true;
            result.stopReason = event.error ?? "error";
            break;
        }
      }
    } catch (err) {
      if (!String(err).includes("idle-timeout")) throw err;
      result.timedOut = true;
    }
    result.toolCalls = assembler.calls();
    result.incomplete ||= ended.size !== result.toolCalls.length || assembler.invalidCalls().length > 0 || result.toolCalls.some(call => !ended.has(call.id));
    const next = await host.receive(result, turn);
    if (next === "stop") return;
    if (next === "retry") continue;
    for (const call of result.toolCalls) await host.execute(call);
    if (!host.afterTools()) return;
  }
}
