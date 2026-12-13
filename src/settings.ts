// User settings + session state, persisted as JSON by the Rust side.
import { api } from "./api";
import type { PlanTask } from "./planning-core";

export interface SearchSettings {
  query: string;
  replace: string;
  include: string;
  exclude: string;
  caseSensitive: boolean;
  wholeWord: boolean;
  isRegex: boolean;
  preserveCase: boolean;
  showReplace: boolean;
  showDetails: boolean;
  onlyOpenEditors: boolean;
  useIgnoreFiles: boolean;
}

/** Editor preferences (Settings UI → Text Editor), applied by preferences.ts. */
export interface EditorPrefs {
  rulers: number[];
  lineNumbers: "on" | "off" | "relative";
  renderLineHighlight: "line" | "gutter" | "all" | "none";
  cursorStyle: "line" | "block" | "underline" | "line-thin" | "block-outline" | "underline-thin";
  cursorBlinking: "blink" | "smooth" | "phase" | "expand" | "solid";
  fontLigatures: boolean;
  stickyScroll: boolean;
  bracketPairColorization: boolean;
  scrollBeyondLastLine: boolean;
  smoothScrolling: boolean;
  mouseWheelZoom: boolean;
  multiCursorModifier: "alt" | "ctrlCmd";
  autoClosingBrackets: "always" | "languageDefined" | "beforeWhitespace" | "never";
  formatOnSave: boolean;
  formatOnPaste: boolean;
  /** Apply .editorconfig files (indentation, line endings, whitespace on save). */
  editorConfig: boolean;
  /** A click on a line number toggles a bookmark (like Notepad++'s bookmark margin). */
  bookmarkOnLineNumberClick: boolean;
}

/** File handling preferences (Settings UI → Files). */
export interface FilePrefs {
  autoSave: "off" | "afterDelay" | "onFocusChange" | "onWindowChange";
  /** ms, for autoSave "afterDelay". */
  autoSaveDelay: number;
  trimTrailingWhitespace: boolean;
  insertFinalNewline: boolean;
  trimFinalNewlines: boolean;
  /** Line ending of new files: "auto" = CRLF on Windows. */
  eol: "auto" | "\n" | "\r\n";
}

/** A recorded macro step (macro.ts). */
export type MacroStep = { k: "type"; text: string } | { k: "paste"; text: string } | { k: "cmd"; id: string; args?: unknown } | { k: "taara"; id: string };

/** Serial Monitor (ui/serial-monitor.ts): the last port and its settings. */
export interface SerialSettings {
  port: string;
  baudRate: number;
  dataBits: number;
  parity: "none" | "even" | "odd";
  stopBits: number;
  flow: "none" | "hardware" | "software";
  /** DTR / RTS levels when the port opens (asserted, like PuTTY; some USB CDC firmware waits for DTR). */
  dtr: boolean;
  rts: boolean;
  lineEnding: "none" | "lf" | "cr" | "crlf";
  timestamps: boolean;
  /** Show received bytes as a hex dump. */
  hex: boolean;
  /** The input line takes hex bytes. */
  hexSend: boolean;
  /** Show what was sent in the output. */
  echo: boolean;
}

export interface PlanningSettings {
  tasks: PlanTask[];
  /** "Due soon" reminder this many days before a deadline (0 = only on the day). */
  remindDaysBefore: number;
  /** Also show a Windows notification when Taara is in the background. */
  systemNotifications: boolean;
  /** Show the tasks of the open project only, or of every project. */
  scope: "project" | "all";
  showCompleted: boolean;
}

