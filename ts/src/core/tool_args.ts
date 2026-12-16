/**
 * Tolerant parsing of streamed tool-call arguments.
 *
 * Providers assemble tool-call arguments by concatenating streamed fragments.
 * Some servers (notably MTP/speculative-decoding backends) occasionally emit a
 * complete JSON object followed by trailing content in the same argument
 * stream — a duplicate object or stray tokens — which makes strict JSON.parse
 * fail with "Unexpected non-whitespace character after JSON".
 *
 * parseToolCallArgs tries a strict parse first. If that fails, it extracts the
 * first balanced JSON object from the string. This recovers concatenation and
 * trailing garbage safely: a single tool-call index only ever carries one
 * logical call (distinct calls get distinct indices), so the leading object is
 * the intended one and anything after it is duplication or noise.
 *
 * Genuine truncation (no balanced object present) returns null, leaving the
 * caller to feed a clear error back so the model retries.
 */

/**
 * Extract the first balanced JSON object (or array) starting at the first
 * `{` or `[` in `s`. Tracks string literals and nesting. Returns the parsed
 * value, or null if no balanced structure is found.
 */
export function extractFirstJson(s: string): unknown | null {
  const start = s.search(/[{\[]/);
  if (start === -1) return null;

  let depth = 0;
  let inStr = false;
  let escape = false;
  let open = s[start];
  let close = open === "{" ? "}" : "]";

  for (let i = start; i < s.length; i++) {
    const ch = s[i];
    if (inStr) {
      if (escape) {
        escape = false;
      } else if (ch === "\\") {
        escape = true;
      } else if (ch === '"') {
        inStr = false;
      }
      continue;
    }
    if (ch === '"') {
      inStr = true;
      continue;
    }
    if (ch === open) depth++;
    else if (ch === close) {
      depth--;
      if (depth === 0) {
        const candidate = s.slice(start, i + 1);
        try {
          return JSON.parse(candidate);
        } catch {
          return null;
        }
      }
    }
  }
  return null; // unbalanced (truncated)
}

export type ParseOutcome =
  | { ok: true; value: Record<string, unknown>; strict: true }
  | { ok: true; value: Record<string, unknown>; strict: false; warning: string }
  | { ok: false; reason: string; preview: string };

/**
 * Parse streamed tool-call arguments tolerantly with structured outcomes.
 * 
 * Returns one of three outcomes:
 * - strict valid object (no recovery needed)
 * - recovered first complete object with warning (tolerant extraction)
 * - invalid or incomplete with reason and raw preview
 */
export function parseToolCallArgs(raw: string): ParseOutcome {
  if (!raw || !raw.trim()) {
    return { ok: false, reason: "empty or whitespace-only arguments", preview: raw.slice(0, 100) };
  }
  
  // Try strict parse first
  try {
    const v = JSON.parse(raw);
    if (v && typeof v === "object" && !Array.isArray(v)) {
      return { ok: true, value: v as Record<string, unknown>, strict: true };
    }
    return { ok: false, reason: "parsed value is not an object", preview: raw.slice(0, 100) };
  } catch {
    // fall through to tolerant extraction
  }
  
  // Tolerant extraction: recover first complete object
  const extracted = extractFirstJson(raw);
  if (extracted && typeof extracted === "object" && !Array.isArray(extracted)) {
    const trailing = raw.slice(raw.indexOf(JSON.stringify(extracted)) + JSON.stringify(extracted).length).trim();
    const warning = trailing
      ? `recovered first object, ignored trailing content: ${trailing.slice(0, 50)}`
      : "recovered first object from malformed stream";
    return { ok: true, value: extracted as Record<string, unknown>, strict: false, warning };
  }
  
  return { ok: false, reason: "no balanced JSON object found (truncated or malformed)", preview: raw.slice(0, 100) };
}
