import {
  existsSync,
  readFileSync,
  writeFileSync,
  mkdirSync,
  readdirSync,
  appendFileSync,
  renameSync,
  rmSync,
} from "fs";
import { createHash } from "crypto";
import { dirname, join, relative } from "path";
import { parseFrontmatterRaw, asString, asEnum } from "./frontmatter.js";
import { validateMemoryFrontmatter } from "./memory_schema.js";

/**
 * Memory substrate — bounded filesystem graph with typed wikilinks.
 *
 * Each memory file has YAML frontmatter and a markdown body.
 * Files live flat within domain directories under .weave/memory/.
 * Size bound (5KB) is the lossy compression mechanism.
 */

// ── Constants ────────────────────────────────────────────────────────────────

export const MEMORY_DIR = ".weave/memory";
export const DOMAINS = ["user", "doctrine", "failures", "knowledge", "projects", "sources"] as const;
export type Domain = (typeof DOMAINS)[number];

export const MAX_MEMORY_SIZE = 5 * 1024; // 5KB

// ── Types ────────────────────────────────────────────────────────────────────

export interface MemoryFrontmatter {
  /** Optional on legacy callers; every new write persists version 1 or later. */
  schema_version?: number;
  type: "memory";
  domain: Domain;
  branch: string;
  created: string;
  updated: string;
  status: "active" | "superseded";
  confidence: "high" | "medium" | "low";
}

export interface MemoryFile {
  path: string; // relative to .weave/memory/
  frontmatter: MemoryFrontmatter;
  body: string;
  size: number;
}

export interface MemoryHit {
  path: string;
  domain: string;
  branch: string;
  snippet: string;
  score: number;
}

// ── Frontmatter parsing ──────────────────────────────────────────────────────

export function parseFrontmatter(raw: string): { frontmatter: MemoryFrontmatter | null; body: string } {
  const parsed = parseFrontmatterRaw(raw);
  if (!parsed) return { frontmatter: null, body: raw };
  const { fm, body } = parsed;

  // type must be exactly "memory"; domain must be a known domain; branch required.
  // An invalid domain (typo) now rejects the file instead of being `as`-cast through.
  if (asString(fm, "type") !== "memory") return { frontmatter: null, body };

  const domain = asEnum(fm, "domain", DOMAINS);
  const branch = asString(fm, "branch");
  if (!domain || !branch) return { frontmatter: null, body };

  return {
    frontmatter: {
      schema_version: Number(asString(fm, "schema_version", "1")),
      type: "memory",
      domain,
      branch,
      created: asString(fm, "created", ""),
      updated: asString(fm, "updated", ""),
      status: asEnum(fm, "status", ["active", "superseded"] as const) ?? "active",
      confidence: asEnum(fm, "confidence", ["high", "medium", "low"] as const) ?? "medium",
    },
    body,
  };
}

export function serializeFrontmatter(fm: MemoryFrontmatter, body: string): string {
  const lines = [
    "---",
    `schema_version: ${fm.schema_version ?? 1}`,
    `type: ${fm.type}`,
    `domain: ${fm.domain}`,
    `branch: ${fm.branch}`,
    `created: ${fm.created}`,
    `updated: ${fm.updated}`,
    `status: ${fm.status}`,
    `confidence: ${fm.confidence}`,
    "---",
    "",
    body,
  ];
  return lines.join("\n");
}

// ── Tree setup ───────────────────────────────────────────────────────────────

export function ensureMemoryTree(cwd: string): void {
  const base = join(cwd, MEMORY_DIR);

  // Create domain directories
  for (const domain of DOMAINS) {
    mkdirSync(join(base, domain), { recursive: true });
  }

  // SCHEMA.md
  const schemaPath = join(base, "SCHEMA.md");
  if (!existsSync(schemaPath)) {
    writeFileSync(schemaPath, SCHEMA_CONTENT, "utf-8");
  }

  // INDEX.md
  const indexPath = join(base, "INDEX.md");
  if (!existsSync(indexPath)) {
    writeFileSync(indexPath, "# Memory Index\n\n_Auto-generated. Do not edit manually._\n", "utf-8");
  }

  // log.md
  const logPath = join(base, "log.md");
  if (!existsSync(logPath)) {
    writeFileSync(logPath, "# Memory Log\n\n_Append-only audit trail._\n", "utf-8");
  }
}

// ── CRUD ─────────────────────────────────────────────────────────────────────

function atomicWrite(path: string, content: string | Buffer): void {
  const tmp = `${path}.tmp`;
  try {
    writeFileSync(tmp, content);
    renameSync(tmp, path);
  } catch (error) {
    rmSync(tmp, { force: true });
    throw error;
  }
}

