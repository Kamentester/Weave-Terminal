import { randomUUID } from "crypto";
import { readFileSync } from "fs";
import type {
  AgentOptions,
  AgentResult,
  Message,
  Provider,
  ToolCall,
  ToolResult,
} from "./types.js";
import { ToolRegistry } from "./registry.js";
import { buildSystemPrompt } from "./system_prompt.js";
import { taskHint } from "./tasks.js";
import { HookRegistry } from "../hooks/registry.js";
import { decomposeTask, orchestrate, shouldBypassSubagents, summariseResults, spawnSubagent, type SubagentResult, type SubagentTask } from "./subagent.js";
import { createSession, updateSession, readProgress, appendProgress, clearProgress } from "./session.js";
import { maybeRetire, budgetFor, estimateMessagesTokens } from "./context_window.js";
import { runAgentTurns } from "./agent_turn.js";
import { matchRecall, appendSessionLog, groupTurns, turnId, buildRecord, readRecall, clearRecall } from "./recall.js";
import { buildOverlayNudgeWithProvenance } from "./overlay_router.js";
import { decideRoute } from "./router.js";
import { ensureStructureMapFresh } from "./structure_map.js";
import { parseToolCallArgs } from "./tool_args.js";

import { recoverPseudoToolCalls } from "./pseudo_tool_calls.js";
import { getSkill, matchRelevantSkill, loadExecutableSkill, RuntimeSkillApi, parseExplicitInvocation, type Skill, type ExplicitInvocation } from "./skills.js";
import { declareSkill } from "./capability_compile.js";
import { learnFromNoSkillTrace, recordSkillInvocation } from "./skill_learning.js";
import { detectPatterns } from "./pattern_detector.js";
import { scaffoldSkill, saveScaffold } from "./skill_scaffolder.js";
import { detectSkillFailures } from "./skill_fixer.js";
import { runSkillMaintenance, runSkillPromotion, type SkillPromotionInput } from "./skill_maintenance.js";
import { recordPersistedRequestAndMaintain } from "./self_maintenance.js";
import { maintainPreferenceBudget } from "./preference_file.js";
import { findLatestSessionSkill, findMaintenanceTrigger, recordObservation, patternKey, type ObservationType } from "./observations.js";
import { detectSignals } from "./signal_capture.js";
import { classifyToolCallCapability, buildToolFormatNudge, type ToolCallCapability } from "./model_capability.js";
import { stripThinkingBlocks } from "../ui/text.js";
import {
  decideDelegation,
  assessDelegationReasons,
  detectsNoSubagents,
  isBoundedLocalTask,
} from "./delegation_gate.js";
import {
  loadRunState,
  saveRunState,
  clearRunState,
  buildRecoveryPrompt,
  type ActiveRun,
} from "./run_state.js";

/** Max times pre_verify can nudge the agent in one turn */
const MAX_VERIFY_NUDGES = 3;
const MAX_CONTINUE_NUDGES = 5;

/** Conservative guard for text-model continuation nudges. */
function requestsUserInput(text: string): boolean {
  const visible = stripThinkingBlocks(text).trim();
  if (!visible) return false;
  if (/[?？](?:\s|$)/.test(visible)) return true;
  return /\b(?:give|tell|send|provide|share|show)\s+me\b|\b(?:please\s+)?(?:clarify|confirm|choose|select)\b|\blet me know\b/i.test(visible);
}

/** A matched skill is an execution contract, so future-tense acknowledgement is not completion. */
function promisesFutureAction(text: string): boolean {
  const visible = stripThinkingBlocks(text).trim();
  if (!visible) return false;
  return /\b(?:i(?:'m| am)\s+(?:starting|beginning|checking|investigating|looking|working)|i(?:'ll| will)\s+(?:start|begin|check|inspect|investigate|look|fix|apply|patch|update|edit|write)|starting\s+(?:now|the)|let me\s+(?:start|begin|check|inspect|investigate|look|fix))\b/i.test(visible);
}

/**
 * spawn_subagent tool — offered to the model so it can create bespoke subagents
 * mid-loop when the route-driven decomposition doesn't fit the need. Intercepted
 * in the tool-execution section (not registered in the generic registry) because
 * spawning needs the provider/model/cwd the loop holds and tools don't.
 */
const SPAWN_SUBAGENT_TOOL = {
  name: "spawn_subagent",
  description: "Spawn a subagent for a self-contained subtask: recon, worker, or reviewer. Results return here for synthesis.",
  parameters: {
    type: "object" as const,
    properties: {
      role: {
        type: "string",
        description: "recon | worker | reviewer | specialist",
        enum: ["recon", "worker", "reviewer", "specialist"],
      },
      prompt: {
        type: "string",
        description: "Self-contained instruction for the subagent. Recon: what to find. Worker: surgical edit instruction with file paths. Reviewer: what to verify and against which criteria.",
      },
      files: {
        type: "array",
        items: { type: "string" },
        description: "Optional target file paths for the subagent.",
      },
      agent_name: {
        type: "string",
        description: "Optional name for the ephemeral agent.",
      },
    },
    required: ["role", "prompt"],
  },
};

const SUBAGENT_ROLES = ["recon", "worker", "reviewer", "specialist"] as const;

/**
 * Intercept spawn_subagent tool calls. Spawning needs the provider/model/cwd the
 * loop holds, so it can't run through the generic registry. Returns a ToolResult
 * shaped like any other, so the rest of the tool-execution path (hooks, transform,
 * changed-file tracking) is shared with normal tools.
 */
async function runSpawnSubagent(
  call: ToolCall,
  args: Record<string, unknown>,
  provider: Provider,
  opts: AgentOptions
): Promise<ToolResult> {
  const roleRaw = typeof args.role === "string" ? args.role : "worker";
  const role = (SUBAGENT_ROLES as readonly string[]).includes(roleRaw)
    ? (roleRaw as (typeof SUBAGENT_ROLES)[number])
    : "worker";
  const subPrompt = typeof args.prompt === "string" ? args.prompt : "";
  if (!subPrompt) {
    return { status: "error", output: "spawn_subagent requires a non-empty 'prompt'." };
  }
  const files = Array.isArray(args.files)
    ? args.files.filter((f): f is string => typeof f === "string")
    : undefined;
  const task: SubagentTask = {
    id: call.id,
    type: role,
    prompt: subPrompt,
    files,
    agent_name: typeof args.agent_name === "string" ? args.agent_name : undefined,
  };
  try {
    const sub = await spawnSubagent(task, provider, {
      cwd: opts.cwd,
      model: opts.model,
      max_tokens: opts.max_tokens,
      thinking: opts.thinking,
    });
    return {
      status: sub.success ? "ok" : "error",
      output: sub.output,
      changed_files: sub.files_changed,
    };
  } catch (err) {
    return { status: "error", output: `Subagent failed: ${(err as Error).message}` };
  }
}

/**
 * The core agent loop. Sends messages to the provider, executes tool calls,
 * and collects results until the model stops calling tools.
 *
 * Hooks fire at every stage — pre/post tool, pre/post LLM, transforms,
 * verification. This is the Hermes-style lifecycle.
 */
