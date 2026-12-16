import { existsSync, readFileSync, writeFileSync, mkdirSync, readdirSync, lstatSync, renameSync, rmSync } from "fs";
import { join, extname, resolve, relative, isAbsolute, basename, dirname } from "path";
import { homedir } from "os";
import { pathToFileURL, fileURLToPath } from "url";
import { createHash } from "crypto";
import { spawnSync } from "child_process";
import type { Tool, ToolResult } from "./types.js";
import { ToolRegistry } from "./registry.js";
import type { HookCallback, HookEvent } from "../hooks/types.js";
import { HookRegistry } from "../hooks/registry.js";
import { recordObservation, type Observation } from "./observations.js";
import { asEnum, asList, asString, parseFrontmatterRaw } from "./frontmatter.js";
import type { CapabilityGraph } from "./capability_graph.js";
import { declareWorkflow } from "./capability_compile.js";

/**
 * Executable skill modules. A skill is JavaScript or TypeScript exporting a
 * JSON-compatible `manifest` and a `register(api)` function. Markdown is never
 * executable; the overlay router alone may inject a bundle's calibration.md as prose.
 */

const USER_SKILLS_DIR = join(homedir(), ".config", "weave", "skills");
const PROJECT_SKILLS_DIR = ".weave/skills";
const LEGACY_SKILL_FILES = ["index.ts", "skill.js"];
const SKILL_TIERS = ["scaffold", "production", "governed"] as const;

/** Filenames for a skill bundle in its directory. The executable stem equals the
 *  skill name so discovery, tests (../<name>.js), and emitted JS all resolve
 *  deterministically. Used by both the skill-learning pipeline and model-authored
 *  skills so the two paths converge on one layout. */
export function skillBundleFiles(name: string) {
  return {
    calibration: `${name}.md`,

    executable: `${name}.ts`,
    emitted: `${name}.js`,
  } as const;
}
const STOPWORDS = new Set([
  "a", "an", "and", "are", "as", "at", "be", "by", "for", "from", "how", "in", "is", "it", "of", "on", "or", "the", "to", "with",
]);

export interface SkillManifest {
  name: string;
  description: string;
  trigger: string;
  fast_path: string;
  gates: string[];
  tier: "scaffold" | "production" | "governed";
}

export interface Skill extends SkillManifest {
  scope: "builtin" | "user" | "project";
  body: string;
  /** Compatibility source used by existing callers. Executable when present, otherwise the contract. */
  source: string;
  executableSource: string | null;
  mdSource: string | null;
  /** Admission bundle hash or selected revision hash when available. */
  version: string | null;
}

export interface SkillSummary {
  name: string;
  description: string;
  fast_path: string;
  tier: string;
  scope: string;
}

export interface SkillHookDefinition {
  event: HookEvent;
  callback: HookCallback;
  id?: string;
  priority?: number;
  description?: string;
}
export interface WorkflowContext {
  prompt: string;
  cwd: string;
  session_id: string;
}
export type SkillWorkflow = (context: WorkflowContext) => string | ToolResult | Promise<string | ToolResult>;
export type SkillObservation = Omit<Observation, "id" | "timestamp" | "session_id">;

export interface SkillApi {
  registerTool?: (tool: Tool) => void;
  registerHook?: (hook: SkillHookDefinition | SkillHookDefinition[]) => void;
  registerWorkflow?: (name: string, run: SkillWorkflow) => void;
  recordObservation?: (observation: SkillObservation) => Observation;
}

export class RuntimeSkillApi implements SkillApi {
  private readonly workflows = new Map<string, SkillWorkflow>();
  private readonly toolDisposers: Array<() => void> = [];
  private readonly hookUnsubscribes: Array<() => void> = [];
  private readonly contributedTools: string[] = [];
  private readonly contributedHooks: string[] = [];
  private disposed = false;

