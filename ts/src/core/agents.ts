import { existsSync, readFileSync, writeFileSync, mkdirSync, readdirSync, unlinkSync } from "fs";
import { join } from "path";
import { homedir } from "os";

/**
 * Agent system — authoring, lifecycle, and learning capture.
 * Each agent has its own skills, objectives, memories, knowledge, and experiences.
 */

const AGENTS_DIR = join(homedir(), ".config", "weave", "agents");

export type AgentLifecycle = "persistent" | "ephemeral";

export interface AgentObjective {
  id: string;
  description: string;
  status: "active" | "completed" | "abandoned";
  created: string;
}

export interface AgentMemory {
  id: string;
  content: string;
  source: string;
  timestamp: string;
  tags: string[];
}

export interface AgentExperience {
  id: string;
  task: string;
  what_worked: string[];
  what_failed: string[];
  learnings: string[];
  timestamp: string;
}

export interface AgentDefinition {
  name: string;
  description: string;
  lifecycle: AgentLifecycle;
  type: "recon" | "worker" | "reviewer" | "specialist";
  system_prompt: string;
  skills: string[];
  objectives: AgentObjective[];
  memories: AgentMemory[];
  knowledge: string[];
  experiences: AgentExperience[];
  created: string;
  last_active: string;
  total_runs: number;
  success_rate: number;
}

// ── Agent Authoring Standard ─────────────────────────────────────────────────

export const AGENT_STANDARD = `# Agent Authoring Standard

## Why This Standard Exists

Agents are model-made, model-activated, model-managed. Each agent is a specialised
entity with its own skills, objectives, memories, knowledge, and experiences.
This standard ensures every agent is:
- Focused (one type, one purpose, clear boundaries)
- Self-improving (captures learnings from every run)
- Ephemeral-aware (despawns cleanly, learnings persist)
- Composable (can be orchestrated with other agents)

## Agent Types

Every agent is one of four types:

### recon (Read-Only Explorer)
- Purpose: Find information, locate code, answer questions
- Skills: search, grep, read, analyse
- Boundaries: NEVER edit, write, or modify files
- Output: file paths, line numbers, code snippets, answers
- Memory: stores locations of important code, patterns found

### worker (Executor)
- Purpose: Make changes as instructed
- Skills: edit, write, refactor, implement
- Boundaries: Follow instructions exactly, do not improvise
- Output: files changed, what was done, verification results
- Memory: stores successful patterns, common mistakes

### reviewer (Checker)
- Purpose: Verify work meets criteria
- Skills: review, audit, test, validate
- Boundaries: NEVER make fixes, only report issues
- Output: pass/fail with specific evidence
- Memory: stores common issues, quality patterns

### specialist (Domain Expert)
- Purpose: Handle domain-specific tasks
- Skills: domain-specific knowledge and procedures
- Boundaries: defined per specialist
- Output: domain-specific results
- Memory: stores domain knowledge, edge cases

## Agent Definition Template

\`\`\`markdown
---
name: <agent-name>
description: <one sentence — what this agent does>
lifecycle: <persistent | ephemeral>
type: <recon | worker | reviewer | specialist>
---

# <agent-name>

<One sentence.>

## Objectives

- <objective 1>
- <objective 2>

## Skills

- <skill 1>: <what it can do>
- <skill 2>: <what it can do>

## Boundaries

- <what it must NOT do>
- <what it must NOT do>

## Knowledge

- <domain knowledge>
- <relevant context>

## Memory Protocol

After each run:
1. Capture what worked (successful patterns)
2. Capture what failed (mistakes to avoid)
3. Capture learnings (generalisable insights)
4. Store in agent's memory for future runs
\`\`\`

## Lifecycle Rules

### Persistent Agents
- Exist across sessions
- Accumulate memory and experience over time
- Have explicit objectives that persist
- Examples: main coding agent, memory curator

### Ephemeral Agents
- Created for a specific task
- Despawn after task completes
- Learnings captured to parent or shared memory
- Examples: recon for a specific search, reviewer for a PR

## Memory Capture Protocol

After every run, the agent captures:

1. **What worked**: patterns that succeeded
2. **What failed**: mistakes to avoid
3. **Learnings**: generalisable insights

Ephemeral agents write learnings to:
- Parent agent's memory (if spawned by another agent)
- Shared learnings store (if standalone)

Persistent agents write to their own memory.

## Experience-Driven Improvement

When an agent accumulates enough experience:
1. Identify recurring patterns (3+ successes or failures)
2. Update agent's skills or knowledge
3. Revise system prompt if needed
4. If pattern applies to all agents, promote to shared standard

## Composition Rules

- One agent type per subtask (never mix read and write)
- Sequential: recon before worker before reviewer
- Atomic: one agent, one objective, one goal
- Minimal: one worker for related edits, not one per file`;

// ── Agent CRUD ───────────────────────────────────────────────────────────────

function ensureDir(): void {
  mkdirSync(AGENTS_DIR, { recursive: true });
}

export function getAgents(): AgentDefinition[] {
  if (!existsSync(AGENTS_DIR)) return [];
  const files = readdirSync(AGENTS_DIR).filter(f => f.endsWith(".json"));
  return files.map(f => {
    const data = JSON.parse(readFileSync(join(AGENTS_DIR, f), "utf-8"));
    return data as AgentDefinition;
  });
}

export function getAgent(name: string): AgentDefinition | null {
  const file = join(AGENTS_DIR, `${name}.json`);
  if (!existsSync(file)) return null;
  return JSON.parse(readFileSync(file, "utf-8")) as AgentDefinition;
}

