/**
 * Native modifier-state helper, adopted from pi-tui (MIT).
 *
 * Terminals send plain CR for both Enter and Shift+Enter; Apple Terminal has
 * no escape sequence that distinguishes them. The only reliable signal is the
 * OS: poll the native modifier state (CGEventSourceFlagsState on darwin,
 * GetAsyncKeyState on win32) at the moment a CR arrives and rewrite it as
 * Shift+Enter when Shift is held.
 *
 * The helper loads dynamically and fails soft: any load failure, missing
 * prebuild, or unsupported platform yields an always-false predicate, and
 * input behaves exactly as before.
 */

import { createRequire } from "node:module";
import { existsSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

interface NativeModifiersHelper {
  isModifierPressed(name: string): boolean;
}

function isHelper(value: unknown): value is NativeModifiersHelper {
  return typeof value === "object" && value !== null && typeof (value as { isModifierPressed?: unknown }).isModifierPressed === "function";
}

function nativePath(): string | undefined {
  const here = dirname(fileURLToPath(import.meta.url));
  if (process.platform === "darwin" && (process.arch === "arm64" || process.arch === "x64")) {
    const rel = join("native", "darwin", "prebuilds", `darwin-${process.arch}`, "darwin-modifiers.node");
    // Compiled output lives in dist/ui/ while native/ stays at the package
    // root: src/ui/native_modifiers.ts → dist/ui/native_modifiers.js, and the
    // prebuild lives two levels up either way.
    for (const root of [join(here, "..", ".."), join(here, "..")]) {
      const candidate = join(root, rel);
      if (existsSync(candidate)) return candidate;
    }
    return join(here, "..", "..", rel);
  }
  return undefined;
}

let cached: NativeModifiersHelper | null | undefined;

function load(): NativeModifiersHelper | undefined {
  if (cached !== undefined) return cached ?? undefined;
  cached = null;
  const path = nativePath();
  if (!path || !existsSync(path)) return undefined;
  try {
    const candidate = createRequire(import.meta.url)(path);
    if (isHelper(candidate)) cached = candidate;
  } catch {
    cached = null;
  }
  return cached ?? undefined;
}

/** True while the named modifier is physically pressed; false when unsupported. */
export function isModifierPressed(name: string): boolean {
  try {
    return load()?.isModifierPressed(name) === true;
  } catch {
    return false;
  }
}
