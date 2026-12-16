/**
 * Interactive input handler. Uses Layout for all screen positioning.
 * Raw mode keystroke handling for prompt(), ask(), password(), select().
 * Zero external dependencies.
 */

import { style } from "./theme.js";
import { stripAnsi, truncate, fuzzyMatch } from "./text.js";
import { splitVisualRows } from "./text.js";
import { isModifierPressed } from "./native_modifiers.js";

/**
 * Newline-without-submit sequences. Terminals do not reliably distinguish
 * Shift+Enter from Enter, but bare LF (Ctrl+J) and kitty-protocol modified
 * returns are distinct from carriage return and are honoured as newline.
 */
export function isNewlineModifier(key: string): boolean {
  // Bare LF: Ctrl+J on nearly every terminal.
  if (key === "\n" || key === "\x0a") return true;
  // Kitty/modifyOtherKeys modified returns: Shift/Ctrl/Alt + Enter.
  if (/^\x1b\[(?:1;[2-8]u|13;[2-8]~)$/.test(key)) return true;
  // Legacy modifyOtherKeys form: CSI 27;modifier;13~.
  if (/^\x1b\[27;[2-8];13~$/.test(key)) return true;
  return false;
}

// Re-export pure functions for backward compatibility with tests
export { stripAnsi, visualRows, renderLine, stripModelTokens, stripThinkingBlocks } from "./text.js";
import { visualRows, renderLine } from "./text.js";

// ── Legacy pure function exports (used by tests) ────────────────────────────
// Also export the helper functions that other code might use
export { truncate, fuzzyMatch };

/** Mask every entered character so secrets are never echoed in plaintext. */
export function maskPassword(value: string): string {
  return "*".repeat(Array.from(value).length);
}

// ── Legacy rendering helpers (used by ask/password fallback) ────────────────

/**
 * Emit ANSI sequences to clear a multi-row render and position
 * the cursor at the start of the first row.
 */
export function clearRows(rows: number): void {
  if (rows <= 0) return;
  let seq = "";
  seq += `\x1b[${rows - 1}A`;
  for (let i = 0; i < rows; i++) {
    seq += "\x1b[2K\r";
    if (i < rows - 1) seq += "\n";
  }
  if (rows > 1) {
    seq += `\x1b[${rows - 1}A`;
  }
  process.stdout.write(seq);
}

/**
 * Render a line and return the number of rows it occupied.
 */
export function renderLineFull(prefix: string, buffer: string, cols: number): number {
  const { text, rows } = renderLine(prefix, buffer, cols);
  process.stdout.write(text);
  return rows;
}

/**
 * Atomic clear + redraw using \r + space-fill for single-row,
 * or ANSI escape sequences for multi-row.
 */
export function atomicRedraw(prefix: string, buffer: string, cols: number, prevVisibleLen: number, prevRows: number): { visibleLen: number; rows: number } {
  const { text, rows } = renderLine(prefix, buffer, cols);
  const visibleLen = stripAnsi(text).length;

  if (prevRows <= 1) {
    process.stdout.write("\x1b[2K\r" + text);
  } else {
    let out = "";
    if (prevRows > 1) out += `\x1b[${prevRows - 1}A`;
    for (let i = 0; i < prevRows; i++) {
      out += "\x1b[2K";
      if (i < prevRows - 1) out += "\n";
    }
    if (prevRows > 1) out += `\x1b[${prevRows - 1}A`;
    out += text;
    process.stdout.write(out);
  }

  return { visibleLen, rows };
}

export function isControlSequence(key: string): boolean {
  return /^\x1b(?:\[[0-?]*[ -/]*[@-~]|O.)/.test(key);
}

export function isEnterKey(key: string): boolean {
  return key.includes("\r") || key.includes("\n");
}

function textBeforeEnter(key: string): string {
  return key.split(/[\r\n]/, 1)[0].replace(/\x1b/g, "");
}

/**
 * A data event carrying two or more newlines is a multi-line paste —
 * terminals deliver pasted blocks as one chunk. Submitting on the first
 * newline would drop everything after it.
 */
export function isMultiLinePaste(key: string): boolean {
  return (key.match(/[\r\n]/g) ?? []).length >= 2;
}

/** Flatten a pasted block into one clean line of text. */
export function normalizePastedLines(key: string): string {
  return key.replace(/\r?\n/g, " ").replace(/\x1b/g, "").trim();
}

// ── Keyboard protocol negotiation ────────────────────────────────────────────
// Terminals send plain \r for both Enter and Shift+Enter by default, making
// them indistinguishable. Requesting modifyOtherKeys level 2 — supported by
// Apple Terminal, iTerm2, and kitty-protocol terminals — makes Shift+Enter
// arrive as CSI 27;2;13~ instead. Fail-soft: unsupported terminals ignore it.
const KBD_ENABLE = "\x1b[\u003e4;2m";
const KBD_DISABLE = "\x1b[\u003e4;0m";

function enableExtendedKeyboard(): void {
  if (process.stdin.isTTY && process.stdout.isTTY) process.stdout.write(KBD_ENABLE);
}
function disableExtendedKeyboard(): void {
  if (process.stdout.isTTY) process.stdout.write(KBD_DISABLE);
}

// ── Slash Commands definitions ───────────────────────────────────────────────

const SLASH_COMMANDS = [
  { name: "/help", desc: "Show available commands" },
  { name: "/quit", desc: "Exit weave" },
  { name: "/new", desc: "Start a fresh session" },
  { name: "/resume", desc: "Restore recent conversation" },
  { name: "/model", desc: "Switch LLM model" },
  { name: "/provider", desc: "Switch provider" },
  { name: "/config", desc: "Show current config" },
  { name: "/onboard", desc: "Set up user profile" },
  { name: "/memory", desc: "Show memory entries" },
  { name: "/rules", desc: "Show, add, or remove rules" },
  { name: "/persona", desc: "Show or change persona" },
  { name: "/lint", desc: "Run memory linter" },
  { name: "/skills", desc: "List loaded skills" },
  { name: "/create-skill", desc: "Create a new skill" },
  { name: "/learn", desc: "Show observations or use /learn review" },
  { name: "/route", desc: "Classify a prompt" },
  { name: "/tools", desc: "Toggle tool transcript" },
  { name: "/thinking", desc: "Toggle thinking/reasoning blocks" },
  { name: "/init-agent", desc: "Scaffold .weave/" },
];

export function resolveSlashInput(buf: string, selectedIdx: number = 0): string {
  if (!buf.startsWith("/")) return buf;
  if (/\s/.test(buf)) return buf;
  const matches = SLASH_COMMANDS.filter((c) => c.name.startsWith(buf));
  if (matches.length === 0) return buf;
  const idx = Math.max(0, Math.min(selectedIdx, matches.length - 1));
  return matches[idx].name;
}

// ── Input class ──────────────────────────────────────────────────────────────

export class Input {
  private isTTY: boolean;
  private pipedBuffer: string[] = [];
  private pipedLoaded = false;
  private layout: import("./layout.js").Layout | null = null;

  constructor(layout?: import("./layout.js").Layout) {
    this.isTTY = process.stdin.isTTY !== false;
    if (layout) this.layout = layout;
  }

  setLayout(layout: import("./layout.js").Layout): void {
    this.layout = layout;
  }

  /**
   * Main REPL prompt. Uses Layout for fixed input area and slash overlay.
   */
  prompt(slashCallback?: () => Promise<string | null>, onExpandTool?: () => void): Promise<string> {
    if (!this.isTTY) return this.readPiped();
    if (!this.layout) return this.promptFallback();

    const layout = this.layout;
    const prefix = `${style.accent("\u203a")} `;

    return new Promise((resolve) => {
      let buf = "";
      let selectedIdx = 0;
      let overlayVisible = false;

      const slashMatches = () =>
        buf.startsWith("/") ? SLASH_COMMANDS.filter((c) => c.name.startsWith(buf)) : [];

      const buildOverlayLines = (): string[] => {
        const matches = slashMatches();
        if (matches.length === 0) return [];

        const visibleCount = Math.min(matches.length, 7);
        const startIndex = Math.max(
          0,
          Math.min(selectedIdx - Math.floor(visibleCount / 2), matches.length - visibleCount)
        );
        const overlayLines: string[] = [];
        for (let i = startIndex; i < startIndex + visibleCount; i++) {
          const isSel = i === selectedIdx;
          const itemPrefix = isSel ? `${style.accent("\u2192")} ` : "  ";
          const name = isSel ? style.text(matches[i].name) : style.faint(matches[i].name);
          const spacing = " ".repeat(Math.max(1, 18 - stripAnsi(matches[i].name).length));
          overlayLines.push(`${itemPrefix}${name}${style.faint(`${spacing}${matches[i].desc}`)}`);
        }
        overlayLines.push(style.faint("  \u2191\u2193 select \u00b7 Tab complete \u00b7 Enter run"));
        return overlayLines;
      };

      const redraw = () => {
        const matches = slashMatches();
        if (matches.length > 0) {
          selectedIdx = Math.max(0, Math.min(selectedIdx, matches.length - 1));
        }

        const shouldShowOverlay = matches.length > 0;
        if (shouldShowOverlay && !overlayVisible) {
          // Show overlay
          overlayVisible = true;
          layout.showOverlay(buildOverlayLines());
        } else if (shouldShowOverlay && overlayVisible) {
          // Update overlay
          layout.updateOverlay(buildOverlayLines());
        } else if (!shouldShowOverlay && overlayVisible) {
          // Hide overlay
          overlayVisible = false;
          layout.hideOverlay();
        }

        // Draw input
        layout.drawInputWithPrefix(prefix, buf);
      };

      process.stdin.setRawMode(true);
      process.stdin.resume();
      process.stdin.setEncoding("utf-8");
      enableExtendedKeyboard();
      redraw();

      const onData = (key: string) => {
        // Ctrl+O: expand/collapse last tool call
        if (key === "\x0f") {
          onExpandTool?.();
          return;
        }
        // Arrow up
        if (key === "\x1b[A" || key.includes("\x1b[A")) {
          const matches = slashMatches();
          if (matches.length > 0) {
            selectedIdx = selectedIdx === 0 ? matches.length - 1 : selectedIdx - 1;
            redraw();
          }
          return;
        }
        // Arrow down
        if (key === "\x1b[B" || key.includes("\x1b[B")) {
          const matches = slashMatches();
          if (matches.length > 0) {
            selectedIdx = selectedIdx === matches.length - 1 ? 0 : selectedIdx + 1;
            redraw();
          }
          return;
        }
        // Tab: complete to selected match
        if (key === "\t" || key === "\x09") {
          const matches = slashMatches();
          if (matches.length > 0) {
            buf = matches[selectedIdx].name;
            selectedIdx = 0;
            redraw();
          }
          return;
        }
        // Multi-line paste: a chunk with two or more newlines is a pasted
        // block, not an Enter keypress — append it all instead of dropping
        // everything after the first line.
        if (isMultiLinePaste(key)) {
          buf += normalizePastedLines(key);
          selectedIdx = 0;
          redraw();
          return;
        }
        // Newline modifier (Ctrl+J / kitty Shift+Enter): insert a newline in
        // the buffer instead of submitting.
        if (isNewlineModifier(key)) {
          buf += "\n";
          selectedIdx = 0;
          redraw();
          return;
        }
        // Enter: submit. Some terminals coalesce text and CR/LF into one
        // data event (e.g. "/h\r"); keep the text before submitting.
        if (isEnterKey(key)) {
          // Apple Terminal (and win32) send plain CR for Shift+Enter; the
          // only reliable distinction is the OS modifier state at press time.
          if ((key === "\r" || key === "\x0d") && isModifierPressed("shift")) {
            buf += "\n";
            selectedIdx = 0;
            redraw();
            return;
          }
          const before = textBeforeEnter(key);
          if (before) buf += before;
          cleanup();
          if (overlayVisible) {
            layout.hideOverlay();
            overlayVisible = false;
          }
          // Clear input area
          layout.beginInput();
          resolve(resolveSlashInput(buf, selectedIdx));
          return;
        }
        // Escape: clear buffer or cancel
        if (key === "\x1b") {
          if (overlayVisible) {
            layout.hideOverlay();
            overlayVisible = false;
          }
          if (buf) {
            buf = "";
            selectedIdx = 0;
            redraw();
          }
          return;
        }
        // Backspace
        if (key === "\x7f" || key === "\b") {
          if (buf.length > 0) {
            buf = buf.slice(0, -1);
            selectedIdx = 0;
            redraw();
          }
          return;
        }
        // Ctrl+C
        if (key === "\x03") {
          cleanup();
          if (overlayVisible) {
            layout.hideOverlay();
            overlayVisible = false;
          }
          layout.cleanup();
          process.stdout.write("\n");
          process.exit(0);
        }
        // Multi-char (pasted text, special keys)
        if (isControlSequence(key)) {
          return;
        }
        if (key.length > 1) {
          const cleaned = key.replace(/[\r\n\x1b]/g, "");
          if (cleaned) {
            buf += cleaned;
            selectedIdx = 0;
            redraw();
          }
          return;
        }
        // Printable
        if (key >= " " && key <= "~") {
          buf += key;
          selectedIdx = 0;
          redraw();
        }
      };

      const cleanup = () => {
        process.stdin.removeListener("data", onData);
        disableExtendedKeyboard();
        process.stdin.setRawMode(false);
        process.stdin.pause();
      };

      process.stdin.on("data", onData);
    });
  }

  /**
   * Simple question prompt. Uses Layout input area when available.
   * Falls back to inline rendering when no Layout (onboarding).
   */
  ask(question: string): Promise<string> {
    if (!this.isTTY) return this.readPiped();

    if (this.layout) {
      return this.askWithLayout(question);
    }

    return this.askInline(question);
  }

  private askWithLayout(question: string): Promise<string> {
    const layout = this.layout!;

    return new Promise((resolve) => {
      let buf = "";

      // Print question to conversation area
      layout.println(question);

      // Draw input area for response
      layout.drawInput("");

      process.stdin.setRawMode(true);
      process.stdin.resume();
      process.stdin.setEncoding("utf-8");

      const redraw = () => {
        layout.drawInput(buf);
      };

      const onData = (key: string) => {
        if (isEnterKey(key)) {
          cleanup();
          layout.drawInput("");
          resolve(buf);
        } else if (key === "\x7f" || key === "\b") {
          if (buf.length > 0) {
            buf = buf.slice(0, -1);
            redraw();
          }
        } else if (key === "\x03") {
          cleanup();
          layout.cleanup();
          process.exit(0);
        } else if (isControlSequence(key)) {
          return;
        } else if (key.length > 1) {
          const cleaned = key.replace(/[\r\n\x1b]/g, "");
          if (cleaned) {
            buf += cleaned;
            redraw();
          }
        } else if (key >= " " && key <= "~") {
          buf += key;
          redraw();
        }
      };

      const cleanup = () => {
        process.stdin.removeListener("data", onData);
        process.stdin.setRawMode(false);
        process.stdin.pause();
      };

      process.stdin.on("data", onData);
    });
  }

  private askInline(question: string): Promise<string> {
    return new Promise((resolve) => {
      let buf = "";
      const cols = process.stdout.columns || 80;
      let prevVisibleLen = 0;
      let prevRows = 1;

      process.stdin.setRawMode(true);
      process.stdin.resume();
      process.stdin.setEncoding("utf-8");

      const redraw = () => {
        const result = atomicRedraw(question, buf, cols, prevVisibleLen, prevRows);
        prevVisibleLen = result.visibleLen;
        prevRows = result.rows;
      };

      process.stdout.write(question);
      prevVisibleLen = stripAnsi(question).length;
      prevRows = visualRows(question, cols);

      const onData = (key: string) => {
        if (isEnterKey(key)) {
          cleanup();
          process.stdout.write("\n");
          resolve(buf);
        } else if (key === "\x7f" || key === "\b") {
          if (buf.length > 0) {
            buf = buf.slice(0, -1);
            redraw();
          }
        } else if (key === "\x03") {
          cleanup();
          process.exit(0);
        } else if (isControlSequence(key)) {
          return;
        } else if (key.length > 1) {
          const cleaned = key.replace(/[\r\n\x1b]/g, "");
          if (cleaned) {
            buf += cleaned;
            redraw();
          }
        } else if (key >= " " && key <= "~") {
          buf += key;
          redraw();
        }
      };

      const cleanup = () => {
        process.stdin.removeListener("data", onData);
        process.stdin.setRawMode(false);
        process.stdin.pause();
      };

      process.stdin.on("data", onData);
    });
  }

  /**
   * Password input. Masked display.
   */
  password(question: string): Promise<string> {
    if (!this.isTTY) return this.ask(question);

    if (this.layout) {
      return this.passwordWithLayout(question);
    }

    return this.passwordInline(question);
  }

  private passwordWithLayout(question: string): Promise<string> {
    const layout = this.layout!;

    return new Promise((resolve) => {
      let buf = "";
      const getVisible = () => maskPassword(buf);

      layout.println(question);
      layout.drawInput(getVisible());

      process.stdin.setRawMode(true);
      process.stdin.resume();
      process.stdin.setEncoding("utf-8");

      const onData = (key: string) => {
        if (isEnterKey(key)) {
          cleanup();
          layout.drawInput("");
          resolve(buf);
        } else if (key === "\x7f" || key === "\b") {
          if (buf.length > 0) {
            buf = buf.slice(0, -1);
            layout.drawInput(getVisible());
          }
        } else if (key === "\x03") {
          cleanup();
          layout.cleanup();
          process.exit(0);
        } else if (isControlSequence(key)) {
          return;
        } else if (key.length > 1) {
          const cleaned = key.replace(/[\r\n\x1b]/g, "");
          if (cleaned) {
            buf += cleaned;
            layout.drawInput(getVisible());
          }
        } else if (key >= " " && key <= "~") {
          buf += key;
          layout.drawInput(getVisible());
        }
      };

      const cleanup = () => {
        process.stdin.removeListener("data", onData);
        process.stdin.setRawMode(false);
        process.stdin.pause();
      };

      process.stdin.on("data", onData);
    });
  }

  private passwordInline(question: string): Promise<string> {
    return new Promise((resolve) => {
      let buf = "";
      const cols = process.stdout.columns || 80;
      let prevVisibleLen = 0;
      let prevRows = 1;
      const getVisible = () => maskPassword(buf);

      const redraw = () => {
        const result = atomicRedraw(question, getVisible(), cols, prevVisibleLen, prevRows);
        prevVisibleLen = result.visibleLen;
        prevRows = result.rows;
      };

      process.stdin.setRawMode(true);
      process.stdin.resume();
      process.stdin.setEncoding("utf-8");

      process.stdout.write(question + getVisible());
      prevVisibleLen = stripAnsi(question + getVisible()).length;

      const onData = (key: string) => {
        if (isEnterKey(key)) {
          cleanup();
          process.stdout.write("\n");
          resolve(buf);
        } else if (key === "\x7f" || key === "\b") {
          if (buf.length > 0) {
            buf = buf.slice(0, -1);
            redraw();
          }
        } else if (key === "\x03") {
          cleanup();
          process.exit(0);
        } else if (isControlSequence(key)) {
          return;
        } else if (key.length > 1) {
          const cleaned = key.replace(/[\r\n\x1b]/g, "");
          if (cleaned) {
            buf += cleaned;
            redraw();
          }
        } else if (key >= " " && key <= "~") {
          buf += key;
          redraw();
        }
      };

      const cleanup = () => {
        process.stdin.removeListener("data", onData);
        process.stdin.setRawMode(false);
        process.stdin.pause();
      };

      process.stdin.on("data", onData);
    });
  }

  /**
   * Arrow-key selector with fuzzy type-to-filter.
   * Renders as a transient overlay anchored to the input area.
   */
  select(options: string[], header?: string, activeIndex?: number, mode?: "model"): Promise<number> {
    if (!this.isTTY || options.length === 0) return Promise.resolve(-1);
    if (!this.layout) return this.selectFallback(options, header);

    const layout = this.layout;
    const model = mode === "model";
    const prefix = model ? style.accent("Search models › ") : `${style.accent("\u203a")} `;

    return new Promise((resolve) => {
      const initial = model && activeIndex !== undefined && activeIndex >= 0 && activeIndex < options.length ? activeIndex : 0;
      let selected = initial;
      let query = "";
      let filtered: number[] = options.map((_, i) => i);

      const updateFilter = () => {
        filtered = query
          ? options.map((opt, i) => ({ opt, i })).filter(({ opt }) => fuzzyMatch(opt, query)).map(({ i }) => i)
          : options.map((_, i) => i);
        if (model && query) {
          const key = query.trim().toLowerCase();
          const rank = (index: number) => {
            const label = options[index].toLowerCase();
            if (label.startsWith(key + " ") || label.includes(`(${key})`)) return 0;
            return label.includes(key) ? 1 : 2;
          };
          filtered.sort((a, b) => rank(a) - rank(b));
        }
        selected = query ? 0 : initial;
      };

      const buildOverlayLines = (): string[] => {
        const overlayLines: string[] = [];
        if (header) {
          const singleLineHeader = header.replace(/\s*\n+\s*/g, " ").trim();
          overlayLines.push(`${style.logo("weave")} ${style.faint("\u00b7")} ${style.text(singleLineHeader)}`);
        }
        if (filtered.length === 0) {
          overlayLines.push(style.faint("  no matches"));
        } else {
          const available = Math.max(1, layout.convHeight - overlayLines.length - 1);
          const visibleCount = Math.min(filtered.length, available, model ? 10 : Infinity);
          const start = Math.max(0, Math.min(selected - Math.floor(visibleCount / 2), filtered.length - visibleCount));
          for (let i = start; i < start + visibleCount; i++) {
            const idx = filtered[i];
            const isSel = i === selected;
            const isActive = idx === activeIndex;
            const cursor = isSel ? `${style.accent("\u2192")} ` : "  ";
            if (model) {
              const marker = isActive ? style.accent("✓ ") : "  ";
              const label = truncate(options[idx], Math.max(1, layout.cols - 5));
              overlayLines.push(cursor + marker + (isSel ? style.logo(label) : style.text(label)));
              continue;
            }
            const text = activeIndex === undefined
              ? (isSel ? style.text(options[idx]) : style.faint(options[idx]))
              : (isActive ? style.accent(options[idx]) : (isSel ? style.muted(options[idx]) : style.faint(options[idx])));
            overlayLines.push(`${cursor}${text}`);
          }
        }
        if (model) {
          const position = filtered.length ? (selected+1)+"/"+filtered.length : "0";
          overlayLines.push(style.faint(truncate("  "+position+" · ↑↓ move · Enter choose · Esc cancel",layout.cols-1)));
          return overlayLines;
        }
        overlayLines.push(style.faint("  \u2191\u2193 select \u00b7 Enter choose \u00b7 Esc cancel"));
        return overlayLines;
      };

      const redraw = () => {
        if (filtered.length > 0) {
          selected = Math.max(0, Math.min(selected, filtered.length - 1));
        }
        layout.updateOverlay(buildOverlayLines());
        layout.drawInputWithPrefix(prefix, query);
      };

      process.stdin.setRawMode(true);
      process.stdin.resume();
      process.stdin.setEncoding("utf-8");
      layout.showOverlay(buildOverlayLines());
      layout.drawInputWithPrefix(prefix, query);

      const onData = (key: string) => {
        if (model && (key === "\x1b[5~" || key === "\x1b[6~")) {
          const page = Math.max(1, Math.min(10,layout.convHeight-2));
          selected += key === "\x1b[5~" ? -page : page;
          redraw();
          return;
        }
        if (key === "\x1b[A" || key.includes("\x1b[A")) {
          if (filtered.length > 0) {
            selected = selected === 0 ? filtered.length - 1 : selected - 1;
            redraw();
          }
          return;
        }
        if (key === "\x1b[B" || key.includes("\x1b[B")) {
          if (filtered.length > 0) {
            selected = selected === filtered.length - 1 ? 0 : selected + 1;
            redraw();
          }
          return;
        }
        if (key === "\t" || key === "\x09") {
          if (filtered.length > 0) {
            query = options[filtered[selected]];
            updateFilter();
            redraw();
          }
          return;
        }
        if (isEnterKey(key)) {
          if (model && !isControlSequence(key)) {
            const typed = textBeforeEnter(key);
            if (typed) { query += typed; updateFilter(); redraw(); }
          }
          if (filtered.length === 0) return;
          const chosen = filtered[selected];
          cleanup();
          layout.hideOverlay();
          layout.beginInput();
          resolve(chosen);
          return;
        }
        if (key === "\x1b" || (model && key === "\x03")) {
          cleanup();
          layout.hideOverlay();
          layout.beginInput();
          resolve(-1);
          return;
        }
        if (key === "\x7f" || key === "\b") {
          if (query.length > 0) {
            query = query.slice(0, -1);
            updateFilter();
            redraw();
          }
          return;
        }
        if (key === "\x03") {
          cleanup();
          layout.hideOverlay();
          layout.cleanup();
          process.stdout.write("\n");
          process.exit(0);
        }
        if (key.length === 1 && key >= " " && key <= "~") {
          query += key;
          updateFilter();
          redraw();
          return;
        }
        if (isControlSequence(key)) {
          return;
        }
        if (key.length > 1) {
          const cleaned = key.replace(/[\r\n\x1b]/g, "");
          if (cleaned) {
            query += cleaned;
            updateFilter();
            redraw();
          }
        }
      };

      const cleanup = () => {
        process.stdin.removeListener("data", onData);
        process.stdin.setRawMode(false);
        process.stdin.pause();
      };

      process.stdin.on("data", onData);
    });
  }

  // ── Fallbacks (no Layout, for non-REPL contexts) ──────────────────────────

  private async promptFallback(): Promise<string> {
    // Simple inline prompt without Layout
    return new Promise((resolve) => {
      let buf = "";
      const prefix = `${style.accent("\u203a")} `;
      const cols = process.stdout.columns || 80;
      let prevVisibleLen = 0;
      let prevRows = 1;

      process.stdin.setRawMode(true);
      process.stdin.resume();
      process.stdin.setEncoding("utf-8");

      const redraw = () => {
        const result = atomicRedraw(prefix, buf, cols, prevVisibleLen, prevRows);
        prevVisibleLen = result.visibleLen;
        prevRows = result.rows;
      };

      process.stdout.write(prefix);
      prevVisibleLen = stripAnsi(prefix).length;
      prevRows = 1;

      const onData = (key: string) => {
        // Multi-line paste arrives as one chunk with multiple newlines;
        // treat it as text instead of an Enter keypress.
        if (isMultiLinePaste(key)) {
          buf += normalizePastedLines(key);
          redraw();
          return;
        }
        if (isNewlineModifier(key)) {
          buf += "\n";
          redraw();
          return;
        }
        if (isEnterKey(key)) {
          cleanup();
          process.stdout.write("\n");
          resolve(buf);
        } else if (key === "\x7f" || key === "\b") {
          if (buf.length > 0) {
            buf = buf.slice(0, -1);
            redraw();
          }
        } else if (key === "\x03") {
          cleanup();
          process.exit(0);
        } else if (isControlSequence(key)) {
          return;
        } else if (key.length > 1) {
          const cleaned = key.replace(/[\r\n\x1b]/g, "");
          if (cleaned) {
            buf += cleaned;
            redraw();
          }
        } else if (key >= " " && key <= "~") {
          buf += key;
          redraw();
        }
      };

      const cleanup = () => {
        process.stdin.removeListener("data", onData);
        process.stdin.setRawMode(false);
        process.stdin.pause();
      };

      process.stdin.on("data", onData);
    });
  }

  startBusySlashCapture(onSubmit: (cmd: string) => void): () => void {
    if (!this.isTTY || !this.layout) return () => {};

    const layout = this.layout;
    const prefix = `${style.accent("\u203a")} `;
    let buf = "";
    let selectedIdx = 0;
    let overlayVisible = false;
    let active = true;

    const slashMatches = () =>
      buf.startsWith("/") ? SLASH_COMMANDS.filter((c) => c.name.startsWith(buf)) : [];

    const buildOverlayLines = (): string[] => {
      const matches = slashMatches();
      if (matches.length === 0) return [];

      const visibleCount = Math.min(matches.length, 7);
      const startIndex = Math.max(
        0,
        Math.min(selectedIdx - Math.floor(visibleCount / 2), matches.length - visibleCount)
      );
      const overlayLines: string[] = [];
      for (let i = startIndex; i < startIndex + visibleCount; i++) {
        const isSel = i === selectedIdx;
        const itemPrefix = isSel ? `${style.accent("\u2192")} ` : "  ";
        const name = isSel ? style.text(matches[i].name) : style.faint(matches[i].name);
        const spacing = " ".repeat(Math.max(1, 18 - stripAnsi(matches[i].name).length));
        overlayLines.push(`${itemPrefix}${name}${style.faint(`${spacing}${matches[i].desc}`)}`);
      }
      overlayLines.push(style.faint("  \u2191\u2193 select \u00b7 Tab complete \u00b7 Enter queue"));
      return overlayLines;
    };

    const redraw = () => {
      if (!active) return;
      const matches = slashMatches();
      if (matches.length > 0) {
        selectedIdx = Math.max(0, Math.min(selectedIdx, matches.length - 1));
      }
      const shouldShowOverlay = buf.startsWith("/") && matches.length > 0;
      if (shouldShowOverlay && !overlayVisible) {
        overlayVisible = true;
        layout.showOverlay(buildOverlayLines());
      } else if (shouldShowOverlay && overlayVisible) {
        layout.updateOverlay(buildOverlayLines());
      } else if (!shouldShowOverlay && overlayVisible) {
        overlayVisible = false;
        layout.hideOverlay();
      }

      if (buf) {
        layout.drawInputWithPrefix(prefix, buf);
      } else {
        layout.beginInput();
      }
    };

    const clearUi = () => {
      if (overlayVisible) {
        layout.hideOverlay();
        overlayVisible = false;
      }
      buf = "";
      selectedIdx = 0;
      layout.beginInput();
    };

    const onData = (key: string) => {
      if (!active) return;

      if (key === "\x03") {
        process.stdin.removeListener("data", onData);
        process.stdin.setRawMode(false);
        process.stdin.pause();
        layout.cleanup();
        process.stdout.write("\n");
        process.exit(0);
      }

      if (!buf && key !== "/") {
        return;
      }

      if (key === "\x1b[A" || key.includes("\x1b[A")) {
        const matches = slashMatches();
        if (matches.length > 0) {
          selectedIdx = selectedIdx === 0 ? matches.length - 1 : selectedIdx - 1;
          redraw();
        }
        return;
      }
      if (key === "\x1b[B" || key.includes("\x1b[B")) {
        const matches = slashMatches();
        if (matches.length > 0) {
          selectedIdx = selectedIdx === matches.length - 1 ? 0 : selectedIdx + 1;
          redraw();
        }
        return;
      }
      if (key === "\t" || key === "\x09") {
        const matches = slashMatches();
        if (matches.length > 0) {
          buf = matches[selectedIdx].name;
          selectedIdx = 0;
          redraw();
        }
        return;
      }
      if (isEnterKey(key)) {
        const before = textBeforeEnter(key);
        if (before) {
          buf += before;
          selectedIdx = 0;
        }
        const cmd = resolveSlashInput(buf, selectedIdx);
        if (cmd.startsWith("/")) {
          clearUi();
          onSubmit(cmd);
        }
        return;
      }
      if (key === "\x1b") {
        clearUi();
        return;
      }
      if (key === "\x7f" || key === "\b") {
        if (buf.length > 0) {
          buf = buf.slice(0, -1);
          selectedIdx = 0;
          redraw();
        }
        return;
      }
      if (isControlSequence(key)) {
        return;
      }
      if (key.length > 1) {
        const cleaned = key.replace(/[\r\n\x1b]/g, "");
        if (cleaned) {
          buf += cleaned;
          selectedIdx = 0;
          redraw();
        }
        return;
      }
      if (key >= " " && key <= "~") {
        buf += key;
        selectedIdx = 0;
        redraw();
      }
    };

    process.stdin.setRawMode(true);
    process.stdin.resume();
    process.stdin.setEncoding("utf-8");
    process.stdin.on("data", onData);

    return () => {
      if (!active) return;
      active = false;
      process.stdin.removeListener("data", onData);
      clearUi();
      process.stdin.setRawMode(false);
      process.stdin.pause();
    };
  }

  private async selectFallback(options: string[], header?: string): Promise<number> {
    // Simple numbered list fallback
    if (header) console.log(`\n${header}`);
    options.forEach((o, i) => console.log(`  ${i + 1}. ${o}`));
    const choice = await this.askInline("Select (number): ");
    const idx = parseInt(choice) - 1;
    if (isNaN(idx) || idx < 0 || idx >= options.length) return -1;
    return idx;
  }

  private async readPiped(): Promise<string> {
    if (!this.pipedLoaded) {
      const chunks: Buffer[] = [];
      for await (const chunk of process.stdin) chunks.push(chunk);
      this.pipedBuffer = Buffer.concat(chunks).toString("utf-8").split("\n").filter(l => l.trim());
      this.pipedLoaded = true;
    }
    return this.pipedBuffer.shift() ?? "";
  }

  close() {}
}