/**
 * Capability graph compiler — declarers, assembly and inspection.
 *
 * This module is the only place that knows the whole vocabulary. Registries,
 * the skill lifecycle, subagent manifests and the router each call one
 * declarer here; the composition root calls `createCapabilityComposition`;
 * the operator surface calls `formatCapabilities`. Nothing here executes a
 * capability — the graph is a read model compiled from live registrations.
 */

import type { HookEvent } from "../hooks/types.js";
import {
  CapabilityGraph,
  CAPABILITY_OWNERS,
  effectNodeId,
  eventNodeId,
  hookNodeId,
  policyNodeId,
  roleNodeId,
  routeNodeId,
  skillNodeId,
  subagentNodeId,
  toolNodeId,
  workflowNodeId,
  type CapabilityEdge,
  type CapabilityNode,
  type CapabilityValidationError,
} from "./capability_graph.js";
import { type Tool, type ToolSideEffect } from "./types.js";
import type { SubagentManifest } from "./subagent_manifest.js";
import { roleDefaults } from "./subagent_manifest.js";
import type { Skill } from "./skills.js";

// ── Fixed vocabulary ─────────────────────────────────────────────────────────

const ALL_EVENTS: HookEvent[] = [
  "pre_tool_call",
  "post_tool_call",
  "pre_llm_call",
  "post_llm_call",
  "transform_tool_result",
  "transform_llm_output",
  "on_session_start",
  "on_session_end",
  "pre_verify",
];

const BUILTIN_POLICY = "builtin";

/** Effects in the policy vocabulary, in stable declaration order. */
const EFFECT_ORDER = ["read", "write", "shell", "network", "delegate", "self-edit"] as const;

/** Map a tool's declared side effect onto the policy effect vocabulary.
 *  "none" has no governing effect (always-allowed read-only tools declare
 *  side_effect "none"); the rest map one-to-one. */
function effectsOf(safety: { side_effect: ToolSideEffect }): string[] {
  return safety.side_effect === "none" ? [] : [safety.side_effect];
}

// ── Individual declarers ─────────────────────────────────────────────────────
// Each returns any collision errors instead of throwing, so assembly can
// collect every problem in one validation pass.

export function declarePolicyDescriptors(graph: CapabilityGraph): CapabilityValidationError[] {
  const errors: CapabilityValidationError[] = [];
  const add = (node: CapabilityNode): void => {
    const err = graph.addNode(node);
    if (err) errors.push(err);
  };

  for (const effect of EFFECT_ORDER) {
    add({
      id: effectNodeId(effect),
      kind: "effect",
      label: effect,
      owner: CAPABILITY_OWNERS.policy,
    });
  }

  add({
    id: policyNodeId(BUILTIN_POLICY),
    kind: "policy",
    label: "builtin permission policy",
    owner: CAPABILITY_OWNERS.policy,
  });
  for (const effect of EFFECT_ORDER) {
    graph.addEdge({ kind: "ALLOWS", from: policyNodeId(BUILTIN_POLICY), to: effectNodeId(effect) });
  }

  return errors;
}

export function declareTool(
  graph: CapabilityGraph,
  tool: Pick<Tool, "name" | "safety">,
  owner: string
): CapabilityValidationError[] {
  const id = toolNodeId(tool.name);
  const effects = effectsOf(tool.safety);
  const err = graph.addNode({
    id,
    kind: "tool",
    label: tool.name,
    owner,
    attrs: { effects, side_effect: tool.safety.side_effect, permission: tool.safety.permission },
  });
  if (err) return [err];

  for (const effect of effects) {
    graph.addEdge({ kind: "GOVERNED_BY", from: id, to: effectNodeId(effect) });
  }
  return [];
}

export function declareHook(
  graph: CapabilityGraph,
  hook: { id: string; event: HookEvent; priority: number; description?: string },
  owner: string
): CapabilityValidationError[] {
  const err = graph.addNode({
    id: hookNodeId(hook.id),
    kind: "hook",
    label: hook.id,
    owner,
    attrs: { event: hook.event, priority: hook.priority, description: hook.description },
  });
  if (err) return [err];

  graph.addEdge({ kind: "SUBSCRIBES_TO", from: hookNodeId(hook.id), to: eventNodeId(hook.event) });
  return [];
}

