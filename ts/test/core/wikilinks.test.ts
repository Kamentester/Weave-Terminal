import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { parseWikilinks, validateLinks, RELATION_TAXONOMY } from "../../src/core/wikilinks.js";

describe("wikilinks", () => {
  describe("parseWikilinks", () => {
    it("extracts links from markdown", () => {
      const content = `Some text [[memory/doctrine/lazy|depends_on]] and [[memory/failures/drift|informed_by]] end.`;
      const links = parseWikilinks(content);
      assert.equal(links.length, 2);
      assert.equal(links[0].target, "memory/doctrine/lazy");
      assert.equal(links[0].relation, "depends_on");
      assert.equal(links[1].target, "memory/failures/drift");
      assert.equal(links[1].relation, "informed_by");
    });

    it("returns empty for no links", () => {
      const links = parseWikilinks("No links here.");
      assert.equal(links.length, 0);
    });

    it("handles multiple links on one line", () => {
      const content = "[[a|x]] and [[b|y]] and [[c|z]]";
      const links = parseWikilinks(content);
      assert.equal(links.length, 3);
    });
  });

  describe("RELATION_TAXONOMY", () => {
    it("contains all 6 relation types", () => {
      assert.equal(RELATION_TAXONOMY.size, 6);
      assert.ok(RELATION_TAXONOMY.has("depends_on"));
      assert.ok(RELATION_TAXONOMY.has("informed_by"));
      assert.ok(RELATION_TAXONOMY.has("contradicts"));
      assert.ok(RELATION_TAXONOMY.has("generalises"));
      assert.ok(RELATION_TAXONOMY.has("instantiates"));
      assert.ok(RELATION_TAXONOMY.has("related_to"));
    });
  });
});
