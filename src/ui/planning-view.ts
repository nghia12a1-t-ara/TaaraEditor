// Planning view (sidebar): tasks grouped by Overdue / Today / In Progress / Upcoming / No Date /
// Completed. A quick-add box on top understands "due:fri start:mon !high"; a click on a task
// opens its editor in place (title, notes, dates, priority, project, linked code line).
import { basename, relativePath } from "../api";
import { GROUP_TITLES, compareTasks, dateLabel, parseDateWord, parseQuickAdd, taskGroup, type PlanTask, type Priority, type TaskGroup } from "../planning-core";
import { addTask, onPlanningChange, openTaskLink, projectLabel, removeCompleted, removeTask, setDone, updateTask, visibleTasks } from "../planning";
import { saveSettings, settings } from "../settings";
import { h, icon, type icons } from "./dom";
import { showMenu, type MenuItem } from "./menu";

const GROUP_ORDER: TaskGroup[] = ["overdue", "today", "progress", "upcoming", "nodate", "done"];
const PRIORITY_LABEL: Record<Priority, string> = { high: "High", normal: "Normal", low: "Low" };
const QUICK_ADD_HELP =
  "Type a task and press Enter.\n\nOptional words:\n  due:<date>     deadline\n  start:<date>   when to start\n  !high  !low    priority\n\nDates: today, tomorrow, mon…sun, +3d, +2w, +1m, 20/12, 2026-12-20; add @14:30 for a time (due:fri@17:00).";

export class PlanningView {
  readonly el = h("div", { class: "view planning-view" });
  private input = h("input", { class: "input", placeholder: "Add a task… (due:fri !high)", title: QUICK_ADD_HELP, spellcheck: "false" }) as HTMLInputElement;
  private preview = h("div", { class: "plan-preview muted" });
  private list = h("div", { class: "plan-list", tabindex: "-1" });
  private collapsed = new Set<TaskGroup>(["done"]);
  /** Id of the task whose editor is open. */
  private expanded: string | null = null;
  /** A task to scroll to and flash after the next render. */
  private flash: string | null = null;
  /** A render was skipped while typing in a task's editor. */
  private dirty = false;

  constructor() {
    this.el.append(
      h(
        "div",
        { class: "view-header" },
        h("span", { class: "view-title", text: "PLANNING" }),
        h("div", { class: "view-actions" }, this.action("add", "Add Task", () => this.focusQuickAdd()), this.action("ellipsis", "More Actions…", (e) => this.moreMenu(e))),
      ),
      h("div", { class: "plan-add" }, this.input, this.preview),
      this.list,
    );
    this.input.addEventListener("input", () => this.updatePreview());
    this.input.addEventListener("keydown", (e) => {
      if (e.key === "Enter") {
        e.preventDefault();
        this.quickAdd();
      } else if (e.key === "Escape") {
        this.input.value = "";
        this.updatePreview();
      }
    });
    onPlanningChange(() => this.isShown() && this.render());
    // Changes made while the editor had focus show once focus leaves it.
    this.list.addEventListener("focusout", (e) => {
      const to = (e as FocusEvent).relatedTarget as Node | null;
      const form = this.list.querySelector(".plan-editor");
      if (this.dirty && !(to && form?.contains(to))) window.setTimeout(() => this.render(), 0);
    });
  }

  private isShown() {
    return !!this.el.offsetParent;
  }

  private action(name: keyof typeof icons, title: string, fn: (e: MouseEvent) => void) {
    return h(
      "button",
      {
        class: "icon-button",
        title,
        onclick: (e: MouseEvent) => {
          e.stopPropagation();
          fn(e);
        },
      },
      icon(name),
    );
  }

  focusQuickAdd() {
    this.input.focus();
    this.input.select();
  }

  /** Show a task (open its editor), or just the list when null. */
  reveal(t: PlanTask | null) {
    if (t) {
      this.collapsed.delete(taskGroup(t, new Date()));
      this.expanded = t.id;
      this.flash = t.id;
    }
    this.render(true);
  }

  private updatePreview() {
    const text = this.input.value.trim();
    if (!text) {
      this.preview.textContent = "";
      return;
    }
    const p = parseQuickAdd(text, new Date());
    const when = dateLabel({ ...p, id: "", notes: "", done: false, created: "", folder: null, notified: [] }, new Date()).text;
    this.preview.textContent = [when, p.priority !== "normal" ? `${PRIORITY_LABEL[p.priority]} priority` : ""].filter(Boolean).join(" · ") || "Enter to add";
  }

