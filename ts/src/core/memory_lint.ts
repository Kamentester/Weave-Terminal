import { existsSync, readdirSync, readFileSync } from "fs";
import { join } from "path";
import {
  MEMORY_DIR,
  DOMAINS,
  MAX_MEMORY_SIZE,
  type Domain,
} from "./memory.js";
import { validateLinks, findUntypedLinks } from "./wikilinks.js";

/**
 * Memory linter — validates the memory substrate.
 *
 * Checks:
 * - Missing frontmatter
 * - Invalid domain
 * - Broken wikilinks
 * - Invalid relation types
 * - Orphan files (not referenced by INDEX.md)
 * - Oversized files (>5KB)
 * - Missing INDEX.md entries
 */

// ── Types ────────────────────────────────────────────────────────────────────

export interface LintResult {
  file: string;
  severity: "error" | "warning";
  message: string;
}

// ── Linter ───────────────────────────────────────────────────────────────────

export function lintMemory(cwd: string): LintResult[] {
  const results: LintResult[] = [];
  const base = join(cwd, MEMORY_DIR);

  if (!existsSync(base)) {
    results.push({ file: "(root)", severity: "error", message: "Memory directory .weave/memory/ does not exist" });
    return results;
  }

  // Collect all memory files
  const allFiles: string[] = [];
  for (const domain of DOMAINS) {
    const dir = join(base, domain);
    if (!existsSync(dir)) {
      results.push({ file: `${domain}/`, severity: "warning", message: `Domain directory missing: ${domain}` });
      continue;
    }
    const entries = readdirSync(dir).filter((f) => f.endsWith(".md"));
    for (const entry of entries) {
      allFiles.push(`${domain}/${entry}`);
    }
  }

  // Read INDEX.md for orphan detection
  const indexPath = join(base, "INDEX.md");
  if (!existsSync(indexPath)) {
    results.push({ file: "INDEX.md", severity: "error", message: "INDEX.md does not exist — retrieval surface missing" });
  }
  let indexContent = "";
  if (existsSync(indexPath)) {
    indexContent = readFileSync(indexPath, "utf-8");
  }

  // Validate each file
  for (const relPath of allFiles) {
    const fullPath = join(base, relPath);
    const content = readFileSync(fullPath, "utf-8");

    // 1. Missing frontmatter
    if (!content.startsWith("---")) {
      results.push({ file: relPath, severity: "error", message: "Missing frontmatter" });
      continue; // can't check further without frontmatter
    }

    // 2. Invalid domain (check frontmatter domain matches directory)
    const domainMatch = content.match(/^domain:\s*(\S+)/m);
    if (domainMatch) {
      const domain = domainMatch[1];
      if (!DOMAINS.includes(domain as Domain)) {
        results.push({ file: relPath, severity: "error", message: `Invalid domain: "${domain}"` });
      }
      const expectedDir = relPath.split("/")[0];
      if (domain !== expectedDir) {
        results.push({
          file: relPath,
          severity: "warning",
          message: `Domain "${domain}" does not match directory "${expectedDir}"`,
        });
      }
    } else {
      results.push({ file: relPath, severity: "error", message: "Missing required field: domain" });
    }

    // 2b. Validate other required frontmatter fields
    const requiredFields = ["type", "branch", "created", "updated", "status", "confidence"];
    for (const field of requiredFields) {
      const match = content.match(new RegExp(`^${field}:\\s*(\\S+)`, "m"));
      if (!match) {
        results.push({ file: relPath, severity: "error", message: `Missing required field: ${field}` });
      }
    }

    // 2c. Validate status and confidence enumerations
    const statusMatch = content.match(/^status:\s*(\S+)/m);
    if (statusMatch && !["active", "superseded"].includes(statusMatch[1])) {
      results.push({ file: relPath, severity: "error", message: `Invalid status: "${statusMatch[1]}"` });
    }
    const confMatch = content.match(/^confidence:\s*(\S+)/m);
    if (confMatch && !["high", "medium", "low"].includes(confMatch[1])) {
      results.push({ file: relPath, severity: "error", message: `Invalid confidence: "${confMatch[1]}"` });
    }

    // 3 & 4. Broken wikilinks and invalid relations
    const linkValidation = validateLinks(cwd, content);
    for (const broken of linkValidation.brokenTargets) {
      results.push({ file: relPath, severity: "error", message: `Broken wikilink: ${broken}` });
    }
    for (const invalid of linkValidation.invalidRelations) {
      results.push({ file: relPath, severity: "error", message: `Invalid relation: ${invalid}` });
    }

    // 3b. Untyped wikilinks (missing |relation)
    const untyped = findUntypedLinks(content);
    for (const link of untyped) {
      results.push({ file: relPath, severity: "warning", message: `Untyped wikilink: ${link} — add |relation` });
    }

    // 5. Orphan files (not referenced by INDEX.md)
    if (indexContent && !indexContent.includes(relPath.replace(/\.md$/, ""))) {
      results.push({ file: relPath, severity: "warning", message: "Not referenced in INDEX.md" });
    }

    // 6. Oversized files
    const size = Buffer.byteLength(content, "utf-8");
    if (size > MAX_MEMORY_SIZE) {
      results.push({
        file: relPath,
        severity: "warning",
        message: `File is ${size} bytes (max ${MAX_MEMORY_SIZE}). Consolidate.`,
      });
    }
  }

  // 7. Missing INDEX.md entries — files that exist but aren't in INDEX
  if (existsSync(indexPath)) {
    for (const relPath of allFiles) {
      const entry = relPath.replace(/\.md$/, "");
      if (!indexContent.includes(entry)) {
        results.push({ file: relPath, severity: "warning", message: "Missing from INDEX.md" });
      }
    }
  }

  return results;
}

/**
 * Format lint results for display.
 */
export function formatLintResults(results: LintResult[]): string {
  if (results.length === 0) return "Memory lint: no issues found.";

  const lines: string[] = [];
  const errors = results.filter((r) => r.severity === "error");
  const warnings = results.filter((r) => r.severity === "warning");

  if (errors.length > 0) {
    lines.push(`Errors (${errors.length}):`);
    for (const e of errors) {
      lines.push(`  ${e.file}: ${e.message}`);
    }
  }

  if (warnings.length > 0) {
    if (lines.length > 0) lines.push("");
    lines.push(`Warnings (${warnings.length}):`);
    for (const w of warnings) {
      lines.push(`  ${w.file}: ${w.message}`);
    }
  }

  return lines.join("\n");
}
