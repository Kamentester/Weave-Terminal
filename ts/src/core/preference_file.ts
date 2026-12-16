/**
 * preferences.md — the canonical file for user preferences.
 *
 * The user writes and reads this file; user-profile.json is a derived
 * runtime cache, rebuilt from the file at maintenance and after every
 * write. The file obeys the memory discipline: topical paragraphs under
 * a word cap, inside the 5KB file bound.
 *
 * Relatedness is never classified — it is clustered. Entries land in the
 * paragraph they overlap most (deterministic HAC over stemmed terms); a
 * paragraph over its word cap must be compressed; a file over 5KB sheds
 * its oldest paragraph to the archive before anything is compressed.
 * Compression drafts come from the model and are gated: the model proposes,
 * the user approves, nothing rewrites itself silently.
 */

import { existsSync, mkdirSync, readFileSync, appendFileSync, writeFileSync } from "fs";
import { join, dirname } from "path";
import { readMemory, writeMemory, type MemoryFrontmatter } from "./memory.js";
import { loadUserProfile, saveUserProfile } from "./user_profile.js";
import { porterStem } from "./recall.js";
import type { Message, Provider, StreamEvent } from "./types.js";

const PREF_PATH = "user/preferences.md";
const ARCHIVE_REL = ".weave/preferences-archive.md";
const PROPOSALS_REL = ".weave/preference-proposals.json";

export const WORD_CAP = 50;
const PLACEMENT_OVERLAP = 0.3;
const MAX_COMPRESSIONS_PER_CYCLE = 2;

/**
 * Distill one captured summary into a file entry: drop the signal prefix
 * and trailing full stop, keep the operator's own words otherwise.
 */
export function distillPreference(summary: string): string {
  return summary.trim()
    .replace(/^user (preference|correction):\s*/i, "")
    .replace(/\.+$/, "");
}
const STOP_WORDS = new Set([
  "the", "a", "an", "and", "or", "but", "for", "with", "about", "from", "into",
  "to", "of", "it", "its", "this", "that", "these", "those", "i", "you", "he",
  "she", "we", "they", "them", "his", "her", "their", "our", "your", "my", "me",
  "him", "us", "user", "preference", "correction", "always", "never", "is",
  "are", "was", "were", "be", "been", "have", "has", "had", "do", "does", "did",
  "would", "could", "shall", "may", "might", "must", "use", "using",
]);

export interface PreferenceFile {
  /** Paragraphs, each a list of entries; related entries cohabit. */
  paragraphs: string[][];
}

export interface PreferenceProposal {
  id: string;
  kind: "compress-paragraph" | "compress-file";
  /** The paragraphs (as bullet lists) the draft replaces. */
  targets: string[][];
  draft: string;
  created_at: string;
  requiresApproval: true;
}

export interface BudgetReport {
  archived: number;
  proposals: number;
  error?: string;
}

function terms(text: string): Set<string> {
  return new Set(
    text.toLowerCase().split(/[^a-z0-9_]+/)
      .filter((t) => t.length > 3 && !STOP_WORDS.has(t))
      .map((t) => porterStem(t)),
  );
}

function render(paragraphs: string[][]): string {
  return paragraphs
    .map((p) => p.map((e) => `- ${e}`).join("\n"))
    .join("\n\n");
}

export function readPreferenceFile(cwd: string): PreferenceFile {
  const file = readMemory(cwd, PREF_PATH);
  if (!file) return { paragraphs: [] };
  const paragraphs: string[][] = [];
  for (const block of file.body.split(/\n{2,}/)) {
    const lines = block.split("\n").map((l) => l.trim()).filter(Boolean);
    const bullets = lines.filter((l) => l.startsWith("- ")).map((l) => l.slice(2).trim());
    const rest = lines.filter((l) => !l.startsWith("- ") && !l.startsWith("#"));
    const entries = [...bullets, ...(rest.length > 0 ? [rest.join(" ")] : [])];
    if (entries.length > 0) paragraphs.push(entries);
  }
  return { paragraphs };
}

function frontmatter(): MemoryFrontmatter {
  const today = new Date().toISOString().slice(0, 10);
  return {
    type: "memory", domain: "user", branch: "preferences",
    created: today, updated: today, status: "active", confidence: "medium",
  };
}

/**
 * Write the file, shedding the oldest paragraph to the archive whenever the
 * 5KB bound would be exceeded. Archive-first: budget pressure releases
 * staleness before it compresses meaning.
 */