  private quickAdd() {
    const p = parseQuickAdd(this.input.value, new Date());
    if (!p.title) return;
    const t = addTask(p);
    this.input.value = "";
    this.updatePreview();
    this.collapsed.delete(taskGroup(t, new Date()));
    this.flash = t.id;
    this.render(true);
  }

  private moreMenu(e: MouseEvent) {
    const pl = settings.planning;
    const set = (patch: Partial<typeof pl>) => {
      Object.assign(pl, patch);
      saveSettings();
      this.render(true);
    };
    const days = (n: number, label: string): MenuItem => ({ label, checked: pl.remindDaysBefore === n, action: () => set({ remindDaysBefore: n }) });
    const r = (e.currentTarget as HTMLElement).getBoundingClientRect();
    showMenu(
      [
        { label: "Tasks of This Project", checked: pl.scope === "project", disabled: !settings.session.folder, action: () => set({ scope: "project" }) },
        { label: "Tasks of All Projects", checked: pl.scope === "all" || !settings.session.folder, action: () => set({ scope: "all" }) },
        "-",
        { label: "Show Completed Tasks", checked: pl.showCompleted, action: () => set({ showCompleted: !pl.showCompleted }) },
        { label: "Remind Before Deadline", submenu: [days(0, "Only on the Day"), days(1, "1 Day Before"), days(2, "2 Days Before"), days(3, "3 Days Before"), days(7, "1 Week Before")] },
        { label: "Windows Notifications When in Background", checked: pl.systemNotifications, action: () => set({ systemNotifications: !pl.systemNotifications }) },
        "-",
        { label: "Remove Completed Tasks", disabled: !visibleTasks().some((t) => t.done), action: () => removeCompleted() },
      ],
      r.left,
      r.bottom,
    );
  }

  render(force = false) {
    // Don't rebuild the editor under the user's fingers: render when it loses focus.
    const form = this.list.querySelector(".plan-editor");
    if (!force && form?.contains(document.activeElement)) {
      this.dirty = true;
      return;
    }
    this.dirty = false;
    const now = new Date();
    const groups = new Map<TaskGroup, PlanTask[]>();
    for (const t of visibleTasks()) {
      const g = taskGroup(t, now);
      if (g === "done" && !settings.planning.showCompleted) continue;
      groups.set(g, [...(groups.get(g) ?? []), t]);
    }
    const rows: HTMLElement[] = [];
    if (!groups.size) {
      rows.push(
        h(
          "div",
          { class: "view-empty muted" },
          h("p", { text: "No tasks yet." }),
          h("p", { text: 'Type a task above and press Enter. Add "due:fri" for a deadline, "start:mon" for a start date, "!high" for priority.' }),
          h("p", { text: "Right-click a line of code and choose \"Add to Planning\" to link a task to it. Reminders show when a task starts and before its deadline." }),
        ),
      );
    }
    for (const g of GROUP_ORDER) {
      const list = groups.get(g);
      if (!list?.length) continue;
      const closed = this.collapsed.has(g);
      const head = h(
        "div",
        { class: `tree-row plan-group plan-group-${g}` },
        icon(closed ? "chevronRight" : "chevronDown", "twistie"),
        h("span", { class: "tree-label", text: GROUP_TITLES[g].toUpperCase() }),
        h("span", { class: "badge", text: String(list.length) }),
      );
      head.addEventListener("click", () => {
        if (closed) this.collapsed.delete(g);
        else this.collapsed.add(g);
        this.render(true);
      });
      rows.push(head);
      if (closed) continue;
      for (const t of list.sort(compareTasks)) {
        rows.push(this.row(t, now));
        if (this.expanded === t.id) rows.push(this.editor(t));
      }
    }
    const scroll = this.list.scrollTop;
    this.list.replaceChildren(...rows);
    this.list.scrollTop = scroll;
    if (this.flash) {
      const el = this.list.querySelector<HTMLElement>(`.plan-task[data-id="${this.flash}"]`);
      this.flash = null;
      if (el) {
        el.scrollIntoView({ block: "nearest" });
        el.classList.add("flash");
        window.setTimeout(() => el.classList.remove("flash"), 1200);
      }
    }
  }