export async function agentLoop(
  prompt: string,
  provider: Provider,
  registry: ToolRegistry,
  options: AgentOptions = {},
  hooks?: HookRegistry
): Promise<AgentResult> {
  const maxTurns = options.max_turns ?? 25;
  const cwd = options.cwd ?? process.cwd();
  const journal=options.continuity;
  const episode=randomUUID();
  const sessionId = journal?.head.id ?? options.session_id ?? `session_${Date.now()}`;
  const hookRegistry = hooks ?? new HookRegistry();
  const toolFailureCounts = new Map<string, number>();

  // Create a session metadata record only on the first call of a session.
  // Continuation calls (history provided) are part of the same REPL session;
  // the caller owns finalising the session log, so no new record is appended.
  const history=options.history ?? journal?.history();
  const isContinuation = !!history?.length;
  const sessionRecord = journal || isContinuation
    ? null
    : createSession(cwd, {
        session_id: sessionId,
        model: options.model ?? "unknown",
      });

  // Subagent delegation is wired below (route-driven auto-decompose + the
  // spawn_subagent tool). See the router + delegation block before the loop,
  // and runSpawnSubagent in the tool-execution path.

  // Check if a model is configured
  if (!options.model) {
    return {
      final_answer: "No model configured. Run /model to pick one.",
      turns: 0,
      messages: [],
      stop_reason: "no_model",
    };
  }

  // Build system prompt. kernel is compiled from .weave/kernel.md; the
  // capability brief is compiled from the live graph when one is provided.
  const sysPrompt = buildSystemPrompt(cwd, options.capability_graph);

  // Initialise message history. When a persisted conversation is provided,
  // continue it: refresh the system prompt (overlays may have changed) and
  // append the new prompt as the next user turn. Otherwise start fresh.
  let messages: Message[];
  const histLen = history?.length ?? 0;
  if (histLen) {
    messages = [...history!];
    if (messages[0]?.role === "system") {
      messages[0] = { role: "system", content: sysPrompt };
    } else {
      messages.unshift({ role: "system", content: sysPrompt });
    }
    // Sanitise any malformed tool-call arguments carried over from a prior
    // turn before they are serialised into the next provider request, so one
    // bad provider delta cannot poison all later turns. parseToolCallArgs is
    // the sole parser: a recoverable stream (duplicated/trailing objects) is
    // normalised to its first complete object; genuinely unparseable arguments
    // are neutralised to "{}". Either way the history stays serialisable, and
    // because historical calls are context only (never re-executed by the
    // loop) they cannot become executable with unintended defaults.
    for (let i = 0; i < messages.length; i++) {
      const msg = messages[i];
      if (msg.role !== "assistant" || !msg.tool_calls) continue;
      const cleaned = msg.tool_calls.map((call) => {
        const parsed = parseToolCallArgs(call.arguments);
        const next = parsed.ok ? JSON.stringify(parsed.value) : "{}";
        return next === call.arguments ? call : { ...call, arguments: next };
      });
      messages[i] = { ...msg, tool_calls: cleaned };
    }
    messages.push({ role: "user", content: prompt });
  } else {
    messages = [
      { role: "system", content: sysPrompt },
      { role: "user", content: prompt },
    ];
  }

  // Retirement moves the active exchange. Track the message itself across slices.
  const exchangeStart = messages[messages.length - 1];
  // ─── progress ledger: read on continuation, clear on fresh start ─────────
  // On a continuation (history provided), check the ledger for completed
  // delegation tasks. If any match the current prompt, inject a note so the
  // model knows what was already done. On a fresh start, clear stale entries.
  if (isContinuation) {
    const ledger = readProgress(cwd);
    if (ledger.length > 0) {
      const ledgerNote = `[Progress ledger — ${ledger.length} task(s) from this session:]\n${ledger.join("\n")}`;
      messages.push({ role: "system", content: ledgerNote });
    }
  } else {
    clearProgress(cwd);
  }

  let finalAnswer = "";
  let stopReason: string | undefined;
  // Index of the first message added by this invocation. The silent-model
  // fallback must never dredge tool results from prior prompts in history.
  const invocationStart = messages.length;
  let awaitingUser = false;
  let isFirstTurn = true;
  let verifyNudgeCount = 0;
  let continueNudgeCount = 0;
  let lastTurnHadToolCalls = false;
  let skillNudgeActive = false;
  const changedPaths: string[] = [];
  const traceSteps: string[] = [];
  const consultedObservationIds = new Set<string>();
  let providerHadError = false;
  let lastInputTokens = 0;
  let runtimeSkillApi: RuntimeSkillApi | null = null;
  let sessionEndDispatched = false;
  let pendingPromotion: Pick<SkillPromotionInput, "skillName" | "successSessions" | "triggerObservationId"> | null = null;

  // ─── run recovery: check for interrupted run ─────────────────────────────
  // An existing run.json means the previous run was interrupted. Load it,
  // build a recovery prompt, and inject it as context so the agent knows
  // what was in progress. Never repeat uncertain effects automatically.
  let activeRun: ActiveRun | null = null;
  const priorRun = loadRunState(cwd);
  const recoveredUncertain = priorRun?.uncertainAction;
  let uncertainRetryConsumed = false;
  if (priorRun && !options.recovery_action) {
    return {
      final_answer: "Interrupted work needs an operator choice before any model or tool call.",
      turns: messages.length,
      messages,
      stop_reason: "recovery_required",
    };
  }
  if (priorRun && options.recovery_action === "discard") {
    clearRunState(cwd);
  } else if (priorRun && (options.recovery_action === "resume" || options.recovery_action === "retry-uncertain")) {
    activeRun = { ...priorRun, requestId: priorRun.requestId ?? randomUUID(), phase: "recovering" };
    const recoveryPrompt = buildRecoveryPrompt(priorRun);
    if (recoveryPrompt) {
      // The operator explicitly chose to resume. Never enter recovery from an
      // automatic startup call because uncertain effects need human judgement.
      messages.push({ role: "user", content: recoveryPrompt });
      if (process.env.WEAVE_DEBUG) {
        console.error(`[run] recovering session ${priorRun.sessionId}, phase: ${priorRun.phase}`);
      }
    }
  }

  // Save initial run state before the first provider call
  if (!activeRun) {
    activeRun = {
      version: 1,
      sessionId,
      prompt,
      requestId: randomUUID(),
      phase: "admitted",
      updatedAt: new Date().toISOString(),
    };
    saveRunState(cwd, activeRun);
  }

  try {
  // ─── executable skill: discover, register, and invoke before session hooks ───
  // A loaded skill may register session-start hooks, so install it before the
  // current event fires. Its deterministic result is context for the normal
  // model loop; effectful work remains behind registered tools and registry.run.
  let matchedSkill: Skill | null = null;
  let explicitInvocation: ExplicitInvocation | null = null;
  try {
    // Check for explicit invocation first: "skill: name param" or "tool: name param"
    explicitInvocation = parseExplicitInvocation(prompt);
    if (explicitInvocation?.type === "skill") {
      matchedSkill = getSkill(explicitInvocation.name, cwd);
      if (matchedSkill && process.env.WEAVE_DEBUG) {
        console.error(`[skill] Explicit invocation: ${explicitInvocation.name} with param: ${explicitInvocation.param}`);
      }
    }
    // Fall back to trigger regex matching if no explicit skill invocation
    if (!matchedSkill) {
      matchedSkill = matchRelevantSkill(prompt, cwd);
    }
  } catch (err) {
    const result: ToolResult = {
      status: "error",
      output: `Executable skill discovery failed: ${(err as Error).message}. Check the skill catalogue and try again.`,
    };
    messages.push({ role: "system", content: `[Executable skill error]\n${result.output}` });
    options.on_tool_result?.(result);
  }

  // Wire detected signals into the observation ledger — the first edge of
  // the compounding loop. Signals were previously routing-only, so
  // corrections and preferences never accumulated toward promotion.
  const detectedSignals = detectSignals(prompt);
  for (const signal of detectedSignals) {
    try {
      const obsType = signal.type === "rule" || signal.type === "identity" ? "preference" : signal.type;
      const domain = obsType === "correction" || obsType === "preference" ? "user" : "general";
      recordObservation(cwd, {
        type: obsType,
        session_id: sessionId,
        summary: signal.summary,
        evidence: prompt.slice(0, 500),
        pattern_key: patternKey(obsType as ObservationType, domain, signal.summary.slice(0, 50)),
        links: [],
      });
    } catch {
      // Signal recording is best effort; the ledger must never break the turn.
    }
  }

  const correctionSignal = detectedSignals.some((signal) => signal.type === "correction");
  const priorSkillName = !matchedSkill && correctionSignal
    ? findLatestSessionSkill(cwd, sessionId)
    : null;
  const maintenanceSkill = matchedSkill ?? (priorSkillName ? getSkill(priorSkillName, cwd) : null);

  // Inject explicit invocation parameter as context
  if (matchedSkill && explicitInvocation?.param) {
    messages.push({
      role: "system",
      content: `[Skill parameter: ${explicitInvocation.param}]`,
    });
  }

  if (matchedSkill) {
    let result: ToolResult;
    try {
      if (!matchedSkill.executableSource) {
        result = {
          status: "ok",
          output: `Executable skill "${matchedSkill.name}" loaded.`,
        };
      } else {
        runtimeSkillApi = new RuntimeSkillApi(
          registry,
          hookRegistry,
          cwd,
          sessionId,
          matchedSkill.name,
          options.capability_graph
        );
        const manifest = await loadExecutableSkill(matchedSkill.executableSource, runtimeSkillApi);
        if (options.capability_graph) {
          // Declare the skill node and PROVIDES edges for everything its
          // register() call contributed. Tool/hook nodes already exist via
          // the registry declarers; this adds the ownership view.
          declareSkill(
            options.capability_graph,
            { name: matchedSkill.name, trigger: matchedSkill.trigger },
            runtimeSkillApi.contributions()
          );
        }
        if (!runtimeSkillApi.hasWorkflow(manifest.name)) {
          throw new Error(`Skill workflow "${manifest.name}" is not registered.`);
        }
        const workflowResult = await runtimeSkillApi.invokeWorkflow(manifest.name, {
          prompt,
          cwd,
          session_id: sessionId,
        });
        if (typeof workflowResult === "string") {
          result = { status: "ok", output: workflowResult };
        } else if (workflowResult && typeof workflowResult === "object"
          && (workflowResult.status === "ok" || workflowResult.status === "error")
          && typeof workflowResult.output === "string") {
          result = workflowResult;
        } else {
          throw new Error("Workflow must return a string or a valid ToolResult");
        }
      }
    } catch (err) {
      runtimeSkillApi?.dispose();
      runtimeSkillApi = null;
      result = {
        status: "error",
        output: `Skill "${matchedSkill.name}" failed: ${(err as Error).message}. Check that it registers workflow "${matchedSkill.name}" and try again.`,
      };
    }

    try {
      const recurrence = matchedSkill.executableSource
        ? recordSkillInvocation(cwd, matchedSkill, sessionId, result.status === "ok", result.output)
        : { recurrenceReady: false, successSessions: [], triggerObservationId: "" };
      if (result.status === "ok" && recurrence.recurrenceReady && recurrence.triggerObservationId) {
        pendingPromotion = {
          skillName: matchedSkill.name,
          successSessions: recurrence.successSessions,
          triggerObservationId: recurrence.triggerObservationId,
        };
      }
      if (result.status === "error") {
        recordObservation(cwd, {
          type: "failure", session_id: sessionId, skill: matchedSkill.name,
          summary: `Executable skill ${matchedSkill.name} failed`, evidence: result.output.slice(0, 2_000),
          pattern_key: `failure:skill:${matchedSkill.name}:runtime`, links: [],
        });
      }
    } catch {
      // Skill recurrence and failure evidence are best effort.
    }

    messages.push({
      role: "system",
      content: `[${matchedSkill.executableSource ? "Executable skill" : "Calibration skill"} "${matchedSkill.name}" ${result.status}]\n${result.output}`,
    });
    options.on_tool_result?.(result);
    if (result.changed_files) changedPaths.push(...result.changed_files);
  }

  // Structure graph freshness: the overlay router reads the symbol index every
  // turn, so refresh it before routing when sources are newer than the index.
  // Best-effort by contract; a failed refresh degrades to the stale index.
  ensureStructureMapFresh(cwd);

  // Session start
  await hookRegistry.dispatchOnSessionStart({
    session_id: sessionId,
    model: options.model ?? "unknown",
    cwd,
  });

  // ─── router: classify the prompt once, build the route nudge ──────────
  // The route nudge carries matched skill fast-paths and semantic/structural
  // disagreement warnings. It is injected every turn via the ephemeral channel
  // (same path as recall + overlays), so it never bloats canonical history.
  const route = decideRoute(prompt, cwd);
  // Route info is now consolidated into the overlay nudge (buildOverlayNudge
  // calls analyseStructure and detects contradictions). No separate nudge.
  if (process.env.WEAVE_DEBUG) {
    console.error(`[route] ${route.execution} | ${route.semantic.map(s => s.name).join(",") || "no skills"}${route.warnings.length ? " | warnings: " + route.warnings.join("; ") : ""}`);
  }

  // ─── route-driven subagent delegation ──────────────────────────────────
  // Delegation goes through the gate: default is direct. Only delegate when
  // the operator enables it AND a concrete reason is present. Failures degrade
  // quietly to inline execution — delegation is an enhancement, not a gate.
  const delegationEnabled = options.delegation_enabled ?? false;
  const noSubagents = detectsNoSubagents(prompt);
  const boundedLocal = isBoundedLocalTask(prompt, route.structural.file_targets);
  const delegationReasons = delegationEnabled && !noSubagents && !boundedLocal
    ? assessDelegationReasons(prompt, route.structural.file_targets)
    : [];
  const delegationDecision = decideDelegation({
    enabled: delegationEnabled,
    explicitNoSubagents: noSubagents,
    boundedLocalTask: boundedLocal,
    reasons: delegationReasons,
    configuredMaxWorkers: 3,
  });

  if (process.env.WEAVE_DEBUG) {
    console.error(`[delegation] ${delegationDecision.mode}: ${delegationDecision.reason}`);
  }

  if (delegationDecision.mode === "delegate" && route.execution === "delegate" && options.model) {
    try {
      const plan = decomposeTask(prompt, route.structural.file_targets, cwd);
      const subResults = await orchestrate(plan, provider, cwd, options.model, options.thinking);
      if (subResults.length > 0) {
        const orchestrationId = `subagent_${Date.now()}`;
        messages.push({
          role: "assistant",
          content: "[Delegating to subagents based on the task.]",
          tool_calls: [{ id: orchestrationId, name: "spawn_subagent", arguments: JSON.stringify({ plan: `${plan.tasks.length} task(s)` }) }],
        });
        messages.push({
          role: "tool",
          content: summariseResults(subResults),
          tool_call_id: orchestrationId,
        });
        for (const r of subResults) {
          if (r.files_changed) changedPaths.push(...r.files_changed);
          // Progress ledger: one line per completed subagent task.
          // After compaction or session resume, readProgress tells the loop
          // which tasks are done — do not re-dispatch work the ledger marks complete.
          appendProgress(cwd, `${r.id}: ${r.success ? "complete" : "failed"} (${r.type}, ${r.agent_name})`);
        }
        if (process.env.WEAVE_DEBUG) {
          console.error(`[route] delegated to ${subResults.length} subagent(s): ${subResults.map((r) => r.type).join(" -> ")}`);
        }
      }
    } catch (err) {
      if (process.env.WEAVE_DEBUG) console.error(`[route] delegation failed, falling back to inline: ${(err as Error).message}`);
    }
  }

  // ─── model capability gate ────────────────────────────────────────
  // Classify the model's function-calling ability once. For "text" models
  // (Gemma, Phi — no function-calling training), inject a format nudge on
  // the first turn only so the model emits calls in arrow notation the
  // parser reliably catches. Re-injecting every turn wastes tokens and
  // hijacks the model's attention — the nudge dominates short user prompts.
  // For "native" and "unknown" models, pseudo-call recovery is the safety net.
  //
  // The name-based classification is an initial hypothesis, not permanent
  // truth: `capability` is mutable and downgrades within the session when a
  // model marked native demonstrably fails the tool protocol (see the
  // downgrade block after stream assembly). The downgrade is session-local
  // and reversible — never persisted as a global model fact.
  let capability: ToolCallCapability = options.tool_call_capability ?? classifyToolCallCapability(options.model ?? "");
  const toolFormatNudge = capability === "text" ? buildToolFormatNudge() : "";
  // Append tool format instruction to system prompt (always visible, not ephemeral)
  if (toolFormatNudge && messages[0]?.role === "system") {
    messages[0] = { role: "system", content: messages[0].content + "\n\n" + toolFormatNudge };
  }
  if (process.env.WEAVE_DEBUG && capability === "text") {
    console.error(`[capability] ${options.model}: text-only tool calling, format in system prompt`);
  }
  // Session-local downgrade state. A native-classified model that fails the
  // tool protocol is downgraded and receives the format nudge on the next
  // turn; a well-formed native call reverses the downgrade.
  let capabilityDowngraded = false;
  let capabilityNudgePending = false;

  // ─── stable ephemeral: compute once per prompt, not per turn ───────────
  // The overlay nudge is deterministic from the prompt — it doesn't change
  // across tool-call turns. Re-injecting it every turn wastes 400-1000 tokens
  // on small models with 4k-8k context. Inject it on the first turn only;
  // the model has read it and will carry the knowledge forward. Recall and
  // hook context remain dynamic (recomputed every turn) because the
  // conversation state changes as turns are retired.
  const stableOverlayNudge = buildOverlayNudgeWithProvenance(cwd, prompt);

  // Compute the token budget once — used for the recall token cap (scaled to
  // the model's context limit) and the per-turn request-size check.
  const budget = budgetFor(options.model ?? "", options.max_tokens, options.context_limit);
  // Scale the recall token cap: 12% of the input budget, capped at 1500.
  // On a 4k model (~2k input budget), recall gets ~240 tokens. On a 128k
  // model, the 1500 cap applies.
  const recallTokenCap = Math.min(1500, Math.floor(budget.inputBudget * 0.12));

  let lastUserMsg = prompt;
  await runAgentTurns(provider, {
    maxTurns,
    idleMs: options.stream_idle_timeout_ms,
    onText: options.on_text,
    async prepare() {
      // ─── pre_llm_call hook — inject context ──────────────────────────────
      lastUserMsg = messages.findLast((m) => m.role === "user")?.content ?? prompt;
      const injectedContext = await hookRegistry.dispatchPreLlmCall({
        session_id: sessionId,
        user_message: lastUserMsg,
        conversation_history: messages,
        is_first_turn: isFirstTurn,
        model: options.model ?? "unknown",
        cwd,
        skill: maintenanceSkill?.name,
      });

      let recallBlock:string|null=null;
      if (journal) {
        const start=messages.indexOf(exchangeStart);
        if (start<0) throw Error("Active conversation lost");
        journal.save(sessionId,episode,messages.slice(start));
      } else {
        // ─── rolling window: retire old turns to the recall store ────────────
        // Runs on the canonical messages. Retire is turn-aligned and protects the
        // most recent turns, so the active task and the current user prompt stay.
        const retired = await maybeRetire(
          messages,
          cwd,
          options.model ?? "unknown",
          lastInputTokens,
          { outputBudget: options.max_tokens, contextLimitOverride: options.context_limit, sessionId }
        );
        if (retired.retired) {
          messages = retired.messages;
        }

        // ─── recall: pull retired turns relevant to the current context ────
        // Read after retire so turns retired this turn are also candidates. Exclude
        // turns still in the active window so recall never re-injects live context.
        // The query combines the original prompt with recent conversation context
        // (last assistant message + last tool result) so recall surfaces turns
        // relevant to the model's current subtask, not just the original task.
        const windowExcludeIds = groupTurns(messages).map(turnId);
        const recallQuery = buildRecallQuery(messages, prompt);
        recallBlock = matchRecall(cwd, recallQuery, {
          currentSessionId: sessionId,
          excludeIds: windowExcludeIds,
          tokenCap: recallTokenCap,
        });
      }

      // ─── targeted overlay injection: computed once per prompt (see
      //    stableOverlayNudge above). Injected on the first turn only — the
      //    model reads the matched knowledge once and carries it forward.
      //    Re-injecting on every tool-call turn wastes 400-1000 tokens on
      //    small models with limited context windows.
      const overlayNudge = isFirstTurn ? stableOverlayNudge?.text ?? "" : "";

      // ─── startup self-audit: inject repeated-failure evidence on the first turn
      //    only. The model sees the failures and is prompted to review them before
      //    proceeding. Never persisted in canonical messages.
      let auditNudge = "";
      if (isFirstTurn && options.startup_attention && options.startup_attention.length > 0) {
        const items = options.startup_attention.map((item) =>
          `- ${item.title}: ${item.evidence.join("; ")}`).join("\n");
        auditNudge = `[Startup self-audit] The following issues need review before proceeding:\n${items}\n\nReview these failures, trace the root cause, and either fix the underlying issue or acknowledge why it no longer applies. Do not repeat the same mistakes.`;
      }

      // Ephemeral context note: hook context + recall + targeted overlays + audit. Appended
      // to the request only — never mutated into canonical `messages` — so it does
      // not accumulate across persisted turns or count toward retirement.
      //
      // The tool-format nudge is first-turn-only (like the overlay nudge): the
      // text is identical every turn, so re-injecting it wastes tokens and
      // hijacks the model's attention on every user message. On small models
      // (Gemma, Phi) a ~200-char nudge appended to a short user prompt dominates
      // the message — the model responds to the nudge ("I will use arrow
      // notation") instead of the user. Inject once on turn 0; the model
      // carries the knowledge forward.
      const toolFormatNudgeThisTurn = ""; // moved to system prompt — always visible
      // A downgrade-triggered format nudge is injected on the next turn via the
      // ephemeral channel (never persisted) so a native model that failed the
      // protocol learns the text tool: format it can fall back to.
      const downgradeNudge = capabilityNudgePending ? buildToolFormatNudge() : "";
      capabilityNudgePending = false;
      const taskContext = registry.get("task_graph") ? taskHint(cwd) : "";
      const ephemeral = [taskContext, injectedContext, recallBlock, overlayNudge, auditNudge, toolFormatNudgeThisTurn, downgradeNudge].filter(Boolean).join("\n\n");

      // Get tool definitions. spawn_subagent is only exposed when delegation
      // is enabled — otherwise the model has no path to create child agents.
      // Cap tool descriptions at 300 characters to stay within token budget.
      const capDescription = (d: { name: string; description: string; parameters: any }) => ({
        ...d,
        description: d.description.length > 300
          ? d.description.slice(0, 297) + "..."
          : d.description,
      });
      const rawToolDefs = delegationEnabled
        ? [...registry.definitions(), SPAWN_SUBAGENT_TOOL]
        : [...registry.definitions()];
      const toolDefs = rawToolDefs.map(capDescription);

      // Build request messages: a copy with ephemeral context appended to the
      // last user message. Canonical `messages` stays clean for persistence.
      let requestMessages = messages;
      const view=journal?.project(messages,exchangeStart,ephemeral,toolDefs,budget,lastInputTokens);
      if (view) requestMessages=view.messages;
      else if (ephemeral) {
        let lastUserIdx = -1;
        for (let i = messages.length - 1; i >= 0; i--) {
          if (messages[i].role === "user") { lastUserIdx = i; break; }
        }
        if (lastUserIdx >= 0) {
          requestMessages = messages.map((m, i) =>
            i === lastUserIdx
              ? { ...m, content: `${m.content}\n\n${ephemeral}` }
              : m
          );
        }
      }

      // Update run state to model phase before provider call
      if (activeRun) {
        activeRun.phase = "model";
        activeRun.updatedAt = new Date().toISOString();
        saveRunState(cwd, activeRun);
      }

      // Stream completion from provider
      const request = {
        messages: requestMessages,
        tools: toolDefs,
        model: options.model ?? "",
        thinking: options.thinking,
      };

      // Budget check: reject if the request cannot fit safety + current input + output reserve
      const requestTokens = view?.tokens ?? estimateMessagesTokens(requestMessages);
      if (requestTokens > budget.inputBudget) {
        stopReason="error";
        finalAnswer = `[Request too large: ${requestTokens} estimated tokens exceed the input budget of ${budget.inputBudget}. Shorten the current request or choose a larger model.]`;
        return undefined;
      }

      if (isFirstTurn && overlayNudge && requestMessages !== messages) {
        for (const observationId of stableOverlayNudge?.observationIds ?? []) {
          consultedObservationIds.add(observationId);
        }
      }
      return request;
    },
    async receive(result, turn) {
      let { textContent, toolCalls, timedOut: streamTimedOut } = result;
      if (result.inputTokens) lastInputTokens = result.inputTokens;
      if (result.failed) {
        providerHadError = true;
        stopReason = "error";
        finalAnswer = "The model response was interrupted. No actions from that response were run.";
        return "stop";
      }
      if (result.stopReason !== undefined) stopReason = result.stopReason;
      if (streamTimedOut) {
        // The stream went silent beyond the idle cap. End the turn with a
        // message the user can act on instead of waiting on a dead socket —
        // this is the failure that wedged a session for seven hours.
        providerHadError = true;
        stopReason = "error";
        finalAnswer = "The model went silent mid-response — no data arrived within the idle limit, so the connection was dropped instead of waiting forever. This is usually a transient network hiccup; try again.";
        return "stop";
      }

      // ─── capability downgrade on observed protocol failure ────────────────
      // The name-based classification is a hypothesis. A model marked native
      // that emits no well-formed native call this turn — malformed/incomplete
      // arguments, or tool syntax only recoverable from text — has failed the
      // native protocol. Downgrade it for the session and queue the format
      // nudge for the next turn. A turn with a well-formed native call is
      // evidence of native support: it reverses any prior downgrade. The state
      // is session-local and never persisted as a global model fact.
      if (capability === "native") {
        const hasWellFormedNativeCall = toolCalls.some((c) => parseToolCallArgs(c.arguments).ok);
        if (hasWellFormedNativeCall) {
          capabilityDowngraded = false;
        } else if (toolCalls.length > 0 || recoverPseudoToolCalls(textContent, new Set()).calls.length > 0) {
          capabilityDowngraded = true;
          capability = "text";
          capabilityNudgePending = true;
          if (process.env.WEAVE_DEBUG) {
            console.error(`[capability] ${options.model}: native protocol failed, downgraded to text for this session`);
          }
        }
      } else if (capabilityDowngraded && toolCalls.some((c) => parseToolCallArgs(c.arguments).ok)) {
        // Recovered: a well-formed native call proves native support again.
        capabilityDowngraded = false;
        capability = "native";
      }

      // ─── pseudo-tool-call recovery ──────────────────────────────────────
      // Models that lack native function-calling (e.g. small Gemma) emit tool
      // calls as text — arrow notation (→ tool key=val), XML tags, or bracket
      // syntax. Without recovery the loop treats the whole passage (call +
      // fabricated result + narration) as the final answer and nothing runs.
      // Convert recognised pseudo-calls into real ToolCalls so the existing
      // execution path runs them. Only registered tool names match, so prose
      // that merely mentions a tool is left untouched.
      if (toolCalls.length === 0 && textContent.trim()) {
        const knownNames = new Set(registry.all().map((t) => t.name));
        const recovery = recoverPseudoToolCalls(textContent, knownNames);
        if (recovery.calls.length > 0) {
          toolCalls.push(...recovery.calls);
          textContent = recovery.strippedText;
          if (process.env.WEAVE_DEBUG) {
            console.error(
              `[recover] ${recovery.calls.length} pseudo tool call(s) recovered from text`,
            );
          }
        }
      }

      // ─── post_llm_call hook ──────────────────────────────────────────────
      if (textContent) {
        await hookRegistry.dispatchPostLlmCall({
          session_id: sessionId,
          user_message: lastUserMsg,
          assistant_response: textContent,
          conversation_history: messages,
          model: options.model ?? "unknown",
          cwd,
          skill: maintenanceSkill?.name,
        });
      }

      // ─── pre_verify hook — can keep agent going after edits ──────────────
      if (
        toolCalls.length === 0 &&
        changedPaths.length > 0 &&
        !requestsUserInput(textContent) &&
        verifyNudgeCount < MAX_VERIFY_NUDGES
      ) {
        const verifyResult = await hookRegistry.dispatchPreVerify({
          session_id: sessionId,
          model: options.model ?? "unknown",
          attempt: verifyNudgeCount,
          final_response: textContent,
          changed_paths: changedPaths,
        });

        if (verifyResult?.action === "continue") {
          verifyNudgeCount++;
          messages.push({ role: "assistant", content: textContent });
          messages.push({
            role: "user",
            content: verifyResult.message,
          });
          return "retry";
        }
      }

      // ─── continue nudge for models that stop mid-task ───────────────────
      // Models without native function-calling sometimes narrate their next
      // step as text ("Let me write the file...") without making the tool call,
      // or go quiet after receiving tool results. The loop would terminate and
      // the operator has to manually nudge the model to continue.
      //
      // A single unified nudge message covers both failure modes: mid-task
      // narration (the model should act, not narrate) and post-tool silence
      // (the model should present results, not go quiet). The message tells
      // the model to present results if it received any, make the next tool
      // call if it has more work, or say the task is complete.
      //
      // The nudge fires exactly once per tool-call → no-tool-call transition
      // (lastTurnHadToolCalls is reset). The model's response on the next turn
      // becomes the final answer without another nudge firing on top of it.
      // Bounded by MAX_CONTINUE_NUDGES. Native models don't get the nudge —
      // when they stop calling tools, they are done.
      if (
        toolCalls.length === 0 &&
        turn > 0 &&
        capability !== "native" &&
        lastTurnHadToolCalls &&
        !requestsUserInput(textContent) &&
        continueNudgeCount < MAX_CONTINUE_NUDGES
      ) {
        continueNudgeCount++;
        lastTurnHadToolCalls = false;
        messages.push({ role: "assistant", content: textContent });
        messages.push({
          role: "user",
          content: "You stopped without making a tool call. Present the results to the user if you received tool results. If you have more work to do, make the next tool call now. If the task is complete, say so explicitly.",
        });
        return "retry";
      }

      // A matched skill must finish inside this user turn. Only SILENCE after
      // tool results triggers the boundary: a non-empty response is the model's
      // own judgement (a report is an outcome even when it names findings with
      // progress verbs). Silence means the model stopped between reconnaissance
      // and synthesis; native providers need this boundary too.
      if (
        toolCalls.length === 0 &&
        matchedSkill &&
        (lastTurnHadToolCalls || skillNudgeActive) &&
        !textContent.trim() &&
        continueNudgeCount < MAX_CONTINUE_NUDGES
      ) {
        continueNudgeCount++;
        lastTurnHadToolCalls = false;
        skillNudgeActive = true;
        if (textContent.trim()) messages.push({ role: "assistant", content: stripThinkingBlocks(textContent) });
        messages.push({
          role: "user",
          content: "Finish the loaded skill in this turn. Continue with the next substantive tool call, or return an explicit diagnosis/result, verified change, real blocker, or user-input request. Do not stop at reconnaissance output.",
        });
        return "retry";
      }

      // A matched skill must begin its substantive work in this user turn.
      // Models sometimes acknowledge activation ("I'm starting now") and stop;
      // treat that as an incomplete control utterance, not a final answer.
      if (
        toolCalls.length === 0 &&
        matchedSkill &&
        promisesFutureAction(textContent) &&
        !requestsUserInput(textContent) &&
        continueNudgeCount < MAX_CONTINUE_NUDGES
      ) {
        continueNudgeCount++;
        messages.push({ role: "assistant", content: stripThinkingBlocks(textContent) });
        messages.push({
          role: "user",
          content: "Act now in this turn. Use the loaded skill and available tools; return only after substantive progress or a real user-input boundary.",
        });
        return "retry";
      }

      // If no tool calls, the model is done
      if (toolCalls.length === 0) {
        // Strip thinking blocks from persisted text
        let persistText = stripThinkingBlocks(textContent);

        // ─── tool-result fallback ────────────────────────────────────────
        // If the model went silent (empty output) after receiving tool results,
        // search backward for the last tool result of THIS invocation only.
        // Searching the whole history leaks stale results from earlier turns.
        if (!persistText.trim() && messages.length > 0) {
          for (let mi = messages.length - 1; mi >= invocationStart; mi--) {
            const msg = messages[mi] as any;
            if (msg.role === "tool" && msg.content?.trim()) {
              persistText = `Here are the results:\n\n${msg.content.trim()}`;
              break;
            }
          }
        }

        // ─── transform_llm_output hook — rewrite final response ──────────
        const transformed = await hookRegistry.dispatchTransformLlmOutput({
          response: persistText,
          session_id: sessionId,
          model: options.model ?? "unknown",
        });
        finalAnswer = transformed ?? persistText;
        // Non-streamed answers must reach the UI: when the model went silent
        // nothing was streamed this turn, so deliver the synthesized text now.
        // Skip when the model produced its own text — that already streamed.
        if (!textContent.trim() && finalAnswer.trim()) options.on_text?.(finalAnswer);
        // Persist the final assistant answer so cross-turn history includes it.
        // run.json remains until the durable session append below succeeds.
        messages.push({ role: "assistant", content: finalAnswer });
        return "stop";
      }

      // Add assistant message with tool calls — strip thinking from persistence
      messages.push({
        role: "assistant",
        content: stripThinkingBlocks(textContent),
        tool_calls: toolCalls,
      });

      // Agent is actively working — reset verify nudge counter and the skill
      // completion boundary: substantive tool work supersedes the nudge.
      verifyNudgeCount = 0;
      skillNudgeActive = false;

      // Execute each tool call. A tool can establish a hard wait boundary;
      // later calls from the same model batch are then returned as blocked.
      return "execute";
    },
    async execute(call) {
      if (awaitingUser) {
        const blocked: ToolResult = {
          status: "error",
          output: "Blocked until the user responds to the preceding tool result.",
        };
        traceSteps.push(`tool:${call.name}:blocked-await-user`);
        options.on_tool_result?.(blocked);
        messages.push({
          role: "tool",
          content: blocked.output,
          tool_call_id: call.id,
        });
        return;
      }

      let args: Record<string, unknown> = {};
      let argParseError: string | null = null;
      // Tolerant parse: strict first, then extract the first balanced JSON
      // object. This recovers streamed arguments that arrive with trailing
      // duplication or garbage (MTP backends) without running the tool with
      // empty args. Genuine truncation falls through to the error path so
      // the model can retry.
      const parsed = parseToolCallArgs(call.arguments);
      if (parsed.ok) {
        args = parsed.value;
        call.arguments = JSON.stringify(args);
      } else {
        const preview = call.arguments.slice(0, 200);
        argParseError = `Could not parse tool arguments as JSON. Raw arguments: "${preview}". Re-emit the tool call with valid JSON arguments.`;
        call.arguments = "{}";
      }

      const normArgsKey = `${call.name}:${JSON.stringify(args)}`;
      const failureCount = toolFailureCounts.get(normArgsKey) ?? 0;

      // ─── pre_tool_call hook — can block ──────────────────────────────
      const blockResult = argParseError || failureCount >= 2 ? null : await hookRegistry.dispatchPreToolCall({
        tool_name: call.name,
        args,
        tool_call_id: call.id,
        session_id: sessionId,
        cwd,
        skill: maintenanceSkill?.name,
      });

      let result: ToolResult;
      let toolExecuted = false;
      if (argParseError) {
        // Short-circuit: feed the parse error back as the tool result so the
        // model can retry, skipping the hook and execution entirely.
        result = { status: "error" as const, output: `Tool "${call.name}" called with malformed arguments: ${argParseError}` };
      } else if (blockResult) {
        // Hook blocked the tool call
        result = { status: "error" as const, output: blockResult.message };
      } else if (failureCount >= 2) {
        // Block repeated tool failures in the active session
        result = {
          status: "error" as const,
          output: `Error: This tool call has failed ${failureCount} times in this session. Repeating it will not work. You MUST try a different approach, a different tool, or different arguments (e.g. a different search query or search protocol).`,
        };
      } else if (
        recoveredUncertain
        && classifyUncertainKind(call.name) === recoveredUncertain.kind
        && formatToolDisplay(call.name, args) === recoveredUncertain.display
        && (options.recovery_action !== "retry-uncertain" || uncertainRetryConsumed)
      ) {
        result = {
          status: "error" as const,
          output: "Blocked: this action has an uncertain prior outcome and needs an explicit retry choice.",
        };
      } else {
        if (recoveredUncertain && options.recovery_action === "retry-uncertain") {
          uncertainRetryConsumed = true;
        }
        options.on_tool_call?.(call);

        // Record uncertain action before execution — if the process dies
        // during this tool, recovery will know NOT to repeat it automatically.
        if (activeRun) {
          const uncertainKind = classifyUncertainKind(call.name);
          if (uncertainKind) {
            const display = formatToolDisplay(call.name, args);
            activeRun.phase = "tool";
            activeRun.uncertainAction = { kind: uncertainKind, display };
            activeRun.updatedAt = new Date().toISOString();
            saveRunState(cwd, activeRun);
          }
        }

        const startTime = Date.now();
        toolExecuted = true;
        result = call.name === "spawn_subagent"
          ? await runSpawnSubagent(call, args, provider, options)
          : await registry.run(call.name, args);
        const durationMs = Date.now() - startTime;

        // ─── post_tool_call hook ──────────────────────────────────────
        await hookRegistry.dispatchPostToolCall({
          tool_name: call.name,
          args,
          result: result.output,
          status: result.status,
          changed_files: result.changed_files,
          tool_call_id: call.id,
          session_id: sessionId,
          cwd,
          skill: maintenanceSkill?.name,
          duration_ms: durationMs,
        });

        // ─── transform_tool_result hook — rewrite output ────────────
        const transformed = await hookRegistry.dispatchTransformToolResult({
          tool_name: call.name,
          arguments: args,
          result: result.output,
          exit_code: result.meta?.exit_code !== undefined ? Number(result.meta.exit_code) : undefined,
          signal: result.meta?.signal || undefined,
        });
        if (transformed) {
          result = { ...result, output: transformed };
        }
      }

      traceSteps.push(`tool:${call.name}:${result.status}`);
      options.on_tool_result?.(result);

      // Confirmed: clear uncertain action and record this as the last confirmed
      if (activeRun && toolExecuted) {
        activeRun.phase = "tool";
        activeRun.lastConfirmedAction = `${call.name}(${formatToolArgs(args)})`;
        activeRun.uncertainAction = undefined;
        activeRun.updatedAt = new Date().toISOString();
        saveRunState(cwd, activeRun);
      }

      // Track changed files for pre_verify
      if (result.changed_files) {
        changedPaths.push(...result.changed_files);
      }

      if (result.status === "error") {
        const count = (toolFailureCounts.get(normArgsKey) ?? 0) + 1;
        toolFailureCounts.set(normArgsKey, count);
      }

      // Add tool result message — contextualize for pseudo-tool-call models
      // so the model understands its text was intercepted as a tool call.
      // Without this, the raw tool result appears from nowhere and small
      // models go silent because they don't know what to do with it.
      const toolResultContent = capability === "text"
        ? `[Tool result for: ${call.name}(${formatToolArgs(args)})]\n${result.output}`
        : result.output;

      const toolMsg: Message = {
        role: "tool",
        content: toolResultContent,
        tool_call_id: call.id,
      };
      if (result.meta?.image_base64 && result.meta?.image_media_type) {
        toolMsg.images = [{
          media_type: result.meta.image_media_type,
          data: result.meta.image_base64,
        }];
      }
      messages.push(toolMsg);
      if (journal) {
        const index=messages.indexOf(exchangeStart);
        if (index<0) throw Error("Active conversation lost");
        journal.save(sessionId,episode,messages.slice(index));
      }

      finalAnswer = result.output;
      if (result.await_user) {
        awaitingUser = true;
      }
    },
    afterTools() {
      if (awaitingUser) {
        stopReason = "await_user";
        messages.push({ role: "assistant", content: finalAnswer });
        return false;
      }
      lastTurnHadToolCalls = true;
      isFirstTurn = false;
      return true;
    },
  });

  // Surface error only if tools ran but produced no text (provider issues show their own errors)
  if (!finalAnswer && changedPaths.length > 0) {
    finalAnswer = `[No text response after ${changedPaths.length} file change(s). Check the changes above.]`;
  } else if (!finalAnswer && stopReason && stopReason !== "stop") {
    finalAnswer = `[Agent stopped: ${stopReason}]`;
  } else if (!finalAnswer && messages.length > 2) {
    finalAnswer = "[No response from agent]";
  }

  if (!awaitingUser && matchedSkill && !matchedSkill.executableSource) {
    try {
      const success = finalAnswer.trim().length > 0 && !providerHadError && stopReason !== "length";
      const recurrence = recordSkillInvocation(cwd, matchedSkill, sessionId, success, JSON.stringify({
        requestId: sessionId,
        skillVersion: matchedSkill?.version ?? "1.0",
        blocks: [],
        finalAnswer: finalAnswer.slice(0, 1_000),
      }));
      // Skill usage is tracked by the overlay router. A .md-only
      // scaffold never enters executable promotion without a registered lowering.
      void recurrence;
    } catch {
      // Exact activation provenance is already durable; recurrence remains best effort.
    }
  }

  const usedCli = traceSteps.some(s => /^tool:(skill_cli|manage_cli):/.test(s));
  const onlyBookkeeping = traceSteps.length > 0 && traceSteps.every(s => /^tool:(task_graph|task_update|task_workspace|task_deliver|session_checkpoint|review_preferences):/.test(s));
  if (!awaitingUser && !matchedSkill && !maintenanceSkill && !usedCli && !onlyBookkeeping) {
    // Detached, not awaited: trace distillation is a model call (bounded by
    // the 120s generation timeout) and awaiting it kept the user's prompt
    // locked long after the answer rendered. It is best effort by contract;
    // its results land in the ledger whenever they finish.
    void learnFromNoSkillTrace({
      projectCli: !!registry.get("manage_cli") && !!registry.get("skill_cli"),
      cwd,
      prompt,
      finalAnswer,
      steps: traceSteps,
      observationIds: [...consultedObservationIds],
      sessionId,
      provider: options.distilProvider ?? provider,
      model: options.model,
      outcome: finalAnswer.trim().length > 0 && !providerHadError && stopReason !== "length"
        ? "success"
        : "failure",
    }).catch(() => {
      // Trace learning is post-answer best effort.
    });
  }

  // ── Pattern detection + skill scaffolding (harness meta-cognition) ──────
  // Detect reusable patterns from the trace and scaffold .md skills.
  // No model call — pure structural analysis. The model refines the
  // wording later if the skill is promoted.
  if (!awaitingUser && !usedCli && traceSteps.length >= 3) {
    try {
      const patterns = detectPatterns(traceSteps);
      for (const pattern of patterns.slice(0, 1)) { // scaffold at most 1 skill per session
        const scaffold = scaffoldSkill(pattern, cwd);
        if (saveScaffold(scaffold, cwd)) {
          changedPaths.push(scaffold.path);
          if (process.env.WEAVE_DEBUG) {
            console.error(`[skill] Scaffolded "${scaffold.name}" from pattern "${pattern.type}"`);
          }
        }
      }
    } catch {
      // Pattern detection is best-effort, never blocks.
    }
  }


  if (!awaitingUser && pendingPromotion) {
    try {
      if (activeRun) {
        activeRun.phase = "tool";
        activeRun.uncertainAction = { kind: "write", display: `promote skill ${pendingPromotion.skillName}` };
        activeRun.updatedAt = new Date().toISOString();
        saveRunState(cwd, activeRun);
      }
      const promotion = await runSkillPromotion({
        cwd, sessionId, provider: options.distilProvider ?? provider, model: options.model, ...pendingPromotion,
      });
      if (activeRun) {
        activeRun.uncertainAction = undefined;
        activeRun.lastConfirmedAction = `skill-promotion(${pendingPromotion.skillName}):${promotion.disposition}`;
        activeRun.updatedAt = new Date().toISOString();
        saveRunState(cwd, activeRun);
      }
    } catch {
      // Promotion is post-answer best effort; run.json preserves uncertain writes on interruption.
    }
  } else if (!awaitingUser && maintenanceSkill && (maintenanceSkill.tier === "production" || maintenanceSkill.tier === "governed")) {
    try {
      const trigger = findMaintenanceTrigger(cwd, sessionId, maintenanceSkill.name);
      if (trigger) {
        if (activeRun) {
          activeRun.phase = "tool";
          activeRun.uncertainAction = { kind: "write", display: `maintain skill ${maintenanceSkill.name}` };
          activeRun.updatedAt = new Date().toISOString();
          saveRunState(cwd, activeRun);
        }
        const maintenance = await runSkillMaintenance({
          cwd, sessionId, trigger, provider: options.distilProvider ?? provider, model: options.model,
        });
        if (activeRun) {
          activeRun.uncertainAction = undefined;
          activeRun.lastConfirmedAction = `skill-maintenance(${maintenanceSkill.name}):${maintenance.disposition}`;
          activeRun.updatedAt = new Date().toISOString();
          saveRunState(cwd, activeRun);
        }
      }
    } catch {
      // Maintenance is post-answer best effort; run.json preserves uncertain writes on interruption.
    }
  }

  // Terminal history commits via the journal. Other callers retain JSONL recall.
  const startedAt = options.session_started_at ?? sessionRecord?.started_at ?? new Date().toISOString();
  let sessionPersisted = false;
  let selfMaintenanceSettled = true;
  try {
    if (journal) {
      const start = messages.indexOf(exchangeStart);
      if (start<0) throw Error("Active conversation lost");
      journal.save(sessionId,episode,messages.slice(start),!providerHadError && !awaitingUser &&
        stopReason!=="length" && stopReason!=="error");
    } else {
      // Append this prompt's turns to the durable, per-prompt session log (one
      // RecallRecord per turn, carrying its keyword bags) so the session survives
      // an ungraceful close and future sessions can recall from it. New turns are
      // those added this call (after the prior history); retired turns were
      // written to the active scratch by maybeRetire and are flushed here too.
      const start = messages.indexOf(exchangeStart);
      const newTurnGroups = groupTurns(start < 0 ? messages : messages.slice(start));
      const retiredRecords = readRecall(cwd);
      const newRecords = newTurnGroups.map((t, i) => buildRecord(i + 1, t, 0, sessionId));
      const logFile = appendSessionLog(cwd, sessionId, startedAt, [...retiredRecords, ...newRecords]);
      clearRecall(cwd); // scratch held mid-loop retirements; the log now holds them.
      if (sessionRecord) {
        sessionRecord.log_file = logFile;
        sessionRecord.message_count = messages.length;
        sessionRecord.files_changed = changedPaths;
        sessionRecord.last_user_message = messages.findLast((m) => m.role === "user")?.content ?? prompt;
        updateSession(cwd, sessionRecord);
      }
    }
    sessionPersisted = true;
  } catch (error) {
    if (journal) throw error;
    // Preserve run.json when persistence fails so recovery remains possible.
  }

  if (!awaitingUser && sessionPersisted && activeRun?.requestId) {
    activeRun.phase = "tool";
    activeRun.uncertainAction = { kind: "write", display: "record and run deterministic self-maintenance if due" };
    activeRun.updatedAt = new Date().toISOString();
    saveRunState(cwd, activeRun);
    const selfMaintenance = await recordPersistedRequestAndMaintain(cwd, activeRun.requestId);
    selfMaintenanceSettled = selfMaintenance.settled;
    if (selfMaintenance.settled) {
      activeRun.uncertainAction = undefined;
      activeRun.lastConfirmedAction = `self-maintenance:${selfMaintenance.ran ? `cycle-${selfMaintenance.cycle ?? "recovered"}` : "counted"}`;
      activeRun.updatedAt = new Date().toISOString();
      saveRunState(cwd, activeRun);
      if (selfMaintenance.ran) {
        // Detached, not awaited: budget pressure maintenance is a best-effort
        // model call and must never keep the user's prompt locked after the
        // answer has rendered.
        void maintainPreferenceBudget(cwd, options.distilProvider ?? provider, options.model ?? "unknown")
          .catch(() => { /* budget maintenance never unsettles the loop */ });
      }
    }
  }

  if (finalAnswer && sessionPersisted && selfMaintenanceSettled) {
    clearRunState(cwd);
    clearProgress(cwd);
  }

  await hookRegistry.dispatchOnSessionEnd({
    session_id: sessionId,
    completed: !!finalAnswer && !awaitingUser,
    model: options.model ?? "unknown",
    cwd,
  });
  sessionEndDispatched = true;

  return {
    final_answer: finalAnswer,
    turns: messages.length,
    messages,
    stop_reason: stopReason,
  };
  } finally {
    try {
      if (!sessionEndDispatched) {
        await hookRegistry.dispatchOnSessionEnd({
          session_id: sessionId,
          completed: false,
          model: options.model ?? "unknown",
          cwd,
        });
      }
    } catch { /* request teardown must continue to resource disposal */ }
    finally { runtimeSkillApi?.dispose(); }
  }
}

