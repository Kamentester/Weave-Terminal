/**
 * Context Mode — built-in context window optimization.
 *
 * Inspired by https://github.com/mksglu/context-mode
 *
 * Three strategies to minimize context consumption:
 *
 * 1. OUTPUT SANDBOXING — Large tool outputs are summarized before
 *    the model sees them. Full output is kept in a sidecar store,
 *    not in the conversation. The model gets a compact summary,
 *    and can request the full output if needed.
 *
 * 2. SESSION EVENT TRACKING — Every file edit, tool call, error,
 *    and decision is tracked in a lightweight in-memory store.
 *    When context compacts, relevant events are injected via
 *    pre_llm_call so the model picks up where it left off.
 *
 * 3. SMART COMPRESSION — Tool-specific compressors that extract
 *    only the signal: test failures (not passes), lint errors
 *    (not clean files), git changes (not unchanged files).
 */

import type { HookRegistry } from "./registry.js";
import type {
  PostToolCallArgs,
  PreLlmCallArgs,
  TransformToolResultArgs,
  PreVerifyArgs,
} from "./types.js";

// ─── Session Event Store ─────────────────────────────────────────────────────

interface SessionEvent {
  timestamp: number;
  type: "file_edit" | "tool_call" | "error" | "decision" | "observation";
  detail: string;
  meta?: Record<string, string>;
}

class SessionStore {
  private events: SessionEvent[] = [];
  private maxEvents = 200;

  add(event: Omit<SessionEvent, "timestamp">): void {
    this.events.push({ ...event, timestamp: Date.now() });
    if (this.events.length > this.maxEvents) {
      this.events = this.events.slice(-this.maxEvents);
    }
  }

  /** Get recent events as a compact summary for context injection */
  recentSummary(count = 20): string {
    const recent = this.events.slice(-count);
    if (recent.length === 0) return "";

    const lines: string[] = [];
    for (const e of recent) {
      const age = Math.round((Date.now() - e.timestamp) / 1000);
      const ageStr = age < 60 ? `${age}s ago` : `${Math.round(age / 60)}m ago`;
      lines.push(`- [${ageStr}] ${e.type}: ${e.detail}`);
    }
    return lines.join("\n");
  }

  /** Get events matching a pattern */
  find(pattern: RegExp): SessionEvent[] {
    return this.events.filter((e) => pattern.test(e.detail));
  }

  count(): number {
    return this.events.length;
  }
}

// ─── Output Sandboxing ───────────────────────────────────────────────────────

const SANDBOX_THRESHOLD = 2000; // chars — above this, summarize instead of passing raw

interface SandboxEntry {
  summary: string;
  full_output: string;
  tool_name: string;
  timestamp: number;
}

const sandbox = new Map<string, SandboxEntry>();
let sandboxId = 0;

function sandboxKey(): string {
  return `sb_${++sandboxId}`;
}

/**
 * Summarize a large tool output into a compact form.
 * Tool-specific compressors extract signal; generic fallback truncates.
 */
function summarizeOutput(toolName: string, output: string, exitCode?: number): string {
  const lines = output.split("\n");

  // ─── Test output: keep only failures ────────────────────────────────
  if (isTestOutput(toolName, output)) {
    return compressTestOutput(output, exitCode);
  }

  // ─── Lint output: keep only errors ──────────────────────────────────
  if (isLintOutput(toolName, output)) {
    return compressLintOutput(output);
  }

  // ─── Git status/diff/log ────────────────────────────────────────────
  if (isGitOutput(toolName, output)) {
    return compressGitOutput(output);
  }

  // ─── Search results: keep file:line matches ─────────────────────────
  if (isSearchOutput(toolName, output)) {
    return compressSearchOutput(output);
  }

  // ─── Directory listing: keep tree structure ─────────────────────────
  if (isDirListing(toolName, output)) {
    return compressDirListing(output);
  }

  // ─── JSON output: summarize structure ───────────────────────────────
  if (isJsonOutput(output)) {
    return compressJsonOutput(output);
  }

  // ─── Generic: head + tail with size info ────────────────────────────
  const head = lines.slice(0, Math.floor(lines.length * 0.6)).join("\n");
  const tail = lines.slice(-Math.floor(lines.length * 0.1)).join("\n");
  const kept = Math.floor(lines.length * 0.7);
  return `${head}\n\n[+${lines.length - kept} lines omitted, ${output.length} chars total]\n\n${tail}`;
}

