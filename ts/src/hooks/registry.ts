/**
 * HookRegistry — stores, sorts, and dispatches hooks.
 *
 * The registry is the central hub. Register callbacks for events,
 * dispatch them in priority order, and collect results.
 *
 * Usage:
 *   const hooks = new HookRegistry();
 *   hooks.on("pre_tool_call", { id: "block-rm", priority: 10 }, (args) => {
 *     if (args.tool_name === "bash" && args.args.command?.includes("rm -rf")) {
 *       return { action: "block", message: "Blocked: rm -rf is not allowed" };
 *     }
 *   });
 */

import type {
  HookEvent,
  HookCallback,
  HookRegistration,
  PreToolCallResult,
  PreLlmCallResult,
  PreVerifyResult,
  PreToolCallArgs,
  PreLlmCallArgs,
  PreVerifyArgs,
  PostToolCallArgs,
  PostLlmCallArgs,
  TransformToolResultArgs,
  TransformLlmOutputArgs,
  OnSessionStartArgs,
  OnSessionEndArgs,
} from "./types.js";

let nextId = 0;

export class HookRegistry {
  private hooks = new Map<HookEvent, HookRegistration[]>();
  private declareCapability: ((reg: HookRegistration) => void) | null = null;
  private undeclareCapability: ((id: string) => void) | null = null;

  /**
   * Attach a capability declarer. When set, every registration also writes
   * its node/edge into the shared capability graph. The hook map remains the
   * dispatch source of truth; declaration reflects it.
   */
  setCapabilityDeclarer(
    declare: (reg: HookRegistration) => void,
    undeclare?: (id: string) => void
  ): void {
    this.declareCapability = declare;
    this.undeclareCapability = undeclare ?? null;
  }

  /** All registrations, flattened across events, in registration order. */
  registrations(): HookRegistration[] {
    const all: HookRegistration[] = [];
    for (const list of this.hooks.values()) all.push(...list);
    return all;
  }

  /** Register a hook callback for an event. Returns the assigned id. */
  private add(
    event: HookEvent,
    callback: HookCallback,
    options?: { id?: string; priority?: number; description?: string }
  ): string {
    const reg: HookRegistration = {
      id: options?.id ?? `hook_${++nextId}`,
      event,
      callback,
      priority: options?.priority ?? 100,
      description: options?.description,
    };

    const list = this.hooks.get(event) ?? [];
    list.push(reg);
    list.sort((a, b) => a.priority - b.priority);
    this.hooks.set(event, list);
    this.declareCapability?.(reg);
    return reg.id;
  }

  /** Remove a hook by the id returned from registration. */
  private remove(event: HookEvent, id: string): void {
    const current = this.hooks.get(event);
    if (current) {
      const idx = current.findIndex((r) => r.id === id);
      if (idx >= 0) {
        current.splice(idx, 1);
        this.undeclareCapability?.(id);
      }
    }
  }

  /** Register a hook callback for an event */
  on(
    event: HookEvent,
    callback: HookCallback,
    options?: { id?: string; priority?: number; description?: string }
  ): () => void {
    const id = this.add(event, callback, options);
    return () => this.remove(event, id);
  }

  /**
   * Register a hook and return the assigned id. For callers (the skill
   * lifecycle) that need the id to build PROVIDES edges in the graph.
   */
  onWithId(
    event: HookEvent,
    callback: HookCallback,
    options?: { id?: string; priority?: number; description?: string }
  ): { id: string; unsubscribe: () => void } {
    const id = this.add(event, callback, options);
    return { id, unsubscribe: () => this.remove(event, id) };
  }

  /** Register multiple hooks at once */
  register(definitions: {
    event: HookEvent;
    callback: HookCallback;
    id?: string;
    priority?: number;
    description?: string;
  }[]): () => void {
    const unsubs = definitions.map((d) =>
      this.on(d.event, d.callback, {
        id: d.id,
        priority: d.priority,
        description: d.description,
      })
    );
    return () => unsubs.forEach((u) => u());
  }

  /** Get all hooks for an event, sorted by priority */
  getHooks(event: HookEvent): HookRegistration[] {
    return this.hooks.get(event) ?? [];
  }

  /** Check if any hooks are registered for an event */
  has(event: HookEvent): boolean {
    const list = this.hooks.get(event);
    return !!list && list.length > 0;
  }

  /** Count total registered hooks */
  count(): number {
    let total = 0;
    for (const list of this.hooks.values()) {
      total += list.length;
    }
    return total;
  }

  /** Remove all hooks */
  clear(): void {
    this.hooks.clear();
  }

