/**
 * Layout: the screen region manager.
 *
 * Divides the terminal into two persistent regions (layer 0):
 *   - Conversation window (top, scrolling via DECSTBM scroll region)
 *   - Human area (bottom 6 rows, fixed: input + status + padding)
 *
 * And one transient layer (layer 1):
 *   - Overlays anchored to the input box (slash menu, model picker)
 *     Float on top of conversation rows, restored when dismissed.
 *
 * All cursor positioning and screen writes go through this class.
 * Input and Renderer call Layout methods; they never write escape
 * sequences directly.
 */

import { stripAnsi, truncate, wrapText, splitVisualRows } from "./text.js";
import { c } from "./theme.js";

// ── ANSI helpers ────────────────────────────────────────────────────────────

const CSI = "\x1b[";

function cursorTo(row: number, col: number): string {
  return `${CSI}${row};${col}H`;
}

function clearLine(): string {
  return `${CSI}2K\r`;
}

function setScrollRegion(top: number, bottom: number): string {
  return `${CSI}${top};${bottom}r`;
}

function resetScrollRegion(): string {
  return `${CSI}r`;
}

// ── Layout class ────────────────────────────────────────────────────────────

export class Layout {
  private _cols: number;
  private _rows: number;
  readonly humanHeight = 6;
  readonly inputRows = 4;

  // Conversation buffer (for overlay restore and resize redraw)
  private lines: string[] = [];
  // Actual row where the next conversation output should begin
  private outputRow: number = 1;

  // Overlay state
  private overlayActive = false;
  private overlayTopRow = 0;
  private overlayRowCount = 0;

  // Last drawn state (for resize redraw)
  private lastInputPrefix: string = "";
  private lastInputBuf: string = "";
  private lastStatusAgent: string = "";
  private lastStatusModel: string = "";
  private lastStatusContextLen: number = 0;
  private lastStatusThinking: string = "";

  constructor() {
    this._cols = process.stdout.columns || 80;
    this._rows = process.stdout.rows || 24;
  }

  // ── Region boundaries (1-indexed) ─────────────────────────────────────────

  get cols(): number { return this._cols; }
  get rows(): number { return this._rows; }
  get convTop(): number { return 1; }
  get convBottom(): number { return this._rows - this.humanHeight; }
  get convHeight(): number { return this.convBottom - this.convTop + 1; }
  get inputTop(): number { return this.convBottom + 1; }
  get statusRow(): number { return this._rows - 1; }

  // ── Lifecycle ─────────────────────────────────────────────────────────────

  init(): void {
    // Set scroll region for conversation area only.
    this.applyScrollRegion();
    // Clear any leftover terminal content in the conversation area
    for (let row = this.convTop; row <= this.convBottom; row++) {
      process.stdout.write(cursorTo(row, 1) + clearLine());
    }
    // Position cursor at top of conversation area
    process.stdout.write(cursorTo(this.convTop, 1));
    // Draw the fixed human area (this moves cursor to input area)
    this.drawHumanArea();
    // Reposition cursor back to conversation area for any subsequent output
    this.outputRow = this.convTop;
    process.stdout.write(cursorTo(this.outputRow, 1));
    // Listen for terminal resize
    process.stdout.on("resize", this.handleResize);
  }

  cleanup(): void {
    // Stop listening for resize
    process.stdout.removeListener("resize", this.handleResize);
    // Reset scroll region to full screen
    process.stdout.write(resetScrollRegion());
    // Move cursor to bottom and print newline
    process.stdout.write(cursorTo(this._rows, 1));
    process.stdout.write("\n");
  }

  /**
   * Apply the scroll region for the conversation area.
   * Called on init and on resize.
   */
  private applyScrollRegion(): void {
    process.stdout.write(setScrollRegion(this.convTop, this.convBottom));
  }

  /**
   * Handle terminal resize: update dimensions, reapply scroll region,
   * redraw conversation from buffer, redraw human area.
   */
  private handleResize = (): void => {
    this._cols = process.stdout.columns || 80;
    this._rows = process.stdout.rows || 24;

    // Reapply scroll region with new boundaries
    this.applyScrollRegion();

    // Redraw conversation area from buffer
    this.redrawConversation();

    // Redraw human area at new position with last drawn state
    this.redrawHumanArea();

    // Reposition overlay if active
    if (this.overlayActive) {
      this.overlayActive = false;
      this.hideOverlay();
    }
  };

