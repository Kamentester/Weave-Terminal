import { describe, it, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";

const { editFileTool } = await import("../../src/tools/edit_file.js");

describe("edit_file argument validation", () => {
  let root: string;
  let file: string;

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), "weave-edit-"));
    file = join(root, "sample.txt");
    writeFileSync(file, "alpha\n", "utf-8");
  });

  afterEach(() => rmSync(root, { recursive: true, force: true }));

  it("rejects an empty old_string without changing the file", () => {
    const result = editFileTool(root).run({
      file_path: file,
      old_string: "",
      new_string: "corrupt",
    });

    assert.equal(result.status, "error");
    assert.match(result.output, /non-empty string/);
    assert.equal(readFileSync(file, "utf-8"), "alpha\n");
  });

  it("rejects a missing new_string without changing the file", () => {
    const result = editFileTool(root).run({
      file_path: file,
      old_string: "alpha",
    });

    assert.equal(result.status, "error");
    assert.match(result.output, /new_string is required/);
    assert.equal(readFileSync(file, "utf-8"), "alpha\n");
  });
});
