import test from "node:test";
import { readFileSync } from "fs";
import assert from "node:assert/strict";
import { createTestCwd, cleanupTestCwd } from "../fixtures.js";
import { createRuntimePaths } from "../../src/core/runtime_paths.js";
import { parseSchedule } from "../../src/core/schedule.js";
import { JobStore } from "../../src/core/job_store.js";
import { Mailbox } from "../../src/core/mailbox.js";
import { RefinementLedger } from "../../src/core/refinement_ledger.js";
import { sortBanners, formatBanner, type BannerEvent } from "../../src/core/banners.js";
import { deliverLiveState } from "../../src/core/live_state.js";
import { executeScheduleCommand } from "../../src/core/schedule_commands.js";

const now = new Date("2026-08-10T12:00:00.000Z");

test("schedule parser computes one-shot and recurring runs", () => {
  assert.equal(parseSchedule("in 30m", now).nextRunAt.toISOString(), "2026-08-10T12:30:00.000Z");
  assert.equal(parseSchedule("every 5m", now).schedule.kind, "interval");
  const expectedCron = new Date(now);
  expectedCron.setHours(17, 0, 0, 0);
  if (expectedCron <= now) expectedCron.setDate(expectedCron.getDate() + 1);
  assert.equal(parseSchedule("0 17 * * *", now).nextRunAt.toISOString(), expectedCron.toISOString());
});

test("schedule parser rejects cron fields it does not implement", () => {
  assert.throws(
    () => parseSchedule("0 17 31 2 *", now),
    /Cron day, month, and weekday fields are not supported/,
  );
  assert.throws(
    () => parseSchedule("0 17 * * 1", now),
    /Cron day, month, and weekday fields are not supported/,
  );
});

test("job store atomically persists, pauses, fires, and tombstones jobs", () => {
  const cwd = createTestCwd("weave-jobs-");
  try {
    const path = createRuntimePaths(cwd).jobsFile;
    const store = new JobStore(path);
    const job = store.create({ scheduleText: "in 30m", prompt: "check scraper", now });
    assert.equal(store.dueJobs(new Date("2026-08-10T12:31:00.000Z")).length, 1);
    assert.equal(store.update(job.id, { status: "paused", now })?.nextRunAt, undefined);
    assert.equal(store.dueJobs(new Date("2026-08-10T12:31:00.000Z")).length, 0);
    const resumed = store.update(job.id, { status: "active", now })!;
    assert.equal(resumed.nextRunAt, new Date(now.getTime() + 30 * 60_000).toISOString());
    const fired = store.markFired(job.id, new Date("2026-08-10T12:31:00.000Z"))!;
    assert.equal(fired.status, "completed");
    assert.equal(store.delete(job.id)?.status, "cancelled");
    assert.equal(store.list({ includeCancelled: true }).length, 1);
  } finally { cleanupTestCwd(cwd); }
});

test("schedule commands control jobs and emit deterministic banners", () => {
  const cwd = createTestCwd("weave-commands-");
  try {
    const store = new JobStore(createRuntimePaths(cwd).jobsFile);
    const created = executeScheduleCommand(store, "in 30m check scraper", now);
    assert.equal(created.banners[0]?.kind, "scheduled");
    const id = store.list()[0]!.id.slice(0, 8);
    assert.equal(executeScheduleCommand(store, `pause ${id}`, now).banners[0]?.kind, "paused");
    assert.equal(executeScheduleCommand(store, `resume ${id}`, now).banners[0]?.kind, "updated");
    assert.equal(executeScheduleCommand(store, `update ${id} every 5m check faster`, now).banners[0]?.kind, "updated");
    assert.equal(executeScheduleCommand(store, `delete ${id}`, now).banners[0]?.detail, "cancelled; retained in history");
    assert.equal(store.list({ includeCancelled: true })[0]?.status, "cancelled");
  } finally { cleanupTestCwd(cwd); }
});

test("due jobs become one-shot delivered banners", () => {
  const cwd = createTestCwd("weave-delivery-");
  try {
    const store = new JobStore(createRuntimePaths(cwd).jobsFile);
    store.create({ scheduleText: "in 1m", prompt: "check scraper", now });
    const banners = deliverLiveState(cwd, new Date(now.getTime() + 2 * 60_000));
    assert.equal(banners[0]?.kind, "delivered");
    assert.equal(new JobStore(createRuntimePaths(cwd).jobsFile).list()[0]?.status, "completed");
    assert.equal(deliverLiveState(cwd, new Date(now.getTime() + 3 * 60_000)).length, 0);
  } finally { cleanupTestCwd(cwd); }
});

test("mailbox drains each session message once and preserves priority order", () => {
  const cwd = createTestCwd("weave-mailbox-");
  try {
    const mailbox = new Mailbox(createRuntimePaths(cwd).mailboxFile);
    mailbox.append({ kind: "scheduled", title: "later", body: "later", priority: 1, createdAt: "2026-08-10T12:02:00.000Z" });
    mailbox.append({ kind: "updated", title: "now", body: "now", priority: 3, createdAt: "2026-08-10T12:01:00.000Z" });
    assert.deepEqual(mailbox.drain().map((m) => m.title), ["now", "later"]);
    assert.equal(mailbox.drain().length, 0);
  } finally { cleanupTestCwd(cwd); }
});

test("refinement ledger records snapshots and rolls back the latest closure", () => {
  const cwd = createTestCwd("weave-refine-");
  try {
    const ledger = new RefinementLedger(createRuntimePaths(cwd).refinementLedger);
    const first = ledger.record({ owner: "memory/doctrine.md", before: "old", after: "new", choice: "revise-existing" });
    assert.equal(ledger.list().length, 1);
    const rollback = ledger.rollback(first.id);
    assert.equal(rollback.rollbackOf, first.id);
    assert.equal(mailboxMessages(cwd).at(-1)?.kind, "rolled-back");
    assert.equal(rollback.edits[0]?.before, "new");
    assert.equal(rollback.edits[0]?.after, "old");
  } finally { cleanupTestCwd(cwd); }
});

function mailboxMessages(cwd: string): Array<{ kind: string }> {
  const raw = readFileSync(createRuntimePaths(cwd).mailboxFile, "utf8");
  return raw.split("\n").filter(Boolean).map((line: string) => JSON.parse(line));
}

test("banners sort by priority then time and expose stable flags", () => {
  const events: BannerEvent[] = [
    { kind: "scheduled", title: "later", detail: "x", priority: 1, at: "2026-08-10T12:02:00.000Z" },
    { kind: "updated", title: "urgent", detail: "y", priority: 3, at: "2026-08-10T12:01:00.000Z" },
  ];
  assert.deepEqual(sortBanners(events).map((e) => e.title), ["urgent", "later"]);
  assert.equal(formatBanner(events[0]), "SCHEDULED  later — x");
});