  /**
   * Clear and redraw the conversation area from the buffer.
   * Called on resize to fit content into the new dimensions.
   */
  private redrawConversation(): void {
    for (let row = this.convTop; row <= this.convBottom; row++) {
      process.stdout.write(cursorTo(row, 1) + clearLine());
    }

    const visible = this.getVisibleConvLines();
    let row = this.convTop;
    for (const line of visible) {
      this.drawConversationRow(row, line);
      row++;
    }

    this.outputRow = Math.min(this.convBottom, this.convTop + visible.length);
  }

  // ── Conversation output ───────────────────────────────────────────────────

  /**
   * Write text to the conversation area.
   * Wraps each line to the terminal width so text doesn't overflow.
   * The scroll region handles scrolling within the conversation window.
   * Also buffers text for overlay restoration.
   */
  print(text: string): void {
    text = text.replace(/\r\n/g, "\n").replace(/\r/g, "\n");
    const segments = text.split("\n");
    for (let i = 0; i < segments.length; i++) {
      const segment = segments[i];
      const hasNewlineAfter = i < segments.length - 1;

      if (!segment) {
        if (hasNewlineAfter) {
          this.drawConversationRow(this.outputRow, "");
          this.lines.push("");
          process.stdout.write("\r\n");
          this.outputRow = Math.min(this.convBottom, this.outputRow + 1);
        }
        continue;
      }

      const visualRows = this.toVisualRows(segment);
      for (let j = 0; j < visualRows.length; j++) {
        const rowText = visualRows[j];
        this.drawConversationRow(this.outputRow, rowText);
        this.lines.push(rowText);
        const needsBreak = j < visualRows.length - 1 || hasNewlineAfter;
        if (needsBreak) {
          process.stdout.write("\r\n");
          this.outputRow = Math.min(this.convBottom, this.outputRow + 1);
        }
      }
    }
  }

  /**
   * Whether the last line in the conversation buffer is empty.
   * Used by the Renderer to avoid double gaps between turns.
   */
  lastLineIsEmpty(): boolean {
    return this.lines.length > 0 && this.lines[this.lines.length - 1] === "";
  }

  get bufferLength(): number {
    return this.lines.length;
  }

  insertLinesAt(index: number, lines: string[]): void {
    if (index < 0 || index > this.lines.length) return;
    this.lines.splice(index, 0, ...lines);
    this.outputRow = Math.min(this.convBottom, this.outputRow + lines.length);
    this.redrawConversation();
  }

  removeLinesAt(index: number, count: number): void {
    if (index < 0 || index >= this.lines.length || count <= 0) return;
    const actualCount = Math.min(count, this.lines.length - index);
    this.lines.splice(index, actualCount);
    this.outputRow = Math.max(this.convTop, this.outputRow - actualCount);
    this.redrawConversation();
  }

  /**
   * Write a line to the conversation area.
   */
  println(text: string = ""): void {
    this.print(text + "\n");
  }

  /**
   * Clear the conversation area and reset the buffer.
   * Called by /new to start fresh.
   */
  clearConversation(): void {
    this.lines = [];
    this.outputRow = this.convTop;
    for (let row = this.convTop; row <= this.convBottom; row++) {
      process.stdout.write(cursorTo(row, 1) + clearLine());
    }
    process.stdout.write(cursorTo(this.outputRow, 1));
  }

  /**
   * Position cursor at the end of conversation content,
   * ready for new output. Called before agent output begins.
   */
  beginOutput(): void {
    process.stdout.write(cursorTo(this.outputRow, 1));
  }

  /**
   * Begin input mode. Clears the input area and positions cursor.
   */
  beginInput(): void {
    this.drawInput("");
  }

  // ── Human area ────────────────────────────────────────────────────────────

  private drawHumanArea(): void {
    // Clear all human area rows
    for (let i = this.inputTop; i <= this._rows; i++) {
      process.stdout.write(cursorTo(i, 1) + clearLine());
    }
    // Draw default status (empty) and empty input
    this.drawInput("");
  }

