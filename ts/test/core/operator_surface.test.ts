import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { createTestCwd, cleanupTestCwd } from "../fixtures.js";
import { saveRunState, clearRunState } from "../../src/core/run_state.js";
import {
  deriveOperatorState,
  formatApprovalCard,
  renderApprovalCard,
  formatRecoveryCard,
  renderRecoveryCard,
  renderDelegationSetting,
  stateLabel,
} from "../../src/core/operator_surface.js";

describe("operator_surface", () => {
  describe("deriveOperatorState", () => {
    it("ready when no run and no work", () => {
      const cwd = createTestCwd("ops-ready-");
      try {
        assert.equal(deriveOperatorState(cwd), "ready");
      } finally {
        cleanupTestCwd(cwd);
      }
    });

    it("interrupted when saved run exists", () => {
      const cwd = createTestCwd("ops-rec-");
      try {
        saveRunState(cwd, {
          version: 1, sessionId: "s", prompt: "p", phase: "tool", updatedAt: "",
        });
        assert.equal(deriveOperatorState(cwd), "interrupted");
      } finally {
        clearRunState(cwd);
        cleanupTestCwd(cwd);
      }
    });

    it("treats admitted phase as interrupted before the first provider result", () => {
      const cwd = createTestCwd("ops-adm-");
      try {
        saveRunState(cwd, {
          version: 1, sessionId: "s", prompt: "p", phase: "admitted", updatedAt: "",
        });
        assert.equal(deriveOperatorState(cwd), "interrupted");
      } finally {
        clearRunState(cwd);
        cleanupTestCwd(cwd);
      }
    });

    it("awaiting approval when permission input is active", () => {
      const cwd = createTestCwd("ops-approval-");
      try {
        assert.equal(deriveOperatorState(cwd, { isAwaitingApproval: true }), "awaiting-approval");
      } finally {
        cleanupTestCwd(cwd);
      }
    });

    it("working when isWorking is true", () => {
      const cwd = createTestCwd("ops-work-");
      try {
        assert.equal(deriveOperatorState(cwd, { isWorking: true }), "working");
      } finally {
        cleanupTestCwd(cwd);
      }
    });

    it("failed when hasError is true", () => {
      const cwd = createTestCwd("ops-fail-");
      try {
        assert.equal(deriveOperatorState(cwd, { hasError: true }), "failed");
      } finally {
        cleanupTestCwd(cwd);
      }
    });

    it("done when hasFinalAnswer is true", () => {
      const cwd = createTestCwd("ops-done-");
      try {
        assert.equal(deriveOperatorState(cwd, { hasFinalAnswer: true }), "done");
      } finally {
        cleanupTestCwd(cwd);
      }
    });
  });

  describe("formatApprovalCard", () => {
    it("bash card names command and effect", () => {
      const card = formatApprovalCard("bash", { command: "npm test" });
      assert.equal(card.action, "Run command");
      assert.equal(card.target, "npm test");
      assert.ok(card.effect.includes("shell command"));
      assert.ok(card.nextSafeChoice.includes("Deny"));
    });

    it("write_file card names path", () => {
      const card = formatApprovalCard("write_file", { file_path: "/src/main.ts" });
      assert.equal(card.action, "Write file");
      assert.equal(card.target, "/src/main.ts");
      assert.ok(card.effect.includes("overwrites"));
    });

    it("read_file card names path", () => {
      const card = formatApprovalCard("read_file", { file_path: "/src/main.ts" });
      assert.equal(card.action, "Read file");
      assert.equal(card.target, "/src/main.ts");
      assert.ok(card.effect.includes("no change"));
    });

    it("web_fetch card names URL", () => {
      const card = formatApprovalCard("web_fetch", { url: "https://example.com" });
      assert.equal(card.action, "Fetch URL");
      assert.equal(card.target, "https://example.com");
    });

    it("long bash command is truncated", () => {
      const long = "a".repeat(100);
      const card = formatApprovalCard("bash", { command: long });
      assert.ok(card.target.length <= 60);
      assert.ok(card.target.includes("..."));
    });
  });

  describe("renderApprovalCard", () => {
    it("renders all four fields", () => {
      const card = formatApprovalCard("bash", { command: "ls" });
      const rendered = renderApprovalCard(card);
      assert.ok(rendered.includes("Action:"));
      assert.ok(rendered.includes("Target:"));
      assert.ok(rendered.includes("Effect:"));
      assert.ok(rendered.includes("Next:"));
    });
  });

  describe("formatRecoveryCard", () => {
    it("returns null for no run", () => {
      const cwd = createTestCwd("ops-norun-");
      try {
        assert.equal(formatRecoveryCard(cwd), null);
      } finally {
        cleanupTestCwd(cwd);
      }
    });

    it("builds a card for a crash before the first provider result", () => {
      const cwd = createTestCwd("ops-recadm-");
      try {
        saveRunState(cwd, {
          version: 1, sessionId: "s", prompt: "p", phase: "admitted", updatedAt: "",
        });
        assert.equal(formatRecoveryCard(cwd)?.prompt, "p");
      } finally {
        clearRunState(cwd);
        cleanupTestCwd(cwd);
      }
    });

    it("builds card from interrupted run", () => {
      const cwd = createTestCwd("ops-recint-");
      try {
        saveRunState(cwd, {
          version: 1, sessionId: "s1", prompt: "fix bug",
          phase: "tool", lastConfirmedAction: "read_file(x.ts)",
          uncertainAction: { kind: "write", display: "y.ts" },
          updatedAt: "",
        });
        const card = formatRecoveryCard(cwd);
        assert.ok(card);
        assert.equal(card!.sessionId, "s1");
        assert.equal(card!.confirmedAction, "read_file(x.ts)");
        assert.equal(card!.uncertainAction!.display, "y.ts");
      } finally {
        clearRunState(cwd);
        cleanupTestCwd(cwd);
      }
    });
  });

  describe("renderRecoveryCard", () => {
    it("renders confirmed and uncertain actions", () => {
      const card = renderRecoveryCard({
        sessionId: "s1", prompt: "fix the bug",
        confirmedAction: "read_file(x.ts)",
        uncertainAction: { kind: "write", display: "y.ts" },
      });
      assert.ok(card.includes("read_file(x.ts)"));
      assert.ok(card.includes("y.ts"));
      assert.ok(card.includes("Completion is unknown"));
    });
  });

  describe("renderDelegationSetting", () => {
    it("off by default", () => {
      const rendered = renderDelegationSetting({ enabled: false, label: "off" });
      assert.ok(rendered.includes("OFF"));
      assert.ok(rendered.includes("default"));
    });

    it("on uses plain operator vocabulary", () => {
      const rendered = renderDelegationSetting({ enabled: true, label: "on" });
      assert.ok(rendered.includes("ON"));
      assert.ok(rendered.includes("delegate"));
      assert.ok(!rendered.includes("subagent"));
    });
  });

  describe("stateLabel", () => {
    it("returns plain-language labels", () => {
      assert.equal(stateLabel("ready"), "Ready");
      assert.equal(stateLabel("working"), "Working...");
      assert.equal(stateLabel("awaiting-approval"), "Awaiting approval");
      assert.equal(stateLabel("interrupted"), "Interrupted");
      assert.equal(stateLabel("recovering"), "Recovering");
      assert.equal(stateLabel("done"), "Done");
      assert.equal(stateLabel("failed"), "Failed");
    });
  });
});
