import type { Tool, ToolResult } from "../core/types.js";
import {
  recordLearningCorrection,
  recordLearningFailure,
  recordLearningSuccess,
  recordLearningDecision,
  recordLearningPreference,
  findReductionCandidates,
  proposeLearning,
  applyLearning,
  type LearningProposal,
} from "../core/learning.js";

/**
 * record_learning tool. lets the model record typed observations to the
 * learning ledger without relying on spontaneous initiative.
 *
 * Small models follow explicit tool-use instructions better than they
 * self-initiate, so exposing capture as a tool (plus a prompt nudge) gives
 * them a concrete path to record user updates.
 */
export function recordLearningTool(cwd: string): Tool {
  return {
    name: "record_learning",
    description:
      "Record a learning observation: correction, preference, decision, failure, or success.",
    parameters: {
      type: "object",
      properties: {
        type: {
          type: "string",
          enum: ["correction", "preference", "decision", "failure", "success"],
          description: "The kind of observation to record",
        },
        summary: {
          type: "string",
          description: "Short, specific one-sentence summary of the observation",
        },
        evidence: {
          type: "string",
          description: "Optional supporting evidence or context for the observation",
        },
        skill: {
          type: "string",
          description:
            "Optional skill name this observation relates to (used for failures and successes)",
        },
        branch: {
          type: "string",
          description:
            "Optional memory branch for durable decisions (e.g. 'knowledge', 'doctrine')",
        },
      },
      required: ["type", "summary"],
    },
    safety: {
      side_effect: "write",
      permission: "allow",
      reason: "Appends a learning observation to the ledger; non-destructive",
    },
    run(args): ToolResult {
      const type = args.type as string;
      const summary = String(args.summary ?? "").trim();
      if (!summary) {
        return {
          status: "error",
          output: "record_learning requires a non-empty 'summary'",
        };
      }
      const evidence = args.evidence ? String(args.evidence) : undefined;
      const skill = args.skill ? String(args.skill) : undefined;
      const branch = args.branch ? String(args.branch) : undefined;

      let observationId: string;
      switch (type) {
        case "correction":
          observationId = recordLearningCorrection(cwd, summary, evidence);
          break;
        case "preference":
          observationId = recordLearningPreference(cwd, summary);
          break;
        case "decision":
          observationId = recordLearningDecision(cwd, summary, branch);
          break;
        case "failure":
          observationId = recordLearningFailure(cwd, summary, evidence, skill);
          break;
        case "success":
          observationId = recordLearningSuccess(cwd, summary, skill);
          break;
        default:
          return { status: "error", output: `Unknown observation type: "${type}"` };
      }

      const candidates = findReductionCandidates(cwd, summary).map(({ kind, ref }) => ({ kind, ref }));
      return {
        status: "ok",
        output: JSON.stringify({
          recorded: observationId,
          type,
          summary: summary.slice(0, 100),
          status: "provisional-evidence",
          reduction_candidates: candidates,
        }, null, 2),
      };
    },
  };
}
/** Three-way learning choice for small and mid-sized models. */
export function reduceLearningTool(cwd: string): Tool {
  return {
    name: "reduce_learning",
    description: "Choose one: revise an existing candidate, keep the observation as evidence, or create a new branch when no candidate fits.",
    parameters: {
      type: "object",
      properties: {
        observation_ids: { type: "array", items: { type: "string" } },
        choice: { type: "string", enum: ["revise-existing", "keep-evidence", "new-branch"] },
        target_kind: { type: "string", enum: ["profile", "skill", "memory"] },
        target: { type: "string", description: "Candidate ref returned by record_learning, or a new memory path" },
        summary: { type: "string" },
        replacement: { type: "string", description: "Required for revise-existing; optional branch content for new-branch" },
        incompatibility: { type: "string", description: "For new-branch when candidates exist: one concrete reason none can represent the observation" },
      },
      required: ["observation_ids", "choice", "target_kind", "target", "summary"],
    },
    safety: {
      side_effect: "write",
      permission: "prompt",
      reason: "Changes canonical learning state after an operator-approved three-way choice",
    },
    run(args): ToolResult {
      const observationIds = Array.isArray(args.observation_ids) ? args.observation_ids.map(String) : [];
      const draft: Omit<LearningProposal, "observationIds"> = {
        choice: String(args.choice) as LearningProposal["choice"],
        targetKind: String(args.target_kind) as LearningProposal["targetKind"],
        target: String(args.target),
        summary: String(args.summary),
        replacement: args.replacement ? String(args.replacement) : undefined,
        incompatibility: args.incompatibility ? String(args.incompatibility) : undefined,
        requiresApproval: true,
      };
      try {
        const proposal = proposeLearning(cwd, observationIds, draft);
        if (!proposal) return { status: "error", output: "No proposal: observation IDs were not found" };
        applyLearning(cwd, proposal, "explicit");
        return { status: "ok", output: `Applied ${proposal.choice} to ${proposal.targetKind}:${proposal.target}` };
      } catch (error) {
        return { status: "error", output: error instanceof Error ? error.message : String(error) };
      }
    },
  };
}
