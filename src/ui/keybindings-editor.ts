// Keyboard Shortcuts editor (File → Preferences → Keyboard Shortcuts, Ctrl+K Ctrl+S): every
// command with its key, searchable by name, id or key. Double-click a row (or press Enter) to
// record a new key; changes are stored in settings.keybindings and apply at once.
import { editors, type ExtraTab } from "../editor-manager";
import { comboFromEvent, displayCombo, needsModifier, normalizeBinding } from "../keys";
import { h } from "./dom";
import { fuzzyScore } from "./quickpick";

export interface KeybindingEntry {
  id: string;
  label: string;
  /** Effective key (display form), if any. */
  key?: string;
  defaultKey?: string;
  /** The user changed or removed the key. */
  user: boolean;
}

export interface KeybindingsEditorDeps {
  list: () => KeybindingEntry[];
  /** key: new key in display form, "" removes the key, null resets to the default. */
  setKey: (id: string, key: string | null) => void;
}

let deps: KeybindingsEditorDeps;
let tab: ExtraTab | null = null;
let searchInput: HTMLInputElement;
let body: HTMLElement;
let countEl: HTMLElement;
let selectedId: string | null = null;

export function initKeybindingsEditor(d: KeybindingsEditorDeps) {
  deps = d;
}

/** Ask for a key combination; resolves to its display form, or null if cancelled. */
function recordKey(entry: KeybindingEntry): Promise<string | null> {
  return new Promise((resolve) => {
    let norm = "";
    const shown = h("div", { class: "key-capture-key", text: "Press the keys…" });
    const note = h("div", { class: "key-capture-note" });
    const box = h(
      "div",
      { class: "quickpick key-capture-box" },
      h("div", { class: "key-capture-title", text: `Press the desired key combination for "${entry.label}", then press Enter. Escape cancels.` }),
      shown,
      note,
    );
    const backdrop = h("div", { class: "quickpick-backdrop key-capture" }, box);
    const close = (v: string | null) => {
      window.removeEventListener("keydown", onKey, true);
      backdrop.remove();
      resolve(v);
    };
    const onKey = (e: KeyboardEvent) => {
      e.preventDefault();
      e.stopPropagation();
      const combo = comboFromEvent(e);
      if (!combo) return;
      if (combo === "escape") return close(null);
      if (combo === "enter") {
        if (!norm) return;
        if (needsModifier(norm)) {
          note.textContent = "Use Ctrl or Alt with this key (on its own it types text or moves the cursor).";
          return;
        }
        return close(displayCombo(norm));
      }
      norm = combo;
      shown.textContent = displayCombo(norm);
      const others = deps.list().filter((c) => c.id !== entry.id && c.key && normalizeBinding(c.key) === norm);
      note.textContent = others.length ? `Also used by: ${others.map((c) => c.label).join(", ")}. The key will run only one of them.` : "";
    };
    window.addEventListener("keydown", onKey, true);
    backdrop.addEventListener("mousedown", (e) => {
      if (e.target === backdrop) close(null);
    });
    document.body.append(backdrop);
  });
}

async function change(entry: KeybindingEntry) {
  const key = await recordKey(entry);
  if (key === null) return;
  deps.setKey(entry.id, key === entry.defaultKey ? null : key);
  selectedId = entry.id;
  render();
}

function row(c: KeybindingEntry, dupes: Map<string, number>) {
  const norm = c.key ? normalizeBinding(c.key) : "";
  const conflict = norm && (dupes.get(norm) ?? 0) > 1;
  const tr = h(
    "tr",
    { class: `kb-row${c.user ? " modified" : ""}${c.id === selectedId ? " selected" : ""}`, tabindex: "0", dataset: { id: c.id } },
    h(
      "td",
      { class: "kb-actions" },
      h("button", { class: "icon-button", title: "Change Keybinding", text: "✎", onclick: () => change(c) }),
      c.key ? h("button", { class: "icon-button", title: "Remove Keybinding", text: "✕", onclick: () => (deps.setKey(c.id, ""), render()) }) : null,
      c.user ? h("button", { class: "icon-button", title: "Reset Keybinding", text: "↺", onclick: () => (deps.setKey(c.id, null), render()) }) : null,
    ),
    h("td", { class: "kb-label" }, h("div", { text: c.label }), h("div", { class: "kb-id", text: c.id })),
    h("td", { class: "kb-key" }, c.key ? h("kbd", { text: c.key }) : h("span", { class: "kb-none", text: "—" }), conflict ? h("span", { class: "kb-conflict", title: "Another command uses this key", text: " ⚠" }) : null),
    h("td", { class: "kb-source", text: c.user ? (c.key ? "User" : "Removed") : c.key ? "Default" : "" }),
  );
  tr.addEventListener("click", () => {
    selectedId = c.id;
    body.querySelectorAll(".kb-row.selected").forEach((r) => r.classList.remove("selected"));
    tr.classList.add("selected");
  });
  tr.addEventListener("dblclick", () => change(c));
  tr.addEventListener("keydown", (e) => {
    if (e.key === "Enter") change(c);
    else if (e.key === "Delete" && c.key) (deps.setKey(c.id, ""), render());
  });
  return tr;
}

