import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";

import {
  CapabilityGraph,
  toolNodeId,
  hookNodeId,
  skillNodeId,
  effectNodeId,
} from "../../src/core/capability_graph.js";
import {
  assembleCapabilityGraph,
  declareSkill,
  declareTool,
  formatCapabilities,
  formatModelBrief,
} from "../../src/core/capability_compile.js";
import { composeRuntime } from "../../src/core/compose.js";
import { ToolRegistry } from "../../src/core/registry.js";
import { HookRegistry } from "../../src/hooks/registry.js";
import { RuntimeSkillApi } from "../../src/core/skills.js";
import type { Tool } from "../../src/core/types.js";

function fakeTool(name: string, sideEffect: "none" | "read" | "write" | "shell" | "network" = "read"): Tool {
  return {
    name,
    description: `fake ${name}`,
    parameters: { type: "object", properties: {} },
    safety: { side_effect: sideEffect, permission: "allow", reason: "test" },
    run: async () => ({ status: "ok", output: "ok" }),
  };
}

// ── Core graph semantics ────────────────────────────────────────────────────

test("graph rejects duplicate node ids", () => {
  const g = new CapabilityGraph();
  assert.equal(g.addNode({ id: "tool:x", kind: "tool", label: "x", owner: "a" }), null);
  const err = g.addNode({ id: "tool:x", kind: "tool", label: "x", owner: "b" });
  assert.equal(err?.kind, "duplicate-node");
});

test("graph validation rejects dangling edges", () => {
  const g = new CapabilityGraph();
  g.addNode({ id: "tool:x", kind: "tool", label: "x", owner: "a" });
  g.addEdge({ kind: "GOVERNED_BY", from: "tool:x", to: "effect:missing" });
  const errors = g.validate();
  assert.equal(errors.length, 1);
  assert.equal(errors[0].kind, "dangling-edge");
  assert.throws(() => g.assertValid(), /missing/);
});

test("removeOwner removes the complete contribution including edges", () => {
  const g = new CapabilityGraph();
  g.addNode({ id: "skill:s", kind: "skill", label: "s", owner: "s" });
  g.addNode({ id: "tool:t", kind: "tool", label: "t", owner: "s" });
  g.addNode({ id: "tool:keep", kind: "tool", label: "k", owner: "other" });
  g.addEdge({ kind: "PROVIDES", from: "skill:s", to: "tool:t" });
  g.addEdge({ kind: "GOVERNED_BY", from: "tool:t", to: "tool:keep" });

  const removed = g.removeOwner("s");
  assert.deepEqual(removed, ["skill:s", "tool:t"]);
  assert.equal(g.has("tool:t"), false);
  assert.equal(g.has("tool:keep"), true);
  // Edges touching removed nodes are gone — no dangling residue
  assert.deepEqual(g.validate(), []);
  assert.equal(g.snapshot().edges.length, 0);
});

test("two identical assemblies produce byte-identical snapshots", () => {
  const assemble = () =>
    assembleCapabilityGraph({
      tools: [fakeTool("read_file"), fakeTool("bash", "shell")],
      hooks: [{ id: "h1", event: "pre_tool_call", priority: 10 }],
    });
  const a = assemble();
  const b = assemble();
  assert.deepEqual(a.errors, []);
  assert.equal(a.graph.toJSON(), b.graph.toJSON());
});

// ── Registry declaration ────────────────────────────────────────────────────

test("tool registry declares nodes and GOVERNED_BY edges", () => {
  const reg = new ToolRegistry();
  reg.register(fakeTool("read_file"));
  reg.register(fakeTool("bash", "shell"));
  const { graph, errors } = assembleCapabilityGraph({ tools: reg.all(), hooks: [] });
  assert.deepEqual(errors, []);

  const tool = graph.get(toolNodeId("bash"));
  assert.equal(tool?.kind, "tool");
  const edges = graph.edgesFrom(toolNodeId("bash"));
  assert.deepEqual(
    edges.map((e) => `${e.kind}:${e.to}`),
    ["GOVERNED_BY:effect:shell"]
  );
  // read tool maps to the read effect
  assert.deepEqual(
    graph.edgesFrom(toolNodeId("read_file")).map((e) => e.to),
    ["effect:read"]
  );
});

