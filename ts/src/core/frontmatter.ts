/**
 * Minimal YAML frontmatter parser + typed accessors.
 *
 * Supports only the flat subset Weave uses: `key: value` scalars and a `key:`
 * line followed by indented `- item` lists. No nested maps, anchors, flow
 * style, or comments. Quoted scalars ("..." / '...') are unquoted.
 *
 * The typed accessors replace blind `as` casts with runtime validation: enum
 * fields are checked against their allowed set, so a typo in a frontmatter file
 * fails validation (or falls back) instead of passing through as a wrong-typed
 * value. This is the typecheck the parser owes its callers.
 */

export type RawValue = string | string[];
export type RawFrontmatter = Record<string, RawValue>;

const FRONTMATTER_RE = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n)?([\s\S]*)$/;

export interface ParsedFrontmatter {
  fm: RawFrontmatter;
  body: string;
}

/** Split `---`-delimited frontmatter from the markdown body. null if no match. */
export function parseFrontmatterRaw(raw: string): ParsedFrontmatter | null {
  const match = raw.match(FRONTMATTER_RE);
  if (!match) return null;

  const lines = match[1].split("\n");
  const fm: RawFrontmatter = {};
  let i = 0;

  while (i < lines.length) {
    const line = lines[i];
    const colonIdx = line.indexOf(":");
    if (colonIdx < 0) { i++; continue; }
    const key = line.slice(0, colonIdx).trim();
    if (!key) { i++; continue; }

    const val = line.slice(colonIdx + 1).trim();
    if (val) {
      fm[key] = unquote(val);
      i++;
      continue;
    }

    // Empty value → collect following indented `- item` lines as a list.
    const items: string[] = [];
    i++;
    while (i < lines.length) {
      const itemMatch = lines[i].match(/^\s+-\s+(.+)/);
      if (!itemMatch) break;
      items.push(unquote(itemMatch[1].trim()));
      i++;
    }
    fm[key] = items;
  }

  return { fm, body: match[2] ?? "" };
}

function unquote(v: string): string {
  if (v.length >= 2 && ((v[0] === '"' && v.at(-1) === '"') || (v[0] === "'" && v.at(-1) === "'"))) {
    return v.slice(1, -1);
  }
  return v;
}

/** String field. Without a fallback: `string | undefined`. With a fallback: `string`. */
export function asString(fm: RawFrontmatter, key: string): string | undefined;
export function asString(fm: RawFrontmatter, key: string, fallback: string): string;
export function asString(fm: RawFrontmatter, key: string, fallback?: string): string | undefined {
  const v = fm[key];
  if (typeof v === "string") return v || fallback;
  if (Array.isArray(v) && v.length) return v.join(", ");
  return fallback;
}

/**
 * Enum field validated against `allowed`. Without a fallback: `T | undefined`.
 * With a fallback: `T`. Returns the typed value when present and valid; the
 * fallback (or undefined) when absent or not in the allowed set. This is the
 * runtime typecheck that replaces `value as T`.
 */
export function asEnum<T extends string>(fm: RawFrontmatter, key: string, allowed: readonly T[]): T | undefined;
export function asEnum<T extends string>(fm: RawFrontmatter, key: string, allowed: readonly T[], fallback: T): T;
export function asEnum<T extends string>(fm: RawFrontmatter, key: string, allowed: readonly T[], fallback?: T): T | undefined {
  const v = fm[key];
  if (typeof v !== "string" || !v) return fallback;
  return (allowed as readonly string[]).includes(v) ? (v as T) : fallback;
}

/** List field. Empty array when absent; a string scalar becomes a one-item list. */
export function asList(fm: RawFrontmatter, key: string): string[] {
  const v = fm[key];
  if (Array.isArray(v)) return v;
  if (typeof v === "string" && v) return [v];
  return [];
}