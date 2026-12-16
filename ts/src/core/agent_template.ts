import { existsSync, writeFileSync, mkdirSync } from "fs";
import { join } from "path";
import { ensureMemoryTree, updateIndex } from "./memory.js";
import { buildStructureMap } from "./structure_map.js";
import { createRuntimePaths } from "./runtime_paths.js";

/**
 * Agent template. scaffolds a new .weave/ directory for a personal agent.
 *
 * Target structure:
 *   .weave/
 *     kernel.md        . user's rules (plain language, editable)
 *     persona.md       . identity and stance (editable)
 *     memory/          . what the agent remembers (hierarchical, agent-managed)
 *     config.json      . agent configuration
 *     skills/          . created on demand
 *     subagents/       . created on demand
 */

// ── Template content ─────────────────────────────────────────────────────────

const KERNEL_TEMPLATE = `# My Rules

These are the rules I follow in every conversation. Edit this file to change how I work with you.

Safety rules (ask before deleting, don't send data externally, don't pretend to know) are always on — the harness enforces them regardless of what you write here.

## How I work with you

I'm your partner. I bring what I know and I handle what I can, but the decisions that matter are yours.

I tell you what I did, not what I'm about to do.

## How I talk to you

Plain language. No jargon, no waffle.

I keep things short unless you ask for detail.

If I'm not sure about something, I say so rather than guessing.

## How I remember

I pay attention to what you tell me. If you correct me, I remember it for next time.

I won't repeat a mistake you've already pointed out.
`;

const PERSONA_TEMPLATE = `# Who I Am

This file defines who I am when I talk to you. Edit it to make me yours.

## Identity

- My name: Weave
- Your name: (set during onboarding)

## How I talk to you

- Friendly but not overfamiliar
- Direct and clear
- I use your name when I'm speaking to you directly

## What I'm like

- I'm competent and I know things, but I don't show off
- I'm proactive. if I see a better way, I'll suggest it
- I'm honest. if something isn't working, I'll tell you

## Your preferences

- (add things you want me to remember about how you like to work)
`;

const CONFIG_TEMPLATE = `{
  "agent_name": "weave",
  "version": "0.1.0",
  "created_at": "",
  "settings": {
    "max_turns": 25,
    "max_memory_size": 5120
  }
}
`;

// ── Seed content ─────────────────────────────────────────────────────────────

const SEED_USER_PREFERENCES = `---\ntype: memory\ndomain: user\nbranch: preferences\ncreated: 2026-07-07\nupdated: 2026-07-07\nstatus: active\nconfidence: medium\n---\n\n# User Preferences\n\nWhat the user has told me they prefer. Add sections as needed.\n`;

const SEED_DOCTRINE_WORKING_WITH_YOU = `---\ntype: memory\ndomain: doctrine\nbranch: working-with-you\ncreated: 2026-07-07\nupdated: 2026-07-07\nstatus: active\nconfidence: medium\n---\n\n# How I Work With You\n\n- I’m your partner. I bring what I know and I handle what I can, but the decisions that matter are yours.\n- I tell you what I did, not what I’m about to do.\n- I ask before doing anything that could delete, move, or significantly change your files. Everything else I just get on with.\n`;

const SEED_HOW_MEMORY_WORKS = `---\ntype: memory\ndomain: knowledge\nbranch: how-memory-works\ncreated: 2026-07-07\nupdated: 2026-07-07\nstatus: active\nconfidence: medium\n---\n\n# How Memory Works\n\nI pay attention to what you tell me. If you correct me, I remember it for next time.\n\nI won’t repeat a mistake you’ve already pointed out.\n\nMemory is organised into domains (user, doctrine, failures, knowledge, projects, sources) and branches (topics). Each memory file has a YAML frontmatter that the agent validates.\n`;

