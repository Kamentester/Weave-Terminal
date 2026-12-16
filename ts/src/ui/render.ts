/**
 * Renderer: formats agent output for the conversation window.
 * Uses Layout for all screen positioning. No direct console.log.
 * Streams text line-by-line through MarkdownRenderer for formatting.
 */

import { style } from "./theme.js";
import { stripAnsi, truncate, stripModelTokens } from "./text.js";
import { MarkdownRenderer } from "./markdown.js";
import type { Layout } from "./layout.js";
import type { ToolCall, ToolResult } from "../core/types.js";
import { formatBanner, sortBanners, type BannerEvent } from "../core/banners.js";

export class Renderer {
  private layout: Layout | null;
  private turnCount = 0;
  private bannerShown = false;
  private agentName: string = "";
  private thinkingLevel: string = "";
  private md: MarkdownRenderer = new MarkdownRenderer();
  private streamBuf: string = "";
  private lastToolEntry: { bufferIndex: number; fullLines: string[]; expanded: boolean } | null = null;

  constructor(layout?: Layout) {
    this.layout = layout ?? null;
  }

  /**
   * Write to conversation area via Layout, or fall back to console.log.
   */
  private out(text: string): void {
    if (this.layout) {
      this.layout.print(text);
      this.layout.parkCursorInHumanArea();
    } else {
      process.stdout.write(text);
    }
  }

  private outln(text: string = ""): void {
    this.out(text + "\n");
  }

  banner(model: string, agentName: string, cwd: string): void {
    if (this.bannerShown) return;
    this.bannerShown = true;
    this.agentName = agentName;
    // Position cursor in conversation area before writing
    if (this.layout) this.layout.beginOutput();
    this.outln();
    if (this.layout) this.layout.drawStatus(agentName, model, 0, this.thinkingLevel);
  }

  userMessage(text: string): void {
    if (this.layout) {
      this.layout.beginOutput();
      if (this.layout.hasConversationContent && !this.layout.lastLineIsEmpty()) {
        this.outln();
      }
    }
    this.lastToolEntry = null;
    this.outln(`${style.accent("\u203a")} ${style.text(text)}`);
    // Breathing room between the user message and the response: multi-line
    // inputs read cramped without one blank line after them.
    this.outln();
    this.md.reset();
    this.streamBuf = "";
  }

  responseStart(): void {
    if (this.layout) this.layout.beginOutput();
  }

  /**
   * Stream text: buffer until a complete line, then render with markdown.
   * This gives line-by-line streaming with proper formatting.
   * Returns null when a line is buffered for table look-ahead; the
   * caller skips emitting until the buffer flushes.
   */
  streamText(chunk: string): void {
    if (this.layout) this.md.setCols(this.layout.cols);
    this.streamBuf += chunk;
    while (this.streamBuf.includes("\n")) {
      const idx = this.streamBuf.indexOf("\n");
      const line = stripModelTokens(this.streamBuf.slice(0, idx));
      this.streamBuf = this.streamBuf.slice(idx + 1);
      const rendered = this.md.renderLine(line);
      if (rendered !== null) this.outln(rendered);
    }
  }

  streamEnd(): void {
    if (this.streamBuf) {
      const rendered = this.md.renderLine(stripModelTokens(this.streamBuf));
      if (rendered !== null) this.outln(rendered);
      this.streamBuf = "";
    }
    // Flush any pending table buffer
    const flushed = this.md.flushPending();
    if (flushed !== null) this.outln(flushed);
  }

  toolCallStart(call: ToolCall): void {
    const args = summarizeArgs(call.arguments);
    this.outln(`  ${style.faint("\u2192 " + call.name + (args ? ` ${args}` : ""))}`);
  }

