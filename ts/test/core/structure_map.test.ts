import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { writeFileSync, mkdirSync, mkdtempSync, existsSync, readFileSync, statSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { utimesSync } from "fs";
import { buildStructureMap, ensureStructureMapFresh } from "../../src/core/structure_map.js";
import { buildOverlayMaps, classifyOverlayNeed, scoreChunks, invalidateOverlayMaps } from "../../src/core/overlay_router.js";

function tempCwd(): string {
  return mkdtempSync(join(tmpdir(), "weave-structmap-"));
}

function seedCode(cwd: string): void {
  mkdirSync(join(cwd, "src"), { recursive: true });
  writeFileSync(join(cwd, "src", "auth.ts"),
    `export function loginUser(name: string) {\n  return name;\n}\n\nexport class Session {\n}\n`);
}

describe("buildStructureMap", () => {
  it("indexes exported symbols with line ranges, no dependencies", () => {
    const cwd = tempCwd();
    seedCode(cwd);
    const result = buildStructureMap(cwd);
    assert.ok(result.symbols >= 2, `expected >=2 symbols, got ${result.symbols}`);
    assert.ok(existsSync(join(cwd, ".weave", "maps", "structure_index.json")));
    const index = JSON.parse(readFileSync(join(cwd, ".weave", "maps", "structure_index.json"), "utf-8"));
    const auth = index["src/auth.ts"];
    assert.ok(auth, "auth.ts indexed");
    const names = auth.exports.map((e: any) => e.name);
    assert.ok(names.includes("loginUser") && names.includes("Session"));
    assert.equal(auth.exports[0].line_start, 1);
  });

  it("skips test files and missing dirs without throwing", () => {
    const cwd = tempCwd();
    mkdirSync(join(cwd, "src"), { recursive: true });
    writeFileSync(join(cwd, "src", "x.test.ts"), `export function nope() {}\n`);
    const result = buildStructureMap(cwd);
    assert.equal(result.symbols, 0);
  });
});

describe("code-symbols overlay domain", () => {
  it("routes identifier-bearing prompts and scores the symbol chunk top", () => {
    const cwd = tempCwd();
    seedCode(cwd);
    buildStructureMap(cwd);
    const prompt = "fix loginUser in src/auth.ts";
    const route = classifyOverlayNeed(prompt);
    assert.ok(route.domains.includes("code-symbols"), `domains: ${route.domains}`);
    const chunks = buildOverlayMaps(cwd);
    const scored = scoreChunks(prompt, chunks, route);
    assert.ok(scored.length > 0, "scored chunks exist");
    assert.equal(scored[0].chunk.domain, "code-symbols");
    assert.ok(scored[0].chunk.name.includes("loginUser"), scored[0].chunk.name);
    invalidateOverlayMaps(cwd);
  });

  it("works without a map — router degrades silently", () => {
    const cwd = tempCwd();
    const chunks = buildOverlayMaps(cwd);
    assert.equal(chunks.filter(c => c.domain === "code-symbols").length, 0);
    invalidateOverlayMaps(cwd);
  });
});

describe("ensureStructureMapFresh", () => {
  it("rebuilds when a source is newer than the index", () => {
    const cwd = tempCwd();
    seedCode(cwd);
    buildStructureMap(cwd);
    const index = join(cwd, ".weave", "maps", "structure_index.json");
    // Age the index, then touch the source into the future.
    const past = new Date(Date.now() - 60_000);
    utimesSync(index, past, past);
    const result = ensureStructureMapFresh(cwd);
    assert.ok(result, "stale index must rebuild");
    assert.ok(statSync(index).mtimeMs >= past.getTime());
  });

  it("skips a fresh index and builds when none exists", () => {
    const cwd = tempCwd();
    seedCode(cwd);
    assert.ok(ensureStructureMapFresh(cwd), "missing index must build");
    assert.equal(ensureStructureMapFresh(cwd), null, "fresh index must not rebuild");
  });

  it("is refreshed on session startup through the agent loop", async () => {
    const cwd = tempCwd();
    seedCode(cwd);
    const { agentLoop } = await import("../../src/core/loop.js");
    const { ToolRegistry } = await import("../../src/core/registry.js");
    const provider = {
      async *stream_completion() {
        yield { type: "text", content: "done" };
        yield { type: "done", finish_reason: "stop" };
      },
    } as any;
    await agentLoop("hello", provider, new ToolRegistry(), { cwd, model: "gpt-4o", max_turns: 1 });
    assert.ok(existsSync(join(cwd, ".weave", "maps", "structure_index.json")), "startup must build the map");
  });
});
