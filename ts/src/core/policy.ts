import { resolve, relative, isAbsolute } from "path";
import { realpathSync } from "fs";
import { createHash } from "crypto";

export type Effect = "read" | "write" | "shell" | "network" | "delegate" | "self-edit";
export type PolicyDecision = "allow" | "ask" | "deny";
export type PolicyActor = "main" | "child" | "harness";

export const HARNESS_SHELL_OPERATIONS = [
  "skill_gate_compile",
  "skill_gate_test",
] as const;

export interface EffectRequest {
  effect: Effect;
  command?: string;
  operation?: string;
  path?: string;
  url?: string;
  actor: PolicyActor;
}

export interface PolicyConfig {
  protectedPaths: string[];
  selfEditAllowed: boolean;
  alwaysDeniedPaths?: string[];
  /** Harness installation and source roots. Writes here are always denied. */
  harnessRoots?: string[];
}

export interface PolicyResult {
  decision: PolicyDecision;
  approvalKey?: string;
  reason: string;
}

export function approvalKey(effect: Effect, req: EffectRequest): string {
  switch (effect) {
    case "shell":
      return `shell:${hashCommand(req.command ?? "")}`;
    case "write":
    case "self-edit":
      return req.path ? `${effect}:${resolve(req.path)}` : effect;
    case "read":
      return req.path ? `read:${resolve(req.path)}` : effect;
    case "network":
      return req.url ? `network:${normaliseUrl(req.url)}` : effect;
    case "delegate":
      return "delegate";
    default:
      return effect;
  }
}

export function matchesApprovalKey(
  grantKey: string,
  requestKey: string
): boolean {
  return grantKey === requestKey;
}

export function evaluatePolicy(
  request: EffectRequest,
  config: PolicyConfig
): PolicyResult {
  const { effect } = request;

  switch (effect) {
    case "read":
      return evaluateRead(request, config);

    case "write":
      return evaluateWrite(request, config);

    case "shell":
      return evaluateShell(request, config);

    case "network":
      return evaluateNetwork(request, config);

    case "delegate":
      return evaluateDelegate(request, config);

    case "self-edit":
      return evaluateSelfEdit(request, config);

    default:
      return {
        decision: "deny",
        reason: `Unknown effect type: ${(effect as string).slice(0, 50)}`,
      };
  }
}

function evaluateRead(
  request: EffectRequest,
  config: PolicyConfig
): PolicyResult {
  if (!request.path) {
    return { decision: "allow", approvalKey: "read", reason: "Read without path" };
  }

  const resolved = resolve(request.path);

  if (config.alwaysDeniedPaths?.some((p) => isInsidePath(resolved, resolve(p)))) {
    return {
      decision: "deny",
      approvalKey: approvalKey("read", request),
      reason: `Path is in always-denied list`,
    };
  }

  if (config.protectedPaths.length > 0) {
    for (const protectedPath of config.protectedPaths) {
      if (isInsidePath(resolved, resolve(protectedPath))) {
        return {
          decision: "ask",
          approvalKey: approvalKey("read", request),
          reason: `Path is in protected directory (${protectedPath})`,
        };
      }
    }
  }

  return {
    decision: "allow",
    approvalKey: approvalKey("read", request),
    reason: "Read allowed",
  };
}

function evaluateWrite(
  request: EffectRequest,
  config: PolicyConfig
): PolicyResult {
  const key = approvalKey("write", request);

  if (!request.path) {
    return { decision: "ask", approvalKey: key, reason: "Write without explicit path" };
  }

  const resolved = resolve(request.path);

  // Harness roots: always denied, approval cannot override
  if (config.harnessRoots?.some((root) => isInsidePath(resolved, resolve(root)))) {
    return {
      decision: "deny",
      approvalKey: key,
      reason: "Harness source is immutable. Eigen owns source changes; Weave may only diagnose and propose.",
    };
  }

  if (config.alwaysDeniedPaths?.some((p) => isInsidePath(resolved, resolve(p)))) {
    return {
      decision: "deny",
      approvalKey: key,
      reason: `Path is in always-denied list`,
    };
  }

  for (const protectedPath of config.protectedPaths) {
    if (isInsidePath(resolved, resolve(protectedPath))) {
      return {
        decision: "deny",
        approvalKey: key,
        reason: `Path is in protected directory (${protectedPath})`,
      };
    }
  }

  return { decision: "ask", approvalKey: key, reason: "Write requires approval" };
}

function evaluateShell(
  request: EffectRequest,
  config: PolicyConfig
): PolicyResult {
  const key = approvalKey("shell", request);

  if (request.actor === "harness") {
    const allowedOperation = HARNESS_SHELL_OPERATIONS.includes(
      request.operation as (typeof HARNESS_SHELL_OPERATIONS)[number]
    );

    if (allowedOperation && request.command === request.operation) {
      return {
        decision: "allow",
        approvalKey: key,
        reason: "Harness gate execution allowed",
      };
    }

    return {
      decision: "deny",
      approvalKey: key,
      reason: "Harness gate execution rejected",
    };
  }

  if (!request.command) {
    return {
      decision: "deny",
      approvalKey: key,
      reason: "Shell command without explicit command string",
    };
  }

  return { decision: "ask", approvalKey: key, reason: "Shell requires exact-command approval" };
}

function evaluateNetwork(
  request: EffectRequest,
  config: PolicyConfig
): PolicyResult {
  const key = approvalKey("network", request);

  if (!request.url) {
    return {
      decision: "deny",
      approvalKey: key,
      reason: "Network request without explicit URL",
    };
  }

  return { decision: "ask", approvalKey: key, reason: "Network requires approval" };
}

function evaluateDelegate(
  request: EffectRequest,
  config: PolicyConfig
): PolicyResult {
  if (request.actor === "child" || request.actor === "harness") {
    return {
      decision: "deny",
      approvalKey: "delegate",
      reason: "Child and harness actors cannot delegate further",
    };
  }

  return { decision: "ask", approvalKey: "delegate", reason: "Delegation requires approval" };
}

function evaluateSelfEdit(
  request: EffectRequest,
  config: PolicyConfig
): PolicyResult {
  // Self-edit is always denied. Eigen owns harness source changes.
  // Weave may inspect, diagnose, and propose — but not mutate.
  return {
    decision: "deny",
    approvalKey: "self-edit",
    reason: "Self-editing is disabled. Eigen owns harness source changes; Weave may only diagnose and propose.",
  };
}

export function childPolicy(
  parentGrants: string[],
  parentDenials: string[]
): {
  grants: string[];
  denials: string[];
} {
  return {
    grants: [],
    denials: [...parentDenials, ...parentGrants],
  };
}

export function isInsidePath(candidate: string, root: string): boolean {
  // Resolve symlinks to prevent escape via symlinked paths
  let candidateResolved: string;
  let rootResolved: string;
  try {
    candidateResolved = realpathSync(candidate);
    rootResolved = realpathSync(root);
  } catch {
    // If path doesn't exist, fall back to resolve (no symlink resolution)
    candidateResolved = resolve(candidate);
    rootResolved = resolve(root);
  }
  const rel = relative(rootResolved, candidateResolved);
  return rel === "" || (!!rel && !rel.startsWith("..") && !isAbsolute(rel));
}

function hashCommand(command: string): string {
  return createHash("sha256").update(command).digest("hex").slice(0, 16);
}

function normaliseUrl(url: string): string {
  try {
    const u = new URL(url);
    return `${u.protocol}//${u.host}${u.pathname}`;
  } catch {
    return url;
  }
}
