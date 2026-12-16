import { readdirSync, existsSync } from "fs";
import { join, relative } from "path";
import { minimatch } from "./minimatch.js";
import type { Tool, ToolResult } from "../core/types.js";

/** Directories that are always excluded from search results. */
const EXCLUDED_DIRS = new Set([
  "node_modules", ".git", ".bun", "dist", "caches", "backups",
]);

function walkDir(dir: string): string[] {
  const results: string[] = [];
  try {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const full = join(dir, entry.name);
      if (entry.isDirectory()) {
        if (EXCLUDED_DIRS.has(entry.name)) continue;
        results.push(...walkDir(full));
      } else {
        results.push(full);
      }
    }
  } catch {
    // permission denied etc
  }
  return results;
}

export function globTool(cwd: string): Tool {
  return {
    name: "glob",
    description:
      "Find files matching a glob pattern (e.g. **/*.ts, src/**/*.test.js).",
    parameters: {
      type: "object",
      properties: {
        pattern: {
          type: "string",
          description: "Glob pattern to match files against",
        },
        path: {
          type: "string",
          description:
            "Directory to search in (defaults to working directory)",
        },
      },
      required: ["pattern"],
    },
    safety: {
      side_effect: "read",
      permission: "allow",
      reason: "Searching for files is always safe",
    },
    run(args): ToolResult {
      const pattern = args.pattern as string;
      const searchDir = (args.path as string) || cwd;
      const MAX_RESULTS = 200;

      if (!existsSync(searchDir)) {
        return { status: "error", output: `Path not found: ${searchDir}` };
      }

      // Warn if searching a non-project root (heuristic: no package.json, tsconfig, etc.)
      const isProjectRoot = (
        existsSync(join(searchDir, "package.json")) ||
        existsSync(join(searchDir, "tsconfig.json")) ||
        existsSync(join(searchDir, "Cargo.toml")) ||
        existsSync(join(searchDir, "go.mod"))
      );

      try {
        const allFiles = walkDir(searchDir);
        const matched = allFiles
          .filter((f) => minimatch(relative(searchDir, f), pattern));

        if (matched.length === 0) {
          return { status: "ok", output: "No files matched the pattern." };
        }

        const displayed = matched.slice(0, MAX_RESULTS);
        const lines = displayed.map((f) => relative(cwd, f));

        if (matched.length > MAX_RESULTS) {
          lines.push(`\n... ${matched.length - MAX_RESULTS} more results omitted (showing ${MAX_RESULTS} of ${matched.length})`);
        }

        // Add hint if searching from a non-project root
        if (!isProjectRoot && searchDir === cwd && matched.length > 50) {
          lines.unshift(`Searched from ${searchDir} (not a project root). Use the path parameter to narrow results.\n`);
        }

        return { status: "ok", output: lines.join("\n") };
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        return { status: "error", output: `Glob error: ${msg}` };
      }
    },
  };
}
