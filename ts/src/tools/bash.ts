import { execSync } from "child_process";
import type { Tool, ToolResult } from "../core/types.js";

export function bashTool(cwd: string): Tool {
  return {
    name: "bash",
    description:
      "Execute a shell command and return its output. Runs in the working directory.",
    parameters: {
      type: "object",
      properties: {
        command: {
          type: "string",
          description: "The shell command to execute",
        },
        timeout: {
          type: "number",
          description: "Timeout in seconds (default: 120)",
        },
      },
      required: ["command"],
    },
    safety: {
      side_effect: "shell",
      permission: "prompt",
      reason: "Running shell commands can modify the system",
    },
    run(args): ToolResult {
      const command = args.command as string;
      const timeout = ((args.timeout as number) || 120) * 1000;

      try {
        const output = execSync(command, {
          cwd,
          encoding: "utf-8",
          timeout,
          maxBuffer: 1024 * 1024 * 5, // 5MB
          stdio: ["pipe", "pipe", "pipe"],
        });
        return { status: "ok", output: output.slice(0, 50000), meta: { exit_code: "0" } };
      } catch (err: any) {
        const stdout = err.stdout ? String(err.stdout) : "";
        const stderr = err.stderr ? String(err.stderr) : "";
        const output = [stdout, stderr].filter(Boolean).join("\n");
        const exitCode = err.status ?? err.code ?? "unknown";
        return {
          status: "error",
          output: output.slice(0, 50000) || `Command failed with exit code ${exitCode}`,
          meta: { exit_code: String(exitCode), signal: err.signal ?? "" },
        };
      }
    },
  };
}
