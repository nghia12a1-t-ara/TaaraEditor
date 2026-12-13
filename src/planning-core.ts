// Planning (to-do list with dates): pure logic, no DOM, unit-tested in tests/run.ts.
// Dates are local and stored as "YYYY-MM-DD" (whole day) or "YYYY-MM-DDTHH:MM" (a time of day).

export type Priority = "high" | "normal" | "low";

export interface PlanTask {
  id: string;
  title: string;
  notes: string;
  /** When work should start ("" = not set). */
  start: string;
  /** Deadline ("" = not set). A whole-day deadline means "by the end of that day". */
  due: string;
  priority: Priority;
  done: boolean;
  /** When it was completed (ISO time). */
  doneAt?: string;
  /** When it was created (ISO time). */
  created: string;
  /** Project folder the task belongs to; null = shown in every project. */
  folder: string | null;
  /** A line of code the task is about. */
  link?: { path: string; line: number };
  /** Reminders already shown, e.g. "due@2026-12-20" (the date is part of the key, so moving it re-arms). */
  notified: string[];
  /** No reminder before this time (ms since epoch). */
  snoozeUntil?: number;
}

export type TaskGroup = "overdue" | "today" | "progress" | "upcoming" | "nodate" | "done";

export const GROUP_TITLES: Record<TaskGroup, string> = {
  overdue: "Overdue",
  today: "Today",
  progress: "In Progress",
  upcoming: "Upcoming",
  nodate: "No Date",
  done: "Completed",
};

const DAY = 86_400_000;
const pad = (n: number) => String(n).padStart(2, "0");

