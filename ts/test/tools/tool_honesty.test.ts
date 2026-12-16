import { describe, it, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "fs";
import { join } from "path";
import { tmpdir } from "os";

const { grepTool } = await import("../../src/tools/grep.js");
const { globTool } = await import("../../src/tools/glob.js");
const { readFileTool } = await import("../../src/tools/read_file.js");
const { writeFileTool } = await import("../../src/tools/write_file.js");

describe("tool argument honesty", () => {
  let root: string;

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), "weave-tool-honesty-"));
  });

  afterEach(() => rmSync(root, { recursive: true, force: true }));

  it("grep errors on a nonexistent path instead of claiming no matches", () => {
    const result = grepTool(root).run({ pattern: "needle", path: join(root, "does-not-exist") });
    assert.equal(result.status, "error");
    assert.match(result.output, /not found/i);
  });

  it("glob errors on a nonexistent path instead of claiming no matches", () => {
    const result = globTool(root).run({ pattern: "**/*.ts", path: join(root, "does-not-exist") });
    assert.equal(result.status, "error");
    assert.match(result.output, /not found/i);
  });

  it("read_file rejects a negative offset", () => {
    const file = join(root, "sample.txt");
    writeFileSync(file, "line1\nline2\nline3\n");
    const result = readFileTool(root).run({ file_path: file, offset: -2 });
    assert.equal(result.status, "error");
    assert.match(result.output, /positive integer/i);
  });

  it("read_file accepts numeric strings as offsets without corrupting labels", () => {
    const file = join(root, "sample.txt");
    writeFileSync(file, "a\nb\nc\n");
    const result = readFileTool(root).run({ file_path: file, offset: "2" });
    assert.equal(result.status, "ok");
    assert.match(result.output, /^2: b/);
  });

  it("grep warns when the file cap truncates the search", () => {
    for (let i = 0; i < 501; i++) {
      writeFileSync(join(root, `f${String(i).padStart(4, "0")}.txt`), `needle in file ${i}`);
    }
    const result = grepTool(root).run({ pattern: "needle", path: root });
    assert.equal(result.status, "ok");
    assert.match(result.output, /incomplete|Warning/i, "a truncated search must not read as complete");
  });

  it("write_file rejects missing content before touching the filesystem", () => {
    const file = join(root, "sub", "out.txt");
    const result = writeFileTool(root).run({ file_path: file });
    assert.equal(result.status, "error");
    assert.match(result.output, /content is required/i);
  });
});
