import type { Provider, CompletionRequest, StreamEvent, Message, ToolCall, ThinkingEffort } from "./types.js";
import {
  createAgent,
  captureExperience,
  captureMemory,
  despawnAgent,
  extractLearnings,
  type AgentDefinition,
} from "./agents.js";
import {
  defaultManifest,
  loadManifest,
  resolveToolScopes,
  isToolAllowed,
  manifestToPrompt,
  type SubagentManifest,
  type SubagentRole,
  type ToolScope,
} from "./subagent_manifest.js";
import { createDefaultRegistry } from "../tools/index.js";
import { resolve } from "node:path";
import { selectArtefactUnit, sliceArtefact } from "./artefact_slicer.js";
import { analyseStructure } from "./structural.js";

/**
 * Subagent system — Weave creates its own subagents based on user needs.
 *
 * Contract (explicit):
 *   1. Weave creates its own subagents tailored to the task, not just loads
 *      pre-authored manifests. Two creation paths, both driven by user need:
 *        a. Route-driven: when the router signals execution 'delegate', the
 *           main loop auto-decomposes (decomposeTask) and runs the plan before
 *           the first turn.
 *        b. Bespoke: a spawn_subagent tool lets the parent model spawn a
 *           subagent mid-loop when the fixed decomposition doesn't fit.
 *   2. Results loop back as tool results into the parent conversation, so the
 *      parent agent synthesises its final answer from real subagent output —
 *      never from a summary it can't inspect.
 *   3. Each agent: manifest (AGENT.md or role default), tool scopes enforced at
 *      runtime, experience captured after every run, ephemeral agents despawn
 *      after the task while learnings persist.
 */

// ── Types ────────────────────────────────────────────────────────────────────

export type AgentType = SubagentRole;

export interface AtomicUnitRef { source: string; locatorType: string; locatorValue: string; hash: string; content: string }

export interface SubagentTask {
  id: string;
  type: AgentType;
  prompt: string;
  context?: string;
  files?: string[];
  atomic_unit?: AtomicUnitRef;
  agent_name?: string;
  /** Model override for this task. When set, overrides the session default.
   *  Use for model tiering: cheaper models for mechanical recon, mid-tier for
   *  implementation, most capable for review. */
  model?: string;
  /** When set, the subagent writes its full report to this path and returns
   *  only a compact summary. Keeps bulk output out of the parent's context. */
  report_file?: string;
}

export interface SubagentResult {
  id: string;
  type: AgentType;
  output: string;
  success: boolean;
  files_changed?: string[];
  agent_name: string;
  learnings: string[];
  tool_scopes: ToolScope[];
}

// ── Default prompts (fallback when no manifest) ──────────────────────────────

const FALLBACK_PROMPTS: Record<AgentType, string> = {
  recon: `You are a recon agent. Your job is to FIND information, not change anything.
Rules:
- Read files, grep for patterns, search the codebase
- Return file paths, line numbers, and relevant code snippets
- Do NOT edit, write, or modify any files
- Be precise: exact paths, exact line ranges
- If you can't find something, say so clearly`,

  worker: `You are a worker agent. Your job is to MAKE changes, as instructed.
Rules:
- Follow the instructions exactly — do not improvise
- Make the smallest change that achieves the goal
- Verify your change compiles/works if possible
- Report what you changed (file paths and what was done)
- If you're unsure, ask for clarification instead of guessing`,

  reviewer: `You are a reviewer agent. Your job is to CHECK work, not do it.
Rules:
- Read the code/diff carefully
- Check against the stated criteria
- Report pass/fail with specific evidence
- If you find issues, name them precisely (file:line)
- Do NOT make fixes — just report what's wrong`,

  specialist: `You are a specialist agent. Your job is to handle domain-specific tasks.
Rules:
- Apply domain expertise
- Follow established procedures
- Report results with evidence`,
};

// ── Spawn a subagent ─────────────────────────────────────────────────────────

