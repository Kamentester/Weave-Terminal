import { mkdtempSync, rmSync, writeFileSync, mkdirSync } from "fs";
import { join } from "path";
import { tmpdir } from "os";

/**
 * Shared test fixtures for .weave/ data.
 *
 * Creates a temporary directory with a realistic .weave/ tree matching
 * the shapes produced by agent_template.ts and used by all core modules.
 * Each call returns a fresh cwd; cleanup is the caller's responsibility
 * (or use the createTestCwd / cleanupTestCwd pair).
 */

// ── CWD lifecycle ────────────────────────────────────────────────────────────

export function createTestCwd(prefix = "weave-test-"): string {
  return mkdtempSync(join(tmpdir(), prefix));
}

export function cleanupTestCwd(cwd: string): void {
  rmSync(cwd, { recursive: true, force: true });
}

// ── Config ───────────────────────────────────────────────────────────────────

export function writeTestConfig(cwd: string, overrides?: Record<string, unknown>): string {
  const config = {
    agent_name: "weave",
    version: "0.1.0",
    created_at: "2026-07-10T00:00:00.000Z",
    settings: { max_turns: 25, max_memory_size: 5120 },
    ...overrides,
  };
  const dir = join(cwd, ".weave");
  mkdirSync(dir, { recursive: true });
  const path = join(dir, "config.json");
  writeFileSync(path, JSON.stringify(config, null, 2));
  return path;
}

// ── Kernel ───────────────────────────────────────────────────────────────────

export const KERNEL_CONTENT = `# My Rules

These are the rules I follow in every conversation.

## How I work with you

I'm your partner. I bring what I know and I handle what I can, but the decisions that matter are yours.

I tell you what I did, not what I'm about to do.

## How I talk to you

Plain language. No jargon, no waffle.

I keep things short unless you ask for detail.

## What I won't do

I won't delete or overwrite your files without asking.

I won't send anything anywhere except the prompts you give me.

## Custom Rules

no emojis
`;

export function writeTestKernel(cwd: string, content = KERNEL_CONTENT): string {
  const dir = join(cwd, ".weave");
  mkdirSync(dir, { recursive: true });
  const path = join(dir, "kernel.md");
  writeFileSync(path, content);
  return path;
}

// ── Persona ──────────────────────────────────────────────────────────────────

export const PERSONA_CONTENT = `# Who I Am

## Identity

- My name: Weave
- Your name: Don

## How I talk to you

- cool and casual

## What I'm like

- I'm competent and I know things, but I don't show off
- I'm proactive. if I see a better way, I'll suggest it
- I'm honest. if something isn't working, I'll tell you
`;

export function writeTestPersona(cwd: string, content = PERSONA_CONTENT): string {
  const dir = join(cwd, ".weave");
  mkdirSync(dir, { recursive: true });
  const path = join(dir, "persona.md");
  writeFileSync(path, content);
  return path;
}

// ── Memory ───────────────────────────────────────────────────────────────────

export interface MemoryEntry {
  domain: string;
  branch: string;
  body: string;
  status?: "active" | "superseded";
  confidence?: "high" | "medium" | "low";
  created?: string;
  updated?: string;
}

function memoryFile(entry: MemoryEntry): string {
  const fm = [
    "---",
    "type: memory",
    `domain: ${entry.domain}`,
    `branch: ${entry.branch}`,
    `created: ${entry.created ?? "2026-07-10"}`,
    `updated: ${entry.updated ?? "2026-07-10"}`,
    `status: ${entry.status ?? "active"}`,
    `confidence: ${entry.confidence ?? "medium"}`,
    "---",
    "",
    entry.body,
    "",
  ].join("\n");
  return fm;
}

export function writeTestMemory(cwd: string, entries: MemoryEntry[]): void {
  const base = join(cwd, ".weave", "memory");
  for (const entry of entries) {
    const dir = join(base, entry.domain);
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, `${entry.branch}.md`), memoryFile(entry));
  }
}

