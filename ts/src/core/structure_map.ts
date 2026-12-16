/**
 * Structure map — builds .weave/maps/structure_index.json for the overlay
 * router's code-symbols domain. Regex-based symbol extraction for .ts/.py;
 * no tree-sitter, no dependencies, so it runs anywhere Node runs.
 *
 * The output schema matches build_tree_sitter_index.py in the Eigen harness:
 *   { "<rel/path>": { "path": rel, "exports": [{ name, kind, line_start, line_end }] } }
 *
 * Runs on scaffold and on demand; the overlay router invalidates its chunk
 * cache off the file's mtime, so freshness is automatic.
 */

import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from "fs";
import { join, relative } from "path";
import { createRuntimePaths } from "./runtime_paths.js";

const SCAN_DIRS = ["ts/src", "src", "lib", "py", "app", "packages"];
const SKIP_DIRS = new Set(["node_modules", "dist", ".git", ".weave", "test", "tests", "__pycache__", "build", "coverage"]);
const SKIP_FILE = /\.(test|spec)\.(ts|py)$/;

interface SymbolExport {
  name: string;
  kind: string;
  line_start: number;
  line_end: number;
}

interface StructureEntry {
  path: string;
  exports: SymbolExport[];
}

function collectFiles(root: string, dir: string, depth: number, out: string[]): void {
  if (depth > 5) return;
  let entries: string[];
  try {
    entries = readdirSync(dir);
  } catch {
    return;
  }
  for (const name of entries) {
    if (name.startsWith(".") || SKIP_DIRS.has(name)) continue;
    const full = join(dir, name);
    // cheap stat via readdirSync withFileTypes avoided; try read as dir
    try {
      if (readdirSync(full)) {
        collectFiles(root, full, depth + 1, out);
        continue;
      }
    } catch {
      // not a directory — a file
    }
    if ((/\.(ts|py)$/.test(name)) && !SKIP_FILE.test(name)) {
      out.push(full);
    }
  }
}

const TS_PATTERNS: Array<[RegExp, string]> = [
  [/^\s*export\s+(?:async\s+)?function\s+([A-Za-z_$][\w$]*)/, "function"],
  [/^\s*export\s+class\s+([A-Za-z_$][\w$]*)/, "class"],
  [/^\s*export\s+(?:const|let)\s+([A-Za-z_$][\w$]*)/, "const"],
  [/^\s*export\s+(?:interface|type)\s+([A-Za-z_$][\w$]*)/, "type"],
];

const PY_PATTERNS: Array<[RegExp, string]> = [
  [/^def\s+([A-Za-z_][\w]*)/, "function"],
  [/^class\s+([A-Za-z_][\w]*)/, "class"],
];

function extractExports(file: string): SymbolExport[] {
  const lines = readFileSync(file, "utf-8").split("\n");
  const isPy = file.endsWith(".py");
  const patterns = isPy ? PY_PATTERNS : TS_PATTERNS;
  const exports: SymbolExport[] = [];
  for (let i = 0; i < lines.length; i++) {
    for (const [re, kind] of patterns) {
      const m = lines[i].match(re);
      if (m) {
        // line_end approximated at next blank line or +30, whichever first
        let end = i + 1;
        for (let j = i + 1; j < Math.min(i + 30, lines.length); j++) {
          if (lines[j].trim() === "") { end = j; break; }
          end = j + 1;
        }
        exports.push({ name: m[1], kind, line_start: i + 1, line_end: end });
        break;
      }
    }
  }
  return exports;
}

export interface BuildResult {
  files: number;
  symbols: number;
  outPath: string;
}

/**
 * Rebuild the structure index when it is missing or stale — older than any
 * scanned source file. Best-effort by contract: a refresh failure must never
 * block session startup, so errors resolve to null.
 */
export function ensureStructureMapFresh(cwd: string): BuildResult | null {
  try {
    const files: string[] = [];
    for (const dir of SCAN_DIRS) {
      const full = join(cwd, dir);
      if (existsSync(full)) collectFiles(cwd, full, 0, files);
    }
    const outPath = join(createRuntimePaths(cwd).mapsDir, "structure_index.json");
    if (existsSync(outPath) && files.length > 0) {
      const indexMtime = statSync(outPath).mtimeMs;
      const newest = files.reduce((max, f) => Math.max(max, statSync(f).mtimeMs), 0);
      if (newest <= indexMtime) return null; // already fresh
    }
    return buildStructureMap(cwd);
  } catch {
    return null;
  }
}

export function buildStructureMap(cwd: string): BuildResult {
  const files: string[] = [];
  for (const dir of SCAN_DIRS) {
    const full = join(cwd, dir);
    if (existsSync(full)) collectFiles(cwd, full, 0, files);
  }

  const index: Record<string, StructureEntry> = {};
  let symbols = 0;
  for (const file of files) {
    let exports: SymbolExport[];
    try {
      exports = extractExports(file);
    } catch {
      continue;
    }
    if (!exports.length) continue;
    const rel = relative(cwd, file).split("\\").join("/");
    index[rel] = { path: rel, exports };
    symbols += exports.length;
  }

  const outDir = createRuntimePaths(cwd).mapsDir;
  mkdirSync(outDir, { recursive: true });
  const outPath = join(outDir, "structure_index.json");
  writeFileSync(outPath, JSON.stringify(index), "utf-8");
  return { files: files.length, symbols, outPath };
}
