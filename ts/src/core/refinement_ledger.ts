import { randomUUID } from "crypto";
import { existsSync, mkdirSync, readFileSync, appendFileSync } from "fs";
import { dirname } from "path";
import { readMemory, writeMemory } from "./memory.js";
import { transitionBanner, type BannerEvent } from "./banners.js";
import { Mailbox } from "./mailbox.js";

export interface RefinementEdit { owner: string; before: string; after: string; }
export interface RefinementRecord { id: string; choice: string; edits: RefinementEdit[]; createdAt: string; rollbackOf?: string; }
export class RefinementLedger {
  constructor(private readonly path: string) { mkdirSync(dirname(path), { recursive: true }); }
  list(): RefinementRecord[] { if (!existsSync(this.path)) return []; return readFileSync(this.path, "utf8").split("\n").filter(Boolean).map((line) => JSON.parse(line)); }
  record(input: { owner: string; before: string; after: string; choice: string }): RefinementRecord {
    const record = this.append({ id: randomUUID(), choice: input.choice, edits: [{ owner: input.owner, before: input.before, after: input.after }], createdAt: new Date().toISOString() });
    this.notify(this.recordBanner(record));
    return record;
  }
  recordBanner(record: RefinementRecord): BannerEvent { return transitionBanner("refined", record.edits[0]?.owner ?? "unknown", record.choice, record.createdAt); }
  rollbackBanner(record: RefinementRecord): BannerEvent { return transitionBanner("rolled-back", record.edits[0]?.owner ?? "unknown", `rollback of ${record.rollbackOf ?? "unknown"}`, record.createdAt); }
  private notify(event: BannerEvent): void {
    new Mailbox(this.path.replace(/refinements\.jsonl$/, "mailbox.jsonl")).append({ kind: event.kind, title: event.title, body: event.detail, priority: event.priority, createdAt: event.at });
  }
  rollback(id: string, cwd?: string): RefinementRecord {
    const source = this.list().find((record) => record.id === id);
    if (!source) throw new Error(`Refinement not found: ${id}`);
    const inverse = source.edits.map((edit) => ({ owner: edit.owner, before: edit.after, after: edit.before }));
    if (cwd) for (const edit of inverse) {
      const prefix = ".weave/memory/";
      if (!edit.owner.startsWith(prefix)) continue;
      const target = edit.owner.slice(prefix.length);
      const memory = readMemory(cwd, target);
      if (memory) writeMemory(cwd, target, memory.frontmatter, edit.after);
    }
    const record = this.append({ id: randomUUID(), choice: "rollback", rollbackOf: id, createdAt: new Date().toISOString(), edits: inverse });
    this.notify(this.rollbackBanner(record));
    return record;
  }
  private append(record: RefinementRecord): RefinementRecord { appendFileSync(this.path, JSON.stringify(record) + "\n"); return record; }
}