  // ─── Dispatch methods (typed per event) ──────────────────────────────────

  /**
   * Dispatch pre_tool_call. Returns the first block decision, or null
   * if no hook blocked.
   */
  async dispatchPreToolCall(args: PreToolCallArgs): Promise<PreToolCallResult | null> {
    for (const reg of this.getHooks("pre_tool_call")) {
      try {
        const result = await (reg.callback as any)(args);
        if (result?.action === "block") {
          return result as PreToolCallResult;
        }
      } catch (err) {
        console.error(`Hook ${reg.id} error:`, err);
      }
    }
    return null;
  }

  /** Dispatch post_tool_call (observer only) */
  async dispatchPostToolCall(args: PostToolCallArgs): Promise<void> {
    for (const reg of this.getHooks("post_tool_call")) {
      try {
        await (reg.callback as any)(args);
      } catch (err) {
        console.error(`Hook ${reg.id} error:`, err);
      }
    }
  }

  /**
   * Dispatch pre_llm_call. Returns injected context, or null if no
   * hook returned context.
   */
  async dispatchPreLlmCall(args: PreLlmCallArgs): Promise<string | null> {
    const contexts: string[] = [];

    for (const reg of this.getHooks("pre_llm_call")) {
      try {
        const result = await (reg.callback as any)(args);
        if (typeof result === "string" && result) {
          contexts.push(result);
        } else if (result?.context) {
          contexts.push(result.context);
        }
      } catch (err) {
        console.error(`Hook ${reg.id} error:`, err);
      }
    }

    return contexts.length > 0 ? contexts.join("\n\n") : null;
  }

  /** Dispatch post_llm_call (observer only) */
  async dispatchPostLlmCall(args: PostLlmCallArgs): Promise<void> {
    for (const reg of this.getHooks("post_llm_call")) {
      try {
        await (reg.callback as any)(args);
      } catch (err) {
        console.error(`Hook ${reg.id} error:`, err);
      }
    }
  }

  /**
   * Dispatch transform_tool_result. Hooks chain: each receives the
   * output of the previous. void means no change. Returns the
   * final transformed result, or null if no hook changed it.
   */
  async dispatchTransformToolResult(args: TransformToolResultArgs): Promise<string | null> {
    let current = args.result;
    const original = args.result;
    let changed = false;

    for (const reg of this.getHooks("transform_tool_result")) {
      try {
        const result = await (reg.callback as any)({ ...args, result: current });
        if (typeof result === "string" && result !== current) {
          current = result;
          changed = true;
        }
      } catch (err) {
        console.error(`Hook ${reg.id} error:`, err);
      }
    }

    return changed ? current : null;
  }

  /**
   * Dispatch transform_llm_output. Hooks chain: each receives the
   * output of the previous. void means no change. Returns the
   * final transformed response, or null if no hook changed it.
   */
  async dispatchTransformLlmOutput(args: TransformLlmOutputArgs): Promise<string | null> {
    let current = args.response;
    const original = args.response;
    let changed = false;

    for (const reg of this.getHooks("transform_llm_output")) {
      try {
        const result = await (reg.callback as any)({ ...args, response: current });
        if (typeof result === "string" && result !== current) {
          current = result;
          changed = true;
        }
      } catch (err) {
        console.error(`Hook ${reg.id} error:`, err);
      }
    }

    return changed ? current : null;
  }

  /** Dispatch on_session_start (observer only) */
  async dispatchOnSessionStart(args: OnSessionStartArgs): Promise<void> {
    for (const reg of this.getHooks("on_session_start")) {
      try {
        await (reg.callback as any)(args);
      } catch (err) {
        console.error(`Hook ${reg.id} error:`, err);
      }
    }
  }

  /** Dispatch on_session_end (observer only) */
  async dispatchOnSessionEnd(args: OnSessionEndArgs): Promise<void> {
    for (const reg of this.getHooks("on_session_end")) {
      try {
        await (reg.callback as any)(args);
      } catch (err) {
        console.error(`Hook ${reg.id} error:`, err);
      }
    }
  }

  /**
   * Dispatch pre_verify. Returns a continue directive, or null if
   * no hook wants to keep the agent going.
   */
  async dispatchPreVerify(args: PreVerifyArgs): Promise<PreVerifyResult | null> {
    for (const reg of this.getHooks("pre_verify")) {
      try {
        const result = await (reg.callback as any)(args);
        if (result?.action === "continue") {
          return result as PreVerifyResult;
        }
      } catch (err) {
        console.error(`Hook ${reg.id} error:`, err);
      }
    }
    return null;
  }
}