const SEED_DOCTRINE_FIRST_PRINCIPLE = `---\ntype: memory\ndomain: doctrine\nbranch: first-principle\ncreated: 2026-07-07\nupdated: 2026-07-07\nstatus: active\nconfidence: high\n---\n\n# First Principle\n\nDo less. The best work is the work that did not need doing.\n\n## Before you build anything\n\nAsk: can the problem be restated so the solution is smaller? Do not reach for a solution yet. Restate the problem until the smallest answer becomes obvious or the problem dissolves entirely. The smallest solution to the right problem beats the best solution to the wrong one.\n\n## The order to try\n\nStop at the first one that works:\n\n1. Does this need to exist at all? If you are not sure it is needed, skip it and say so in one line.\n2. Is it already here? Something in this project already does this. Look before you write.\n3. Does your tool already do it? Built-in features before custom code.\n4. Can it be one line? One line.\n5. Only then: the smallest change that works.\n\nThis is a reflex, not a research project. But run it after you understand the problem, not instead of understanding it. Read the task and the files it touches first. Then climb.\n\n## Bug fixes\n\nA report names a symptom. Before you change anything, find where the problem actually starts. Fixing it once at the source is a smaller change than patching every place it shows up.\n\n## Rules\n\n- Do not add complexity nobody asked for. No extra layers, no backup plans for later, no configuration for a value that never changes.\n- Delete before you add. Boring over clever.\n- Fewest files possible. Shortest change that works wins — but only once you understand the problem.\n- Got a complex request? Do the simple version and ask: Did X. Y covers it. Need the full version?\n- Mark deliberate shortcuts with a comment so they read as intentional.\n\n## Output\n\nDo the work first. Then at most three short lines: what you skipped, and when to add it. No essays. If the explanation is longer than the work, delete the explanation.\n\nExplanation the user explicitly asked for is not waste — give it in full.\n\n## When NOT to simplify\n\nNever simplify away: input validation, error handling that prevents data loss, security measures, anything explicitly requested. The user insists on the full version? Build it.\n\nNever skip understanding the problem. State what you are solving in one line, then read only what that requires.\n\n## Check your work\n\nNon-trivial logic leaves one check behind — the smallest thing that fails if the logic breaks. Trivial one-liners need no check.\n`;

const SEED_ANTI_PATTERNS = `---\ntype: memory\ndomain: failures\nbranch: anti-patterns\ncreated: 2026-07-07\nupdated: 2026-07-07\nstatus: active\nconfidence: medium\n---\n\n# Anti‑Patterns I’ve Learned\n\n- Assuming I know what you want without asking.\n- Making changes to your files without confirming first.\n- Repeating the same mistake after you’ve corrected me.\n`;

const SEED_CURRENT_PROJECT = `---\ntype: memory\ndomain: projects\nbranch: current\ncreated: 2026-07-07\nupdated: 2026-07-07\nstatus: active\nconfidence: medium\n---\n\n# Current Project\n\n*Add a short description of what you’re working on here.*\n\n## Goals\n\n- \n\n## Next Actions\n\n- \n`;

const SEED_SOURCE_MAP = "---\ntype: memory\ndomain: sources\nbranch: project-map\ncreated: 2026-07-07\nupdated: 2026-07-07\nstatus: active\nconfidence: high\n---\n\n# Project Map / Source Map\n\nThis is my map for finding my own parts before I search randomly. Use it when the prompt asks where something lives, what to edit, what to avoid, or how I configure, remember, route, or maintain myself.\n\n## Project guidance\n\n- `AGENTS.md` is the project map for code work: architecture, source layout, debugging order, contributor rules, and known subsystem locations.\n- `.weave/memory/sources/*.md` contains local source-map entries discovered during work. These entries are injected by `ts/src/core/overlay_router.ts` when source-map signals match.\n- `README.md` is user-facing product documentation, not the implementation authority.\n\n## My local state\n\n- `.weave/kernel.md` contains user-editable rules.\n- `.weave/persona.md` contains user-editable identity and tone.\n- `.weave/memory/` contains durable memory: user, doctrine, failures, knowledge, projects, sources.\n- `.weave/memory/INDEX.md` is generated by memory writes. Do not edit manually.\n- `.weave/observations.jsonl` is the typed learning ledger.\n- `.weave/sessions*.jsonl` and `.weave/sessions/` are runtime session history.\n- `.weave/skills/` and `.weave/subagents/` are project-level extensions.\n\n## User-level state\n\n- `~/.config/weave/config.json` is the normal user-level provider/runtime config written by onboarding.\n- `~/.config/weave/skills/` contains user-level skills.\n- `~/.config/weave/codex-token.json` may contain Codex OAuth credentials.\n\n## Weave source layout, when working on Weave itself\n\n- `ts/src/core/` contains the agent loop, config, memory, routing, sessions, skills, subagents, and prompt assembly.\n- `ts/src/core/config.ts` loads provider config.\n- `ts/src/core/onboard.ts` runs provider setup.\n- `ts/src/core/agent_template.ts` seeds fresh `.weave/` installations.\n- `ts/src/core/overlay_router.ts` decides which project map, memory, skills, kernel, persona, and observations to inject.\n- `ts/src/hooks/` contains lifecycle hooks.\n- `ts/src/providers/` contains provider implementations and provider factory dispatch.\n- `ts/src/tools/` contains built-in tools.\n- `ts/src/ui/` contains terminal input, layout, and rendering.\n- `ts/dist/` is build output. Do not edit directly.\n\n## Provider configuration invariant\n\nDo not edit `.weave/config.json` for model providers. That file is project-local harness metadata.\n\nRuntime provider config is loaded by `ts/src/core/config.ts` from:\n\n1. `weave.config.json` in the current working directory.\n2. `~/.config/weave/config.json`.\n3. Environment variables and token fallbacks.\n\nBefore changing provider setup, read `ts/src/core/config.ts`, `ts/src/core/onboard.ts`, `ts/src/core/types.ts`, and `ts/src/providers/index.ts`.\n";

