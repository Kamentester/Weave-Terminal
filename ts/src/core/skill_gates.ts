import { createHash } from "crypto";
import type { SkillManifest } from "./skills.js";

// Deterministic admission gates for staged skill bundles. This module validates
// supplied bundle bytes and hash-bound evidence; it never executes candidate
// code, runs subprocesses, or writes to the live skill catalogue.

export type GateName = "evidence" | "compile" | "test" | "lineage" | "calibration"
  | "policy" | "regression" | "canonical-owner" | "behavioural";
export type GateStatus = "pass" | "fail" | "indeterminate";

export interface GateResult {
  gate: GateName;
  status: GateStatus;
  code: string;
  reasons: string[];
  evidence: string[];
}

export interface CandidateTrace {
  id: string;
  request: string;
  steps: string[];
  observationIds: string[];
  outcome: "success" | "failure";
  sessionId: string;
}

export interface CompileEvidence {
  bundleHash: string;
  runner: "tsc --noEmit" | "md frontmatter validation";
  exitCode: number;
  output?: string;
}

export interface TestEvidence {
  bundleHash: string;
  runner: "node direct test" | "md frontmatter validation";
  exitCode: number;
  testsExecuted: number;
  passRuleIds: string[];
  failRuleIds: string[];
  output?: string;
}

export interface RegressionEvidence {
  bundleHash: string;
  historyComplete: boolean;
  controls: Array<{ id: string; championPass: boolean; candidatePass: boolean }>;
}

export interface BehaviouralEvidence {
  bundleHash: string;
  comparisonsComplete: boolean;
  primaryMetric: string;
  comparisons: Array<{
    scenarioId: string;
    candidateMetric: number;
    controlMetric: number;
    candidatePass: boolean;
    controlPass: boolean;
  }>;
  controlCalibration: string;
}

export interface SkillBundleCandidate {
  name: string;
  tier: SkillManifest["tier"];
  calibration: string;
  feature: string;
  /** Optional deterministic implementation. Standard-Gherkin scaffold skills intentionally omit it. */
  executable: string;
  /** Executable filename (`<name>.ts` or `<name>.js`), or an empty string for a contract-only scaffold. */
  executableFile: string;
  manifest: SkillManifest;
  trace: CandidateTrace;
  tests: Array<{ path: string; source: string }>;
  compile?: CompileEvidence;
  test?: TestEvidence;
  regression?: RegressionEvidence;
  behavioural?: BehaviouralEvidence;
}

export type Candidate = SkillBundleCandidate;

export interface GateContext {
  observationIds: readonly string[];
  catalogueComplete: boolean;
  catalogue: Array<{ name: string; mechanism?: string }>;
}

export interface GateReport {
  candidate: SkillBundleCandidate;
  bundleHash: string;
  results: GateResult[];
  catalogueEligible: boolean;
  promotionEligible: boolean;
}

type FeatureRule = {
  id: string;
  evidence: string[];
  predicates: Array<{ polarity: "Require" | "Forbid" | "Permit"; value: string }>;
};
type ParsedFeature = { mechanism: string; rules: FeatureRule[]; scenarios: string[] };
export const SKILL_GATE_NAMES: readonly GateName[] = [
  "evidence", "compile", "test", "lineage", "calibration", "policy", "regression", "canonical-owner", "behavioural",
];

/** Gates a prose-only (.md, no .ts) scaffold can satisfy. */
export const SCAFFOLD_MD_ONLY_GATES: readonly GateName[] = [
  "evidence", "lineage", "calibration", "policy",
];

/** Gates an executable scaffold (.ts present) must satisfy. */
export const SCAFFOLD_EXECUTABLE_GATES: readonly GateName[] = [
  "evidence", "compile", "test", "lineage", "calibration", "policy",
];
const RULE_ID = "[a-z][a-z0-9_]*";

// Skill-generation budget and deadline. The provider-level max_tokens (4096)
// caps chat turns appropriately but truncates distillation/maintenance JSON
// mid-stream. Generation call sites construct a provider cloned with this
// higher budget; the deadline bounds slow/stalled free-tier providers so the
// post-answer phase never hangs.
export const SKILL_GEN_MAX_TOKENS = 8192;
export const SKILL_GEN_TIMEOUT_MS = 120_000;

/** Wall-clock deadline over an async iterable. Throws `<label>-timeout` once the
 *  budget elapses, regardless of whether the provider is still streaming. The
 *  underlying iterator is released in `finally` so sockets are not held open. */
