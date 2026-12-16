import { existsSync, readFileSync, writeFileSync, renameSync, mkdirSync, unlinkSync } from "fs";
import { dirname, join } from "path";
import { createRuntimePaths } from "./runtime_paths.js";

export type RunPhase = "admitted" | "model" | "tool" | "recovering";

export type UncertainKind = "write" | "shell" | "network" | "delegate";

export interface ActiveRun {
  version: 1;
  sessionId: string;
  prompt: string;
  /** Durable identity for one agentLoop request, retained across explicit recovery. */
  requestId?: string;
  phase: RunPhase;
  lastConfirmedAction?: string;
  uncertainAction?: {
    kind: UncertainKind;
    display: string;
  };
  updatedAt: string;
}

function runPath(cwd: string): string {
  return createRuntimePaths(cwd).runState;
}

function tmpPath(cwd: string): string {
  return join(dirname(runPath(cwd)), "run.json.tmp");
}

function ensureDir(cwd: string): void {
  const dir = dirname(runPath(cwd));
  if (!existsSync(dir)) {
    mkdirSync(dir, { recursive: true });
  }
}

export function loadRunState(cwd: string): ActiveRun | null {
  const path = runPath(cwd);
  if (!existsSync(path)) return null;

  try {
    const raw = readFileSync(path, "utf-8");
    const parsed = JSON.parse(raw);

    if (
      parsed &&
      typeof parsed === "object" &&
      parsed.version === 1 &&
      typeof parsed.sessionId === "string" &&
      typeof parsed.prompt === "string" &&
      (parsed.requestId === undefined || (typeof parsed.requestId === "string" && parsed.requestId.length > 0)) &&
      typeof parsed.phase === "string" &&
      ["admitted", "model", "tool", "recovering"].includes(parsed.phase)
    ) {
      return parsed as ActiveRun;
    }

    preserveInvalid(cwd, raw);
    return null;
  } catch {
    try {
      const raw = readFileSync(path, "utf-8");
      preserveInvalid(cwd, raw);
    } catch {
    }
    return null;
  }
}

export function saveRunState(cwd: string, state: ActiveRun): void {
  ensureDir(cwd);

  const tmp = tmpPath(cwd);
  const target = runPath(cwd);

  try {
    writeFileSync(tmp, JSON.stringify(state, null, 2));
    renameSync(tmp, target);
  } catch (err) {
    try {
      unlinkSync(tmp);
    } catch {
    }
    throw err;
  }
}

export function clearRunState(cwd: string): void {
  const path = runPath(cwd);
  if (existsSync(path)) {
    try {
      unlinkSync(path);
    } catch {
    }
  }
}

export function buildRecoveryPrompt(state: ActiveRun): string {
  const parts: string[] = [
    `[Recovery — run ${state.sessionId}]`,
    `The previous run was interrupted during the "${state.phase}" phase.`,
    `Original prompt: "${state.prompt.slice(0, 200)}"`,
  ];

  if (state.lastConfirmedAction) {
    parts.push(`Last confirmed action: ${state.lastConfirmedAction}`);
  }

  if (state.uncertainAction) {
    parts.push(
      `Uncertain action (${state.uncertainAction.kind}): ${state.uncertainAction.display}`,
      "Completion is unknown. Do not repeat it automatically."
    );
  }

  parts.push(
    "",
    "Continue from where the run left off. Do not repeat any confirmed or uncertain actions."
  );

  return parts.join("\n");
}

function preserveInvalid(cwd: string, raw: string): void {
  try {
    const ts = Date.now();
    const invalidPath = join(dirname(runPath(cwd)), `run.invalid.${ts}.json`);
    writeFileSync(invalidPath, raw);
    unlinkSync(runPath(cwd));
  } catch {
  }
}
