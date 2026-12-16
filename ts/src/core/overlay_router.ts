/**
 * Targeted overlay injection — mirrors the harness's surface_local_knowledge
 * pipeline, scored lexically instead of by embeddings.
 *
 * Stage 1 — classifyOverlayNeed: cheap deterministic route gate on the prompt.
 *           Skips trivial prompts; otherwise picks which overlay domains to
 *           search and a fuzzy floor. (cf. heuristic.ts)
 * Stage 2 — buildOverlayMaps: chunk architecture.md / global docs by `##` heading
 *           (governance-style: content included for direct injection) and
 *           memory doctrine/failure entries (knowledge-style: name + path,
 *           point to file). Cached per cwd, invalidated by mtime.
 *           (cf. build_map.py)
 * Stage 3 — scoreChunks: the recall.ts scorer (anchor gate + trigram/Jaccard).
 * Stage 4 — formatOverlayMatch + buildOverlayNudge: inject section content for
 *           governance-style, point to file for knowledge-style, with a
 *           `[Local knowledge match]` header carrying the route + scores.
 *           (cf. surface_local_knowledge/index.ts)
 *
 * The scorer is reused verbatim from recall.ts; nothing here re-implements it.
 */

import { existsSync, readFileSync, statSync, readdirSync } from "fs";
import { join } from "path";
import { fileURLToPath } from "url";
import { dirname } from "path";
import { createHash } from "crypto";
import {
  extractAnchors,
  tokenizeStem,
  trigrams,
  scoreAll,
  jaccard,
  type ScoredRecord,
} from "./recall.js";
import { listMemory } from "./memory.js";
import { findSkillCalibration, getSkills, matchRelevantSkill, SKILL_STANDARD } from "./skills.js";
import { cliCatalog } from "./skill_cli.js";
import { analyseStructure } from "./structural.js";
import { getObservations } from "./observations.js";
import { createRuntimePaths } from "./runtime_paths.js";

// ── Domains ──────────────────────────────────────────────────────────────────

export type OverlayDomain = "agents-md" | "global-docs" | "doctrine" | "failures" | "skills" | "kernel" | "persona" | "observations" | "sources" | "code-symbols";

// ── Stage 1: route gate ──────────────────────────────────────────────────────

export interface OverlayRoute {
  mode: "skip" | "normal" | "protocol" | "highRisk";
  domains: OverlayDomain[];
  jaccardFloor: number;
  boosts: Record<string, number>;
  tokenBudget: number;
  reason: string;
}

const TRIVIAL =
  /\b(hi|hello|thanks|thank you|ok|okay|yes|no|yep|nope|typo|rename|format(?:ting)?|capitali[sz]e|lowercase|uppercase)\b/i;
const SIMPLE_LOOKUP = /^\s*(what|who|when|where)\s+(is|are|was|were)\b/i;
const ACTION_WORDS =
  /\b(adopt|extract|search|fetch|scrape|commit|checkpoint|verify|audit|review|edit\w*|write|delete|remove|purge|add|build|implement|fix|change|update|run|test)\b/i;
const SKILL_SIGNALS =
  /\b(adopt|extract|external repo|github\.com|licen[cs]e|provenance|search|web|fetch|scrape|commit|checkpoint|verify|acceptance|audit|review|reason|delegate|build|implement|test|skill|make a skill|create a skill|learn a skill|new skill|author a skill)\b/i;
const PROTOCOL_SIGNALS =
  /\b(protocol|discipline|governance|doctrine|constitution|skill|memory|failure|observation|agent|loop|hook|provider|tool|router|context window|recall)\b/i;
const HIGH_RISK =
  /\b(edit|write|delete|remove|purge|guard|extension|system prompt|kernel|persona|security|token|secret|credential|destructive)\b/i;