  private row(t: PlanTask, now: Date): HTMLElement {
    const label = dateLabel(t, now);
    const project = settings.planning.scope === "all" ? projectLabel(t) : "";
    const check = h("button", { class: "plan-check", title: t.done ? "Mark as Not Done" : "Mark as Done" }, icon("check"));
    check.addEventListener("click", (e) => {
      e.stopPropagation();
      setDone(t, !t.done);
    });
    const link = t.link
      ? h("span", { class: "plan-chip plan-link", title: `Go to ${t.link.path}:${t.link.line}` }, icon("link"), `${basename(t.link.path)}:${t.link.line}`)
      : null;
    link?.addEventListener("click", (e) => {
      e.stopPropagation();
      void openTaskLink(t);
    });
    const meta = [
      label.text ? h("span", { class: `plan-chip plan-date${label.late ? " late" : ""}`, text: label.text }) : null,
      link,
      project ? h("span", { class: "plan-chip", text: project, title: t.folder ?? "" }) : null,
      t.notes ? h("span", { class: "plan-chip", text: "≡ notes", title: t.notes }) : null,
    ].filter((x): x is HTMLElement => !!x);
    const row = h(
      "div",
      {
        class: `plan-task prio-${t.priority}${t.done ? " done" : ""}${this.expanded === t.id ? " expanded" : ""}`,
        dataset: { id: t.id },
        tabindex: "0",
        title: [t.title, t.notes].filter(Boolean).join("\n\n"),
      },
      check,
      h("div", { class: "plan-body" }, h("div", { class: "plan-title", text: t.title }), meta.length ? h("div", { class: "plan-meta" }, ...meta) : null),
      h("span", { class: "row-actions" }, this.action("close", "Delete Task", () => removeTask(t))),
    );
    row.addEventListener("click", () => this.toggleEditor(t));
    row.addEventListener("contextmenu", (e) => {
      e.preventDefault();
      showMenu(this.taskMenu(t), e.clientX, e.clientY);
    });
    row.addEventListener("keydown", (e) => {
      if (e.target !== row) return;
      if (e.key === "Enter") this.toggleEditor(t);
      else if (e.key === " ") setDone(t, !t.done);
      else if (e.key === "Delete") removeTask(t);
      else return;
      e.preventDefault();
    });
    return row;
  }

  private toggleEditor(t: PlanTask) {
    this.expanded = this.expanded === t.id ? null : t.id;
    this.render(true);
    if (this.expanded) this.list.querySelector<HTMLInputElement>(".plan-editor .plan-edit-title")?.focus();
  }

  private taskMenu(t: PlanTask): MenuItem[] {
    const now = new Date();
    const dateItems = (field: "due" | "start"): MenuItem[] => [
      { label: "Today", action: () => updateTask(t, { [field]: parseDateWord("today", now)! }) },
      { label: "Tomorrow", action: () => updateTask(t, { [field]: parseDateWord("tomorrow", now)! }) },
      { label: "Next Monday", action: () => updateTask(t, { [field]: parseDateWord("mon", now)! }) },
      { label: "In a Week", action: () => updateTask(t, { [field]: parseDateWord("+1w", now)! }) },
      "-",
      { label: field === "due" ? "Remove Deadline" : "Remove Start Date", disabled: !t[field], action: () => updateTask(t, { [field]: "" }) },
    ];
    return [
      { label: "Edit", action: () => this.reveal(t) },
      { label: t.done ? "Mark as Not Done" : "Mark as Done", action: () => setDone(t, !t.done) },
      "-",
      { label: "Deadline", submenu: dateItems("due") },
      { label: "Start Date", submenu: dateItems("start") },
      { label: "Priority", submenu: (["high", "normal", "low"] as Priority[]).map((p) => ({ label: PRIORITY_LABEL[p], checked: t.priority === p, action: () => updateTask(t, { priority: p }) })) },
      "-",
      { label: "Go to Code", disabled: !t.link, action: () => void openTaskLink(t) },
      { label: "Copy Title", action: () => void navigator.clipboard.writeText(t.title) },
      "-",
      { label: "Delete", action: () => removeTask(t) },
    ];
  }

