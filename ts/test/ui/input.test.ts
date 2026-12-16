import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { visualRows, renderLine, stripAnsi, isControlSequence, isEnterKey, resolveSlashInput, stripModelTokens, stripThinkingBlocks, maskPassword, isMultiLinePaste, normalizePastedLines, isNewlineModifier } from "../../src/ui/input.js";
import { splitVisualRows } from "../../src/ui/text.js";

describe("maskPassword", () => {
  it("never exposes entered password characters", () => {
    assert.equal(maskPassword(""), "");
    assert.equal(maskPassword("abcd"), "****");
    assert.equal(maskPassword("secret-key"), "**********");
  });

  it("counts Unicode characters rather than UTF-16 code units", () => {
    assert.equal(maskPassword("a🔑b"), "***");
  });
});

describe("newline modifier (newline without submit)", () => {
  it("recognises Ctrl+J and kitty modified returns as newline, not Enter", () => {
    assert.equal(isNewlineModifier("\n"), true);
    assert.equal(isNewlineModifier("\x0a"), true);
    assert.equal(isNewlineModifier("\x1b[13;2~"), true);
    assert.equal(isNewlineModifier("\x1b[27;2;13~"), true);
    // Plain Enter (CR) still submits; unmodified kitty return still submits.
    assert.equal(isNewlineModifier("\r"), false);
    assert.equal(isNewlineModifier("\x1b[13~"), false);
    assert.equal(isNewlineModifier("hello"), false);
  });
});

describe("splitVisualRows", () => {
  it("splits visible text into fixed-width rows and strips ANSI", () => {
    assert.deepEqual(splitVisualRows("hello", 80), ["hello"]);
    assert.deepEqual(splitVisualRows("abcdefghij", 4), ["abcd", "efgh", "ij"]);
    assert.deepEqual(splitVisualRows("\x1b[38;2;1;2;3mabc\x1b[0m", 2), ["ab", "c"]);
    assert.deepEqual(splitVisualRows("", 80), [""]);
  });
});

describe("multi-line paste handling", () => {
  it("recognises a pasted block as paste, not Enter", () => {
    assert.equal(isMultiLinePaste("line one\r\nline two\r\nline three"), true);
    assert.equal(isMultiLinePaste("one\ntwo\n"), true);
    // A single Enter — typed or coalesced with text — is never a paste.
    // One newline is ambiguous (could be two-line paste or text+Enter),
    // so it resolves as Enter: the paste threshold is two or more newlines.
    assert.equal(isMultiLinePaste("line one\nline two"), false);
    assert.equal(isMultiLinePaste("\r"), false);
    assert.equal(isMultiLinePaste("/help\r"), false);
    assert.equal(isMultiLinePaste("hello"), false);
  });

  it("flattens pasted lines and strips control bytes", () => {
    assert.equal(normalizePastedLines("first\nsecond\r\nthird"), "first second third");
    // Internal spacing around line breaks is preserved, not collapsed.
    assert.equal(normalizePastedLines("  spaced  \r\n  out  "), "spaced     out");
    assert.equal(normalizePastedLines("\x1bescapes\nhere"), "escapes here");
  });
});

describe("stripAnsi", () => {
  it("removes ANSI color codes", () => {
    const styled = "\x1b[38;2;245;128;32m›\x1b[0m";
    assert.equal(stripAnsi(styled), "›");
  });

  it("leaves plain text unchanged", () => {
    assert.equal(stripAnsi("hello"), "hello");
  });
});

describe("isControlSequence", () => {
  it("recognises arrow-key escape sequences", () => {
    assert.equal(isControlSequence("\x1b[D"), true);
    assert.equal(isControlSequence("\x1b[C"), true);
    assert.equal(isControlSequence("\x1b[A"), true);
    assert.equal(isControlSequence("\x1b[B"), true);
  });

  it("does not treat normal text as a control sequence", () => {
    assert.equal(isControlSequence("hello"), false);
    assert.equal(isControlSequence("C"), false);
    assert.equal(isControlSequence("D"), false);
  });
});

describe("isEnterKey", () => {
  it("recognises LF, CR, and coalesced CRLF chunks", () => {
    assert.equal(isEnterKey("\n"), true);
    assert.equal(isEnterKey("\r"), true);
    assert.equal(isEnterKey("\r\n"), true);
  });

  it("does not treat normal text as enter", () => {
    assert.equal(isEnterKey("/h"), false);
  });
});

