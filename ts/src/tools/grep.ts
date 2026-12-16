import { readFileSync } from "fs";
import { existsSync, readdirSync, statSync } from "fs";
import { join, relative } from "path";
import { expandBraces } from "./minimatch.js";
import type { Tool, ToolResult } from "../core/types.js";

/** Directories that are always excluded from search results. */
const EXCLUDED_DIRS = new Set([
  "node_modules", ".git", ".bun", "dist", "caches", "backups",
]);

/** Convert a simple glob pattern (e.g. *.ts, *.test.js) to a RegExp. */
function globToRegex(glob: string): RegExp {
  const escaped = glob
    .replace(/[.+^${}()|[\]\\]/g, "\\$&") // escape regex specials except * and ?
    .replace(/\*\*/g, "__DOUBLESTAR__")
    .replace(/\*/g, ".*")
    .replace(/\?/g, ".")
    .replace(/__DOUBLESTAR__/g, ".*");
  return new RegExp(`^${escaped}$`);
}

function walkDir(dir: string, pattern?: string): string[] {
  const results: string[] = [];
  // Include patterns support brace expansion: *.{md,ts} means *.md or *.ts.
  const res = pattern ? expandBraces(pattern).map(globToRegex) : undefined;
  try {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const full = join(dir, entry.name);
      if (entry.isDirectory()) {
        if (EXCLUDED_DIRS.has(entry.name)) continue;
        results.push(...walkDir(full, pattern));
      } else {
        if (res && !res.some((re) => re.test(entry.name))) continue;
        results.push(full);
      }
    }
  } catch {}
  return results;
}

export function grepTool(cwd: string): Tool {
  return {
    name: "grep",
    description:
      "Search file contents using a regex pattern. Returns matching files and line numbers.",
    parameters: {
      type: "object",
      properties: {
        pattern: {
          type: "string",
          description: "Regex pattern to search for",
        },
        path: {
          type: "string",
          description: "Directory to search in (defaults to working directory)",
        },
        include: {
          type: "string",
          description: "File pattern to include (e.g. '*.ts')",
        },
      },
      required: ["pattern"],
    },
    safety: {
      side_effect: "read",
      permission: "allow",
      reason: "Searching files is always safe",
    },
    run(args): ToolResult {
      let pattern: RegExp;
      try {
        pattern = new RegExp(args.pattern as string, "i");
      } catch {
        // The raw engine message ("Invalid regular expression") tells the
        // model nothing it can act on. Say what this tool actually uses.
        return {
          status: "error",
          output:
            "Invalid pattern: grep uses JavaScript regular expressions. " +
            "Inline flags like (?i) are not supported \u2014 the search is already case-insensitive. " +
            "Use standard JS syntax such as goal|plan|roadmap.",
        };
      }
      const searchDir = (args.path as string) || cwd;
      const include = args.include as string | undefined;
      const MAX_MATCHES = 200;
      const MAX_FILES = 500;
      let truncatedWarning = "";

      try {
        const matches: string[] = [];
        let totalMatches = 0;

        const searchFile = (file: string): void => {
          try {
            const content = readFileSync(file, "utf-8");
            const lines = content.split("\n");
            for (let i = 0; i < lines.length; i++) {
              if (pattern.test(lines[i])) {
                totalMatches++;
                if (matches.length < MAX_MATCHES) {
                  const rel = relative(cwd, file);
                  matches.push(`${rel}:${i + 1}`);
                }
              }
            }
          } catch {
            // binary file or permission denied
          }
        };

        if (!existsSync(searchDir)) {
          return { status: "error", output: `Path not found: ${searchDir}` };
        }

        if (statSync(searchDir).isFile()) {
          // The model pointed at a single file: search it, not the nothing
          // walkDir finds when given a file.
          searchFile(searchDir);
        } else {
          const files = walkDir(searchDir, include);
          const searched = files.slice(0, MAX_FILES);
          for (const file of searched) {
            searchFile(file);
            if (totalMatches > MAX_MATCHES) break;
          }
          if (files.length > MAX_FILES) {
            truncatedWarning = `\n\nWarning: only the first ${MAX_FILES} of ${files.length} files were searched — results may be incomplete. Narrow with the path or include parameter.`;
          }
        }

        if (matches.length === 0) {
          return { status: "ok", output: "No matches found." + truncatedWarning };
        }

        const output = matches.join("\n") + truncatedWarning;
        if (totalMatches > MAX_MATCHES) {
          return {
            status: "ok",
            output: output + `\n\n... ${totalMatches - MAX_MATCHES} more matches omitted (showing ${MAX_MATCHES} of ${totalMatches})`,
          };
        }
        return { status: "ok", output };
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        return { status: "error", output: `Grep error: ${msg}` };
      }
    },
  };
}