  toolCallResult(result: ToolResult): void {
    const icon = result.status === "ok" ? "\u2713" : "\u2717";
    const singleLine = result.output
      .replace(/\r\n/g, "\n")
      .replace(/\r/g, "\n")
      .replace(/\n+/g, " · ")
      .replace(/\s+/g, " ")
      .trim();
    const preview = truncate(singleLine, 120);
    this.outln(`    ${style.faint(icon + " " + preview)}`);
  }

  compactToolLine(call: ToolCall, result: ToolResult): void {
    const icon = result.status === "ok" ? "\u2713" : "\u2717";
    this.outln(`  ${style.faint("\u2192 " + call.name + " " + icon)}`);
    if (this.layout) {
      const fullLines = this.buildFullLines(result);
      this.lastToolEntry = {
        bufferIndex: this.layout.bufferLength - 1,
        fullLines,
        expanded: false,
      };
    }
  }

  toggleLastToolExpansion(): void {
    if (!this.layout || !this.lastToolEntry) return;
    const entry = this.lastToolEntry;
    if (entry.expanded) {
      this.layout.removeLinesAt(entry.bufferIndex + 1, entry.fullLines.length);
      entry.expanded = false;
    } else {
      this.layout.insertLinesAt(entry.bufferIndex + 1, entry.fullLines);
      entry.expanded = true;
    }
  }

  private buildFullLines(result: ToolResult): string[] {
    const icon = result.status === "ok" ? "\u2713" : "\u2717";
    const maxWidth = (this.layout?.cols ?? 80) - 4;
    const lines = result.output
      .replace(/\r\n/g, "\n")
      .replace(/\r/g, "\n")
      .trim()
      .split("\n")
      .slice(0, 3);
    return lines.map((l, i) =>
      i === 0
        ? `    ${style.faint(icon + " " + truncate(l, maxWidth))}`
        : `      ${style.faint(truncate(l, maxWidth))}`
    );
  }

  turnEnd(turn: number, tokens?: { input: number; output: number }): void {
    this.turnCount = turn;
    if (tokens) {
      this.outln(`  ${style.faint(`turn ${turn} \u00b7 ${tokens.input}\u2192${tokens.output} tokens`)}`);
    }
  }

  done(_turns: number, _stopReason?: string): void {
    // One empty line between turns, but only if the last line isn't already empty
    if (!this.layout || !this.layout.lastLineIsEmpty()) {
      this.outln();
    }
    if (this.layout) this.layout.beginInput();
  }

  error(message: string): void {
    this.outln(`${style.err("error")} ${style.text(message)}`);
    if (this.layout) this.layout.beginInput();
  }

  banners(events: readonly BannerEvent[]): void {
    for (const event of sortBanners(events)) this.outln(`  ${style.muted(formatBanner(event))}`);
  }

  info(message: string): void {
    if (this.layout) {
      this.layout.flashInfo(`${style.muted("info")} ${style.faint(message)}`);
    } else {
      this.outln(`${style.muted("info")} ${style.faint(message)}`);
    }
  }

  permissionPrompt(toolName: string, reason: string): string {
    return `${style.accent("?")} ${style.text(`Allow ${toolName}?`)} ${style.muted(reason)}`;
  }

  /**
   * Update the status bar with current model and context length.
   */
  updateStatus(model: string, contextLen: number): void {
    if (this.layout) this.layout.drawStatus(this.agentName, model, contextLen, this.thinkingLevel);
  }

  setAgentName(name: string): void {
    this.agentName = name;
  }

  setThinkingLevel(level: string): void {
    this.thinkingLevel = level;
  }

  setShowThinking(show: boolean): void {
    this.md.showThinking = show;
  }
}

// ── Helpers ──────────────────────────────────────────────────────────────────

function summarizeArgs(raw: string): string {
  try {
    const args = JSON.parse(raw);
    const keys = Object.keys(args);
    if (keys.length === 0) return "";
    const parts = keys.map((k) => {
      const v = String(args[k]);
      return `${k}=${truncate(v, 40)}`;
    });
    return parts.join(" ");
  } catch {
    return truncate(raw, 40);
  }
}