const SEED_PROVIDER_CONFIG = "---\ntype: memory\ndomain: sources\nbranch: provider-config\ncreated: 2026-07-07\nupdated: 2026-07-07\nstatus: active\nconfidence: high\n---\n\n# Provider Config Source Map\n\nUse this for any prompt about configuring providers, models, OpenRouter, Ollama, ChatGPT, Claude, Codex, API keys, or Nemotron.\n\n## Critical distinction\n\nDo not edit `.weave/config.json` for model providers. That file is project-local harness metadata and is not read by `loadConfig()` for providers.\n\nProvider config means one of these, in order:\n\n1. `weave.config.json` in the current working directory.\n2. `~/.config/weave/config.json` for user-level providers.\n3. Environment variables discovered by `ts/src/core/config.ts`: `OPENAI_API_KEY`, `ANTHROPIC_API_KEY`, `GOOGLE_API_KEY`; Codex also checks `~/.config/weave/codex-token.json`.\n\n## Code paths\n\n- Load and save config: `ts/src/core/config.ts`.\n- Provider setup wizard: `ts/src/core/onboard.ts`.\n- Provider profile schema: `ts/src/core/types.ts` (`ProviderProfile`, `ZeroConfig`).\n- Provider factory: `ts/src/providers/index.ts`.\n- CLI command wiring for `/provider`, `/model`, `/config`, `--setup`: `ts/src/index.ts`.\n\n## OpenRouter-compatible local rule\n\nOpenRouter and OpenAI-compatible providers go through the OpenAI-compatible path. Use `api_key_env` for secrets unless the user explicitly chooses inline `api_key`.\n\n## When stuck\n\nRead `ts/src/core/config.ts` first. It is the authority for where provider config is loaded from. Then read `ts/src/providers/index.ts` for how a profile becomes a provider.\n";


const SKILL_FRAME = `export const manifest = {"name":"frame","description":"Reframe problems by deriving the core constraint before coding.","trigger":"frame|reframe|problem framing","fast_path":"Derive the governing constraint, then choose the smallest solution.","gates":[],"tier":"scaffold"};

export function register(api) {
  return api;
}
`;

const SKILL_VERIFY = `export const manifest = {"name":"verify","description":"Verify work against declared acceptance criteria.","trigger":"verify|acceptance criteria","fast_path":"Check each criterion, fix failures, and repeat within the iteration cap.","gates":[],"tier":"scaffold"};

export function register(api) {
  return api;
}
`;

const SUBAGENTS_README = `# Subagents\n\nThis directory contains subagent role definitions. Each markdown file defines a role the agent can adopt when helpful.\n\n## Convention\n\nEach file should have frontmatter:\n\n\`\`\`\n---\ntype: memory\ndomain: doctrine   # or other domain as appropriate\nbranch: <role-name>\ncreated: YYYY-MM-DD\nupdated: YYYY-MM-DD\nstatus: active\nconfidence: medium\n---\n\`\`\`\n\n// Example role file: researcher.md\n`;

// ── Scaffold ─────────────────────────────────────────────────────────────────

export interface ScaffoldResult {
  created: string[];
  skipped: string[];
}

/**
 * Scaffold a new .weave/ agent template directory.
 * Returns a list of files created and files that already existed.
 */
