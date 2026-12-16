/**
 * Compatibility state store for the guided-trial tools.
 *
 * Runtime activation, candidate admission, correction gating, and revision
 * installation remain owned by skills.ts, skill_learning.ts, and
 * skill_maintenance.ts. This file only validates status.json transitions used
 * by trial.ts and confirm_trial.ts.
 */

import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "fs";
import { randomUUID } from "crypto";
import { homedir } from "os";
import { isAbsolute, join, relative, resolve } from "path";

export type GuidedSkillState = "drafting" | "approved" | "trialling" | "observed";
export type GuidedSkillScope = "project" | "user";

export interface GuidedTrial {
  id: string;
  result: string;
  guidance: string;
  created: string;
}

export interface SkillLifecycleStatus {
  version?: number;
  name: string;
  state: GuidedSkillState;
  description: string;
  trigger: string;
  fast_path: string;
  scope: GuidedSkillScope;
  created: string;
  updated: string;
  trial?: GuidedTrial;
  [key: string]: unknown;
}

const STATES = new Set<GuidedSkillState>(["drafting", "approved", "trialling", "observed"]);
const TRANSITIONS = new Set([
  "drafting:approved",
  "approved:trialling",
  "trialling:observed",
  "trialling:approved",
  "observed:approved",
]);

function safeName(name: string): string {
  if (!/^[a-z0-9][a-z0-9-]{0,63}$/.test(name)) throw new Error("skill-lifecycle-name-invalid");
  return name;
}

function root(cwd: string, scope: GuidedSkillScope): string {
  return scope === "project"
    ? resolve(cwd, ".weave", "skills")
    : resolve(homedir(), ".config", "weave", "skills");
}

export function skillDir(cwd: string, name: string, scope: GuidedSkillScope = "project"): string {
  const base = root(cwd, scope);
  const target = resolve(base, safeName(name));
  const rel = relative(base, target);
  if (!rel || rel.startsWith("..") || isAbsolute(rel)) throw new Error("skill-lifecycle-path-invalid");
  return target;
}

function statusPath(cwd: string, name: string, scope: GuidedSkillScope): string {
  return join(skillDir(cwd, name, scope), "status.json");
}

function parseStatus(raw: string): SkillLifecycleStatus | null {
  try {
    const value = JSON.parse(raw) as Partial<SkillLifecycleStatus>;
    if (!value || typeof value !== "object" || typeof value.name !== "string"
      || !safeName(value.name) || typeof value.state !== "string" || !STATES.has(value.state as GuidedSkillState)
      || (value.scope !== "project" && value.scope !== "user")
      || typeof value.description !== "string" || typeof value.trigger !== "string"
      || typeof value.fast_path !== "string" || typeof value.created !== "string" || typeof value.updated !== "string") {
      return null;
    }
    return value as SkillLifecycleStatus;
  } catch {
    return null;
  }
}

export function readStatus(cwd: string, name: string): SkillLifecycleStatus | null {
  safeName(name);
  for (const scope of ["project", "user"] as const) {
    const path = statusPath(cwd, name, scope);
    if (!existsSync(path)) continue;
    const status = parseStatus(readFileSync(path, "utf-8"));
    if (status?.name === name && status.scope === scope) return status;
    return null;
  }
  return null;
}

export function transition(
  cwd: string,
  name: string,
  expected: GuidedSkillState,
  next: GuidedSkillState,
  patch: Partial<SkillLifecycleStatus> = {},
): SkillLifecycleStatus {
  const current = readStatus(cwd, name);
  if (!current) throw new Error(`skill "${name}" not found`);
  if (current.state !== expected) throw new Error(`skill "${name}" is in "${current.state}" state, expected "${expected}"`);
  if (!TRANSITIONS.has(`${expected}:${next}`)) throw new Error(`skill lifecycle transition ${expected}:${next} is not allowed`);
  if (patch.name !== undefined || patch.scope !== undefined || patch.state !== undefined
    || patch.created !== undefined || patch.updated !== undefined) {
    throw new Error("skill lifecycle identity fields are immutable");
  }
  const updated: SkillLifecycleStatus = {
    ...current,
    ...patch,
    state: next,
    updated: new Date().toISOString(),
  };
  if (next !== "trialling") delete updated.trial;
  const dir = skillDir(cwd, name, current.scope);
  mkdirSync(dir, { recursive: true });
  const path = join(dir, "status.json");
  const temp = join(dir, `.status-${randomUUID()}.tmp`);
  try {
    writeFileSync(temp, `${JSON.stringify(updated, null, 2)}\n`, "utf-8");
    if (!parseStatus(readFileSync(temp, "utf-8"))) throw new Error("skill-lifecycle-write-invalid");
    renameSync(temp, path);
  } catch (error) {
    rmSync(temp, { force: true });
    throw error;
  }
  return updated;
}