test("hook registry declares SUBSCRIBES_TO edges and undeclares on unsubscribe", () => {
  const hooks = new HookRegistry();
  const { graph, errors } = assembleCapabilityGraph({ tools: [], hooks: [] });
  assert.deepEqual(errors, []);

  const reg = hooks; // alias
  reg.setCapabilityDeclarer(
    (r) => {
      graph.addNode({ id: hookNodeId(r.id), kind: "hook", label: r.id, owner: "hook-registry" });
      graph.addEdge({ kind: "SUBSCRIBES_TO", from: hookNodeId(r.id), to: `event:${r.event}` });
    },
    (id) => graph.removeOwner("hook-registry")
  );

  const unsub = reg.on("pre_tool_call", () => null, { id: "my-hook" });
  assert.ok(graph.has(hookNodeId("my-hook")));
  assert.deepEqual(
    graph.edgesFrom(hookNodeId("my-hook")).map((e) => `${e.kind}:${e.to}`),
    ["SUBSCRIBES_TO:event:pre_tool_call"]
  );
  assert.deepEqual(graph.validate(), []);

  unsub();
  // Undeclarer removed the owner contribution
  assert.equal(graph.has(hookNodeId("my-hook")), false);
});

// ── Skill lifecycle ─────────────────────────────────────────────────────────

test("skill api contributes under its owner and dispose removes it all", () => {
  const tools = new ToolRegistry();
  const hooks = new HookRegistry();
  const { graph, errors } = assembleCapabilityGraph({ tools: [], hooks: [] });
  assert.deepEqual(errors, []);

  tools.setCapabilityDeclarer(
    (tool) => {
      const errs = declareTool(graph, tool, "tool-registry");
      if (errs.length) throw new Error(errs[0].message);
    },
    (name) => {
      const node = graph.get(toolNodeId(name));
      if (node) graph.removeOwner(node.owner);
    }
  );
  hooks.setCapabilityDeclarer(
    (r) => {
      graph.addNode({ id: hookNodeId(r.id), kind: "hook", label: r.id, owner: "hook-registry" });
      graph.addEdge({ kind: "SUBSCRIBES_TO", from: hookNodeId(r.id), to: `event:${r.event}` });
    },
    () => {}
  );

  const api = new RuntimeSkillApi(tools, hooks, "/tmp", "sess", "my-skill", graph);
  api.registerTool(fakeTool("skill_tool"));
  api.registerHook({ event: "on_session_start", callback: () => {}, id: "skill-hook" });
  api.registerWorkflow("main", async () => "done");

  // Declare the skill node + PROVIDES edges (what the loop does after load)
  const skillErrors = declareSkill(
    graph,
    { name: "my-skill", trigger: "when testing" },
    api.contributions()
  );
  assert.deepEqual(skillErrors, []);
  assert.deepEqual(graph.validate(), []);

  assert.ok(graph.has(skillNodeId("my-skill")));
  const provides = graph.edgesFrom(skillNodeId("my-skill")).map((e) => e.to).sort();
  assert.deepEqual(provides, [
    "hook:skill-hook",
    "tool:skill_tool",
    "workflow:my-skill:main",
  ]);

  api.dispose();
  // Complete contribution gone — no stale owner residue
  assert.equal(graph.has(skillNodeId("my-skill")), false);
  assert.equal(graph.has(toolNodeId("skill_tool")), false);
  assert.equal(graph.has("workflow:my-skill:main"), false);
  assert.deepEqual(graph.validate(), []);
  // Core vocabulary untouched
  assert.ok(graph.has(effectNodeId("read")));
});

// ── Composition root ────────────────────────────────────────────────────────

test("composeRuntime builds one shared graph from live registries", () => {
  const cwd = mkdtempSync(join(tmpdir(), "weave-cap-"));
  const { registry, hooks, graph } = composeRuntime(cwd);

  // All default tools are declared
  for (const tool of registry.all()) {
    assert.ok(graph.has(toolNodeId(tool.name)), `missing ${tool.name}`);
  }
  // Builtin hooks are declared with SUBSCRIBES_TO edges
  for (const reg of hooks.registrations()) {
    assert.ok(graph.has(hookNodeId(reg.id)), `missing hook ${reg.id}`);
  }
  // Role vocabulary present
  assert.ok(graph.has("role:recon"));
  assert.ok(graph.has("role:worker"));
  assert.deepEqual(graph.validate(), []);
});

test("composeRuntime declares project subagent manifests", () => {
  const cwd = mkdtempSync(join(tmpdir(), "weave-cap-"));
  mkdirSync(join(cwd, ".weave", "subagents", "scout"), { recursive: true });
  writeFileSync(
    join(cwd, ".weave", "subagents", "scout", "AGENT.md"),
    `---\nname: scout\nrole: recon\ndescription: test scout\n---\n\nYou scout.\n`
  );

  const { graph } = composeRuntime(cwd);
  assert.ok(graph.has("subagent:scout"));
  const narrows = graph.edgesFrom("subagent:scout").filter((e) => e.kind === "NARROWS");
  assert.deepEqual(narrows.map((e) => e.to), ["role:recon"]);
  assert.deepEqual(graph.validate(), []);
});

