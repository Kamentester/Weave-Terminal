/** Persist the user's explicit success signal for a guided skill trial. */

import { appendFileSync } from "fs";
import { join } from "path";
import { readStatus, skillDir, transition } from "../core/skill_lifecycle.js";
import type { Tool, ToolResult } from "../core/types.js";

const HISTORY_FILE = "history.jsonl";

export function confirmTrialTool(cwd: string): Tool {
  return {
    name: "confirm_trial",
    description: "Confirm a guided trial only after the user explicitly says its behaviour succeeded.",
    parameters: {
      type: "object",
      required: ["name"],
      properties: {
        name: { type: "string", description: "Skill whose latest guided trial the user confirmed." },
      },
    },
    safety: { side_effect: "write", permission: "prompt", reason: "records explicit trial success" },
    run: (args) => {
      const name = String(args.name ?? "").trim();
      if (!name) return err("name is required");
      const status = readStatus(cwd, name);
      if (!status) return err(`skill "${name}" not found`);
      if (status.state !== "trialling" || !status.trial) {
        return err(`skill "${name}" has no guided trial awaiting user confirmation`);
      }
      try {
        const observed = transition(cwd, name, "trialling", "observed");
        appendFileSync(join(skillDir(cwd, name, observed.scope), HISTORY_FILE), `${JSON.stringify({
          type: "trial-confirmed-by-user",
          success: true,
          trialId: status.trial.id,
          timestamp: new Date().toISOString(),
        })}\n`, "utf-8");
        return { status: "ok", output: `Successful trial confirmed for "${name}".` };
      } catch (error) {
        return err(error instanceof Error ? error.message : String(error));
      }
    },
  };
}

function err(message: string): ToolResult {
  return { status: "error", output: `confirm_trial: ${message}` };
}