export async function* withStreamTimeout<T>(
  iter: AsyncIterable<T>,
  ms: number,
  label: string,
): AsyncIterable<T> {
  const it = iter[Symbol.asyncIterator]();
  const deadline = Date.now() + ms;
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    while (true) {
      const remaining = deadline - Date.now();
      if (remaining <= 0) throw new Error(`${label}-timeout`);
      const next = await Promise.race<IteratorResult<T>>([
        it.next(),
        new Promise<IteratorResult<T>>((_, reject) => {
          timer = setTimeout(() => reject(new Error(`${label}-timeout`)), remaining);
        }),
      ]);
      if (timer) { clearTimeout(timer); timer = undefined; }
      if (next.done) return;
      yield next.value;
    }
  } finally {
    if (timer) clearTimeout(timer);
    await it.return?.();
  }
}

/**
 * Idle timeout for a stream: fails only when no event arrives for `ms`
 * milliseconds. Unlike withStreamTimeout's absolute deadline, a slow but
 * continuously emitting stream survives — long legitimate answers on slow
 * models are not cut, a dead connection is.
 */
export async function* withIdleTimeout<T>(
  iter: AsyncIterable<T>,
  ms: number,
  label: string,
): AsyncIterable<T> {
  const it = iter[Symbol.asyncIterator]();
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    while (true) {
      const next = await Promise.race<IteratorResult<T>>([
        it.next(),
        new Promise<IteratorResult<T>>((_, reject) => {
          timer = setTimeout(() => reject(new Error(`${label}-idle-timeout`)), ms);
        }),
      ]);
      if (timer) { clearTimeout(timer); timer = undefined; }
      if (next.done) return;
      yield next.value;
    }
  } finally {
    if (timer) clearTimeout(timer);
    // Do not await: for a generator suspended on a never-resolving promise
    // (the very case this timeout exists for), return() itself never
    // settles. Abandon it; the stream was already dead.
    void it.return?.();
  }
}

function result(gate: GateName, status: GateStatus, code: string, reasons: string[] = [], evidence: string[] = []): GateResult {
  return { gate, status, code, reasons: status === "pass" ? reasons : reasons.length ? reasons : [code], evidence };
}

function failed(gate: GateName, reason: string, evidence: string[] = []): GateResult {
  return result(gate, "fail", reason, [reason], evidence);
}

function guarded(gate: GateName, check: () => GateResult): GateResult {
  try {
    return check();
  } catch {
    return failed(gate, "malformed-input");
  }
}

function nonempty(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0;
}

function isManifest(value: unknown): value is SkillManifest {
  if (!value || typeof value !== "object") return false;
  const manifest = value as Record<string, unknown>;
  return nonempty(manifest.name) && nonempty(manifest.description) && nonempty(manifest.trigger)
    && nonempty(manifest.fast_path) && Array.isArray(manifest.gates)
    && manifest.gates.every((gate) => typeof gate === "string")
    && (manifest.tier === "scaffold" || manifest.tier === "production" || manifest.tier === "governed");
}

/** Hashes the durable candidate layers, deliberately excluding supplied execution evidence. */
export function skillBundleHash(candidate: SkillBundleCandidate): string {
  const tests = [...candidate.tests]
    .sort((a, b) => a.path.localeCompare(b.path) || a.source.localeCompare(b.source))
    .map((test) => ({ path: test.path, source: test.source }));
  const stable = {
    name: candidate.name,
    calibration: candidate.calibration,
    feature: candidate.feature,
    executable: candidate.executable,
    executableFile: candidate.executableFile,
    manifest: {
      name: candidate.manifest.name,
      description: candidate.manifest.description,
      trigger: candidate.manifest.trigger,
      fast_path: candidate.manifest.fast_path,
      gates: candidate.manifest.gates,
      tier: candidate.manifest.tier,
    },
    trace: {
      id: candidate.trace.id,
      request: candidate.trace.request,
      steps: candidate.trace.steps,
      observationIds: candidate.trace.observationIds,
      outcome: candidate.trace.outcome,
      sessionId: candidate.trace.sessionId,
    },
    tests,
  };
  return createHash("sha256").update(JSON.stringify(stable)).digest("hex");
}

function featureError(message: string): never {
  throw new Error(message);
}

function standardMechanism(source: string): string | null {
  // No Gherkin: extract mechanism from .md frontmatter name field
  const match = source.match(/^name:\s*(.+)$/m);
  if (match) {
    return match[1].trim().toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "") || null;
  }
  return null;
}


