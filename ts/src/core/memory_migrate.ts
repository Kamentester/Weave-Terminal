import { existsSync, readFileSync, writeFileSync, renameSync, unlinkSync } from "fs";
import { join } from "path";
import { type ValidatedMemory, validateMemory } from "./memory_schema.js";

/**
 * Memory migration — one-version-at-a-time transforms.
 *
 * Each migration step converts schema_version N to N+1.
 * Validates after every step. Missing steps throw.
 * Caller writes a temporary file and renames only after the full chain passes.
 * Original bytes are preserved on failure.
 */

// ── Types ────────────────────────────────────────────────────────────────────

export interface MemoryMigration {
  from: number;
  to: number;
  apply(input: ValidatedMemory): ValidatedMemory;
}

// ── Registry ─────────────────────────────────────────────────────────────────

const migrations: MemoryMigration[] = [];

/**
 * Register a migration step. Steps must be registered in order.
 * Each step converts from version N to N+1.
 */
export function registerMigration(migration: MemoryMigration): void {
  if (migration.to !== migration.from + 1) {
    throw new Error(
      `Migration must be from ${migration.from} to ${migration.from + 1}, got ${migration.from} to ${migration.to}`
    );
  }
  migrations.push(migration);
  migrations.sort((a, b) => a.from - b.from);
}

/**
 * Get the current schema version (highest registered migration target).
 */
export function currentSchemaVersion(): number {
  if (migrations.length === 0) return 1;
  return migrations[migrations.length - 1].to;
}

// ── Migration ────────────────────────────────────────────────────────────────

/**
 * Migrate a validated memory record to the target version.
 * Applies one step at a time, validates after each.
 * Throws on missing step or validation failure.
 */
export function migrateMemory(
  input: ValidatedMemory,
  target?: number
): ValidatedMemory {
  const targetVersion = target ?? currentSchemaVersion();
  let current = { ...input };

  while (current.schema_version < targetVersion) {
    const step = migrations.find((m) => m.from === current.schema_version);
    if (!step) {
      throw new Error(
        `No migration step from version ${current.schema_version} to ${current.schema_version + 1}`
      );
    }

    current = step.apply(current);

    // Validate after every step
    const validation = validateMemory(current as unknown as Record<string, unknown>);
    if (!validation.ok) {
      throw new Error(
        `Migration from ${step.from} to ${step.to} produced invalid state: ${validation.errors?.join(", ")}`
      );
    }
    current = validation.data!;
  }

  return current;
}

// ── Safe file migration ──────────────────────────────────────────────────────

export interface MigrationResult {
  ok: boolean;
  data?: ValidatedMemory;
  error?: string;
}

/**
 * Migrate a memory file on disk. Writes to a temporary file, then renames.
 * On failure, the original file is preserved unchanged.
 *
 * Flow:
 * 1. Read and parse the original file.
 * 2. Validate current frontmatter.
 * 3. Run migration chain to target version.
 * 4. Write to <path>.tmp.
 * 5. Rename <path>.tmp → <path>.
 * 6. On any failure: delete .tmp, preserve original.
 */
export function migrateMemoryFile(
  cwd: string,
  relPath: string,
  targetVersion?: number
): MigrationResult {
  const fullPath = join(cwd, relPath);
  if (!existsSync(fullPath)) {
    return { ok: false, error: `File not found: ${relPath}` };
  }

  const raw = readFileSync(fullPath, "utf-8");

  // Parse frontmatter
  const fmMatch = raw.match(/^---\n([\s\S]*?)\n---\n?([\s\S]*)$/);
  if (!fmMatch) {
    return { ok: false, error: `No frontmatter in ${relPath}` };
  }

  const fmLines = fmMatch[1].split("\n");
  const frontmatter: Record<string, unknown> = {};
  for (const line of fmLines) {
    const colonIdx = line.indexOf(":");
    if (colonIdx > 0) {
      const key = line.slice(0, colonIdx).trim();
      let value: unknown = line.slice(colonIdx + 1).trim();
      // Remove quotes
      if (typeof value === "string" && value.startsWith('"') && value.endsWith('"')) {
        value = value.slice(1, -1);
      }
      // Parse numbers
      if (typeof value === "string" && /^\d+$/.test(value)) {
        value = parseInt(value, 10);
      }
      frontmatter[key] = value;
    }
  }

  // Validate current state
  const currentValidation = validateMemory(frontmatter);
  if (!currentValidation.ok) {
    return {
      ok: false,
      error: `Invalid current state: ${currentValidation.errors?.join(", ")}`,
    };
  }

  // Check if migration is needed
  const target = targetVersion ?? currentSchemaVersion();
  if (currentValidation.data!.schema_version >= target) {
    return { ok: true, data: currentValidation.data! };
  }

  // Run migration
  let migrated: ValidatedMemory;
  try {
    migrated = migrateMemory(currentValidation.data!, target);
  } catch (err) {
    return { ok: false, error: (err as Error).message };
  }

  // Write to temporary file, then rename
  const tmpPath = fullPath + ".tmp";
  try {
    const body = fmMatch[2];
    const newFm = [
      "---",
      `schema_version: ${migrated.schema_version}`,
      `type: ${migrated.type}`,
      `domain: ${migrated.domain}`,
      `branch: ${migrated.branch}`,
      `created: ${migrated.created}`,
      `updated: ${migrated.updated}`,
      `status: ${migrated.status}`,
      `confidence: ${migrated.confidence}`,
      "---",
      "",
      body,
    ].join("\n");

    writeFileSync(tmpPath, newFm);
    renameSync(tmpPath, fullPath);
    return { ok: true, data: migrated };
  } catch (err) {
    // Clean up temp file on failure
    try {
      if (existsSync(tmpPath)) unlinkSync(tmpPath);
    } catch {
      // non-fatal
    }
    return { ok: false, error: `Write failed: ${(err as Error).message}` };
  }
}