  constructor(
    private readonly tools: ToolRegistry,
    private readonly hooks: HookRegistry,
    readonly cwd: string,
    readonly session_id: string,
    /**
     * Owning skill name. Every tool/hook/workflow registered through this API
     * is contributed to the capability graph under this owner; dispose()
     * removes the complete contribution (nodes plus edges).
     */
    readonly owner: string = "skill",
    private readonly graph?: CapabilityGraph,
  ) {}

  registerTool(tool: Tool): void {
    if (this.disposed) throw new Error("Cannot register tools on a disposed skill API");
    if (!tool || typeof tool.name !== "string" || typeof tool.description !== "string"
      || !tool.parameters || !tool.safety || typeof tool.run !== "function") {
      throw new Error("Skill tools must provide name, description, parameters, safety, and run");
    }
    this.toolDisposers.push(this.tools.registerScoped(tool));
    this.contributedTools.push(tool.name);
    // The scoped registration declares the tool node under the registry's
    // default owner; the skill's PROVIDES edge plus owner re-tag happen when
    // the skill node is declared (see declareSkillContribution).
  }

  registerHook(hook: SkillHookDefinition | SkillHookDefinition[]): void {
    if (this.disposed) throw new Error("Cannot register hooks on a disposed skill API");
    const definitions = Array.isArray(hook) ? hook : [hook];
    for (const d of definitions) {
      const { id, unsubscribe } = this.hooks.onWithId(d.event, d.callback, {
        id: d.id,
        priority: d.priority,
        description: d.description,
      });
      this.hookUnsubscribes.push(unsubscribe);
      this.contributedHooks.push(id);
    }
  }

  registerWorkflow(name: string, run: SkillWorkflow): void {
    if (this.disposed) throw new Error("Cannot register workflows on a disposed skill API");
    if (!name.trim() || typeof run !== "function") {
      throw new Error("Skill workflows require a non-empty name and run function");
    }
    this.workflows.set(name, run);
    if (this.graph) declareWorkflow(this.graph, this.owner, name);
  }

  recordObservation(observation: SkillObservation): Observation {
    return recordObservation(this.cwd, { ...observation, session_id: this.session_id });
  }

  /**
   * Snapshot of what this skill contributed, for declaring the skill node
   * and its PROVIDES edges after module load. Tool/hook nodes are already
   * declared by the registries; this returns their ids.
   */
  contributions(): { tools: string[]; hooks: string[]; workflows: string[] } {
    return {
      tools: [...this.contributedTools],
      hooks: [...this.contributedHooks],
      workflows: [...this.workflows.keys()],
    };
  }

  hasWorkflow(name: string): boolean {
    return this.workflows.has(name);
  }

  async invokeWorkflow(name: string, context: WorkflowContext): Promise<string | ToolResult> {
    const workflow = this.workflows.get(name);
    if (!workflow) throw new Error(`Skill workflow "${name}" is not registered; register it before invoking it.`);
    try {
      return await workflow(context);
    } catch (err) {
      throw new Error(diagnoseWorkflowError(name, err));
    }
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    for (const unsubscribe of this.hookUnsubscribes.reverse()) {
      try { unsubscribe(); } catch { /* continue request-scope cleanup */ }
    }
    for (const disposeTool of this.toolDisposers.reverse()) {
      try { disposeTool(); } catch { /* continue request-scope cleanup */ }
    }
    this.hookUnsubscribes.length = 0;
    this.toolDisposers.length = 0;
    this.workflows.clear();
    // Remove the complete owner contribution — skill node, PROVIDES edges,
    // workflow nodes, and any tool/hook nodes the undeclarers above missed.
    this.graph?.removeOwner(this.owner);
  }
}

