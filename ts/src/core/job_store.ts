import { randomUUID } from "crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "fs";
import { dirname } from "path";
import { nextRunAtForSchedule, parseSchedule, type Schedule } from "./schedule.js";

export type JobStatus = "active" | "paused" | "cancelled" | "completed";
export interface Job { id: string; status: JobStatus; schedule: Schedule; prompt: string; createdAt: string; updatedAt: string; runCount: number; nextRunAt?: string; lastRunAt?: string; }
interface JobFile { schema: 1; jobs: Job[]; }
export interface JobCreate { scheduleText: string; prompt: string; now?: Date; }

function valid(value: unknown): value is Job {
  if (!value || typeof value !== "object") return false;
  const j = value as Record<string, unknown>;
  return typeof j.id === "string" && ["active", "paused", "cancelled", "completed"].includes(String(j.status)) && typeof j.prompt === "string" && typeof j.schedule === "object" && typeof j.createdAt === "string" && typeof j.runCount === "number";
}

export class JobStore {
  constructor(private readonly path: string) { mkdirSync(dirname(path), { recursive: true }); }
  private read(): Job[] {
    if (!existsSync(this.path)) return [];
    const file = JSON.parse(readFileSync(this.path, "utf8")) as Partial<JobFile>;
    if (file.schema !== 1 || !Array.isArray(file.jobs) || !file.jobs.every(valid)) throw new Error(`Invalid jobs file ${this.path}`);
    return file.jobs;
  }
  private write(jobs: Job[]): void {
    const tmp = `${this.path}.tmp`;
    writeFileSync(tmp, JSON.stringify({ schema: 1, jobs }, null, 2));
    renameSync(tmp, this.path);
  }
  create(input: JobCreate): Job {
    const now = input.now ?? new Date();
    const prompt = input.prompt.trim();
    if (!prompt) throw new Error("Job prompt cannot be empty");
    const parsed = parseSchedule(input.scheduleText, now);
    const job: Job = { id: randomUUID(), status: "active", schedule: parsed.schedule, prompt, createdAt: now.toISOString(), updatedAt: now.toISOString(), runCount: 0, nextRunAt: parsed.nextRunAt.toISOString() };
    this.write([...this.read(), job]);
    return job;
  }
  list(options: { includeCancelled?: boolean } = {}): Job[] { return this.read().filter((job) => options.includeCancelled || job.status !== "cancelled"); }
  update(id: string, input: { status?: "active" | "paused"; prompt?: string; scheduleText?: string; now?: Date }): Job | undefined {
    const jobs = this.read(); const index = jobs.findIndex((job) => job.id === id); if (index < 0) return undefined;
    const now = input.now ?? new Date(); const current = jobs[index]!;
    if (current.status === "cancelled" || current.status === "completed") throw new Error(`Cannot update ${current.status} job`);
    const next = { ...current, updatedAt: now.toISOString() };
    if (input.prompt !== undefined) { next.prompt = input.prompt.trim(); if (!next.prompt) throw new Error("Job prompt cannot be empty"); }
    if (input.scheduleText !== undefined) { const parsed = parseSchedule(input.scheduleText, now); next.schedule = parsed.schedule; next.nextRunAt = parsed.nextRunAt.toISOString(); }
    if (input.status === "paused") { next.status = "paused"; delete next.nextRunAt; }
    if (input.status === "active") { next.status = "active"; next.nextRunAt = parseSchedule(next.schedule.expression, now).nextRunAt.toISOString(); }
    jobs[index] = next; this.write(jobs); return next;
  }
  delete(id: string, now = new Date()): Job | undefined { const jobs = this.read(); const index = jobs.findIndex((job) => job.id === id); if (index < 0) return undefined; jobs[index] = { ...jobs[index]!, status: "cancelled", updatedAt: now.toISOString() }; this.write(jobs); return jobs[index]; }
  dueJobs(at = new Date()): Job[] { return this.read().filter((job) => job.status === "active" && job.nextRunAt && Date.parse(job.nextRunAt) <= at.getTime()); }
  markFired(id: string, firedAt = new Date()): Job | undefined {
    const jobs = this.read(); const index = jobs.findIndex((job) => job.id === id); if (index < 0) return undefined;
    const job = { ...jobs[index]!, runCount: jobs[index]!.runCount + 1, lastRunAt: firedAt.toISOString(), updatedAt: firedAt.toISOString() };
    const next = nextRunAtForSchedule(job.schedule, firedAt); if (next) job.nextRunAt = next.toISOString(); else { job.status = "completed"; delete job.nextRunAt; }
    jobs[index] = job; this.write(jobs); return job;
  }
}