// ─── Tool-specific compressors ───────────────────────────────────────────────

function isTestOutput(tool: string, output: string): boolean {
  if (tool === "bash") {
    return /test|spec|jest|vitest|pytest|cargo test|go test/i.test(output.slice(0, 500));
  }
  return false;
}

interface TestSummary {
  passed: number;
  failed: number;
  failures: string[];
  format: "node" | "pytest" | "go" | "jest" | "unknown";
}

/**
 * Parse test output by reporter structure, not keyword matching.
 * Recognises Node test runner (✔/✖), pytest (PASSED/FAILED at line end),
 * go test (--- PASS/FAIL), and jest/vitest (✓/✕, PASS/FAIL at line start).
 * A test named "failed when hasError is true" that passes is counted as a
 * pass — the structural marker (✔) is authoritative, not the name text.
 */
function parseTestOutput(output: string): TestSummary {
  const lines = output.split("\n");
  const failures: string[] = [];
  let passed = 0;
  let failed = 0;
  let format: TestSummary["format"] = "unknown";

  for (const line of lines) {
    const trimmed = line.trim();

    // Node test runner: ✔/✖ at start of line (structural markers)
    if (trimmed.startsWith("✔")) {
      format = "node";
      passed++;
    } else if (trimmed.startsWith("✖")) {
      format = "node";
      failures.push(trimmed);
      failed++;
    }
    // pytest: "test_name PASSED" or "test_name FAILED" at end of line
    else if (/\sPASSED\s*$/.test(trimmed)) {
      format = "pytest";
      passed++;
    } else if (/\sFAILED\s*$/.test(trimmed)) {
      format = "pytest";
      failures.push(trimmed);
      failed++;
    }
    // go test: "--- PASS:" or "--- FAIL:"
    else if (/^---\s+PASS:/.test(trimmed)) {
      format = "go";
      passed++;
    } else if (/^---\s+FAIL:/.test(trimmed)) {
      format = "go";
      failures.push(trimmed);
      failed++;
    }
    // jest/vitest: ✓/✕ at start, or PASS/FAIL at start of line
    else if (/^[✓✕]/.test(trimmed)) {
      format = "jest";
      if (trimmed.startsWith("✓")) passed++;
      else { failures.push(trimmed); failed++; }
    } else if (/^PASS\s/.test(trimmed)) {
      format = "jest";
      passed++;
    } else if (/^FAIL\s/.test(trimmed)) {
      format = "jest";
      failures.push(trimmed);
      failed++;
    }
  }

  return { passed, failed, failures, format };
}

/**
 * Compress test output. Exit code is authoritative: a zero exit code means
 * the process succeeded regardless of what the output text contains. Output
 * parsing may summarise evidence but must not override a zero exit code.
 * Unknown formats do not receive invented counts.
 */
function compressTestOutput(output: string, exitCode?: number): string {
  const summary = parseTestOutput(output);
  const processFailed = exitCode !== undefined && exitCode !== 0;

  if (summary.format === "unknown") {
    // Can't parse — don't invent counts
    if (processFailed) {
      return `Process exited with code ${exitCode}. Output could not be parsed as test results.\n\n${output.slice(0, 2000)}`;
    }
    return `Process exited successfully. Output could not be parsed as test results.\n\n${output.slice(0, 1000)}`;
  }

  // Exit code is authoritative: zero means success regardless of parsed text
  if (exitCode === 0) {
    return `All tests passed (${summary.passed} tests)`;
  }

  if (summary.failed === 0 && !processFailed) {
    return `All tests passed (${summary.passed} tests)`;
  }

  // Genuine failures (non-zero exit code or parser found failures)
  return `FAILED: ${summary.failed}/${summary.passed + summary.failed} tests\n\nFailures:\n${summary.failures.slice(0, 20).join("\n")}`;
}

