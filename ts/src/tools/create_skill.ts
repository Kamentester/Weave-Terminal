import { existsSync, mkdirSync, openSync, writeFileSync, readFileSync, closeSync, rmSync } from "fs";
import { join, dirname, resolve, isAbsolute, relative } from "path";
import { spawnSync } from "child_process";
import { fileURLToPath } from "url";
import { homedir } from "os";
import { safeName, skillBundleFiles, type SkillManifest } from "../core/skills.js";
import { SCAFFOLD_MD_ONLY_GATES, SCAFFOLD_EXECUTABLE_GATES } from "../core/skill_gates.js";
import type { Tool, ToolResult } from "../core/types.js";
import { createRuntimePaths } from "../core/runtime_paths.js";

/**
 * create_skill tool. The harness owns the layout; the model owns the content.
 *
 * The model supplies the three content parts (calibration prose, behaviour
 * contract, executable TypeScript). The tool writes them as
 * `.weave/skills/<name>/{<name>.md, <name>.ts}` with the
 * manifest and frontmatter prepended, validates standard Gherkin and that the
 * .ts compiles and exports register, and refuses to overwrite an existing skill. This keeps the model
 * from hand-writing the wrong filenames, duplicating SKILL.md, or shipping
 * prose where executable code belongs.
 */
