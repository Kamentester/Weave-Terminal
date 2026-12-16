/**
 * Markdown-to-ANSI line renderer.
 *
 * Processes complete lines (not streaming fragments) and converts
 * common markdown syntax to terminal formatting. Stateful: tracks
 * code blocks, thinking blocks, list depth, and pending tables across
 * lines.
 *
 * Block-context tracking (approach B): the renderer maintains a small
 * look-ahead buffer for GFM tables. When a pipe-delimited line arrives,
 * it is buffered (renderLine returns null) until the next line confirms
 * or rejects it as a table. This gives correct column-width alignment
 * without full-response buffering.
 *
 * The terminal theme supplies the palette.
 *
 * Supported:
 *   **bold**        -> ANSI bold
 *   *italic*        -> ANSI italic
 *   ~~strike~~      -> ANSI strikethrough
 *   `code`          -> code text
 *   [text](url)     -> accent
 *   <https://...>   -> accent autolink
 *   # Header        -> accent + bold
 *   - item / * item -> bullet point
 *   - [ ] / - [x]  -> task list checkbox
 *   1. item         -> numbered list (preserved)
 *   > quote         -> blockquote
 *   ``` block       -> code block (dim, no inline processing)
 *   | a | b |       -> GFM table (column-aligned, needs separator row)
 *   <:think>        -> dimmed thinking block
 */

import { stripAnsi, wrapText } from "./text.js";
import { c } from "./theme.js";

export class MarkdownRenderer {
  private inCodeBlock = false;
  private inThinkBlock = false;
  showThinking = true;
  private cols: number = 80;

  // Block-context: list depth tracking for hanging indent
  private listDepth = 0;

  // Block-context: table look-ahead buffer
  private pendingTable: string[] = [];
  private tableConfirmed = false;

  // Block-context: inline paragraph buffer for cross-line formatting.
  // When a regular paragraph line has unbalanced **, *, ~~, or `, it is
  // buffered until the next line balances the markers. This lets bold and
  // other inline formatting span across the model's hard-wrapped lines.
  private pendingInline: string[] = [];

  // Thinking-block delimiters. Opening starts a dimmed block; closing ends it.
  // Covers: <:think>, <thinking>, <|begin_of_thought|>, <reasoning>,
  // and Qwen3-style <|channel|>thought / <|channel|>analysis (open) vs
  // <|channel|>final (close).
  private static readonly THINK_OPEN_RE =
    /<think>|<:think>|<thinking>|<\|begin_of_thought\|>|<reasoning>|<\|channel\|>thought|<\|channel\|>analysis|<\|channel>thought|<\|channel>analysis/i;
  private static readonly THINK_CLOSE_RE =
    /<\/think>|<\/thinking>|<\|end_of_thought\|>|<\/reasoning>|<\|channel\|>final|<\|channel>final/i;

  setCols(cols: number): void {
    this.cols = Math.max(1, cols);
  }

  /**
   * Render a single complete line of markdown to ANSI-formatted terminal text.
   * Returns null when the line is buffered (table look-ahead); the caller
   * should emit nothing and wait for the next line to flush.
   */
  renderLine(line: string): string | null {
    // ── Thinking block ──────────────────────────────────────────────────────
    if (this.inThinkBlock) {
      const match = line.match(MarkdownRenderer.THINK_CLOSE_RE);
      if (match) {
        this.inThinkBlock = false;
        const before = line.slice(0, match.index).trim();
        const after = line.slice(match.index! + match[0].length).trim();

        let resultBefore: string | null = null;
        if (this.showThinking && before) {
          resultBefore = this.renderThinkingLine(before);
        }

        let resultAfter: string | null = null;
        if (after) {
          resultAfter = this.renderLine(after);
        }

        if (resultBefore && resultAfter) {
          return `${resultBefore}\n${resultAfter}`;
        }
        return resultBefore || resultAfter || null;
      }
      if (!this.showThinking) return null;
      return this.renderThinkingLine(line);
    }

    // Check for think block opening
    const matchOpen = line.match(MarkdownRenderer.THINK_OPEN_RE);
    if (matchOpen) {
      const before = line.slice(0, matchOpen.index).trim();
      const after = line.slice(matchOpen.index! + matchOpen[0].length).trim();

      let resultBefore: string | null = null;
      if (before) {
        resultBefore = this.renderLine(before);
      }

      this.inThinkBlock = true;

      let resultAfter: string | null = null;
      const marker = this.showThinking ? this.thinkingMarker() : "";

      if (after) {
        const renderedAfter = this.renderLine(after);
        if (renderedAfter) {
          resultAfter = marker ? `${marker}\n${renderedAfter}` : renderedAfter;
        } else {
          resultAfter = marker || null;
        }
      } else {
        resultAfter = marker || null;
      }

      if (resultBefore && resultAfter) {
        return `${resultBefore}\n${resultAfter}`;
      }
      return resultBefore || resultAfter || null;
    }

    // ── Pending table (highest priority when active) ────────────────────────
    if (this.pendingTable.length > 0) {
      return this.handleTableBuffering(line);
    }

    // ── Potential table start ───────────────────────────────────────────────
    if (!this.inCodeBlock && !this.inThinkBlock && this.isTableRow(line)) {
      // Flush any pending paragraph before starting a table
      const flushed = this.flushInlineBuffer();
      this.pendingTable.push(line);
      return flushed;
    }

    // ── Block-level rendering ──────────────────────────────────────────────
    return this.renderBlock(line);
  }