export function writePreferenceFile(cwd: string, paragraphs: string[][]): { archived: number } {
  let archived = 0;
  let current = paragraphs;
  while (current.length > 0) {
    try {
      writeMemory(cwd, PREF_PATH, frontmatter(), render(current));
      return { archived };
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (!msg.includes("exceeds")) throw err;
      const oldest = current[0];
      mkdirSync(dirname(join(cwd, ARCHIVE_REL)), { recursive: true });
      appendFileSync(join(cwd, ARCHIVE_REL), `\n${render([oldest])}\n`, "utf-8");
      current = current.slice(1);
      archived += 1;
    }
  }
  return { archived };
}

function chooseParagraph(paragraphs: string[][], entry: string): number {
  const eTerms = terms(entry);
  let best = -1;
  let bestScore = PLACEMENT_OVERLAP;
  for (let i = 0; i < paragraphs.length; i++) {
    const pTerms = new Set<string>(paragraphs[i].flatMap((e) => [...terms(e)]));
    if (!pTerms.size || !eTerms.size) continue;
    const hits = [...eTerms].filter((t) => pTerms.has(t)).length;
    const score = hits / eTerms.size;
    if (score > bestScore) { bestScore = score; best = i; }
  }
  return best;
}

/**
 * Rebuild the derived runtime cache from the canonical file, migrating any
 * legacy JSON entries into the file first so nothing the user already had
 * is dropped. The JSON is a cache: this function is the only writer of it.
 */
export function syncProfileFromPreferences(cwd: string): number {
  const profile = loadUserProfile();
  if (!profile) return 0;

  const file = readPreferenceFile(cwd);
  const fileEntries = new Set(file.paragraphs.flat().map(distillPreference));

  let migrated = false;
  for (const raw of profile.preferences) {
    const distilled = distillPreference(raw);
    if (!distilled || fileEntries.has(distilled)) continue;
    const idx = chooseParagraph(file.paragraphs, distilled);
    if (idx < 0) file.paragraphs.push([distilled]);
    else file.paragraphs[idx].push(distilled);
    fileEntries.add(distilled);
    migrated = true;
  }
  if (migrated) writePreferenceFile(cwd, file.paragraphs);

  const flat = readPreferenceFile(cwd).paragraphs.flat();
  if (flat.join("\n") === profile.preferences.join("\n")) return flat.length;
  profile.preferences = flat;
  profile.updated_at = new Date().toISOString();
  saveUserProfile(profile);
  return flat.length;
}

/**
 * Place one distilled entry: join the paragraph it overlaps most, or open a
 * new one. Deterministic average-linkage placement — no classification.
 * Duplicate entries are rejected outright.
 */
export function placePreferenceEntry(cwd: string, entry: string): { paragraphIndex: number; duplicate: boolean; archived: number } {
  const file = readPreferenceFile(cwd);

  for (const p of file.paragraphs) {
    if (p.includes(entry)) return { paragraphIndex: file.paragraphs.indexOf(p), duplicate: true, archived: 0 };
  }

  const best = chooseParagraph(file.paragraphs, entry);
  if (best < 0) file.paragraphs.push([entry]);
  else file.paragraphs[best].push(entry);
  const { archived } = writePreferenceFile(cwd, file.paragraphs);
  syncProfileFromPreferences(cwd);
  return { paragraphIndex: best < 0 ? file.paragraphs.length - 1 : best, duplicate: false, archived };
}

/**
 * Read-back verification: does the canonical file actually contain this
 * entry? Promotion claims are only counted when this returns true — a
 * claim without a verified write is a verification failure, not a promotion.
 */
export function entryExistsInPreferences(cwd: string, entry: string): boolean {
  return readPreferenceFile(cwd).paragraphs.flat().includes(entry);
}

/**
 * Stemmed content terms — the shared primitive for placement and theme
 * clustering. Exported so promotion-time recurrence clustering reuses the
 * exact same relatedness measure as paragraph placement.
 */
export function preferenceTerms(text: string): Set<string> {
  return terms(text);
}

export const THEME_OVERLAP = PLACEMENT_OVERLAP;

export function getPreferenceProposals(cwd: string): PreferenceProposal[] {
  const path = join(cwd, PROPOSALS_REL);
  if (!existsSync(path)) return [];
  try {
    const parsed = JSON.parse(readFileSync(path, "utf-8"));
    return Array.isArray(parsed) ? (parsed as PreferenceProposal[]) : [];
  } catch { return []; }
}

