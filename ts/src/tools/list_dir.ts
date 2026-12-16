import { readdirSync, statSync } from "fs";
import { join, relative } from "path";
import type { Tool, ToolResult } from "../core/types.js";

export function listDirTool(cwd: string): Tool {
  return {
    name: "list_dir",
    description: "List files and directories at a given path.",
    parameters: {
      type: "object",
      properties: {
        dir_path: {
          type: "string",
          description: "Absolute path to the directory to list",
        },
      },
      required: ["dir_path"],
    },
    safety: {
      side_effect: "read",
      permission: "allow",
      reason: "Listing directories is always safe",
    },
    run(args): ToolResult {
      const dirPath = args.dir_path as string;

      try {
        const entries = readdirSync(dirPath, { withFileTypes: true });
        const listing = entries
          .map((e) => {
            const rel = relative(cwd, join(dirPath, e.name));
            return e.isDirectory() ? `${rel}/` : rel;
          })
          .join("\n");
        return { status: "ok", output: listing || "(empty directory)" };
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        return { status: "error", output: `Error listing directory: ${msg}` };
      }
    },
  };
}
