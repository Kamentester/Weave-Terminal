/**
 * Recover tool calls that a model emitted as plain text.
 *
 * Models without native function-calling support (e.g. small Gemma) cannot
 * produce the structured `tool_calls` field the provider API expects. They
 * approximate it by writing the call into their text output:
 *
 *   → tool_name key=value         (arrow notation)
 *   <tool_name>{json}</tool_name>  (XML tags)
 *   [tool_name {json}]             (bracket + JSON)
 *   [tool_name(key='val', n=5)]     (bracket + Python kwargs)
 *   tool_name(key='val', n=5)      (bare Python call in a code block)
 *
 * The provider streams that as ordinary text, so the loop sees zero native
 * tool calls and treats the whole passage (call, a fabricated result, and
 * narration) as the final answer. Nothing runs. The failure is silent.
 *
 * `recoverPseudoToolCalls` scans the assistant text for these pseudo-call
 * patterns and converts matches into real `ToolCall` objects so the existing
 * execution path runs them. The matched spans are stripped from the text so
 * the model's pseudo-call syntax is not persisted as the answer.
 *
 * False-positive guard: a pseudo-call is only recognised when its tool name
 * is in the registered set. Bare Python calls (no brackets, no code block)
 * are never matched in prose — only inside fenced code blocks, where the
 * model is clearly trying to invoke something, not writing prose that happens
 * to mention a tool name.
 */

import type { ToolCall } from "./types.js";
import { extractFirstJson } from "./tool_args.js";

export interface PseudoCallRecovery {
  /** Real tool calls recovered from the text. */
  calls: ToolCall[];
  /** The original text with matched pseudo-call spans removed. */
  strippedText: string;
}

type ArgFormat = "json" | "keyvalue" | "python";

interface MatchSpan {
  start: number;
  end: number;
  name: string;
  argsRaw: string;
  argFormat: ArgFormat;
}

function escapeRegex(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/** Fuzzy-match a tool name against known tools.
 * Handles common small-model variations:
 * - readfile → read_file (missing underscore)
 * - writefile → write_file
 * - websearch → web_search
 */
function fuzzyMatchToolName(name: string, knownTools: Set<string>): string | null {
  if (knownTools.has(name)) return name;
  const withUnderscore = name.replace(/([a-z])([A-Z])/g, "$1_$2").toLowerCase();
  if (knownTools.has(withUnderscore)) return withUnderscore;
  const withoutUnderscore = name.replace(/_/g, "");
  if (knownTools.has(withoutUnderscore)) return withoutUnderscore;
  const prefixMatch = [...knownTools].find((t) => t.startsWith(name) || name.startsWith(t.split("_")[0]));
  if (prefixMatch) return prefixMatch;
  return null;
}

/**
 * Parse Python-style keyword arguments: `key='value', key=5, key=True`.
 *
 * Values are type-coerced to match what a JSON parse would produce (numbers,
 * booleans, null), so the tool receives the same types it would from a native
 * call. Quoted values are always strings; unquoted values are coerced.
 *
 * Returns null when no kwargs are found, so the caller can fall back.
 */
function parsePythonKwargs(raw: string): Record<string, unknown> | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;

  const pairs: Record<string, unknown> = {};
  // key = value where value is a quoted string, or a bare token (number,
  // boolean, None, or unquoted word). Commas between pairs are skipped by
  // the regex engine as it scans for the next key=.
  const re =
    /(\w+)\s*=\s*('(?:[^'\\]|\\.)*'|"(?:[^"\\]|\\.)*"|[^,)\s]+)/g;
  let found = false;
  let m: RegExpExecArray | null;
  while ((m = re.exec(trimmed)) !== null) {
    found = true;
    let v = m[2];
    // Strip surrounding quotes for string values.
    if (
      (v.startsWith("'") && v.endsWith("'")) ||
      (v.startsWith('"') && v.endsWith('"'))
    ) {
      pairs[m[1]] = v.slice(1, -1);
      continue;
    }
    // Type-coerce unquoted values (Python literal semantics).
    if (v === "True" || v === "true") pairs[m[1]] = true;
    else if (v === "False" || v === "false") pairs[m[1]] = false;
    else if (v === "None" || v === "null") pairs[m[1]] = null;
    else if (/^-?\d+$/.test(v)) pairs[m[1]] = parseInt(v, 10);
    else if (/^-?\d+\.\d+$/.test(v)) pairs[m[1]] = parseFloat(v);
    else pairs[m[1]] = v;
  }
  return found ? pairs : null;
}

/**
 * Check whether `raw` looks like tool arguments rather than prose.
 * Used to guard recovery of arrow-notation calls for *unrecognised* tool
 * names: without this guard, a line like `→ here is my answer` would be
 * misread as a call to tool `here` with prose args.
 *
 * Returns true when the args are empty (a bare call), start with `{` (JSON),
 * or contain at least one `key=value` pair. Prose without an `=` sign is
 * rejected.
 */
