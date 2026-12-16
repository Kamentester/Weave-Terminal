import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  evaluatePolicy,
  approvalKey,
  matchesApprovalKey,
  isInsidePath,
  childPolicy,
  type PolicyConfig,
  type EffectRequest,
} from "../../src/core/policy.js";

const emptyConfig: PolicyConfig = {
  protectedPaths: [],
  selfEditAllowed: true,
};

function req(overrides: Partial<EffectRequest> = {}): EffectRequest {
  return { effect: "read", actor: "main", ...overrides };
}

describe("policy", () => {
  describe("evaluatePolicy", () => {
    describe("unknown effect", () => {
      it("denies unknown effect types", () => {
        const result = evaluatePolicy(
          req({ effect: "bogus" as any }),
          emptyConfig
        );
        assert.equal(result.decision, "deny");
        assert.ok(result.reason.includes("Unknown effect"));
      });
    });

    describe("read", () => {
      it("allows reads without a path", () => {
        const result = evaluatePolicy(req({ effect: "read" }), emptyConfig);
        assert.equal(result.decision, "allow");
      });

      it("allows reads of non-protected paths", () => {
        const result = evaluatePolicy(
          req({ effect: "read", path: "/tmp/some/file.ts" }),
          emptyConfig
        );
        assert.equal(result.decision, "allow");
      });

      it("asks for reads of protected paths", () => {
        const result = evaluatePolicy(
          req({ effect: "read", path: "/safe/secret.txt" }),
          { ...emptyConfig, protectedPaths: ["/safe"] }
        );
        assert.equal(result.decision, "ask");
      });
    });

    describe("write", () => {
      it("asks for writes", () => {
        const result = evaluatePolicy(
          req({ effect: "write", path: "/tmp/file.ts" }),
          emptyConfig
        );
        assert.equal(result.decision, "ask");
      });

      it("denies writes to protected paths", () => {
        const result = evaluatePolicy(
          req({ effect: "write", path: "/safe/file.txt" }),
          { ...emptyConfig, protectedPaths: ["/safe"] }
        );
        assert.equal(result.decision, "deny");
        assert.ok(result.reason.includes("protected"));
      });

      it("denies writes to always-denied paths", () => {
        const result = evaluatePolicy(
          req({ effect: "write", path: "/forbidden/file.txt" }),
          { ...emptyConfig, alwaysDeniedPaths: ["/forbidden"] }
        );
        assert.equal(result.decision, "deny");
      });
    });

    describe("shell", () => {
      it("asks for shell commands", () => {
        const result = evaluatePolicy(
          req({ effect: "shell", command: "npm test" }),
          emptyConfig
        );
        assert.equal(result.decision, "ask");
      });

      it("denies shell without command", () => {
        const result = evaluatePolicy(
          req({ effect: "shell" }),
          emptyConfig
        );
        assert.equal(result.decision, "deny");
      });
    });

    describe("network", () => {
      it("asks for network requests", () => {
        const result = evaluatePolicy(
          req({ effect: "network", url: "https://example.com" }),
          emptyConfig
        );
        assert.equal(result.decision, "ask");
      });

      it("denies network without URL", () => {
        const result = evaluatePolicy(
          req({ effect: "network" }),
          emptyConfig
        );
        assert.equal(result.decision, "deny");
      });
    });

    describe("delegate", () => {
      it("asks for main actor delegation", () => {
        const result = evaluatePolicy(
          req({ effect: "delegate" }),
          emptyConfig
        );
        assert.equal(result.decision, "ask");
      });

      it("denies child actor delegation", () => {
        const result = evaluatePolicy(
          req({ effect: "delegate", actor: "child" }),
          emptyConfig
        );
        assert.equal(result.decision, "deny");
        assert.ok(result.reason.includes("Child"));
      });
    });

    describe("self-edit", () => {
      it("always denies self-edit regardless of config", () => {
        const result = evaluatePolicy(
          req({ effect: "self-edit", path: "/weave/src/core/loop.ts" }),
          { ...emptyConfig, selfEditAllowed: true }
        );
        assert.equal(result.decision, "deny");
        assert.ok(result.reason.includes("Eigen owns harness source"));
      });

      it("denies when self-edit is disabled", () => {
        const result = evaluatePolicy(
          req({ effect: "self-edit" }),
          { ...emptyConfig, selfEditAllowed: false }
        );
        assert.equal(result.decision, "deny");
        assert.ok(result.reason.includes("Eigen owns harness source"));
      });
    });

    describe("harness roots", () => {
      it("denies writes to harness installation root", () => {
        const result = evaluatePolicy(
          req({ effect: "write", path: "/weave/src/core/loop.ts" }),
          { ...emptyConfig, harnessRoots: ["/weave"] }
        );
        assert.equal(result.decision, "deny");
        assert.ok(result.reason.includes("Harness source is immutable"));
      });

      it("denies writes to harness source root", () => {
        const result = evaluatePolicy(
          req({ effect: "write", path: "/weave/ts/src/core/policy.ts" }),
          { ...emptyConfig, harnessRoots: ["/weave/ts/src"] }
        );
        assert.equal(result.decision, "deny");
        assert.ok(result.reason.includes("Harness source is immutable"));
      });

      it("allows writes outside harness roots", () => {
        const result = evaluatePolicy(
          req({ effect: "write", path: "/tmp/output.txt" }),
          { ...emptyConfig, harnessRoots: ["/weave"] }
        );
        assert.equal(result.decision, "ask");
      });

      it("denies writes via path traversal into harness root", () => {
        const result = evaluatePolicy(
          req({ effect: "write", path: "/tmp/../weave/src/core/loop.ts" }),
          { ...emptyConfig, harnessRoots: ["/weave"] }
        );
        assert.equal(result.decision, "deny");
        assert.ok(result.reason.includes("Harness source is immutable"));
      });
    });
  });

  describe("approvalKey", () => {
    it("shell key hashes the command", () => {
      const key = approvalKey("shell", req({ effect: "shell", command: "npm test" }));
      assert.ok(key.startsWith("shell:"));
      assert.equal(key.length, "shell:".length + 16); // sha256 truncated to 16
    });

    it("different commands produce different keys", () => {
      const k1 = approvalKey("shell", req({ effect: "shell", command: "npm test" }));
      const k2 = approvalKey("shell", req({ effect: "shell", command: "npm run build" }));
      assert.notEqual(k1, k2);
    });

    it("write key includes resolved path", () => {
      const key = approvalKey("write", req({ effect: "write", path: "/tmp/file.ts" }));
      assert.ok(key.startsWith("write:"));
      assert.ok(key.includes("/tmp/file.ts"));
    });

    it("network key normalises URL", () => {
      const key = approvalKey("network", req({ effect: "network", url: "https://example.com/page?q=1" }));
      assert.ok(key.startsWith("network:"));
      assert.ok(!key.includes("?")); // query stripped
    });

    it("delegate key is constant", () => {
      const key = approvalKey("delegate", req({ effect: "delegate" }));
      assert.equal(key, "delegate");
    });
  });

  describe("matchesApprovalKey", () => {
    it("exact match returns true", () => {
      assert.ok(matchesApprovalKey("shell:abc123", "shell:abc123"));
    });

    it("different keys return false", () => {
      assert.equal(matchesApprovalKey("shell:abc123", "shell:def456"), false);
    });

    it("partial match returns false", () => {
      assert.equal(matchesApprovalKey("shell:abc", "shell:abcdef"), false);
    });
  });

  describe("childPolicy", () => {
    it("child starts with no grants", () => {
      const policy = childPolicy(["allow1"], ["deny1"]);
      assert.equal(policy.grants.length, 0);
    });

    it("child inherits parent denials", () => {
      const policy = childPolicy([], ["deny1", "deny2"]);
      assert.deepEqual(policy.denials, ["deny1", "deny2"]);
    });

    it("parent grants become child denials", () => {
      const policy = childPolicy(["grant1", "grant2"], []);
      assert.ok(policy.denials.includes("grant1"));
      assert.ok(policy.denials.includes("grant2"));
    });
  });

  describe("isInsidePath", () => {
    it("allows file inside root", () => {
      assert.ok(isInsidePath("/project/src/main.ts", "/project/src"));
    });

    it("denies sibling directory", () => {
      assert.equal(isInsidePath("/project/src2/main.ts", "/project/src"), false);
    });

    it("denies path traversal", () => {
      assert.equal(isInsidePath("/project/src/../../.env", "/project/src"), false);
    });

    it("allows exact match", () => {
      assert.ok(isInsidePath("/project/src", "/project/src"));
    });
  });

  describe("exact command approval", () => {
    it("approving npm test does not approve npm run build", () => {
      const k1 = approvalKey("shell", req({ effect: "shell", command: "npm test" }));
      const k2 = approvalKey("shell", req({ effect: "shell", command: "npm run build" }));
      assert.notEqual(k1, k2);
      assert.equal(matchesApprovalKey(k1, k2), false);
    });

    it("approving one file does not approve its sibling", () => {
      const k1 = approvalKey("write", req({ effect: "write", path: "/src/a.ts" }));
      const k2 = approvalKey("write", req({ effect: "write", path: "/src/b.ts" }));
      assert.notEqual(k1, k2);
      assert.equal(matchesApprovalKey(k1, k2), false);
    });
  });
});