/** "YYYY-MM-DD" of a local date. */
export function dayKey(d: Date): string {
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

export function hasTime(s: string): boolean {
  return s.includes("T");
}

/** Local midnight of the day of `d`. */
export function startOfDay(d: Date): Date {
  return new Date(d.getFullYear(), d.getMonth(), d.getDate());
}

/** Parse a stored date; null when empty or invalid. Whole days give local midnight. */
export function parseStored(s: string): Date | null {
  const m = /^(\d{4})-(\d{2})-(\d{2})(?:T(\d{2}):(\d{2}))?$/.exec(s);
  if (!m) return null;
  const d = new Date(+m[1], +m[2] - 1, +m[3], m[4] ? +m[4] : 0, m[5] ? +m[5] : 0);
  return d.getMonth() === +m[2] - 1 && d.getDate() === +m[3] ? d : null;
}

/** The moment a deadline passes: its time, or the end of a whole day. */
export function dueMoment(due: string): number | null {
  const d = parseStored(due);
  if (!d) return null;
  return hasTime(due) ? d.getTime() : d.getTime() + DAY - 1;
}

/** Whole days from the day of `now` to the day of `d` (0 = today, 1 = tomorrow, -1 = yesterday). */
export function daysFrom(now: Date, d: Date): number {
  return Math.round((startOfDay(d).getTime() - startOfDay(now).getTime()) / DAY);
}

const WEEKDAYS = ["sun", "mon", "tue", "wed", "thu", "fri", "sat"];

/**
 * A date typed by the user: today, tomorrow, mon..sun (the next one), +3d / +2w / +1m,
 * 2026-12-20, 20/12, 20/12/2026; optionally followed by "@14:30" for a time of day.
 * Returns the stored form, or null when not a date.
 */
export function parseDateWord(input: string, now: Date): string | null {
  const [word, time, extra] = input.trim().toLowerCase().split("@");
  if (extra !== undefined) return null;
  let d: Date | null = null;
  const today = startOfDay(now);
  const plus = /^\+(\d+)([dwm])$/.exec(word);
  const iso = /^(\d{4})-(\d{1,2})-(\d{1,2})$/.exec(word);
  const dmy = /^(\d{1,2})[/.](\d{1,2})(?:[/.](\d{2}|\d{4}))?$/.exec(word);
  const wd = WEEKDAYS.findIndex((w) => word === w || (word.length > 3 && w.startsWith(word.slice(0, 3)) && /^[a-z]+day$/.test(word)));
  if (word === "today" || word === "tod") d = today;
  else if (word === "tomorrow" || word === "tmr" || word === "tom") d = new Date(today.getFullYear(), today.getMonth(), today.getDate() + 1);
  else if (wd >= 0) {
    const ahead = (wd - today.getDay() + 7) % 7 || 7; // the next one, never today
    d = new Date(today.getFullYear(), today.getMonth(), today.getDate() + ahead);
  } else if (plus) {
    const n = +plus[1];
    d =
      plus[2] === "d"
        ? new Date(today.getFullYear(), today.getMonth(), today.getDate() + n)
        : plus[2] === "w"
          ? new Date(today.getFullYear(), today.getMonth(), today.getDate() + 7 * n)
          : new Date(today.getFullYear(), today.getMonth() + n, today.getDate());
  } else if (iso) d = checked(+iso[1], +iso[2], +iso[3]);
  else if (dmy) {
    let year = dmy[3] ? +dmy[3] : today.getFullYear();
    if (year < 100) year += 2000;
    d = checked(year, +dmy[2], +dmy[1]);
    // "20/1" typed in December means next January.
    if (d && !dmy[3] && d < today) d = checked(year + 1, +dmy[2], +dmy[1]);
  }
  if (!d) return null;
  if (time === undefined) return dayKey(d);
  const t = /^(\d{1,2})(?::(\d{2}))?$/.exec(time);
  if (!t || +t[1] > 23 || (t[2] !== undefined && +t[2] > 59)) return null;
  return `${dayKey(d)}T${pad(+t[1])}:${t[2] ?? "00"}`;
}

function checked(y: number, m: number, d: number): Date | null {
  const date = new Date(y, m - 1, d);
  return date.getMonth() === m - 1 && date.getDate() === d ? date : null;
}

/**
 * Quick-add text: "Port the I2C driver due:fri start:mon !high".
 * Tokens: due:<date>, start:<date>, !high / !h / !1, !low / !l / !3. Unknown tokens stay in the title.
 */
export function parseQuickAdd(text: string, now: Date): { title: string; start: string; due: string; priority: Priority } {
  let start = "";
  let due = "";
  let priority: Priority = "normal";
  const words: string[] = [];
  for (const w of text.trim().split(/\s+/)) {
    const lower = w.toLowerCase();
    const m = /^(due|start):(.+)$/.exec(lower);
    const date = m ? parseDateWord(m[2], now) : null;
    if (m && date) {
      if (m[1] === "due") due = date;
      else start = date;
    } else if (["!high", "!h", "!1"].includes(lower)) priority = "high";
    else if (["!low", "!l", "!3"].includes(lower)) priority = "low";
    else if (["!normal", "!n", "!2"].includes(lower)) priority = "normal";
    else if (w) words.push(w);
  }
  return { title: words.join(" "), start, due, priority };
}

/** The group a task is listed in. */
export function taskGroup(t: PlanTask, now: Date): TaskGroup {
  if (t.done) return "done";
  const due = parseStored(t.due);
  const start = parseStored(t.start);
  if (due) {
    if (dueMoment(t.due)! < now.getTime()) return "overdue";
    if (daysFrom(now, due) === 0) return "today";
  }
  if (start && start.getTime() <= now.getTime()) return "progress";
  if (start && daysFrom(now, start) === 0) return "today";
  return due || start ? "upcoming" : "nodate";
}

const PRIORITY_RANK: Record<Priority, number> = { high: 0, normal: 1, low: 2 };

/** Order inside a group: earliest date first, then priority, then creation. */
export function compareTasks(a: PlanTask, b: PlanTask): number {
  if (a.done && b.done) return (b.doneAt ?? "").localeCompare(a.doneAt ?? "");
  const when = (t: PlanTask) => dueMoment(t.due) ?? parseStored(t.start)?.getTime() ?? Number.MAX_SAFE_INTEGER;
  return when(a) - when(b) || PRIORITY_RANK[a.priority] - PRIORITY_RANK[b.priority] || a.created.localeCompare(b.created);
}

const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
const DAY_NAMES = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];

