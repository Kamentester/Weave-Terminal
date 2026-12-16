import { compileKernel } from "./kernel.js";
import { buildPersona } from "./persona.js";
import { buildOverlays } from "./context_overlays.js";
import type { CapabilityGraph } from "./capability_graph.js";
import { formatModelBrief } from "./capability_compile.js";
import { existsSync } from "fs";
import { createRuntimePaths } from "./runtime_paths.js";

/**
 * System prompt assembly. boring orchestration.
 *
 * Layers:
 *   1. Kernel (compiled from .weave/kernel.md + learned fundamentals, or default)
 *   2. Persona (identity from profile)
 *   3. Runtime + overlays (learning, skills, agents, memory, cwd, architecture.md)
 *
 * The kernel is compiled, not passed in. compileKernel reads .weave/kernel.md
 * (user's rules) caps at 5KB.
 * No behavioural prose lives in this file.
 */

export interface PromptLayer {
  name: string;
  plane: "kernel" | "persona" | "runtime" | "overlay";
  priority: number;
  content: string;
  source?: string;
  reason?: string;
}

export function buildSystemPrompt(cwd: string, capabilityGraph?: CapabilityGraph): string {
  const layers: PromptLayer[] = [];

  // 1. Kernel. compiled from user's kernel.md + learned fundamentals
  const paths = createRuntimePaths(cwd);
  const hasCustom = existsSync(paths.kernel);
  layers.push({
    name: "kernel",
    plane: "kernel",
    priority: 0,
    content: compileKernel(cwd),
    source: hasCustom ? "compiled" : "builtin",
    reason: hasCustom ? "Compiled from .weave/kernel.md" : "Default kernel",
  });

  // 2. Persona. identity from profile
  const persona = buildPersona();
  if (persona) {
    layers.push({
      name: "persona",
      plane: "persona",
      priority: 10,
      content: persona.content,
      source: "user-profile",
      reason: `Agent: ${persona.agentName}, User: ${persona.userName}`,
    });
  }

  // 3. Overlays. routed context
  const overlays = buildOverlays(cwd);
  for (let i = 0; i < overlays.length; i++) {
    layers.push({
      name: overlays[i].name,
      plane: "overlay",
      priority: 20 + i,
      content: overlays[i].content,
      source: overlays[i].name,
    });
  }

  // 4. Capability brief. What this instance can do, compiled from the live
  // capability graph. Compact by design — a small model gets a paragraph,
  // not a listing. Omitted entirely when no graph is provided.
  if (capabilityGraph) {
    const brief = formatModelBrief(capabilityGraph);
    if (brief) {
      layers.push({
        name: "capabilities",
        plane: "kernel",
        priority: 30,
        content: brief,
        source: "capability-graph",
        reason: "Compiled from the live capability graph",
      });
    }
  }

  // Sort by priority (lower = higher priority = earlier in output)
  layers.sort((a, b) => a.priority - b.priority);

  // Assemble
  return layers.map((l) => l.content).join("\n\n");
}