export function writeTestIndex(cwd: string): void {
  const path = join(cwd, ".weave", "memory", "INDEX.md");
  writeFileSync(path, "# Memory Index\n\nAuto-generated.\n");
}

export function writeTestSchema(cwd: string): void {
  const path = join(cwd, ".weave", "memory", "SCHEMA.md");
  writeFileSync(path, "# Memory Schema\n\nDomains: user, doctrine, failures, knowledge, projects, sources\n");
}

export function writeTestLog(cwd: string): void {
  const path = join(cwd, ".weave", "memory", "log.md");
  writeFileSync(path, "# Memory Log\n\nAuto-generated audit trail.\n");
}

/** Seed all memory domains with one file each. */
export function seedMemoryTree(cwd: string): void {
  const entries: MemoryEntry[] = [
    { domain: "user", branch: "preferences", body: "User prefers brief responses." },
    { domain: "doctrine", branch: "first-principle", body: "# First Principle\n\nDo less." },
    { domain: "failures", branch: "anti-patterns", body: "# Anti-Patterns\n\n- Assuming I know what you want." },
    { domain: "knowledge", branch: "how-memory-works", body: "# How Memory Works\n\nMemory is organised into domains." },
    { domain: "projects", branch: "current", body: "# Current Project\n\nWeave agent framework." },
    { domain: "sources", branch: "project-map", body: "# Project Map\n\narchitecture.md is the project map." },
  ];
  writeTestMemory(cwd, entries);
  writeTestIndex(cwd);
  writeTestSchema(cwd);
  writeTestLog(cwd);
}

// ── Observations ─────────────────────────────────────────────────────────────

export interface ObservationEntry {
  type: string;
  session_id: string;
  summary: string;
  evidence?: string;
  pattern_key: string;
  skill?: string;
  branch?: string;
  links?: string[];
  id?: string;
  timestamp?: string;
}

export function writeTestObservations(cwd: string, entries: ObservationEntry[]): string {
  const dir = join(cwd, ".weave");
  mkdirSync(dir, { recursive: true });
  const path = join(dir, "observations.jsonl");
  const lines = entries.map((e) =>
    JSON.stringify({
      id: e.id ?? `obs_test${Math.random().toString(36).slice(2, 8)}`,
      timestamp: e.timestamp ?? new Date().toISOString(),
      ...e,
    })
  );
  writeFileSync(path, lines.join("\n") + "\n");
  return path;
}

/** A small set of observations covering all types. */
export const SAMPLE_OBSERVATIONS: ObservationEntry[] = [
  {
    type: "correction",
    session_id: "sess_1",
    summary: "User prefers brief responses",
    evidence: "User said: keep it short",
    pattern_key: "correction:user:brief-responses",
    links: [],
  },
  {
    type: "failure",
    session_id: "sess_1",
    summary: "tool 'web_fetch' errored: HTTP 403",
    evidence: "Fetch failed: HTTP 403",
    pattern_key: "failure:general:web-fetch-403",
    links: [],
  },
  {
    type: "success",
    session_id: "sess_1",
    summary: "Successfully compiled TypeScript after fix",
    pattern_key: "success:general:tsc-pass",
    links: [],
  },
  {
    type: "decision",
    session_id: "sess_1",
    summary: "Use flat JSONL for observations, not database",
    pattern_key: "decision:knowledge:flat-jsonl-observations",
    branch: "knowledge",
    links: [],
  },
  {
    type: "preference",
    session_id: "",
    summary: "User prefers no emojis in responses",
    pattern_key: "preference:user:no-emojis",
    links: [],
  },
];

// ── Sessions ─────────────────────────────────────────────────────────────────

export interface SessionEntry {
  session_id: string;
  started_at: string;
  updated_at: string;
  cwd: string;
  model: string;
  summary: string;
  message_count: number;
  files_changed: string[];
  last_user_message: string;
}