/**
 * Diagnose common skill-authoring mistakes and produce actionable feedback.
 *
 * Skill authors (often the model itself writing a skill via create_skill)
 * frequently misunderstand the workflow calling convention. The two most
 * common mistakes:
 *
 * 1. Wrong arity: the workflow function expects `(context, args)` but
 *    invokeWorkflow calls it with a single `WorkflowContext`. The second
 *    parameter is `undefined`, and destructuring it throws:
 *    `Cannot destructure property 'X' of 'args' as it is undefined`.
 *
 * 2. Wrong context shape: the workflow function calls `context.webSearch(...)`
 *    or similar, but `WorkflowContext` only has `{ prompt, cwd, session_id }`.
 *    Tool methods are on the `api` object passed to `register()`, not on the
 *    workflow context.
 *
 * Without this diagnosis the model sees a raw TypeError and has no idea what
 * to fix. With it, the error message tells the model exactly what the correct
 * signature is and how to extract data from the prompt.
 */
function diagnoseWorkflowError(name: string, err: unknown): string {
  const msg = err instanceof Error ? err.message : String(err);

  // Destructuring from undefined — the workflow expected a second parameter.
  // `Cannot destructure property 'location' of 'args' as it is undefined`
  if (/Cannot destructure property .* of '(\w+)' as it is undefined/.test(msg)) {
    const match = msg.match(/of '(\w+)'/);
    const paramName = match ? match[1] : "args";
    return (
      `Skill workflow "${name}" crashed: ${msg}\n\n` +
      `The workflow function receives a SINGLE parameter: a WorkflowContext object ` +
      `{ prompt, cwd, session_id }. It does NOT receive a second '${paramName}' parameter.\n` +
      `Extract arguments from context.prompt instead of destructuring a second parameter.\n` +
      `Correct pattern:\n` +
      `  async function myWorkflow(context) {\n` +
      `    // parse what you need from context.prompt\n` +
      `    const location = context.prompt.match(/in (\\S+)/)?.[1] ?? "";\n` +
      `    // ...\n` +
      `  }\n` +
      `Register it: api.registerWorkflow('my-skill', myWorkflow);`
    );
  }

  // Method not found on context — the workflow called context.webSearch etc.
  // `context.webSearch is not a function`
  const methodMatch = msg.match(/context\.(\w+) is not a function/);
  if (methodMatch) {
    const method = methodMatch[1];
    return (
      `Skill workflow "${name}" crashed: ${msg}\n\n` +
      `WorkflowContext only has { prompt, cwd, session_id }. It does NOT have a '${method}' method.\n` +
      `Tool methods (web_search, web_fetch, etc.) are NOT available on the workflow context.\n` +
      `To use tools inside a workflow, register them as scoped tools via api.registerTool()\n` +
      `in register(), and call them from the workflow. Or restructure the workflow to return\n` +
      `instructions for the model loop to execute tools.\n` +
      `The workflow function itself only receives the conversation context — it cannot call\n` +
      `external tools directly.`
    );
  }

  // Generic fallback — still include the original error.
  return `Skill workflow "${name}" crashed: ${msg}`;
}

function findSkillFile(dir: string, stem: string): string | null {
  for (const ext of ["ts"] as const) {
    const file = join(dir, `${stem}.${ext}`);
    if (existsSync(file)) return file;
  }
  for (const name of LEGACY_SKILL_FILES) {
    const file = join(dir, name);
    if (existsSync(file)) return file;
  }
  return null;
}

function isSkillManifest(value: unknown): value is SkillManifest {
  if (!value || typeof value !== "object") return false;
  const manifest = value as Record<string, unknown>;
  return typeof manifest.name === "string" && manifest.name.length > 0
    && typeof manifest.description === "string" && manifest.description.length > 0
    && typeof manifest.trigger === "string" && manifest.trigger.length > 0
    && typeof manifest.fast_path === "string" && manifest.fast_path.length > 0
    && Array.isArray(manifest.gates) && manifest.gates.every((gate) => typeof gate === "string")
    && typeof manifest.tier === "string" && SKILL_TIERS.includes(manifest.tier as SkillManifest["tier"]);
}