// ── Run state helpers ────────────────────────────────────────────────────────

import type { UncertainKind } from "./run_state.js";

const UNCERTAIN_TOOL_MAP: Record<string, UncertainKind> = {
  task_update: "write",
  task_deliver: "write",
  write_file: "write",
  edit_file: "write",
  bash: "shell",
  bash_interactive: "shell",
  web_fetch: "network",
  web_search: "network",
  spawn_subagent: "delegate",
};

function classifyUncertainKind(toolName: string): UncertainKind | null {
  return UNCERTAIN_TOOL_MAP[toolName] ?? null;
}

function formatToolDisplay(toolName: string, args: Record<string, unknown>): string {
  if (toolName === "bash" && typeof args.task_id==="string") return "Task "+args.task_id+": "+String(args.command);
  if (toolName === "bash") {
    return typeof args.command === "string" ? args.command : toolName;
  }
  if (toolName === "task_update") return "task_update "+String(args.action)+" "+String(args.id);
  if (toolName === "task_deliver" || toolName === "write_file" || toolName === "edit_file") {
    return typeof args.file_path === "string" ? args.file_path : toolName;
  }
  if (toolName === "web_fetch") {
    return typeof args.url === "string" ? args.url : toolName;
  }
  return toolName;
}

function formatToolArgs(args: Record<string, unknown>): string {
  const keys = Object.keys(args);
  if (keys.length === 0) return "";
  if (keys.length === 1) {
    const v = args[keys[0]];
    return typeof v === "string" && v.length < 60 ? v : keys[0];
  }
  return keys.join(", ");
}