export function validateAtomicToolCall(task: SubagentTask, toolName: string, args: Record<string, unknown>): string | null {
  const atomic = task.atomic_unit;
  if (!atomic) return null;
  if (toolName !== "edit_file") {
    return ["write_file", "bash"].includes(toolName) ? `atomic workers cannot use ${toolName}` : null;
  }
  if (resolve(String(args.file_path ?? "")) !== resolve(atomic.source)) return "edit is outside the selected file";
  const oldString = typeof args.old_string === "string" ? args.old_string : "";
  if (!oldString || !atomic.content.includes(oldString)) return "old_string is outside the selected atomic unit";
  const current = sliceArtefact(atomic.source).units.find((unit) =>
    unit.locator.type === atomic.locatorType && unit.locator.value === atomic.locatorValue);
  if (!current || current.hash !== atomic.hash) return "atomic unit changed after selection; re-slice before editing";
  return null;
}

export async function spawnSubagent(
  task: SubagentTask,
  provider: Provider,
  options: { max_tokens?: number; timeout_ms?: number; cwd?: string; model?: string; thinking?: ThinkingEffort } = {}
): Promise<SubagentResult> {
  const agentName = task.agent_name ?? `${task.type}-${task.id}`;
  const cwd = options.cwd ?? process.cwd();

  // Load manifest (project-specific or default)
  const manifest = loadManifest(cwd, task.type) ?? defaultManifest(task.type, agentName);

  // Resolve effective tool scopes
  let toolScopes = resolveToolScopes(manifest.role, manifest.tools);
  if (task.atomic_unit) {
    toolScopes = toolScopes.map((scope) => {
      if (scope.tool === "edit_file" || scope.tool === "read_file") return { ...scope, paths: [task.atomic_unit!.source] };
      if (["write_file", "bash", "list_dir", "glob", "grep"].includes(scope.tool)) return { ...scope, mode: "deny" };
      return scope;
    });
  }

  // Build scoped tool definitions from the default registry
  const allRegistry = createDefaultRegistry(cwd);
  const scopedToolDefs = allRegistry.definitions().filter((t) =>
    isToolAllowed(t.name, toolScopes)
  );

  // Create or reuse agent definition
  let agent = createAgent(
    agentName,
    manifest.description || `Ephemeral ${task.type} agent`,
    task.type,
    "ephemeral",
    manifestToPrompt(manifest)
  );

  // Use manifest prompt or fallback
  const systemPrompt = agent.system_prompt || FALLBACK_PROMPTS[task.type] || manifestToPrompt(manifest);
  const userPrompt = buildPrompt(task, agent);

  const messages: Message[] = [
    { role: "system", content: systemPrompt },
    { role: "user", content: userPrompt },
  ];

  const request: CompletionRequest = {
    messages,
    tools: scopedToolDefs,
    model: task.model ?? manifest.model ?? options.model ?? "",
    thinking: options.thinking,
  };

  let output = "";
  const timeout = options.timeout_ms ?? 30_000;
  const maxTurns = manifest.max_steps ?? 5;
  const filesChanged: string[] = [];

  // Build a scoped tool registry for execution
  const scopedRegistry = createDefaultRegistry(cwd);

  try {
    const deadline = Date.now() + timeout;

    for (let turn = 0; turn < maxTurns; turn++) {
      if (Date.now() > deadline) break;

      const textContent = "";
      const toolCalls: Array<{ id: string; name: string; arguments: string }> = [];

      for await (const event of provider.stream_completion(request)) {
        switch (event.type) {
          case "text":
            output += event.content ?? "";
            break;
          case "tool_call_start":
            toolCalls.push({
              id: event.tool_call_id ?? `call_${Date.now()}`,
              name: event.tool_name ?? "",
              arguments: "",
            });
            break;
          case "tool_call_delta":
            if (toolCalls.length > 0) {
              toolCalls[toolCalls.length - 1].arguments += event.arguments_fragment ?? "";
            }
            break;
        }
      }

      // No tool calls — model is done
      if (toolCalls.length === 0) break;

      // Last allowed turn with tool calls — enforce step limit
      if (turn === maxTurns - 1 && toolCalls.length > 0) {
        // Push the assistant message so the record is complete
        messages.push({
          role: "assistant",
          content: output,
          tool_calls: toolCalls.map(tc => ({
            id: tc.id,
            name: tc.name,
            arguments: tc.arguments,
          })),
        });

        // Ask for a concise final summary
        messages.push({
          role: "user",
          content: "You have reached your step limit. Stop calling tools. Provide a concise final summary: what you completed, what you found, what remains, and whether another run is needed.",
        });

        // One final completion with no tools
        let summary = "";
        for await (const event of provider.stream_completion({
          messages,
          tools: [],
          model: manifest.model ?? "",
        })) {
          if (event.type === "text") {
            summary += event.content ?? "";
          }
        }

        output = summary || output;
        break;
      }

      // Add assistant message with tool calls
      messages.push({
        role: "assistant",
        content: output,
        tool_calls: toolCalls.map(tc => ({
          id: tc.id,
          name: tc.name,
          arguments: tc.arguments,
        })),
      });

      // Execute each tool call
      for (const call of toolCalls) {
        let args: Record<string, unknown> = {};
        try { args = JSON.parse(call.arguments); } catch { args = {}; }

        const atomicError = validateAtomicToolCall(task, call.name, args);
        if (atomicError) {
          messages.push({ role: "tool", content: `Error: ${atomicError}`, tool_call_id: call.id });
          continue;
        }

        // Check scope before execution
        if (!isToolAllowed(call.name, toolScopes, String(args.file_path ?? args.path ?? ""))) {
          messages.push({
            role: "tool",
            content: `Error: tool "${call.name}" is not allowed by your scope`,
            tool_call_id: call.id,
          });
          continue;
        }

        const result = await scopedRegistry.run(call.name, args);
        if (result.changed_files) {
          filesChanged.push(...result.changed_files);
        }
        messages.push({
          role: "tool",
          content: result.output,
          tool_call_id: call.id,
        });
      }

      output = ""; // reset for next turn
    }

    captureExperience(agentName, task.prompt, true, output);
    const { learnings } = despawnAgent(agentName);

    // Report-file convention: write the full output to a file, return a compact
    // summary. Keeps bulk subagent output out of the parent agent's context.
    let returnOutput = output;
    if (task.report_file) {
      try {
        const { writeFileSync, mkdirSync } = await import("node:fs");
        const { dirname: dn } = await import("node:path");
        mkdirSync(dn(task.report_file), { recursive: true });
        writeFileSync(task.report_file, output, "utf-8");
        returnOutput = `[Report written to ${task.report_file}]\n${output.slice(0, 500)}${output.length > 500 ? "..." : ""}`;
      } catch { /* report write is best-effort */ }
    }

    return {
      id: task.id,
      type: task.type,
      output: returnOutput,
      success: true,
      files_changed: filesChanged,
      agent_name: agentName,
      learnings,
      tool_scopes: toolScopes,
    };
  } catch (err: any) {
    captureExperience(agentName, task.prompt, false, err.message);
    const { learnings } = despawnAgent(agentName);

    return {
      id: task.id,
      type: task.type,
      output: output || `Error: ${err.message}`,
      success: false,
      files_changed: filesChanged,
      agent_name: agentName,
      learnings,
      tool_scopes: toolScopes,
    };
  }
}

