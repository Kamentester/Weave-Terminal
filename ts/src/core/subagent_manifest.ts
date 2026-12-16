import { existsSync, readFileSync, readdirSync, mkdirSync, writeFileSync } from "fs";
import { join, relative, isAbsolute, resolve } from "path";
import { parseFrontmatterRaw, asString, asEnum } from "./frontmatter.js";

/**
 * Subagent manifest system — markdown as source of truth, TypeScript as schema.
 *
 * Manifest lives at .weave/subagents/<name>/AGENT.md
 * TypeScript type is the compiled/validated form.
 *
 * Tool scopes are enforced at runtime — declarations are not safety.
 */

// ── Types ────────────────────────────────────────────────────────────────────

export type SubagentRole = "recon" | "worker" | "reviewer" | "specialist";

export type ToolName = "read_file" | "write_file" | "edit_file" | "list_dir" | "bash" | "glob" | "grep" | "web_search" | "web_fetch";

export interface ToolScope {
  tool: ToolName | "*";
  mode: "allow" | "deny";
  paths?: string[]; // restrict to specific path patterns
}

export interface SubagentManifest {
  name: string;
  description: string;
  role: SubagentRole;
  model?: string;
  max_steps?: number;
  identity: string; // role as cognitive lens, not job title
  objectives: string[];
  directives: string[];
  gates: string[];
  tools: ToolScope[];
  output_contract?: {
    format: string;
    confidence: string;
    escalation: string;
  };
}

// ── Role defaults ────────────────────────────────────────────────────────────

/**
 * Default tool scopes per role. Manifest can narrow but not widen.
 */
const ROLE_DEFAULTS: Record<SubagentRole, ToolScope[]> = {
  recon: [
    { tool: "read_file", mode: "allow" },
    { tool: "list_dir", mode: "allow" },
    { tool: "glob", mode: "allow" },
    { tool: "grep", mode: "allow" },
    { tool: "web_search", mode: "allow" },
    { tool: "web_fetch", mode: "allow" },
    { tool: "write_file", mode: "deny" },
    { tool: "edit_file", mode: "deny" },
    { tool: "bash", mode: "deny" },
  ],
  worker: [
    { tool: "read_file", mode: "allow" },
    { tool: "list_dir", mode: "allow" },
    { tool: "glob", mode: "allow" },
    { tool: "grep", mode: "allow" },
    { tool: "web_search", mode: "deny" },
    { tool: "web_fetch", mode: "deny" },
    { tool: "write_file", mode: "allow" },
    { tool: "edit_file", mode: "allow" },
    { tool: "bash", mode: "allow" },
  ],
  reviewer: [
    { tool: "read_file", mode: "allow" },
    { tool: "list_dir", mode: "allow" },
    { tool: "glob", mode: "allow" },
    { tool: "grep", mode: "allow" },
    { tool: "web_search", mode: "deny" },
    { tool: "web_fetch", mode: "deny" },
    { tool: "write_file", mode: "deny" },
    { tool: "edit_file", mode: "deny" },
    { tool: "bash", mode: "deny" },
  ],
  specialist: [
    { tool: "read_file", mode: "allow" },
    { tool: "list_dir", mode: "allow" },
    { tool: "glob", mode: "allow" },
    { tool: "grep", mode: "allow" },
    { tool: "web_search", mode: "deny" },
    { tool: "web_fetch", mode: "deny" },
    { tool: "write_file", mode: "deny" },
    { tool: "edit_file", mode: "deny" },
    { tool: "bash", mode: "deny" },
  ],
};

/** Read-only view of role defaults for the capability graph compiler. */
export function roleDefaults(): Record<SubagentRole, readonly ToolScope[]> {
  return ROLE_DEFAULTS;
}

/**
 * Default identity prompts per role.
 */
const ROLE_IDENTITIES: Record<SubagentRole, string> = {
  recon: "You are a reconnaissance agent. Your cognitive lens is discovery — you find information, locate code, trace dependencies. You never modify anything.",
  worker: "You are an execution agent. Your cognitive lens is precision — you make changes exactly as instructed, with the smallest possible diff.",
  reviewer: "You are a review agent. Your cognitive lens is verification — you check work against criteria and report pass/fail with evidence. You never fix issues.",
  specialist: "You are a specialist agent. Your cognitive lens is domain expertise — you apply deep knowledge to a specific problem area.",
};