  // ── Table buffering ──────────────────────────────────────────────────────

  private handleTableBuffering(line: string): string | null {
    if (!this.tableConfirmed) {
      // We have one row buffered, waiting for separator
      if (this.isTableSeparator(line)) {
        this.tableConfirmed = true;
        this.pendingTable.push(line);
        return null;
      }
      // Not a table — flush the buffered row as a regular line,
      // then render the current line directly (skip table detection
      // to avoid re-buffering).
      const flushed = this.renderBlock(this.pendingTable[0]);
      this.pendingTable = [];
      if (line.trim() === "") return flushed;
      const current = this.renderBlock(line);
      return current === null ? flushed : flushed + "\n" + current;
    }

    // Confirmed table — buffer pipe rows
    if (this.isTableRow(line)) {
      this.pendingTable.push(line);
      return null;
    }

    // Table ended — render it, then process the current line
    const table = this.renderTable(this.pendingTable);
    this.pendingTable = [];
    this.tableConfirmed = false;
    if (line.trim() === "") return table;
    const current = this.renderBlock(line);
    return current === null ? table : table + "\n" + current;
  }

  /**
   * Flush any pending table buffer (called at stream end).
   */
  flushPending(): string | null {
    // Flush inline paragraph buffer first
    const inlineFlushed = this.flushInlineBuffer();
    if (this.pendingTable.length === 0) return inlineFlushed;
    const rows = this.pendingTable;
    this.pendingTable = [];
    const wasConfirmed = this.tableConfirmed;
    this.tableConfirmed = false;
    const tableFlushed = wasConfirmed
      ? this.renderTable(rows)
      : rows.map((r) => this.renderBlock(r)).join("\n");
    // Combine inline and table flush
    if (inlineFlushed !== null && tableFlushed !== null) {
      return inlineFlushed + "\n" + tableFlushed;
    }
    return inlineFlushed ?? tableFlushed;
  }

  // ── Thinking block helpers ────────────────────────────────────────────────

  /**
   * Visual marker shown at the start of a thinking block.
   * A dim label so the block is visually distinct from regular output.
   */
  private thinkingMarker(): string {
    return `${c.dim()}\u2502 thinking\u2026${c.reset()}`;
  }

  /**
   * Render a line inside a thinking block: inline markdown (bold,
   * italic, code, links) applied, then wrapped in dim with a `\u2502`
   * prefix. Uses nestSafe-style re-application so inner ANSI resets
   * (from bold/code spans) don't kill the outer dim.
   */
  private renderThinkingLine(line: string): string {
    if (!line.trim()) return "";
    return `${c.dim()}\u2502 ${this.renderInline(line, c.dim())}${c.reset()}`;
  }

  // ── Table helpers ────────────────────────────────────────────────────────

