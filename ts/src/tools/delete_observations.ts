import { existsSync, readFileSync, writeFileSync, copyFileSync, mkdirSync } from "fs";
import { join } from "path";
import { appendLog } from "../core/memory.js";
import type { Tool, ToolResult } from "../core/types.js";

/**
 * Scoped deletion of observation records — the protocol the audit found
 * missing.
 *
 * The model composes the scope; this tool enforces the rest. Every deletion
 * takes a backup first, reports before/after counts, and writes an audit
 * entry to memory/log.md. Deletable data never routes through bash again.
 *
 * There is no unscoped deletion: an empty scope is an error, not an
 * implied delete-all. The scope is always explicit — type, pattern prefix,
 * or both.
 */
export function deleteObservationsTool(cwd: string): Tool {
  return {
    name: "delete_observations",
    description:
      "Delete observation records by scope (type and/or pattern prefix). " +
      "Backs up the ledger first, reports counts, and records the deletion in the memory log. " +
      "A scope is always required.",
    parameters: {
      type: "object",
      properties: {
        type: {
          type: "string",
          enum: ["correction", "failure", "success", "decision", "preference", "trace"],
          description: "Delete only observations of this type",
        },
        pattern: {
          type: "string",
          description: "Delete only observations whose pattern_key starts with this prefix",
        },
      },
      required: [],
    },
    safety: {
      side_effect: "write",
      permission: "prompt",
      reason: "Destructive but scoped, backed up, and logged; requires explicit approval",
    },
    run(args): ToolResult {
      const type = args.type as string | undefined;
      const pattern = args.pattern as string | undefined;

      if (!type && !pattern) {
        return {
          status: "error",
          output: "Deletion requires a scope: give a type and/or a pattern prefix. There is no delete-all.",
        };
      }

      const ledgerPath = join(cwd, ".weave", "observations.jsonl");
      if (!existsSync(ledgerPath)) {
        return { status: "error", output: "No observations ledger found." };
      }

      const raw = readFileSync(ledgerPath, "utf-8");
      const lines = raw.split("\n").filter(Boolean);

      // Backup first, before any mutation.
      const backupName = `observations-deletion-${new Date().toISOString().replace(/[:.]/g, "-")}.jsonl`;
      copyFileSync(ledgerPath, join(cwd, ".weave", backupName));

      const kept: string[] = [];
      let deleted = 0;
      for (const line of lines) {
        let matches = false;
        try {
          const obs = JSON.parse(line) as Record<string, unknown>;
          const typeOk = !type || obs.type === type;
          const patternOk = !pattern || (typeof obs.pattern_key === "string" && obs.pattern_key.startsWith(pattern));
          matches = typeOk && patternOk;
        } catch {
          matches = false; // an unreadable line is never deleted by scope
        }
        if (matches) deleted += 1;
        else kept.push(line);
      }

      writeFileSync(ledgerPath, kept.length > 0 ? kept.join("\n") + "\n" : "");
      mkdirSync(join(cwd, ".weave", "memory"), { recursive: true });
      appendLog(cwd, `deletion:removed ${deleted} observation(s) [${type ?? "any"} / ${pattern ?? "any"}]; backup ${backupName}`, "observations.jsonl");

      return {
        status: "ok",
        output: `Deleted ${deleted} of ${lines.length} observation(s). ${lines.length - deleted} remain. Backup: .weave/${backupName}. Audit entry written to memory/log.md.`,
      };
    },
  };
}