export interface Settings {
  theme: string;
  iconTheme: string;
  fontFamily: string;
  fontSize: number;
  tabSize: number;
  insertSpaces: boolean;
  wordWrap: boolean;
  renderWhitespace: boolean;
  minimap: boolean;
  sidebarVisible: boolean;
  sidebarWidth: number;
  sidebarView: string;
  outlineVisible: boolean;
  outlineWidth: number;
  /** Activity bar items hidden from the bar (view ids, "ext:<container>", "outline"). */
  hiddenActivities: string[];
  disabledExtensions: string[];
  recentFolders: string[];
  /** Recently opened files (local or ssh://), newest first. */
  recentFiles: string[];
  /** Quit without asking about unsaved changes: they are backed up and restored on the next start. */
  hotExit: boolean;
  search: SearchSettings;
  clangd: { enabled: boolean; path: string };
  panelVisible: boolean;
  panelHeight: number;
  terminal: { defaultShell: string };
  serial: SerialSettings;
  /** Breakpoints by lower-cased file path. */
  breakpoints: Record<string, { path: string; lines: number[] }>;
  /** Debug watch expressions. */
  watch: string[];
  editor: EditorPrefs;
  files: FilePrefs;
  /** User keybindings: command id -> key ("Ctrl+Shift+K"); "" removes the default key. */
  keybindings: Record<string, string>;
  /** Saved macros (macro.ts); the last recorded one is `lastMacro`. */
  macros: { name: string; steps: MacroStep[] }[];
  lastMacro: MacroStep[];
  /** Bookmarked lines by lower-cased file path (bookmarks.ts). */
  bookmarks: Record<string, { path: string; lines: number[] }>;
  /** Planning: tasks with start / due dates and reminders (planning.ts). */
  planning: PlanningSettings;
  /** Automatic updates from GitHub Releases. */
  update: { checkOnStartup: boolean; skipVersion: string };
  /** Remote SSH: hosts connected to before (not in ~/.ssh/config), newest first. */
  remote: { recent: { target: string; identity?: string }[] };
  /** First-run welcome tour completed. */
  onboarded: boolean;
  /** Settings of VS Code extensions, flat keys (e.g. "claudeCode.useTerminal"). */
  extConfig: Record<string, unknown>;
  /** Run extension code (Node.js extension host). */
  extensionHost: { enabled: boolean; machineId: string };
  /** GitHub Copilot inline suggestions (copilot.ts). */
  copilot: { enabled: boolean };
  session: {
    folder: string | null;
    /** Multi-root workspace: the other folders, and the `.code-workspace` file if any (workspace.ts). */
    extraFolders: string[];
    workspaceFile: string | null;
    openFiles: string[];
    activeFile: string | null;
    /** Open files whose tab is pinned. */
    pinnedFiles: string[];
  };
}

const defaults: Settings = {
  theme: "taara.dark",
  iconTheme: "taara.builtin",
  fontFamily: "Consolas, 'Cascadia Mono', 'Courier New', monospace",
  fontSize: 14,
  tabSize: 4,
  insertSpaces: true,
  wordWrap: false,
  renderWhitespace: false,
  minimap: true,
  sidebarVisible: true,
  sidebarWidth: 260,
  sidebarView: "explorer",
  outlineVisible: false,
  outlineWidth: 240,
  hiddenActivities: ["debug"],
  disabledExtensions: [],
  recentFolders: [],
  recentFiles: [],
  hotExit: true,
  search: {
    query: "",
    replace: "",
    include: "",
    exclude: "",
    caseSensitive: false,
    wholeWord: false,
    isRegex: false,
    preserveCase: false,
    showReplace: false,
    showDetails: false,
    onlyOpenEditors: false,
    useIgnoreFiles: true,
  },
  clangd: { enabled: true, path: "" },
  panelVisible: false,
  panelHeight: 260,
  terminal: { defaultShell: "" },
  serial: { port: "", baudRate: 115200, dataBits: 8, parity: "none", stopBits: 1, flow: "none", dtr: true, rts: true, lineEnding: "crlf", timestamps: false, hex: false, hexSend: false, echo: true },
  breakpoints: {},
  watch: [],
  editor: {
    rulers: [],
    lineNumbers: "on",
    renderLineHighlight: "line",
    cursorStyle: "line",
    cursorBlinking: "smooth",
    fontLigatures: false,
    stickyScroll: true,
    bracketPairColorization: true,
    scrollBeyondLastLine: true,
    smoothScrolling: true,
    mouseWheelZoom: true,
    multiCursorModifier: "alt",
    autoClosingBrackets: "languageDefined",
    formatOnSave: false,
    formatOnPaste: false,
    editorConfig: true,
    bookmarkOnLineNumberClick: true,
  },
  files: { autoSave: "off", autoSaveDelay: 1000, trimTrailingWhitespace: false, insertFinalNewline: false, trimFinalNewlines: false, eol: "auto" },
  keybindings: {},
  macros: [],
  lastMacro: [],
  bookmarks: {},
  planning: { tasks: [], remindDaysBefore: 1, systemNotifications: true, scope: "project", showCompleted: true },
  update: { checkOnStartup: true, skipVersion: "" },
  remote: { recent: [] },
  onboarded: false,
  extConfig: {},
  extensionHost: { enabled: true, machineId: "" },
  copilot: { enabled: false },
  session: { folder: null, extraFolders: [], workspaceFile: null, openFiles: [], activeFile: null, pinnedFiles: [] },
};