// ── Orchestrate multiple subagents ───────────────────────────────────────────

export interface OrchestrationPlan {
  tasks: SubagentTask[];
  sequential: boolean;
}

export function decomposeTask(
  userPrompt: string,
  files?: string[],
  cwd = process.cwd()
): OrchestrationPlan {
  const structure = analyseStructure(userPrompt);
  const isReadOnly = structure.shape === "read-only";
  const isEdit = structure.mutation_expected;

  if (isReadOnly) {
    return { tasks: [{ id: "recon-1", type: "recon", prompt: userPrompt, files }], sequential: true };
  }
  if (!isEdit) {
    return { tasks: [{ id: "worker-1", type: "worker", prompt: userPrompt, files }], sequential: true };
  }
  if (!files || files.length !== 1) {
    return { tasks: [{
      id: "recon-1", type: "recon", files,
      prompt: `No single artefact target was established. Identify candidate paths and addressable sections for: ${userPrompt}`,
    }], sequential: true };
  }

  let selection;
  try {
    selection = selectArtefactUnit(resolve(cwd, files[0]), userPrompt);
  } catch (error) {
    if (error instanceof TypeError || error instanceof ReferenceError) throw error;
    selection = { status: "empty" as const, candidates: [] };
  }
  if (selection.status !== "selected" || !selection.unit) {
    const candidates = selection.candidates.map((unit) => `${unit.source} :: ${unit.locator.type}=${unit.locator.value}`).join("\n");
    return { tasks: [{
      id: "recon-1", type: "recon", files,
      prompt: `Deterministic slicing could not select one unit. Resolve the ambiguity without editing.\nTASK: ${userPrompt}\nCANDIDATES:\n${candidates || "none"}`,
    }], sequential: true };
  }

  const unit = selection.unit;
  const packet = `GOAL: ${userPrompt}\nALLOWED FILE: ${unit.source}\nATOMIC UNIT: ${unit.locator.type}=${unit.locator.value}\nSOURCE HASH: ${unit.hash}\nPRESERVED INTERFACE: everything outside this unit\nCONTENT:\n${unit.content}\nVERIFY: inspect the resulting diff and confirm only this unit changed`;
  return { tasks: [
    { id: "worker-1", type: "worker", prompt: packet, files: [unit.source], atomic_unit: {
      source: unit.source, locatorType: unit.locator.type, locatorValue: unit.locator.value, hash: unit.hash, content: unit.content,
    } },
    { id: "reviewer-1", type: "reviewer", prompt: `Verify this exact atomic packet and reject edits outside its unit:\n${packet}`, files: [unit.source] },
  ], sequential: true };
}