export function declareWorkflow(
  graph: CapabilityGraph,
  owner: string,
  name: string
): CapabilityValidationError[] {
  const err = graph.addNode({
    id: workflowNodeId(owner, name),
    kind: "workflow",
    label: name,
    owner,
  });
  return err ? [err] : [];
}

/**
 * Declare a loaded skill and the contributions it registered through its
 * RuntimeSkillApi. Called when an executable skill's module has been loaded
 * and its api wired; the skill node is the PROVIDES source for its tools,
 * hooks and workflows.
 */
export function declareSkill(
  graph: CapabilityGraph,
  skill: Pick<Skill, "name" | "trigger">,
  contributions: { tools: string[]; hooks: string[]; workflows: string[] }
): CapabilityValidationError[] {
  const errors: CapabilityValidationError[] = [];
  const id = skillNodeId(skill.name);
  const err = graph.addNode({
    id,
    kind: "skill",
    label: skill.name,
    owner: skill.name,
    attrs: { trigger: skill.trigger },
  });
  if (err) {
    errors.push(err);
    return errors;
  }

  for (const tool of contributions.tools) {
    graph.addEdge({ kind: "PROVIDES", from: id, to: toolNodeId(tool) });
  }
  for (const hook of contributions.hooks) {
    graph.addEdge({ kind: "PROVIDES", from: id, to: hookNodeId(hook) });
  }
  for (const workflow of contributions.workflows) {
    graph.addEdge({ kind: "PROVIDES", from: id, to: workflowNodeId(skill.name, workflow) });
  }
  return errors;
}

/**
 * Declare the built-in role vocabulary with each role's default tool scopes
 * as USES_TOOL edges. Role nodes are shared — declareSubagentManifest reuses
 * an existing role node rather than duplicating it.
 */
export function declareRoleDefaults(
  graph: CapabilityGraph,
  roles: Record<string, readonly { tool: string; mode: string }[]>
): CapabilityValidationError[] {
  const errors: CapabilityValidationError[] = [];
  for (const role of Object.keys(roles).sort()) {
    const roleId = roleNodeId(role);
    if (!graph.has(roleId)) {
      const err = graph.addNode({
        id: roleId,
        kind: "role",
        label: role,
        owner: CAPABILITY_OWNERS.subagentManifest,
      });
      if (err) errors.push(err);
    }
    for (const scope of roles[role]) {
      if (scope.mode !== "allow" || scope.tool === "*") continue;
      if (graph.has(toolNodeId(scope.tool))) {
        graph.addEdge({ kind: "USES_TOOL", from: roleId, to: toolNodeId(scope.tool) });
      }
    }
  }
  return errors;
}

export function declareSubagentManifest(
  graph: CapabilityGraph,
  manifest: Pick<SubagentManifest, "name" | "role" | "tools">
): CapabilityValidationError[] {
  const errors: CapabilityValidationError[] = [];
  const add = (node: CapabilityNode): void => {
    const err = graph.addNode(node);
    if (err) errors.push(err);
  };

  const roleId = roleNodeId(manifest.role);
  if (!graph.has(roleId)) {
    add({
      id: roleId,
      kind: "role",
      label: manifest.role,
      owner: CAPABILITY_OWNERS.subagentManifest,
    });
  }

  const agentId = subagentNodeId(manifest.name);
  add({
    id: agentId,
    kind: "subagent",
    label: manifest.name,
    owner: CAPABILITY_OWNERS.subagentManifest,
    attrs: { role: manifest.role },
  });

  graph.addEdge({ kind: "NARROWS", from: agentId, to: roleId });

  for (const scope of manifest.tools ?? []) {
    if (scope.mode !== "allow" || scope.tool === "*") continue;
    // USE_TOOL edges are descriptive: effective permission still comes from
    // resolveToolScopes at runtime. Only declared when the tool node exists
    // so a stale manifest cannot introduce a dangling edge silently.
    if (graph.has(toolNodeId(scope.tool))) {
      graph.addEdge({ kind: "USES_TOOL", from: agentId, to: toolNodeId(scope.tool) });
    }
  }

  return errors;
}

/**
 * Declare an explicit route from the router. Only called where the router
 * already has a definite target (skill, subagent type, or workflow) — no
 * inferred edges are added, per the refactor plan.
 */