  /**
   * Redraw the human area using the last drawn state (after resize).
   */
  private redrawHumanArea(): void {
    // Clear all human area rows at new positions
    for (let i = this.inputTop; i <= this._rows; i++) {
      process.stdout.write(cursorTo(i, 1) + clearLine());
    }
    // Redraw status bar with last values
    this.drawStatus(this.lastStatusAgent, this.lastStatusModel, this.lastStatusContextLen, this.lastStatusThinking);
    // Redraw input with last values
    if (this.lastInputPrefix) {
      this.drawInputWithPrefix(this.lastInputPrefix, this.lastInputBuf);
    } else {
      this.drawInput(this.lastInputBuf);
    }
  }

  /**
   * Draw the input text in the human area.
   * Clears the input region and redraws with the current buffer.
   */
  drawInput(buf: string): void {
    this.lastInputPrefix = "";
    this.lastInputBuf = buf;
    // Batch all writes into one to reduce terminal I/O
    let out = "";
    for (let i = 0; i < this.inputRows; i++) {
      out += cursorTo(this.inputTop + i, 1) + clearLine();
    }
    out += cursorTo(this.inputTop, 1) + `\r${buf}`;
    const visibleLen = stripAnsi(buf).length;
    const cursorCol = Math.min(this._cols, visibleLen + 1);
    out += cursorTo(this.inputTop, cursorCol);
    process.stdout.write(out);
  }

  /**
   * Draw input with a styled prefix (e.g. "› "). Buffers containing newlines
   * wrap across the input rows: Enter-modifier newlines must stay visible
   * instead of collapsing onto one line.
   */
  drawInputWithPrefix(prefix: string, buf: string): void {
    this.lastInputPrefix = prefix;
    this.lastInputBuf = buf;
    const visiblePrefix = stripAnsi(prefix);
    const logical = buf.split("\n");
    let rows: string[] = [];
    for (let i = 0; i < logical.length; i++) {
      const linePrefix = i === 0 ? visiblePrefix : " ".repeat(visiblePrefix.length);
      rows.push(...splitVisualRows(linePrefix + logical[i], this._cols));
    }
    // Cursor is always on the final line — keep the tail visible.
    rows = rows.slice(-this.inputRows);
    let out = "";
    for (let i = 0; i < this.inputRows; i++) {
      out += cursorTo(this.inputTop + i, 1) + clearLine();
    }
    for (let i = 0; i < rows.length; i++) {
      out += cursorTo(this.inputTop + i, 1) + `\r${rows[i]}`;
    }
    const cursorCol = Math.min(this._cols, (rows[rows.length - 1]?.length ?? 0) + 1);
    out += cursorTo(this.inputTop + rows.length - 1, cursorCol);
    process.stdout.write(out);
  }

  /**
   * Draw the status bar: agent name, model, and context length.
   */
  drawStatus(agentName: string, model: string, contextLen: number, thinking: string = ""): void {
    this.lastStatusAgent = agentName;
    this.lastStatusModel = model;
    this.lastStatusContextLen = contextLen;
    this.lastStatusThinking = thinking;
    process.stdout.write(cursorTo(this.statusRow, 1) + clearLine());
    const parts: string[] = [];
    if (agentName && model) {
      parts.push(`${c.accent()}${agentName}${c.reset()} - ${model}`);
    } else if (model) {
      parts.push(model);
    } else if (agentName) {
      parts.push(`${c.accent()}${agentName}${c.reset()}`);
    }
    if (thinking) parts.push(`${c.dim()}thinking:${thinking}${c.reset()}`);
    if (contextLen > 0) parts.push(`${contextLen} ctx`);
    const status = parts.join(" \u00b7 ");
    if (status) {
      process.stdout.write(`\r${status}`);
    }
  }


  // ── Ephemeral info flash ──────────────────────────────────────────────────

  private flashTimer: ReturnType<typeof setTimeout> | null = null;