export async function orchestrate(
  plan: OrchestrationPlan,
  provider: Provider,
  cwd?: string,
  model?: string,
  thinking?: ThinkingEffort
): Promise<SubagentResult[]> {
  const results: SubagentResult[] = [];
  const allLearnings: string[] = [];

  for (const task of plan.tasks) {
    const result = await spawnSubagent(task, provider, { cwd, model, thinking });
    results.push(result);

    if (result.learnings.length > 0) {
      allLearnings.push(...result.learnings);
    }

    if (!result.success) {
      break;
    }
  }

  if (allLearnings.length > 0) {
    captureMemory(
      "orchestrator",
      allLearnings.join("\n"),
      `Orchestration of ${plan.tasks.length} tasks`,
      ["subagent", "learnings"]
    );
  }

  return results;
}

// ── Helpers ──────────────────────────────────────────────────────────────────

/**
 * Synthesise orchestration results into a compact tool-result string the parent
 * agent inspects. This is the loop-back payload: subagent work enters the
 * parent conversation as a tool result, not an opaque summary.
 */
export function summariseResults(results: SubagentResult[]): string {
  if (results.length === 0) return "[orchestration produced no results]";
  const parts: string[] = [`[Subagent orchestration — ${results.length} task(s)]`];
  for (const r of results) {
    const status = r.success ? "ok" : "failed";
    const files = r.files_changed && r.files_changed.length > 0
      ? ` files: ${r.files_changed.join(", ")}`
      : "";
    parts.push(`\n--- ${r.agent_name} (${r.type}, ${status})${files} ---\n${r.output}`);
  }
  parts.push("\n[End of subagent results. Synthesise your answer from the above.]");
  return parts.join("");
}

function buildPrompt(task: SubagentTask, agent: AgentDefinition): string {
  const parts: string[] = [];

  parts.push(task.prompt);

  if (task.files && task.files.length > 0) {
    parts.push(`\nTarget files: ${task.files.join(", ")}`);
  }

  if (task.context) {
    parts.push(`\nContext:\n${task.context}`);
  }

  if (agent.memories.length > 0) {
    const recentMemories = agent.memories.slice(-5).map((m) => m.content).join("\n");
    parts.push(`\nMemories:\n${recentMemories}`);
  }

  if (agent.knowledge.length > 0) {
    parts.push(`\nKnowledge:\n${agent.knowledge.join("\n")}`);
  }

  const learnings = extractLearnings(agent.name);
  if (learnings.length > 0) {
    parts.push(`\nPast learnings:\n${learnings.join("\n")}`);
  }

  return parts.join("\n");
}

export function shouldBypassSubagents(prompt: string, files?: string[]): boolean {
  // Most prompts go directly to the agent loop.
  // Subagents only for explicitly complex multi-file tasks.
  const isReadOnly = /\b(review|explain|check|verify|search|find|describe|what does|how does)\b/i.test(prompt);
  const isSimpleEdit = /\b(fix|edit|update|add|create|write|implement|refactor)\b/i.test(prompt);
  const isQuestion = /\b(how|why|what|when|where|who)\b/i.test(prompt);
  const isShort = prompt.length < 200;

  // Default: bypass subagents (go direct). Only use subagents for
  // explicitly broad/risky tasks that mention multiple files or large scope.
  const wantsSubagent = /\b(project-wide|entire codebase|migration|architecture|all files)\b/i.test(prompt);

  return !wantsSubagent;
}