  private isTableRow(line: string): boolean {
    const trimmed = line.trim();
    if (!trimmed.includes("|")) return false;
    if (trimmed.startsWith("```") || /^#{1,6}\s/.test(trimmed)) return false;
    // Require at least 2 pipes, or leading/trailing pipe
    const pipeCount = (trimmed.match(/\|/g) || []).length;
    if (pipeCount < 1) return false;
    if (pipeCount < 2 && !trimmed.startsWith("|") && !trimmed.endsWith("|")) return false;
    return true;
  }

  private isTableSeparator(line: string): boolean {
    const trimmed = line.trim();
    if (!trimmed.includes("|")) return false;
    const cells = trimmed.replace(/^\||\|$/g, "").split("|");
    if (cells.length === 0) return false;
    return cells.every((cell) => /^\s*:?-{2,}:?\s*$/.test(cell));
  }

  private renderTable(rows: string[]): string {
    if (rows.length < 2) return rows.map((r) => this.renderInline(r)).join("\n");

    const parsed = rows.map((row) => {
      const trimmed = row.trim();
      return trimmed.replace(/^\||\|$/g, "").split("|").map((c) => c.trim());
    });

    const numCols = Math.max(...parsed.map((r) => r.length));

    // Compute column widths from header + data rows (skip separator at index 1)
    const colWidths: number[] = [];
    for (let col = 0; col < numCols; col++) {
      let maxW = 1;
      for (let i = 0; i < parsed.length; i++) {
        if (i === 1) continue; // skip separator row
        const cellText = parsed[i][col] || "";
        const w = stripAnsi(this.renderInline(cellText)).length;
        if (w > maxW) maxW = w;
      }
      colWidths.push(maxW);
    }

    // Shrink columns if total width exceeds available columns
    const sepOverhead = " │ ".length; // 3 chars per gap
    const totalWidth =
      colWidths.reduce((a, b) => a + b, 0) + (numCols - 1) * sepOverhead;
    if (totalWidth > this.cols) {
      const available = this.cols - (numCols - 1) * sepOverhead;
      const maxColWidth = Math.max(1, Math.floor(available / numCols));
      for (let i = 0; i < colWidths.length; i++) {
        colWidths[i] = Math.min(colWidths[i], maxColWidth);
      }
    }

    const lines: string[] = [];
    for (let i = 0; i < parsed.length; i++) {
      if (i === 1) continue; // skip separator row, drawn separately below
      const cells = parsed[i];
      const isHeader = i === 0;
      const renderedCells = cells.map((cell, col) => {
        const rendered = this.renderInline(cell);
        const visibleLen = stripAnsi(rendered).length;
        const targetWidth = colWidths[col] || 1;
        const padded =
          visibleLen > targetWidth
            ? this.truncateAnsi(rendered, targetWidth)
            : rendered + " ".repeat(Math.max(0, targetWidth - visibleLen));
        return isHeader ? `${c.bold()}${padded}${c.reset()}` : padded;
      });
      const joined = renderedCells.join(` ${c.dim()}\u2502${c.reset()} `);
      lines.push(joined);
    }

    // Build separator line properly
    const sepParts = colWidths.map((w) => "\u2500".repeat(w));
    const sepLine = `${c.dim()}${sepParts.join("\u2500\u253c\u2500")}${c.reset()}`;

    // Insert separator after header
    const result: string[] = [lines[0], sepLine, ...lines.slice(1)];
    return result.join("\n");
  }

  private truncateAnsi(text: string, maxVisible: number): string {
    const clean = stripAnsi(text);
    if (clean.length <= maxVisible) return text;
    const codeMatch = text.match(/^(\x1b\[[0-9;]*[a-zA-Z])+/);
    const codes = codeMatch ? codeMatch[0] : "";
    return codes + clean.slice(0, Math.max(0, maxVisible - 1)) + "\u2026" + c.reset();
  }

  // ── Block-level rendering ─────────────────────────────────────────────────

  private renderBlock(line: string): string | null {
    // Helper: flush pending inline paragraph and join with current output.
    // Called at every block-element return point so paragraph text is
    // emitted before the block element.
    const flushAndRender = (current: string): string => {
      const f = this.flushInlineBuffer();
      return f !== null ? f + "\n" + current : current;
    };

    // ── Code block ──────────────────────────────────────────────────────────
    if (this.inCodeBlock) {
      if (line.trim().startsWith("```")) {
        this.inCodeBlock = false;
        this.listDepth = 0;
        return flushAndRender(`${c.dim()}${line}${c.reset()}`);
      }
      return flushAndRender(`${c.dim()}${line}${c.reset()}`);
    }

    if (line.trim().startsWith("```")) {
      this.inCodeBlock = true;
      return flushAndRender(`${c.dim()}${line}${c.reset()}`);
    }

    // ── Headers ─────────────────────────────────────────────────────────────
    const headerMatch = line.match(/^(#{1,6})\s+(.+)$/);
    if (headerMatch) {
      this.listDepth = 0;
      return flushAndRender(`${c.bold()}${c.accent()}${headerMatch[2]}${c.reset()}`);
    }

    // ── Horizontal rule ─────────────────────────────────────────────────────
    if (/^(-{3,}|\*{3,}|_{3,})\s*$/.test(line)) {
      this.listDepth = 0;
      return flushAndRender(`${c.dim()}${"\u2500".repeat(Math.min(40, stripAnsi(line).length))}${c.reset()}`);
    }

    // ── Task list ───────────────────────────────────────────────────────────
    const taskMatch = line.match(/^(\s*)([-*])\s+\[([ xX])\]\s+(.+)$/);
    if (taskMatch) {
      this.listDepth = taskMatch[1].length;
      const box = /^[xX]$/.test(taskMatch[3]) ? "\u2612" : "\u2610";
      const prefix = `${taskMatch[1]}${box} `;
      const content = this.renderInline(taskMatch[4]);
      return flushAndRender(this.wrapWithHangingIndent(prefix, content, this.listDepth + 2));
    }

    // ── Bullet list ─────────────────────────────────────────────────────────
    const bulletMatch = line.match(/^(\s*)([-*])\s+(.+)$/);
    if (bulletMatch) {
      this.listDepth = bulletMatch[1].length;
      const prefix = `${bulletMatch[1]}\u2022 `;
      const content = this.renderInline(bulletMatch[3]);
      return flushAndRender(this.wrapWithHangingIndent(prefix, content, this.listDepth + 2));
    }

    // ── Numbered list ──────────────────────────────────────────────────────
    const numberedMatch = line.match(/^(\s*)(\d+\.)\s+(.+)$/);
    if (numberedMatch) {
      this.listDepth = numberedMatch[1].length;
      const prefix = `${numberedMatch[1]}${numberedMatch[2]} `;
      const content = this.renderInline(numberedMatch[3]);
      return flushAndRender(this.wrapWithHangingIndent(prefix, content, this.listDepth + prefix.trim().length + 1));
    }

    // ── Blockquote ──────────────────────────────────────────────────────────
    const quoteMatch = line.match(/^>\s?(.*)$/);
    if (quoteMatch) {
      this.listDepth = 0;
      return flushAndRender(`${c.dim()}\u2502 ${this.renderInline(quoteMatch[1], c.dim())}${c.reset()}`);
    }

    // ── Continuation of a list item (indented, not a new item) ───────────────
    if (this.listDepth > 0 && /^\s+/.test(line) && line.trim()) {
      const indent = " ".repeat(this.listDepth + 2);
      return flushAndRender(`${indent}${this.renderInline(line.trim())}`);
    }

    // ── Regular line: buffer for cross-line inline formatting ────────────────
    if (line.trim() === "") {
      const f = this.flushInlineBuffer();
      this.listDepth = 0;
      return f !== null ? f + "\n" : "";
    }

    // Add to paragraph buffer and check if inline markers are balanced.
    // If balanced (even count of **, *, ~~, `), flush immediately so
    // streaming feel is preserved. If unbalanced, buffer until the next
    // line completes the formatting.
    this.pendingInline.push(line);
    if (this.inlineMarkersBalanced(this.pendingInline.join(" "))) {
      return this.flushInlineBuffer();
    }
    return null;
  }

  /**
   * Check if inline formatting markers (**, *, ~~, `) are balanced
   * (even count) in the given text. Used to decide whether a paragraph
   * buffer can be flushed or needs to wait for the next line.
   */
  private inlineMarkersBalanced(text: string): boolean {
    // Count ** (bold)
    const boldCount = (text.match(/\*\*/g) || []).length;
    if (boldCount % 2 !== 0) return false;
    // Count ~~ (strikethrough)
    const strikeCount = (text.match(/~~/g) || []).length;
    if (strikeCount % 2 !== 0) return false;
    // Count ` (code spans)
    const codeCount = (text.match(/`/g) || []).length;
    if (codeCount % 2 !== 0) return false;
    // Count * (italic, excluding ** which are already counted)
    const withoutBold = text.replace(/\*\*/g, "");
    const italicCount = (withoutBold.match(/\*/g) || []).length;
    if (italicCount % 2 !== 0) return false;
    return true;
  }

  /**
   * Flush the pending inline paragraph buffer: join buffered lines with
   * spaces and render as a single renderInline call. Returns null if empty.
   */
  private flushInlineBuffer(): string | null {
    if (this.pendingInline.length === 0) return null;
    const joined = this.pendingInline.join(" ");
    this.pendingInline = [];
    return this.renderInline(joined);
  }

  /**
   * Wrap content to fit within cols, applying a hanging indent to
   * continuation lines so they align under the list item text.
   */
  private wrapWithHangingIndent(
    prefix: string,
    content: string,
    indent: number
  ): string {
    const maxWidth = this.cols - indent;
    if (maxWidth <= 0) return prefix + content;
    if (stripAnsi(content).length <= maxWidth) {
      return prefix + content;
    }
    const lines = wrapText(content, maxWidth).split("\n");
    const indentStr = " ".repeat(indent);
    return lines
      .map((l, i) => (i === 0 ? prefix + l : indentStr + l))
      .join("\n");
  }

  /**
   * Render inline markdown: bold, italic, strikethrough, code, links, autolinks.
   * The baseColour (default: primary text) is wrapped around the
   * result with nestSafe re-application so inner ANSI resets don't kill it.
   * Pass c.dim() for thinking blocks and blockquotes.
   */
  private renderInline(text: string, baseColour: string = c.text()): string {
    if (!text) return "";

    // Extract code spans first (protect from bold/italic processing)
    const codeSpans: string[] = [];
    let processed = text.replace(/`([^`]+)`/g, (_match, content: string) => {
      codeSpans.push(content);
      return `\x00CODE${codeSpans.length - 1}\x00`;
    });

    // Extract links and autolinks before bold/italic to prevent the link
    // regex from matching [1m / [3m in ANSI codes emitted by bold/italic.
    const links: string[] = [];
    processed = processed.replace(/\[([^\]]+)\]\([^)]+\)/g, (match) => {
      links.push(match);
      return `\x00LINK${links.length - 1}\x00`;
    });
    const autolinks: string[] = [];
    processed = processed.replace(/<(https?:\/\/[^>]+)>/g, (match) => {
      autolinks.push(match);
      return `\x00AURL${autolinks.length - 1}\x00`;
    });

    // Bold: **text** or __text__
    processed = processed.replace(/\*\*([^*]+)\*\*/g, `${c.bold()}$1${c.reset()}`);
    processed = processed.replace(/__([^_]+)__/g, `${c.bold()}$1${c.reset()}`);

    // Italic: *text* or _text_ (but not ** or __ which are bold)
    processed = processed.replace(/(?<!\*)\*(?!\*)([^*]+)\*(?!\*)/g, `${c.italic()}$1${c.reset()}`);
    processed = processed.replace(/(?<!_)_(?!_)([^_]+)_(?!_)/g, `${c.italic()}$1${c.reset()}`);

    // Strikethrough: ~~text~~
    processed = processed.replace(/~~([^~]+)~~/g, `\x1b[9m$1\x1b[0m`);

    // Restore links: [text](url) -> accent coloured text
    processed = processed.replace(
      /\x00LINK(\d+)\x00/g,
      (_match, idx: string) => {
        const m = links[parseInt(idx)].match(/\[([^\]]+)\]\(([^)]+)\)/);
        return m ? `${c.accent()}${m[1]}${c.reset()}` : links[parseInt(idx)];
      }
    );

    // Restore autolinks: <https://...> -> accent coloured URL
    processed = processed.replace(
      /\x00AURL(\d+)\x00/g,
      (_match, idx: string) => `${c.accent()}${autolinks[parseInt(idx)].replace(/[<>]/g, "")}${c.reset()}`
    );

    // Restore code spans with white colour
    processed = processed.replace(
      /\x00CODE(\d+)\x00/g,
      (_match, idx: string) => `${c.white()}${codeSpans[parseInt(idx)]}${c.reset()}`
    );

    // Wrap in base colour with nestSafe re-application so inner resets
    // (from bold, code spans, links) don't kill the base colour.
    const reopen = `${c.reset()}${baseColour}`;
    return `${baseColour}${processed.replace(/\x1b\[0m/g, reopen)}${c.reset()}`;
  }

  /**
   * Reset state for a new response.
   */
  reset(): void {
    this.inCodeBlock = false;
    this.inThinkBlock = false;
    this.listDepth = 0;
    this.pendingTable = [];
    this.tableConfirmed = false;
    this.pendingInline = [];
  }
}