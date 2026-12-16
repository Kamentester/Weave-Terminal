import { join } from "path";

/**
 * Central runtime path service.
 * 
 * Separates workspace-anchored authored content (kernel, persona, memory,
 * skill definitions) from state-anchored runtime data (sessions, observations,
 * run state, maintenance, maps, assessments, recall, skill history).
 * 
 * In production, both roots default to the same directory (typically cwd).
 * In tests, state root is a unique temp directory so the suite never touches
 * the repository.
 */
export interface RuntimePaths {
  /** Workspace root (authored content). */
  workspace: string;
  /** State root (runtime data). */
  state: string;
  
  // Workspace-anchored (authored content)
  kernel: string;
  persona: string;
  memoryDir: string;
  skillsDir: string;
  
  // State-anchored (runtime data)
  sessionsLog: string;
  sessionsDir: string;
  progressFile: string;
  observationsLog: string;
  observationsArchive: string;
  runState: string;
  maintenanceHistory: string;
  maintenanceState: string;
  mapsDir: string;
  assessmentsDir: string;
  recallLog: string;
  jobsFile: string;
  mailboxFile: string;
  refinementLedger: string;
  
  // Dynamic paths (functions)
  skillHistory: (name: string) => string;
  skillCache: (name: string) => string;
}

/**
 * Construct runtime paths from workspace and optional state root.
 * 
 * @param workspace - Workspace root (where authored content lives)
 * @param state - State root (where runtime data lives). Defaults to the
 *   WEAVE_STATE_ROOT env var when set, otherwise to workspace. The env var is
 *   what makes state relocation structural: a single variable moves every
 *   subsystem's runtime data, so tests and hermetic runs never touch the repo.
 */
export function createRuntimePaths(workspace: string, state?: string): RuntimePaths {
  const stateRoot = state ?? process.env.WEAVE_STATE_ROOT ?? workspace;
  const weaveWorkspace = join(workspace, ".weave");
  const weaveState = join(stateRoot, ".weave");
  
  return {
    workspace,
    state: stateRoot,
    
    // Workspace-anchored
    kernel: join(weaveWorkspace, "kernel.md"),
    persona: join(weaveWorkspace, "persona.md"),
    memoryDir: join(weaveWorkspace, "memory"),
    skillsDir: join(weaveWorkspace, "skills"),
    
    // State-anchored
    sessionsLog: join(weaveState, "sessions.jsonl"),
    sessionsDir: join(weaveState, "sessions"),
    progressFile: join(weaveState, "progress.md"),
    observationsLog: join(weaveState, "observations.jsonl"),
    observationsArchive: join(weaveState, "observations.archive.jsonl"),
    runState: join(weaveState, "run.json"),
    maintenanceHistory: join(weaveState, "self-maintenance-history.jsonl"),
    maintenanceState: join(weaveState, "self-maintenance.json"),
    mapsDir: join(weaveState, "maps"),
    assessmentsDir: join(weaveState, "assessments"),
    recallLog: join(weaveState, "recall.jsonl"),
    jobsFile: join(weaveState, "jobs.json"),
    mailboxFile: join(weaveState, "mailbox.jsonl"),
    refinementLedger: join(weaveState, "refinements.jsonl"),
    
    // Dynamic
    skillHistory: (name) => join(weaveState, "skills", name, "history.jsonl"),
    skillCache: (name) => join(weaveState, "skills", name, ".cache"),
  };
}
