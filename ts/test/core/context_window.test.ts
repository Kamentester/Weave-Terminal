import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import {
  estimateTokens,
  estimateMessageTokens,
  estimateMessagesTokens,
  contextLimitFor,
  outputBudgetFor,
  budgetFor,
  findTurnBoundaries,
  maybeRetire,
} from "../../src/core/context_window.js";
import { readRecall } from "../../src/core/recall.js";
import type { Message } from "../../src/core/types.js";

// ── Token estimation ─────────────────────────────────────────────────────────

describe("token estimation", () => {
  it("estimates ~4 chars per token for Latin text", () => {
    assert.equal(estimateTokens("hello world!"), Math.ceil(12 / 4));
  });

  it("returns 0 for empty input", () => {
    assert.equal(estimateTokens(""), 0);
    assert.equal(estimateTokens(undefined as unknown as string), 0);
  });

  it("weights CJK characters higher (~2 tokens each)", () => {
    // 5 CJK chars -> 5*2 = 10, no Latin remainder.
    assert.equal(estimateTokens("こんにちは"), 10);
  });

  it("message estimation includes content + overhead", () => {
    const msg: Message = { role: "user", content: "hello world!" };
    // 4 framing + ceil(12/4)=3
    assert.equal(estimateMessageTokens(msg), 7);
  });

  it("message estimation includes tool call arguments", () => {
    const msg: Message = {
      role: "assistant",
      content: "",
      tool_calls: [{ id: "c1", name: "read_file", arguments: '{"file_path":"/tmp/a"}' }],
    };
    const tokens = estimateMessageTokens(msg);
    assert.ok(tokens > 10, `tool call should add tokens, got ${tokens}`);
  });

  it("sums across messages", () => {
    const msgs: Message[] = [
      { role: "system", content: "you are helpful" },
      { role: "user", content: "hello world!" },
    ];
    const total = estimateMessagesTokens(msgs);
    assert.ok(total > 0);
  });
});

// ── Model context limits ─────────────────────────────────────────────────────

describe("contextLimitFor", () => {
  it("matches gpt-4o family to 128k", () => {
    assert.equal(contextLimitFor("gpt-4o"), 128000);
    assert.equal(contextLimitFor("gpt-4o-mini"), 128000);
    assert.equal(contextLimitFor("GPT-4O-2024-08-06"), 128000);
  });

  it("matches gpt-4-turbo before bare gpt-4 (prefix specificity)", () => {
    assert.equal(contextLimitFor("gpt-4-turbo"), 128000);
    assert.equal(contextLimitFor("gpt-4"), 8192);
    assert.equal(contextLimitFor("gpt-4-32k"), 32768);
  });

  it("matches claude family to 200k", () => {
    assert.equal(contextLimitFor("claude-sonnet-4-20250514"), 200000);
    assert.equal(contextLimitFor("claude-3-5-sonnet-20241022"), 200000);
    assert.equal(contextLimitFor("claude-3-opus-20240229"), 200000);
  });

  it("matches gemini to 1M", () => {
    assert.equal(contextLimitFor("gemini-2.5-flash"), 1000000);
    assert.equal(contextLimitFor("gemini-1.5-pro"), 1000000);
  });

  it("falls back to the default for unknown models", () => {
    assert.equal(contextLimitFor("some-unknown-model"), 128000);
    assert.equal(contextLimitFor(""), 128000);
  });

  it("matches local/small models to conservative backstops", () => {
    assert.equal(contextLimitFor("qwen2.5:3b"), 32768);
    assert.equal(contextLimitFor("qwen2.5-coder:7b"), 32768);
    assert.equal(contextLimitFor("gemma2:2b"), 8192);
    assert.equal(contextLimitFor("phi3:mini"), 128000);
    assert.equal(contextLimitFor("llama3.1:8b"), 32768);
    assert.equal(contextLimitFor("mistral:7b"), 32768);
    assert.equal(contextLimitFor("deepseek-r1:7b"), 65536);
    assert.equal(contextLimitFor("glm4:9b"), 128000);
  });
});

describe("outputBudgetFor", () => {
  it("reserves 16384 for claude, 8192 for gemini, 4096 default", () => {
    assert.equal(outputBudgetFor("claude-sonnet-4"), 16384);
    assert.equal(outputBudgetFor("gemini-2.5-flash"), 8192);
    assert.equal(outputBudgetFor("gpt-4o"), 4096);
  });
});

