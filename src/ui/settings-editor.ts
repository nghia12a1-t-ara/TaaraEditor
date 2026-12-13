// Settings editor (File → Preferences → Settings, Ctrl+,): VS Code-style searchable list of
// Taara's settings and the settings contributed by extensions. Changes apply immediately.
import { applyExplorerIntegration } from "../shell-integration";
import { editors, type ExtraTab } from "../editor-manager";
import { extensionConfigDefault, extensionConfigSchema, extensionConfigValue, setExtensionConfig } from "../ext-host";
import { defaultSetting, saveSettings, settings } from "../settings";
import { h } from "./dom";

type Kind = "boolean" | "number" | "string" | "enum" | "numberList" | "json" | "action";

export interface SettingDef {
  /** Dotted path in Taara's settings ("editor.rulers"), or the extension setting key. */
  key: string;
  category: string;
  title: string;
  description: string;
  kind: Kind;
  options?: { value: string; label: string }[];
  min?: number;
  max?: number;
  /** For "action": button label and what it does. */
  button?: string;
  run?: () => void;
  /** Extension settings live in settings.extConfig (flat keys). */
  extension?: { get: () => unknown; set: (v: unknown) => void; default: unknown };
  /** Called after the value changed. */
  changed?: () => void;
}

export interface SettingsEditorDeps {
  /** Apply editor options after a change (preferences.ts). */
  applyEditorOptions: () => void;
  exec: (commandId: string) => void;
}

const enumOf = (...values: [string, string][]) => values.map(([value, label]) => ({ value, label }));

