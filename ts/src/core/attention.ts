import { existsSync, readFileSync, statSync, readdirSync } from "fs";
import { join } from "path";
import { loadRunState } from "./run_state.js";
import { getObservations } from "./observations.js";
import { listMemory, MAX_MEMORY_SIZE, MEMORY_DIR } from "./memory.js";
import { currentSchemaVersion } from "./memory_migrate.js";

export type AttentionKind =
  | "interrupted-run"
  | "repeated-failure"
  | "stale-goal"
  | "memory-limit"
  | "migration";

export interface AttentionItem {
  kind: AttentionKind;
  title: string;
  severity: number;
  evidence: string[];
}

const MAX_ITEMS = 3;
const MEMORY_WARN_RATIO = 0.85; // warn when memory is 85%+ of limit
const FAILURE_THRESHOLD = 3; // 3+ failures with same key = repeated
const FAILURE_WINDOW_HOURS = 48; // only count failures from the last 48 hours
const STALE_DAYS = 14; // entries older than 14 days = stale

export function detectAttention(cwd: string, now: Date = new Date()): AttentionItem[] {
  const items: AttentionItem[] = [];

  const interrupted = detectInterruptedRun(cwd);
  if (interrupted) items.push(interrupted);

  const failures = detectRepeatedFailures(cwd);
  if (failures) items.push(failures);

  const stale = detectStaleGoal(cwd, now);
  if (stale) items.push(stale);

  const memLimit = detectMemoryLimit(cwd);
  if (memLimit) items.push(memLimit);

  const migration = detectPendingMigration(cwd);
  if (migration) items.push(migration);

  items.sort((a, b) => b.severity - a.severity || a.title.localeCompare(b.title));

  return items.slice(0, MAX_ITEMS);
}

function detectInterruptedRun(cwd: string): AttentionItem | null {
  const run = loadRunState(cwd);
  if (!run) return null;

  if (run.phase === "admitted") return null;

  const evidence: string[] = [`Session ${run.sessionId} interrupted during "${run.phase}" phase`];
  if (run.lastConfirmedAction) {
    evidence.push(`Last confirmed: ${run.lastConfirmedAction}`);
  }
  if (run.uncertainAction) {
    evidence.push(`Uncertain action (${run.uncertainAction.kind}): ${run.uncertainAction.display}`);
  }
  evidence.push(`Original prompt: "${run.prompt.slice(0, 100)}"`);

  return {
    kind: "interrupted-run",
    title: "Interrupted run",
    severity: 8,
    evidence,
  };
}

function detectRepeatedFailures(cwd: string): AttentionItem | null {
  const since = new Date(Date.now() - FAILURE_WINDOW_HOURS * 3600_000).toISOString();
  const failures = getObservations(cwd, { type: "failure", count: 50, since });
  if (failures.length === 0) return null;

  // Internal machinery failures — distiller rejections, admission evidence,
  // mutation validation — are the harness talking to itself. They never
  // belong in first-turn attention, where they only make the model glob for
  // staging files on a greeting.
  const INTERNAL_FAILURE_PREFIXES = new Set(["skill-learning", "skill-gates", "skill-maintenance"]);

  const counts = new Map<string, { count: number; summary: string; evidence: string[] }>();
  for (const f of failures) {
    const second = f.pattern_key.split(":")[1] ?? "";
    if (INTERNAL_FAILURE_PREFIXES.has(second)) continue;
    const existing = counts.get(f.pattern_key);
    if (existing) {
      existing.count++;
    } else {
      counts.set(f.pattern_key, {
        count: 1,
        summary: f.summary,
        evidence: f.evidence ? [f.evidence] : [],
      });
    }
  }

  let worst: { count: number; summary: string; key: string; evidence: string[] } | null = null;
  for (const [key, data] of counts) {
    if (data.count >= FAILURE_THRESHOLD && (!worst || data.count > worst.count)) {
      worst = { count: data.count, summary: data.summary, key, evidence: data.evidence };
    }
  }

  if (!worst) return null;

  return {
    kind: "repeated-failure",
    title: "Repeated failure",
    severity: 6,
    evidence: [
      `${worst.summary} (${worst.count} occurrences)`,
      `Pattern: ${worst.key}`,
      ...worst.evidence.slice(0, 2),
    ],
  };
}

