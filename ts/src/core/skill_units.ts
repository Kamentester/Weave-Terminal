/**
 * Skill units — a skill body is a set of atomic procedural units:
 *
 *   when <condition>   — declarative: the state that makes this unit apply
 *   do <action>        — instructive: the single action to take
 *   in <context>       — purposive: where/why, the context that justifies it
 *   expect <outcome>   — the observable result that proves the unit worked
 *
 * The four-field shape makes skills structurally comparable: merge dedupes
 * on when-clauses, validation is deterministic (a step missing a field is
 * malformed, not stylistically weak), and execution failures point at one
 * unit. `expect` is descriptive, never executed — units are skills, not
 * tests.
 */

export interface SkillUnit {
  when: string;
  do: string;
  in: string;
  expect: string;
}

export interface ParsedSkillBody {
  /** Prose outside unit blocks, preserved verbatim (headings, intro). */
  prose: string[];
  units: SkillUnit[];
  /** Numbered steps or bullets that failed to parse as units. */
  malformed: string[];
}

const FIELD_RE = /^(when|do|in|expect)\s+(.+?)\s*$/;

/** Parse a skill body into prose lines, atomic units, and malformed steps. */
export function parseSkillBody(body: string): ParsedSkillBody {
  const prose: string[] = [];
  const units: SkillUnit[] = [];
  const malformed: string[] = [];

  let current: Partial<SkillUnit> | null = null;
  let stepBuffer: string[] = [];

  const flushUnit = () => {
    if (!current) return;
    if (current.when && current.do && current.in && current.expect) {
      units.push(current as SkillUnit);
    } else {
      const missing = (["when", "do", "in", "expect"] as const).filter((f) => !current![f]);
      malformed.push(`incomplete unit (missing: ${missing.join(", ")})`);
    }
    current = null;
  };

  for (const rawLine of body.split("\n")) {
    const line = rawLine.trim();
    const field = line.match(FIELD_RE);
    if (field) {
      if (stepBuffer.length) {
        malformed.push(stepBuffer.join(" "));
        stepBuffer = [];
      }
      const [, key, value] = field;
      if (key === "when") flushUnit();
      current = current ?? {};
      (current as Record<string, string>)[key] = value;
      continue;
    }
    flushUnit();
    if (/^\d+\.\s+\S/.test(line)) {
      stepBuffer.push(line);
    } else if (stepBuffer.length && line && !line.startsWith("#")) {
      stepBuffer.push(line);
    } else {
      if (stepBuffer.length) {
        malformed.push(stepBuffer.join(" "));
        stepBuffer = [];
      }
      if (line) prose.push(line);
    }
  }
  flushUnit();
  if (stepBuffer.length) malformed.push(stepBuffer.join(" "));

  return { prose, units, malformed };
}

/** Render units + prose back to a skill body. Deterministic, round-trips. */
export function renderSkillBody(prose: string[], units: SkillUnit[]): string {
  const parts: string[] = [];
  if (prose.length) parts.push(prose.join("\n"));
  for (const u of units) {
    parts.push(`when ${u.when}\ndo ${u.do}\nin ${u.in}\nexpect ${u.expect}`);
  }
  return parts.join("\n\n") + "\n";
}

/** Normalised when-clause — the merge key. */
export function unitKey(u: SkillUnit): string {
  return u.when.toLowerCase().replace(/[^a-z0-9 ]+/g, " ").replace(/\s+/g, " ").trim();
}
