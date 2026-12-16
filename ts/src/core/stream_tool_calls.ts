/**
 * Identity-keyed assembly of streamed tool-call fragments with explicit state machine.
 *
 * Providers stream a tool call as a start event, a series of argument
 * fragments, and an end event. When a model emits several tool calls in one
 * turn, some providers interleave those fragments rather than completing one
 * call before starting the next. Associating each fragment with "the most
 * recently started call" corrupts the arguments in that case: bytes from one
 * call land on another.
 *
 * ToolCallAssembler keys every fragment by its provider call id (falling back
 * to deterministic request-local sequence IDs when a fragment carries no id),
 * so interleaved calls each retain their own name, id and argument bytes.
 *
 * Each call transitions through explicit states: open → complete or invalid.
 * Illegal transitions (duplicate start, delta after end, end before start)
 * produce bounded diagnostics rather than silent state mutation. The agent
 * loop consumes complete ToolCall objects from calls() and never reasons about
 * fragment ordering itself — assembly is normalised once, here, at the
 * provider boundary.
 */
import type { StreamEvent, ToolCall } from "./types.js";

type CallState = "open" | "complete" | "invalid";

interface CallRecord {
  call: ToolCall;
  state: CallState;
  invalidReason?: string;
}

export interface ProtocolDiagnostic {
  callId: string;
  transition: string;
  reason: string;
}

const MAX_DIAGNOSTICS = 50;

export class ToolCallAssembler {
  private readonly byId = new Map<string, CallRecord>();
  private readonly order: string[] = [];
  private readonly diagnostics: ProtocolDiagnostic[] = [];
  private lastId: string | null = null;
  private seq = 0;

  /** Feed one stream event. Only tool_call_start / tool_call_delta / tool_call_end are used. */
  ingest(event: StreamEvent): void {
    switch (event.type) {
      case "tool_call_start": {
        const id = event.tool_call_id ?? `call_${this.seq++}`;
        const existing = this.byId.get(id);
        
        if (existing) {
          // Duplicate start: illegal transition
          this.markInvalid(id, `duplicate start (state: ${existing.state})`);
          break;
        }
        
        // New call: open state
        const call: ToolCall = { id, name: event.tool_name ?? "", arguments: "" };
        this.byId.set(id, { call, state: "open" });
        this.order.push(id);
        this.lastId = id;
        break;
      }
      
      case "tool_call_delta": {
        const id = event.tool_call_id ?? this.lastId;
        if (id === null) break; // fragment with no identity and no open call: drop
        
        let record = this.byId.get(id);
        if (!record) {
          // Delta for unknown id: implicit start (some providers omit start event)
          const call: ToolCall = { id, name: "", arguments: "" };
          record = { call, state: "open" };
          this.byId.set(id, record);
          this.order.push(id);
        } else if (record.state === "complete") {
          // Delta after end: illegal transition
          this.markInvalid(id, "delta after end");
          break;
        } else if (record.state === "invalid") {
          // Already invalid: ignore further deltas
          break;
        }
        
        record.call.arguments += event.arguments_fragment ?? "";
        this.lastId = id;
        break;
      }
      
      case "tool_call_end": {
        const id = event.tool_call_id ?? this.lastId;
        if (id === null) break;
        
        const record = this.byId.get(id);
        if (!record) {
          // End before start: illegal transition
          this.recordDiagnostic(id, "end", "end before start");
          break;
        }
        
        if (record.state === "open") {
          record.state = "complete";
        } else if (record.state === "complete") {
          // Duplicate end: illegal transition
          this.markInvalid(id, "duplicate end");
        }
        // If already invalid, ignore
        break;
      }
      
      default:
        break;
    }
  }

  /** Assembled calls eligible for parsing (open or complete, not invalid). */
  calls(): ToolCall[] {
    return this.order
      .map((id) => this.byId.get(id)!)
      .filter((record) => record.state !== "invalid")
      .map((record) => record.call);
  }

  /** Invalid calls with diagnostic reasons. */
  invalidCalls(): Array<{ call: ToolCall; reason: string }> {
    return this.order
      .map((id) => this.byId.get(id)!)
      .filter((record): record is CallRecord & { invalidReason: string } => 
        record.state === "invalid" && record.invalidReason !== undefined
      )
      .map((record) => ({ call: record.call, reason: record.invalidReason }));
  }

  /** Protocol diagnostics (bounded). */
  getDiagnostics(): ProtocolDiagnostic[] {
    return [...this.diagnostics];
  }

  get size(): number {
    return this.order.length;
  }

  private markInvalid(id: string, reason: string): void {
    const record = this.byId.get(id);
    if (record) {
      record.state = "invalid";
      record.invalidReason = reason;
    }
    this.recordDiagnostic(id, "invalid", reason);
  }

  private recordDiagnostic(callId: string, transition: string, reason: string): void {
    if (this.diagnostics.length < MAX_DIAGNOSTICS) {
      this.diagnostics.push({ callId, transition, reason });
    }
  }
}
