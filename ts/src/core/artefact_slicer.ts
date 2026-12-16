import { createHash } from "node:crypto";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { extname, relative, resolve } from "node:path";

export type ArtefactKind = "folder" | "file" | "markdown-section" | "paragraph" | "json-entry" | "csv-row";

export interface ArtefactRelation { type: "contains" | "previous" | "next"; target: string }
export interface ArtefactLocator { type: "path" | "heading" | "paragraph" | "json-pointer" | "csv-row"; value: string }
export interface ArtefactUnit {
  id: string;
  source: string;
  kind: ArtefactKind;
  locator: ArtefactLocator;
  content: string;
  parent?: string;
  relations: ArtefactRelation[];
  hash: string;
}
export interface ArtefactMap { source: string; kind: "file" | "folder"; units: ArtefactUnit[] }
export interface SliceOptions { maxChars?: number; maxFiles?: number; includeHidden?: boolean }
export interface ArtefactSelection { status: "selected" | "ambiguous" | "empty"; unit?: ArtefactUnit; candidates: ArtefactUnit[] }

const DEFAULT_MAX_CHARS = 4000;
const DEFAULT_MAX_FILES = 500;
const digest = (value: string): string => createHash("sha256").update(value).digest("hex").slice(0, 16);
const unitId = (source: string, locator: ArtefactLocator): string => digest(`${resolve(source)}\0${locator.type}\0${locator.value}`);

function makeUnit(source: string, kind: ArtefactKind, locator: ArtefactLocator, content: string, parent?: string): ArtefactUnit {
  return { id: unitId(source, locator), source: resolve(source), kind, locator, content, parent, relations: [], hash: digest(content) };
}

function linkSiblings(units: ArtefactUnit[]): ArtefactUnit[] {
  for (let i = 0; i < units.length; i += 1) {
    if (i > 0) units[i].relations.push({ type: "previous", target: units[i - 1].id });
    if (i + 1 < units.length) units[i].relations.push({ type: "next", target: units[i + 1].id });
  }
  return units;
}

function splitBounded(text: string, maxChars: number): string[] {
  const chunks: string[] = [];
  let rest = text.trim();
  while (rest) {
    if (rest.length <= maxChars) { chunks.push(rest); break; }
    const window = rest.slice(0, maxChars + 1);
    const boundaries = [/\n\s*\n/g, /\n/g, /[.!?]\s+/g, /\s+/g];
    let cut = -1;
    for (const pattern of boundaries) {
      for (const match of window.matchAll(pattern)) {
        const end = (match.index ?? 0) + match[0].length;
        if (end <= maxChars) cut = Math.max(cut, end);
      }
      if (cut > 0) break;
    }
    if (cut < 1) {
      const nextSpace = rest.slice(maxChars).search(/\s/);
      cut = nextSpace < 0 ? rest.length : maxChars + nextSpace;
    }
    chunks.push(rest.slice(0, cut).trim());
    rest = rest.slice(cut).trim();
  }
  return chunks.filter(Boolean);
}

