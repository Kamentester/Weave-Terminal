/**
 * Pure text helpers. No terminal I/O, no side effects.
 * Shared by layout.ts and input.ts. Tested by ui/input.test.ts.
 */

/**
 * Strip ANSI escape sequences from a string.
 */
export function stripAnsi(s: string): string {
  // eslint-disable-next-line no-control-regex
  return s.replace(/\x1b\[[0-9;]*[a-zA-Z]/g, "");
}

/**
 * Compute how many visual terminal rows a string occupies.
 * Strips ANSI escape codes before measuring display width.
 */
export function visualRows(text: string, cols: number): number {
  if (cols <= 0) return 1;
  const visible = stripAnsi(text);
  return Math.ceil(visible.length / cols) || 1;
}

/**
 * Split visible text into terminal rows of exactly `cols` characters.
 * ANSI codes are stripped first — rows are plain slices of the visible text.
 */
export function splitVisualRows(text: string, cols: number): string[] {
  if (cols <= 0) return [stripAnsi(text)];
  const visible = stripAnsi(text);
  const rows: string[] = [];
  let rest = visible;
  while (rest.length > cols) {
    rows.push(rest.slice(0, cols));
    rest = rest.slice(cols);
  }
  rows.push(rest);
  return rows;
}

/**
 * Build the full rendered line (prefix + buffer) and return:
 *   - text: the complete string to display
 *   - rows: how many visual rows it occupies
 */
export function renderLine(prefix: string, buffer: string, cols: number): { text: string; rows: number } {
  const text = `${prefix}${buffer}`;
  return { text, rows: visualRows(text, cols) };
}

/**
 * Truncate a string to a visual width, appending an ellipsis if cut.
 * Strips ANSI before measuring but returns styled text if no truncation needed.
 */
export function truncate(text: string, max: number): string {
  const clean = stripAnsi(text);
  if (clean.length <= max) return text;
  // Preserve leading ANSI colour codes when truncating
  const codeMatch = text.match(/^(\x1b\[[0-9;]*[a-zA-Z])+/);
  const codes = codeMatch ? codeMatch[0] : "";
  return codes + clean.slice(0, Math.max(0, max - 1)) + "\u2026" + "\x1b[0m";
}

/**
 * Strip model-specific special tokens that leak into text output.
 * These are chat-template tokens (Qwen, DeepSeek, etc.) and model-emitted
 * XML-like control tags that should never appear in the rendered terminal.
 */
export function stripModelTokens(s: string): string {
  return s
    // Qwen / DeepSeek chat template tokens
    .replace(/<\|im_start\|>/g, "")
    .replace(/<\|im_end\|>/g, "")
    .replace(/<\|endoftext\|>/g, "")
    // Model-emitted XML-like control tags
    .replace(/<session_state[^>]*>/g, "")
    .replace(/<\/session_state>/g, "")
    .replace(/<session_mode[^>]*>/g, "")
    .replace(/<\/session_mode>/g, "")
    .replace(/<session_memory[^>]*>/g, "")
    .replace(/<\/session_memory>/g, "");
}

/**
 * Strip thinking/reasoning blocks from a complete text string.
 * Removes the delimiter tags and their inner content, including
 * multi-line blocks. Used before persisting to session logs so the
 * thinking content is visible in the terminal but not logged.
 */
export function stripThinkingBlocks(s: string): string {
  return s
    // think blocks: <:think> or , closed by  or
    .replace(/<:?(?:think)>[\s\S]*?<\/?:?(?:think)>/gi, "")
    // <thinking>...</thinking>
    .replace(/<thinking>[\s\S]*?<\/thinking>/gi, "")
    // <reasoning>...</reasoning>
    .replace(/<reasoning>[\s\S]*?<\/reasoning>/gi, "")
    // <|begin_of_thought|>...<|end_of_thought|>
    .replace(/<\|begin_of_thought\|>[\s\S]*?<\|end_of_thought\|>/gi, "")
    // <|channel|>thought/analysis ... <|channel|>final
    .replace(/<\|channel\|>(?:thought|analysis)[\s\S]*?<\|channel\|>final/gi, "")
    .replace(/<\|channel>(?:thought|analysis)[\s\S]*?<\|channel>final/gi, "")
    // Stray opening/closing tags
    .replace(/<\/?:(?:think|thinking|reasoning)>/gi, "")
    .replace(/<\|(?:begin|end)_of_thought\|>/gi, "")
    .replace(/<\|channel\|?(?:thought|analysis|final|comment)>/gi, "")
    .replace(/<\|channel(?:thought|analysis|final|comment)>/gi, "")
    .trim();
}

/**
 * Fuzzy match: returns true if all chars of query appear in text in order.
 */
export function fuzzyMatch(text: string, query: string): boolean {
  if (!query) return true;
  const lower = text.toLowerCase();
  const ql = query.toLowerCase();
  let qi = 0;
  for (let i = 0; i < lower.length && qi < ql.length; i++) {
    if (lower[i] === ql[qi]) qi++;
  }
  return qi === ql.length;
}

/**
 * Wrap a line of text (possibly with ANSI codes) to a visual width.
 * Tries to break at spaces; falls back to hard break if no space found.
 * Returns a string with \n inserted at wrap points.
 */
export function wrapText(text: string, width: number): string {
  if (width <= 0) return text;
  const clean = stripAnsi(text);
  if (clean.length <= width) return text;

  const result: string[] = [];
  let visibleLen = 0;
  let chunkStart = 0;
  let lastSpace = -1;
  let i = 0;

  while (i < text.length) {
    // Skip ANSI escape sequences
    if (text[i] === "\x1b") {
      const match = text.slice(i).match(/\x1b\[[0-9;]*[a-zA-Z]/);
      if (match) {
        i += match[0].length;
        continue;
      }
    }

    if (text[i] === " ") {
      lastSpace = i;
    }

    visibleLen++;

    if (visibleLen >= width) {
      const breakPoint = lastSpace >= chunkStart ? lastSpace : i;
      result.push(text.slice(chunkStart, breakPoint));
      chunkStart = breakPoint + (text[breakPoint] === " " ? 1 : 0);
      // Recount visible characters already in the new chunk (from chunkStart to i inclusive)
      visibleLen = Math.max(0, i - chunkStart + 1);
      lastSpace = -1;
    }

    i++;
  }

  if (chunkStart < text.length) {
    result.push(text.slice(chunkStart));
  }

  return selfContainAnsiRows(result).join("\n");
}

function selfContainAnsiRows(rows: string[]): string[] {
  let activeSgr = "";
  return rows.map((row) => {
    const prefix = activeSgr;
    activeSgr = nextActiveSgr(activeSgr, row);
    const suffix = activeSgr ? "\x1b[0m" : "";
    return `${prefix}${row}${suffix}`;
  });
}

function nextActiveSgr(active: string, text: string): string {
  const sgrPattern = /\x1b\[([0-9;]*)m/g;
  let next = active;
  let match: RegExpExecArray | null;
  while ((match = sgrPattern.exec(text)) !== null) {
    const params = match[1] || "0";
    if (params.split(";").includes("0")) {
      next = "";
    } else {
      next += match[0];
    }
  }
  return next;
}
