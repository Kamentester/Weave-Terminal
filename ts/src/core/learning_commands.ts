import { createRuntimePaths } from "./runtime_paths.js";
import { getObservations } from "./observations.js";
import { RefinementLedger } from "./refinement_ledger.js";
import type { BannerEvent } from "./banners.js";

export interface LearningCommandResult { lines: string[]; banners: BannerEvent[]; }

export function executeLearningCommand(cwd: string, command: string): LearningCommandResult {
  const paths = createRuntimePaths(cwd);
  const text = command.trim();
  const ledger = new RefinementLedger(paths.refinementLedger);
  const rollback = /^rollback\s+(\S+)$/i.exec(text);
  if (rollback) {
    const record = ledger.rollback(rollback[1], cwd);
    return { lines: [], banners: [ledger.rollbackBanner(record)] };
  }
  if (text === "refinements") {
    return { lines: ledger.list().map((record) => `${record.id.slice(0, 8)} ${record.choice} ${record.edits[0]?.owner ?? "-"}${record.rollbackOf ? ` rollback-of=${record.rollbackOf.slice(0, 8)}` : ""}`), banners: [] };
  }
  const observations = getObservations(cwd, { count: 10 });
  return {
    lines: observations.map((observation) => `  [${observation.type}] ${observation.id.slice(0, 8)} ${observation.summary}`),
    banners: [],
  };
}
