/**
 * Composition root — the single place where Weave's runtime is assembled.
 *
 * Both entry points (interactive REPL and single-prompt mode) call
 * `composeRuntime` instead of wiring registries by hand. The function:
 *
 *   1. builds the default tool registry and hook registry,
 *   2. compiles one shared capability graph from their live contents,
 *   3. attaches declarers so every later registration (MCP tools, shell
 *      hooks, skill-scoped tools) is reflected into the same graph,
 *   4. fails fast on composition errors (duplicate capability ids).
 *
 * The graph is not a global singleton: each call returns an independent
 * composition, so tests and concurrent sessions never share state.
 */

import { createDefaultRegistry, registerMcpTools } from "../tools/index.js";
import { cliTools } from "./skill_cli.js";
import { taskTools } from "./tasks.js";
import { HookRegistry } from "../hooks/registry.js";
import { registerBuiltins } from "../hooks/builtins.js";
import { loadShellHooks } from "../hooks/shell.js";
import type { Tool } from "./types.js";
import {
  CapabilityGraph,
  toolNodeId,
  hookNodeId,
  CAPABILITY_OWNERS,
} from "./capability_graph.js";
import {
  assembleCapabilityGraph,
  declareTool,
  declareHook,
  declareRoleDefaults,
  declareSubagentManifest,
} from "./capability_compile.js";
import { listManifests, roleDefaults } from "./subagent_manifest.js";
import type { ToolRegistry } from "./registry.js";

export interface RuntimeComposition {
  registry: ToolRegistry;
  hooks: HookRegistry;
  graph: CapabilityGraph;
}

export interface ComposeOptions {
  /** MCP tools already fetched by the caller, registered under the mcp owner. */
  mcpTools?: Tool[];
  /** Shell hook config from .weave config, loaded into the hook registry. */
  shellHooks?: Parameters<typeof loadShellHooks>[0];
}

/**
 * Assemble the runtime. Composition errors throw — a duplicated capability
 * id means two owners claim the same name, which the plan requires us to
 * reject rather than paper over.
 */
export function composeRuntime(cwd: string, options: ComposeOptions = {}): RuntimeComposition {
  const registry = createDefaultRegistry(cwd);
  for (const tool of cliTools(cwd)) registry.register(tool);
  for (const tool of taskTools(cwd)) registry.register(tool);
  const hooks = new HookRegistry();
  registerBuiltins(hooks);
  if (options.shellHooks) loadShellHooks(options.shellHooks, hooks);

  // Compile the graph from what exists so far.
  const mcpTools = options.mcpTools ?? [];
  const { graph, errors } = assembleCapabilityGraph({
    tools: registry.all(),
    hooks: listRegistrations(hooks),
    mcpTools,
  });

  if (errors.length > 0) {
    throw new Error(
      `Capability composition failed:\n${errors.map((e) => `  - ${e.message}`).join("\n")}`
    );
  }

  // Attach declarers so everything registered from now on is reflected.
  // Owner rules: built-in tools stay under the tool registry owner; MCP
  // tools are declared under the mcp owner by registerMcpTools below.
  registry.setCapabilityDeclarer(
    (tool) => {
      const owner = mcpTools.includes(tool) ? CAPABILITY_OWNERS.mcp : CAPABILITY_OWNERS.toolRegistry;
      const errs = declareTool(graph, tool, owner);
      if (errs.length > 0) throw new Error(errs.map((e) => e.message).join("\n"));
    },
    (name) => {
      // Scoped tool disposed: remove only if no other owner claims the id.
      const node = graph.get(toolNodeId(name));
      if (node) graph.removeOwner(node.owner);
    }
  );

  hooks.setCapabilityDeclarer(
    (reg) => {
      const errs = declareHook(graph, reg, CAPABILITY_OWNERS.hookRegistry);
      if (errs.length > 0) throw new Error(errs.map((e) => e.message).join("\n"));
    },
    (id) => {
      const node = graph.get(hookNodeId(id));
      if (node) graph.removeOwner(node.owner);
    }
  );

  // MCP tools join the live registry (and, via the declarer, the graph).
  if (mcpTools.length > 0) registerMcpTools(registry, mcpTools);

  // Declare the subagent vocabulary: built-in role defaults plus any
  // project manifests on disk. Descriptive only — resolveToolScopes still
  // decides effective permission at runtime.
  const subErrors = [
    ...declareRoleDefaults(graph, roleDefaults()),
    ...listManifests(cwd).flatMap((m) => declareSubagentManifest(graph, m)),
  ];
  if (subErrors.length > 0) {
    throw new Error(
      `Capability composition failed:\n${subErrors.map((e) => `  - ${e.message}`).join("\n")}`
    );
  }

  graph.assertValid();
  return { registry, hooks, graph };
}

/** HookRegistry keeps registrations private; read them via a narrow accessor. */
function listRegistrations(
  hooks: HookRegistry
): Array<{ id: string; event: import("../hooks/types.js").HookEvent; priority: number; description?: string }> {
  return hooks.registrations();
}
