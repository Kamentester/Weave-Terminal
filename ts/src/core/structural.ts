/**
 * Structural analysis — determines execution shape from prompt.
 * Paired with router.ts for compounded routing: semantic x structural.
 */

export type ExecutionShape =
  | "inline-simple"       // small edit, single file
  | "inline-bounded"      // edit, 2-3 files, clear scope
  | "inline-risky"        // edit to sensitive paths
  | "read-only"           // search, review, explain
  | "subagent";           // broad scope, multi-file, complex

export interface StructuralSignal {
  shape: ExecutionShape;
  mutation_expected: boolean;
  file_targets: string[];
  broad_scope: boolean;
  risky_scope: boolean;
  compact: string;
}

const MUTATION_RE = /\b(implement|add|update|modify|fix|create|write|edit|extract|scaffold|refactor|replace|rewrite|improve|organi[sz]e|translate|delete|remove|rename|move)\b/i;
const FILE_TARGET_RE = /(?<![\w@.-])(?:\/|\.{1,2}\/)?[\w@.-]+(?:\/[\w@.-]+)+/g;
const BROAD_SCOPE_RE = /\b(project-wide|architecture|migration|security|auth|database|schema|concurrency|refactor all|entire codebase)\b/i;
const RISKY_PATHS_RE = /\b(config|\.env|secret|credential|token|password|deploy|ci\/cd|pipeline)\b/i;
const READ_ONLY_RE = /\b(review|explain|audit|check|verify|describe|summari[sz]e|analy[sz]e|compare|what does|how does|find|search|locate|grep)\b/i;

export function analyseStructure(prompt: string): StructuralSignal {
  const mutation_expected = MUTATION_RE.test(prompt);
  const file_targets = (prompt.match(FILE_TARGET_RE) || []).map((path) => path.replace(/[.,;:!?]+$/, "")).slice(0, 5);
  const broad_scope = BROAD_SCOPE_RE.test(prompt);
  const risky_scope = RISKY_PATHS_RE.test(prompt);
  const is_read_only = READ_ONLY_RE.test(prompt) && !mutation_expected;

  let shape: ExecutionShape;
  if (is_read_only) {
    shape = "read-only";
  } else if (risky_scope) {
    shape = "inline-risky";
  } else if (broad_scope || file_targets.length > 3) {
    shape = "subagent";
  } else if (file_targets.length <= 1 && !broad_scope) {
    shape = "inline-simple";
  } else {
    shape = "inline-bounded";
  }

  const parts: string[] = [];
  parts.push(shape);
  if (mutation_expected) parts.push("mutation");
  if (file_targets.length > 0) parts.push(`${file_targets.length} target${file_targets.length > 1 ? "s" : ""}`);
  if (broad_scope) parts.push("broad");
  if (risky_scope) parts.push("risky");

  return {
    shape,
    mutation_expected,
    file_targets,
    broad_scope,
    risky_scope,
    compact: parts.join(", "),
  };
}