function builtinSettings(d: SettingsEditorDeps): SettingDef[] {
  const editor = (key: string, title: string, description: string, kind: Kind, extra: Partial<SettingDef> = {}): SettingDef => ({ key, category: "Text Editor", title, description, kind, changed: d.applyEditorOptions, ...extra });
  const files = (key: string, title: string, description: string, kind: Kind, extra: Partial<SettingDef> = {}): SettingDef => ({ key, category: "Files", title, description, kind, ...extra });
  return [
    editor("fontFamily", "Font Family", "Font of the editor, as a CSS font list.", "string"),
    editor("fontSize", "Font Size", "Font size in pixels (also Ctrl+= / Ctrl+-).", "number", { min: 6, max: 72 }),
    editor("editor.fontLigatures", "Font Ligatures", "Combine character sequences such as -> or != into ligatures, for fonts that have them (Cascadia Code, Fira Code).", "boolean"),
    editor("tabSize", "Tab Size", "Spaces a tab is equal to. .editorconfig files override it for the files they cover.", "number", { min: 1, max: 16 }),
    editor("insertSpaces", "Insert Spaces", "Insert spaces when pressing Tab.", "boolean"),
    editor("wordWrap", "Word Wrap", "Wrap long lines at the window edge (Alt+Z).", "boolean"),
    editor("renderWhitespace", "Show All Characters", "Show spaces, tabs and line endings (Notepad++'s Show All Characters).", "boolean"),
    editor("minimap", "Minimap", "Show the minimap.", "boolean"),
    editor("editor.rulers", "Rulers", "Vertical rulers after these columns, comma-separated (for example 80, 120).", "numberList"),
    editor("editor.bookmarkOnLineNumberClick", "Bookmark on Line Number Click", "A click on a line number toggles a bookmark on that line (dragging over the line numbers still selects lines).", "boolean"),
    editor("editor.lineNumbers", "Line Numbers", "How line numbers are shown.", "enum", { options: enumOf(["on", "On"], ["off", "Off"], ["relative", "Relative to the cursor"]) }),
    editor("editor.renderLineHighlight", "Current Line Highlight", "How the line with the cursor is highlighted.", "enum", { options: enumOf(["line", "Line"], ["gutter", "Gutter"], ["all", "Line and gutter"], ["none", "None"]) }),
    editor("editor.cursorStyle", "Cursor Style", "Shape of the cursor.", "enum", { options: enumOf(["line", "Line"], ["block", "Block"], ["underline", "Underline"], ["line-thin", "Thin line"], ["block-outline", "Block outline"], ["underline-thin", "Thin underline"]) }),
    editor("editor.cursorBlinking", "Cursor Blinking", "Cursor animation.", "enum", { options: enumOf(["blink", "Blink"], ["smooth", "Smooth"], ["phase", "Phase"], ["expand", "Expand"], ["solid", "Solid (no blinking)"]) }),
    editor("editor.stickyScroll", "Sticky Scroll", "Keep the enclosing function / block headers at the top while scrolling.", "boolean"),
    editor("editor.bracketPairColorization", "Bracket Pair Colorization", "Color matching brackets by nesting level.", "boolean"),
    editor("editor.autoClosingBrackets", "Auto Closing Brackets", "Insert the closing bracket when typing an opening one.", "enum", { options: enumOf(["always", "Always"], ["languageDefined", "Language defined"], ["beforeWhitespace", "Before whitespace only"], ["never", "Never"]) }),
    editor("editor.multiCursorModifier", "Multi-Cursor Modifier", "Key to hold while clicking to add a cursor (the other one opens definitions).", "enum", { options: enumOf(["alt", "Alt"], ["ctrlCmd", "Ctrl"]) }),
    editor("editor.scrollBeyondLastLine", "Scroll Beyond Last Line", "Allow scrolling past the last line.", "boolean"),
    editor("editor.smoothScrolling", "Smooth Scrolling", "Animate scrolling.", "boolean"),
    editor("editor.mouseWheelZoom", "Mouse Wheel Zoom", "Zoom the font with Ctrl + mouse wheel.", "boolean"),
    editor("editor.formatOnPaste", "Format On Paste", "Format pasted text (needs a formatter, such as clangd for C/C++).", "boolean"),
    files("editor.formatOnSave", "Format On Save", "Format the file when saving it (not on automatic saves). Needs a formatter, such as clangd for C/C++.", "boolean"),
    files("files.autoSave", "Auto Save", "Save files automatically.", "enum", { options: enumOf(["off", "Off"], ["afterDelay", "After a delay"], ["onFocusChange", "When the editor loses focus"], ["onWindowChange", "When the window loses focus"]) }),
    files("files.autoSaveDelay", "Auto Save Delay", "Milliseconds after the last change before saving, with Auto Save set to \"After a delay\".", "number", { min: 100, max: 600000 }),
    files("files.trimTrailingWhitespace", "Trim Trailing Whitespace", "Remove spaces and tabs at the end of lines when saving (not in Markdown files).", "boolean"),
    files("files.insertFinalNewline", "Insert Final Newline", "End the file with a line break when saving.", "boolean"),
    files("files.trimFinalNewlines", "Trim Final Newlines", "Remove extra empty lines at the end of the file when saving.", "boolean"),
    files("files.eol", "End of Line", "Line ending of new files.", "enum", { options: enumOf(["auto", "Auto (CRLF on Windows)"], ["\n", "LF"], ["\r\n", "CRLF"]) }),
    files("editor.editorConfig", "EditorConfig", "Apply .editorconfig files: indentation, line endings, trailing whitespace and final newline of the files they cover.", "boolean", { changed: d.applyEditorOptions }),
    files("hotExit", "Hot Exit", "Quit without asking about unsaved changes: they are backed up and restored on the next start.", "boolean"),
    { key: "theme", category: "Workbench", title: "Color Theme", description: "Colors of the editor and the window.", kind: "action", button: "Change Color Theme…", run: () => d.exec("view.theme") },
    { key: "iconTheme", category: "Workbench", title: "File Icon Theme", description: "Icons of files and folders.", kind: "action", button: "Change File Icon Theme…", run: () => d.exec("view.iconTheme") },
    { key: "keybindings", category: "Workbench", title: "Keyboard Shortcuts", description: "Change the keys of any command.", kind: "action", button: "Open Keyboard Shortcuts", run: () => d.exec("view.keybindings") },
    {
      key: "explorerContextMenu",
      category: "Workbench",
      title: "Windows Explorer Context Menu",
      description: 'Add "Edit with Taara Editor" to files, "Open with Taara Editor" to folders (also on the empty space of a folder), and Taara to the "Open with" list of every file. On Windows 11 the first two are under "Show more options".',
      kind: "boolean",
      changed: () => void applyExplorerIntegration(true),
    },
    { key: "update.checkOnStartup", category: "Workbench", title: "Check for Updates", description: "Look for a new Taara version a few seconds after starting.", kind: "boolean" },
    { key: "terminal.defaultShell", category: "Terminal", title: "Default Shell", description: "Shell of new terminals (PowerShell, Command Prompt, Git Bash...). Empty: the first one found.", kind: "string" },
    { key: "serial.dataBits", category: "Serial Monitor", title: "Data Bits", description: "Data bits of the ports the Serial Monitor opens (8 for almost every board).", kind: "number", min: 5, max: 8 },
    { key: "serial.parity", category: "Serial Monitor", title: "Parity", description: "Parity bit of the serial ports.", kind: "enum", options: enumOf(["none", "None"], ["even", "Even"], ["odd", "Odd"]) },
    { key: "serial.stopBits", category: "Serial Monitor", title: "Stop Bits", description: "Stop bits of the serial ports.", kind: "number", min: 1, max: 2 },
    { key: "serial.flow", category: "Serial Monitor", title: "Flow Control", description: "Hardware (RTS/CTS) or software (XON/XOFF) flow control.", kind: "enum", options: enumOf(["none", "None"], ["hardware", "Hardware (RTS/CTS)"], ["software", "Software (XON/XOFF)"]) },
    { key: "serial.dtr", category: "Serial Monitor", title: "Assert DTR", description: "Set DTR when a port opens. USB CDC firmware often waits for it; boards with DTR wired to reset may need it off.", kind: "boolean" },
    { key: "serial.rts", category: "Serial Monitor", title: "Assert RTS", description: "Set RTS when a port opens (ignored with hardware flow control).", kind: "boolean" },
    { key: "serial.echo", category: "Serial Monitor", title: "Echo Sent Text", description: "Show what you send from the input line in the output.", kind: "boolean" },
    { key: "planning.remindDaysBefore", category: "Planning", title: "Remind Before Deadline", description: "Days before a task's deadline to show a \"due soon\" reminder (0 = only on the day).", kind: "number", min: 0, max: 30 },
    { key: "planning.systemNotifications", category: "Planning", title: "Windows Notifications", description: "When Taara is in the background, also show reminders as Windows notifications and flash the taskbar button.", kind: "boolean" },
    { key: "clangd.enabled", category: "C/C++", title: "clangd", description: "Use clangd for C/C++ completion, errors, hover and formatting.", kind: "boolean", changed: () => d.exec("clangd.restart") },
    { key: "clangd.path", category: "C/C++", title: "clangd Path", description: "clangd.exe to use. Empty: find it automatically.", kind: "string", changed: () => d.exec("clangd.restart") },
    { key: "extensionHost.enabled", category: "Extensions", title: "Run Extension Code", description: "Run the code of installed extensions (Node.js extension host). Takes effect after Developer: Reload Window.", kind: "boolean" },
  ];
}

