// Planning: the task store (in settings.planning) and the reminders.
// Reminders show as notifications in the window; when Taara is in the background they also
// show as a Windows notification and flash the taskbar button.
import { invoke } from "@tauri-apps/api/core";
import { getCurrentWindow, UserAttentionType } from "@tauri-apps/api/window";
import { basename, samePath } from "./api";
import { editors } from "./editor-manager";
import { newTaskId, remindersFor, taskGroup, type PlanTask, type Reminder } from "./planning-core";
import { saveSettings, settings } from "./settings";
import { notify } from "./ui/notifications";

const listeners: (() => void)[] = [];

export function onPlanningChange(l: () => void) {
  listeners.push(l);
}

function changed() {
  saveSettings();
  for (const l of listeners) l();
}

/** Redraw what shows tasks (the open folder changed). */
export function refresh() {
  for (const l of listeners) l();
}

export function allTasks(): PlanTask[] {
  return settings.planning.tasks;
}

/** Tasks of the open project and tasks for every project (or all tasks, with scope "all"). */
export function visibleTasks(): PlanTask[] {
  const folder = settings.session.folder;
  if (settings.planning.scope === "all" || !folder) return allTasks();
  return allTasks().filter((t) => !t.folder || samePath(t.folder, folder));
}

export function addTask(p: Partial<PlanTask> & { title: string }): PlanTask {
  const t: PlanTask = {
    id: newTaskId(),
    notes: "",
    start: "",
    due: "",
    priority: "normal",
    done: false,
    created: new Date().toISOString(),
    folder: settings.session.folder,
    notified: [],
    ...p,
  };
  settings.planning.tasks.push(t);
  changed();
  checkReminders();
  return t;
}

export function updateTask(t: PlanTask, patch: Partial<PlanTask>) {
  // Moving a date re-arms its reminders (the keys include the date) and ends a snooze.
  if (("due" in patch && patch.due !== t.due) || ("start" in patch && patch.start !== t.start)) patch = { snoozeUntil: undefined, ...patch };
  Object.assign(t, patch);
  changed();
  if ("due" in patch || "start" in patch || "done" in patch) checkReminders();
}

export function setDone(t: PlanTask, done: boolean) {
  updateTask(t, { done, doneAt: done ? new Date().toISOString() : undefined });
}

export function removeTask(t: PlanTask) {
  settings.planning.tasks = settings.planning.tasks.filter((x) => x !== t);
  changed();
}

export function removeCompleted() {
  settings.planning.tasks = settings.planning.tasks.filter((t) => !t.done);
  changed();
}

export function findTask(id: string): PlanTask | undefined {
  return allTasks().find((t) => t.id === id);
}

/** Tasks that need attention now (overdue or for today), for the activity bar badge. */
export function attentionCount(now = new Date()): number {
  return visibleTasks().filter((t) => {
    const g = taskGroup(t, now);
    return g === "overdue" || g === "today";
  }).length;
}

/** Open the code line a task is linked to. */
export async function openTaskLink(t: PlanTask) {
  if (t.link) await editors.open(t.link.path, { line: t.link.line, column: 1 });
}

/** Where the folder of a task is shown in lists (project name), when it isn't the open one. */
export function projectLabel(t: PlanTask): string {
  return t.folder && !(settings.session.folder && samePath(t.folder, settings.session.folder)) ? basename(t.folder) : "";
}

// ---------------------------------------------------------------- reminders

let reveal: (t: PlanTask | null) => void = () => {};
let timer = 0;

export function initPlanning(opts: { reveal: (t: PlanTask | null) => void }) {
  reveal = opts.reveal;
  // A first check shortly after start (the window is settling), then every 30 s.
  window.setTimeout(checkReminders, 3000);
  timer = window.setInterval(() => {
    checkReminders();
    for (const l of listeners) l(); // "today" / "overdue" change with the clock
  }, 30_000);
  window.addEventListener("focus", () => checkReminders());
}

export function stopPlanning() {
  window.clearInterval(timer);
}

/** Show the reminders that are due now (each once). */
export function checkReminders() {
  const now = new Date();
  const due = allTasks().flatMap((t) => remindersFor(t, now, settings.planning.remindDaysBefore));
  if (!due.length) return;
  for (const r of due) r.task.notified = [...new Set([...r.task.notified, ...r.keys])];
  saveSettings();
  for (const l of listeners) l();
  if (due.length > 3) {
    const late = due.filter((r) => r.kind === "overdue").length;
    void notify({
      severity: late ? "warning" : "info",
      message: `${due.length} planned tasks need attention${late ? ` (${late} overdue)` : ""}.`,
      detail: due.slice(0, 5).map((r) => `• ${r.message}`).join("\n") + (due.length > 5 ? "\n…" : ""),
      items: ["Show Planning"],
      source: "Planning",
    }).then((i) => i === 0 && reveal(null));
  } else for (const r of due) void showReminder(r);
  systemNotification(due);
}

async function showReminder(r: Reminder) {
  const t = r.task;
  const items = ["Open", "Remind Me in 1 Hour", "Mark as Done"];
  if (t.link) items.splice(1, 0, "Go to Code");
  const choice = await notify({
    severity: r.kind === "overdue" ? "warning" : "info",
    message: r.message,
    detail: t.notes.split(/\r?\n/)[0] || undefined,
    items,
    source: "Planning",
  });
  if (choice === null || !allTasks().includes(t)) return;
  const label = items[choice];
  if (label === "Open") reveal(t);
  else if (label === "Go to Code") void openTaskLink(t);
  else if (label === "Mark as Done") setDone(t, true);
  else if (label === "Remind Me in 1 Hour") {
    t.notified = t.notified.filter((k) => !r.keys.includes(k));
    t.snoozeUntil = Date.now() + 3_600_000;
    changed();
  }
}

/** A Windows notification and a flashing taskbar button, only when the window isn't in front. */
function systemNotification(due: Reminder[]) {
  if (document.hasFocus() || !settings.planning.systemNotifications) return;
  const body = due.length === 1 ? due[0].message : `${due.length} planned tasks need attention:\n${due.slice(0, 3).map((r) => r.message).join("\n")}`;
  invoke("plugin:notification|notify", { options: { title: "Taara Editor — Planning", body } }).catch((e) => console.warn("Notification failed", e));
  getCurrentWindow()
    .requestUserAttention(UserAttentionType.Informational)
    .catch(() => {});
}