const PROJECT_SIGNALS = /\b(project|plan|architecture|repo|substrate|weave|structure|subsystem)\b/i;
const CODE_OR_PATH = /```|(?:^|[\s(,])[\w./-]+\.\w{1,6}(?=[\s),.:;]|$)/;
const DIVERSITY_SIGNALS = /\b(alternatives?|brainstorm|(?:multiple|different|other|various|few|several|many) (?:approaches|options|perspectives|solutions|ways|angles|ideas|directions)|what else|what other|how many (?:ways|approaches)|range of (?:possibilities|options|approaches)|mode collapse|typicality|explore (?:different|various|alternative|options|approaches|broadly))\b|\bour options\b|\bany options\b/i;
const BEHAVIOURAL_SIGNALS = /\b(write|draft|reply|email|cover letter|format|style|tone|short|long|formal|casual|professional|personal|communicate|talk|say|respond|answer|explain|describe|summarise|summarize|how should you|how do you|what are you|who are you|your name|my name|call me)\b/i;
const SOURCE_MAP_SIGNALS = /\b(where.*(?:file|code|source|config|configure|provider|model|test|build|dir|path|things|parts)|which.*(?:file|path|dir|config|provider|model)|(?:config|configure|set up).*(?:provider|model|api key)|(?:fix|maintain|change|update).*(?:yourself|itself|weave|agent|memory|skill|hook|provider|config)|(?:where|what).*(?:your|its).*(?:memory|skills|hooks|config|providers|things|parts)|project map|source map|authoritative|stale|generated file|avoid.*(?:edit|modif|chang)|ignore.*(?:file|dir|path)|what.*(?:edit|avoid|ignore|safe))\b/i;

function unique<T>(items: T[]): T[] {
  return Array.from(new Set(items));
}

function chunkByLine(filePath: string, domain: OverlayDomain, maxLines = 80): OverlayChunk[] {
  if (!existsSync(filePath)) return [];
  const raw = readFileSync(filePath, "utf-8");
  const text = stripFrontmatter(raw);
  const lines = text.split("\n");

  const chunks: OverlayChunk[] = [];
  let currentHeading = "";

  for (const line of lines) {
    const m = line.match(/^#{1,2}\s+(.+)$/);
    if (m) {
      currentHeading = m[1].trim();
      continue;
    }
    const trimmed = line.trim();
    // Skip empty lines, comments, and frontmatter dividers
    if (!trimmed || trimmed.startsWith("<!--") || trimmed.startsWith("---")) continue;
    // Skip lines that are just list markers without content
    if (/^[-*]\s*$/.test(trimmed)) continue;

    // The content injected: heading + line for context
    const content = currentHeading ? `${currentHeading}: ${trimmed}` : trimmed;
    // The scoring text: heading + line (richer signal for the scorer)
    const scoringText = currentHeading ? `${currentHeading} ${trimmed}` : trimmed;

    chunks.push(
      makeChunk(
        `${domain}:${chunks.length}:${currentHeading || "preamble"}`,
        domain,
        currentHeading || "preamble",
        filePath,
        content.slice(0, MAX_CHUNK_CHARS),
        trimmed.slice(0, 160),
      )
    );

    if (chunks.length >= maxLines) break;
  }

  return chunks;
}

export function classifyOverlayNeed(promptText: string): OverlayRoute {
  if (typeof promptText !== "string") {
    return { mode: "skip", domains: [], jaccardFloor: 0.15, boosts: {}, tokenBudget: 0, reason: "non-string prompt" };
  }
  const text = promptText.trim();
  if (text.length < 3) {
    return { mode: "skip", domains: [], jaccardFloor: 0.15, boosts: {}, tokenBudget: 0, reason: "empty or tiny prompt" };
  }
  if (SIMPLE_LOOKUP.test(text) && !ACTION_WORDS.test(text) && !SOURCE_MAP_SIGNALS.test(text) && !DIVERSITY_SIGNALS.test(text)) {
    return { mode: "skip", domains: [], jaccardFloor: 0.15, boosts: {}, tokenBudget: 0, reason: "simple lookup question" };
  }

  const reasons: string[] = [];
  const domains: OverlayDomain[] = [];
  const boosts: Record<string, number> = {};
  let score = 0;

  const addBoost = (name: string, amount = 0.1): void => {
    boosts[name] = Math.max(boosts[name] ?? 0, amount);
  };

  if (SKILL_SIGNALS.test(text)) {
    score += 2;
    domains.push("skills");
    reasons.push("skill/action language");
  }
  // Per-skill boosts: signal-specific relevance weighting on top of lexical score
  if (/\bverify|acceptance\b/i.test(text)) addBoost("verify", 0.12);
  if (/\bframe|reframe|problem framing\b/i.test(text)) addBoost("frame", 0.12);
  if (/\badopt|extract|external repo|github\.com|provenance\b/i.test(text)) {
    addBoost("code-adoption", 0.12);
    addBoost("extract-external-pattern", 0.12);
  }
  if (/\bcheckpoint|commit\b/i.test(text)) addBoost("checkpoint", 0.1);
  if (/\breason|trade[- ]?off|deduce|evaluate\b/i.test(text)) addBoost("reason", 0.08);

  if (PROTOCOL_SIGNALS.test(text)) {
    score += 2;
    domains.push("agents-md", "doctrine", "skills", "kernel", "persona", "sources");
    reasons.push("protocol/architecture language");
  }
  if (HIGH_RISK.test(text)) {
    score += 3;
    domains.push("agents-md", "doctrine", "failures", "observations", "sources");
    reasons.push("high-risk action language");
  }
  if (PROJECT_SIGNALS.test(text)) {
    score += 1;
    domains.push("global-docs", "agents-md");
    reasons.push("project/architecture language");
  }
  if (DIVERSITY_SIGNALS.test(text)) {
    score += 1;
    domains.push("agents-md", "doctrine", "global-docs");
    reasons.push("diversity/exploration language");
  }
  if (BEHAVIOURAL_SIGNALS.test(text)) {
    score += 1;
    domains.push("kernel", "persona", "observations", "sources");
    reasons.push("behavioural/communication language");
  }
  if (SOURCE_MAP_SIGNALS.test(text)) {
    score += 1;
    domains.push("sources");
    reasons.push("source map query");
  }
  if (CODE_OR_PATH.test(text)) {
    score += 1;
    domains.push("agents-md", "doctrine", "code-symbols");
    reasons.push("code or path present");
  }
  if (text.length > 240) {
    score += 1;
    reasons.push("long prompt");
  }

  if (score === 0 && TRIVIAL.test(text)) {
    return { mode: "skip", domains: [], jaccardFloor: 0.15, boosts: {}, tokenBudget: 0, reason: "trivial prompt" };
  }
  if (score === 0) {
    return {
      mode: "normal",
      domains: ["agents-md", "doctrine", "failures", "skills", "kernel", "persona", "observations"],
      jaccardFloor: 0.15,
      boosts,
      tokenBudget: 400,
      reason: "no routing signal",
    };
  }

  const routed = unique(domains);
  const mode = score >= 4 ? "highRisk" : routed.includes("skills") || routed.includes("doctrine") ? "protocol" : "normal";
  // Token budget: trivial=0, normal=400, protocol=600, highRisk=1000
  const tokenBudget = mode === "highRisk" ? 1000 : mode === "protocol" ? 600 : 400;
  return {
    mode,
    domains: routed.length ? routed : ["agents-md", "doctrine", "failures", "skills", "kernel", "persona", "observations"],
    jaccardFloor: routed.includes("sources") ? 0.05 : score >= 3 ? 0.1 : 0.15,
    boosts,
    tokenBudget,
    reason: reasons.join(", "),
  };
}

// ── Stage 2: chunking ─────────────────────────────────────────────────────────

export interface OverlayChunk {
  id: string;
  domain: OverlayDomain;
  name: string;
  path: string; // file the chunk came from (relative or absolute)
  scope?: string;
  content?: string; // governance-style: inject directly
  preview: string;
  anchors: string[];
  terms: string[];
  trigrams: string[];
  /** SHA-256 prefix of the source content, for change detection. */
  sourceHash?: string;
  /** Why this chunk was included in the output. */
  reason?: string;
  /** Estimated token count of the chunk content. */
  estimatedTokens?: number;
}

const MAX_CHUNK_CHARS = 2000;

const __filename2 = fileURLToPath(import.meta.url);
const __dirname2 = dirname(__filename2);
const WEAVE_ROOT = join(__dirname2, "..", "..", "..");

function stripFrontmatter(text: string): string {
  return text.replace(/^---\n[\s\S]*?\n---\n?/, "");
}

/** Split a markdown file into sections by `#`/`##` headings, content included. */
export function chunkByHeading(filePath: string, maxSections = 40): OverlayChunk[] {
  if (!existsSync(filePath)) return [];
  const raw = readFileSync(filePath, "utf-8");
  const text = stripFrontmatter(raw);
  const lines = text.split("\n");

  const sections: { title: string; body: string }[] = [];
  let title = "";
  let body: string[] = [];
  for (const line of lines) {
    const m = line.match(/^#{1,2}\s+(.+)$/);
    if (m) {
      if (title && body.join("\n").trim()) sections.push({ title, body: body.join("\n") });
      title = m[1].trim();
      body = [];
    } else {
      body.push(line);
    }
  }
  if (title && body.join("\n").trim()) sections.push({ title, body: body.join("\n") });

  return sections.slice(0, maxSections).map((s, i) => {
    const content = s.body.trim().slice(0, MAX_CHUNK_CHARS);
    return makeChunk(`agents:${i}:${s.title}`, "agents-md", s.title, filePath, content, content);
  });
}

function requestsSkillAuthoring(query: string): boolean {
  return /(?:\b(?:add|author|build|create|generate|learn|make|teach|write)\b.{0,40}\bskill\b|\bskill\b.{0,40}\b(?:add|author|build|create|generate|learn|make|teach|write)\b)/i.test(query);
}

function makeChunk(
  id: string,
  domain: OverlayDomain,
  name: string,
  path: string,
  content: string | undefined,
  preview: string,
  scope?: string,
): OverlayChunk {
  const textForKeys = content ?? preview;
  const anchors = extractAnchors(textForKeys);
  const terms = tokenizeStem(textForKeys);
  const sourceHash = content
    ? createHash("sha256").update(content).digest("hex").slice(0, 16)
    : undefined;
  return {
    id,
    domain,
    name,
    path,
    scope,
    content,
    preview: preview.slice(0, 160),
    anchors,
    terms,
    trigrams: [...new Set(trigrams(terms.join(" ")))],
    sourceHash,
  };
}

// ── Stage 2: map building (cached by mtime) ──────────────────────────────────

interface StructureExport { name: string; kind?: string; line_start?: number; line_end?: number }
interface StructureEntry { path?: string; exports?: StructureExport[] }

/** Load exported code symbols from .weave/maps/structure_index.json as
 *  pointer chunks. Identifier tokens in the chunk name (file name, symbol
 *  name) give the lexical scorer direct anchors — the ported lexical
 *  pre-pass. Capped so a huge repo can't crowd out memory chunks. */
const MAX_CODE_SYMBOL_CHUNKS = 800;

function loadCodeSymbolChunks(cwd: string): OverlayChunk[] {
  const indexPath = join(createRuntimePaths(cwd).mapsDir, "structure_index.json");
  if (!existsSync(indexPath)) return [];
  let index: Record<string, StructureEntry>;
  try {
    index = JSON.parse(readFileSync(indexPath, "utf-8"));
  } catch {
    return [];
  }
  const chunks: OverlayChunk[] = [];
  for (const [key, entry] of Object.entries(index)) {
    const exports = entry.exports ?? [];
    for (const e of exports) {
      if (e.kind && !["function", "const", "class"].includes(e.kind)) continue;
      const rel = entry.path ?? key;
      const loc = e.line_start ? `:${e.line_start}${e.line_end ? `-${e.line_end}` : ""}` : "";
      const name = `${e.name} (${rel}${loc})`;
      const preview = `${e.kind ?? "symbol"} ${e.name} in ${rel}${loc ? ` at ${loc.slice(1)}` : ""}`;
      chunks.push(makeChunk(
        `code:${rel}:${e.name}`, "code-symbols", name, rel, undefined, preview,
      ));
      if (chunks.length >= MAX_CODE_SYMBOL_CHUNKS) return chunks;
    }
  }
  return chunks;
}

interface CachedMaps {
  signature: string;
  chunks: OverlayChunk[];
}
const mapsCache = new Map<string, CachedMaps>();

function dirMtime(dir: string): number {
  if (!existsSync(dir)) return 0;
  let m = statSync(dir).mtimeMs;
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.isFile()) m = Math.max(m, statSync(join(dir, entry.name)).mtimeMs);
  }
  return m;
}