function looksLikeToolArgs(raw: string): boolean {
  const trimmed = raw.trim();
  if (!trimmed) return true;
  if (trimmed.startsWith("{")) return true;
  return /\w+\s*=/.test(trimmed);
}

/**
 * Parse pseudo-call arguments. The format hint selects the primary parser;
 * both fall back to `{}` so the tool's own required-field validation produces
 * a clear error the model can retry from — never a silent no-op.
 */
function parsePseudoArgs(
  raw: string,
  format: ArgFormat,
): Record<string, unknown> {
  const trimmed = raw.trim();
  if (!trimmed) return {};

  // Python kwargs: `key='val', key=5` — comma-separated, type-coerced.
  if (format === "python") {
    return parsePythonKwargs(trimmed) ?? {};
  }

  // JSON object first — covers <tool>{"file_path":"…"}</tool> and bracket forms.
  if (trimmed.startsWith("{")) {
    const json = extractFirstJson(trimmed);
    if (json && typeof json === "object" && !Array.isArray(json)) {
      return json as Record<string, unknown>;
    }
  }

  // key=value pairs: `key=value key=value`, value runs until the next
  // ` key=` boundary or end of string. Handles values with spaces and
  // internal punctuation (paths, summaries, hyphenated slugs).
  const pairs: Record<string, unknown> = {};
  const re = /(\w+)=(.*?)(?=\s+\w+=|$)/gs;
  let found = false;
  let m: RegExpExecArray | null;
  while ((m = re.exec(trimmed)) !== null) {
    found = true;
    let v = m[2].trim();
    if (
      (v.startsWith('"') && v.endsWith('"')) ||
      (v.startsWith("'") && v.endsWith("'"))
    ) {
      v = v.slice(1, -1);
    }
    pairs[m[1]] = v;
  }
  return found ? pairs : {};
}

/**
 * Scan `text` for pseudo-tool-calls and convert them to real `ToolCall`s.
 * Only calls whose name is in `knownToolNames` are recognised.
 */
