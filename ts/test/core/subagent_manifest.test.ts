import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  defaultManifest,
  resolveToolScopes,
  isToolAllowed,
  manifestToPrompt,
  parseManifest,
  type SubagentManifest,
} from "../../src/core/subagent_manifest.js";

describe("subagent_manifest", () => {
  describe("defaultManifest", () => {
    it("creates a recon manifest with read-only tools", () => {
      const manifest = defaultManifest("recon");
      assert.equal(manifest.role, "recon");
      assert.ok(manifest.identity.includes("reconnaissance"));

      const readAllowed = isToolAllowed("read_file", manifest.tools);
      assert.ok(readAllowed);

      const writeDenied = isToolAllowed("write_file", manifest.tools);
      assert.ok(!writeDenied);
    });

    it("creates a worker manifest with write tools", () => {
      const manifest = defaultManifest("worker");
      assert.equal(manifest.role, "worker");

      const writeAllowed = isToolAllowed("write_file", manifest.tools);
      assert.ok(writeAllowed);

      const bashAllowed = isToolAllowed("bash", manifest.tools);
      assert.ok(bashAllowed);
    });

    it("creates a reviewer manifest with read-only tools", () => {
      const manifest = defaultManifest("reviewer");
      assert.equal(manifest.role, "reviewer");

      const readAllowed = isToolAllowed("read_file", manifest.tools);
      assert.ok(readAllowed);

      const editDenied = isToolAllowed("edit_file", manifest.tools);
      assert.ok(!editDenied);
    });
  });

  describe("resolveToolScopes", () => {
    it("returns role defaults when no manifest scopes", () => {
      const scopes = resolveToolScopes("recon");
      assert.ok(scopes.some((s) => s.tool === "read_file" && s.mode === "allow"));
      assert.ok(scopes.some((s) => s.tool === "write_file" && s.mode === "deny"));
    });

    it("manifest can narrow scope", () => {
      const scopes = resolveToolScopes("worker", [
        { tool: "bash", mode: "deny" },
      ]);
      const bashScope = scopes.find((s) => s.tool === "bash");
      assert.ok(bashScope);
      assert.equal(bashScope.mode, "deny");
    });

    it("manifest cannot widen scope", () => {
      // recon defaults deny write_file; manifest tries to allow it
      const scopes = resolveToolScopes("recon", [
        { tool: "write_file", mode: "allow" },
      ]);
      const writeScope = scopes.find((s) => s.tool === "write_file");
      assert.ok(writeScope);
      assert.equal(writeScope.mode, "deny"); // still denied
    });
  });

  describe("isToolAllowed", () => {
    it("allows tools in allow list", () => {
      const scopes = [{ tool: "read_file" as const, mode: "allow" as const }];
      assert.ok(isToolAllowed("read_file", scopes));
    });

    it("denies tools in deny list", () => {
      const scopes = [
        { tool: "read_file" as const, mode: "allow" as const },
        { tool: "write_file" as const, mode: "deny" as const },
      ];
      assert.ok(!isToolAllowed("write_file", scopes));
    });

    it("denies by default when not in any list", () => {
      const scopes = [{ tool: "read_file" as const, mode: "allow" as const }];
      assert.ok(!isToolAllowed("bash", scopes));
    });
  });

  describe("manifestToPrompt", () => {
    it("renders manifest into prompt", () => {
      const manifest = defaultManifest("worker");
      const prompt = manifestToPrompt(manifest);
      assert.ok(prompt.length > 0);
      assert.ok(prompt.includes("execution"));
    });
  });

  describe("parseManifest", () => {
    it("parses a valid manifest", () => {
      const raw = `---
name: test-agent
description: A test agent
role: worker
---

# test-agent

A test agent.

## Objectives

- Find bugs
- Fix them

## Directives

- Be precise
- Verify before asserting

## Gates

- Never delete without asking
`;
      const manifest = parseManifest(raw);
      assert.ok(manifest);
      assert.equal(manifest.name, "test-agent");
      assert.equal(manifest.role, "worker");
      assert.ok(manifest.objectives.includes("Find bugs"));
      assert.ok(manifest.directives.includes("Be precise"));
      assert.ok(manifest.gates.includes("Never delete without asking"));
    });

    it("returns null for invalid manifest", () => {
      const manifest = parseManifest("no frontmatter here");
      assert.equal(manifest, null);
    });

    it("parses output_contract from AGENT.md", () => {
      const raw = `---
name: recon-agent
description: A recon agent
role: recon
---

# recon-agent

A recon agent.

## Objectives

- Find information

## Output Contract

- Format: list of findings with file:line references
- Confidence: report high/medium/low
- Escalation: escalate if conflicting sources found
`;
      const manifest = parseManifest(raw);
      assert.ok(manifest);
      assert.ok(manifest.output_contract, "output_contract parsed");
      assert.equal(manifest.output_contract.format, "list of findings with file:line references");
      assert.equal(manifest.output_contract.confidence, "report high/medium/low");
      assert.equal(manifest.output_contract.escalation, "escalate if conflicting sources found");
    });

    it("output_contract is undefined when not present", () => {
      const raw = `---
name: simple-agent
description: Simple
role: worker
---

# simple-agent

## Objectives

- Do the thing
`;
      const manifest = parseManifest(raw);
      assert.ok(manifest);
      assert.equal(manifest.output_contract, undefined);
    });

    it("manifestToPrompt includes output_contract", () => {
      const manifest = defaultManifest("recon");
      manifest.output_contract = {
        format: "findings list",
        confidence: "high/medium/low",
        escalation: "escalate on conflict",
      };
      const prompt = manifestToPrompt(manifest);
      assert.ok(prompt.includes("Output Contract"), "prompt has Output Contract section");
      assert.ok(prompt.includes("findings list"), "prompt has format");
      assert.ok(prompt.includes("high/medium/low"), "prompt has confidence");
      assert.ok(prompt.includes("escalate on conflict"), "prompt has escalation");
    });
  });
});
