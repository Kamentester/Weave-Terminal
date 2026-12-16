import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { selectArtefactUnit, sliceArtefact } from "../../src/core/artefact_slicer.js";

function fixture(): string {
  return mkdtempSync(join(tmpdir(), "weave-slicer-"));
}

describe("sliceArtefact", () => {
  it("slices Markdown headings with previous/next relations", () => {
    const path = join(fixture(), "readme.md");
    writeFileSync(path, "# One\nfirst\n## Two\nsecond\n");
    const { units } = sliceArtefact(path);
    assert.deepEqual(units.map((u) => JSON.parse(u.locator.value)[0]), ["One", "Two"]);
    assert.equal(units[0].kind, "markdown-section");
    assert.ok(units[0].relations.some((r) => r.type === "next" && r.target === units[1].id));
    assert.ok(units[1].relations.some((r) => r.type === "previous" && r.target === units[0].id));
  });

  it("chunks plain text without exceeding maxChars", () => {
    const path = join(fixture(), "notes.txt");
    writeFileSync(path, Array.from({ length: 12 }, (_, i) => `paragraph ${i} ${"x".repeat(30)}`).join("\n\n"));
    const { units } = sliceArtefact(path, { maxChars: 128 });
    assert.ok(units.length > 1);
    assert.ok(units.every((u) => u.kind === "paragraph" && u.content.length <= 128));
  });

  it("uses top-level JSON pointers and stable IDs", () => {
    const path = join(fixture(), "data.json");
    writeFileSync(path, JSON.stringify({ name: "Ada", items: [1, 2] }));
    const first = sliceArtefact(path).units;
    const second = sliceArtefact(path).units;
    assert.deepEqual(first.map((u) => u.locator.value.split("#")[0]), ["/name", "/items"]);
    assert.deepEqual(first.map((u) => u.id), second.map((u) => u.id));
  });

  it("keeps quoted CSV newlines in one row", () => {
    const path = join(fixture(), "people.csv");
    writeFileSync(path, 'name,note\nAda,"hello\nworld"\nBob,ok\n');
    const { units } = sliceArtefact(path);
    assert.equal(units.filter((u) => u.kind === "csv-row").length, 3);
    assert.ok(units.some((u) => u.content.includes("hello\nworld")));
  });

  it("sorts folders, excludes hidden entries, and enforces maxFiles", () => {
    const root = fixture();
    mkdirSync(join(root, "z"));
    writeFileSync(join(root, "b.txt"), "b");
    writeFileSync(join(root, "c.txt"), "c");
    writeFileSync(join(root, ".hidden"), "h");
    writeFileSync(join(root, "z", "a.txt"), "a");
    const { units } = sliceArtefact(root, { maxFiles: 2 });
    const files = units.filter((u) => u.kind !== "folder");
    assert.equal(units[0].kind, "folder");
    assert.equal(files.length, 2);
    assert.ok(!units.some((u) => u.locator.value.includes(".hidden")));
    assert.ok(units.some((u) => u.locator.value.endsWith("b.txt")));
    const child = units.find((u) => u.locator.value.endsWith("b.txt"))!;
    assert.equal(child.parent, units[0].id);
    assert.ok(units[0].relations.some((r) => r.type === "contains" && r.target === child.id));
    assert.ok(child.relations.some((r) => r.type === "next"));
  });
});

describe("selectArtefactUnit", () => {
  it("selects the uniquely matching Markdown heading", () => {
    const path = join(fixture(), "readme.md");
    writeFileSync(path, "# Alpha\nalpha details\n# Beta\nbeta details\n");
    const result = selectArtefactUnit(path, "beta details");
    assert.equal(result.status, "selected");
    assert.equal(result.unit?.source, path);
    assert.equal(JSON.parse(result.unit!.locator.value)[0], "Beta");
    assert.match(result.unit!.content, /beta details/);
  });

  it("selects a unit in the uniquely matching folder file", () => {
    const root = fixture();
    writeFileSync(join(root, "alpha.txt"), "alpha details");
    writeFileSync(join(root, "beta.md"), "# Beta\nbeta details\n");
    const result = selectArtefactUnit(root, "beta");
    assert.equal(result.status, "selected");
    assert.equal(result.unit?.source, join(root, "beta.md"));
  });

  it("returns ambiguous when candidates tie or have no score", () => {
    const root = fixture();
    writeFileSync(join(root, "one.txt"), "same");
    writeFileSync(join(root, "two.txt"), "same");
    const result = selectArtefactUnit(root, "missing");
    assert.equal(result.status, "ambiguous");
    assert.equal(result.unit, undefined);
    assert.equal(result.candidates.length, 2);
  });
});