function parseManifest(source: string): SkillManifest | null {
  const match = source.match(/export\s+const\s+manifest\s*=\s*(\{[^;]*\})\s*;/s);
  if (!match) return null;
  try {
    const value: unknown = JSON.parse(match[1]);
    return isSkillManifest(value) ? value : null;
  } catch {
    return null;
  }
}

function hasDisabledMarker(dir: string): boolean {
  try { lstatSync(join(dir, "disabled.json")); return true; }
  catch { return false; }
}

/** Remove the disabled marker, re-enabling a skill. Returns true if a marker was removed. */
export function enableSkill(dir: string): boolean {
  const path = join(dir, "disabled.json");
  if (!existsSync(path)) return false;
  try { rmSync(path); return true; }
  catch { return false; }
}

export function findSkillFeature(dir: string, name: string): string | null {
  // .md-only skills: the "feature" is the .md calibration file
  return findSkillCalibration(dir, name);
}

export function findSkillCalibration(dir: string, name: string): string | null {
  for (const file of [skillBundleFiles(name).calibration, "calibration.md"]) {
    const path = join(dir, file);
    if (existsSync(path)) return path;
  }
  return null;
}

function manifestFromCalibration(dir: string, name: string): SkillManifest | null {
  const path = findSkillCalibration(dir, name);
  if (!path) return null;
  if (!existsSync(path)) return null;
  const parsed = parseFrontmatterRaw(readFileSync(path, "utf-8"));
  if (!parsed) return null;
  const manifest: SkillManifest = {
    name: asString(parsed.fm, "name", ""),
    description: asString(parsed.fm, "description", ""),
    trigger: asString(parsed.fm, "trigger", ""),
    fast_path: asString(parsed.fm, "fast_path", ""),
    gates: asList(parsed.fm, "gates"),
    tier: asEnum(parsed.fm, "tier", SKILL_TIERS, "scaffold"),
  };
  return manifest.name === name && isSkillManifest(manifest) ? manifest : null;
}

function admissionVersion(dir: string): string | null {
  const path = join(dir, "admission.json");
  if (!existsSync(path)) return null;
  try {
    const value = JSON.parse(readFileSync(path, "utf-8")) as { bundleHash?: unknown };
    return typeof value.bundleHash === "string" && /^[0-9a-f]{64}$/.test(value.bundleHash) ? value.bundleHash : null;
  } catch {
    return null;
  }
}

function loadSkillFromDir(dir: string, scope: "user" | "project"): Skill | null {
  if (hasDisabledMarker(dir)) return null;
  const stem = basename(dir);
  let sourceDir = dir;
  let selectedRevision: string | null = null;
  const selector = join(dir, "current.json");
  if (existsSync(selector)) {
    try {
      const value: unknown = JSON.parse(readFileSync(selector, "utf-8"));
      if (!value || typeof value !== "object" || Array.isArray(value)) return null;
      const current = value as Record<string, unknown>;
      const keys = Object.keys(current);
      if (keys.length !== 4
        || !keys.every((key) => ["version", "revision", "eventId", "previousRevision"].includes(key))
        || current.version !== 1
        || typeof current.revision !== "string" || !/^[0-9a-f]{64}$/.test(current.revision)
        || typeof current.eventId !== "string" || !/^[A-Za-z0-9._:-]{1,160}$/.test(current.eventId)
        || (current.previousRevision !== null
          && (typeof current.previousRevision !== "string" || !/^[0-9a-f]{64}$/.test(current.previousRevision)))) return null;
      const revisionsDir = resolve(dir, "revisions");
      const selectedDir = resolve(revisionsDir, current.revision);
      const pathFromRevisions = relative(revisionsDir, selectedDir);
      if (pathFromRevisions === ".." || pathFromRevisions.startsWith("../") || isAbsolute(pathFromRevisions)
        || !lstatSync(revisionsDir).isDirectory() || !lstatSync(selectedDir).isDirectory()) return null;
      sourceDir = selectedDir;
      selectedRevision = current.revision;
    } catch {
      return null;
    }
  }
  const executableSource = findSkillFile(sourceDir, stem);
  const mdSource = findSkillFeature(sourceDir, stem);
  const manifest = executableSource
    ? parseManifest(readFileSync(executableSource, "utf-8"))
    : manifestFromCalibration(sourceDir, stem);
  if (!manifest || (!executableSource && !mdSource)) return null;
  const calibration = findSkillCalibration(sourceDir, stem);
  const body = calibration ? (parseFrontmatterRaw(readFileSync(calibration, "utf-8"))?.body ?? "") : "";
  return {
    ...manifest,
    scope,
    body,
    source: executableSource ?? mdSource ?? "",
    executableSource,
    mdSource,
    version: selectedRevision ?? admissionVersion(sourceDir),
  };
}

