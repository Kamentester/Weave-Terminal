import { existsSync } from "fs";
import { join } from "path";
import { MEMORY_DIR } from "./memory.js";

/**
 * Typed wikilink parser and validator.
 *
 * Syntax: [[target|relation]]
 * Example: [[memory/doctrine/first-principle|depends_on]]
 *
 * The relationship type is knowledge, not decoration.
 * It gives the classifier and context injection a graph to traverse.
 */

// ── Relation taxonomy ────────────────────────────────────────────────────────

export const RELATION_TAXONOMY = new Set([
  "depends_on",
  "informed_by",
  "contradicts",
  "generalises",
  "instantiates",
  "related_to",
]);

export type RelationType = "depends_on" | "informed_by" | "contradicts" | "generalises" | "instantiates" | "related_to";

// ── Types ────────────────────────────────────────────────────────────────────

export interface Wikilink {
  raw: string;
  target: string;
  relation: RelationType;
}

export interface LinkValidation {
  valid: boolean;
  brokenTargets: string[];
  invalidRelations: string[];
}

// ── Parser ───────────────────────────────────────────────────────────────────

const WIKILINK_RE = /\[\[([^\]|]+)\|([^\]]+)\]\]/g;
const UNTYPED_WIKILINK_RE = /\[\[([^\]|]+)\]\]/g;

export function parseWikilinks(content: string): Wikilink[] {
  const links: Wikilink[] = [];
  let match: RegExpExecArray | null;

  while ((match = WIKILINK_RE.exec(content)) !== null) {
    const target = match[1].trim();
    const relation = match[2].trim();

    links.push({
      raw: match[0],
      target,
      relation: relation as RelationType,
    });
  }

  return links;
}

/**
 * Find untyped wikilinks (links without |relation).
 * These bypass the closed taxonomy and should be flagged.
 */
export function findUntypedLinks(content: string): string[] {
  const untyped: string[] = [];
  // Match [[target]] but NOT [[target|relation]]
  const re = /\[\[([^\]|]+)\]\]/g;
  let match: RegExpExecArray | null;
  while ((match = re.exec(content)) !== null) {
    untyped.push(match[0]);
  }
  return untyped;
}

// ── Validator ────────────────────────────────────────────────────────────────

export function validateLinks(cwd: string, content: string): LinkValidation {
  const links = parseWikilinks(content);
  const brokenTargets: string[] = [];
  const invalidRelations: string[] = [];

  for (const link of links) {
    // Check relation type
    if (!RELATION_TAXONOMY.has(link.relation)) {
      invalidRelations.push(`${link.raw} — unknown relation "${link.relation}"`);
    }

    // Check target exists (target is relative to .weave/memory/)
    // Strip leading "memory/" if present (e.g. "memory/doctrine/foo" → "doctrine/foo")
    const target = link.target.replace(/^memory\//, "");
    const targetPath = join(cwd, MEMORY_DIR, `${target}.md`);
    if (!existsSync(targetPath)) {
      brokenTargets.push(`${link.raw} — target not found: ${link.target}`);
    }
  }

  return {
    valid: brokenTargets.length === 0 && invalidRelations.length === 0,
    brokenTargets,
    invalidRelations,
  };
}

// ── Helpers ──────────────────────────────────────────────────────────────────

/**
 * Extract all unique targets from wikilinks in content.
 */
export function extractTargets(content: string): string[] {
  const links = parseWikilinks(content);
  return [...new Set(links.map((l) => l.target))];
}

/**
 * Build a simple adjacency list from a set of memory files.
 * Returns a map of target → list of sources that reference it.
 */
export function buildRefGraph(
  entries: Array<{ path: string; content: string }>
): Map<string, Array<{ source: string; relation: RelationType }>> {
  const graph = new Map<string, Array<{ source: string; relation: RelationType }>>();

  for (const entry of entries) {
    const links = parseWikilinks(entry.content);
    for (const link of links) {
      const existing = graph.get(link.target) ?? [];
      existing.push({ source: entry.path, relation: link.relation });
      graph.set(link.target, existing);
    }
  }

  return graph;
}
