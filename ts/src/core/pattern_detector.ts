/**
 * Pattern detector: deterministic tool-call sequence analysis.
 *
 * Analyzes session traces (tool call sequences with outcomes) and detects
 * reusable patterns — no model call. This is the harness's meta-cognition
 * layer: it identifies what worked so the skill scaffolder can capture it.
 *
 * Patterns detected:
 * - fix-test cycle: read → edit → test → (fix → test)?
 * - search-fix: search → read → edit repeated 2+ times
 * - failure recovery: error → search/read → fix → retry
 * - read-then-act: read → edit/write (simple bounded mutation)
 */

export interface TraceStep {
  tool: string;
  status: string; // "ok", "fail", "blocked-await-user"
  raw: string; // original traceSteps entry
}

export interface DetectedPattern {
  type: "fix-test-cycle" | "search-fix" | "failure-recovery" | "read-then-act";
  steps: TraceStep[]; // the matching subsequence
  tools: string[]; // unique tool names involved
  trigger: string; // suggested trigger regex for the skill
  description: string; // human-readable description
}

/** Parse traceSteps strings into structured TraceStep objects. */
export function parseTrace(traceSteps: string[]): TraceStep[] {
  return traceSteps.map((raw) => {
    const match = raw.match(/^tool:([^:]+):(.+)$/);
    if (match) {
      return { tool: match[1], status: match[2], raw };
    }
    return { tool: raw, status: "unknown", raw };
  });
}

/** Detect patterns in a trace. Returns all detected patterns, best first. */
export function detectPatterns(traceSteps: string[]): DetectedPattern[] {
  const steps = parseTrace(traceSteps);
  const patterns: DetectedPattern[] = [];

  if (steps.length < 2) return patterns;

  // ── Fix-test cycle: read → edit → bash (test) ──────────────────────────
  const fixTest = detectFixTestCycle(steps);
  if (fixTest) patterns.push(fixTest);

  // ── Search-fix: search → read → edit repeated ───────────────────────────
  const searchFix = detectSearchFix(steps);
  if (searchFix) patterns.push(searchFix);

  // ── Failure recovery: fail → search/read → fix → ok ────────────────────
  const recovery = detectFailureRecovery(steps);
  if (recovery) patterns.push(recovery);

  // ── Read-then-act: read → edit/write (simple bounded mutation) ──────────
  const readAct = detectReadThenAct(steps);
  if (readAct) patterns.push(readAct);

  return patterns;
}

function uniqueTools(steps: TraceStep[]): string[] {
  return [...new Set(steps.map((s) => s.tool))];
}

function detectFixTestCycle(steps: TraceStep[]): DetectedPattern | null {
  // Look for: read_file → edit_file → bash (with ok status)
  // Or: read_file → write_file → bash
  for (let i = 0; i < steps.length - 2; i++) {
    const read = steps[i];
    const edit = steps[i + 1];
    const test = steps[i + 2];

    if (
      (read.tool === "read_file" || read.tool === "grep") &&
      read.status === "ok" &&
      (edit.tool === "edit_file" || edit.tool === "write_file") &&
      edit.status === "ok" &&
      test.tool === "bash" &&
      test.status === "ok"
    ) {
      // Check if there's a fix loop (edit → bash → edit → bash)
      const matching: TraceStep[] = [read, edit, test];
      for (let j = i + 3; j < steps.length - 1; j += 2) {
        if (
          (steps[j].tool === "edit_file" || steps[j].tool === "write_file") &&
          steps[j + 1].tool === "bash"
        ) {
          matching.push(steps[j], steps[j + 1]);
        } else {
          break;
        }
      }
      return {
        type: "fix-test-cycle",
        steps: matching,
        tools: uniqueTools(matching),
        trigger: "fix|test.*fail|error|bug",
        description: "Read the error, find the code, apply a fix, run the test. If it still fails, repeat.",
      };
    }
  }
  return null;
}

function detectSearchFix(steps: TraceStep[]): DetectedPattern | null {
  // Look for: grep → read_file → edit_file repeated 2+ times
  let count = 0;
  const matching: TraceStep[] = [];

  for (let i = 0; i < steps.length - 2; i++) {
    if (
      steps[i].tool === "grep" &&
      steps[i + 1].tool === "read_file" &&
      (steps[i + 2].tool === "edit_file" || steps[i + 2].tool === "write_file") &&
      steps.slice(i, i + 3).every((s) => s.status === "ok")
    ) {
      count++;
      matching.push(steps[i], steps[i + 1], steps[i + 2]);
      i += 2; // skip ahead
    }
  }

  if (count >= 2) {
    return {
      type: "search-fix",
      steps: matching,
      tools: uniqueTools(matching),
      trigger: "fix|search|find|grep|refactor",
      description: "Search for the relevant code, read it, apply the fix. Repeat for each change needed.",
    };
  }
  return null;
}

function detectFailureRecovery(steps: TraceStep[]): DetectedPattern | null {
  // Look for: any tool fail → grep/read → edit/write → same tool ok
  for (let i = 0; i < steps.length - 3; i++) {
    if (steps[i].status === "fail") {
      const failedTool = steps[i].tool;
      for (let j = i + 1; j < Math.min(i + 6, steps.length); j++) {
        if (
          (steps[j].tool === "grep" || steps[j].tool === "read_file" ||
           steps[j].tool === "web_search" || steps[j].tool === "web_fetch") &&
          steps[j].status === "ok"
        ) {
          for (let k = j + 1; k < Math.min(j + 4, steps.length); k++) {
            if (
              (steps[k].tool === "edit_file" || steps[k].tool === "write_file") &&
              steps[k].status === "ok"
            ) {
              // Check if the failed tool succeeds after the fix
              for (let m = k + 1; m < Math.min(k + 3, steps.length); m++) {
                if (steps[m].tool === failedTool && steps[m].status === "ok") {
                  const matching = steps.slice(i, m + 1);
                  return {
                    type: "failure-recovery",
                    steps: matching,
                    tools: uniqueTools(matching),
                    trigger: "error|fail|crash|broken|fix",
                    description: "When a tool fails, search for the cause, apply a fix, and retry.",
                  };
                }
              }
            }
          }
        }
      }
    }
  }
  return null;
}

function detectReadThenAct(steps: TraceStep[]): DetectedPattern | null {
  // Look for: read_file → edit_file (simple, no test)
  for (let i = 0; i < steps.length - 1; i++) {
    if (
      steps[i].tool === "read_file" &&
      steps[i].status === "ok" &&
      (steps[i + 1].tool === "edit_file" || steps[i + 1].tool === "write_file") &&
      steps[i + 1].status === "ok"
    ) {
      // Only return this if no stronger pattern was found (it's the weakest)
      // Check it's not part of a fix-test cycle (which has bash after)
      const hasTest = i + 2 < steps.length && steps[i + 2].tool === "bash";
      if (!hasTest) {
        return {
          type: "read-then-act",
          steps: [steps[i], steps[i + 1]],
          tools: uniqueTools([steps[i], steps[i + 1]]),
          trigger: "edit|write|update|change|modify",
          description: "Read the file, then apply the change.",
        };
      }
    }
  }
  return null;
}