  /** The in-place editor of a task; every change is saved as it is made. */
  private editor(t: PlanTask): HTMLElement {
    const close = () => {
      this.expanded = null;
      this.render(true);
      this.list.querySelector<HTMLElement>(`.plan-task[data-id="${t.id}"]`)?.focus();
    };
    const title = h("input", { class: "input plan-edit-title", value: t.title, placeholder: "Title", spellcheck: "false" }) as HTMLInputElement;
    title.addEventListener("input", () => title.value.trim() && updateTask(t, { title: title.value.trim() }));
    const notes = h("textarea", { class: "input plan-edit-notes", placeholder: "Notes", rows: "3", spellcheck: "false" }) as HTMLTextAreaElement;
    notes.value = t.notes;
    notes.addEventListener("input", () => updateTask(t, { notes: notes.value }));

    const priority = h("select", { class: "input" }, ...(["high", "normal", "low"] as Priority[]).map((p) => h("option", { value: p, text: PRIORITY_LABEL[p], selected: t.priority === p }))) as HTMLSelectElement;
    priority.addEventListener("change", () => updateTask(t, { priority: priority.value as Priority }));

    const folder = settings.session.folder;
    const project = folder
      ? (h(
          "select",
          { class: "input" },
          h("option", { value: "", text: "All projects", selected: !t.folder }),
          h("option", { value: folder, text: `This project (${basename(folder)})`, selected: !!t.folder && t.folder.toLowerCase() === folder.toLowerCase() }),
          t.folder && t.folder.toLowerCase() !== folder.toLowerCase() ? h("option", { value: t.folder, text: basename(t.folder), selected: true }) : null,
        ) as HTMLSelectElement)
      : null;
    project?.addEventListener("change", () => updateTask(t, { folder: project.value || null }));

    const link = t.link
      ? h(
          "div",
          { class: "plan-edit-row" },
          h("span", { class: "plan-edit-label", text: "Code" }),
          h("a", { class: "plan-edit-link", text: `${folder ? relativePath(folder, t.link.path) : t.link.path}:${t.link.line}`, title: t.link.path, onclick: () => void openTaskLink(t) }),
          h("button", { class: "icon-button", title: "Unlink", onclick: () => (updateTask(t, { link: undefined }), this.render(true)) }, icon("close")),
        )
      : null;

    const form = h(
      "div",
      { class: "plan-editor" },
      title,
      notes,
      this.dateField("Start", t.start, (v) => updateTask(t, { start: v })),
      this.dateField("Deadline", t.due, (v) => updateTask(t, { due: v })),
      h("div", { class: "plan-edit-row" }, h("span", { class: "plan-edit-label", text: "Priority" }), priority),
      project ? h("div", { class: "plan-edit-row" }, h("span", { class: "plan-edit-label", text: "Show in" }), project) : null,
      link,
      h(
        "div",
        { class: "plan-edit-buttons" },
        h("button", { class: "button", text: t.done ? "Reopen" : "Done", title: t.done ? "Mark as not done" : "Mark as done", onclick: () => (setDone(t, !t.done), close()) }),
        h("button", { class: "button secondary", text: "Delete", onclick: () => ((this.expanded = null), removeTask(t), this.render(true)) }),
        h("span", { style: { flex: "1" } }),
        h("button", { class: "button secondary", text: "Close", onclick: close }),
      ),
    );
    form.addEventListener("keydown", (e) => {
      if (e.key === "Escape") {
        e.preventDefault();
        close();
      } else if (e.key === "Enter" && e.target === title) close();
    });
    return form;
  }

  /** Date + optional time inputs, with quick picks. */
  private dateField(label: string, value: string, onChange: (v: string) => void): HTMLElement {
    const date = h("input", { class: "input", type: "date", value: value.slice(0, 10) }) as HTMLInputElement;
    const time = h("input", { class: "input plan-time", type: "time", value: value.slice(11, 16), title: "Time (optional)" }) as HTMLInputElement;
    const emit = () => onChange(date.value ? (time.value ? `${date.value}T${time.value}` : date.value) : "");
    date.addEventListener("change", () => {
      if (!date.value) time.value = "";
      emit();
    });
    time.addEventListener("change", () => date.value && emit());
    const pick = (text: string, word: string) =>
      h("button", {
        class: "plan-pick",
        text,
        onclick: () => {
          date.value = parseDateWord(word, new Date())!;
          emit();
        },
      });
    const clear = h("button", { class: "icon-button", title: `Remove ${label.toLowerCase()}`, onclick: () => ((date.value = ""), (time.value = ""), emit()) }, icon("close"));
    return h(
      "div",
      { class: "plan-edit-date" },
      h("div", { class: "plan-edit-label", text: label }),
      h("div", { class: "plan-edit-row" }, date, time, clear),
      h("div", { class: "plan-picks" }, pick("Today", "today"), pick("Tomorrow", "tomorrow"), pick("Mon", "mon"), pick("+1 week", "+1w")),
    );
  }
}