const ARCHIVE_FRAME_KEYS = ["version", "operationId", "path", "byteLength", "sha256", "payloadBase64"];

interface ArchiveFrame {
  version: 1;
  operationId: string;
  path: string;
  byteLength: number;
  sha256: string;
  payloadBase64: string;
}

export interface MemoryBoundsResult {
  scanned: number;
  compacted: string[];
  blocked: string[];
}

function digest(bytes: Buffer | string): string {
  return createHash("sha256").update(bytes).digest("hex");
}

function archivePathFor(relPath: string): string {
  return relPath.replace(/\.md$/, ".archive.jsonl");
}

function exactFrame(value: unknown): value is ArchiveFrame {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const frame = value as Record<string, unknown>;
  const keys = Object.keys(frame).sort();
  const expected = [...ARCHIVE_FRAME_KEYS].sort();
  if (keys.length !== expected.length || !keys.every((key, index) => key === expected[index])) return false;
  if (frame.version !== 1 || typeof frame.operationId !== "string" || typeof frame.path !== "string"
    || typeof frame.byteLength !== "number" || !Number.isSafeInteger(frame.byteLength) || frame.byteLength < 0
    || typeof frame.sha256 !== "string" || typeof frame.payloadBase64 !== "string") return false;
  const payload = Buffer.from(frame.payloadBase64, "base64");
  return payload.byteLength === frame.byteLength && digest(payload) === frame.sha256;
}

function operationId(relPath: string, oldBytes: Buffer, newBytes: Buffer): string {
  return createHash("sha256").update(relPath, "utf-8").update("\0").update(oldBytes).update("\0").update(newBytes).digest("hex");
}

function hasVerifiedArchiveOperation(archivePath: string, wantedOperationId: string): boolean {
  if (!existsSync(archivePath)) return false;
  const raw = readFileSync(archivePath, "utf-8");
  return raw.split("\n").some((line) => {
    if (!line) return false;
    try {
      const frame: unknown = JSON.parse(line);
      return exactFrame(frame) && frame.operationId === wantedOperationId;
    } catch {
      return false;
    }
  });
}

/** Archive exact active bytes once, and prove the frame is readable before a rewrite. */
function archiveBeforeRewrite(cwd: string, relPath: string, oldBytes: Buffer, newBytes: Buffer): void {
  const archiveRelPath = archivePathFor(relPath);
  const archivePath = join(cwd, MEMORY_DIR, archiveRelPath);
  const id = operationId(relPath, oldBytes, newBytes);
  if (hasVerifiedArchiveOperation(archivePath, id)) return;

  const frame: ArchiveFrame = {
    version: 1,
    operationId: id,
    path: relPath,
    byteLength: oldBytes.byteLength,
    sha256: digest(oldBytes),
    payloadBase64: oldBytes.toString("base64"),
  };
  mkdirSync(dirname(archivePath), { recursive: true });
  let prefix = "";
  if (existsSync(archivePath)) {
    const archiveBytes = readFileSync(archivePath);
    if (archiveBytes.byteLength > 0 && archiveBytes[archiveBytes.byteLength - 1] !== 0x0a) prefix = "\n";
  }
  appendFileSync(archivePath, `${prefix}${JSON.stringify(frame)}\n`, "utf-8");
  if (!hasVerifiedArchiveOperation(archivePath, id)) throw new Error(`Memory archive verification failed: ${relPath}`);
}

function blocksFromBody(body: string): string[] {
  const trimmed = body.trim();
  return trimmed ? trimmed.split(/\r?\n[ \t]*\r?\n/) : [];
}

function compactContent(frontmatter: MemoryFrontmatter, body: string, archiveRelPath: string): string | null {
  const marker = `> [Compacted: full history archived in \`${archiveRelPath}\`.]`;
  const blocks = blocksFromBody(body);
  const kept: string[] = [];
  for (let index = blocks.length - 1; index >= 0; index--) {
    const candidate = [marker, blocks[index], ...kept].join("\n\n");
    if (Buffer.byteLength(serializeFrontmatter(frontmatter, candidate), "utf-8") > MAX_MEMORY_SIZE) break;
    kept.unshift(blocks[index]);
  }
  const content = serializeFrontmatter(frontmatter, [marker, ...kept].join("\n\n"));
  return Buffer.byteLength(content, "utf-8") <= MAX_MEMORY_SIZE ? content : null;
}

export function readMemory(cwd: string, relPath: string): MemoryFile | null {
  const fullPath = join(cwd, MEMORY_DIR, relPath);
  if (!existsSync(fullPath)) return null;

  const raw = readFileSync(fullPath, "utf-8");
  const { frontmatter, body } = parseFrontmatter(raw);
  if (!frontmatter) return null;

  return {
    path: relPath,
    frontmatter,
    body,
    size: Buffer.byteLength(raw, "utf-8"),
  };
}