/**
 * A project file goes stale only if it holds content. Strip the markdown
 * scaffolding — headings, bullet markers, italic instruction lines — and
 * count what is left. The seeded template (heading + italic hint + empty
 * sections) is structure without goals, and flagging it as stale costs a
 * turn discovering there is nothing there.
 */
function hasSubstantiveContent(body: string): boolean {
  const prose = body
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line && !line.startsWith("#"))
    .filter((line) => !/^[-*]\s*$/.test(line))
    // Italic instruction lines wrap their whole line in * or _; check them
    // before bullet markers are stripped, or the wrapper is lost.
    .filter((line) => !/^\*[^*].*\*$/.test(line) && !/^_[^_].*_$/.test(line))
    .map((line) => line.replace(/^[-+]\s+/, "").trim())
    .filter(Boolean)
    .join(" ");
  return prose.split(/\s+/).filter(Boolean).length >= 3;
}

function detectStaleGoal(cwd: string, now: Date): AttentionItem | null {
  const projects = listMemory(cwd, "projects");
  if (projects.length === 0) return null;

  const staleThreshold = new Date(now.getTime() - STALE_DAYS * 24 * 60 * 60 * 1000);
  const staleFiles: Array<{ path: string; stale: string }> = [];

  for (const file of projects) {
    if (file.frontmatter.updated) {
      const updated = new Date(file.frontmatter.updated);
      if (updated < staleThreshold && hasSubstantiveContent(file.body)) {
        staleFiles.push({ path: file.path, stale: `(updated ${file.frontmatter.updated})` });
      }
    }
  }

  if (staleFiles.length === 0) return null;

  return {
    kind: "stale-goal",
    title: "Stale project goals",
    severity: 3,
    evidence: [
      `${staleFiles.length} project goal(s) not updated in ${STALE_DAYS}+ days`,
      // Name the cwd-relative memory path so the model reads the file
      // directly instead of globbing for *goal*.
      ...staleFiles.slice(0, 3).map((s) => `${MEMORY_DIR}/${s.path} ${s.stale}`),
    ],
  };
}

function detectMemoryLimit(cwd: string): AttentionItem | null {
  const allFiles = listMemory(cwd);
  if (allFiles.length === 0) return null;

  const nearLimit: string[] = [];
  for (const file of allFiles) {
    const ratio = file.size / MAX_MEMORY_SIZE;
    if (ratio >= MEMORY_WARN_RATIO) {
      const pct = Math.round(ratio * 100);
      nearLimit.push(`${file.frontmatter.domain}/${file.frontmatter.branch} (${pct}% full)`);
    }
  }

  if (nearLimit.length === 0) return null;

  return {
    kind: "memory-limit",
    title: "Memory near limit",
    severity: 4,
    evidence: [
      `${nearLimit.length} file(s) at ${Math.round(MEMORY_WARN_RATIO * 100)}%+ of ${MAX_MEMORY_SIZE / 1024}KB limit`,
      ...nearLimit.slice(0, 3),
    ],
  };
}

function detectPendingMigration(cwd: string): AttentionItem | null {
  const memDir = join(cwd, MEMORY_DIR);
  if (!existsSync(memDir)) return null;

  const targetVersion = currentSchemaVersion();
  if (targetVersion <= 1) return null; // no migrations registered

  const needMigration: string[] = [];

  for (const domain of readdirSync(memDir, { withFileTypes: true })) {
    if (!domain.isDirectory()) continue;
    const domainDir = join(memDir, domain.name);
    for (const file of readdirSync(domainDir)) {
      if (!file.endsWith(".md")) continue;
      const fullPath = join(domainDir, file);
      try {
        const raw = readFileSync(fullPath, "utf-8");
        const fmMatch = raw.match(/^---\n([\s\S]*?)\n---/);
        if (!fmMatch) continue;
        const versionMatch = fmMatch[1].match(/schema_version:\s*(\d+)/);
        const version = versionMatch ? parseInt(versionMatch[1], 10) : 1;
        if (version < targetVersion) {
          needMigration.push(`${domain.name}/${file} (v${version} → v${targetVersion})`);
        }
      } catch {
      }
    }
  }

  if (needMigration.length === 0) return null;

  return {
    kind: "migration",
    title: "Pending memory migration",
    severity: 2,
    evidence: [
      `${needMigration.length} file(s) need migration to v${targetVersion}`,
      ...needMigration.slice(0, 3),
    ],
  };
}