export function recoverPseudoToolCalls(
  text: string,
  knownToolNames: Set<string>,
): PseudoCallRecovery {
  if (!text || !text.trim() || knownToolNames.size === 0) {
    return { calls: [], strippedText: text };
  }

  const nameAlt = [...knownToolNames].map(escapeRegex).join("|");
  if (!nameAlt) return { calls: [], strippedText: text };

  // Pre-compute fenced code-block ranges. Bare Python calls (no brackets)
  // are only recognised inside code blocks — the fence is the signal that
  // the model is writing a call, not prose.
  const codeBlockRanges: Array<[number, number]> = [];
  const cbRe = /```[\w]*\n[\s\S]*?```/g;
  let cbm: RegExpExecArray | null;
  while ((cbm = cbRe.exec(text)) !== null) {
    codeBlockRanges.push([cbm.index, cbm.index + cbm[0].length]);
  }
  const inCodeBlock = (pos: number): boolean => {
    for (const [s, e] of codeBlockRanges) {
      if (pos >= s && pos < e) return true;
    }
    return false;
  };

  const spans: MatchSpan[] = [];

  // 1. Arrow notation: line starting with → or -> then a known tool name.
  //    Line-bounded — arrow calls are single-line; wrapped continuations are
  //    not captured (acceptable: the first line carries the intent).
  const arrowRe = new RegExp(
    "^[ \\t]*(?:→|->)\\s*(" + nameAlt + ")(?!\\w)\\s*(.*)$",
    "gm",
  );
  let am: RegExpExecArray | null;
  while ((am = arrowRe.exec(text)) !== null) {
    spans.push({
      start: am.index,
      end: am.index + am[0].length,
      name: am[1],
      argsRaw: am[2] ?? "",
      argFormat: "keyvalue",
    });
  }

  // 1b. Arrow notation for *unrecognised* names. The model emits a call like
  //    `→ findcuisinein_area cuisine="soto" area="kajeksan"`
  //    for a skill workflow or misspelled tool that is not in the registry.
  //    Without recovery the call stays as text, the model narrates "I have
  //    initiated the search…", and the loop accepts the narration as the
  //    final answer. Nothing runs. Re-prompting repeats the cycle indefinitely.
  //
  //    Recover these as real ToolCalls so registry.run returns
  //    `Unknown tool: "<name>". Available tools: …` — actionable feedback the
  //    model can use to correct itself.
  //
  //    Guard: only recover when the args look like tool arguments (key=value,
  //    JSON, or empty). This prevents false positives on prose lines like
  //    `→ here is my answer`. Only arrow notation gets this treatment — XML,
  //    bracket, and Python-kwargs patterns keep their known-names-only guard
  //    because their false-positive risk is higher.
  const unrecognizedArrowRe = new RegExp(
    "^[ \\t]*(?:→|->)\\s*(\\w+)(?!\\w)\\s*(.*)$",
    "gm",
  );
  let uam: RegExpExecArray | null;
  while ((uam = unrecognizedArrowRe.exec(text)) !== null) {
    if (knownToolNames.has(uam[1])) continue; // already captured by pass 1
    const uArgsRaw = uam[2] ?? "";
    // Try fuzzy matching before treating as unrecognised
    const fuzzyArrow = fuzzyMatchToolName(uam[1], knownToolNames);
    if (fuzzyArrow) {
      if (!spans.some((s) => s.start === uam!.index)) {
        spans.push({
          start: uam.index,
          end: uam.index + uam[0].length,
          name: fuzzyArrow,
          argsRaw: uArgsRaw,
          argFormat: "keyvalue",
        });
      }
      continue;
    }
    if (!looksLikeToolArgs(uArgsRaw)) continue;
    spans.push({
      start: uam.index,
      end: uam.index + uam[0].length,
      name: uam[1],
      argsRaw: uArgsRaw,
      argFormat: "keyvalue",
    });
  }

  // 2. tool:/skill: prefix notation: line starting with "tool: name" or
  //    "skill: name" then args. Uses fuzzy matching for tool names so
  //    small-model variations (readfile → read_file) are handled.
  //    Also handles multi-line args: if the args are on the next line,
  //    join them before matching.
  const prefixRe = new RegExp(
    "^[ \\t]*(?:tool|skill):\\s*(\\w+)(?!\\w)\\s*(.*)$",
    "gm",
  );
  // Pre-process: join "tool: name\nkey=value" into "tool: name key=value"
  const multilinePrefixRe = new RegExp(
    "^([ \\t]*(?:tool|skill):\\s*\\w+)(?!\\w)\\s*\n([ \\t]*(?:[a-z_]+\\s*=|[^\\n]*))",
    "gmi",
  );
  text = text.replace(multilinePrefixRe, "$1 $2");
  let tpm: RegExpExecArray | null;
  while ((tpm = prefixRe.exec(text)) !== null) {
    if (spans.some((s) => s.start === tpm!.index)) continue;
    // Try exact match first, then fuzzy match
    const exactName = knownToolNames.has(tpm![1]) ? tpm![1] : null;
    const fuzzyName = exactName ?? fuzzyMatchToolName(tpm![1], knownToolNames);
    if (fuzzyName) {
      spans.push({
        start: tpm!.index,
        end: tpm!.index + tpm![0].length,
        name: fuzzyName,
        argsRaw: tpm![2] ?? "",
        argFormat: "keyvalue",
      });
    }
  }

  // 2b. tool:/skill: prefix for *unrecognised* names (same guard as arrows)
  // Only fires if fuzzy matching also failed — gives the model actionable
  // "Unknown tool" feedback so it can correct itself.
  const unrecognizedPrefixRe = new RegExp(
    "^[ \\t]*(?:tool|skill):\\s*(\\w+)(?!\\w)\\s*(.*)$",
    "gm",
  );
  let tupm: RegExpExecArray | null;
  while ((tupm = unrecognizedPrefixRe.exec(text)) !== null) {
    if (knownToolNames.has(tupm[1])) continue;
    // Skip if already captured by fuzzy matching in pass 2
    if (spans.some((s) => s.start === tupm!.index)) continue;
    // Skip if fuzzy match would have found it
    if (fuzzyMatchToolName(tupm[1], knownToolNames)) continue;
    const uArgsRaw2 = tupm[2] ?? "";
    if (!looksLikeToolArgs(uArgsRaw2)) continue;
    spans.push({
      start: tupm!.index,
      end: tupm!.index + tupm![0].length,
      name: tupm[1],
      argsRaw: uArgsRaw2,
      argFormat: "keyvalue",
    });
  }

  // 2. XML tags: <tool_name>{…}</tool_name>
  const xmlRe = new RegExp(
    "<(" + nameAlt + ")(?!\\w)>([\\s\\S]*?)</\\1>",
    "g",
  );
  let xm: RegExpExecArray | null;
  while ((xm = xmlRe.exec(text)) !== null) {
    spans.push({
      start: xm.index,
      end: xm.index + xm[0].length,
      name: xm[1],
      argsRaw: xm[2] ?? "",
      argFormat: "json",
    });
  }

  // 3. Bracket + JSON: [tool_name {…}] — requires whitespace + content after
  //    the name so a bare [tool_name] or a markdown link [tool_name](url) does
  //    not match.
  const bracketRe = new RegExp(
    "\\[(" + nameAlt + ")(?!\\w)\\s+([\\s\\S]*?)\\]",
    "g",
  );
  let bm: RegExpExecArray | null;
  while ((bm = bracketRe.exec(text)) !== null) {
    spans.push({
      start: bm.index,
      end: bm.index + bm[0].length,
      name: bm[1],
      argsRaw: bm[2] ?? "",
      argFormat: "json",
    });
  }

  // 4. Bracket + Python kwargs: [tool_name(key='val', n=5)] — the model wraps
  //    a Python-style call in square brackets. Distinct from #3 because `(`
  //    follows the name with no whitespace requirement.
  const bracketParenRe = new RegExp(
    "\\[(" + nameAlt + ")(?!\\w)\\s*\\(([\\s\\S]*?)\\)\\s*\\]",
    "g",
  );
  let bpm: RegExpExecArray | null;
  while ((bpm = bracketParenRe.exec(text)) !== null) {
    spans.push({
      start: bpm.index,
      end: bpm.index + bpm[0].length,
      name: bpm[1],
      argsRaw: bpm[2] ?? "",
      argFormat: "python",
    });
  }

  // 5. Bare Python call in a code block: tool_name(key='val', n=5). Only
  //    matched inside fenced code blocks — the fence is the signal that this
  //    is a call attempt, not prose. Outside code blocks, bare calls are too
  //    risky for false positives ("I'd call web_search(query=…)" in prose).
  const bareParenRe = new RegExp(
    "(" + nameAlt + ")(?!\\w)\\s*\\(([\\s\\S]*?)\\)",
    "g",
  );
  let pm: RegExpExecArray | null;
  while ((pm = bareParenRe.exec(text)) !== null) {
    if (!inCodeBlock(pm.index)) continue;
    spans.push({
      start: pm.index,
      end: pm.index + pm[0].length,
      name: pm[1],
      argsRaw: pm[2] ?? "",
      argFormat: "python",
    });
  }

  if (spans.length === 0) return { calls: [], strippedText: text };

  // Sort by start position; drop overlaps (keep the earlier-starting match).
  // This deduplicates bracket-paren (#4) and bare-paren (#5) when both match
  // the same call — bracket-paren starts at `[`, which is earlier.
  spans.sort((a, b) => a.start - b.start);
  const kept: MatchSpan[] = [];
  let lastEnd = -1;
  for (const s of spans) {
    if (s.start >= lastEnd) {
      kept.push(s);
      lastEnd = s.end;
    }
  }

  // Extend each kept span to swallow fabricated result lines (✓/✗) that
  // follow the call. Models that can't tool-call often simulate the entire
  // exchange in text: call + fabricated result + next call + fabricated
  // result. Without stripping the fabricated results, they stay in the
  // assistant message and the model thinks the task is already done — it
  // sees its own hallucinated results alongside the real tool results and
  // stops working.
  //
  // Only extends when a ✓/✗ line is actually found. Blank lines between
  // the call and the result are included, but blank lines followed by
  // non-✓ narration do not trigger extension.
  for (let i = 0; i < kept.length; i++) {
    const span = kept[i];
    const maxEnd = i + 1 < kept.length ? kept[i + 1].start : text.length;
    let scanPos = span.end;
    let extendTo = span.end;
    while (scanPos < maxEnd) {
      while (scanPos < maxEnd && text[scanPos] === "\n") scanPos++;
      if (scanPos >= maxEnd) break;
      const nl = text.indexOf("\n", scanPos);
      const lineEnd = nl === -1 || nl > maxEnd ? maxEnd : nl;
      const line = text.slice(scanPos, lineEnd);
      if (/^\s*[\u2713\u2717]/.test(line)) {
        extendTo = lineEnd === maxEnd ? maxEnd : lineEnd + 1;
        scanPos = extendTo;
      } else if (line.trim() === "") {
        scanPos = lineEnd === maxEnd ? maxEnd : lineEnd + 1;
      } else {
        break;
      }
    }
    span.end = extendTo;
  }

  // Build calls.
  const calls: ToolCall[] = kept.map((s, i) => {
    const args = parsePseudoArgs(s.argsRaw, s.argFormat);
    return {
      id: `pseudo_${Date.now()}_${i}_${Math.random().toString(36).slice(2, 6)}`,
      name: s.name,
      arguments: JSON.stringify(args),
    };
  });

  // Strip matched spans from the text (reverse order to preserve indices).
  let stripped = text;
  for (let i = kept.length - 1; i >= 0; i--) {
    stripped = stripped.slice(0, kept[i].start) + stripped.slice(kept[i].end);
  }
  // Remove empty code blocks left behind by stripped calls, then collapse
  // excess blank lines.
  stripped = stripped.replace(/```[\w]*\n\s*```/g, "").replace(/\n{3,}/g, "\n\n").trim();

  return { calls, strippedText: stripped };
}