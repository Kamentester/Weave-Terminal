import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "fs";
import { join } from "path";
import { tmpdir } from "os";
import { parseFrontmatterRaw } from "../../src/core/frontmatter.js";
import { loadConfig } from "../../src/core/config.js";

describe("frontmatter CRLF support", () => {
  it("parses CRLF-delimited frontmatter written on Windows", () => {
    const crlf = "---\r\ntype: memory\r\ndomain: user\r\nbranch: preferences\r\n---\r\n\r\nBody text.";
    const parsed = parseFrontmatterRaw(crlf);
    assert.ok(parsed, "CRLF frontmatter must parse");
    assert.equal(parsed!.fm["type"], "memory");
    assert.equal(parsed!.fm["domain"], "user");
    assert.equal(parsed!.fm["branch"], "preferences");
    assert.ok(parsed!.body.includes("Body text."), `body: ${parsed!.body}`);
  });

  it("still parses LF-delimited frontmatter", () => {
    const parsed = parseFrontmatterRaw("---\ntype: memory\n---\nBody.");
    assert.ok(parsed);
    assert.equal(parsed!.fm["type"], "memory");
  });
});

describe("config fallback chain", () => {
  it("falls through to env defaults when the project config is malformed JSON", () => {
    const cwd = mkdtempSync(join(tmpdir(), "weave-config-"));
    const previous = process.env.OPENAI_API_KEY;
    try {
      writeFileSync(join(cwd, "weave.config.json"), "{ not valid json");
      process.env.OPENAI_API_KEY = "test-key-for-fallback";
      const config = loadConfig(cwd);
      assert.ok(
        config.providers.length > 0,
        "malformed project config must fall through to user config or env defaults, never a dead empty config"
      );
    } finally {
      if (previous === undefined) delete process.env.OPENAI_API_KEY;
      else process.env.OPENAI_API_KEY = previous;
      rmSync(cwd, { recursive: true, force: true });
    }
  });

  it("uses a valid project config directly", () => {
    const cwd = mkdtempSync(join(tmpdir(), "weave-config-"));
    try {
      writeFileSync(
        join(cwd, "weave.config.json"),
        JSON.stringify({ providers: [{ name: "custom", kind: "openai", api_key: "k", model: "m" }] })
      );
      const config = loadConfig(cwd);
      assert.equal(config.providers[0]!.name, "custom");
    } finally {
      rmSync(cwd, { recursive: true, force: true });
    }
  });
});
