/**
 * Self-edit support. weave can modify its own source code to improve itself.
 *
 * This module provides:
 * - WEAVE_ROOT: the resolved path to weave's installation directory
 * - isSelfEditPath: check if a file path is inside weave's own code
 * - verifyChange: type check + tests after a self-edit, with auto-rollback
 * - gitCheckpoint: create a git stash or commit before a self-edit
 *
 * The flow:
 * 1. Agent wants to edit a file inside WEAVE_ROOT
 * 2. User is asked for permission (in registry.ts permission handler)
 * 3. If approved, a git checkpoint is created
 * 4. The file is modified
 * 5. Type check and tests are run
 * 6. If they fail, the change is automatically rolled back
 * 7. The user is told the result
 */
import { existsSync, readFileSync, writeFileSync, mkdirSync } from "fs";
import { resolve, join } from "path";
import { fileURLToPath } from "url";
import { dirname } from "path";
import { execSync } from "child_process";
import { homedir } from "os";

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);

// Resolve to the weave repo root (ts/dist/core/ -> ../../..)
export const WEAVE_ROOT = resolve(join(__dirname, "..", "..", ".."));

/** Check if a file path is inside weave's own source code. */
export function isSelfEditPath(filePath: string): boolean {
  if (!filePath) return false;
  try {
    const resolved = resolve(filePath);
    return resolved.startsWith(WEAVE_ROOT + "/") || resolved === WEAVE_ROOT;
  } catch {
    return false;
  }
}

/**
 * Create a git checkpoint (stash) so we can rollback if a self-edit breaks things.
 * Returns the stash ref or null if git is not available.
 */
export function gitCheckpoint(): string | null {
  try {
    execSync("git status --porcelain", { cwd: WEAVE_ROOT, encoding: "utf-8" });
    // Stash any uncommitted changes
    execSync("git stash push -u -m " + JSON.stringify(`weave self-edit @ ${new Date().toISOString()}`), {
      cwd: WEAVE_ROOT,
      encoding: "utf-8",
    });
    return "stash@{0}";
  } catch {
    return null;
  }
}

/**
 * Rollback to a previous git checkpoint.
 * Returns true if successful.
 */
export function gitRollback(checkpoint: string | null): boolean {
  if (!checkpoint) return false;
  try {
    execSync(`git stash pop ${checkpoint}`, { cwd: WEAVE_ROOT, encoding: "utf-8" });
    return true;
  } catch {
    try {
      execSync(`git checkout -- .`, { cwd: WEAVE_ROOT, encoding: "utf-8" });
      return true;
    } catch {
      return false;
    }
  }
}

/**
 * Run weave's type check. Returns true if it passes.
 */
export function typeCheck(): { ok: boolean; output: string } {
  try {
    const output = execSync("npm run typecheck 2>&1", {
      cwd: WEAVE_ROOT,
      encoding: "utf-8",
      timeout: 60_000,
    });
    return { ok: true, output };
  } catch (err: any) {
    return { ok: false, output: err.stdout ?? err.message ?? String(err) };
  }
}

/**
 * Run weave's tests. Returns true if they pass.
 */
export function runTests(): { ok: boolean; output: string } {
  try {
    const output = execSync("npm test 2>&1", {
      cwd: WEAVE_ROOT,
      encoding: "utf-8",
      timeout: 120_000,
    });
    return { ok: true, output };
  } catch (err: any) {
    return { ok: false, output: err.stdout ?? err.message ?? String(err) };
  }
}

// ── Preflight ────────────────────────────────────────────────────────────────

export interface PreflightResult {
  ok: boolean;
  cwd: string;
  weaveRoot: string;
  weaveRootExists: boolean;
  gitAvailable: boolean;
  gitStatus: string;
  targetFilesExist: boolean;
  errors: string[];
}

/**
 * Run preflight checks before self-maintenance tasks.
 * Gates on repo state: WEAVE_ROOT present, git available. Target file
 * existence is reported as a flag, not a gate (write_file creates new files).
 */
export function preflight(targetFiles?: string[]): PreflightResult {
  const errors: string[] = [];
  const cwd = process.cwd();
  const weaveRootExists = existsSync(WEAVE_ROOT);

  if (!weaveRootExists) {
    errors.push(`WEAVE_ROOT does not exist: ${WEAVE_ROOT}`);
  }

  // Check git availability
  let gitAvailable = false;
  let gitStatus = "";
  try {
    gitStatus = execSync("git status --short", {
      cwd: WEAVE_ROOT,
      encoding: "utf-8",
      timeout: 5_000,
    });
    gitAvailable = true;
  } catch {
    gitStatus = "git not available or not a git repo";
  }

  // Check target files. existence is informational, not a gate: write_file
  // legitimately creates new files, and edit_file reports a clear error
  // itself when the file is missing. preflight gates on repo state, not
  // on whether the target already exists.
  let targetFilesExist = true;
  if (targetFiles && targetFiles.length > 0) {
    for (const file of targetFiles) {
      const fullPath = resolve(WEAVE_ROOT, file);
      if (!existsSync(fullPath)) {
        targetFilesExist = false;
      }
    }
  }

  return {
    ok: errors.length === 0,
    cwd,
    weaveRoot: WEAVE_ROOT,
    weaveRootExists,
    gitAvailable,
    gitStatus: gitStatus.trim(),
    targetFilesExist,
    errors,
  };
}