function fileSignature(path: string): string {
  if (!existsSync(path)) return `${path}:missing`;
  const stat = statSync(path);
  return `${path}:${stat.mtimeMs}:${stat.size}`;
}

export function buildOverlayMaps(cwd: string): OverlayChunk[] {
  const agentsMd = join(cwd, "architecture.md");
  const globalAgents = join(WEAVE_ROOT, "architecture.md");
  const globalArch = join(WEAVE_ROOT, "docs", "ARCHITECTURE.md");
  const paths = createRuntimePaths(cwd);
  const memDir = paths.memoryDir;
  const kernelMd = paths.kernel;
  const personaMd = paths.persona;
  const skills = getSkills(cwd);
  let commands: ReturnType<typeof cliCatalog> = [];
  try { commands = cliCatalog(cwd).filter(c => c.enabled); } catch { /* No private CLI store. */ }
  const skillSignature = skills.map((skill) => {
    const calibration = findSkillCalibration(dirname(skill.source), skill.name) ?? "";
    return `${skill.name}:${skill.scope}:${fileSignature(skill.source)}:${fileSignature(calibration)}`;
  }).join("|");
  const signature = [
    fileSignature(agentsMd), fileSignature(globalAgents), fileSignature(globalArch),
    `${memDir}:${dirMtime(memDir)}`, fileSignature(kernelMd), fileSignature(personaMd),
    skillSignature, ...commands.map(c=>c.revision), fileSignature(join(paths.mapsDir, "structure_index.json")),
  ].join("|");

  const cached = mapsCache.get(cwd);
  if (cached && cached.signature === signature) return cached.chunks;

  const chunks: OverlayChunk[] = [];

  // Governance-style: architecture.md (project) chunked by heading, content included.
  for (const c of chunkByHeading(agentsMd)) chunks.push(c);
  // Global docs (Weave's own architecture.md) — governance-style.
  for (const c of chunkByHeading(globalAgents)) {
    c.domain = "global-docs";
    c.id = "global:" + c.id;
    chunks.push(c);
  }
  for (const c of chunkByHeading(globalArch)) {
    c.domain = "global-docs";
    c.id = "arch:" + c.id;
    chunks.push(c);
  }

  // Knowledge-style memory. Doctrine and source-map entries include bounded
  // content for scoring and injection; failures remain pointers to their files.
  for (const domain of ["doctrine", "failures", "sources"] as const) {
    const entries = listMemory(cwd, domain).filter((f) => f.frontmatter.status === "active").slice(0, 30);
    for (const f of entries) {
      const firstLine = f.body.split("\n").find((l) => l.trim() && !l.startsWith("#")) ?? "";
      const content = (domain === "sources" || domain === "doctrine") ? f.body.slice(0, 1200) : undefined;
      chunks.push(
        makeChunk(
          `mem:${domain}:${f.path}`,
          domain,
          f.frontmatter.branch,
          join(".weave/memory", f.path),
          content,
          firstLine.slice(0, 160),
        ),
      );
    }
  }

  // Active skills contribute model-facing prose only. Executable source stays
  // loader-owned and is never presented as calibration.
  for (const skill of skills) {
    const calibrationPath = findSkillCalibration(dirname(skill.source), skill.name) ?? "";
    const calibration = calibrationPath ? readFileSync(calibrationPath, "utf-8").slice(0, 2_400) : "";
    const content = [`Fast path: ${skill.fast_path}`, calibration].filter(Boolean).join("\n\n");
    chunks.push(
      makeChunk(
        `skill:${skill.scope}:${skill.name}`,
        "skills",
        skill.name,
        calibrationPath,
        content,
        `${skill.description}: ${skill.fast_path}`.slice(0, 160),
      ),
    );
  }

  for (const c of commands) {
    chunks.push(makeChunk("cli:"+c.name,"skills",c.name,"",c.guide,c.guide));
  }
  chunks.push(
    makeChunk(
      "skill:authoring-guide",
      "skills",
      "Skill authoring layout",
      "",
      SKILL_STANDARD,
      "Choose, verify, and reuse a project CLI",
    ),
  );

  // Kernel and persona — line-level chunking (each rule is self-contained)
  for (const c of chunkByLine(kernelMd, "kernel")) chunks.push(c);
  for (const c of chunkByLine(personaMd, "persona")) chunks.push(c);

  // Code symbols — pointer chunks from the tree-sitter structure index.
  // Knowledge-style: name + path + line range, never content; the budget
  // stays flat regardless of repo size. The map is built by
  // build_tree_sitter_index.py (MAP_TARGET_ROOT=this repo).
  for (const c of loadCodeSymbolChunks(cwd)) chunks.push(c);

  // Observations — recent corrections, open failures, decisions from the ledger.
  // These are scored like any other chunk; only relevant ones get injected.
  const recentObs = getObservations(cwd, { count: 20 });
  for (const obs of recentObs) {
    if (obs.type === "correction" || obs.type === "failure" || obs.type === "decision" || obs.type === "preference") {
      chunks.push(
        makeChunk(
          `obs:${obs.type}:${obs.id}`,
          "observations",
          obs.type,
          join(".weave", "observations.jsonl"),
          obs.summary,
          obs.summary.slice(0, 160),
        ),
      );
    }
  }

  mapsCache.set(cwd, { signature, chunks });
  return chunks;
}