function loadSkillsFromDir(dir: string, scope: "user" | "project"): Skill[] {
  if (!existsSync(dir)) return [];
  return readdirSync(dir, { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .map((entry) => loadSkillFromDir(join(dir, entry.name), scope))
    .filter((skill): skill is Skill => skill !== null);
}

function projectSkillsDir(cwd: string): string {
  return join(cwd, PROJECT_SKILLS_DIR);
}

export function getProjectSkillNames(cwd: string = process.cwd()): string[] {
  const dir = projectSkillsDir(cwd);
  if (!existsSync(dir)) return [];
  return readdirSync(dir, { withFileTypes: true })
    .filter((entry) => entry.isDirectory() && !entry.name.startsWith("."))
    .map((entry) => entry.name)
    .sort();
}

export function getProjectSkills(cwd: string = process.cwd()): Skill[] {
  return getProjectSkillNames(cwd)
    .map((name) => loadSkillFromDir(join(projectSkillsDir(cwd), name), "project"))
    .filter((skill): skill is Skill => skill !== null);
}

export function getSkills(cwd: string = process.cwd()): Skill[] {
  const byName = new Map<string, Skill>();
  for (const skill of loadSkillsFromDir(USER_SKILLS_DIR, "user")) byName.set(skill.name, skill);
  for (const name of getProjectSkillNames(cwd)) {
    const dir = join(projectSkillsDir(cwd), name);
    if (hasDisabledMarker(dir)) {
      byName.delete(name);
      continue;
    }
    const skill = loadSkillFromDir(dir, "project");
    if (skill) byName.set(skill.name, skill);
  }
  return [...byName.values()];
}

export interface ExplicitInvocation {
  type: "skill" | "tool";
  name: string;
  param: string;
}

/** Parse explicit invocation syntax from user input.
 *  "skill: place-disambiguator kejaksan" → { type: "skill", name: "place-disambiguator", param: "kejaksan" }
 *  "tool: grep search-term" → { type: "tool", name: "grep", param: "search-term" }
 *  Returns null if the input doesn't match the pattern.
 */
export function parseExplicitInvocation(input: string): ExplicitInvocation | null {
  const match = input.match(/^\s*(skill|tool):\s*(\S+)\s*(.*)$/i);
  if (!match) return null;
  return {
    type: match[1].toLowerCase() as "skill" | "tool",
    name: match[2],
    param: match[3].trim(),
  };
}

export function getSkill(name: string, cwd: string = process.cwd()): Skill | null {
  const projectDir = join(projectSkillsDir(cwd), name);
  if (hasDisabledMarker(projectDir)) return null;
  return loadSkillFromDir(projectDir, "project") ?? loadSkillFromDir(join(USER_SKILLS_DIR, name), "user");
}

function normalise(text: string): string {
  return text.toLowerCase().replace(/[^a-z0-9]+/g, " ").trim().replace(/\s+/g, " ");
}

function descriptionMatches(prompt: string, description: string): boolean {
  const normalisedPrompt = normalise(prompt);
  const normalisedDescription = normalise(description);
  if (!normalisedPrompt || !normalisedDescription) return false;
  if (normalisedPrompt.includes(normalisedDescription)) return true;

  const promptTokens = new Set(normalisedPrompt.split(" ").filter((token) => token.length >= 3 && !STOPWORDS.has(token)));
  const descriptionTokens = new Set(normalisedDescription.split(" ").filter((token) => token.length >= 3 && !STOPWORDS.has(token)));
  let matches = 0;
  for (const token of descriptionTokens) {
    if (promptTokens.has(token)) matches += 1;
  }
  return descriptionTokens.size >= 2
    && matches >= 2
    && matches / descriptionTokens.size >= 0.6;
}

export function matchRelevantSkill(prompt: string, cwd: string = process.cwd()): Skill | null {
  const matches = getSkills(cwd).flatMap((skill) => {
    let triggerMatches = false;
    try {
      triggerMatches = new RegExp(skill.trigger, "i").test(prompt);
    } catch {
      // Invalid triggers are deterministic non-matches.
    }
    if (triggerMatches) return [{ skill, rank: 2 }];
    return descriptionMatches(prompt, skill.description) ? [{ skill, rank: 1 }] : [];
  });
  matches.sort((a, b) => b.rank - a.rank
    || (a.skill.scope === "project" ? -1 : 0) - (b.skill.scope === "project" ? -1 : 0)
    || a.skill.name.localeCompare(b.skill.name));
  return matches[0]?.skill ?? null;
}

export function safeName(name: string): string {
  const normalised = name.trim().toLowerCase().replace(/[^a-z0-9_-]+/g, "-").replace(/^-+|-+$/g, "");
  if (!normalised) throw new Error("Skill name must contain a letter or number");
  return normalised;
}

function moduleSource(manifest: SkillManifest): string {
  return `/** Executable Weave skill. Keep deterministic procedure in register(). */\n`
    + `export const manifest = ${JSON.stringify(manifest)};\n\n`
    + `export function register(api) {\n`
    + `  // Register tools, hooks, or a native workflow through the supplied API.\n`
    + `  return api;\n`
    + `}\n`;
}

export function createSkill(
  name: string,
  description: string,
  trigger: string,
  fast_path: string,
  gates: string[] = [],
  scope: "user" | "project" = "project"
): Skill {
  const canonicalName = safeName(name);
  const baseDir = scope === "project"
    ? join(PROJECT_SKILLS_DIR, canonicalName)
    : join(USER_SKILLS_DIR, canonicalName);
  mkdirSync(baseDir, { recursive: true });
  const manifest: SkillManifest = {
    name: canonicalName,
    description: description || `Executable workflow for ${canonicalName}`,
    trigger: trigger || canonicalName,
    fast_path: fast_path || "Run the registered deterministic workflow.",
    gates,
    tier: "scaffold",
  };
  const source = join(baseDir, skillBundleFiles(canonicalName).executable);
  writeFileSync(source, moduleSource(manifest), "utf-8");
  return {
    ...manifest,
    scope,
    body: "",
    source,
    executableSource: source,
    mdSource: null,
    version: null,
  };
}

/** Load and register an executable skill. Markdown and unknown extensions fail closed. */
/** Compile a .ts skill source to a cached .js next to it and return the cache path.
 *  The bundle ships only .ts; the .js is a runtime artefact (gitignored .cache/),
 *  recompiled only when the source hash changes. .js is reserved for the workflow
 *  layer, so it never lives in the shipped bundle. */
function compileSkillToCache(source: string): string {
  const sourceDir = dirname(source);
  const stem = basename(source, extname(source));
  const content = readFileSync(source, "utf-8");
  const hash = createHash("sha256").update(content).digest("hex").slice(0, 16);
  const cacheDir = join(sourceDir, ".cache");
  const cached = join(cacheDir, `${stem}.${hash}.js`);
  if (existsSync(cached) && existsSync(join(cacheDir, "package.json"))) return cached;
  mkdirSync(cacheDir, { recursive: true });
  const runtimeRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..");
  const tsc = join(runtimeRoot, "node_modules", ".bin", "tsc");
  if (!existsSync(tsc)) throw new Error("skill-runtime-no-tsc");
  const args = ["--strict", "--target", "ES2023", "--module", "ESNext", "--moduleResolution", "bundler",
    "--skipLibCheck", "--typeRoots", join(runtimeRoot, "node_modules", "@types"), "--types", "node",
    "--outDir", cacheDir, "--rootDir", sourceDir, source];
  const res = spawnSync(tsc, args, { shell: false, encoding: "utf-8", maxBuffer: 1024 * 1024 });
  if (res.status !== 0) throw new Error(`skill-runtime-compile-failed: ${(res.stdout || res.stderr || "").slice(0, 500)}`);
  const emitted = join(cacheDir, `${stem}.js`);
  if (!existsSync(emitted)) throw new Error("skill-runtime-emit-missing");
  if (existsSync(cached)) rmSync(cached, { force: true });
  renameSync(emitted, cached);
  writeFileSync(join(cacheDir, "package.json"), '{"type":"module"}\n', "utf-8");
  return cached;
}

export async function loadExecutableSkill(file: string, api: SkillApi): Promise<SkillManifest> {
  const ext = extname(file);
  if (ext !== ".js" && ext !== ".ts") {
    throw new Error("Skill logic must be an executable .js or .ts module");
  }
  const target = ext === ".ts" ? compileSkillToCache(file) : file;
  const absolute = resolve(target);
  const loaded: { manifest?: unknown; register?: unknown } = await import(`${pathToFileURL(absolute).href}?v=${Date.now()}`);
  if (typeof loaded.register !== "function" || !isSkillManifest(loaded.manifest)) {
    throw new Error("Skill module must export a complete valid manifest and register(api)");
  }
  await loaded.register(api);
  return loaded.manifest;
}

export interface SkillRevision {
  skill_name: string;
  reason: string;
  change_type: "append" | "replace" | "delete";
  target: string;
  replacement: string;
  timestamp: string;
}

export function proposeRevision(skillName: string, observation: string): SkillRevision | null {
  if (!getSkill(skillName)) return null;
  if (!/fail|error/i.test(observation)) return null;
  return {
    skill_name: skillName,
    reason: "Failure pattern observed",
    change_type: "append",
    target: "register(api)",
    replacement: observation,
    timestamp: new Date().toISOString(),
  };
}

export function applyRevision(revision: SkillRevision): boolean {
  const skill = getSkill(revision.skill_name);
  if (!skill || !existsSync(skill.source)) return false;
  const source = readFileSync(skill.source, "utf-8");
  const note = `\n// Revision ${revision.timestamp}: ${revision.replacement.replace(/\r?\n/g, " ")}\n`;
  writeFileSync(skill.source, source.trimEnd() + note, "utf-8");
  return true;
}

export function getSkillsContext(): string {
  const skills = getSkills();
  if (skills.length === 0) return "";
  const summaries = skills.slice(0, 10)
    .map((skill) => `- ${skill.name} [${skill.scope}/${skill.tier}]: ${skill.description.slice(0, 120)}`);
  return `[Executable skills]\n${summaries.join("\n")}`;
}

export function getSkillSummaries(): SkillSummary[] {
  return getSkills().map((skill) => ({
    name: skill.name,
    description: skill.description,
    fast_path: skill.fast_path,
    tier: skill.tier,
    scope: skill.scope,
  }));
}

export const SKILL_STANDARD = `Skill authoring layout
For repeatable text or JSON work, list project commands with skill_cli. Reuse a matching CLI.
For a missing capability, write a SQL workflow with manage_cli. Probe alternatives on the same synthetic cases. Compose the best steps and publish. Run the verified CLI with skill_cli.
For a failure, inspect the current revision, add regression cases, and compare before publishing. Roll back a bad release. Keep private data out of source and tests.
Markdown states when to use a command and how to call it. Keep logic in executable steps and dependencies. Use create_skill only for legacy modules requiring separate approval.`;