  flashInfo(text: string): void {
    if (this.flashTimer) {
      clearTimeout(this.flashTimer);
      this.flashTimer = null;
    }

    const row = this.inputTop - 1;
    const content = truncate(text, this.conversationWidth);
    const padding = " ".repeat(Math.max(0, this.conversationWidth - stripAnsi(content).length));
    process.stdout.write(cursorTo(row, 1) + clearLine() + content + padding);

    this.flashTimer = setTimeout(() => {
      this.flashTimer = null;
      const visible = this.getVisibleConvLines();
      const lastLine = visible.length > 0 ? visible[visible.length - 1] : "";
      if (lastLine) {
        const restored = truncate(lastLine, this.conversationWidth);
        const rpad = " ".repeat(Math.max(0, this.conversationWidth - stripAnsi(restored).length));
        process.stdout.write(cursorTo(row, 1) + clearLine() + restored + rpad);
      } else {
        process.stdout.write(cursorTo(row, 1) + clearLine());
      }
      this.parkCursorInHumanArea();
    }, 2500);
  }

  // ── Overlay (layer 1: transient) ──────────────────────────────────────────

  /**
   * Show an overlay above the input area, overlapping conversation rows.
   * Saves the covered conversation content for restoration.
   */
  showOverlay(renderedLines: string[]): void {
    if (this.overlayActive) return;
    if (renderedLines.length === 0) return;

    const maxRows = Math.min(renderedLines.length, this.convHeight);
    this.overlayTopRow = this.inputTop - maxRows;
    this.overlayRowCount = maxRows;
    this.overlayActive = true;

    this.redrawConversation();
    for (let i = 0; i < this.overlayRowCount; i++) {
      this.drawOverlayRow(this.overlayTopRow + i, renderedLines[i]);
    }
  }

  /**
   * Update the overlay content (e.g. selection changed).
   * Redraws all overlay lines.
   */
  updateOverlay(renderedLines: string[]): void {
    if (!this.overlayActive) {
      this.showOverlay(renderedLines);
      return;
    }

    const newRowCount = Math.min(renderedLines.length, this.convHeight);
    const newTopRow = this.inputTop - newRowCount;

    this.overlayTopRow = newTopRow;
    this.overlayRowCount = newRowCount;

    this.redrawConversation();
    for (let i = 0; i < this.overlayRowCount; i++) {
      this.drawOverlayRow(this.overlayTopRow + i, renderedLines[i]);
    }
  }

  /**
   * Hide the overlay and restore the conversation content that was covered.
   */
  hideOverlay(): void {
    if (!this.overlayActive) return;

    this.overlayActive = false;
    this.overlayTopRow = 0;
    this.overlayRowCount = 0;

    this.redrawConversation();
    this.redrawHumanArea();
    // Reposition cursor to the output row for the next print
    process.stdout.write(cursorTo(this.outputRow, 1));
  }

  /**
   * Return the lines currently visible in the conversation window.
   * Pads with empty strings to fill the window.
   */
  private getVisibleConvLines(): string[] {
    return this.lines.slice(-this.convHeight);
  }

  private get conversationWidth(): number {
    // Leave the final terminal cell untouched. Writing exactly `cols` cells
    // then moving to the next row trips terminal autowrap and shows wrap
    // markers (`[`/`]`) in some terminals on startup.
    return Math.max(1, this._cols - 1);
  }

  private toVisualRows(text: string): string[] {
    const wrapped = wrapText(text, this.conversationWidth).split("\n");
    return wrapped.length > 0 ? wrapped : [""];
  }

  private drawConversationRow(row: number, text: string): void {
    const content = truncate(text, this.conversationWidth);
    const visibleLen = stripAnsi(content).length;
    const padding = " ".repeat(Math.max(0, this.conversationWidth - visibleLen));
    process.stdout.write(
      cursorTo(row, 1) + clearLine() + content + padding
    );
  }

  private drawOverlayRow(row: number, text: string): void {
    const content = truncate(text, this.conversationWidth);
    const visibleLen = stripAnsi(content).length;
    const padding = " ".repeat(Math.max(0, this.conversationWidth - visibleLen));
    process.stdout.write(
      cursorTo(row, 1) + clearLine() + c.bgDark() + content + padding + c.reset()
    );
  }

  get hasConversationContent(): boolean {
    return this.lines.length > 0;
  }

  parkCursorInHumanArea(): void {
    const visibleLen = stripAnsi(this.lastInputPrefix).length + stripAnsi(this.lastInputBuf).length;
    const cursorCol = Math.min(this._cols, visibleLen + 1);
    process.stdout.write(cursorTo(this.inputTop, cursorCol));
  }
}