export function saveAgent(agent: AgentDefinition): void {
  ensureDir();
  writeFileSync(join(AGENTS_DIR, `${agent.name}.json`), JSON.stringify(agent, null, 2));
}

export function createAgent(
  name: string,
  description: string,
  type: AgentDefinition["type"],
  lifecycle: AgentLifecycle = "ephemeral",
  systemPrompt?: string
): AgentDefinition {
  const now = new Date().toISOString();
  const agent: AgentDefinition = {
    name,
    description,
    lifecycle,
    type,
    system_prompt: systemPrompt ?? buildDefaultPrompt(type, name, description),
    skills: [],
    objectives: [],
    memories: [],
    knowledge: [],
    experiences: [],
    created: now,
    last_active: now,
    total_runs: 0,
    success_rate: 1.0,
  };
  saveAgent(agent);
  return agent;
}

function buildDefaultPrompt(type: string, name: string, description: string): string {
  const prompts: Record<string, string> = {
    recon: `You are ${name}, a recon agent. ${description}
Rules: Read-only. Find information and report it precisely. Never edit files.`,
    worker: `You are ${name}, a worker agent. ${description}
Rules: Follow instructions exactly. Make smallest changes. Verify your work.`,
    reviewer: `You are ${name}, a reviewer agent. ${description}
Rules: Check work against criteria. Report pass/fail with evidence. Never fix issues.`,
    specialist: `You are ${name}, a specialist agent. ${description}
Rules: Apply domain expertise. Follow established procedures.`,
  };
  return prompts[type] ?? `You are ${name}. ${description}`;
}

// ── Experience Capture ───────────────────────────────────────────────────────

export function captureExperience(
  agentName: string,
  task: string,
  success: boolean,
  output: string
): void {
  const agent = getAgent(agentName);
  if (!agent) return;

  const experience: AgentExperience = {
    id: `exp_${Date.now().toString(36)}`,
    task,
    what_worked: success ? [output.slice(0, 200)] : [],
    what_failed: success ? [] : [output.slice(0, 200)],
    learnings: [],
    timestamp: new Date().toISOString(),
  };

  agent.experiences.push(experience);
  agent.total_runs++;
  agent.success_rate = (agent.success_rate * (agent.total_runs - 1) + (success ? 1 : 0)) / agent.total_runs;
  agent.last_active = new Date().toISOString();

  saveAgent(agent);
}

export function captureMemory(
  agentName: string,
  content: string,
  source: string,
  tags: string[] = []
): void {
  const agent = getAgent(agentName);
  if (!agent) return;

  const memory: AgentMemory = {
    id: `mem_${Date.now().toString(36)}`,
    content,
    source,
    timestamp: new Date().toISOString(),
    tags,
  };

  agent.memories.push(memory);
  saveAgent(agent);
}

// ── Learning Extraction ──────────────────────────────────────────────────────

export function extractLearnings(agentName: string): string[] {
  const agent = getAgent(agentName);
  if (!agent) return [];

  const learnings: string[] = [];

  // Find recurring successes
  const allSuccesses = agent.experiences.flatMap(e => e.what_worked);
  const successCounts = new Map<string, number>();
  for (const s of allSuccesses) {
    successCounts.set(s, (successCounts.get(s) ?? 0) + 1);
  }
  for (const [pattern, count] of successCounts) {
    if (count >= 2) {
      learnings.push(`Recurring success: ${pattern}`);
    }
  }

  // Find recurring failures
  const allFailures = agent.experiences.flatMap(e => e.what_failed);
  const failureCounts = new Map<string, number>();
  for (const f of allFailures) {
    failureCounts.set(f, (failureCounts.get(f) ?? 0) + 1);
  }
  for (const [pattern, count] of failureCounts) {
    if (count >= 2) {
      learnings.push(`Recurring failure: ${pattern}`);
    }
  }

  return learnings;
}

// ── Ephemeral Agent Cleanup ──────────────────────────────────────────────────

export function despawnAgent(agentName: string): { learnings: string[]; memories: AgentMemory[] } {
  const agent = getAgent(agentName);
  if (!agent) return { learnings: [], memories: [] };

  const learnings = extractLearnings(agentName);
  const memories = agent.memories;

  // If persistent, keep the agent but clear experiences
  if (agent.lifecycle === "persistent") {
    agent.experiences = [];
    agent.total_runs = 0;
    agent.success_rate = 1.0;
    saveAgent(agent);
  } else {
    // Ephemeral: delete the agent file
    const file = join(AGENTS_DIR, `${agentName}.json`);
    if (existsSync(file)) {
      unlinkSync(file);
    }
  }

  return { learnings, memories };
}

// ── Context injection ────────────────────────────────────────────────────────

export function getAgentsContext(): string {
  const agents = getAgents();
  if (agents.length === 0) return "";

  const persistent = agents.filter(a => a.lifecycle === "persistent");
  const lines: string[] = [];

  if (persistent.length > 0) {
    lines.push("Persistent agents:");
    for (const a of persistent) {
      const memCount = a.memories.length;
      const expCount = a.experiences.length;
      lines.push(`  - ${a.name} [${a.type}]: ${a.description} (${memCount} memories, ${expCount} experiences, ${Math.round(a.success_rate * 100)}% success)`);
    }
  }

  return lines.length > 0 ? `[Agents]\n${lines.join("\n")}` : "";
}