/** "today", "tomorrow", "yesterday", "Fri" (this week), "20 Dec", "20 Dec 2027"; plus " 14:30". */
export function formatDate(s: string, now: Date): string {
  const d = parseStored(s);
  if (!d) return "";
  const n = daysFrom(now, d);
  const day =
    n === 0 ? "today" : n === 1 ? "tomorrow" : n === -1 ? "yesterday" : n > 1 && n < 7 ? DAY_NAMES[d.getDay()] : `${d.getDate()} ${MONTHS[d.getMonth()]}${d.getFullYear() === now.getFullYear() ? "" : ` ${d.getFullYear()}`}`;
  return hasTime(s) ? `${day} ${s.slice(11)}` : day;
}

/** The short date line of a task row, and whether it is late. */
export function dateLabel(t: PlanTask, now: Date): { text: string; late: boolean } {
  if (t.done) return { text: t.doneAt ? `Done ${formatDate(dayKey(new Date(t.doneAt)), now)}` : "Done", late: false };
  const due = parseStored(t.due);
  const start = parseStored(t.start);
  if (due && dueMoment(t.due)! < now.getTime()) {
    const late = -daysFrom(now, due);
    return { text: late > 0 ? `Overdue ${late}d · ${formatDate(t.due, now)}` : `Overdue · ${formatDate(t.due, now)}`, late: true };
  }
  const parts: string[] = [];
  if (start && start.getTime() > now.getTime()) parts.push(`Starts ${formatDate(t.start, now)}`);
  if (due) parts.push(`Due ${formatDate(t.due, now)}`);
  return { text: parts.join(" · "), late: false };
}

export type ReminderKind = "start" | "soon" | "due" | "overdue";

export interface Reminder {
  task: PlanTask;
  kind: ReminderKind;
  /** Keys to add to `task.notified` once shown. */
  keys: string[];
  message: string;
}

/**
 * Reminders that should show now for a task (each once):
 * - start: the start date/time is reached;
 * - soon: `daysBefore` days before the deadline (whole days: from that morning);
 * - due: the deadline day (whole days), or one hour before a timed deadline;
 * - overdue: the deadline has passed.
 * Only the latest deadline stage shows: a task found overdue doesn't also say "due soon".
 */
export function remindersFor(t: PlanTask, now: Date, daysBefore: number): Reminder[] {
  if (t.done || (t.snoozeUntil && t.snoozeUntil > now.getTime())) return [];
  const out: Reminder[] = [];
  const seen = new Set(t.notified);
  const nowMs = now.getTime();
  const due = parseStored(t.due);
  if (due) {
    const end = dueMoment(t.due)!;
    const dueAt = hasTime(t.due) ? end - 3_600_000 : due.getTime();
    const soonAt = startOfDay(due).getTime() - daysBefore * DAY;
    const stages: [ReminderKind, number][] = [
      ["soon", daysBefore > 0 ? soonAt : Number.MAX_SAFE_INTEGER],
      ["due", dueAt],
      ["overdue", end + 1],
    ];
    const reached = stages.filter(([, at]) => at <= nowMs);
    const last = reached[reached.length - 1];
    if (last) {
      const keys = reached.map(([k]) => `${k}@${t.due}`);
      if (!seen.has(keys[keys.length - 1])) {
        const when = formatDate(t.due, now);
        const message = last[0] === "overdue" ? `Overdue: ${t.title} (was due ${when})` : last[0] === "due" ? `Due ${when}: ${t.title}` : `Due ${when}: ${t.title}`;
        out.push({ task: t, kind: last[0], keys, message });
      }
    }
  }
  const start = parseStored(t.start);
  const startKey = `start@${t.start}`;
  // A task already reported as due/overdue doesn't need a "starts" reminder as well.
  if (start && start.getTime() <= nowMs && !seen.has(startKey)) {
    if (out.length) out[0].keys.push(startKey);
    else out.push({ task: t, kind: "start", keys: [startKey], message: `Start ${formatDate(t.start, now)}: ${t.title}` });
  }
  return out;
}

/** Text for a task when it's linked to a code line: its trimmed line without comment markers and "TODO:". */
export function titleFromLine(line: string): string {
  return line
    .trim()
    .replace(/^(\/\/+|\/\*+|\*+|#+|--|;+)\s*/, "")
    .replace(/\s*\*+\/\s*$/, "")
    .replace(/^(TODO|FIXME|HACK|XXX|NOTE)\b[:(\s]*(\w+\))?:?\s*/i, "")
    .trim();
}

export function newTaskId(): string {
  return `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
}