export const settings: Settings = structuredClone(defaults);

/** The default value of a setting, by dotted path ("editor.rulers"). */
export function defaultSetting(path: string): unknown {
  return path.split(".").reduce<any>((o, k) => (o == null ? undefined : o[k]), defaults);
}

export async function loadSettings(): Promise<void> {
  try {
    const stored = (await api.loadSettings()) as Partial<Settings> | null;
    if (stored && typeof stored === "object") {
      Object.assign(settings, stored);
      settings.session = { ...defaults.session, ...(stored.session ?? {}) };
      settings.search = { ...defaults.search, ...(stored.search ?? {}) };
      settings.clangd = { ...defaults.clangd, ...(stored.clangd ?? {}) };
      settings.terminal = { ...defaults.terminal, ...(stored.terminal ?? {}) };
      settings.serial = { ...defaults.serial, ...(stored.serial ?? {}) };
      settings.planning = { ...defaults.planning, ...(stored.planning ?? {}) };
      settings.planning.tasks = [...(stored.planning?.tasks ?? [])].map((t) => ({ ...t, notified: t.notified ?? [] }));
      settings.update = { ...defaults.update, ...(stored.update ?? {}) };
      settings.remote = { ...defaults.remote, ...(stored.remote ?? {}) };
      settings.extConfig = { ...(stored.extConfig ?? {}) };
      settings.extensionHost = { ...defaults.extensionHost, ...(stored.extensionHost ?? {}) };
      settings.copilot = { ...defaults.copilot, ...(stored.copilot ?? {}) };
      settings.editor = { ...defaults.editor, ...(stored.editor ?? {}) };
      settings.files = { ...defaults.files, ...(stored.files ?? {}) };
      settings.keybindings = { ...(stored.keybindings ?? {}) };
    }
  } catch (e) {
    console.warn("Could not load settings", e);
  }
}

let timer: number | undefined;

/** Persist settings (debounced). */
export function saveSettings(immediate = false): Promise<void> {
  window.clearTimeout(timer);
  if (immediate) return api.saveSettings(settings).catch((e) => console.warn(e));
  return new Promise((resolve) => {
    timer = window.setTimeout(() => api.saveSettings(settings).catch(console.warn).finally(resolve), 400);
  });
}

export function addRecentFolder(path: string) {
  settings.recentFolders = [path, ...settings.recentFolders.filter((p) => p.toLowerCase() !== path.toLowerCase())].slice(0, 10);
}

export function addRecentFile(path: string) {
  settings.recentFiles = [path, ...settings.recentFiles.filter((p) => p.toLowerCase() !== path.toLowerCase())].slice(0, 20);
}
