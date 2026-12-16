import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import {
  porterStem,
  tokenizeStem,
  trigrams,
  jaccard,
  containment,
  cosineTerms,
  extractAnchors,
  buildRecord,
  appendRecall,
  readRecall,
  clearRecall,
  scoreAll,
  matchRecall,
  retireTurn,
  appendSessionLog,
  listSessionLogs,
  readSessionLog,
  collectAllRecords,
  groupTurns,
  turnId,
  activeLogLastTimestamp,
  dayBoundaryCrossed,
} from "../../src/core/recall.js";
import type { Message } from "../../src/core/types.js";

function tempCwd(): string {
  return mkdtempSync(join(tmpdir(), "weave-recall-"));
}

// ── Porter stemmer ───────────────────────────────────────────────────────────

describe("porterStem", () => {
  const cases: Array<[string, string]> = [
    ["running", "run"],
    ["walked", "walk"],
    ["searches", "search"],
    ["files", "file"],
    ["happiness", "happi"],
    ["compaction", "compact"],
    ["organization", "organ"],
    ["conditional", "condit"],
    ["relational", "relat"],
    ["authoring", "author"],
    ["sky", "sky"],
    ["beds", "bed"],
  ];
  for (const [w, exp] of cases) {
    it(`stems ${w} -> ${exp}`, () => {
      assert.equal(porterStem(w), exp);
    });
  }

  it("lowercases and skips very short words", () => {
    assert.equal(porterStem("IS"), "is");
    assert.equal(porterStem("a"), "a");
  });
});

// ── Trigrams / Jaccard / cosine ──────────────────────────────────────────────

describe("trigrams + jaccard", () => {
  it("builds padded character trigrams", () => {
    const t = new Set(trigrams("ab"));
    assert.ok(t.has(" ab"));
    assert.ok(t.has("ab "));
  });

  it("jaccard is 1 for identical sets and 0 for disjoint", () => {
    const a = new Set(["x", "y"]);
    assert.equal(jaccard(a, new Set(["x", "y"])), 1);
    assert.equal(jaccard(a, new Set(["z"])), 0);
    assert.equal(jaccard(new Set(), new Set()), 0);
  });

  it("tokenizeStem stems, dedupes, drops stopwords and short tokens", () => {
    const terms = tokenizeStem("the running files searched");
    assert.ok(terms.includes("run"));
    assert.ok(terms.includes("file"));
    assert.ok(terms.includes("search"));
    assert.ok(!terms.includes("the"));
  });
});

describe("cosineTerms", () => {
  it("is ~1 for identical term lists, 0 for disjoint", () => {
    assert.ok(Math.abs(cosineTerms(["a", "b"], ["a", "b"]) - 1) < 1e-9);
    assert.equal(cosineTerms(["a"], ["z"]), 0);
  });
});

describe("containment", () => {
  it("is 1 when query fully contains the record", () => {
    const q = new Set(["a", "b", "c", "d"]);
    const r = new Set(["a", "b"]);
    assert.equal(containment(q, r), 1);
  });

  it("is invariant to query length", () => {
    const short = new Set(["a", "b"]);
    const long = new Set(["a", "b", "c", "d", "e", "f", "g", "h"]);
    const record = new Set(["a", "b"]);
    // Both queries contain the record fully, so containment should be 1
    assert.equal(containment(short, record), 1);
    assert.equal(containment(long, record), 1);
  });

  it("is 0 for disjoint sets", () => {
    assert.equal(containment(new Set(["x"]), new Set(["a", "b"])), 0);
  });

  it("is 0.5 when half the record is in the query", () => {
    const q = new Set(["a", "c"]);
    const r = new Set(["a", "b"]);
    assert.equal(containment(q, r), 0.5);
  });

  it("unlike jaccard, a long query does not sink the score", () => {
    const record = new Set(["a", "b"]);
    const shortQuery = new Set(["a", "b"]);
    const longQuery = new Set(["a", "b", ...Array.from({length: 100}, (_, i) => `t${i}`)]);
    // Jaccard drops because the union grows
    assert.ok(jaccard(longQuery, record) < jaccard(shortQuery, record));
    // Containment stays at 1 because all record trigrams are in the query
    assert.equal(containment(longQuery, record), 1);
  });
});

// ── Anchor extraction ───────────────────────────────────────────────────────

describe("extractAnchors", () => {
  it("extracts file paths, identifiers, quoted strings, numbers, tool names", () => {
    const text = 'fix the auth redirect in src/auth/login.ts using redirectUser() with token "abc123" and code 404';
    const anchors = new Set(extractAnchors(text, ["edit_file"]));
    assert.ok(anchors.has("src/auth/login.ts"));
    assert.ok(anchors.has("redirectuser"));
    assert.ok(anchors.has("abc123"));
    assert.ok(anchors.has("404"));
    assert.ok(anchors.has("edit_file"));
  });

  it("ignores single-digit numbers and very short tokens", () => {
    const anchors = extractAnchors("see section 5 and go");
    assert.ok(!anchors.includes("5"));
  });
});