export function writeMemory(
  cwd: string,
  relPath: string,
  frontmatter: MemoryFrontmatter,
  body: string
): void {
  // Enforce flat paths: only domain/filename.md allowed
  const parts = relPath.split("/");
  if (parts.length !== 2 || !DOMAINS.includes(parts[0] as Domain)) {
    throw new Error(`Invalid memory path: ${relPath}. Must be <domain>/<filename>.md`);
  }

  // Validate and serialise before touching the active, archive, log, or index files.
  const validation = validateMemoryFrontmatter(frontmatter as unknown as Record<string, unknown>);
  if (!validation.ok) {
    throw new Error(`Invalid memory frontmatter: ${validation.errors?.join(", ")}`);
  }
  const versioned = { ...frontmatter, schema_version: validation.data!.schema_version };
  const content = serializeFrontmatter(versioned, body);
  if (Buffer.byteLength(content, "utf-8") > MAX_MEMORY_SIZE) throw new Error(`Memory entry exceeds ${MAX_MEMORY_SIZE} bytes`);

  const fullPath = join(cwd, MEMORY_DIR, relPath);
  mkdirSync(dirname(fullPath), { recursive: true });
  atomicWrite(fullPath, content);
  appendLog(cwd, "write", relPath);
  updateIndex(cwd);
}

export function appendEntry(cwd: string, relPath: string, entry: string): void {
  const fullPath = join(cwd, MEMORY_DIR, relPath);
  if (!existsSync(fullPath)) throw new Error(`Memory file not found: ${relPath}`);
  const oldBytes = readFileSync(fullPath);
  const parsed = parseFrontmatter(oldBytes.toString("utf-8"));
  if (!parsed.frontmatter) throw new Error(`Memory file not found: ${relPath}`);

  const newFm: MemoryFrontmatter = {
    ...parsed.frontmatter,
    schema_version: parsed.frontmatter.schema_version ?? 1,
    updated: new Date().toISOString().slice(0, 10),
  };
  const newBody = parsed.body.trimEnd() + "\n\n" + entry;
  const newContent = serializeFrontmatter(newFm, newBody);
  if (Buffer.byteLength(newContent, "utf-8") <= MAX_MEMORY_SIZE) {
    atomicWrite(fullPath, newContent);
    appendLog(cwd, "append", relPath);
    return;
  }

  const compacted = compactContent(newFm, newBody, archivePathFor(relPath));
  const appendedOnly = serializeFrontmatter(newFm, `> [Compacted: full history archived in \`${archivePathFor(relPath)}\`.]\n\n${entry}`);
  if (!compacted || Buffer.byteLength(appendedOnly, "utf-8") > MAX_MEMORY_SIZE) {
    throw new Error(`Memory entry exceeds ${MAX_MEMORY_SIZE} bytes`);
  }
  const newBytes = Buffer.from(compacted, "utf-8");
  archiveBeforeRewrite(cwd, relPath, oldBytes, newBytes);
  atomicWrite(fullPath, newBytes);
  appendLog(cwd, "archive", archivePathFor(relPath));
  appendLog(cwd, "compact", relPath);
}

/** Repair parseable legacy branches that predate universal write-time bounds. */
export function maintainMemoryBounds(cwd: string): MemoryBoundsResult {
  const result: MemoryBoundsResult = { scanned: 0, compacted: [], blocked: [] };
  for (const domain of DOMAINS) {
    const dir = join(cwd, MEMORY_DIR, domain);
    if (!existsSync(dir)) continue;
    for (const entry of readdirSync(dir).filter((name) => name.endsWith(".md")).sort()) {
      const relPath = `${domain}/${entry}`;
      result.scanned += 1;
      const fullPath = join(cwd, MEMORY_DIR, relPath);
      const oldBytes = readFileSync(fullPath);
      if (oldBytes.byteLength <= MAX_MEMORY_SIZE) continue;
      try {
        const parsed = parseFrontmatter(oldBytes.toString("utf-8"));
        if (!parsed.frontmatter) throw new Error("invalid-frontmatter");
        const compacted = compactContent(parsed.frontmatter, parsed.body, archivePathFor(relPath));
        if (!compacted) throw new Error("frontmatter-exceeds-bound");
        const newBytes = Buffer.from(compacted, "utf-8");
        archiveBeforeRewrite(cwd, relPath, oldBytes, newBytes);
        atomicWrite(fullPath, newBytes);
        appendLog(cwd, "archive", archivePathFor(relPath));
        appendLog(cwd, "compact", relPath);
        result.compacted.push(relPath);
      } catch {
        result.blocked.push(relPath);
      }
    }
  }
  return result;
}