// ── Recall query construction ─────────────────────────────────────────────────

/** Build the recall query from the original prompt plus recent conversation
 *  context (last assistant message + last tool result). On the first turn,
 *  there is no recent context, so the query is just the prompt — same as
 *  before. On subsequent turns, the query reflects what the model is
 *  currently working on, not just the original task. This makes recall
 *  implicitly phase-aware without a classifier.
 *
 *  Nudge messages (verify/continue) are pushed as role "user" but are not
 *  the model's actual context — they are harness-side prompts. By walking
 *  backwards from the end and stopping at the first user/system message, we
 *  skip them and use the pre-nudge conversation context instead.
 *
 *  No truncation: the full text of the recent messages is used. The recall
 *  scorer's containment metric is length-invariant, so a long tool result
 *  (e.g. a full SOP document) in the query won't sink the score. */
function buildRecallQuery(messages: Message[], prompt: string): string {
  const parts: string[] = [prompt];

  // Walk backwards from the end, collecting the last assistant message and
  // last tool result. Stop at the first user or system message (the prompt
  // or a nudge) — those are not recent model context.
  let foundAssistant = false;
  let foundTool = false;
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i];
    if (m.role === "system" || m.role === "user") break;
    if (m.role === "assistant" && !foundAssistant && m.content?.trim()) {
      parts.push(m.content);
      foundAssistant = true;
    }
    if (m.role === "tool" && !foundTool && m.content?.trim()) {
      parts.push(m.content);
      foundTool = true;
    }
    if (foundAssistant && foundTool) break;
  }

  return parts.filter(Boolean).join("\n");
}