import { loadRunState } from "./run_state.js";
import type { ToolCall, ToolResult } from "./types.js";

export type OperatorState =
  | "ready"
  | "working"
  | "awaiting-approval"
  | "interrupted"
  | "recovering"
  | "done"
  | "failed";

export interface ApprovalCard {
  action: string;
  target: string;
  effect: string;
  nextSafeChoice: string;
}

export interface RecoveryCard {
  sessionId: string;
  confirmedAction?: string;
  uncertainAction?: { kind: string; display: string };
  prompt: string;
}

export function deriveOperatorState(cwd: string, opts: {
  hasProvider?: boolean;
  isWorking?: boolean;
  isAwaitingApproval?: boolean;
  hasError?: boolean;
  hasFinalAnswer?: boolean;
} = {}): OperatorState {
  const run = loadRunState(cwd);

  if (opts.isAwaitingApproval) return "awaiting-approval";
  if (run) return run.phase === "recovering" ? "recovering" : "interrupted";

  if (opts.hasError) return "failed";

  if (opts.hasFinalAnswer) return "done";

  if (opts.isWorking) return "working";

  if (opts.hasProvider === false) return "ready";

  return "ready";
}

export function formatApprovalCard(toolName: string, args: Record<string, unknown>): ApprovalCard {
  const action = describeAction(toolName, args);
  const target = describeTarget(toolName, args);
  const effect = describeEffect(toolName);
  const nextSafeChoice = describeNextSafe(toolName);

  return { action, target, effect, nextSafeChoice };
}

export function renderApprovalCard(card: ApprovalCard): string {
  const lines = [
    `  Action:   ${card.action}`,
    `  Target:   ${card.target}`,
    `  Effect:   ${card.effect}`,
    `  Next:     ${card.nextSafeChoice}`,
  ];
  return lines.join("\n");
}

export function formatRecoveryCard(cwd: string): RecoveryCard | null {
  const run = loadRunState(cwd);
  if (!run) return null;

  return {
    sessionId: run.sessionId,
    confirmedAction: run.lastConfirmedAction,
    uncertainAction: run.uncertainAction,
    prompt: run.prompt,
  };
}

export function renderRecoveryCard(card: RecoveryCard): string {
  const lines: string[] = ["  Recovery from interrupted run:", `  Prompt: "${card.prompt.slice(0, 120)}"`];

  if (card.confirmedAction) {
    lines.push(`  Completed: ${card.confirmedAction}`);
  }
  if (card.uncertainAction) {
    lines.push(`  Pending:   ${card.uncertainAction.display} (${card.uncertainAction.kind})`);
    lines.push(`  Note:      Completion is unknown. This will not repeat automatically.`);
  }

  return lines.join("\n");
}

export interface DelegationSetting {
  enabled: boolean;
  label: string;
}

export function renderDelegationSetting(setting: DelegationSetting): string {
  const status = setting.enabled ? "ON" : "OFF";
  return `Delegation: ${status} — ${setting.enabled
    ? "Complex tasks may delegate isolated work"
    : "All tasks run directly (default)"}`;
}

const STATE_LABELS: Record<OperatorState, string> = {
  ready: "Ready",
  working: "Working...",
  "awaiting-approval": "Awaiting approval",
  interrupted: "Interrupted",
  recovering: "Recovering",
  done: "Done",
  failed: "Failed",
};

export function stateLabel(state: OperatorState): string {
  return STATE_LABELS[state];
}

function describeAction(toolName: string, args: Record<string, unknown>): string {
  switch (toolName) {
    case "task_deliver": return "Copy finished file";
    case "write_file": return "Write file";
    case "edit_file": return "Edit file";
    case "bash": return `Run command`;
    case "read_file": return "Read file";
    case "list_dir": return "List directory";
    case "web_fetch": return "Fetch URL";
    case "web_search": return "Web search";
    case "glob": return "Search files";
    case "grep": return "Search content";
    default: return `Use ${toolName}`;
  }
}

function describeTarget(toolName: string, args: Record<string, unknown>): string {
  if (toolName === "bash") {
    const cmd = typeof args.command === "string" ? args.command : "";
    if (typeof args.task_id === "string") return "Task "+args.task_id+": "+cmd;
    return cmd.length > 60 ? cmd.slice(0, 57) + "..." : cmd || "(no command)";
  }
  if (toolName === "task_deliver" || toolName === "write_file" || toolName === "edit_file") {
    return typeof args.file_path === "string" ? args.file_path : "(unknown path)";
  }
  if (toolName === "read_file") {
    return typeof args.file_path === "string" ? args.file_path : "(unknown path)";
  }
  if (toolName === "web_fetch") {
    return typeof args.url === "string" ? args.url : "(unknown URL)";
  }
  return "(see details)";
}

function describeEffect(toolName: string): string {
  switch (toolName) {
    case "task_deliver": return "Creates a new project file and keeps the original";
    case "write_file": return "Creates or overwrites a file";
    case "edit_file": return "Modifies file contents";
    case "bash": return "Runs a shell command";
    case "read_file": return "Reads a file (no change)";
    case "list_dir": return "Lists directory (no change)";
    case "web_fetch": return "Fetches remote content (no local change)";
    default: return "May have side effects";
  }
}

function describeNextSafe(toolName: string): string {
  switch (toolName) {
    case "bash": return "Deny to keep system unchanged";
    case "write_file":
    case "edit_file": return "Deny to keep files unchanged";
    default: return "Deny to prevent execution";
  }
}