export function declareRoute(
  graph: CapabilityGraph,
  name: string,
  target: { kind: "skill" | "subagent" | "workflow"; id: string }
): CapabilityValidationError[] {
  const errors: CapabilityValidationError[] = [];
  const routeId = routeNodeId(name);
  const err = graph.addNode({
    id: routeId,
    kind: "route",
    label: name,
    owner: CAPABILITY_OWNERS.router,
  });
  if (err) errors.push(err);

  const targetId =
    target.kind === "skill"
      ? skillNodeId(target.id)
      : target.kind === "subagent"
        ? subagentNodeId(target.id)
        : workflowNodeId(target.id, target.id);

  if (graph.has(targetId)) {
    graph.addEdge({ kind: "ROUTES_TO", from: routeId, to: targetId });
  }
  return errors;
}

// ── Assembly ─────────────────────────────────────────────────────────────────

export interface CapabilityAssembly {
  graph: CapabilityGraph;
  /** Collision and staleness errors collected during assembly. Empty = sound. */
  errors: CapabilityValidationError[];
}

/**
 * Compile one shared graph from the live contents of the tool and hook
 * registries, plus the fixed policy/event vocabulary. Skills, subagent
 * manifests and routes are declared separately as they load — this function
 * only needs what already exists at composition time.
 */
export function assembleCapabilityGraph(sources: {
  tools: Iterable<Pick<Tool, "name" | "safety">>;
  hooks: Iterable<{ id: string; event: HookEvent; priority: number; description?: string }>;
  mcpTools?: Iterable<Pick<Tool, "name" | "safety">>;
}): CapabilityAssembly {
  const graph = new CapabilityGraph();
  const errors: CapabilityValidationError[] = [];

  errors.push(...declarePolicyDescriptors(graph));

  for (const event of ALL_EVENTS) {
    const err = graph.addNode({
      id: eventNodeId(event),
      kind: "event",
      label: event,
      owner: CAPABILITY_OWNERS.hookRegistry,
    });
    if (err) errors.push(err);
  }

  for (const tool of sources.tools) {
    errors.push(...declareTool(graph, tool, CAPABILITY_OWNERS.toolRegistry));
  }
  for (const tool of sources.mcpTools ?? []) {
    errors.push(...declareTool(graph, tool, CAPABILITY_OWNERS.mcp));
  }
  for (const hook of sources.hooks) {
    errors.push(...declareHook(graph, hook, CAPABILITY_OWNERS.hookRegistry));
  }

  return { graph, errors };
}

// ── Model-facing brief ───────────────────────────────────────────────────────

/**
 * Compact capability summary for the system prompt. The model already sees
 * tool *schemas* in its completion request; what it cannot see is the
 * composition around them — which effects govern which tools, which hooks
 * will fire on its calls, which skills and subagents exist. This brief
 * supplies exactly that, in prose a small model can use, and nothing else.
 *
 * Budget discipline: the brief is capped and loses detail (never whole
 * categories) when it would grow past the cap.
 */