// ── Scope enforcement ────────────────────────────────────────────────────────

/**
 * Resolve effective tool scopes: role defaults ∩ manifest declaration.
 * Manifest can narrow scope but never widen beyond role defaults.
 */
export function resolveToolScopes(role: SubagentRole, manifestScopes?: ToolScope[]): ToolScope[] {
  const defaults = ROLE_DEFAULTS[role];

  if (!manifestScopes || manifestScopes.length === 0) {
    return defaults;
  }

  // Start with role defaults, apply manifest overrides (narrowing only)
  const resolved = new Map<ToolName | "*", ToolScope>();

  // Start with defaults
  for (const d of defaults) {
    resolved.set(d.tool, { ...d });
  }

  // Apply manifest scopes (only if they narrow)
  for (const m of manifestScopes) {
    const existing = resolved.get(m.tool);
    if (!existing) continue;

    // Can only deny if default allows, or deny more narrowly
    if (m.mode === "deny") {
      resolved.set(m.tool, { tool: m.tool, mode: "deny" });
    } else if (m.mode === "allow" && existing.mode === "allow" && m.paths) {
      // Narrow path scope
      resolved.set(m.tool, { tool: m.tool, mode: "allow", paths: m.paths });
    }
    // Cannot elevate deny → allow (manifest can't widen)
  }

  return Array.from(resolved.values());
}

/**
 * Check if candidate is inside root directory.
 * Uses path.relative to handle trailing slashes and sibling directories correctly.
 */
function isInsidePath(candidate: string, root: string): boolean {
  const resolvedCandidate = resolve(candidate);
  const resolvedRoot = resolve(root);
  const rel = relative(resolvedRoot, resolvedCandidate);
  return rel === "" || (!!rel && !rel.startsWith("..") && !isAbsolute(rel));
}

/**
 * Check if a tool is allowed given effective scopes.
 */
export function isToolAllowed(toolName: string, scopes: ToolScope[], filePath?: string): boolean {
  // Check explicit denials first
  for (const s of scopes) {
    if ((s.tool === toolName || s.tool === "*") && s.mode === "deny") {
      return false;
    }
  }

  // Check explicit allows
  for (const s of scopes) {
    if ((s.tool === toolName || s.tool === "*") && s.mode === "allow") {
      if (s.paths) {
        // If scope declares paths, require a file path for path-bound tools
        if (!filePath) return false;
        return s.paths.some((p) => isInsidePath(filePath, p));
      }
      return true;
    }
  }

  return false;
}

/**
 * Filter a tool registry to only allow scoped tools.
 */
export function createScopedToolList(
  allTools: Array<{ name: string }>,
  scopes: ToolScope[]
): string[] {
  return allTools
    .filter((t) => isToolAllowed(t.name, scopes))
    .map((t) => t.name);
}

// ── Manifest parsing ─────────────────────────────────────────────────────────

/**
 * Parse an AGENT.md manifest file.
 */
export function parseManifest(raw: string): SubagentManifest | null {
  const parsed = parseFrontmatterRaw(raw);
  if (!parsed) return null;
  const { fm, body } = parsed;

  // Parse body sections
  const sections = parseSections(body);

  // Parse max_steps from frontmatter (accept maxSteps or max_steps)
  const rawMaxSteps = asString(fm, "maxSteps") ?? asString(fm, "max_steps");
  const maxSteps = rawMaxSteps ? parseInt(rawMaxSteps, 10) : undefined;
  const validMaxSteps = maxSteps && maxSteps > 0 && !isNaN(maxSteps) ? maxSteps : undefined;

  return {
    name: asString(fm, "name", ""),
    description: asString(fm, "description", ""),
    // role is validated against the allowed set; a typo falls back to worker
    role: asEnum(fm, "role", ["recon", "worker", "reviewer", "specialist"] as const) ?? "worker",
    model: asString(fm, "model"),
    max_steps: validMaxSteps,
    identity: sections.identity ?? asString(fm, "description", ""),
    objectives: sections.objectives,
    directives: sections.directives,
    gates: sections.gates,
    tools: [], // declared in frontmatter as comma-separated, or use defaults
    output_contract: sections.output_contract,
  };
}

