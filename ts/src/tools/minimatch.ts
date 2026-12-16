// Tiny glob matcher — supports **, *, ?, braces ({a,b,c}), and literal
// characters. Good enough for tool glob patterns; not a full glob
// implementation.

export function minimatch(str: string, pattern: string): boolean {
  // Braces expand to alternative patterns: **/*.{md,json,ts} matches if
  // any expansion matches. An unbalanced brace falls through as literal.
  return expandBraces(pattern).some((p) => matchPattern(str, p));
}

export function expandBraces(pattern: string): string[] {
  const start = pattern.indexOf("{");
  if (start < 0) return [pattern];

  let depth = 0;
  let end = -1;
  for (let i = start; i < pattern.length; i++) {
    if (pattern[i] === "{") depth++;
    else if (pattern[i] === "}") {
      depth--;
      if (depth === 0) { end = i; break; }
    }
  }
  if (end < 0) return [pattern];

  // Split the group on top-level commas only, so nested braces survive.
  const inner = pattern.slice(start + 1, end);
  const parts: string[] = [];
  let piece = "";
  let nest = 0;
  for (const ch of inner) {
    if (ch === "{") nest++;
    else if (ch === "}") nest--;
    if (ch === "," && nest === 0) { parts.push(piece); piece = ""; }
    else piece += ch;
  }
  parts.push(piece);

  const prefix = pattern.slice(0, start);
  const suffix = pattern.slice(end + 1);
  return parts.flatMap((part) => expandBraces(prefix + part + suffix));
}

function matchPattern(str: string, pattern: string): boolean {
  const parts = pattern.split("/");
  const strParts = str.split("/");
  return matchParts(strParts, parts, 0, 0);
}

function matchParts(
  str: string[],
  pat: string[],
  si: number,
  pi: number
): boolean {
  // If pattern exhausted, string must also be exhausted
  if (pi >= pat.length) return si >= str.length;

  const p = pat[pi];

  if (p === "**") {
    // ** matches zero or more path segments
    for (let skip = 0; si + skip <= str.length; skip++) {
      if (matchParts(str, pat, si + skip, pi + 1)) return true;
    }
    return false;
  }

  // Single segment match
  if (si >= str.length) return false;
  if (segmentMatch(str[si], p)) {
    return matchParts(str, pat, si + 1, pi + 1);
  }
  return false;
}

function segmentMatch(segment: string, pattern: string): boolean {
  // Convert glob segment to regex
  let regex = "^";
  for (const ch of pattern) {
    if (ch === "*") regex += ".*";
    else if (ch === "?") regex += ".";
    else regex += ch.replace(/[-[\]{}()+.,\\^$|#]/g, "\\$&");
  }
  regex += "$";
  return new RegExp(regex).test(segment);
}