describe("budgetFor", () => {
  it("input budget = contextLimit - outputBudget and threshold = 75%", () => {
    const b = budgetFor("gpt-4o"); // 128000 - 4096
    assert.equal(b.contextLimit, 128000);
    assert.equal(b.outputBudget, 4096);
    assert.equal(b.inputBudget, 123904);
    assert.equal(b.compactThreshold, Math.floor(123904 * 0.75));
  });

  it("outputBudget override wins", () => {
    const b = budgetFor("gpt-4o", 8192);
    assert.equal(b.outputBudget, 8192);
    assert.equal(b.inputBudget, 128000 - 8192);
  });

  it("minimumRequired = 200 + outputBudget", () => {
    const b = budgetFor("gpt-4o");
    assert.equal(b.minimumRequired, 200 + 4096);
  });

  it("minimumRequired uses outputBudget override", () => {
    const b = budgetFor("gpt-4o", 8192);
    assert.equal(b.minimumRequired, 200 + 8192);
  });

  it("contextLimit override wins over the name-based table", () => {
    // A Qwen model defaults to 32768 in the table, but the provider knows it
    // is configured with a 4096-token window.
    const b = budgetFor("qwen2.5:3b", 2048, 4096);
    assert.equal(b.contextLimit, 4096);
    assert.equal(b.inputBudget, 4096 - 2048);
    assert.equal(b.compactThreshold, Math.floor((4096 - 2048) * 0.75));
  });

  it("contextLimit override works even for unknown models", () => {
    const b = budgetFor("some-custom-model", 4096, 8192);
    assert.equal(b.contextLimit, 8192);
    assert.equal(b.inputBudget, 8192 - 4096);
  });
});

// ── Turn boundaries ─────────────────────────────────────────────────────────

describe("findTurnBoundaries", () => {
  it("finds each user message index", () => {
    const msgs: Message[] = [
      { role: "system", content: "sys" },
      { role: "user", content: "hi" },          // 1
      { role: "assistant", content: "hello" },
      { role: "user", content: "do X" },         // 3
      { role: "assistant", content: "", tool_calls: [{ id: "c", name: "t", arguments: "{}" }] },
      { role: "tool", content: "result" },
      { role: "assistant", content: "done" },
      { role: "user", content: "now Y" },       // 7
    ];
    assert.deepEqual(findTurnBoundaries(msgs), [1, 3, 7]);
  });

  it("tool messages do not start a turn", () => {
    const msgs: Message[] = [
      { role: "user", content: "go" },
      { role: "assistant", content: "", tool_calls: [{ id: "c", name: "t", arguments: "{}" }] },
      { role: "tool", content: "r" },
      { role: "tool", content: "r2" },
    ];
    assert.deepEqual(findTurnBoundaries(msgs), [0]);
  });
});

// ── maybeRetire ──────────────────────────────────────────────────────────────

/** A fresh temp cwd so each test gets an isolated recall store. */
function tempCwd(): string {
  return mkdtempSync(join(tmpdir(), "weave-retire-"));
}

/** Build a conversation with `turns` user/assistant pairs, each sizeable. */
function buildConversation(turns: number, charsPerTurn = 4000): Message[] {
  const msgs: Message[] = [{ role: "system", content: "system prompt" }];
  const big = "x".repeat(charsPerTurn);
  for (let i = 0; i < turns; i++) {
    msgs.push({ role: "user", content: `user turn ${i} ${big}` });
    msgs.push({ role: "assistant", content: `assistant turn ${i} ${big}` });
  }
  return msgs;
}