/** Invalidate the cache (e.g. after a memory write during the session). */
export function invalidateOverlayMaps(cwd: string): void {
  mapsCache.delete(cwd);
}

// ── Stage 3 + 4: score and format ─────────────────────────────────────────────

export interface ScoredChunk {
  chunk: OverlayChunk;
  anchorHits: number;
  jaccard: number;
  score: number;
  /** Why this chunk was selected for inclusion. */
  reason: string;
  /** Estimated tokens in this chunk. */
  estimatedTokens: number;
}

/** Estimate tokens for a text string (~4 chars per token, conservative). */
function estimateTokens(text: string): number {
  return Math.ceil(text.length / 4);
}

/** Build a human-readable reason for why a chunk was included. */
function buildInclusionReason(
  chunk: OverlayChunk,
  scored: ScoredRecord,
  route: OverlayRoute
): string {
  const parts: string[] = [];
  if (scored.anchorHits > 0) parts.push(`${scored.anchorHits} anchor hit(s)`);
  if (scored.jaccard >= route.jaccardFloor) parts.push(`jaccard ${scored.jaccard.toFixed(3)}`);
  if (route.boosts[chunk.name]) parts.push(`route boost ${route.boosts[chunk.name]}`);
  if (chunk.domain === "sources" && route.domains.includes("sources")) parts.push("source-map route");
  return parts.join(", ") || `score ${scored.score.toFixed(3)}`;
}

