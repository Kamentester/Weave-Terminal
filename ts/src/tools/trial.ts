/** Record one guided execution of an approved behavioural contract. */

import { randomUUID } from "crypto";
import { appendFileSync } from "fs";
import { join } from "path";
import { readStatus, skillDir, transition } from "../core/skill_lifecycle.js";
import type { Tool, ToolResult } from "../core/types.js";

const HISTORY_FILE = "history.jsonl";
const MAX_RESULT_BYTES = 20_000;

export function trialTool(cwd: string): Tool {
  return {
    name: "trial",
    description:
      "Record the result of performing an approved skill once under user guidance, then pause for success or correction.",
    parameters: {
      type: "object",
      required: ["name", "result"],
      properties: {
        name: { type: "string", description: "Approved skill being trialled." },
        result: { type: "string", description: "The user-visible result of the guided execution." },
        guidance: { type: "string", description: "Concise user guidance applied during this trial." },
      },
    },
    safety: { side_effect: "write", permission: "prompt", reason: "records guided skill evidence" },
    run: (args) => {
      const name = String(args.name ?? "").trim();
      const result = String(args.result ?? "").trim();
      const guidance = String(args.guidance ?? "").trim();
      if (!name) return err("name is required");
      if (!result) return err("result is required");
      if (Buffer.byteLength(result, "utf-8") > MAX_RESULT_BYTES) return err("result exceeds 20KB");

      const status = readStatus(cwd, name);
      if (!status) return err(`skill "${name}" not found`);
      if (status.state !== "approved") {
        return err(`skill "${name}" is in "${status.state}" state, must be "approved"`);
      }

      const trial = {
        id: `trial:${randomUUID()}`,
        result,
        guidance,
        created: new Date().toISOString(),
      };
      transition(cwd, name, "approved", "trialling", { trial });
      const dir = skillDir(cwd, name, status.scope);
      appendFileSync(join(dir, HISTORY_FILE), `${JSON.stringify({
        type: "guided-trial",
        success: true,
        trialId: trial.id,
        guidance,
        timestamp: trial.created,
      })}\n`, "utf-8");

      return {
        status: "ok",
        output: `${result}\n\nDid this behave as intended? Corrections will revise the contract and run another guided trial.`,
        await_user: true,
      };
    },
  };
}

function err(message: string): ToolResult {
  return { status: "error", output: `trial: ${message}` };
}
