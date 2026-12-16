/**
 * Shell hooks — run external scripts at lifecycle points.
 *
 * Like Zero's shell hooks but with Hermes-style event coverage.
 * Configured via config or programmatically.
 *
 * Config format (weave.config.json):
 *   "hooks": {
 *     "enabled": true,
 *     "scripts": [
 *       {
 *         "id": "block-rm-rf",
 *         "event": "pre_tool_call",
 *         "matcher": "bash",
 *         "command": "./hooks/block-rm-rf.sh",
 *         "timeout": 10
 *       }
 *     ]
 *   }
 *
 * The hook script receives JSON on stdin and exits 0 to allow,
 * non-zero to block (for pre_tool_call). For transform hooks,
 * stdout replaces the result. For observer hooks, exit code is
 * ignored.
 */

import { execFile } from "child_process";
import { existsSync } from "fs";
import type { HookEvent } from "./types.js";
import type { HookRegistry } from "./registry.js";

export interface ShellHookConfig {
  id: string;
  event: HookEvent;
  matcher?: string;
  command: string;
  args?: string[];
  timeout?: number; // seconds, default 10
}

export interface ShellHooksConfig {
  enabled: boolean;
  scripts: ShellHookConfig[];
}

// Events where a non-zero exit blocks the action
const BLOCKING_EVENTS = new Set<HookEvent>(["pre_tool_call"]);

// Events where stdout replaces the result
const TRANSFORM_EVENTS = new Set<HookEvent>(["transform_tool_result", "transform_llm_output"]);

/**
 * Load shell hooks from config and register them on the HookRegistry.
 */
export function loadShellHooks(
  config: ShellHooksConfig | undefined,
  registry: HookRegistry
): void {
  if (!config?.enabled || !config.scripts?.length) return;

  for (const script of config.scripts) {
    if (!existsSync(script.command)) {
      console.error(`Shell hook ${script.id}: command not found: ${script.command}`);
      continue;
    }

    const callback = createShellCallback(script);

    // Map shell hook events to hook registry events
    // Shell hooks use the same event names
    registry.on(script.event, callback as any, {
      id: `shell:${script.id}`,
      priority: 50, // Shell hooks run after plugin hooks (priority 100)
      description: `Shell: ${script.command}`,
    });
  }
}

function createShellCallback(script: ShellHookConfig) {
  return async (args: Record<string, unknown>): Promise<any> => {
    const timeout = (script.timeout ?? 10) * 1000;

    // Check matcher
    if (script.matcher && script.matcher !== "*") {
      const toolName = (args as any).tool_name ?? (args as any).toolName;
      if (toolName && !matchesMatcher(script.matcher, toolName)) {
        return; // no match, skip
      }
    }

    try {
      const result = await runScript(script.command, script.args ?? [], args, timeout);

      if (BLOCKING_EVENTS.has(script.event)) {
        if (result.exitCode !== 0) {
          const reason = result.stderr || result.stdout || "hook blocked";
          return { action: "block", message: reason };
        }
        return; // exit 0 = allow
      }

      if (TRANSFORM_EVENTS.has(script.event)) {
        if (result.exitCode === 0 && result.stdout.trim()) {
          return result.stdout.trim();
        }
        return; // no transform
      }

      // Observer events — fire and forget
      return;
    } catch (err) {
      console.error(`Shell hook ${script.id} failed:`, err);
      return;
    }
  };
}

function runScript(
  command: string,
  args: string[],
  payload: unknown,
  timeout: number
): Promise<{ exitCode: number; stdout: string; stderr: string }> {
  return new Promise((resolve) => {
    const child = execFile(
      command,
      args,
      { timeout, maxBuffer: 1024 * 1024 },
      (error, stdout, stderr) => {
        resolve({
          exitCode: typeof error?.code === "number" ? error.code : (error ? 1 : 0),
          stdout: String(stdout),
          stderr: String(stderr),
        });
      }
    );

    // Send payload as JSON on stdin
    if (child.stdin) {
      child.stdin.write(JSON.stringify(payload));
      child.stdin.end();
    }
  });
}

function matchesMatcher(pattern: string, name: string): boolean {
  if (pattern === "*") return true;
  if (!pattern.includes("*")) return pattern === name;

  // Simple glob: prefix*, *suffix, *contains*
  const segments = pattern.split("*");
  let cursor = 0;

  if (!pattern.startsWith("*")) {
    const first = segments.shift()!;
    if (!name.startsWith(first)) return false;
    cursor = first.length;
  }

  if (!pattern.endsWith("*")) {
    const last = segments.pop()!;
    if (!name.endsWith(last)) return false;
  }

  for (const seg of segments) {
    if (!seg) continue;
    const idx = name.indexOf(seg, cursor);
    if (idx < 0) return false;
    cursor = idx + seg.length;
  }

  return true;
}