export function listMemory(cwd: string, domain?: Domain): MemoryFile[] {
  const base = join(cwd, MEMORY_DIR);
  const domains = domain ? [domain] : [...DOMAINS];
  const files: MemoryFile[] = [];

  for (const d of domains) {
    const dir = join(base, d);
    if (!existsSync(dir)) continue;

    const entries = readdirSync(dir).filter((f) => f.endsWith(".md"));
    for (const entry of entries) {
      const relPath = `${d}/${entry}`;
      const mem = readMemory(cwd, relPath);
      if (mem) files.push(mem);
    }
  }

  return files;
}

// ── INDEX.md ─────────────────────────────────────────────────────────────────

export function updateIndex(cwd: string): void {
  const base = join(cwd, MEMORY_DIR);
  const files = listMemory(cwd);

  const lines = ["# Memory Index\n", "_Auto-generated. Do not edit manually._\n"];

  for (const domain of DOMAINS) {
    const domainFiles = files.filter((f) => f.frontmatter.domain === domain);
    if (domainFiles.length === 0) continue;

    lines.push(`\n## ${domain}\n`);
    for (const f of domainFiles.sort((a, b) => a.frontmatter.branch.localeCompare(b.frontmatter.branch))) {
      const status = f.frontmatter.status === "active" ? "" : ` [${f.frontmatter.status}]`;
      const conf = f.frontmatter.confidence !== "medium" ? ` (${f.frontmatter.confidence})` : "";
      lines.push(`- [[${f.path.replace(/\.md$/, "")}|related_to]]${status}${conf}`);
    }
  }

  writeFileSync(join(base, "INDEX.md"), lines.join("\n"), "utf-8");
}

// ── log.md ───────────────────────────────────────────────────────────────────

export function appendLog(cwd: string, action: string, path: string): void {
  const logPath = join(cwd, MEMORY_DIR, "log.md");
  const timestamp = new Date().toISOString().slice(0, 19);
  appendFileSync(logPath, `\n- ${timestamp} ${action} ${path}`, "utf-8");
}

// ── Search (basic) ───────────────────────────────────────────────────────────

export function searchMemory(cwd: string, query: string): MemoryHit[] {
  const files = listMemory(cwd);
  const queryLower = query.toLowerCase();
  const hits: MemoryHit[] = [];

  for (const f of files) {
    const bodyLower = f.body.toLowerCase();
    if (!bodyLower.includes(queryLower)) continue;

    // Extract the matching snippet (first occurrence, ±100 chars)
    const idx = bodyLower.indexOf(queryLower);
    const start = Math.max(0, idx - 100);
    const end = Math.min(f.body.length, idx + query.length + 100);
    const snippet = (start > 0 ? "..." : "") + f.body.slice(start, end) + (end < f.body.length ? "..." : "");

    hits.push({
      path: f.path,
      domain: f.frontmatter.domain,
      branch: f.frontmatter.branch,
      snippet,
      score: 1.0,
    });
  }

  return hits.sort((a, b) => {
    // Prefer active domain (knowledge > doctrine > user > failures > projects)
    const domainOrder: Record<string, number> = { knowledge: 5, doctrine: 4, user: 3, failures: 2, projects: 1 };
    return (domainOrder[b.domain] ?? 0) - (domainOrder[a.domain] ?? 0);
  });
}

// ── Schema content ───────────────────────────────────────────────────────────

const SCHEMA_CONTENT = `# Memory Schema

## Structure

\`\`\`
.weave/memory/
  SCHEMA.md       — this file
  INDEX.md        — auto-generated retrieval surface
  log.md          — append-only audit trail
  user/           — user preferences, corrections
  doctrine/       — behavioural rules, principles
  failures/       — failure mechanisms, anti-patterns
  knowledge/      — durable facts, learnings
  projects/       — project-specific context
  sources/       — weave-generated source map (reliability, structure)
\`\`\`

## Frontmatter

Every memory file must have this frontmatter:

\`\`\`yaml
---
type: memory
domain: doctrine|failures|knowledge|user|projects|sources
branch: topic-key
created: YYYY-MM-DD
updated: YYYY-MM-DD
status: active|superseded
confidence: high|medium|low
---
\`\`\`

## Typed Wikilinks

\`\`\`md
[[memory/doctrine/first-principle|depends_on]]
[[memory/failures/servant-drift|informed_by]]
\`\`\`

| Type | Meaning |
|---|---|
| depends_on | A requires B to function |
| informed_by | A draws evidence from B |
| contradicts | A conflicts with B |
| generalises | A is broader than B |
| instantiates | A is a specific case of B |
| related_to | fallback |

## Size Bound

Each file targets 2-5KB. If a file nears 5KB, consolidate before appending.
`;
