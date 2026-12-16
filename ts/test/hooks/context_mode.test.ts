import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { registerContextMode } from "../../src/hooks/context_mode.js";
import { HookRegistry } from "../../src/hooks/registry.js";

/**
 * Judgement integrity: exit code is authoritative, output parsing must not
 * override a zero exit code, and no keyword in a test name may change status.
 */

function makeHook(): { registry: HookRegistry; transform: (output: string, exitCode?: number) => Promise<string | null> } {
  const registry = new HookRegistry();
  registerContextMode(registry, { sandbox_threshold: 10 }); // very low threshold so all test outputs trigger compression
  const transform = (output: string, exitCode?: number) =>
    registry.dispatchTransformToolResult({
      tool_name: "bash",
      arguments: { command: "npm test" },
      result: output,
      exit_code: exitCode,
    });
  return { registry, transform };
}

describe("judgement integrity: test output compression", () => {
  it("reports passing run as passed when exit code is zero, even with adversarial test names", async () => {
    const { transform } = makeHook();
    // The exact output that previously caused a false FAILED report:
    // "✔ failed when hasError is true" contains "failed" and "Error"
    const output = [
      "✔ failed when hasError is true (0.5ms)",
      "✔ handles Error objects correctly (0.3ms)",
      "✔ FAIL keyword in name does not matter (0.2ms)",
      "✔ panic recovery works (0.1ms)",
      "ℹ tests 4",
      "ℹ pass 4",
      "ℹ fail 0",
    ].join("\n");

    const result = await transform(output, 0);
    assert.ok(result !== null, "should compress");
    assert.ok(result!.includes("All tests passed"), `expected pass, got: ${result}`);
    assert.ok(!result!.includes("FAILED"), `must not report FAILED for exit code 0: ${result}`);
  });

  it("reports failure when exit code is non-zero and parser finds failures", async () => {
    const { transform } = makeHook();
    const output = [
      "✔ passing test (0.5ms)",
      "✖ failing test (1.2ms)",
      "  AssertionError: expected true",
      "ℹ tests 2",
      "ℹ pass 1",
      "ℹ fail 1",
    ].join("\n");

    const result = await transform(output, 1);
    assert.ok(result !== null, "should compress");
    assert.ok(result!.includes("FAILED: 1/2"), `expected failure count, got: ${result}`);
    assert.ok(result!.includes("✖ failing test"), `expected failure detail, got: ${result}`);
  });

  it("does not count keywords in passing test names as failures (pytest format)", async () => {
    const { transform } = makeHook();
    const output = [
      "test_error_handling PASSED",
      "test_failed_login_attempt PASSED",
      "test_panic_recovery PASSED",
      "=== 3 passed in 0.5s ===",
    ].join("\n");

    const result = await transform(output, 0);
    assert.ok(result !== null, "should compress");
    assert.ok(result!.includes("All tests passed"), `expected pass, got: ${result}`);
    assert.ok(!result!.includes("FAILED"), `must not report FAILED: ${result}`);
  });

  it("does not count keywords in passing test names as failures (go format)", async () => {
    const { transform } = makeHook();
    const output = [
      "--- PASS: TestErrorHandling (0.00s)",
      "--- PASS: TestFailedConnection (0.00s)",
      "PASS",
      "ok  \tmypackage\t0.5s",
    ].join("\n");

    const result = await transform(output, 0);
    assert.ok(result !== null, "should compress");
    assert.ok(result!.includes("All tests passed"), `expected pass, got: ${result}`);
  });

  it("does not invent counts for unknown output formats", async () => {
    const { transform } = makeHook();
    // Output that looks like test output (contains "test") but has no
    // recognised reporter structure
    const output = [
      "Running test suite...",
      "Loading modules...",
      "Some random output with Error in it",
      "Done.",
    ].join("\n");

    const result = await transform(output, 0);
    assert.ok(result !== null, "should compress");
    assert.ok(!result!.includes("tests"), `must not invent test counts: ${result}`);
    assert.ok(result!.includes("could not be parsed"), `expected unknown format message: ${result}`);
  });

  it("unknown format with non-zero exit code reports process failure", async () => {
    const { transform } = makeHook();
    const output = [
      "Running test suite...",
      "Segmentation fault",
    ].join("\n");

    const result = await transform(output, 139);
    assert.ok(result !== null, "should compress");
    assert.ok(result!.includes("exited with code 139"), `expected exit code: ${result}`);
    assert.ok(!result!.includes("tests"), `must not invent test counts: ${result}`);
  });

  it("exit code zero overrides parser-detected failures (conservative)", async () => {
    // Edge case: parser finds ✖ but exit code is 0 (e.g. test runner quirk).
    // Exit code is authoritative.
    const { transform } = makeHook();
    const output = [
      "✔ passing test (0.5ms)",
      "✖ this line has a cross mark but exit code is 0 (0.1ms)",
      "ℹ tests 2",
    ].join("\n");

    const result = await transform(output, 0);
    assert.ok(result !== null, "should compress");
    assert.ok(result!.includes("All tests passed"), `exit code 0 must win: ${result}`);
  });
});