function parseSections(body: string): {
  identity: string;
  objectives: string[];
  directives: string[];
  gates: string[];
  output_contract: { format: string; confidence: string; escalation: string } | undefined;
} {
  const sections: Record<string, string[]> = {};
  let currentSection = "";

  for (const line of body.split("\n")) {
    const headerMatch = line.match(/^##\s+(.+)/);
    if (headerMatch) {
      currentSection = headerMatch[1].toLowerCase();
      sections[currentSection] = [];
      continue;
    }
    if (currentSection && line.startsWith("- ")) {
      sections[currentSection].push(line.slice(2).trim());
    }
  }

  let output_contract: { format: string; confidence: string; escalation: string } | undefined;
  const oc = sections["output contract"];
  if (oc && oc.length > 0) {
    const fm = oc.find((l) => l.toLowerCase().startsWith("format:"))?.replace(/^format:\s*/i, "") ?? "";
    const cf = oc.find((l) => l.toLowerCase().startsWith("confidence:"))?.replace(/^confidence:\s*/i, "") ?? "";
    const es = oc.find((l) => l.toLowerCase().startsWith("escalation:"))?.replace(/^escalation:\s*/i, "") ?? "";
    if (fm || cf || es) output_contract = { format: fm, confidence: cf, escalation: es };
  }

  return {
    identity: sections.identity?.join("\n") ?? "",
    objectives: sections.objectives ?? [],
    directives: sections.directives ?? [],
    gates: sections.gates ?? [],
    output_contract,
  };
}

// ── Manifest loading ─────────────────────────────────────────────────────────

const SUBAGENTS_DIR = ".weave/subagents";

/**
 * Load a manifest by name from .weave/subagents/<name>/AGENT.md
 */
export function loadManifest(cwd: string, name: string): SubagentManifest | null {
  const path = join(cwd, SUBAGENTS_DIR, name, "AGENT.md");
  if (!existsSync(path)) return null;

  const raw = readFileSync(path, "utf-8");
  return parseManifest(raw);
}

/**
 * List all available manifests.
 */
export function listManifests(cwd: string): SubagentManifest[] {
  const dir = join(cwd, SUBAGENTS_DIR);
  if (!existsSync(dir)) return [];

  const manifests: SubagentManifest[] = [];
  const entries = readdirSync(dir, { withFileTypes: true })
    .filter((d) => d.isDirectory())
    .map((d) => d.name);

  for (const name of entries) {
    const manifest = loadManifest(cwd, name);
    if (manifest) manifests.push(manifest);
  }

  return manifests;
}

/**
 * Create a default manifest for a role (no file, just the object).
 */
export function defaultManifest(role: SubagentRole, name?: string): SubagentManifest {
  return {
    name: name ?? `${role}-agent`,
    description: `Default ${role} agent`,
    role,
    identity: ROLE_IDENTITIES[role],
    objectives: [],
    directives: [],
    gates: [],
    tools: ROLE_DEFAULTS[role],
  };
}

/**
 * Build the system prompt from a manifest.
 */
export function manifestToPrompt(manifest: SubagentManifest): string {
  const parts: string[] = [];

  parts.push(manifest.identity);

  if (manifest.objectives.length > 0) {
    parts.push(`\n## Objectives\n${manifest.objectives.map((o) => `- ${o}`).join("\n")}`);
  }

  if (manifest.directives.length > 0) {
    parts.push(`\n## Directives\n${manifest.directives.map((d) => `- ${d}`).join("\n")}`);
  }

  if (manifest.gates.length > 0) {
    parts.push(`\n## Gates\n${manifest.gates.map((g) => `- ${g}`).join("\n")}`);
  }

  if (manifest.output_contract) {
    const oc = manifest.output_contract;
    const ocLines = [];
    if (oc.format) ocLines.push(`- Format: ${oc.format}`);
    if (oc.confidence) ocLines.push(`- Confidence: ${oc.confidence}`);
    if (oc.escalation) ocLines.push(`- Escalation: ${oc.escalation}`);
    if (ocLines.length > 0) parts.push(`\n## Output Contract\n${ocLines.join("\n")}`);
  }

  return parts.join("\n");
}
