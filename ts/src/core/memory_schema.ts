import { z } from "zod";

export const MemoryRecordSchema = z.object({
  schema_version: z.number().int().positive(),
  type: z.literal("memory"),
  domain: z.enum(["user", "doctrine", "failures", "knowledge", "projects", "sources"]),
  branch: z.string().min(1),
  status: z.enum(["active", "superseded"]),
  confidence: z.enum(["high", "medium", "low"]),
  created: z.string(),
  updated: z.string(),
});

export type ValidatedMemory = z.infer<typeof MemoryRecordSchema>;

export interface ValidationResult {
  ok: boolean;
  data?: ValidatedMemory;
  errors?: string[];
}

export function validateMemory(raw: Record<string, unknown>): ValidationResult {
  const input = {
    schema_version: 1,
    ...raw,
  };

  const result = MemoryRecordSchema.safeParse(input);
  if (result.success) {
    return { ok: true, data: result.data };
  }

  const errors = result.error.issues.map(
    (issue) => `${issue.path.join(".")}: ${issue.message}`
  );
  return { ok: false, errors };
}

export function validateMemoryFrontmatter(
  frontmatter: Record<string, unknown> | null
): ValidationResult {
  if (!frontmatter) {
    return { ok: false, errors: ["No frontmatter found"] };
  }
  return validateMemory(frontmatter);
}
