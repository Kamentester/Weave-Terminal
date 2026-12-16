import test from "node:test";
import assert from "node:assert/strict";
import { Layout } from "../../src/ui/layout.js";

test("Layout does not write into the final terminal cell before newline", () => {
  const restore = captureStdout();
  let output = "";

  try {
    const captured = restore.capture();
    const layout = new Layout();
    layout.print("\n");
    output = captured.output();
  } finally {
    restore();
  }

  assert.equal(/ {80}\r\n/.test(output), false);
  assert.match(output, / {79}\r\n/);
});

test("flashInfo parks cursor back in the input area after expiry", () => {
  const restore = captureStdout();
  const originalSetTimeout = global.setTimeout;
  let output = "";

  global.setTimeout = ((fn: () => void) => {
    fn();
    return 0 as unknown as ReturnType<typeof setTimeout>;
  }) as typeof setTimeout;

  try {
    const captured = restore.capture();
    const layout = new Layout();
    layout.drawInputWithPrefix("› ", "");
    layout.flashInfo("hello");
    output = captured.output();
  } finally {
    global.setTimeout = originalSetTimeout;
    restore();
  }

  assert.ok(output.endsWith("\x1b[19;3H"));
});

function captureStdout() {
  const originalWrite = process.stdout.write.bind(process.stdout);
  const originalColumns = Object.getOwnPropertyDescriptor(process.stdout, "columns");
  const originalRows = Object.getOwnPropertyDescriptor(process.stdout, "rows");
  let output = "";

  Object.defineProperty(process.stdout, "columns", { value: 80, configurable: true });
  Object.defineProperty(process.stdout, "rows", { value: 24, configurable: true });

  const restore = () => {
    process.stdout.write = originalWrite;
    if (originalColumns) Object.defineProperty(process.stdout, "columns", originalColumns);
    if (originalRows) Object.defineProperty(process.stdout, "rows", originalRows);
  };

  restore.capture = () => {
    process.stdout.write = ((chunk: string | Uint8Array) => {
      output += String(chunk);
      return true;
    }) as typeof process.stdout.write;
    return { output: () => output };
  };

  return restore;
}