describe("maybeRetire", () => {
  it("is a no-op when under the threshold", async () => {
    const cwd = tempCwd();
    const msgs = buildConversation(20, 100); // small, well under any threshold
    const result = await maybeRetire(msgs, cwd, "gpt-4o", 0);
    assert.equal(result.retired, false);
    assert.equal(result.retiredTurns, 0);
    assert.equal(result.messages, msgs);
    assert.equal(readRecall(cwd).length, 0);
  });

  it("is a no-op when fewer than minProtectedTurns turns exist", async () => {
    const cwd = tempCwd();
    const msgs = buildConversation(2, 100000); // huge but only 2 turns
    const result = await maybeRetire(msgs, cwd, "gpt-4o", 999999);
    assert.equal(result.retired, false);
    assert.equal(result.retiredTurns, 0);
    assert.equal(readRecall(cwd).length, 0);
  });

  it("protects the last 10 messages and retires the oldest turns to the store", async () => {
    const cwd = tempCwd();
    // 20 turns of 2 messages each. Protecting 10 messages = 5 turns.
    // 15 oldest turns retire.
    const msgs = buildConversation(20, 5000);
    const result = await maybeRetire(msgs, cwd, "gpt-4o", 999999);
    assert.equal(result.retired, true);
    assert.equal(result.retiredTurns, 15);
    assert.equal(readRecall(cwd).length, 15);

    // System message retained at the front.
    assert.equal(result.messages[0].role, "system");
    assert.equal(result.messages[0].content, "system prompt");

    // A single recall marker follows the system message.
    assert.equal(result.messages[1].role, "assistant");
    assert.ok(
      /retired to the recall store/.test(result.messages[1].content),
      `marker missing: ${result.messages[1].content}`
    );

    // Only one marker ever.
    const markers = result.messages.filter((m) => /retired to the recall store/.test(m.content ?? ""));
    assert.equal(markers.length, 1);

    // First protected user message should be turn 15.
    assert.ok(result.messages[2].content.includes("user turn 15"));
  });

  it("respects a custom protectMessages value", async () => {
    const cwd = tempCwd();
    // 12 turns. protectMessages=4 -> 2 turns (each 2 msgs). minProtectedTurns=2.
    const msgs = buildConversation(12, 10000);
    const result = await maybeRetire(msgs, cwd, "gpt-4o", 999999, {
      protectMessages: 4,
    });
    assert.equal(result.retired, true);
    assert.equal(result.retiredTurns, 10); // 12 - 2 protected turns
    assert.equal(readRecall(cwd).length, 10);
  });

  it("does not retire when threshold is high even with many tokens", async () => {
    const cwd = tempCwd();
    const msgs = buildConversation(10, 10000);
    const result = await maybeRetire(msgs, cwd, "gpt-4o", 999999, {
      threshold: 99999999,
    });
    assert.equal(result.retired, false);
    assert.equal(readRecall(cwd).length, 0);
  });

  it("uses the real reported input_tokens when larger than the estimate", async () => {
    const cwd = tempCwd();
    // Tiny messages but a huge reported input_tokens should still trigger.
    const msgs = buildConversation(8, 50);
    const result = await maybeRetire(msgs, cwd, "gpt-4o", 999999);
    assert.equal(result.retired, true);
    assert.ok(result.retiredTurns >= 1);
  });

  it("never leaves an orphaned tool result without its assistant tool_call", async () => {
    const cwd = tempCwd();
    const big = "x".repeat(10000);
    // Turn 0 has an assistant tool_call + tool result that must retire together.
    const msgs: Message[] = [
      { role: "system", content: "system prompt" },
      { role: "user", content: `old turn 0 ${big}` },
      { role: "assistant", content: "", tool_calls: [{ id: "c1", name: "read_file", arguments: "{}" }] },
      { role: "tool", content: `result ${big}`, tool_call_id: "c1" },
      { role: "user", content: `protected turn 1 ${big}` },
      { role: "assistant", content: `asst 1 ${big}` },
    ];
    const result = await maybeRetire(msgs, cwd, "gpt-4o", 999999);
    if (result.retired) {
      const orphaned = result.messages.find(
        (m) =>
          m.role === "tool" &&
          !result.messages.some(
            (a) =>
              a.role === "assistant" &&
              a.tool_calls?.some((tc) => tc.id === m.tool_call_id)
          )
      );
      assert.equal(orphaned, undefined, "a tool result was orphaned from its tool_call");
    }
  });

  it("contextLimitOverride triggers retirement for small-context models", async () => {
    // Without the override, a qwen model defaults to 32768 in the table.
    // With a 4096 override, the compact threshold drops to 75% of (4096 - 4096) = 0,
    // so even modest conversations trigger retirement.
    const cwd = tempCwd();
    const msgs = buildConversation(10, 2000);
    const result = await maybeRetire(msgs, cwd, "qwen2.5:3b", 0, {
      contextLimitOverride: 4096,
      outputBudget: 2048,
    });
    assert.equal(result.retired, true);
    assert.ok(result.retiredTurns >= 1, `expected retirement, got ${result.retiredTurns}`);
    assert.ok(readRecall(cwd).length >= 1);
  });
});