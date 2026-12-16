/**
 * RTK integration hook — rewrites bash commands to `rtk <cmd>` for
 * 60-90% token savings on common dev commands.
 *
 * RTK (https://github.com/rtk-ai/rtk) is a Rust CLI proxy that
 * compresses command output before it reaches the LLM.
 *
 * This hook:
 * 1. Checks if `rtk` is installed
 * 2. Intercepts `bash` tool calls
 * 3. Uses `rtk rewrite <cmd>` to get the optimized version
 * 4. If rewrite succeeds, runs the rtk version instead
 * 5. If rtk isn't installed, falls back to basic compression
 *
 * Usage:
 *   import { registerRtkHook } from "./hooks/rtk.js";
 *   registerRtkHook(hooks);
 */

import { execFileSync } from "child_process";
import type { HookRegistry } from "./registry.js";
import type { PreToolCallArgs, TransformToolResultArgs } from "./types.js";

// Cache: is rtk available? Checked once at startup.
let rtkAvailable: boolean | null = null;

function isRtkAvailable(): boolean {
  if (rtkAvailable !== null) return rtkAvailable;
  try {
    execFileSync("rtk", ["--version"], { timeout: 3000, stdio: "pipe" });
    rtkAvailable = true;
  } catch {
    rtkAvailable = false;
  }
  return rtkAvailable;
}

/**
 * Try to rewrite a command through rtk rewrite.
 * Returns the rewritten command or null if rtk doesn't support it.
 */
function rtkRewrite(command: string): string | null {
  try {
    // rtk rewrite exits 3 when rewritten, 1 when not supported.
    // execFileSync throws on non-zero, so we catch and read stdout from error.
    execFileSync("rtk", ["rewrite", ...command.split(/\s+/)], {
      timeout: 3000,
      stdio: ["pipe", "pipe", "pipe"],
      encoding: "utf-8",
    });
    // If it exits 0 (unlikely for rewrite), the output is in stdout
    return null;
  } catch (err: any) {
    // stdout is captured even on non-zero exit
    const stdout = String(err.stdout ?? "").trim();
    if (stdout && stdout !== command && stdout.startsWith("rtk ")) {
      return stdout;
    }
    return null;
  }
}

// ─── Basic compression fallback (when rtk isn't installed) ───────────────────

const COMPRESS_PATTERNS: Array<{
  match: RegExp;
  compress: (output: string, match: RegExpMatchArray) => string;
}> = [
  // git status: keep only the changed files
  {
    match: /^git\s+status$/i,
    compress: (output) => {
      const lines = output.split("\n");
      const changes = lines.filter(
        (l) =>
          l.startsWith("modified:") ||
          l.startsWith("new file:") ||
          l.startsWith("deleted:") ||
          l.startsWith("renamed:") ||
          l.startsWith("Untracked:")
      );
      if (changes.length === 0) {
        // Clean status
        const branch = lines.find((l) => l.startsWith("On branch"));
        return branch ?? "nothing to commit, working tree clean";
      }
      return `Changes:\n${changes.join("\n")}`;
    },
  },
  // git diff: condense
  {
    match: /^git\s+diff/i,
    compress: (output) => {
      if (!output.trim()) return "no changes";
      const files = new Set<string>();
      let additions = 0;
      let deletions = 0;
      for (const line of output.split("\n")) {
        if (line.startsWith("diff --git")) {
          const parts = line.split(" b/");
          if (parts.length > 1) files.add(parts[parts.length - 1]);
        }
        if (line.startsWith("+") && !line.startsWith("+++")) additions++;
        if (line.startsWith("-") && !line.startsWith("---")) deletions++;
      }
      return `Files: ${[...files].join(", ")} | +${additions} -${deletions}`;
    },
  },
  // git log: one-line format
  {
    match: /^git\s+log\b/i,
    compress: (output) => {
      const lines = output.split("\n").filter(Boolean);
      if (lines.length <= 5) return output;
      return lines.slice(0, 10).join("\n") + `\n... (${lines.length - 10} more)`;
    },
  },
  // ls: strip details, keep names
  {
    match: /^ls\b/i,
    compress: (output) => {
      const lines = output.split("\n").filter(Boolean);
      const names = lines.map((l) => {
        const parts = l.split(/\s+/);
        return parts[parts.length - 1];
      });
      return names.join("\n");
    },
  },
  // find: compact
  {
    match: /^find\b/i,
    compress: (output) => {
      const lines = output.split("\n").filter(Boolean);
      if (lines.length <= 20) return output;
      return lines.slice(0, 20).join("\n") + `\n... (${lines.length} total)`;
    },
  },
];

function basicCompress(command: string, output: string): string | null {
  for (const { match, compress } of COMPRESS_PATTERNS) {
    const m = command.match(match);
    if (m) {
      const compressed = compress(output, m);
      if (compressed.length < output.length) {
        return compressed;
      }
    }
  }

  // Generic: truncate huge outputs
  if (output.length > 50_000) {
    const head = output.slice(0, 35_000);
    const tail = output.slice(-5_000);
    return `${head}\n\n[truncated: ${output.length} chars, showing first 35k + last 5k]\n\n${tail}`;
  }

  return null;
}

// ─── Hook registration ───────────────────────────────────────────────────────

export interface RtkHookOptions {
  /** Enable basic compression fallback when rtk is not installed. Default: true */
  fallback?: boolean;
  /** Priority for pre_tool_call hook. Default: 10 (runs early) */
  priority?: number;
}

/**
 * Register RTK integration hooks on a HookRegistry.
 *
 * - pre_tool_call: rewrites bash commands to rtk equivalents
 * - transform_tool_result: basic compression fallback when rtk isn't available
 */
export function registerRtkHook(
  hooks: HookRegistry,
  options: RtkHookOptions = {}
): void {
  const { fallback = true, priority = 10 } = options;

  // ─── pre_tool_call: rewrite bash commands ──────────────────────────────
  hooks.on(
    "pre_tool_call",
    (args: PreToolCallArgs) => {
      if (args.tool_name !== "bash") return;

      const command = String(args.args.command ?? "");
      if (!command) return;

      if (isRtkAvailable()) {
        const rewritten = rtkRewrite(command);
        if (rewritten) {
          // Replace the command in args — the tool will run the rtk version
          args.args.command = rewritten;
          // Return void (don't block) — we just mutated the args
        }
      }
    },
    { id: "rtk:rewrite", priority, description: "RTK command rewriting" }
  );

  // ─── transform_tool_result: basic compression fallback ─────────────────
  if (fallback) {
    hooks.on(
      "transform_tool_result",
      (args: TransformToolResultArgs) => {
        if (args.tool_name !== "bash") return;
        if (isRtkAvailable()) return; // rtk already compressed it

        const command = String(args.arguments.command ?? "");
        return basicCompress(command, args.result) ?? undefined;
      },
      {
        id: "rtk:fallback-compress",
        priority: priority + 1,
        description: "Basic compression when RTK is not installed",
      }
    );
  }
}
