export type DelegationReason =
  | "context-isolation"
  | "independent-review"
  | "specialist"
  | "parallel-work";

export type DelegationDecision =
  | { mode: "direct"; reason: string }
  | { mode: "delegate"; reason: DelegationReason; maxWorkers: number };

export interface DelegationInput {
  enabled: boolean;
  explicitNoSubagents: boolean;
  boundedLocalTask: boolean;
  reasons: DelegationReason[];
  configuredMaxWorkers: number;
}

const DEFAULT_MAX_WORKERS = 3;

export function decideDelegation(input: DelegationInput): DelegationDecision {
  if (!input.enabled || input.explicitNoSubagents) {
    return { mode: "direct", reason: operatorBlockedReason(input) };
  }

  if (input.boundedLocalTask) {
    return { mode: "direct", reason: "Bounded local task runs directly" };
  }

  if (input.reasons.length === 0) {
    return { mode: "direct", reason: "No delegation reason identified" };
  }

  const raw = input.configuredMaxWorkers ?? DEFAULT_MAX_WORKERS;
  const maxWorkers = Math.max(1, Math.min(raw, DEFAULT_MAX_WORKERS));
  return { mode: "delegate", reason: input.reasons[0], maxWorkers };
}

function operatorBlockedReason(input: DelegationInput): string {
  if (!input.enabled) return "Delegation is disabled by operator";
  return "Subagent use explicitly declined in prompt";
}

export function assessDelegationReasons(prompt: string, files?: string[]): DelegationReason[] {
  const reasons: DelegationReason[] = [];

  const needsIsolation = /\b(entire codebase|project-wide|all files|every module|migration)\b/i.test(prompt)
    || (files && files.length > 3);
  if (needsIsolation) reasons.push("context-isolation");

  const needsReview = /\b(review|audit|verify|second opinion|check my work|look over)\b/i.test(prompt);
  if (needsReview) reasons.push("independent-review");

  const needsSpecialist = /\b(performance|security audit|accessibility|regex|database migration)\b/i.test(prompt);
  if (needsSpecialist) reasons.push("specialist");

  const needsParallel = /\b(parallel|simultaneously|at the same time|both|each of)\b/i.test(prompt)
    && reasons.length > 0; // only if there's already a reason — parallel alone isn't enough
  if (needsParallel) reasons.push("parallel-work");

  return reasons;
}

export function detectsNoSubagents(prompt: string): boolean {
  return /\b(no subagent|no delegation|don'?t delegate|do not delegate|handle this yourself|do this directly)\b/i.test(prompt);
}

export function isBoundedLocalTask(prompt: string, files?: string[]): boolean {
  const isShort = prompt.length < 200;
  const hasSingleTarget = !files || files.length <= 1;
  const isSimpleAction = /\b(read|show|explain|what is|how does|find|search|grep|look at)\b/i.test(prompt);
  const isSimpleEdit = /\b(fix typo|rename|update line|change one|add one|single file)\b/i.test(prompt);

  return isShort && hasSingleTarget && (isSimpleAction || isSimpleEdit);
}