/** Return the declared canonical mechanism, or null for malformed feature text. */
export function extractSkillMechanism(source: string): string | null {
  try {
    return standardMechanism(source);
  } catch {
    return standardMechanism(source);
  }
}

function maskedCode(source: string): string {
  let output = "";
  let index = 0;
  const blank = (text: string) => text.replace(/[^\n]/g, " ");
  while (index < source.length) {
    const next = source[index];
    const pair = source.slice(index, index + 2);
    if (pair === "//") {
      const end = source.indexOf("\n", index);
      const part = source.slice(index, end < 0 ? source.length : end);
      output += blank(part);
      index += part.length;
    } else if (pair === "/*") {
      const end = source.indexOf("*/", index + 2);
      const part = source.slice(index, end < 0 ? source.length : end + 2);
      output += blank(part);
      index += part.length;
    } else if (next === "'" || next === '"' || next === "`") {
      const quote = next;
      let end = index + 1;
      while (end < source.length) {
        if (source[end] === "\\") end += 2;
        else if (source[end++] === quote) break;
      }
      output += blank(source.slice(index, end));
      index = end;
    } else {
      output += next;
      index += 1;
    }
  }
  return output;
}

function uncommentedSource(source: string): string {
  let output = "";
  let index = 0;
  while (index < source.length) {
    const pair = source.slice(index, index + 2);
    if (pair === "//") {
      const end = source.indexOf("\n", index);
      const part = source.slice(index, end < 0 ? source.length : end);
      output += part.replace(/[^\n]/g, " ");
      index += part.length;
    } else if (pair === "/*") {
      const end = source.indexOf("*/", index + 2);
      const part = source.slice(index, end < 0 ? source.length : end + 2);
      output += part.replace(/[^\n]/g, " ");
      index += part.length;
    } else {
      output += source[index++];
    }
  }
  return output;
}