test("composeRuntime rejects duplicate capability composition", () => {
  const cwd = mkdtempSync(join(tmpdir(), "weave-cap-"));
  const { registry, graph } = composeRuntime(cwd);
  // Registering a scoped tool with a name that already exists must fail at
  // the registry level (source of truth), not silently duplicate in the graph.
  const existing = registry.all()[0];
  assert.throws(
    () => registry.registerScoped(fakeTool(existing.name)),
    /collision/i
  );
  assert.ok(graph.has(toolNodeId(existing.name)));
});

// ── Operator view ───────────────────────────────────────────────────────────

test("formatCapabilities groups by owner and exposes validation failures", () => {
  const cwd = mkdtempSync(join(tmpdir(), "weave-cap-"));
  const { graph } = composeRuntime(cwd);
  const out = formatCapabilities(graph);
  assert.match(out, /Capability graph: \d+ nodes, \d+ edges/);
  assert.match(out, /tool-registry \(\d+\):/);
  assert.match(out, /hook-registry \(\d+\):/);
  assert.match(out, /tool:bash -> governed by effect:shell/);

  // A broken graph reports failures instead of hiding them
  const broken = new CapabilityGraph();
  broken.addNode({ id: "tool:x", kind: "tool", label: "x", owner: "a" });
  broken.addEdge({ kind: "GOVERNED_BY", from: "tool:x", to: "effect:nope" });
  const brokenOut = formatCapabilities(broken);
  assert.match(brokenOut, /Validation failures \(1\)/);
  assert.match(brokenOut, /dangling-edge/);
});

// ── Model-facing brief ──────────────────────────────────────────────────────

test("formatModelBrief groups tools by governing effect", () => {
  const cwd = mkdtempSync(join(tmpdir(), "weave-cap-"));
  const { graph } = composeRuntime(cwd);
  const brief = formatModelBrief(graph);

  assert.match(brief, /## What you can do/);
  // permission "allow" tools (read_file, list_dir, glob, grep) cost nothing
  assert.match(brief, /Freely \(no approval\): .*read_file/);
  assert.doesNotMatch(brief, /Needs approval \(read\)/);
  assert.match(brief, /Needs approval \(write\): .*write_file/);
  assert.match(brief, /Needs approval \(shell\): bash/);
  // subagent roles are mentioned as a delegation option
  assert.match(brief, /roles: .*recon/);
  // compact: a default composition stays well under a screenful
  assert.ok(brief.split("\n").length <= 16, `brief too long:\n${brief}`);
});

test("formatModelBrief reflects skills and omits empty categories", () => {
  const { graph, errors } = assembleCapabilityGraph({
    tools: [fakeTool("read_file"), fakeTool("bash", "shell")],
    hooks: [],
  });
  assert.deepEqual(errors, []);
  declareSkill(graph, { name: "deploy", trigger: "when deploying" }, { tools: [], hooks: [], workflows: [] });

  const brief = formatModelBrief(graph);
  assert.match(brief, /Loaded skills: deploy/);
  // no guard hooks registered — the guard line must not appear
  assert.doesNotMatch(brief, /pass through guards/);
});

test("formatModelBrief returns empty for a tool-less graph", () => {
  const g = new CapabilityGraph();
  assert.equal(formatModelBrief(g), "");
});

test("buildSystemPrompt omits the brief without a graph and includes it with one", async () => {
  const { buildSystemPrompt } = await import("../../src/core/system_prompt.js");
  const cwd = mkdtempSync(join(tmpdir(), "weave-cap-"));

  const without = buildSystemPrompt(cwd);
  assert.doesNotMatch(without, /## What you can do/);

  const { graph } = composeRuntime(cwd);
  const withBrief = buildSystemPrompt(cwd, graph);
  assert.match(withBrief, /## What you can do/);
  // kernel and persona content still present — brief is a layer, not a replacement
  assert.ok(withBrief.length > without.length);
});

test("formatModelBrief directives are conditional on graph content", () => {
  // Minimal graph: only a read tool — no edit/write, no guards, no roles,
  // no grep. None of the conditional directives may appear.
  const minimal = assembleCapabilityGraph({ tools: [fakeTool("read_file")], hooks: [] });
  const minBrief = formatModelBrief(minimal.graph);
  assert.doesNotMatch(minBrief, /Prefer edit_file/);
  assert.doesNotMatch(minBrief, /guard blocks/);
  assert.doesNotMatch(minBrief, /Delegate bounded subtasks/);
  assert.doesNotMatch(minBrief, /Use bash for/);

  // Full composition: all directives present.
  const cwd = mkdtempSync(join(tmpdir(), "weave-cap-"));
  const { graph } = composeRuntime(cwd);
  const full = formatModelBrief(graph);
  assert.match(full, /How to work:/);
  assert.match(full, /Locate before you read/);
  assert.match(full, /Prefer edit_file over write_file/);
  assert.match(full, /change the call/);
  assert.match(full, /Delegate bounded subtasks/);
  assert.ok(full.split("\n").length <= 16, `brief too long:\n${full}`);
});