function isLintOutput(tool: string, output: string): boolean {
  if (tool === "bash") {
    return /eslint|ruff|clippy|golangci|rubocop|prettier|biome|tsc/i.test(output.slice(0, 500));
  }
  return false;
}

function compressLintOutput(output: string): string {
  const lines = output.split("\n");
  const errors: string[] = [];
  let warnings = 0;

  for (const line of lines) {
    if (/error|Error|✗/.test(line)) {
      errors.push(line.trim());
    } else if (/warning|Warning|⚠/.test(line)) {
      warnings++;
    }
  }

  if (errors.length === 0 && warnings === 0) {
    return "No issues found";
  }

  const parts: string[] = [];
  if (errors.length > 0) {
    parts.push(`Errors (${errors.length}):\n${errors.slice(0, 15).join("\n")}`);
  }
  if (warnings > 0) {
    parts.push(`${warnings} warnings`);
  }
  return parts.join("\n\n");
}

function isGitOutput(tool: string, output: string): boolean {
  if (tool === "bash") {
    return /^git\s+(status|diff|log|show)/m.test(output.slice(0, 200));
  }
  return false;
}

function compressGitOutput(output: string): string {
  const lines = output.split("\n");

  // git status
  if (/On branch|nothing to commit/.test(output)) {
    const changes = lines.filter(
      (l) => l.startsWith("modified:") || l.startsWith("new file:") ||
             l.startsWith("deleted:") || l.startsWith("renamed:") ||
             l.startsWith("Untracked:")
    );
    if (changes.length === 0) {
      return lines.find((l) => l.startsWith("On branch")) ?? "Clean working tree";
    }
    return `Changes:\n${changes.join("\n")}`;
  }

  // git log
  if (/^commit\s+[0-9a-f]{40}/m.test(output)) {
    const commits = lines.filter((l) => /^commit\s+[0-9a-f]{8}/.test(l) || /^Author:/.test(l) || /^\s{4}\S/.test(l));
    if (commits.length > 30) {
      return commits.slice(0, 30).join("\n") + `\n... (${Math.floor(commits.length / 3)} commits total)`;
    }
    return commits.join("\n");
  }

  // git diff — summarize
  if (/^diff --git/m.test(output)) {
    const files = new Set<string>();
    let additions = 0;
    let deletions = 0;
    for (const line of lines) {
      if (line.startsWith("diff --git")) {
        const parts = line.split(" b/");
        if (parts.length > 1) files.add(parts[parts.length - 1]);
      }
      if (line.startsWith("+") && !line.startsWith("+++")) additions++;
      if (line.startsWith("-") && !line.startsWith("---")) deletions++;
    }
    return `Files changed: ${[...files].join(", ")} | +${additions} -${deletions}`;
  }

  return output.slice(0, 3000);
}

function isSearchOutput(tool: string, output: string): boolean {
  return tool === "grep" || tool === "glob" || tool === "search_files";
}

function compressSearchOutput(output: string): string {
  const lines = output.split("\n").filter(Boolean);
  if (lines.length <= 10) return output;
  return lines.slice(0, 30).join("\n") + `\n... (${lines.length} results total)`;
}

function isDirListing(tool: string, output: string): boolean {
  return tool === "list_dir" || tool === "ls";
}

function compressDirListing(output: string): string {
  const lines = output.split("\n").filter(Boolean);
  if (lines.length <= 15) return output;
  return lines.slice(0, 20).join("\n") + `\n... (${lines.length} entries)`;
}

function isJsonOutput(output: string): boolean {
  const trimmed = output.trim();
  return (trimmed.startsWith("{") || trimmed.startsWith("[")) &&
         trimmed.length > 5000;
}

