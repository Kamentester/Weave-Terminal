import { describe, it, before, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";

const { globTool } = await import("../../src/tools/glob.js");
const { grepTool } = await import("../../src/tools/grep.js");

describe("glob and grep tools: no silent lies", () => {
  let root: string;

  before(() => {
    root = mkdtempSync(join(tmpdir(), "weave-tools-"));
    mkdirSync(join(root, "src"), { recursive: true });
    writeFileSync(join(root, "src", "a.ts"), "export function alpha(): void {}\nexport function beta(): void {}\n");
    writeFileSync(join(root, "src", "b.md"), "# B\n");
    writeFileSync(join(root, "src", "c.json"), "{}\n");
    writeFileSync(join(root, "src", "d.txt"), "not included\n");
  });

  after(() => rmSync(root, { recursive: true, force: true }));

  it("glob supports brace expansion across extensions", () => {
    const result = globTool(root).run({ pattern: "**/*.{ts,md,json}", path: root });
    assert.ok(result.output.includes("a.ts"), result.output);
    assert.ok(result.output.includes("b.md"), result.output);
    assert.ok(result.output.includes("c.json"), result.output);
    assert.ok(!result.output.includes("d.txt"), "brace expansion must not over-match");
  });

  it("glob without braces still works", () => {
    const result = globTool(root).run({ pattern: "**/*.ts", path: root });
    assert.ok(result.output.includes("a.ts"));
    assert.ok(!result.output.includes("b.md"));
  });

  it("grep works when path points at a single file", () => {
    // The transcript failure: pattern was fine, path was a file, and the tool
    // silently reported zero matches in a file full of them.
    const result = grepTool(root).run({
      pattern: "^export function|^function",
      path: join(root, "src", "a.ts"),
    });
    assert.ok(!result.output.startsWith("No matches"),
      `grep on a file path must search the file: ${result.output}`);
    assert.ok(result.output.includes("a.ts:1"), result.output);
    assert.ok(result.output.includes("a.ts:2"), result.output);
  });

  it("grep on a directory path still works", () => {
    const result = grepTool(root).run({
      pattern: "export function",
      path: join(root, "src"),
      include: "*.ts",
    });
    assert.ok(result.output.includes("a.ts:1"), result.output);
  });

  it("grep include supports brace expansion", () => {
    const result = grepTool(root).run({
      pattern: ".",
      path: join(root, "src"),
      include: "*.{md,json}",
    });
    assert.ok(result.output.includes("b.md:1"), result.output);
    assert.ok(result.output.includes("c.json:1"), result.output);
    assert.ok(!result.output.includes("a.ts"), "include must not over-match");
  });

  it("an invalid regex returns an actionable message naming JavaScript syntax", () => {
    // The live failure: the model wrote Python-style (?i) inline flags and
    // got a raw engine error. The tool must explain, not leak.
    const result = grepTool(root).run({ pattern: "(?i)goal", path: root });
    assert.equal(result.status, "error");
    assert.ok(/JavaScript/.test(result.output), result.output);
    assert.ok(!/Invalid regular expression/.test(result.output),
      `the raw engine message must not reach the user: ${result.output}`);
  });
});