function sliceMarkdown(source: string, text: string, maxChars: number): ArtefactUnit[] {
  const starts = [...text.matchAll(/^#{1,6}\s+(.+)$/gm)];
  if (!starts.length) return sliceText(source, text, maxChars);
  const units: ArtefactUnit[] = [];
  if ((starts[0].index ?? 0) > 0) {
    splitBounded(text.slice(0, starts[0].index), maxChars).forEach((content, i) =>
      units.push(makeUnit(source, "markdown-section", { type: "heading", value: `preamble:${i + 1}` }, content)));
  }
  starts.forEach((match, index) => {
    const heading = match[1].trim();
    const start = match.index ?? 0;
    const end = index + 1 < starts.length ? starts[index + 1].index ?? text.length : text.length;
    splitBounded(text.slice(start, end), maxChars).forEach((content, part) =>
      units.push(makeUnit(source, "markdown-section", { type: "heading", value: JSON.stringify([heading, index + 1, part + 1]) }, content)));
  });
  return units;
}

function sliceJson(source: string, text: string, maxChars: number): ArtefactUnit[] {
  const value: unknown = JSON.parse(text);
  const entries: Array<[string, unknown]> = Array.isArray(value)
    ? value.map((item, index) => [`/${index}`, item])
    : value && typeof value === "object"
      ? Object.entries(value as Record<string, unknown>).map(([key, item]) => [`/${key.replace(/~/g, "~0").replace(/\//g, "~1")}`, item])
      : [["/", value]];
  const units: ArtefactUnit[] = [];
  for (const [pointer, item] of entries) {
    const rendered = JSON.stringify(item, null, 2);
    splitBounded(rendered, maxChars).forEach((content, part) =>
      units.push(makeUnit(source, "json-entry", { type: "json-pointer", value: `${pointer}#${part + 1}` }, content)));
  }
  return units;
}

function sliceCsv(source: string, text: string, maxChars: number): ArtefactUnit[] {
  const rows: string[] = [];
  let start = 0;
  let quoted = false;
  for (let i = 0; i < text.length; i += 1) {
    if (text[i] === '"') {
      if (quoted && text[i + 1] === '"') i += 1;
      else quoted = !quoted;
    } else if (text[i] === "\n" && !quoted) {
      rows.push(text.slice(start, i).replace(/\r$/, ""));
      start = i + 1;
    }
  }
  if (start < text.length) rows.push(text.slice(start).replace(/\r$/, ""));
  const units: ArtefactUnit[] = [];
  rows.filter((row) => row.length > 0).forEach((row, index) => {
    splitBounded(row, maxChars).forEach((content, part) =>
      units.push(makeUnit(source, "csv-row", { type: "csv-row", value: `${index + 1}:${part + 1}` }, content)));
  });
  return units;
}

function sliceText(source: string, text: string, maxChars: number): ArtefactUnit[] {
  return splitBounded(text, maxChars).map((content, index) =>
    makeUnit(source, "paragraph", { type: "paragraph", value: String(index + 1) }, content));
}

function sliceFolder(source: string, options: Required<SliceOptions>): ArtefactMap {
  const root = resolve(source);
  const rootUnit = makeUnit(root, "folder", { type: "path", value: "." }, "folder: .");
  const units = [rootUnit];
  let files = 0;
  const visit = (directory: string, parent: ArtefactUnit): void => {
    const entries = readdirSync(directory, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));
    const children: ArtefactUnit[] = [];
    for (const entry of entries) {
      if ((!options.includeHidden && entry.name.startsWith(".")) || entry.isSymbolicLink()) continue;
      const path = resolve(directory, entry.name);
      const locator: ArtefactLocator = { type: "path", value: relative(root, path) };
      if (entry.isDirectory()) {
        const unit = makeUnit(root, "folder", locator, `folder: ${locator.value}`, parent.id);
        parent.relations.push({ type: "contains", target: unit.id });
        units.push(unit);
        children.push(unit);
        visit(path, unit);
      } else if (entry.isFile() && files < options.maxFiles) {
        files += 1;
        const unit = makeUnit(root, "file", locator, `file: ${locator.value}`, parent.id);
        parent.relations.push({ type: "contains", target: unit.id });
        units.push(unit);
        children.push(unit);
      }
      if (files >= options.maxFiles) break;
    }
    linkSiblings(children);
  };
  visit(root, rootUnit);
  return { source: root, kind: "folder", units };
}

export function selectArtefactUnit(source: string, task: string, options: SliceOptions = {}): ArtefactSelection {
  const map = sliceArtefact(source, options);
  let candidates: ArtefactUnit[] = [];
  if (map.kind === "file") {
    candidates = map.units;
  } else {
    const supported = new Set([".txt", ".md", ".mdx", ".json", ".csv"]);
    for (const file of map.units.filter((unit) => unit.kind === "file")) {
      const path = resolve(map.source, file.locator.value);
      if (!supported.has(extname(path).toLowerCase())) continue;
      try {
        candidates.push(...sliceArtefact(path, options).units);
      } catch (error) {
        if (error instanceof TypeError || error instanceof ReferenceError) throw error;
        // Invalid or unreadable artefacts are not candidates.
      }
    }
  }
  if (!candidates.length) return { status: "empty", candidates: [] };
  const terms = new Set((task.toLowerCase().match(/[a-z0-9]+/g) ?? []).filter((term) => term.length >= 3));
  const tokens = (value: string): string[] => value.toLowerCase().match(/[a-z0-9]+/g) ?? [];
  const ranked = candidates.map((unit, index) => {
    const locatorScore = tokens(unit.locator.value).filter((term) => terms.has(term)).length * 3;
    const contentScore = tokens(unit.content).filter((term) => terms.has(term)).length;
    return { unit, score: locatorScore + contentScore, index };
  }).sort((a, b) => b.score - a.score || a.unit.source.localeCompare(b.unit.source)
    || a.unit.locator.value.localeCompare(b.unit.locator.value) || a.unit.id.localeCompare(b.unit.id) || a.index - b.index);
  if (ranked.length === 1 || (ranked[0].score > 0 && ranked[0].score > ranked[1].score)) {
    return { status: "selected", candidates: [ranked[0].unit], unit: ranked[0].unit };
  }
  return { status: "ambiguous", candidates: ranked.slice(0, 5).map((entry) => entry.unit) };
}

export function sliceArtefact(source: string, options: SliceOptions = {}): ArtefactMap {
  const absolute = resolve(source);
  const settings: Required<SliceOptions> = {
    maxChars: Math.max(128, options.maxChars ?? DEFAULT_MAX_CHARS),
    maxFiles: Math.max(1, options.maxFiles ?? DEFAULT_MAX_FILES),
    includeHidden: options.includeHidden ?? false,
  };
  const stat = statSync(absolute);
  if (stat.isDirectory()) return sliceFolder(absolute, settings);
  const text = readFileSync(absolute, "utf8");
  const ext = extname(absolute).toLowerCase();
  const units = ext === ".md" || ext === ".mdx" ? sliceMarkdown(absolute, text, settings.maxChars)
    : ext === ".json" ? sliceJson(absolute, text, settings.maxChars)
    : ext === ".csv" ? sliceCsv(absolute, text, settings.maxChars)
    : sliceText(absolute, text, settings.maxChars);
  return { source: absolute, kind: "file", units: linkSiblings(units) };
}