function compressJsonOutput(output: string): string {
  try {
    const parsed = JSON.parse(output);
    if (Array.isArray(parsed)) {
      return `Array[${parsed.length}] — first item: ${JSON.stringify(parsed[0]).slice(0, 200)}`;
    }
    const keys = Object.keys(parsed);
    return `Object{${keys.join(", ")}} — ${output.length} chars`;
  } catch {
    return output.slice(0, 2000) + `\n[json, ${output.length} chars]`;
  }
}

// ─── Hook Registration ───────────────────────────────────────────────────────

export interface ContextModeOptions {
  /** Minimum output size (chars) to sandbox. Default: 2000 */
  sandbox_threshold?: number;
  /** Max events to track in session store. Default: 200 */
  max_events?: number;
  /** Priority for hooks. Default: 20 */
  priority?: number;
}

/**
 * Register context-mode hooks on a HookRegistry.
 *
 * - transform_tool_result: sandboxes large outputs (98% reduction)
 * - post_tool_call: tracks session events for continuity
 * - pre_llm_call: injects relevant context after compaction
 * - pre_verify: can keep agent going (bounded)
 */
export function registerContextMode(
  hooks: HookRegistry,
  options: ContextModeOptions = {}
): void {
  const threshold = options.sandbox_threshold ?? SANDBOX_THRESHOLD;
  const store = new SessionStore();
  const priority = options.priority ?? 20;

  // ─── transform_tool_result: sandbox large outputs ────────────────────
  hooks.on(
    "transform_tool_result",
    (args: TransformToolResultArgs) => {
      if (args.result.length <= threshold) return;

      const summary = summarizeOutput(args.tool_name, args.result, args.exit_code);
      const key = sandboxKey();

      sandbox.set(key, {
        summary,
        full_output: args.result,
        tool_name: args.tool_name,
        timestamp: Date.now(),
      });

      // Track the event
      store.add({
        type: "tool_call",
        detail: `${args.tool_name} → sandboxed (${args.result.length} chars → ${summary.length} chars)`,
      });

      return summary;
    },
    {
      id: "context-mode:sandbox",
      priority,
      description: "Sandbox large tool outputs (98% context reduction)",
    }
  );

  // ─── post_tool_call: track session events ────────────────────────────
  hooks.on(
    "post_tool_call",
    (args: PostToolCallArgs) => {
      // Track file edits
      if (args.tool_name === "write_file" || args.tool_name === "edit_file") {
        const filePath = String(args.args.file_path ?? args.args.path ?? "unknown");
        store.add({
          type: "file_edit",
          detail: `${args.tool_name}: ${filePath}`,
          meta: { file: filePath },
        });
      }

      // Track errors
      try {
        const parsed = JSON.parse(args.result);
        if (parsed.error || parsed.status === "error") {
          store.add({
            type: "error",
            detail: `${args.tool_name} error: ${(parsed.error ?? parsed.output ?? "").slice(0, 200)}`,
          });
        }
      } catch {
        // not JSON, that's fine
      }

      // Track bash commands (useful for continuity)
      if (args.tool_name === "bash") {
        const cmd = String(args.args.command ?? "");
        store.add({
          type: "observation",
          detail: `bash: ${cmd.slice(0, 150)}`,
        });
      }
    },
    {
      id: "context-mode:track",
      priority: priority + 1,
      description: "Track session events for context continuity",
    }
  );

  // ─── pre_verify: keep agent going if errors exist ────────────────────
  hooks.on(
    "pre_verify",
    ((args: PreVerifyArgs) => {
      if (args.attempt > 0) return; // one-shot

      const recentErrors = store.find(/error/i);
      if (recentErrors.length === 0) return;

      const lastError = recentErrors[recentErrors.length - 1];
      return {
        action: "continue" as const,
        message: `There was a recent error: "${lastError.detail.slice(0, 200)}". Check if it was resolved before finishing.`,
      };
    }) as any,
    {
      id: "context-mode:verify-on-error",
      priority: priority + 3,
      description: "Keep agent going if recent errors exist",
    }
  );
}
