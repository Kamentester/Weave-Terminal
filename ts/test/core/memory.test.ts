import { describe, it, before, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, existsSync, readFileSync } from "fs";
import { join } from "path";
import { tmpdir } from "os";
import {
  ensureMemoryTree,
  readMemory,
  writeMemory,
  appendEntry,
  listMemory,
  searchMemory,
  parseFrontmatter,
  MEMORY_DIR,
  DOMAINS,
  MAX_MEMORY_SIZE,
  type MemoryFrontmatter,
} from "../../src/core/memory.js";

describe("memory", () => {
  let cwd: string;

  before(() => {
    cwd = mkdtempSync(join(tmpdir(), "weave-test-memory-"));
  });

  after(() => {
    rmSync(cwd, { recursive: true, force: true });
  });

  describe("ensureMemoryTree", () => {
    it("creates the memory directory structure", () => {
      ensureMemoryTree(cwd);
      const base = join(cwd, MEMORY_DIR);
      assert.ok(existsSync(base));
      for (const domain of DOMAINS) {
        assert.ok(existsSync(join(base, domain)));
      }
      assert.ok(existsSync(join(base, "SCHEMA.md")));
      assert.ok(existsSync(join(base, "INDEX.md")));
      assert.ok(existsSync(join(base, "log.md")));
    });

    it("is idempotent", () => {
      ensureMemoryTree(cwd);
      ensureMemoryTree(cwd);
      assert.ok(existsSync(join(cwd, MEMORY_DIR, "SCHEMA.md")));
    });
  });

  describe("writeMemory and readMemory", () => {
    it("round-trips frontmatter and body", () => {
      ensureMemoryTree(cwd);
      const fm: MemoryFrontmatter = {
        type: "memory",
        domain: "doctrine",
        branch: "test-doctrine",
        created: "2026-01-01",
        updated: "2026-01-01",
        status: "active",
        confidence: "high",
      };
      const body = "This is a test doctrine.\n\nIt has multiple lines.";

      writeMemory(cwd, "doctrine/test-doctrine.md", fm, body);

      const result = readMemory(cwd, "doctrine/test-doctrine.md");
      assert.ok(result);
      assert.equal(result.frontmatter.domain, "doctrine");
      assert.equal(result.frontmatter.branch, "test-doctrine");
      assert.equal(result.frontmatter.status, "active");
      assert.ok(result.body.includes("test doctrine"));
    });

    it("persists a schema version and replaces atomically", () => {
      ensureMemoryTree(cwd);
      const fm: MemoryFrontmatter = {
        type: "memory", domain: "knowledge", branch: "versioned",
        created: "2026-01-01", updated: "2026-01-01",
        status: "active", confidence: "high",
      };
      writeMemory(cwd, "knowledge/versioned.md", fm, "body");
      const path = join(cwd, MEMORY_DIR, "knowledge/versioned.md");
      const raw = readFileSync(path, "utf-8");
      assert.match(raw, /schema_version: 1/);
      assert.equal(existsSync(`${path}.tmp`), false);
    });

    it("returns null for non-existent file", () => {
      const result = readMemory(cwd, "nonexistent/file.md");
      assert.equal(result, null);
    });
  });

  describe("appendEntry", () => {
    it("appends to existing file", () => {
      ensureMemoryTree(cwd);
      const fm: MemoryFrontmatter = {
        type: "memory",
        domain: "knowledge",
        branch: "append-test",
        created: "2026-01-01",
        updated: "2026-01-01",
        status: "active",
        confidence: "medium",
      };
      writeMemory(cwd, "knowledge/append-test.md", fm, "Line 1");
      appendEntry(cwd, "knowledge/append-test.md", "Line 2");

      const result = readMemory(cwd, "knowledge/append-test.md");
      assert.ok(result);
      assert.ok(result.body.includes("Line 1"));
      assert.ok(result.body.includes("Line 2"));
    });

    it("throws for non-existent file", () => {
      assert.throws(() => {
        appendEntry(cwd, "knowledge/nonexistent.md", "content");
      });
    });
  });

  describe("listMemory", () => {
    it("lists all memory files", () => {
      ensureMemoryTree(cwd);
      const fm: MemoryFrontmatter = {
        type: "memory",
        domain: "user",
        branch: "list-test",
        created: "2026-01-01",
        updated: "2026-01-01",
        status: "active",
        confidence: "medium",
      };
      writeMemory(cwd, "user/list-test.md", fm, "content");

      const files = listMemory(cwd);
      assert.ok(files.some((f) => f.path === "user/list-test.md"));
    });

    it("filters by domain", () => {
      ensureMemoryTree(cwd);
      const fm: MemoryFrontmatter = {
        type: "memory",
        domain: "failures",
        branch: "fail-test",
        created: "2026-01-01",
        updated: "2026-01-01",
        status: "active",
        confidence: "medium",
      };
      writeMemory(cwd, "failures/fail-test.md", fm, "content");

      const files = listMemory(cwd, "failures");
      assert.ok(files.some((f) => f.path === "failures/fail-test.md"));
      assert.ok(!files.some((f) => f.path === "user/list-test.md"));
    });
  });

  describe("searchMemory", () => {
    it("finds matching content", () => {
      ensureMemoryTree(cwd);
      const fm: MemoryFrontmatter = {
        type: "memory",
        domain: "knowledge",
        branch: "search-test",
        created: "2026-01-01",
        updated: "2026-01-01",
        status: "active",
        confidence: "high",
      };
      writeMemory(cwd, "knowledge/search-test.md", fm, "TypeScript is a typed language");

      const hits = searchMemory(cwd, "TypeScript");
      assert.ok(hits.length > 0);
      assert.ok(hits[0].snippet.includes("TypeScript"));
    });

    it("returns empty for no matches", () => {
      const hits = searchMemory(cwd, "xyznonexistent123");
      assert.equal(hits.length, 0);
    });
  });

  describe("parseFrontmatter typechecking", () => {
    it("accepts valid frontmatter", () => {
      const raw = `---
type: memory
domain: knowledge
branch: valid
created: "2026-01-01"
updated: "2026-01-01"
status: active
confidence: high
---
body text`;
      const { frontmatter, body } = parseFrontmatter(raw);
      assert.ok(frontmatter);
      assert.equal(frontmatter!.domain, "knowledge");
      assert.equal(frontmatter!.status, "active");
      assert.equal(frontmatter!.confidence, "high");
      assert.equal(body, "body text");
    });

    it("rejects an unknown domain instead of casting it through", () => {
      const raw = `---
type: memory
domain: knwoledge
branch: bad
---
body`;
      const { frontmatter } = parseFrontmatter(raw);
      assert.equal(frontmatter, null);
    });

    it("falls back to the default for an invalid status enum", () => {
      const raw = `---
type: memory
domain: doctrine
branch: bad-status
status: activ
---
body`;
      const { frontmatter } = parseFrontmatter(raw);
      assert.ok(frontmatter);
      assert.equal(frontmatter!.status, "active");
      assert.equal(frontmatter!.confidence, "medium");
    });

    it("rejects when type is not memory", () => {
      const raw = `---
type: skill
domain: doctrine
branch: wrong
---
body`;
      const { frontmatter } = parseFrontmatter(raw);
      assert.equal(frontmatter, null);
    });
  });
});
describe("Memory sources domain", () => {
  it('"sources" is a valid memory domain', () => {
    assert.ok(DOMAINS.includes("sources"), "sources is in DOMAINS");
  });
});