function render() {
  if (!tab) return;
  const q = searchInput.value.trim();
  const all = deps.list();
  const dupes = new Map<string, number>();
  for (const c of all) if (c.key) dupes.set(normalizeBinding(c.key), (dupes.get(normalizeBinding(c.key)) ?? 0) + 1);
  // Quoted search ("ctrl+s") matches keys exactly, like VS Code.
  const exactKey = /^".*"$/.test(q) ? normalizeBinding(q.slice(1, -1)) : null;
  const shown = all
    .map((c) => {
      if (!q) return { c, score: 0 };
      if (exactKey !== null) return { c, score: c.key && normalizeBinding(c.key) === exactKey ? 1 : null };
      const keyMatch = c.key && c.key.toLowerCase().includes(q.toLowerCase()) ? 1 : null;
      const score = Math.max(fuzzyScore(q, c.label) ?? -Infinity, c.id.toLowerCase().includes(q.toLowerCase()) ? 0 : -Infinity, keyMatch ?? -Infinity);
      return { c, score: score === -Infinity ? null : score };
    })
    .filter((x): x is { c: KeybindingEntry; score: number } => x.score !== null)
    .sort((a, b) => (q ? b.score - a.score : 0) || a.c.label.localeCompare(b.c.label))
    .map((x) => x.c);
  const scroll = body.parentElement!.scrollTop;
  body.replaceChildren(...shown.map((c) => row(c, dupes)));
  body.parentElement!.scrollTop = scroll;
  countEl.textContent = `${shown.length} of ${all.length} commands`;
}

export function openKeybindingsEditor(query = "") {
  if (!tab) {
    searchInput = h("input", { class: "setting-search", placeholder: 'Search by command or key (use quotes for an exact key: "ctrl+s")', spellcheck: "false" }) as HTMLInputElement;
    countEl = h("span", { class: "setting-count" });
    body = h("tbody", {});
    searchInput.addEventListener("input", () => render());
    searchInput.addEventListener("keydown", (e) => {
      if (e.key === "ArrowDown") {
        e.preventDefault();
        (body.querySelector(".kb-row") as HTMLElement | null)?.focus();
      }
    });
    const el = h(
      "div",
      { class: "settings-editor keybindings-editor" },
      h("div", { class: "setting-header" }, searchInput, h("div", { class: "setting-header-row" }, h("span", { text: "Double-click a command to change its key." }), countEl)),
      h("div", { class: "kb-scroll" }, h("table", { class: "kb-table" }, h("thead", {}, h("tr", {}, h("th", {}), h("th", { text: "Command" }), h("th", { text: "Keybinding" }), h("th", { text: "Source" }))), body)),
    );
    el.addEventListener("keydown", (e) => {
      const rowEl = (e.target as HTMLElement).closest?.(".kb-row") as HTMLElement | null;
      if (!rowEl) return;
      if (e.key === "ArrowDown" || e.key === "ArrowUp") {
        e.preventDefault();
        const next = (e.key === "ArrowDown" ? rowEl.nextElementSibling : rowEl.previousElementSibling) as HTMLElement | null;
        if (next) {
          next.focus();
          next.click();
        } else if (e.key === "ArrowUp") searchInput.focus();
      }
    });
    tab = {
      id: "taara.keybindings",
      title: "Keyboard Shortcuts",
      el,
      onClose: () => {
        const t = tab!;
        tab = null;
        editors.removeExtraTab(t);
      },
      onVisibility: (visible) => {
        if (visible) render();
      },
    };
    editors.addExtraTab(tab, true);
  } else editors.activateExtra(tab);
  searchInput.value = query;
  render();
  setTimeout(() => searchInput.focus(), 0);
}