export function formatModelBrief(graph: CapabilityGraph, maxLines = 16): string {
  const snapshot = graph.snapshot();
  const lines: string[] = [];

  const tools = snapshot.nodes.filter((n) => n.kind === "tool");
  const skills = snapshot.nodes.filter((n) => n.kind === "skill");
  const roles = snapshot.nodes.filter((n) => n.kind === "role");
  const hooks = snapshot.nodes.filter((n) => n.kind === "hook");

  if (tools.length === 0) return "";

  // Tools grouped by approval cost — the model needs to know which calls
  // prompt the user, not just which exist. Permission comes from the tool's
  // own safety declaration (allow = free; prompt = approval, grouped by the
  // effect that governs it).
  const byEffect = new Map<string, string[]>();
  const free: string[] = [];
  for (const tool of tools) {
    const permission = (tool.attrs?.permission as string | undefined) ?? "prompt";
    const governed = snapshot.edges.filter((e) => e.from === tool.id && e.kind === "GOVERNED_BY");
    if (permission === "allow" || governed.length === 0) {
      free.push(tool.label);
      continue;
    }
    for (const e of governed) {
      const effect = e.to.replace("effect:", "");
      const list = byEffect.get(effect) ?? [];
      list.push(tool.label);
      byEffect.set(effect, list);
    }
  }

  lines.push("## What you can do");
  if (free.length > 0) {
    lines.push(`Freely (no approval): ${free.sort().join(", ")}.`);
  }
  for (const effect of [...byEffect.keys()].sort()) {
    lines.push(`Needs approval (${effect}): ${byEffect.get(effect)!.sort().join(", ")}.`);
  }

  // Hooks that can block or rewrite the model's calls — worth one line so
  // denials are not a mystery.
  const guards = hooks
    .filter((h) => {
      const sub = snapshot.edges.find((e) => e.from === h.id && e.kind === "SUBSCRIBES_TO");
      return sub && (sub.to === "event:pre_tool_call" || sub.to === "event:transform_tool_result");
    })
    .map((h) => h.label)
    .sort();
  if (guards.length > 0) {
    lines.push(`Your tool calls pass through guards (${guards.join(", ")}) which may block or rewrite them; a block is policy, not a bug — adjust the call.`);
  }

  if (skills.length > 0) {
    lines.push(`Loaded skills: ${skills.map((s) => s.label).sort().join(", ")}.`);
  }
  if (roles.length > 0) {
    lines.push(`You can delegate to subagents with roles: ${roles.map((r) => r.label).sort().join(", ")}; their tool access is narrower than yours by design.`);
  }

  // ── How to use them ────────────────────────────────────────────────────
  // Instructive lines, each conditional on the machinery it names. Never
  // assert a capability the graph does not contain.
  const toolIds = new Set(tools.map((t) => t.id));
  const has = (name: string) => toolIds.has(`tool:${name}`);
  const directives: string[] = [];

  if (has("grep") || has("glob")) {
    directives.push(
      "Locate before you read: use grep/glob to find the right file and line, then read only that range — never read whole files to search them."
    );
  }
  if (has("edit_file") && has("write_file")) {
    directives.push(
      "Prefer edit_file over write_file for existing files: edit the smallest region that carries the change; write_file is for new files only."
    );
  }
  if (has("bash")) {
    directives.push(
      "Use bash for what dedicated tools cannot do; for reading, searching, or editing files the dedicated tools are cheaper and safer."
    );
  }
  if (guards.length > 0) {
    directives.push(
      "When a guard blocks a call, change the call — do not retry it unchanged."
    );
  }
  if (roles.length > 0) {
    directives.push(
      "Delegate bounded subtasks (survey this area, review this diff) to a subagent with a fresh context; keep the judgement calls yourself."
    );
  }

  if (directives.length > 0) {
    lines.push("\nHow to work:");
    for (const d of directives) lines.push(`- ${d}`);
  }

  if (lines.length > maxLines) {
    return lines.slice(0, maxLines).join("\n");
  }
  return lines.join("\n");
}

// ── Inspection ───────────────────────────────────────────────────────────────

/**
 * Operator-facing view: capabilities grouped by owner, validation failures
 * first. Deterministic ordering — owners alphabetical, nodes by id.
 */
export function formatCapabilities(graph: CapabilityGraph): string {
  const lines: string[] = [];
  const errors = graph.validate();
  const { nodes: nodeCount, edges: edgeCount } = graph.size;

  lines.push(`Capability graph: ${nodeCount} nodes, ${edgeCount} edges`);

  if (errors.length > 0) {
    lines.push(`\nValidation failures (${errors.length}):`);
    for (const e of errors) lines.push(`  [${e.kind}] ${e.message}`);
  }

  const snapshot = graph.snapshot();
  const byOwner = new Map<string, CapabilityNode[]>();
  for (const node of snapshot.nodes) {
    const list = byOwner.get(node.owner) ?? [];
    list.push(node);
    byOwner.set(node.owner, list);
  }

  for (const owner of [...byOwner.keys()].sort()) {
    const nodes = byOwner.get(owner)!;
    lines.push(`\n${owner} (${nodes.length}):`);
    for (const node of nodes) {
      const out = snapshot.edges.filter((e) => e.from === node.id);
      const suffix =
        out.length > 0
          ? ` -> ${out.map((e) => `${e.kind === "SUBSCRIBES_TO" ? "on" : e.kind === "GOVERNED_BY" ? "governed by" : e.kind.toLowerCase()} ${e.to}`).join(", ")}`
          : "";
      lines.push(`  ${node.id}${suffix}`);
    }
  }

  return lines.join("\n");
}