// ── Record build + store + classifier ────────────────────────────────────────

describe("recall store + classifier", () => {
  it("round-trips a record through the store", () => {
    const cwd = tempCwd();
    clearRecall(cwd);
    const turn: Message[] = [
      { role: "user", content: "fix the login redirect bug in src/auth/login.ts" },
      { role: "assistant", content: "editing login.ts", tool_calls: [{ id: "c1", name: "edit_file", arguments: '{"file_path":"src/auth/login.ts"}' }] },
      { role: "tool", content: "edited redirect target", tool_call_id: "c1" },
    ];
    const rec = buildRecord(4, turn, 50);
    appendRecall(cwd, rec);
    const read = readRecall(cwd);
    assert.equal(read.length, 1);
    assert.equal(read[0].id, rec.id);
    assert.ok(read[0].anchors.includes("src/auth/login.ts"));
  });

  it("anchor gate matches a file path mentioned in the query", () => {
    const cwd = tempCwd();
    clearRecall(cwd);
    const turn: Message[] = [
      { role: "user", content: "refactor the billing module in src/billing/invoice.ts" },
      { role: "assistant", content: "done" },
    ];
    appendRecall(cwd, buildRecord(2, turn, 40));
    const scored = scoreAll("look at src/billing/invoice.ts again", readRecall(cwd));
    assert.equal(scored.length, 1);
    assert.ok(scored[0].anchorHits > 0, "anchor gate should hit on the file path");
  });

  it("fuzzy fallback matches a paraphrase with no anchor hit", () => {
    const cwd = tempCwd();
    clearRecall(cwd);
    const turn: Message[] = [
      { role: "user", content: "fix the login redirect bug" },
      { role: "assistant", content: "editing src/auth/login.ts" },
    ];
    appendRecall(cwd, buildRecord(4, turn, 40));
    const block = matchRecall(cwd, "the auth redirect issue");
    assert.ok(block, "fuzzy fallback should recall the paraphrased turn");
    assert.ok(/login redirect/.test(block!), `unexpected recall block: ${block}`);
  });

  it("returns null when nothing is relevant", () => {
    const cwd = tempCwd();
    clearRecall(cwd);
    appendRecall(cwd, buildRecord(1, [{ role: "user", content: "quantum entanglement notes" }, { role: "assistant", content: "ok" }], 10));
    assert.equal(matchRecall(cwd, "fix the tractor engine"), null);
  });

  it("returns null for an empty store", () => {
    const cwd = tempCwd();
    clearRecall(cwd);
    assert.equal(matchRecall(cwd, "anything"), null);
  });

  it("containment catches long-query matches that jaccard misses", () => {
    // Simulate a non-coding scenario: a retired turn about an SOP document,
    // and a recall query that includes a long tool result (the full SOP text).
    // Jaccard would sink because the query is much longer than the record.
    // Containment stays high because the record's trigrams are all in the query.
    const cwd = tempCwd();
    clearRecall(cwd);
    const turn: Message[] = [
      { role: "user", content: "review the compliance requirements in section 3.2 of the SOP" },
      { role: "assistant", content: "section 3.2 covers data retention and audit logging" },
    ];
    appendRecall(cwd, buildRecord(2, turn, 40));
    // Long query: original prompt + a large tool result containing SOP content
    const longQuery = "review the compliance requirements in section 3.2 of the SOP\n" + "x".repeat(8000);
    const block = matchRecall(cwd, longQuery);
    assert.ok(block, "containment should catch the match despite the long query");
    assert.ok(/compliance|section 3.2|SOP/.test(block!), `unexpected recall block: ${block}`);
  });
});

// ── Session logs + provenance ──────────────────────────────────────────────────

