import { createRuntimePaths } from "./runtime_paths.js";
import { JobStore } from "./job_store.js";
import { Mailbox } from "./mailbox.js";
import { transitionBanner, type BannerEvent } from "./banners.js";

/** Advance due jobs and deliver their prompts through the session mailbox. */
export function deliverLiveState(cwd: string, now = new Date()): BannerEvent[] {
  const paths = createRuntimePaths(cwd);
  const jobs = new JobStore(paths.jobsFile);
  const mailbox = new Mailbox(paths.mailboxFile);
  for (const job of jobs.dueJobs(now)) {
    mailbox.append({ kind: "scheduled", title: job.prompt, body: `due ${job.nextRunAt ?? now.toISOString()}`, priority: 2, createdAt: now.toISOString() });
    jobs.markFired(job.id, now);
  }
  return mailbox.drain().map((message) => transitionBanner(message.kind === "scheduled" ? "delivered" : message.kind as BannerEvent["kind"], message.title, message.body, message.createdAt, message.priority));
}