const getPath = (key: string): unknown => key.split(".").reduce<any>((o, k) => (o == null ? undefined : o[k]), settings);
function setPath(key: string, value: unknown) {
  const parts = key.split(".");
  const last = parts.pop()!;
  const obj = parts.reduce<any>((o, k) => (o[k] ??= {}), settings);
  obj[last] = value;
}

const valueOf = (s: SettingDef) => (s.extension ? s.extension.get() : getPath(s.key));
const defaultOf = (s: SettingDef) => (s.extension ? s.extension.default : defaultSetting(s.key));
const isModified = (s: SettingDef) => s.kind !== "action" && JSON.stringify(valueOf(s) ?? null) !== JSON.stringify(defaultOf(s) ?? null);

let tab: ExtraTab | null = null;
let deps: SettingsEditorDeps;
let searchInput: HTMLInputElement;
let listEl: HTMLElement;
let navEl: HTMLElement;
let countEl: HTMLElement;
let modifiedOnly: HTMLInputElement;

export function initSettingsEditor(d: SettingsEditorDeps) {
  deps = d;
}

function update(s: SettingDef, value: unknown) {
  if (s.extension) s.extension.set(value);
  else {
    setPath(s.key, value);
    saveSettings();
  }
  s.changed?.();
}

function control(s: SettingDef): HTMLElement {
  const v = valueOf(s);
  switch (s.kind) {
    case "boolean": {
      const box = h("input", { type: "checkbox" }) as HTMLInputElement;
      box.checked = !!v;
      box.addEventListener("change", () => {
        update(s, box.checked);
        render();
      });
      return h("label", { class: "setting-check" }, box, h("span", { text: s.description }));
    }
    case "enum": {
      const sel = h("select", { class: "setting-input" }, ...(s.options ?? []).map((o) => h("option", { value: o.value, text: o.label }))) as HTMLSelectElement;
      sel.value = String(v ?? "");
      sel.addEventListener("change", () => {
        update(s, sel.value);
        render();
      });
      return sel;
    }
    case "number":
    case "string":
    case "numberList":
    case "json": {
      const text = s.kind === "numberList" ? ((v as number[]) ?? []).join(", ") : s.kind === "json" ? JSON.stringify(v ?? null) : String(v ?? "");
      const input = h("input", { class: "setting-input", type: s.kind === "number" ? "number" : "text", value: text, spellcheck: "false" }) as HTMLInputElement;
      if (s.min !== undefined) input.min = String(s.min);
      if (s.max !== undefined) input.max = String(s.max);
      const error = h("div", { class: "setting-error" });
      const commit = () => {
        let value: unknown = input.value;
        error.textContent = "";
        if (s.kind === "number") {
          const n = Number(input.value);
          if (input.value.trim() === "" || Number.isNaN(n) || (s.min !== undefined && n < s.min) || (s.max !== undefined && n > s.max)) {
            error.textContent = `Enter a number${s.min !== undefined ? ` from ${s.min}` : ""}${s.max !== undefined ? ` to ${s.max}` : ""}.`;
            return;
          }
          value = n;
        } else if (s.kind === "numberList") {
          const parts = input.value.split(/[,\s]+/).filter(Boolean);
          if (parts.some((p) => !/^\d+$/.test(p))) {
            error.textContent = "Enter column numbers separated by commas, for example 80, 120.";
            return;
          }
          value = parts.map(Number);
        } else if (s.kind === "json") {
          try {
            value = JSON.parse(input.value);
          } catch (e) {
            error.textContent = `Not valid JSON: ${(e as Error).message}`;
            return;
          }
        }
        if (JSON.stringify(value) === JSON.stringify(valueOf(s))) return;
        update(s, value);
        render();
      };
      input.addEventListener("change", commit);
      input.addEventListener("keydown", (e) => {
        if (e.key === "Enter") commit();
      });
      return h("div", {}, input, error);
    }
    case "action":
      return h("button", { class: "setting-button", text: s.button ?? "Open", onclick: () => s.run?.() });
  }
}