describe("resolveSlashInput", () => {
  it("expands partial slash commands to the selected match", () => {
    assert.equal(resolveSlashInput("/re"), "/reload");
    assert.equal(resolveSlashInput("/pr"), "/pr");
    assert.equal(resolveSlashInput("/mo"), "/model");
  });

  it("preserves slash commands with arguments", () => {
    assert.equal(resolveSlashInput("/model llama"), "/model llama");
  });

  it("offers only the five conversation controls", () => {
    assert.deepEqual([0,1,2,3,4,5].map(i=>resolveSlashInput("/",i)),
      ["/new","/reload","/model","/thinking","/quit","/quit"]);
    assert.equal(resolveSlashInput("/m",1), "/model");
  });
});

describe("stripModelTokens", () => {
  it("strips Qwen/DeepSeek special tokens", () => {
    assert.equal(stripModelTokens("<|im_start|>hello"), "hello");
    assert.equal(stripModelTokens("hello<|im_end|>"), "hello");
    assert.equal(stripModelTokens("<|endoftext|>"), "");
  });

  it("strips model-emitted XML control tags", () => {
    assert.equal(stripModelTokens('<session_state source="x">text</session_state>'), "text");
    assert.equal(stripModelTokens("<session_mode>implement</session_mode>"), "implement");
    assert.equal(stripModelTokens("<session_memory>foo</session_memory>"), "foo");
  });

  it("leaves normal text unchanged", () => {
    assert.equal(stripModelTokens("hello world"), "hello world");
  });
});

describe("stripThinkingBlocks", () => {
  it("strips think blocks", () => {
    const open = "<" + "think" + ">";
    const close = "<" + "/think" + ">";
    const text = open + "Let me think.\n" + close + "\nActual answer.";
    assert.equal(stripThinkingBlocks(text), "Actual answer.");
  });

  it("strips <thinking> blocks", () => {
    const text = "<thinking>\nReasoning here.\n</thinking>\nHere is my answer.";
    assert.equal(stripThinkingBlocks(text).trim(), "Here is my answer.");
  });

  it("strips <|channel|>thought ... <|channel|>final blocks", () => {
    const text = "<|channel|>thought\nThinking...\n<|channel|>final\nAnswer.";
    assert.equal(stripThinkingBlocks(text).trim(), "Answer.");
  });

  it("leaves non-thinking text unchanged", () => {
    assert.equal(stripThinkingBlocks("Hello world"), "Hello world");
  });
});

describe("visualRows", () => {
  it("returns 1 for empty string", () => {
    assert.equal(visualRows("", 80), 1);
  });

  it("returns 1 for single-line input within columns", () => {
    assert.equal(visualRows("hello", 80), 1);
  });

  it("returns 1 when input exactly fills one row", () => {
    assert.equal(visualRows("a".repeat(80), 80), 1);
  });

  it("returns 2 when input overflows by one character", () => {
    assert.equal(visualRows("a".repeat(81), 80), 2);
  });

  it("returns 3 for double-width content", () => {
    assert.equal(visualRows("a".repeat(161), 80), 3);
  });

  it("handles narrow terminal (40 cols)", () => {
    assert.equal(visualRows("hello world", 40), 1);
    assert.equal(visualRows("a".repeat(41), 40), 2);
  });

  it("returns 1 for zero columns (fallback)", () => {
    assert.equal(visualRows("hello", 0), 1);
  });

  it("strips ANSI before measuring rows", () => {
    // 25 bytes of ANSI + 1 visible char = 1 row, not 26
    const styled = "\x1b[38;2;245;128;32m›\x1b[0m hello";
    assert.equal(visualRows(styled, 80), 1);
  });
});

describe("renderLine", () => {
  it("combines prefix and buffer", () => {
    const { text, rows } = renderLine("> ", "hello", 80);
    assert.equal(text, "> hello");
    assert.equal(rows, 1);
  });

  it("computes rows for wrapped content", () => {
    const prefix = "> ";
    const buffer = "a".repeat(80); // 82 chars total, wraps to 2 rows
    const { text, rows } = renderLine(prefix, buffer, 80);
    assert.equal(text.length, 82);
    assert.equal(rows, 2);
  });

  it("handles empty buffer", () => {
    const { text, rows } = renderLine("> ", "", 80);
    assert.equal(text, "> ");
    assert.equal(rows, 1);
  });
});