/** Score chunks against the query (reuse recall.ts scoreAll), apply route
 *  boosts, filter by route floor + anchor hits, keep the top match per domain
 *  (plus a second skill), capped at `topK` and `tokenBudget`. */
export function scoreChunks(query: string, chunks: OverlayChunk[], route: OverlayRoute, topK = 8): ScoredChunk[] {
  // scoreAll reads .anchors / .trigrams / .terms — OverlayChunk is compatible.
  const scored = scoreAll(query, chunks as any, { jaccardFloor: route.jaccardFloor }) as ScoredRecord[];

  // Apply per-skill boosts from the route gate
  for (const s of scored) {
    const chunk = s.record as any as OverlayChunk;
    const boost = route.boosts[chunk.name] ?? 0;
    if (boost > 0) s.score += boost;
    if (chunk.domain === "sources" && route.domains.includes("sources")) s.score += 0.05;
  }

  const filtered = scored
    .filter((s) => {
      const chunk = s.record as any as OverlayChunk;
      // Source map chunks pass when sources is in the route domains —
      // the route classification already determined they are relevant.
      if (chunk.domain === "sources" && route.domains.includes("sources")) return true;
      if (chunk.id === "skill:authoring-guide" && !requestsSkillAuthoring(query)) return false;
      return s.anchorHits > 0 || s.jaccard >= route.jaccardFloor;
    })
    .filter((s) => route.domains.includes((s.record as any as OverlayChunk).domain))
    .sort((a, b) => b.score - a.score);

  // MMR selection: balance relevance to query with diversity among selected.
  // Stolen from kapa.ai's insight: relevance is setwise, not pointwise.
  // Trigram Jaccard between chunks is the diversity measure (cf. cosine
  // similarity between embeddings in the harness's surface_local_knowledge).
  const LAMBDA = 0.6; // relevance vs diversity tradeoff
  const MAX_SKILLS = 2;

  const selected: ScoredChunk[] = [];
  const selectedTrigrams: Set<string>[] = [];
  const domainCounts = new Map<OverlayDomain, number>();
  let usedTokens = 0;
  const remaining = [...filtered];

  while (remaining.length > 0 && selected.length < topK) {
    let best: ScoredRecord | null = null;
    let bestIdx = -1;
    let bestMmr = -Infinity;

    for (let i = 0; i < remaining.length; i++) {
      const s = remaining[i];
      const chunk = s.record as any as OverlayChunk;
      const domainLimit = chunk.domain === "skills" ? MAX_SKILLS : 1;
      if ((domainCounts.get(chunk.domain) ?? 0) >= domainLimit) continue;

      const chunkTokens = estimateTokens(chunk.content ?? chunk.preview);
      if (usedTokens + chunkTokens > route.tokenBudget) continue;

      const querySim = s.score;
      let maxSim = 0;
      if (selectedTrigrams.length > 0) {
        const chunkSet = new Set(chunk.trigrams);
        for (const selSet of selectedTrigrams) {
          const sim = jaccard(chunkSet, selSet);
          if (sim > maxSim) maxSim = sim;
        }
      }

      const mmr = LAMBDA * querySim - (1 - LAMBDA) * maxSim;
      if (mmr > bestMmr) {
        bestMmr = mmr;
        best = s;
        bestIdx = i;
      }
    }

    if (best === null) break;

    const chunk = best.record as any as OverlayChunk;
    const chunkTokens = estimateTokens(chunk.content ?? chunk.preview);
    const reason = buildInclusionReason(chunk, best, route);
    selected.push({ chunk, anchorHits: best.anchorHits, jaccard: best.jaccard, score: best.score, reason, estimatedTokens: chunkTokens });
    selectedTrigrams.push(new Set(chunk.trigrams));
    domainCounts.set(chunk.domain, (domainCounts.get(chunk.domain) ?? 0) + 1);
    usedTokens += estimateTokens(chunk.content ?? chunk.preview);
    remaining.splice(bestIdx, 1);
  }

  const hasGuidance = selected.some((item) => item.chunk.domain !== "failures");
  const hasFailure = selected.some((item) => item.chunk.domain === "failures");
  if (topK >= 2 && hasGuidance && !hasFailure) {
    const failure = remaining.find((item) => (item.record as any as OverlayChunk).domain === "failures");
    if (failure) {
      const chunk = failure.record as any as OverlayChunk;
      const replacement = selected.length - 1;
      const withoutLast = usedTokens - (selected[replacement]?.estimatedTokens ?? 0);
      const failureTokens = estimateTokens(chunk.content ?? chunk.preview);
      if (withoutLast + failureTokens <= route.tokenBudget) {
        selected[replacement] = {
          chunk, anchorHits: failure.anchorHits, jaccard: failure.jaccard, score: failure.score,
          reason: buildInclusionReason(chunk, failure, route), estimatedTokens: failureTokens,
        };
      }
    }
  }

  return selected;
}

