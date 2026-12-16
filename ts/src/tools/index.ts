import type { Tool } from "../core/types.js";
import { ToolRegistry } from "../core/registry.js";
import { readFileTool } from "./read_file.js";
import { writeFileTool } from "./write_file.js";
import { editFileTool } from "./edit_file.js";
import { listDirTool } from "./list_dir.js";
import { bashTool } from "./bash.js";
import { globTool } from "./glob.js";
import { grepTool } from "./grep.js";
import { webSearchTool } from "./web_search.js";
import { webFetchTool } from "./web_fetch.js";
import { recordLearningTool, reduceLearningTool } from "./record_learning.js";
import { createSkillTool } from "./create_skill.js";
import { deleteObservationsTool } from "./delete_observations.js";

export function createDefaultRegistry(cwd: string): ToolRegistry {
  const registry = new ToolRegistry();

  // Read-only tools — always allowed
  registry.register(readFileTool(cwd));
  registry.register(listDirTool(cwd));
  registry.register(globTool(cwd));
  registry.register(grepTool(cwd));

  // Write tools — need permission
  registry.register(writeFileTool(cwd));
  registry.register(editFileTool(cwd));

  // Shell — needs permission
  registry.register(bashTool(cwd));

  // Web tools — need permission (network)
  registry.register(webSearchTool);
  registry.register(webFetchTool);

  // Learning. Observations are append-only; durable changes pass reduction checks.
  registry.register(recordLearningTool(cwd));
  registry.register(reduceLearningTool(cwd));

  // Skill authoring — harness owns layout, model owns content.
  registry.register(createSkillTool(cwd));

  // Deletion with a protocol — scoped, backed up, audited. Never via bash.
  registry.register(deleteObservationsTool(cwd));

  return registry;
}

export function registerMcpTools(registry: ToolRegistry, tools: Tool[]): void {
  for (const tool of tools) {
    registry.register(tool);
  }
}

export { ToolRegistry } from "../core/registry.js";
export type { Tool } from "../core/types.js";
