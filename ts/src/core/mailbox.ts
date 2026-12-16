import { existsSync, mkdirSync, readFileSync, appendFileSync, renameSync, writeFileSync } from "fs";
import { dirname } from "path";

export interface MailboxMessage { id: string; kind: string; title: string; body: string; priority: number; createdAt: string; deliveredAt?: string; }
export class Mailbox {
  constructor(private readonly path: string) { mkdirSync(dirname(path), { recursive: true }); }
  private read(): MailboxMessage[] { if (!existsSync(this.path)) return []; return readFileSync(this.path, "utf8").split("\n").filter(Boolean).map((line) => JSON.parse(line)); }
  append(message: Omit<MailboxMessage, "id">): MailboxMessage { const value = { ...message, id: `${Date.now()}-${Math.random().toString(36).slice(2)}` }; appendFileSync(this.path, JSON.stringify(value) + "\n"); return value; }
  drain(): MailboxMessage[] {
    const pending = this.read().filter((message) => !message.deliveredAt).sort((a, b) => b.priority - a.priority || a.createdAt.localeCompare(b.createdAt));
    if (!pending.length) return [];
    const delivered = new Set(pending.map((message) => message.id));
    const now = new Date().toISOString();
    const all = this.read().map((message) => delivered.has(message.id) ? { ...message, deliveredAt: now } : message);
    const tmp = `${this.path}.tmp`; writeFileSync(tmp, all.map((message) => JSON.stringify(message)).join("\n") + "\n"); renameSync(tmp, this.path);
    return pending.map((message) => ({ ...message, deliveredAt: now }));
  }
}
