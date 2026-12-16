// Behaviour measurement adapter for Step 4 skill maintenance.
// For .md-only skills: deterministic step-coverage comparison — no model call.
// For executable skills: same-model pair-comparison against test scenarios.

import { skillBundleHash, withStreamTimeout, SKILL_GEN_TIMEOUT_MS, type BehaviouralEvidence, type RegressionEvidence, type SkillBundleCandidate } from "./skill_gates.js";
import type { Message, Provider } from "./types.js";

const MAX_OUTPUT = 32 * 1024;
const REQUIRED_SCENARIOS = 5;

export interface BehaviourComparisonResult {
  behavioural: BehaviouralEvidence;
  regression: RegressionEvidence;
  meanDelta: number;
}

export interface BehaviourComparator {
  compare(champion: SkillBundleCandidate, candidate: SkillBundleCandidate): Promise<BehaviourComparisonResult>;
}

type Scenario = { id: string; text: string };
type Winner = "A" | "B" | "tie";

/** Extract numbered steps from calibration prose as deterministic scenarios. */
function stepsFromCalibration(calibration: string): Scenario[] {
  const steps = [...calibration.matchAll(/^(?:#.*\n)*?\s*(\d+)\.\s+(.+)$/gm)];
  return steps.slice(0, REQUIRED_SCENARIOS).map((m) => ({
    id: `step-${m[1]}`,
    text: m[2].trim(),
  }));
}

/** Check whether the candidate calibration covers each champion step. */
function stepCoverage(championSteps: Scenario[], candidateCalibration: string): Map<string, boolean> {
  const lower = candidateCalibration.toLowerCase();
  const coverage = new Map<string, boolean>();
  for (const step of championSteps) {
    // A step is "covered" if its key verb/action phrase appears in the candidate.
    // Extract the first meaningful word (skip common lead-ins).
    const words = step.text.toLowerCase().replace(/[^a-z0-9\s]/g, " ").split(/\s+/).filter((w) => w.length > 3);
    const keyPhrase = words.slice(0, 3).join(" ");
    coverage.set(step.id, keyPhrase.length > 0 && lower.includes(keyPhrase));
  }
  return coverage;
}

async function hidden(provider: Provider, model: string, messages: Message[]): Promise<string> {
  let text = "";
  for await (const event of withStreamTimeout(
    provider.stream_completion({ messages, tools: [], model, thinking: "off" }),
    SKILL_GEN_TIMEOUT_MS, "behaviour",
  )) {
    if (event.type === "error") throw new Error("behaviour-provider-error");
    if (event.type === "tool_call_start" || event.type === "tool_call_delta" || event.type === "tool_call_end") {
      throw new Error("behaviour-tool-event");
    }
    if (event.type === "text") {
      text += event.content ?? "";
      if (Buffer.byteLength(text, "utf-8") > MAX_OUTPUT) throw new Error("behaviour-output-too-large");
    }
  }
  if (!text.trim()) throw new Error("behaviour-output-empty");
  return text;
}

function winner(text: string): Winner {
  let parsed: unknown;
  try { parsed = JSON.parse(text); } catch { throw new Error("behaviour-judge-json-invalid"); }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error("behaviour-judge-schema-invalid");
  const value = parsed as Record<string, unknown>;
  if (Object.keys(value).length !== 1 || !["A", "B", "tie"].includes(String(value.winner))) {
    throw new Error("behaviour-judge-schema-invalid");
  }
  return value.winner as Winner;
}

async function judge(
  provider: Provider,
  model: string,
  scenario: Scenario,
  first: string,
  second: string,
): Promise<Winner> {
  const text = await hidden(provider, model, [
    {
      role: "system",
      content: "Compare two outputs against the supplied scenario. Return only strict JSON with exactly one key: {\"winner\":\"A\"}, {\"winner\":\"B\"}, or {\"winner\":\"tie\"}. Prefer correctness over style.",
    },
    { role: "user", content: JSON.stringify({ scenario: scenario.text, A: first, B: second }) },
  ]);
  return winner(text);
}

function candidateScore(firstOrder: Winner, reverseOrder: Winner): number {
  const first = firstOrder === "B" ? 1 : firstOrder === "A" ? 0 : 0.5;
  const reverse = reverseOrder === "A" ? 1 : reverseOrder === "B" ? 0 : 0.5;
  return first === reverse ? first : 0.5;
}

function isMdOnly(candidate: SkillBundleCandidate): boolean {
  return !candidate.executableFile.trim();
}

export function createModelBehaviourComparator(provider: Provider, model: string): BehaviourComparator {
  return {
    async compare(champion, candidate) {
      const bundleHash = skillBundleHash(candidate);

      // .md-only skills: deterministic step-coverage comparison, no model call.
      // Same-model prose pair-comparison is a coin-flip. Instead, verify the
      // candidate covers each of the champion's numbered steps.
      if (isMdOnly(candidate)) {
        const championSteps = stepsFromCalibration(champion.calibration);
        const coverage = stepCoverage(championSteps, candidate.calibration);
        const comparisons: BehaviouralEvidence["comparisons"] = [];
        const regressionControls: RegressionEvidence["controls"] = [];
        const complete = championSteps.length === REQUIRED_SCENARIOS;
        for (const step of championSteps) {
          const covered = coverage.get(step.id) ?? false;
          comparisons.push({
            scenarioId: step.id,
            candidateMetric: covered ? 1 : 0,
            controlMetric: 1, // champion always passes its own steps
            candidatePass: covered,
            controlPass: true,
          });
          regressionControls.push({ id: step.id, championPass: true, candidatePass: covered });
        }
        const meanDelta = comparisons.length
          ? comparisons.reduce((sum, item) => sum + item.candidateMetric - item.controlMetric, 0) / comparisons.length
          : Number.NEGATIVE_INFINITY;
        return {
          behavioural: {
            bundleHash, comparisonsComplete: complete, primaryMetric: "step-coverage",
            comparisons, controlCalibration: champion.calibration,
          },
          regression: { bundleHash, historyComplete: complete, controls: regressionControls },
          meanDelta,
        };
      }

      // Executable skills: same-model pair-comparison against test scenarios.
      const controls = stepsFromCalibration(champion.calibration);
      const comparisons: BehaviouralEvidence["comparisons"] = [];
      const regressionControls: RegressionEvidence["controls"] = [];
      let complete = controls.length === REQUIRED_SCENARIOS;
      if (complete) {
        try {
          for (const scenario of controls) {
            const championOutput = await hidden(provider, model, [
              { role: "system", content: champion.calibration },
              { role: "user", content: scenario.text },
            ]);
            const candidateOutput = await hidden(provider, model, [
              { role: "system", content: candidate.calibration },
              { role: "user", content: scenario.text },
            ]);
            const first = await judge(provider, model, scenario, championOutput, candidateOutput);
            const reverse = await judge(provider, model, scenario, candidateOutput, championOutput);
            const candidateMetric = candidateScore(first, reverse);
            const controlMetric = 1 - candidateMetric;
            const candidatePass = candidateMetric >= 0.5;
            const championPass = true;
            comparisons.push({
              scenarioId: scenario.id, candidateMetric, controlMetric,
              candidatePass, controlPass: championPass,
            });
            regressionControls.push({ id: scenario.id, championPass, candidatePass });
          }
        } catch {
          complete = false;
        }
      }
      const meanDelta = comparisons.length
        ? comparisons.reduce((sum, item) => sum + item.candidateMetric - item.controlMetric, 0) / comparisons.length
        : Number.NEGATIVE_INFINITY;
      return {
        behavioural: {
          bundleHash, comparisonsComplete: complete, primaryMetric: "two-order-pairwise-win",
          comparisons, controlCalibration: champion.calibration,
        },
        regression: { bundleHash, historyComplete: complete, controls: regressionControls },
        meanDelta,
      };
    },
  };
}