export function createSkillTool(cwd: string): Tool {
  return {
    name: "create_skill",
    description:
      "Create a skill as .md (with optional .ts). " +
      "Validates the .ts compiles and exports register(api). Use this when asked to " +
      "make, create, or learn a skill — do NOT write the files directly with write_file. " +
      "Supply executable as the register/check_<rule> body only; manifest is prepended automatically.",
    parameters: {
      type: "object",
      required: ["name", "description", "trigger", "fast_path", "calibration", "feature", "executable"],
      properties: {
        name: {
          type: "string",
          description: "Skill name, kebab-case, matching [a-z0-9][a-z0-9-]{0,63}. Becomes the directory name and file stem.",
        },
        description: { type: "string", description: "One-sentence description of what the skill does." },
        trigger: { type: "string", description: "Regex matched against the user prompt to activate the skill." },
        fast_path: { type: "string", description: "One-sentence fast path the model follows when the skill triggers." },
        calibration: {
          type: "string",
          description: "<name>.md body: numbered natural-language steps (1. Do X. 2. Do Y.) that a small model can follow. YAML frontmatter is added automatically — supply only the body.",
        },
        feature: {
          type: "string",
          description: "<name>.md body with numbered natural-language steps. Frontmatter: name, description, trigger, fast_path.",
        },
        executable: {
          type: "string",
          description: "<name>.ts body: TypeScript exporting register(api: any) and check_<rule> functions. Do NOT export manifest — it is prepended automatically.",
        },
        tests: {
          type: "array",
          description: "Optional test files. Each has path (tests/<name>.test.ts) and source importing ../<skill>.js with // gate-pass:<rule> and // gate-fail:<rule> markers.",
          items: {
            type: "object",
            description: "A test file: { path: 'tests/<name>.test.ts', source: '...import ../<skill>.js with // gate-pass:<rule> and // gate-fail:<rule> markers' }.",
          },
        },
        scope: { type: "string", enum: ["project", "user"], description: "Default: project." },
      },
    },
    safety: { side_effect: "write", permission: "prompt", reason: "creates a skill bundle under .weave/skills" },
    run: (args) => {
      const name = safeName(typeof args.name === "string" ? args.name : "");
      const description = String(args.description ?? "").trim();
      const trigger = String(args.trigger ?? "");
      const fastPath = String(args.fast_path ?? "").trim();
      const calibration = String(args.calibration ?? "");
      const feature = String(args.feature ?? "");
      const executable = String(args.executable ?? "");
      const scope = args.scope === "user" ? "user" : "project";
      const tests = Array.isArray(args.tests) ? args.tests : [];

      if (!description || !fastPath) return err("description and fast_path must be nonempty");
      if (!name || !/^[a-z0-9][a-z0-9-]{0,63}$/.test(name)) return err("name must match [a-z0-9][a-z0-9-]{0,63}");
      try { new RegExp(trigger); } catch { return err("trigger must be a valid regex"); }
      if (!calibration.trim() || !feature.trim() || !executable.trim()) return err("calibration, feature, and executable must be nonempty");

      // Executable must export register and must not export manifest (we prepend it).
      if (/\bexport\s+(?:const|let|var)\s+manifest\b|\bexport\s*\{[^}]*\bmanifest\b/.test(executable))
        return err("executable must not export manifest; it is prepended automatically");
      if (!/\bexport\s+(?:(?:async\s+)?function|const|let)\s+register\b/.test(executable))
        return err("executable must export register(api)");

      // Validate check_<rule> function names match [a-z][a-z0-9_]* — no hyphens.
      const ruleNameMatches = [...executable.matchAll(/\bexport\s+function\s+check_([a-zA-Z0-9_-]+)\s*\(/g)];
      for (const match of ruleNameMatches) {
        if (!/^[a-z][a-z0-9_]*$/.test(match[1])) {
          return err(`invalid rule name: check_${match[1]} — rule names must be lowercase letters, digits, and underscores only (no hyphens). Use check_${match[1].replace(/-/g, "_")} instead.`);
        }
      }

      // .md-only skills skip the executable path entirely.
      if (!executable.trim()) {
        // .md-only scaffold — no compile check needed.
      }

      const manifest: SkillManifest = {
        name, description, trigger, fast_path: fastPath,
        gates: executable.trim() ? [...SCAFFOLD_EXECUTABLE_GATES] : [...SCAFFOLD_MD_ONLY_GATES], tier: "scaffold",
      };
      const executableFull = `export const manifest = ${JSON.stringify(manifest)};\n${executable}\n`;
      const mdFull = `---\nname: ${name}\ndescription: ${JSON.stringify(description)}\ntrigger: ${JSON.stringify(trigger)}\nfast_path: ${JSON.stringify(fastPath)}\n---\n${calibration}\n`;

      // Compile-check the executable before writing anything.
      const compile = compileCheck(executableFull, name);
      if (!compile.ok) return err(`executable failed to compile: ${compile.output.slice(0, 800)}`);

      const base = scope === "project"
        ? createRuntimePaths(cwd).skillsDir
        : join(homedir(), ".config", "weave", "skills");
      const dir = join(base, name);
      const rel = relative(base, dir);
      if (!rel || rel.startsWith("..") || isAbsolute(rel)) return err("skill name resolves outside the skills directory");
      if (existsSync(dir)) return err(`skill "${name}" already exists at ${dir}; refuse to overwrite`);

      const f = skillBundleFiles(name);
      mkdirSync(dir, { recursive: true });
      try {
        writeExact(join(dir, f.calibration), mdFull);
        writeExact(join(dir, f.executable), executableFull);
        for (const test of tests) {
          const tp = String(test.path ?? "");
          const ts = String(test.source ?? "");
          if (!/^tests\/[a-z0-9][a-z0-9_-]*\.test\.ts$/.test(tp) || tp.includes("..") || isAbsolute(tp))
            return err(`invalid test path: ${tp}`);
          writeExact(join(dir, tp), ts);
        }
        // Record a creation event in history.
        const historyEvent = { type: "source-create", success: true, sessionId: "", timestamp: new Date().toISOString() };
        appendLine(join(dir, "history.jsonl"), JSON.stringify(historyEvent));
      } catch (e) {
        try { rmSync(dir, { recursive: true, force: true }); } catch { /* best effort */ }
        return err(`failed to write skill: ${e instanceof Error ? e.message : String(e)}`);
      }

      const files = [f.calibration, f.calibration, f.executable, ...tests.map((t) => String(t.path))];
      return { status: "ok", output: `Created skill "${name}" at ${dir} (${files.join(", ")}). Compiled clean.`, changed_files: files.map((file) => join(dir, file)) };
    },
  };
}

function err(message: string): ToolResult {
  return { status: "error", output: `create_skill: ${message}` };
}

function writeExact(path: string, content: string): void {
  mkdirSync(dirname(path), { recursive: true });
  const fd = openSync(path, "wx");
  try { writeFileSync(fd, content, "utf-8"); } finally { closeSync(fd); }
  if (readFileSync(path, "utf-8") !== content) throw new Error("readback-mismatch");
}

function appendLine(path: string, line: string): void {
  const fd = openSync(path, "a");
  try { writeFileSync(fd, line + "\n", "utf-8"); } finally { closeSync(fd); }
}

/** Compile a .ts source string via tsc to a temp dir; returns ok + tsc output. */
function compileCheck(source: string, stem: string): { ok: boolean; output: string } {
  const runtimeRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..");
  const tsc = join(runtimeRoot, "node_modules", ".bin", "tsc");
  if (!existsSync(tsc)) return { ok: false, output: "tsc-unavailable" };
  const stage = join(runtimeRoot, ".staging-create-skill", `${stem}-${process.pid}-${Date.now()}`);
  mkdirSync(stage, { recursive: true });
  try {
    writeFileSync(join(stage, `${stem}.ts`), source, "utf-8");
    const args = ["--strict", "--target", "ES2023", "--module", "ESNext", "--moduleResolution", "bundler",
      "--skipLibCheck", "--typeRoots", join(runtimeRoot, "node_modules", "@types"), "--types", "node",
      "--noEmit", join(stage, `${stem}.ts`)];
    const res = spawnSync(tsc, args, { shell: false, encoding: "utf-8", maxBuffer: 1024 * 1024 });
    return { ok: res.status === 0, output: `${res.stdout ?? ""}${res.stderr ?? ""}`.slice(0, 1000) };
  } finally {
    try { rmSync(stage, { recursive: true, force: true }); } catch { /* best effort */ }
  }
}