function row(s: SettingDef) {
  const modified = isModified(s);
  const reset = h("button", {
    class: "icon-button setting-reset",
    title: "Reset to default",
    text: "↺",
    onclick: () => {
      update(s, structuredClone(defaultOf(s)));
      render();
    },
  });
  return h(
    "div",
    { class: `setting-row${modified ? " modified" : ""}`, dataset: { key: s.key } },
    h("div", { class: "setting-title" }, h("span", { class: "setting-cat", text: `${s.category}: ` }), h("span", { text: s.title }), modified ? reset : null),
    s.kind === "boolean" ? null : h("div", { class: "setting-desc", text: s.description }),
    h("div", { class: "setting-key", text: s.key }),
    control(s),
  );
}

/** "claudeCode.useTerminal" -> "Use Terminal". */
function humanize(key: string) {
  const last = key.split(".").pop() ?? key;
  return last.replace(/([a-z0-9])([A-Z])/g, "$1 $2").replace(/[_-]+/g, " ").replace(/^./, (c) => c.toUpperCase());
}

/** Markdown descriptions read as plain text: drop links' targets, code ticks and emphasis. */
const plain = (md: string) => md.replace(/\[([^\]]*)\]\([^)]*\)/g, "$1").replace(/[`*_]/g, "").replace(/#([\w.-]+)#/g, "$1");

/** Settings contributed by installed extensions (contributes.configuration). */
function extensionSettings(): SettingDef[] {
  return extensionConfigSchema().map(({ extension, key, schema }) => {
    const types: string[] = (Array.isArray(schema.type) ? schema.type : [schema.type]).filter((t: unknown) => t && t !== "null");
    const type = types.length === 1 ? types[0] : "";
    const kind: Kind = Array.isArray(schema.enum) && type === "string" ? "enum" : type === "boolean" ? "boolean" : type === "number" || type === "integer" ? "number" : type === "string" ? "string" : "json";
    const labels: string[] = schema.enumItemLabels ?? [];
    const descs: string[] = schema.enumDescriptions ?? schema.markdownEnumDescriptions ?? [];
    return {
      key,
      category: extension,
      title: humanize(key),
      description: plain(String(schema.markdownDescription ?? schema.description ?? "")),
      kind,
      min: typeof schema.minimum === "number" ? schema.minimum : undefined,
      max: typeof schema.maximum === "number" ? schema.maximum : undefined,
      options: kind === "enum" ? (schema.enum as unknown[]).map((v, i) => ({ value: String(v), label: labels[i] ?? (descs[i] ? `${v} — ${plain(descs[i])}` : String(v)) })) : undefined,
      extension: { get: () => extensionConfigValue(key), set: (v) => setExtensionConfig(key, v), default: extensionConfigDefault(key) },
    };
  });
}

function all(): SettingDef[] {
  return [...builtinSettings(deps), ...extensionSettings()];
}

function render() {
  if (!tab) return;
  const q = searchInput.value.trim().toLowerCase();
  const words = q.split(/\s+/).filter(Boolean);
  const shown = all().filter((s) => {
    if (modifiedOnly.checked && !isModified(s)) return false;
    const hay = `${s.category} ${s.title} ${s.description} ${s.key}`.toLowerCase();
    return words.every((w) => hay.includes(w));
  });
  const scroll = listEl.scrollTop;
  const cats = [...new Set(shown.map((s) => s.category))];
  listEl.replaceChildren(
    ...cats.flatMap((c) => [h("h2", { class: "setting-group", text: c, dataset: { cat: c } }), ...shown.filter((s) => s.category === c).map(row)]),
    ...(shown.length ? [] : [h("div", { class: "setting-empty", text: "No settings found." })]),
  );
  listEl.scrollTop = scroll;
  countEl.textContent = q || modifiedOnly.checked ? `${shown.length} setting${shown.length === 1 ? "" : "s"} found` : "";
  navEl.replaceChildren(
    ...cats.map((c) =>
      h("div", {
        class: "setting-nav-item",
        text: c,
        onclick: () => listEl.querySelector<HTMLElement>(`[data-cat="${CSS.escape(c)}"]`)?.scrollIntoView({ block: "start" }),
      }),
    ),
  );
}

/** Open the Settings tab, optionally searching for `query` (an extension's setting id, a word...). */
export function openSettingsEditor(query = "") {
  if (!tab) {
    searchInput = h("input", { class: "setting-search", placeholder: "Search settings", spellcheck: "false" }) as HTMLInputElement;
    modifiedOnly = h("input", { type: "checkbox" }) as HTMLInputElement;
    countEl = h("span", { class: "setting-count" });
    listEl = h("div", { class: "setting-list" });
    navEl = h("div", { class: "setting-nav" });
    searchInput.addEventListener("input", () => render());
    modifiedOnly.addEventListener("change", () => render());
    const el = h(
      "div",
      { class: "settings-editor" },
      h("div", { class: "setting-header" }, searchInput, h("div", { class: "setting-header-row" }, h("label", { class: "setting-check" }, modifiedOnly, h("span", { text: "Modified only" })), countEl)),
      h("div", { class: "setting-body" }, navEl, listEl),
    );
    tab = {
      id: "taara.settings",
      title: "Settings",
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
