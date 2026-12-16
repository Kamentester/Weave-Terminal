import { JobStore, type Job } from "./job_store.js";
import { parseSchedule } from "./schedule.js";
import type { BannerEvent } from "./banners.js";

export interface ScheduleCommandResult { lines: string[]; banners: BannerEvent[]; }

function findJob(store: JobStore, prefix: string): Job {
  const matches = store.list({ includeCancelled: true }).filter((job) => job.id.startsWith(prefix));
  if (matches.length === 0) throw new Error(`No job matches "${prefix}"`);
  if (matches.length > 1) throw new Error(`Job prefix is ambiguous: "${prefix}"`);
  return matches[0]!;
}

function banner(kind: BannerEvent["kind"], job: Job, detail: string, priority = 2): BannerEvent {
  return { kind, title: job.prompt, detail, priority, at: job.updatedAt };
}

function listJobs(store: JobStore): string[] {
  return store.list({ includeCancelled: true })
    .sort((a, b) => (a.nextRunAt ?? "9999").localeCompare(b.nextRunAt ?? "9999") || a.status.localeCompare(b.status) || a.id.localeCompare(b.id))
    .map((job) => `${job.status} ${job.id.slice(0, 8)} ${job.nextRunAt ?? "-"} ${job.prompt}`);
}

function parseCreation(text: string, now: Date): { scheduleText: string; prompt: string } {
  const words = text.trim().split(/\s+/);
  for (const count of [5, 2]) {
    if (words.length <= count) continue;
    const scheduleText = words.slice(0, count).join(" ");
    try { parseSchedule(scheduleText, now); return { scheduleText, prompt: words.slice(count).join(" ") }; } catch { /* try the shorter form */ }
  }
  throw new Error("Usage: /schedule <in 30m|every 5m|cron> <prompt>");
}

export function executeScheduleCommand(store: JobStore, command: string, now = new Date()): ScheduleCommandResult {
  const text = command.trim();
  if (!text || text === "list") return { lines: listJobs(store), banners: [] };

  const control = /^(pause|resume|delete)\s+(\S+)$/i.exec(text);
  if (control) {
    const job = findJob(store, control[2]!);
    const verb = control[1]!.toLowerCase();
    if (verb === "pause") {
      const updated = store.update(job.id, { status: "paused", now })!;
      return { lines: [], banners: [banner("paused", updated, "paused")] };
    }
    if (verb === "resume") {
      const updated = store.update(job.id, { status: "active", now })!;
      return { lines: [], banners: [banner("updated", updated, `resumed; next ${updated.nextRunAt}`)] };
    }
    const deleted = store.delete(job.id, now)!;
    return { lines: [], banners: [banner("updated", deleted, "cancelled; retained in history")] };
  }

  const update = /^update\s+(\S+)\s+(.+)$/i.exec(text);
  if (update) {
    const job = findJob(store, update[1]!);
    const parsed = parseCreation(update[2]!, now);
    const updated = store.update(job.id, { scheduleText: parsed.scheduleText, prompt: parsed.prompt, now })!;
    return { lines: [], banners: [banner("updated", updated, `next ${updated.nextRunAt}`)] };
  }

  const parsed = parseCreation(text, now);
  const created = store.create({ scheduleText: parsed.scheduleText, prompt: parsed.prompt, now });
  return { lines: [], banners: [banner("scheduled", created, `next ${created.nextRunAt}`)] };
}
