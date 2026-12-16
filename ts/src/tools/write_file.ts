import { writeFileSync, mkdirSync, existsSync } from "fs";
import { dirname } from "path";
import type { Tool, ToolResult } from "../core/types.js";

export function writeFileTool(cwd: string): Tool {
  return {
    name: "write_file",
    description:
      "Write content to a file. Creates parent directories if needed. Overwrites existing files.",
    parameters: {
      type: "object",
      properties: {
        file_path: {
          type: "string",
          description: "Absolute path to the file to write",
        },
        content: {
          type: "string",
          description: "The full content to write to the file",
        },
      },
      required: ["file_path", "content"],
    },
    safety: {
      side_effect: "write",
      permission: "prompt",
      reason: "Writing files modifies the filesystem",
    },
    run(args): ToolResult {
      if (!args.file_path || typeof args.file_path !== "string") {
        return { status: "error", output: "Error: file_path is required (must be a string)." };
      }
      if (typeof args.content !== "string") {
        return { status: "error", output: "Error: content is required (must be a string)." };
      }
      const filePath = args.file_path;
      const content = args.content;

      try {
        mkdirSync(dirname(filePath), { recursive: true });
        writeFileSync(filePath, content, "utf-8");
        return {
          status: "ok",
          output: `File written: ${filePath}`,
          changed_files: [filePath],
        };
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        return { status: "error", output: `Error writing file: ${msg}` };
      }
    },
  };
}