function saveProposals(cwd: string, proposals: PreferenceProposal[]): void {
  writeFileSync(join(cwd, PROPOSALS_REL), JSON.stringify(proposals, null, 2), "utf-8");
}

function wordCount(text: string): number {
  return text.split(/\s+/).filter(Boolean).length;
}

const COMPRESSION_GRAMMAR =
  "Return only one strict JSON object: {compressed:string}. Compress the related " +
  "user-preference statements into one statement of at most __CAP__ words, keeping every " +
  "distinct directive. Where statements conflict, the most recently listed wins. " +
  "Plain prose, no markdown.";

async function collectModelText(provider: Provider, messages: Message[], model: string): Promise<string> {
  let text = "";
  for await (const event of provider.stream_completion({ messages, tools: [], model, thinking: "off" })) {
    const e = event as StreamEvent;
    if (e.type === "error") throw new Error(`preference-provider-error: ${e.error ?? "unknown"}`);
    if (e.type === "tool_call_start" || e.type === "tool_call_delta" || e.type === "tool_call_end") {
      throw new Error("preference-tool-event");
    }
    if (e.type === "text") {
      text += e.content ?? "";
      if (Buffer.byteLength(text, "utf-8") > 64 * 1024) throw new Error("preference-output-too-large");
    }
  }
  return text;
}

function parseCompressed(text: string): string | null {
  try {
    const parsed = JSON.parse(text.trim()) as { compressed?: unknown };
    return typeof parsed.compressed === "string" && parsed.compressed.trim() ? parsed.compressed.trim() : null;
  } catch {
    return null;
  }
}

/**
 * Budget maintenance: paragraphs over the word cap get gated compression
 * proposals drafted by the model. Fail-closed — provider errors and malformed
 * output leave the file untouched.
 */
export async function maintainPreferenceBudget(cwd: string, provider: Provider, model: string): Promise<BudgetReport> {
  const report: BudgetReport = { archived: 0, proposals: 0 };
  const file = readPreferenceFile(cwd);
  if (file.paragraphs.length === 0) return report;

  const oversized = file.paragraphs.filter((p) => wordCount(p.join(" ")) > WORD_CAP);
  if (oversized.length === 0) return report;

  const proposals = getPreferenceProposals(cwd);
  const pendingTargets = new Set(proposals.map((p) => JSON.stringify(p.targets)));

  for (const paragraph of oversized.slice(0, MAX_COMPRESSIONS_PER_CYCLE)) {
    if (pendingTargets.has(JSON.stringify([paragraph]))) continue;
    const cap = Math.max(10, Math.floor(WORD_CAP / 2));
    let draft: string | null = null;
    try {
      const text = await collectModelText(provider, [
        { role: "system", content: COMPRESSION_GRAMMAR.replace("__CAP__", String(cap)) },
        { role: "user", content: paragraph.map((e) => `- ${e}`).join("\n") },
      ], model);
      draft = parseCompressed(text);
    } catch (err) {
      report.error = err instanceof Error ? err.message : String(err);
      continue;
    }
    if (!draft) { report.error = report.error ?? "malformed-model-output"; continue; }
    if (wordCount(draft) > WORD_CAP) { report.error = "draft-exceeds-cap"; continue; }

    proposals.push({
      id: `pref-${Date.now().toString(36)}-${proposals.length}`,
      kind: "compress-paragraph",
      targets: [paragraph],
      draft,
      created_at: new Date().toISOString(),
      requiresApproval: true,
    });
    report.proposals += 1;
  }

  if (report.proposals > 0) saveProposals(cwd, proposals);
  return report;
}

/**
 * Apply or reject a gated compression proposal. Approval replaces the
 * covered paragraphs with the single distilled draft; rejection leaves the
 * file exactly as it was. Either way the question is closed and the runtime
 * cache re-synced.
 */
export function applyPreferenceProposal(cwd: string, id: string, approved: boolean): void {
  const proposals = getPreferenceProposals(cwd);
  const idx = proposals.findIndex((p) => p.id === id);
  if (idx < 0) return;
  const proposal = proposals[idx];

  if (approved) {
    const file = readPreferenceFile(cwd);
    const targetKeys = new Set(proposal.targets.map((t) => JSON.stringify(t)));
    const kept = file.paragraphs.filter((p) => !targetKeys.has(JSON.stringify(p)));
    kept.push([proposal.draft]);
    writePreferenceFile(cwd, kept);
    syncProfileFromPreferences(cwd);
  }

  proposals.splice(idx, 1);
  saveProposals(cwd, proposals);
}