export function writeTestSessions(cwd: string, entries: SessionEntry[]): string {
  const dir = join(cwd, ".weave");
  mkdirSync(dir, { recursive: true });
  const path = join(dir, "sessions.jsonl");
  const lines = entries.map((e) => JSON.stringify(e));
  writeFileSync(path, lines.join("\n") + "\n");
  return path;
}

export function writeTestSessionLogs(cwd: string): void {
  const dir = join(cwd, ".weave", "sessions");
  mkdirSync(dir, { recursive: true });
}

/** A minimal session list. */
export const SAMPLE_SESSIONS: SessionEntry[] = [
  {
    session_id: "sess_1",
    started_at: "2026-07-10T00:00:00.000Z",
    updated_at: "2026-07-10T00:01:00.000Z",
    cwd: "/tmp/test",
    model: "gpt-4o",
    summary: "Test session",
    message_count: 4,
    files_changed: [],
    last_user_message: "hello",
  },
];

// ── Skills ───────────────────────────────────────────────────────────────────

export interface SkillEntry {
  name: string;
  description: string;
  trigger: string;
  fast_path: string;
  gates?: string[];
  tier?: string;
  body: string;
}

function skillFile(skill: SkillEntry): string {
  const gates = (skill.gates ?? []).join(", ");
  const fm = [
    "---",
    `name: ${skill.name}`,
    `description: ${skill.description}`,
    `trigger: ${skill.trigger}`,
    `fast_path: ${skill.fast_path}`,
    gates ? `gates: [${gates}]` : "",
    `tier: ${skill.tier ?? "scaffold"}`,
    "---",
    "",
    skill.body,
    "",
  ]
    .filter(Boolean)
    .join("\n");
  return fm;
}

export function writeTestSkill(cwd: string, skill: SkillEntry): string {
  const dir = join(cwd, ".weave", "skills", skill.name);
  mkdirSync(dir, { recursive: true });
  const path = join(dir, "SKILL.md");
  writeFileSync(path, skillFile(skill));
  return path;
}

export const SAMPLE_SKILL: SkillEntry = {
  name: "test-skill",
  description: "A test skill for fixture validation",
  trigger: "test fixture",
  fast_path: "Run the test fixture validation",
  body: "# Test Skill\n\nThis skill validates fixture setup.\n",
};

// ── Subagents ────────────────────────────────────────────────────────────────

export function writeTestSubagentManifest(cwd: string, name = "test-agent"): string {
  const dir = join(cwd, ".weave", "subagents", name);
  mkdirSync(dir, { recursive: true });
  const manifest = `# ${name}

## Identity

- role: recon
- model: (inherit)

## Objectives

- Gather information for the parent agent.

## Directives

- Read-only. Do not modify any files.

## Output Contract

- Return a summary of findings.
`;
  const path = join(dir, "AGENT.md");
  writeFileSync(path, manifest);
  return path;
}

// ── Convenience: full .weave/ tree ───────────────────────────────────────────

export interface FixtureOptions {
  kernel?: string;
  persona?: string;
  memory?: boolean;
  observations?: ObservationEntry[];
  sessions?: SessionEntry[];
  skills?: SkillEntry[];
  subagents?: boolean;
}

/**
 * Create a full .weave/ tree in a fresh temp directory.
 * Returns the cwd path. Caller must call cleanupTestCwd when done.
 */
export function createFullFixture(opts: FixtureOptions = {}): string {
  const cwd = createTestCwd();
  writeTestConfig(cwd);
  writeTestKernel(cwd, opts.kernel);
  writeTestPersona(cwd, opts.persona);

  if (opts.memory !== false) {
    seedMemoryTree(cwd);
  }

  writeTestObservations(cwd, opts.observations ?? SAMPLE_OBSERVATIONS);
  writeTestSessions(cwd, opts.sessions ?? SAMPLE_SESSIONS);
  writeTestSessionLogs(cwd);

  for (const skill of opts.skills ?? [SAMPLE_SKILL]) {
    writeTestSkill(cwd, skill);
  }

  if (opts.subagents !== false) {
    writeTestSubagentManifest(cwd);
  }

  return cwd;
}