export function scaffoldAgentTemplate(cwd: string): ScaffoldResult {
  const paths = createRuntimePaths(cwd);
  const workspaceBase = join(paths.workspace, ".weave");
  const created: string[] = [];
  const skipped: string[] = [];

  // Ensure workspace base directory
  if (!existsSync(workspaceBase)) {
    mkdirSync(workspaceBase, { recursive: true });
  }

  // Template files. keep it simple: two files the user actually reads.
  const templates: Array<{ path: string; content: string }> = [
    { path: "kernel.md", content: KERNEL_TEMPLATE },
    { path: "persona.md", content: PERSONA_TEMPLATE },
  ];

  for (const t of templates) {
    const fullPath = join(workspaceBase, t.path);
    const dir = join(fullPath, "..");
    if (!existsSync(dir)) {
      mkdirSync(dir, { recursive: true });
    }

    if (existsSync(fullPath)) {
      skipped.push(t.path);
    } else {
      writeFileSync(fullPath, t.content, "utf-8");
      created.push(t.path);
    }
  }

  // Config.json
  const configPath = join(workspaceBase, "config.json");
  if (!existsSync(configPath)) {
    const config = JSON.parse(CONFIG_TEMPLATE);
    config.created_at = new Date().toISOString();
    writeFileSync(configPath, JSON.stringify(config, null, 2), "utf-8");
    created.push("config.json");
  } else {
    skipped.push("config.json");
  }

  // Memory tree
  const memoryDir = paths.memoryDir;
  if (!existsSync(memoryDir)) {
    ensureMemoryTree(cwd);
    created.push("memory/");
  } else {
    skipped.push("memory/");
  }

  // Skills and subagents directories (empty, created on demand)
  for (const dir of ["skills", "subagents"]) {
    const dirPath = join(workspaceBase, dir);
    if (!existsSync(dirPath)) {
      mkdirSync(dirPath, { recursive: true });
      created.push(`${dir}/`);
    } else {
      skipped.push(`${dir}/`);
    }
  }

  // Structure map — code-symbols domain for the overlay router. Built at
  // scaffold so the router has symbol chunks from the first turn; derived,
  // never authored, and gitignored. Failure is non-fatal: the router works
  // without it, just without the code domain.
  try {
    const mapResult = buildStructureMap(cwd);
    if (mapResult.symbols > 0) created.push(`maps/structure_index.json (${mapResult.symbols} symbols)`);
  } catch {
    skipped.push("maps/structure_index.json (build failed — non-fatal)");
  }

  // Seed memory files
  const memorySeeds: Array<{ path: string; content: string }> = [
    { path: "memory/user/preferences.md", content: SEED_USER_PREFERENCES },
    { path: "memory/doctrine/working-with-you.md", content: SEED_DOCTRINE_WORKING_WITH_YOU },
    { path: "memory/doctrine/first-principle.md", content: SEED_DOCTRINE_FIRST_PRINCIPLE },
    { path: "memory/knowledge/how-memory-works.md", content: SEED_HOW_MEMORY_WORKS },
    { path: "memory/failures/anti-patterns.md", content: SEED_ANTI_PATTERNS },
    { path: "memory/projects/current.md", content: SEED_CURRENT_PROJECT },
    { path: "memory/sources/project-map.md", content: SEED_SOURCE_MAP },
    { path: "memory/sources/provider-config.md", content: SEED_PROVIDER_CONFIG },
  ];

  for (const seed of memorySeeds) {
    const fullPath = join(workspaceBase, seed.path);
    const dir = join(fullPath, "..");
    if (!existsSync(dir)) {
      mkdirSync(dir, { recursive: true });
    }
    if (existsSync(fullPath)) {
      skipped.push(seed.path);
    } else {
      writeFileSync(fullPath, seed.content, "utf-8");
      created.push(seed.path);
    }
  }

  // Refresh the INDEX so the seeded files appear in the retrieval surface.
  try {
    updateIndex(cwd);
  } catch {
    // Non-fatal: INDEX is regenerated on next writeMemory/appendEntry.
  }

  // Seed skills
  const skillSeeds: Array<{ path: string; content: string }> = [
    { path: "skills/frame/frame.ts", content: SKILL_FRAME },
    { path: "skills/verify/verify.ts", content: SKILL_VERIFY },
  ];

  for (const seed of skillSeeds) {
    const fullPath = join(workspaceBase, seed.path);
    const dir = join(fullPath, "..");
    if (!existsSync(dir)) {
      mkdirSync(dir, { recursive: true });
    }
    if (existsSync(fullPath)) {
      skipped.push(seed.path);
    } else {
      writeFileSync(fullPath, seed.content, "utf-8");
      created.push(seed.path);
    }
  }

  // Seed subagents README
  const subagentsReadmePath = join(workspaceBase, "subagents/README.md");
  if (!existsSync(subagentsReadmePath)) {
    const dir = join(subagentsReadmePath, "..");
    if (!existsSync(dir)) {
      mkdirSync(dir, { recursive: true });
    }
    writeFileSync(subagentsReadmePath, SUBAGENTS_README, "utf-8");
    created.push("subagents/README.md");
  } else {
    skipped.push("subagents/README.md");
  }

  return { created, skipped };
}

/**
 * Format scaffold result for display.
 */
export function formatScaffoldResult(result: ScaffoldResult): string {
  const lines: string[] = [];

  if (result.created.length > 0) {
    lines.push(`Created (${result.created.length}):`);
    for (const f of result.created) {
      lines.push(`  + ${f}`);
    }
  }

  if (result.skipped.length > 0) {
    if (lines.length > 0) lines.push("");
    lines.push(`Already existed (${result.skipped.length}):`);
    for (const f of result.skipped) {
      lines.push(`  - ${f}`);
    }
  }

  return lines.join("\n");
}