function formatSection(s: ScoredChunk): string {
  const c = s.chunk;
  const score = (+s.score.toFixed(3));
  const hash = c.sourceHash ? ` hash:${c.sourceHash}` : "";
  const reasonStr = s.reason ? ` (${s.reason})` : "";
  if (c.domain === "agents-md" || c.domain === "global-docs") {
    const body = c.content ? `\n${c.content}` : "";
    return `### ${c.domain === "global-docs" ? "Weave docs" : "Project guidelines"}: ${c.name}\nSource: ${c.path} (score ${score}${hash})${reasonStr}${body}`;
  }
  if (c.domain === "kernel" || c.domain === "persona") {
    return `### ${c.domain === "kernel" ? "Rule" : "Persona"}: ${c.name}\n${c.content ?? c.preview}`;
  }
  if (c.domain === "observations") {
    return `### ${c.name === "correction" ? "Correction" : c.name === "failure" ? "Known failure" : c.name === "preference" ? "Preference" : "Decision"}: ${c.content ?? c.preview}`;
  }
  if (c.domain === "skills") {
    return `### Skill calibration: ${c.name}\n${c.content ?? c.preview}`;
  }
  if (c.domain === "sources") {
    const body = c.content ? `\n${c.content}` : `\nFile: ${c.path} — read for project structure and source reliability.`;
    return `### Source map: ${c.name} (score ${score}${hash})${reasonStr}${body}`;
  }
  if (c.domain === "doctrine") {
    const body = c.content ? `\n${c.content}` : "";
    const fileHint = c.content ? "" : "\nRead or grep this before relying on general knowledge.";
    return `### Doctrine: ${c.name}\nSource: ${c.path} (score ${score}${hash})${reasonStr}${body}${fileHint}`;
  }
  const label = "Known failure";
  return `### ${label}: ${c.name}\nFile: ${c.path} (score ${score})\nRead or grep this before relying on general knowledge.`;
}