describe("session logs + provenance", () => {
  it("groupTurns skips the system message and recall markers", () => {
    const msgs: Message[] = [
      { role: "system", content: "sys" },
      { role: "assistant", content: "[Earlier conversation retired to the recall store — 1 turn(s) available.]" },
      { role: "user", content: "first prompt" },
      { role: "assistant", content: "reply" },
      { role: "user", content: "second prompt" },
      { role: "assistant", content: "reply2" },
    ];
    const turns = groupTurns(msgs);
    assert.equal(turns.length, 2);
    assert.ok(turns[0][0].content.includes("first prompt"));
    assert.ok(turns[1][0].content.includes("second prompt"));
  });

  it("appendSessionLog writes records, dedupes by id, tags session_id", () => {
    const cwd = tempCwd();
    clearRecall(cwd);
    const full: Message[] = [
      { role: "system", content: "sys" },
      { role: "user", content: "turn one about src/billing/invoice.ts" },
      { role: "assistant", content: "reply one" },
      { role: "user", content: "turn two about tractor engines" },
      { role: "assistant", content: "reply two" },
    ];
    const records = groupTurns(full).map((t, i) => buildRecord(i + 1, t, 0, "session_A"));
    const file = appendSessionLog(cwd, "session_A", "2026-07-06T12:00:00.000Z", records);
    assert.ok(/session_A\.jsonl$/.test(file), `unexpected log name: ${file}`);
    assert.equal(listSessionLogs(cwd).length, 1);
    const logged = readSessionLog(file);
    assert.equal(logged.length, 2); // system + marker skipped by groupTurns
    assert.equal(logged[0].session_id, "session_A");
    assert.ok(logged[0].anchors.includes("src/billing/invoice.ts"));
    // Appending the same records again is a dedupe no-op.
    appendSessionLog(cwd, "session_A", "2026-07-06T12:00:00.000Z", records);
    assert.equal(readSessionLog(file).length, 2);
  });

  it("matchRecall reads session logs cross-session", () => {
    const cwd = tempCwd();
    clearRecall(cwd);
    const full: Message[] = [
      { role: "system", content: "sys" },
      { role: "user", content: "I built a risotto parser in src/cook/risotto.ts" },
      { role: "assistant", content: "parsed ingredients" },
    ];
    const records = groupTurns(full).map((t, i) => buildRecord(i + 1, t, 0, "session_old"));
    appendSessionLog(cwd, "session_old", "2026-07-06T08:00:00.000Z", records);
    const block = matchRecall(cwd, "look at the risotto parser again", { currentSessionId: "session_new" });
    assert.ok(block, "cross-session recall should find the logged turn");
    assert.ok(/risotto/.test(block!));
  });

  it("collectAllRecords dedupes across scratch + session logs by id", () => {
    const cwd = tempCwd();
    clearRecall(cwd);
    const turn: Message[] = [
      { role: "user", content: "dedup target in src/x/foo.ts" },
      { role: "assistant", content: "done" },
    ];
    appendRecall(cwd, buildRecord(1, turn, 10, "session_A"));
    appendSessionLog(cwd, "session_A", "2026-07-06T09:00:00.000Z",
      groupTurns([{ role: "system", content: "sys" }, ...turn]).map((t, i) => buildRecord(i + 1, t, 0, "session_A")));
    const all = collectAllRecords(cwd);
    const ids = all.map((r) => r.id);
    assert.equal(new Set(ids).size, ids.length, "ids must be unique across sources");
  });

  it("currentSessionId boosts within-session hits above cross-session", () => {
    const cwd = tempCwd();
    clearRecall(cwd);
    appendSessionLog(cwd, "session_old", "2026-07-06T08:00:00.000Z",
      groupTurns([
        { role: "system", content: "sys" },
        { role: "user", content: "build a risotto parser in src/cook/risotto.ts" },
        { role: "assistant", content: "done" },
      ]).map((t, i) => buildRecord(i + 1, t, 0, "session_old")));
    retireTurn(cwd, 1, [
      { role: "user", content: "fix the risotto parser in src/cook/risotto.ts" },
      { role: "assistant", content: "edited" },
    ], 10, "session_cur");
    const block = matchRecall(cwd, "the risotto parser in src/cook/risotto.ts", { currentSessionId: "session_cur" });
    assert.ok(block);
    const curIdx = block!.indexOf("fix the risotto parser");
    const oldIdx = block!.indexOf("build a risotto parser");
    assert.ok(curIdx > -1 && oldIdx > -1 && curIdx < oldIdx,
      `current-session hit should rank first:\n${block}`);
  });

  it("excludeIds suppresses turns already in the active window", () => {
    const cwd = tempCwd();
    clearRecall(cwd);
    const windowTurn: Message[] = [
      { role: "user", content: "the live billing work in src/billing/invoice.ts" },
      { role: "assistant", content: "ok" },
    ];
    appendSessionLog(cwd, "session_cur", "2026-07-06T10:00:00.000Z",
      [buildRecord(1, windowTurn, 0, "session_cur")]);
    const exclude = [turnId(windowTurn)];
    const block = matchRecall(cwd, "the billing invoice in src/billing/invoice.ts",
      { currentSessionId: "session_cur", excludeIds: exclude });
    assert.equal(block, null, "a window turn must not be re-injected via recall");
  });

  it("dayBoundaryCrossed + activeLogLastTimestamp detect a new-day prompt", () => {
    const cwd = tempCwd();
    clearRecall(cwd);
    const rec = buildRecord(1, [{ role: "user", content: "late night src/x/y.ts work" }, { role: "assistant", content: "ok" }], 0, "session_old");
    rec.timestamp = "2026-07-05T12:00:00.000Z"; // a prompt logged midday yesterday
    appendSessionLog(cwd, "session_old", "2026-07-05T12:00:00.000Z", [rec]);
    const last = activeLogLastTimestamp(cwd, "session_old", "2026-07-05T12:00:00.000Z");
    assert.ok(last);
    assert.ok(dayBoundaryCrossed(last!, "2026-07-06T12:00:00.000Z"), "next day (same UTC time) should cross");
    assert.ok(!dayBoundaryCrossed(last!, last!), "the same instant should not cross");
  });
});