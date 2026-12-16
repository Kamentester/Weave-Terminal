import { c } from "../../src/ui/theme.js";
import { describe, it, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { MarkdownRenderer } from "../../src/ui/markdown.js";
import { stripAnsi } from "../../src/ui/text.js";

function renderLines(md: MarkdownRenderer, text: string): string[] {
  const lines = text.split("\n");
  const out: string[] = [];
  for (const line of lines) {
    const r = md.renderLine(line);
    if (r !== null) out.push(r);
  }
  const flushed = md.flushPending();
  if (flushed !== null) out.push(flushed);
  return out;
}

function clean(arr: string[]): string[] {
  return arr.map((s) => stripAnsi(s));
}

describe("MarkdownRenderer", () => {
  let md: MarkdownRenderer;

  beforeEach(() => {
    md = new MarkdownRenderer();
    md.setCols(80);
  });

  // ── Tables ────────────────────────────────────────────────────────────────

  describe("tables", () => {
    it("renders a simple GFM table with aligned columns", () => {
      const input = "| Name | Age |\n|---|---|\n| Alice | 30 |\n| Bob | 25 |";
      const result = renderLines(md, input);
      // Table buffering: 4 rows → 1 flush (3 visible lines: header, sep, 2 data)
      assert.equal(result.length, 1, "should produce one multi-line string");
      const lines = result[0].split("\n");
      assert.equal(lines.length, 4, "header + separator + 2 data rows");
      // Header should be bold
      assert.ok(lines[0].includes("\x1b[1m"), "header is bold");
      // Separator should contain ─ and ┼
      assert.ok(lines[1].includes("\u2500"), "separator has horizontal line");
      assert.ok(lines[1].includes("\u253c"), "separator has cross junction");
      // Data rows
      assert.ok(lines[2].includes("Alice"), "row 1 has Alice");
      assert.ok(lines[3].includes("Bob"), "row 2 has Bob");
    });

    it("aligns columns by widest cell", () => {
      const input = "| X | LongHeader |\n|---|---|\n| A | B |";
      const result = renderLines(md, input);
      const lines = result[0].split("\n");
      // "LongHeader" is 11 chars, so column 2 width = 11
      // Header line: "X" + pad + " │ " + "LongHeader"
      const headerClean = stripAnsi(lines[0]);
      assert.ok(headerClean.includes("LongHeader"));
      // Data row: "A" + pad + " │ " + "B" + pad
      const dataClean = stripAnsi(lines[2]);
      assert.ok(dataClean.includes("B"));
      // Both header and data should have the same total visible width
      assert.equal(stripAnsi(lines[0]).length, stripAnsi(lines[2]).length);
    });

    it("does not treat a non-table pipe line as a table", () => {
      const input = "Use a | b in text\nSecond line";
      const result = renderLines(md, input);
      // First line has only 1 pipe and no leading/trailing pipe → not a table row
      // But actually "a | b" has 1 pipe and no leading/trailing pipe, so isTableRow
      // requires >= 2 pipes or leading/trailing pipe. This should not buffer.
      assert.ok(result.length >= 2, "both lines rendered normally");
      assert.ok(result[0].includes("a | b") || stripAnsi(result[0]).includes("a | b"));
    });

    it("flushes unconfirmed table buffer as regular text at stream end", () => {
      // Single pipe row, no separator → not a table
      const r1 = md.renderLine("| col1 | col2 |");
      assert.equal(r1, null, "first pipe row is buffered");
      const flushed = md.flushPending();
      assert.ok(flushed !== null, "buffer flushed at stream end");
      assert.ok(flushed.includes("col1"), "flushed content has col1");
    });

    it("flushes unconfirmed table when next line is not a separator", () => {
      const r1 = md.renderLine("| a | b |");
      assert.equal(r1, null, "buffered");
      const r2 = md.renderLine("regular text");
      assert.ok(r2 !== null);
      // Should contain both the flushed row and the regular text
      assert.ok(r2.includes("a | b") || stripAnsi(r2).includes("a | b"));
      assert.ok(r2.includes("regular text"));
    });

    it("shrinks columns when table exceeds terminal width", () => {
      md.setCols(20);
      const input =
        "| VeryLongHeader | AnotherLong |\n|---|---|\n| data | val |";
      const result = renderLines(md, input);
      const lines = result[0].split("\n");
      // Each line should fit within 20 visible chars
      for (const line of lines) {
        const visible = stripAnsi(line);
        assert.ok(
          visible.length <= 20,
          `line "${visible}" should be <= 20 chars, got ${visible.length}`
        );
      }
    });
  });

  // ── Task lists ─────────────────────────────────────────────────────────────

  describe("task lists", () => {
    it("renders unchecked task", () => {
      const result = md.renderLine("- [ ] todo item");
      assert.ok(result !== null);
      assert.ok(result.includes("\u2610"), "has empty checkbox ☐");
      assert.ok(stripAnsi(result).includes("todo item"));
    });

    it("renders checked task", () => {
      const result = md.renderLine("- [x] done item");
      assert.ok(result !== null);
      assert.ok(result.includes("\u2612"), "has checked checkbox ☒");
      assert.ok(stripAnsi(result).includes("done item"));
    });

    it("renders checked task with capital X", () => {
      const result = md.renderLine("- [X] done item");
      assert.ok(result !== null);
      assert.ok(result.includes("\u2612"), "has checked checkbox ☒");
    });
  });

  // ── Strikethrough ─────────────────────────────────────────────────────────

  describe("strikethrough", () => {
    it("renders ~~text~~ as strikethrough", () => {
      const result = md.renderLine("this is ~~deleted~~ text");
      assert.ok(result !== null);
      assert.ok(result.includes("\x1b[9m"), "has strikethrough ANSI code");
      assert.ok(result.includes("\x1b[0m"), "has reset after");
      assert.ok(stripAnsi(result).includes("deleted"));
    });

    it("does not apply strikethrough to single tildes", () => {
      const result = md.renderLine("not ~struck~ here");
      assert.ok(result !== null);
      assert.ok(!result.includes("\x1b[9m"), "no strikethrough for single tildes");
    });
  });

  // ── Autolinks ─────────────────────────────────────────────────────────────

  describe("autolinks", () => {
    it("renders <https://...> as accent-coloured URL", () => {
      const result = md.renderLine("see <https://example.com> for more");
      assert.ok(result !== null);
      assert.ok(result.includes("\x1b[38;2"), "has colour code");
      assert.ok(stripAnsi(result).includes("https://example.com"));
    });

    it("renders <http://...> as accent-coloured URL", () => {
      const result = md.renderLine("<http://localhost:3000>");
      assert.ok(result !== null);
      assert.ok(stripAnsi(result).includes("http://localhost:3000"));
    });

    it("does not autolink non-URL angle brackets", () => {
      const result = md.renderLine("use <div> element");
      assert.ok(result !== null);
      assert.ok(!result.includes("https://"), "no false autolink");
    });
  });

  // ── Nested lists with hanging indent ──────────────────────────────────────

  describe("nested lists", () => {
    it("tracks list depth for continuation lines", () => {
      const r1 = md.renderLine("  - item one");
      assert.ok(r1 !== null);
      assert.ok(stripAnsi(r1).startsWith("  \u2022"));

      // Continuation line (indented, not a new list item)
      const r2 = md.renderLine("    more text");
      assert.ok(r2 !== null);
      // Should be indented to listDepth + 2 = 2 + 2 = 4
      assert.ok(stripAnsi(r2).startsWith("    "), "continuation has hanging indent");
      assert.ok(stripAnsi(r2).includes("more text"));
    });

    it("resets list depth on blank line", () => {
      md.renderLine("- item one");
      md.renderLine("");
      const r3 = md.renderLine("regular paragraph");
      assert.ok(r3 !== null);
      // Should not have hanging indent
      assert.ok(!stripAnsi(r3).startsWith("  "), "no hanging indent after blank line");
    });

    it("wraps long list items with hanging indent", () => {
      md.setCols(20);
      const longText = "this is a very long list item that needs wrapping to fit";
      const result = md.renderLine(`- ${longText}`);
      assert.ok(result !== null);
      const lines = result.split("\n");
      assert.ok(lines.length > 1, "long item wraps to multiple lines");
      // First line starts with bullet
      assert.ok(stripAnsi(lines[0]).startsWith("\u2022"));
      // Continuation lines have hanging indent (2 spaces for depth 0 + 2)
      assert.ok(stripAnsi(lines[1]).startsWith("  "), "continuation has indent");
    });
  });

  // ── Thinking blocks ───────────────────────────────────────────────────────

  describe("thinking blocks", () => {
    it("shows a thinking marker at block start", () => {
      const result = md.renderLine("<thinking>");
      assert.ok(result !== null);
      assert.ok(stripAnsi(result).includes("thinking"), "has thinking label");
    });

    it("applies inline markdown within thinking blocks", () => {
      md.renderLine("<thinking>");
      const result = md.renderLine("consider the `code` and **bold** here");
      assert.ok(result !== null);
      assert.ok(result.includes("\x1b[1m"), "has bold inside thinking");
      assert.ok(result.includes("\x1b[38;2"), "has colour for code span");
      assert.ok(stripAnsi(result).includes("consider the"), "content preserved");
    });

    it("prefixed with dim bar marker", () => {
      md.renderLine("<thinking>");
      const result = md.renderLine("some thought");
      assert.ok(result !== null);
      assert.ok(stripAnsi(result).startsWith("\u2502"), "has bar prefix");
    });

    it("strips think delimiter tags from visible output", () => {
      md.renderLine("<thinking>");
      const closeResult = md.renderLine("</thinking>");
      // Closing tag returns null (no output emitted)
      assert.equal(closeResult, null);
    });

    it("handles closing tag with adjacent text on the same line", () => {
      md.renderLine("<thinking>");
      const result = md.renderLine("some thoughts </thinking> normal text");
      assert.ok(result !== null);
      const clean = stripAnsi(result);
      assert.ok(clean.includes("some thoughts"), "has thoughts");
      assert.ok(clean.includes("normal text"), "has normal text");
    });

    it("handles closing tag with adjacent text when showThinking is false", () => {
      md.showThinking = false;
      md.renderLine("<thinking>");
      const result = md.renderLine("some thoughts </thinking> normal text");
      assert.ok(result !== null);
      const clean = stripAnsi(result);
      assert.ok(!clean.includes("some thoughts"), "does not have thoughts");
      assert.ok(clean.includes("normal text"), "has normal text");
    });

    it("hides thinking content when showThinking is false", () => {
      md.showThinking = false;
      const open = md.renderLine("<thinking>");
      assert.equal(open, null, "opening returns null when hidden");
      const content = md.renderLine("secret reasoning");
      assert.equal(content, null, "content returns null when hidden");
    });

    it("dim persists across inline formatting resets", () => {
      md.renderLine("<thinking>");
      const result = md.renderLine("text with **bold** and more text");
      assert.ok(result !== null);
      // The dim colour code should appear after the bold reset
      // (nestSafe re-application)
      const dimCode = c.dim();
      assert.ok(
        result.indexOf(dimCode, result.indexOf("\x1b[1m")) !== -1,
        "dim re-applied after bold reset"
      );
    });
  });

  // ── Cross-line inline formatting ───────────────────────────────────────────

  describe("cross-line formatting", () => {
    it("buffers unbalanced bold and flushes when balanced", () => {
      const r1 = md.renderLine("Start **bold");
      assert.equal(r1, null, "unbalanced line is buffered");
      const r2 = md.renderLine("text** end");
      assert.ok(r2 !== null, "balanced line flushes");
      const clean = stripAnsi(r2);
      assert.ok(clean.includes("bold text"), "bold text joined across lines");
      assert.ok(!clean.includes("**"), "no literal asterisks");
      assert.ok(r2.includes("\x1b[1m"), "has bold ANSI code");
    });

    it("buffers across 3 lines until balanced", () => {
      const r1 = md.renderLine("Start **bold");
      assert.equal(r1, null);
      const r2 = md.renderLine("continues");
      assert.equal(r2, null);
      const r3 = md.renderLine("here** done");
      assert.ok(r3 !== null);
      const clean = stripAnsi(r3);
      assert.ok(!clean.includes("**"), "no literal asterisks");
      assert.ok(clean.includes("bold continues here"), "text joined");
    });

    it("flushes balanced lines immediately (streaming preserved)", () => {
      const r1 = md.renderLine("This is **bold** text");
      assert.ok(r1 !== null, "balanced line flushes immediately");
      const r2 = md.renderLine("Another plain line");
      assert.ok(r2 !== null, "plain line flushes immediately");
    });

    it("flushes inline buffer when a header arrives", () => {
      md.renderLine("Text with **unclosed");
      const r = md.renderLine("## Header");
      assert.ok(r !== null, "header flushes the buffer");
      const clean = stripAnsi(r);
      assert.ok(clean.includes("Text with"), "flushed paragraph present");
      assert.ok(clean.includes("Header"), "header present");
    });

    it("flushes inline buffer on blank line", () => {
      md.renderLine("Text with **unclosed");
      const r = md.renderLine("");
      assert.ok(r !== null, "blank line flushes the buffer");
      const clean = stripAnsi(r);
      assert.ok(clean.includes("Text with"), "flushed paragraph present");
    });

    it("flushes inline buffer at stream end", () => {
      md.renderLine("Text with **unclosed bold");
      const flushed = md.flushPending();
      assert.ok(flushed !== null, "flushPending returns buffered text");
      assert.ok(stripAnsi(flushed).includes("Text with"), "content preserved");
    });

    it("handles italic spanning lines", () => {
      const r1 = md.renderLine("Text with *italic");
      assert.equal(r1, null, "unbalanced italic buffered");
      const r2 = md.renderLine("span* end");
      assert.ok(r2 !== null, "balanced italic flushes");
      assert.ok(r2.includes("\x1b[3m"), "has italic ANSI code");
      assert.ok(!stripAnsi(r2).includes("*"), "no literal asterisks");
    });
  });

  // ── Existing features still work ─────────────────────────────────────────

  describe("regression", () => {
    it("renders bold", () => {
      const result = md.renderLine("this is **bold** text");
      assert.ok(result !== null);
      assert.ok(result.includes("\x1b[1m"), "has bold code");
    });

    it("does not corrupt bold+link on the same line", () => {
      // Pre-existing bug: the link regex matched [1m from bold's ANSI code
      // as the start of a markdown link when a real link appeared later.
      const result = md.renderLine("**bold** and [link](https://x.com)");
      assert.ok(result !== null);
      const clean = stripAnsi(result);
      assert.ok(clean.includes("bold"), "bold text preserved");
      assert.ok(clean.includes("link"), "link text preserved");
      assert.ok(!clean.includes("1m"), "no ANSI code leakage in visible text");
      // Bold should appear before the link in the ANSI output
      assert.ok(result.indexOf("\x1b[1m") < result.indexOf("link"), "bold before link");
    });

    it("renders italic", () => {
      const result = md.renderLine("this is *italic* text");
      assert.ok(result !== null);
      assert.ok(result.includes("\x1b[3m"), "has italic code");
    });

    it("renders code spans", () => {
      const result = md.renderLine("use `code` here");
      assert.ok(result !== null);
      assert.ok(result.includes("\x1b[38;2"), "code has colour");
    });

    it("renders links", () => {
      const result = md.renderLine("[click](https://example.com)");
      assert.ok(result !== null);
      assert.ok(result.includes("\x1b[38;2"), "link text has colour");
      assert.ok(stripAnsi(result).includes("click"));
    });

    it("renders headers", () => {
      const result = md.renderLine("## My Header");
      assert.ok(result !== null);
      assert.ok(result.includes("\x1b[1m"), "header is bold");
      assert.ok(stripAnsi(result).includes("My Header"));
    });

    it("renders code blocks", () => {
      const r1 = md.renderLine("```js");
      assert.ok(r1 !== null);
      const r2 = md.renderLine("const x = 1;");
      assert.ok(r2 !== null);
      const r3 = md.renderLine("```");
      assert.ok(r3 !== null);
      // Code block content should be dimmed
      assert.ok(r2.includes(c.dim()), "code content dimmed");
    });

    it("renders bullet lists", () => {
      const result = md.renderLine("- item");
      assert.ok(result !== null);
      assert.ok(stripAnsi(result).startsWith("\u2022"), "has bullet character");
    });

    it("renders numbered lists", () => {
      const result = md.renderLine("1. first");
      assert.ok(result !== null);
      assert.ok(stripAnsi(result).startsWith("1."));
    });

    it("renders blockquotes", () => {
      const result = md.renderLine("> quoted text");
      assert.ok(result !== null);
      assert.ok(stripAnsi(result).startsWith("\u2502"), "has quote bar");
    });

    it("reset() clears all state", () => {
      md.renderLine("- item");
      md.renderLine("```");
      md.renderLine("code");
      md.reset();
      // After reset, no code block, no list depth
      const result = md.renderLine("normal text");
      assert.ok(result !== null);
      assert.ok(!result.includes(c.dim()), "not dimmed after reset");
    });
  });
});