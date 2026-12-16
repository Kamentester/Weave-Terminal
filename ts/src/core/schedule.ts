export type ScheduleKind = "once" | "interval" | "cron";
export interface Schedule { kind: ScheduleKind; expression: string; }
const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;

export function parseSchedule(input: string, now = new Date()): { schedule: Schedule; nextRunAt: Date } {
  const text = input.trim();
  let match = /^in\s+(\d+)\s*(m|min|mins|minute|minutes|h|hr|hrs|hour|hours|d|day|days)$/i.exec(text);
  if (match) {
    const amount = Number(match[1]);
    if (amount <= 0) throw new Error("Schedule amount must be positive");
    const unit = match[2].toLowerCase();
    return { schedule: { kind: "once", expression: text }, nextRunAt: new Date(now.getTime() + amount * (unit.startsWith("m") ? MINUTE : unit.startsWith("h") ? HOUR : DAY)) };
  }
  match = /^(?:every|each)\s+(\d+)\s*(s|sec|secs|second|seconds|m|min|mins|minute|minutes|h|hr|hrs|hour|hours)$/i.exec(text);
  if (match) {
    const amount = Number(match[1]);
    if (amount <= 0) throw new Error("Schedule amount must be positive");
    const unit = match[2].toLowerCase();
    return { schedule: { kind: "interval", expression: text }, nextRunAt: new Date(now.getTime() + amount * (unit.startsWith("s") ? 1000 : unit.startsWith("m") ? MINUTE : HOUR)) };
  }
  const fields = text.split(/\s+/);
  if (fields.length === 5 && fields.every((field) => /^\d+$|^\*$/.test(field))) {
    const [minute, hour, dayOfMonth, month, dayOfWeek] = fields;
    if (minute !== "*" && (Number(minute) < 0 || Number(minute) > 59)) throw new Error("Invalid cron minute");
    if (hour !== "*" && (Number(hour) < 0 || Number(hour) > 23)) throw new Error("Invalid cron hour");
    if (dayOfMonth !== "*" || month !== "*" || dayOfWeek !== "*") {
      throw new Error("Cron day, month, and weekday fields are not supported");
    }
    const next = new Date(now);
    next.setSeconds(0, 0);
    for (let i = 0; i <= 366 * 24 * 60; i++) {
      next.setTime(next.getTime() + MINUTE);
      if ((minute === "*" || next.getMinutes() === Number(minute)) && (hour === "*" || next.getHours() === Number(hour))) return { schedule: { kind: "cron", expression: text }, nextRunAt: next };
    }
  }
  throw new Error(`Unrecognised schedule: "${input}"`);
}

export function nextRunAtForSchedule(schedule: Schedule, after: Date): Date | null {
  if (schedule.kind === "once") return null;
  return parseSchedule(schedule.expression, after).nextRunAt;
}