export interface OverlayNudgeResult {
  text: string;
  observationIds: string[];
}

/** Build the ephemeral nudge together with exact observation provenance. */
export function buildOverlayNudgeWithProvenance(cwd: string, query: string): OverlayNudgeResult | null {
  let route = classifyOverlayNeed(query);
  let executableSkill: ReturnType<typeof matchRelevantSkill> = null;
  try { executableSkill = matchRelevantSkill(query, cwd); } catch { /* catalogue errors remain loader-owned */ }
  if ((route.mode === "skip" || route.tokenBudget === 0) && !executableSkill) return null;
  if (executableSkill && (route.mode === "skip" || !route.domains.includes("skills"))) {
    route = {
      ...route, mode: "normal", domains: unique([...route.domains, "skills"]),
      tokenBudget: Math.max(route.tokenBudget, 900), reason: "matched executable skill",
    };
  }

  // Structural analysis — the second axis
  const structural = analyseStructure(query);

  // Contradiction detection — surface disagreements, don't resolve them
  const contradictions: string[] = [];
  if (route.mode === "highRisk" && (structural.shape === "inline-simple" || structural.shape === "inline-bounded")) {
    contradictions.push("semantic flags high-risk but structural says inline; verify scope");
  }
  if (structural.shape === "subagent" && route.mode !== "highRisk") {
    contradictions.push("structural says delegate but semantic doesn't flag high-risk; verify need");
  }

  const chunks = buildOverlayMaps(cwd);
  const matched = scoreChunks(query, chunks, route);
  if (executableSkill && !matched.some((entry) => entry.chunk.domain === "skills" && entry.chunk.name === executableSkill!.name)) {
    const chunk = chunks.find((entry) => entry.domain === "skills" && entry.name === executableSkill!.name);
    if (chunk) {
      matched.unshift({
        chunk, anchorHits: 1, jaccard: 1, score: 10,
        reason: "matched executable skill", estimatedTokens: estimateTokens(chunk.content ?? chunk.preview),
      });
    }
  }
  // Explicit authoring requests need the guide even with a low lexical score.
  if (route.domains.includes("skills") && requestsSkillAuthoring(query)
    && !matched.some((entry) => entry.chunk.id === "skill:authoring-guide")) {
    const guide = chunks.find((entry) => entry.id === "skill:authoring-guide");
    if (guide) {
      matched.unshift({ chunk: guide, anchorHits: 1, jaccard: 1, score: 10, reason: "skill authoring layout", estimatedTokens: estimateTokens(guide.content ?? guide.preview) });
    }
  }

  // Nothing matched and structural is trivial — no nudge needed
  if (matched.length === 0 && structural.shape === "inline-simple" && contradictions.length === 0) {
    return null;
  }

  const parts: string[] = ["[Local knowledge match]"];
  parts.push(`Route: ${route.mode} (${route.reason}).`);
  parts.push(`Structural: ${structural.compact}`);
  if (contradictions.length > 0) {
    parts.push(`⚠ ${contradictions.join("; ")}.`);
  }

  if (matched.length > 0) {
    parts.push("");
    parts.push(matched.map(formatSection).join("\n\n"));
  }

  const observationIds = [...new Set(matched
    .filter((item) => item.chunk.domain === "observations")
    .map((item) => item.chunk.id.split(":").slice(2).join(":"))
    .filter(Boolean))];
  return { text: parts.join("\n"), observationIds };
}

/** Backwards-compatible text-only overlay API. */
export function buildOverlayNudge(cwd: string, query: string): string | null {
  return buildOverlayNudgeWithProvenance(cwd, query)?.text ?? null;
}