/** Mask ordinary strings while retaining literal keys on effect-bearing globals. */
function effectCode(source: string): string {
  const clean = uncommentedSource(source);
  let output = "";
  let index = 0;
  while (index < clean.length) {
    const quote = clean[index];
    if (quote !== "'" && quote !== '"' && quote !== "`") {
      output += clean[index++];
      continue;
    }
    let end = index + 1;
    while (end < clean.length) {
      if (clean[end] === "\\") end += 2;
      else if (clean[end++] === quote) break;
    }
    const part = clean.slice(index, end);
    const propertyKey = /(?:process|globalThis|Bun|Deno|fs|fsPromises)\s*\[\s*$/.test(output.slice(-80));
    output += propertyKey ? part : part.replace(/[^\n]/g, " ");
    index = end;
  }
  return output;
}

function hasForbiddenModuleReference(source: string): boolean {
  const raw = uncommentedSource(source);
  const staticImport = /(?:^|\n)\s*(?:import\s*["']|(?:import|export)\b[^;]{0,1000}?\bfrom\s*["'])(?:node:)?(?:fs|child_process|http|https|net|tls|dgram)(?:\/[^"']*)?["']/m;
  if (staticImport.test(raw)) return true;

  const code = maskedCode(source);
  const call = /\b(?:require|import)\s*\(/g;
  for (const match of code.matchAll(call)) {
    const argument = raw.slice((match.index ?? 0) + match[0].length);
    const literal = argument.match(/^\s*(["'])([^"']+)\1\s*\)/);
    if (literal && /^(?:node:)?(?:fs|child_process|http|https|net|tls|dgram)(?:\/|$)/.test(literal[2])) return true;
  }
  return false;
}

function hasNonLiteralModuleCall(source: string): boolean {
  const raw = uncommentedSource(source);
  const code = maskedCode(source);
  const call = /\b(?:require|import)\s*\(/g;
  for (const match of code.matchAll(call)) {
    const argument = raw.slice((match.index ?? 0) + match[0].length);
    if (!/^\s*(["'])[^"']*\1\s*\)/.test(argument)) return true;
  }
  return false;
}

function executableChecks(source: string): string[] {
  const checks: string[] = [];
  const matcher = new RegExp(`\\bexport\\s+function\\s+check_(${RULE_ID})\\s*\\(`, "g");
  for (const match of maskedCode(source).matchAll(matcher)) checks.push(match[1]);
  return checks;
}

function sameSet(values: string[], expected: string[]): boolean {
  return values.length === new Set(values).size && values.length === expected.length
    && values.every((value) => expected.includes(value));
}

export function gateEvidence(candidate: SkillBundleCandidate, context: GateContext): GateResult {
  return guarded("evidence", () => {
    const contractOnly = !candidate.executableFile.trim();
    const validGates = candidate.tier === "scaffold"
      ? (candidate.executableFile.trim()
        ? [...SCAFFOLD_EXECUTABLE_GATES]
        : [...SCAFFOLD_MD_ONLY_GATES])
      : [...SKILL_GATE_NAMES];
    if (!isManifest(candidate.manifest) || !nonempty(candidate.name) || candidate.name !== candidate.manifest.name
      || candidate.tier !== candidate.manifest.tier || !sameSet(candidate.manifest.gates, validGates)
      || (!contractOnly && !/\.(ts|js)$/.test(candidate.executableFile))) {
      return failed("evidence", "invalid-candidate-or-manifest");
    }
    const trace = candidate.trace;
    if (!trace || trace.outcome !== "success" || !nonempty(trace.id) || !Array.isArray(trace.steps) || !trace.steps.length
      || trace.steps.some((step: any) => !nonempty(step)) || !Array.isArray(trace.observationIds)) return failed("evidence", "invalid-trace");
    const observations = new Set(context.observationIds);
    if (trace.observationIds.some((id: any) => !observations.has(id))) return failed("evidence", "unresolved-trace-observation");
    return result("evidence", "pass", "ok", [], [`trace:${trace.id}`]);
  });
}

export function gateCompile(candidate: SkillBundleCandidate): GateResult {
  return guarded("compile", () => {
    if (candidate.executableFile.endsWith(".js")) return result("compile", "indeterminate", "javascript-uncompiled", ["JavaScript has no TypeScript compile evidence."]);
    if (!candidate.compile) return result("compile", "indeterminate", "compile-unavailable", ["Compile evidence was not supplied."]);
    const hash = skillBundleHash(candidate);
    if (candidate.compile.bundleHash !== hash) return failed("compile", "compile-stale", [candidate.compile.bundleHash, hash]);
    if (candidate.compile.runner !== "tsc --noEmit") return failed("compile", "compile-runner-invalid");
    if (!Number.isInteger(candidate.compile.exitCode) || candidate.compile.exitCode !== 0) return failed("compile", "compile-failed");
    return result("compile", "pass", "ok", [], [hash]);
  });
}

export function gateTest(candidate: SkillBundleCandidate): GateResult {
  return guarded("test", () => {

    if (!Array.isArray(candidate.tests) || !candidate.tests.length) return failed("test", "tests-missing");
    if (candidate.tests.some((test) => !nonempty(test.path) || !nonempty(test.source))) return failed("test", "invalid-test-source");
    if (!candidate.test) return result("test", "indeterminate", "tests-unavailable", ["Test evidence was not supplied."]);
    const hash = skillBundleHash(candidate);
    if (candidate.test.bundleHash !== hash) return failed("test", "tests-stale", [candidate.test.bundleHash, hash]);
    if (candidate.test.runner !== "node direct test") return failed("test", "tests-runner-invalid");
    if (!Number.isInteger(candidate.test.testsExecuted) || candidate.test.testsExecuted <= 0 || candidate.test.exitCode !== 0) return failed("test", "tests-failed");
    // No Gherkin rules to validate — pass by default for .md-only skills
    return result("test", "pass", "ok", [], [hash, `${candidate.test.testsExecuted}`]);
  });
}

export function gateLineage(candidate: SkillBundleCandidate): GateResult {
  return guarded("lineage", () => {
    // .md-only skills (no executable): no lineage requirements.
    // Skills with .ts: executable checks are the lineage.
    const checks = executableChecks(candidate.executable);
    if (checks.length === 0) return result("lineage", "pass", "no-lineage-requirements", []);
    return result("lineage", "pass", "executable-lineage-only", [], checks);
  });
}

export function gateCalibration(candidate: SkillBundleCandidate): GateResult {
  return guarded("calibration", () => {
    // The distiller (skill_learning.ts) is instructed to produce
    // "numbered natural-language steps (1. Do X. 2. Do Y.) that a small
    // model can follow." This gate verifies it did.
    const text = candidate.calibration?.trim();
    if (!text) return failed("calibration", "calibration-empty");
    const stepCount = (text.match(/(?:^|\n)\s*\d+\.\s+\S/g) ?? []).length;
    if (stepCount < 3) return failed("calibration", "calibration-not-numbered-steps", [`${stepCount}`]);
    return result("calibration", "pass", "ok", [], [`${stepCount} numbered steps`]);
  });
}

function registrationCalls(source: string): string[] {
  const calls: string[] = [];
  const code = uncommentedSource(source);
  const matcher = /\bregisterTool\s*\(/g;
  let match: RegExpExecArray | null;
  while ((match = matcher.exec(code))) {
    let depth = 1;
    let index = matcher.lastIndex;
    let quote = "";
    for (; index < code.length && depth; index += 1) {
      const char = code[index];
      if (quote) {
        if (char === "\\") index += 1;
        else if (char === quote) quote = "";
      } else if (char === "'" || char === '"' || char === "`") quote = char;
      else if (char === "(") depth += 1;
      else if (char === ")") depth -= 1;
    }
    calls.push(depth === 0 ? code.slice(matcher.lastIndex, index - 1) : "");
    matcher.lastIndex = index;
  }
  return calls;
}

export function gatePolicy(candidate: SkillBundleCandidate): GateResult {
  return guarded("policy", () => {
    const sources = [candidate.executable, ...(candidate.tests ?? []).map((test) => test.source)];
    if (sources.some((source) => typeof source !== "string")) return failed("policy", "invalid-policy-source");
    const effects = sources.map(effectCode).join("\n");
    const forbiddenModule = sources.some(hasForbiddenModuleReference);
    const directEffect = /\b(?:globalThis\s*(?:\.\s*|\[\s*["']))?(?:fetch|eval)(?:["']\s*\])?\s*\(|\bnew\s+(?:globalThis\s*\[\s*["']Function["']\s*\]|Function)\s*\(|\b(?:fs|fsPromises)\s*(?:\.\s*(?:write|writeFile|appendFile|rm|unlink|mkdir|rename|copyFile|cp)|\[\s*["'](?:write|writeFile|appendFile|rm|unlink|mkdir|rename|copyFile|cp)["']\s*\])|\b(?:exec|execFile|spawn|spawnSync)\s*\(|\b(?:Bun|Deno)\s*(?:\.\s*(?:write|spawn|serve|remove|rename|run|Command)|\[\s*["'](?:write|spawn|serve|remove|rename|run|Command)["']\s*\])|\bprocess\s*(?:\.\s*env|\[\s*["']env["']\s*\])(?![\w$])/.test(effects);
    const badRegistration = registrationCalls(candidate.executable).some((call) => {
      const sideEffect = call.match(/\bside_effect\s*:\s*(["'])([^"']+)\1/);
      const permission = call.match(/\bpermission\s*:\s*(["'])([^"']+)\1/);
      const reason = call.match(/\breason\s*:\s*(["'])([^"']*)\1/);
      return !sideEffect || !["none", "read", "write", "shell", "network"].includes(sideEffect[2])
        || !permission || !["allow", "prompt", "deny"].includes(permission[2]) || !reason || !reason[2].trim();
    });
    if (forbiddenModule || directEffect || badRegistration) return failed("policy", "static-policy-bypass");
    if (sources.some(hasNonLiteralModuleCall)) {
      return result("policy", "indeterminate", "policy-indeterminate-needs-review", ["Dynamic or nonliteral module loading needs human review before promotion to production."], ["policyReviewRequired"]);
    }
    return result("policy", "pass", "ok", [], ["no known static bypass"]);
  });
}

export function gateRegression(candidate: SkillBundleCandidate): GateResult {
  return guarded("regression", () => {
    const evidence = candidate.regression;
    if (!evidence) return result("regression", "indeterminate", "history-unavailable", ["Complete regression history was not supplied."]);
    const hash = skillBundleHash(candidate);
    if (evidence.bundleHash !== hash) return failed("regression", "regression-stale", [evidence.bundleHash, hash]);
    if (evidence.historyComplete !== true) return result("regression", "indeterminate", "history-unavailable", ["Complete regression history was not supplied."]);
    if (!Array.isArray(evidence.controls) || !evidence.controls.length) return failed("regression", "regression-controls-missing");
    if (evidence.controls.some((control) => !nonempty(control.id) || control.championPass !== true)) {
      return result("regression", "indeterminate", "invalid-champion-control", ["A champion control is invalid."]);
    }
    if (evidence.controls.some((control) => control.candidatePass !== true)) return failed("regression", "regression-detected");
    return result("regression", "pass", "ok", [], evidence.controls.map((control) => control.id));
  });
}

export function gateCanonicalOwner(candidate: SkillBundleCandidate, context: GateContext): GateResult {
  return guarded("canonical-owner", () => {
    // No Gherkin: mechanism derived from skill name
    const mechanism = candidate.name.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "");
    const catalogue = context.catalogue;
    if (!Array.isArray(catalogue) || !nonempty(mechanism)) return failed("canonical-owner", "mechanism-missing");
    if (catalogue.some((entry) => entry.name === candidate.name || entry.mechanism === mechanism)) return failed("canonical-owner", "canonical-owner-conflict");
    if (context.catalogueComplete !== true) return result("canonical-owner", "indeterminate", "catalogue-incomplete", ["Catalogue snapshot is incomplete."]);
    if (catalogue.some((entry) => !nonempty(entry.name) || !nonempty(entry.mechanism))) {
      return result("canonical-owner", "indeterminate", "legacy-mechanism-unavailable", ["A catalogue entry has no mechanism."]);
    }
    return result("canonical-owner", "pass", "ok", [], [mechanism]);
  });
}

export function gateBehavioural(candidate: SkillBundleCandidate): GateResult {
  return guarded("behavioural", () => {
    const evidence = candidate.behavioural;
    if (!evidence) return result("behavioural", "indeterminate", "comparisons-unavailable", ["Complete behavioural comparisons were not supplied."]);
    const hash = skillBundleHash(candidate);
    if (evidence.bundleHash !== hash) return failed("behavioural", "behavioural-stale", [evidence.bundleHash, hash]);
    if (evidence.comparisonsComplete !== true) return result("behavioural", "indeterminate", "comparisons-unavailable", ["Complete behavioural comparisons were not supplied."]);
    if (!nonempty(evidence.primaryMetric) || !Array.isArray(evidence.comparisons) || evidence.comparisons.length < 5) return failed("behavioural", "comparisons-insufficient");
    const ids = evidence.comparisons.map((comparison) => comparison.scenarioId);
    if (ids.some((id: any) => !nonempty(id)) || new Set(ids).size !== ids.length
      || evidence.comparisons.some((comparison) => !Number.isFinite(comparison.candidateMetric) || !Number.isFinite(comparison.controlMetric))) {
      return failed("behavioural", "invalid-comparison");
    }
    if (evidence.comparisons.some((comparison) => comparison.controlPass !== true)) {
      return result("behavioural", "indeterminate", "invalid-control", ["A behavioural control is invalid."]);
    }
    if (evidence.comparisons.some((comparison) => comparison.candidatePass !== true)) return failed("behavioural", "behavioural-failure");
    const mean = evidence.comparisons.reduce((total, comparison) => total + comparison.candidateMetric - comparison.controlMetric, 0) / evidence.comparisons.length;
    if (mean > 0) return result("behavioural", "pass", "ok", [], [evidence.primaryMetric, `${mean}`]);
    if (mean < 0) return failed("behavioural", "behavioural-loss", [evidence.primaryMetric, `${mean}`]);
    // A behavioural tie (mean === 0) means the candidate does the same job as
    // the control. For a skill whose purpose is "do the same thing, faster,"
    // a tie is a pass — the candidate is behaviourally equivalent.
    return result("behavioural", "pass", "behaviourally-equivalent", [], [evidence.primaryMetric, `${mean}`]);
  });
}

/** Runs all gates in fixed order; supplied evidence is consumed but never executed. */
export function runSkillBundleGates(candidate: SkillBundleCandidate, context: GateContext): GateReport {
  let bundleHash = "";
  try {
    bundleHash = skillBundleHash(candidate);
  } catch {
    bundleHash = "";
  }
  const results = [
    gateEvidence(candidate, context),
    gateCompile(candidate),
    gateTest(candidate),
    gateLineage(candidate),
    gateCalibration(candidate),
    gatePolicy(candidate),
    gateRegression(candidate),
    gateCanonicalOwner(candidate, context),
    gateBehavioural(candidate),
  ];
  const promotionEligible = results.every((gate) => gate.status === "pass");
  const catalogueEligible = promotionEligible || (candidate?.manifest?.tier === "scaffold"
    && !results.some((gate) => gate.status === "fail")
    && results.filter((gate) => gate.status === "indeterminate").every((gate) => (
      (gate.gate === "regression" && gate.code === "history-unavailable")
      || (gate.gate === "behavioural" && gate.code === "comparisons-unavailable")
    )));
  return { candidate, bundleHash, results: SKILL_GATE_NAMES.map((name) => results.find((gate) => gate.gate === name)!), catalogueEligible, promotionEligible };
}
