import { readFileSync, writeFileSync } from "fs";
import type { Tool, ToolResult } from "../core/types.js";

export function editFileTool(cwd: string): Tool {
  return {
    name: "edit_file",
    description:
      "Edit a file by replacing an exact string match. The old_string must match exactly (including whitespace).",
    parameters: {
      type: "object",
      properties: {
        file_path: {
          type: "string",
          description: "Absolute path to the file to edit",
        },
        old_string: {
          type: "string",
          description: "The exact text to find and replace",
        },
        new_string: {
          type: "string",
          description: "The replacement text",
        },
      },
      required: ["file_path", "old_string", "new_string"],
    },
    safety: {
      side_effect: "write",
      permission: "prompt",
      reason: "Editing files modifies the filesystem",
    },
    run(args): ToolResult {
      if (!args.file_path || typeof args.file_path !== "string") {
        return { status: "error", output: "Error: file_path is required (must be a string)." };
      }
      if (typeof args.old_string !== "string" || args.old_string.length === 0) {
        return { status: "error", output: "Error: old_string is required and must be a non-empty string." };
      }
      if (typeof args.new_string !== "string") {
        return { status: "error", output: "Error: new_string is required (must be a string)." };
      }
      const filePath = args.file_path as string;
      const oldString = args.old_string;
      const newString = args.new_string;

      try {
        const content = readFileSync(filePath, "utf-8");

        if (!content.includes(oldString)) {
          const preview = oldString.slice(0, 120).replace(/\n/g, "\\n");
          return {
            status: "error",
            output: `old_string not found in ${filePath}. The old_string must match exactly, including whitespace and indentation. Read the file first to get the exact text. Searched for (first 120 chars): "${preview}"`,
          };
        }

        const count = content.split(oldString).length - 1;
        if (count > 1) {
          return {
            status: "error",
            output: `Found ${count} matches for old_string. Provide more surrounding context to make it unique.`,
          };
        }

        const updated = content.replace(oldString, newString);
        writeFileSync(filePath, updated, "utf-8");

        return {
          status: "ok",
          output: `File edited: ${filePath}`,
          changed_files: [filePath],
        };
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        return { status: "error", output: `Error editing file: ${msg}` };
      }
    },
  };
}
