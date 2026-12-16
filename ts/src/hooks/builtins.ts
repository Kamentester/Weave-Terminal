/**
 * Built-in hooks that ship with weave.
 *
 * These demonstrate the hook system and provide sensible defaults.
 * All built-in hooks use high priority numbers (500+) so user hooks
 * (priority 100) and plugin hooks (priority 50) run first.
 */

import type { HookRegistry } from "./registry.js";
import type {
  PreToolCallArgs,
  PostToolCallArgs,
  TransformToolResultArgs,
  PreVerifyArgs,
  PreLlmCallArgs,
  OnSessionEndArgs,
} from "./types.js";
import { registerRtkHook } from "./rtk.js";
import { registerContextMode } from "./context_mode.js";
import { existsSync, readFileSync, readdirSync } from "fs";
import { join, basename } from "path";
import { recordLearningFailure, recordLearningCorrection, recordLearningPreference, recordLearningDecision } from "../core/learning.js";
import { detectSignals } from "../core/signal_capture.js";
import { lintMemory } from "../core/memory_lint.js";
import { recordObservation } from "../core/observations.js";

/** Block dangerous shell commands — comprehensive dangerous-command patterns */
function blockDangerousCommands(): {
  event: "pre_tool_call";
  callback: (args: PreToolCallArgs) => { action: "block"; message: string } | void;
  id: string;
  priority: number;
  description: string;
} {
  // Absolute destructive patterns — always block
  const ABSOLUTE_PATTERNS = [
    /rm\s+-rf\s+\//i,           // rm -rf / (any root deletion)
    /rm\s+-rf\s+~\//i,          // rm -rf ~/ (home deletion)
    /mkfs/i,                     // format disk
    /dd\s+if=.*of=\/dev\//i,    // dd to device
    />\s+\/dev\//i,              // redirect to device
    /chmod\s+777\s+\//i,        // chmod 777 on root
    /chown\s+.*\s+\//i,         // chown on root
    /shutdown/i,
    /reboot/i,
    /halt/i,
    /kill\s+-9\s+1\b/i,         // kill init (PID 1)
    /mv\s+\/\*/i,               // mv /* (move root contents)
    /:\(\)\s*\{/,               // fork bomb
  ];

  // Write verbs that can modify/delete files
  const WRITE_VERBS = /\b(rm|mv|cp|truncate|tee|sed\s+-i|perl\s+-pi|find\s+.*-delete|chmod|chown)\b/;

  // Protected paths — never modify these
  const PROTECTED_PATHS = [
    /^\/(bin|sbin|usr|etc|var|sys|proc|dev|boot|lib|lib64)\b/i,
    /^\/Users\/[^/]+\/\.(ssh|gnupg|config|local|Trash)\b/i,
  ];

  return {
    id: "builtin:block-dangerous",
    event: "pre_tool_call",
    priority: 500,
    description: "Block obviously dangerous shell commands",
    callback: (args) => {
      if (args.tool_name !== "bash") return;
      const cmd = String(args.args.command ?? "");

      // Check absolute patterns
      for (const pattern of ABSOLUTE_PATTERNS) {
        if (pattern.test(cmd)) {
          return {
            action: "block",
            message: `Blocked: command matches dangerous pattern (${pattern})`,
          };
        }
      }

      // Split compound commands and check each segment
      const segments = cmd.split(/&&|\|\||;|\||\n/).map(s => s.trim()).filter(Boolean);
      for (const segment of segments) {
        // Check if segment contains write verb
        if (WRITE_VERBS.test(segment)) {
          // Check if targeting protected paths
          for (const pathPattern of PROTECTED_PATHS) {
            if (pathPattern.test(segment)) {
              return {
                action: "block",
                message: `Blocked: command targets protected path (${pathPattern})`,
              };
            }
          }
        }
      }
    },
  };
}

/** Log all tool calls for debugging */
function logToolCalls(): {
  event: "post_tool_call";
  callback: (args: PostToolCallArgs) => void;
  id: string;
  priority: number;
  description: string;
} {
  return {
    id: "builtin:log-tools",
    event: "post_tool_call",
    priority: 900,
    description: "Log tool calls to stderr for debugging",
    callback: (args) => {
      if (process.env.WEAVE_DEBUG) {
        console.error(
          `[hook] ${args.tool_name}(${JSON.stringify(args.args).slice(0, 100)}) → ${args.result.slice(0, 100)} (${args.duration_ms}ms)`
        );
      }
    },
  };
}

/**
 * Prose drift backstop — cleans AI slop from LLM output.
 * Mechanical cleanup, not style enforcement.
 * Protects code blocks by default — only cleans prose text.
 */
function proseDriftBackstop(): {
  event: "transform_llm_output";
  callback: (args: { response: string; session_id: string; model: string }) => string | void;
  id: string;
  priority: number;
  description: string;
} {
  // Slop phrases to strip from sentence starts
  const SLOP_PHRASES = [
    /^(Want me to|Shall I|Would you like me to|Feel free to|Let me know if|Happy to|I could also|Need me to|Don't hesitate to|I'd be happy to|Absolutely!|Sure!|Great!|Perfect!|Certainly!|Of course!|No problem!|You got it!)[.!]?\s*/gim,
    /^(Now,|Next,|Moving on,|Additionally,|Furthermore,|Moreover,|In addition,|Also,)\s*/gim,
    /^(Let's dive in|Let's get started|Let me walk you through|Here's the thing|The key insight is)\s*/gi,
  ];

  // Banned vocabulary
  const BANNED_WORDS = /\b(delve|tapestry|landscape|testament|pivotal|crucial|seamless|robust|comprehensive|synergy|leverage|utilize|facilitate|holistic|paradigm|ecosystem|nuanced|multifaceted|unprecedented|transformative|innovative|groundbreaking)\b/gi;

  return {
    id: "builtin:prose-drift",
    event: "transform_llm_output",
    priority: 700,
    description: "Strip AI slop phrases and banned vocabulary (protects code blocks)",
    callback: (args) => {
      let text = args.response;
      let changed = false;

      // Protect code blocks: extract them, clean prose, restore
      const codeBlocks: string[] = [];
      // Fenced code blocks (```...```)
      text = text.replace(/```[\s\S]*?```/g, (match) => {
        codeBlocks.push(match);
        return `\x00CODEBLOCK_${codeBlocks.length - 1}\x00`;
      });
      // Inline code (`...`)
      text = text.replace(/`[^`\n]+`/g, (match) => {
        codeBlocks.push(match);
        return `\x00CODEBLOCK_${codeBlocks.length - 1}\x00`;
      });

      // Strip slop phrases (only on prose text)
      for (const phrase of SLOP_PHRASES) {
        const before = text;
        text = text.replace(phrase, "");
        if (text !== before) changed = true;
      }

      // Remove banned words (only on prose text)
      const before = text;
      text = text.replace(BANNED_WORDS, "");
      if (text !== before) changed = true;

      // Fix double spaces left after removal
      text = text.replace(/  +/g, " ");

      // Fix orphaned commas at sentence starts
      text = text.replace(/^[,]\s*/gm, "");

      // Restore code blocks
      text = text.replace(/\x00CODEBLOCK_(\d+)\x00/g, (_, idx) => codeBlocks[parseInt(idx)]);

      return changed ? text : undefined;
    },
  };
}

function truncateLargeOutputs(maxChars = 50_000): {
  event: "transform_tool_result";
  callback: (args: TransformToolResultArgs) => string | void;
  id: string;
  priority: number;
  description: string;
} {
  return {
    id: "builtin:truncate-large",
    event: "transform_tool_result",
    priority: 800,
    description: `Truncate tool outputs over ${maxChars} chars`,
    callback: (args) => {
      if (args.result.length > maxChars) {
        const head = args.result.slice(0, Math.floor(maxChars * 0.8));
        const tail = args.result.slice(-Math.floor(maxChars * 0.1));
        return (
          head +
          `\n\n[truncated: ${args.result.length} chars total, showing first 80% and last 10%]\n\n` +
          tail
        );
      }
    },
  };
}

export function registerBuiltins(hooks: HookRegistry): void {
  // Learning capture. auto-record tool failures as observations.
  // Deterministic: no model initiative needed. The promotion threshold
  // (2+ hits per pattern) and the curator handle noise.
  hooks.on("post_tool_call", (args: PostToolCallArgs) => {
    if (args.status !== "error") return;
    const detail = args.result.replace(/\s+/g, " ").trim().slice(0, 140);
    const summary = `tool '${args.tool_name}' errored: ${detail}`;
    recordLearningFailure(args.cwd ?? process.cwd(), summary, args.result, args.skill, args.session_id);
  }, { id: "builtin:learn-from-failure", priority: 5, description: "Auto-record tool failures as learning observations" });

  // Signal-based learning capture. Deterministic: scans the user's prompt for
  // high-signal correction/preference/decision markers and auto-records
  // observations using the user's own words. Rule and identity signals ALSO
  // record a preference observation (safety net) in addition to nudging the
  // model to edit kernel.md or persona.md. This ensures the rule survives even
  // if the model does not follow the nudge. Gated on is_first_turn.
  hooks.on("pre_llm_call", (args: PreLlmCallArgs) => {
    if (args.source === "extension" || args.source === "command") return;
    if (!args.is_first_turn) return;
    const signals = detectSignals(args.user_message);
    const cwd = args.cwd ?? process.cwd();
    const nudges: string[] = [];
    for (const s of signals) {
      if (s.type === "correction") {
        const provenance = ""; // findLatestSkillUse removed — no Gherkin skill tracking
        recordLearningCorrection(cwd, s.summary, `${args.user_message.slice(0, 300)}${provenance}`, args.session_id, args.skill);
      } else if (s.type === "preference") {
        recordLearningPreference(cwd, s.summary, args.session_id);
      } else if (s.type === "decision") {
        recordLearningDecision(cwd, s.summary, undefined, args.session_id);
      } else if (s.type === "rule") {
        recordLearningPreference(cwd, s.summary, args.session_id);
        nudges.push("[Route] The user is stating a standing rule. Edit .weave/kernel.md to add this under the relevant section. The rule has also been recorded as an observation.");
      } else if (s.type === "identity") {
        recordLearningPreference(cwd, s.summary, args.session_id);
        nudges.push("[Route] The user is changing identity or persona. Edit .weave/persona.md. The change has also been recorded as an observation.");
      }
    }
    if (nudges.length > 0) return nudges.join("\n\n");
  }, { id: "builtin:signal-capture", priority: 4, description: "Detect correction/preference/decision/rule/identity signals, record observations or nudge to edit kernel/persona" });

  // Auto-lint on session end. Runs the memory linter deterministically and
  // records lint failures as failure observations so they surface in the next
  // session's continuity context. Never manual — the model doesn't have to
  // remember to lint.
  hooks.on("on_session_end", (args: OnSessionEndArgs) => {
    try {
      const cwd = args.cwd ?? process.cwd();
      const results = lintMemory(cwd);
      const errors = results.filter((r) => r.severity === "error");
      if (errors.length > 0) {
        const summary = `memory lint: ${errors.length} error(s): ${errors.map((e) => `${e.file}: ${e.message}`).join("; ").slice(0, 200)}`;
        recordObservation(cwd, {
          type: "failure",
          session_id: args.session_id,
          summary,
          evidence: errors.map((e) => `${e.file}: ${e.message}`).join("\n"),
          pattern_key: "failure:memory-lint",
          skill: "memory",
          links: [],
        });
      }
    } catch {
      // Lint is best-effort; never block session teardown on it.
    }
  }, { id: "builtin:auto-lint", priority: 5, description: "Run memory linter on session end, record failures as observations" });

  // RTK integration — rewrites bash commands for 60-90% token savings
  registerRtkHook(hooks, { fallback: true, priority: 10 });

  // Context Mode — sandboxes large outputs, tracks session events,
  // injects context for continuity (98% context reduction on large outputs)
  registerContextMode(hooks, { priority: 20 });

  hooks.on("pre_tool_call", blockDangerousCommands().callback, {
    id: blockDangerousCommands().id,
    priority: blockDangerousCommands().priority,
    description: blockDangerousCommands().description,
  });

  hooks.on("post_tool_call", logToolCalls().callback, {
    id: logToolCalls().id,
    priority: logToolCalls().priority,
    description: logToolCalls().description,
  });

  hooks.on("transform_tool_result", truncateLargeOutputs().callback, {
    id: truncateLargeOutputs().id,
    priority: truncateLargeOutputs().priority,
    description: truncateLargeOutputs().description,
  });

  hooks.on("transform_llm_output", proseDriftBackstop().callback, {
    id: proseDriftBackstop().id,
    priority: proseDriftBackstop().priority,
    description: proseDriftBackstop().description,
  });
}
