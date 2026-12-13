import { getCurrentWindow } from "@tauri-apps/api/window";
import { getCurrentWebview } from "@tauri-apps/api/webview";
import { getVersion } from "@tauri-apps/api/app";
import { listen } from "@tauri-apps/api/event";
import { ask, message, open as openDialog } from "@tauri-apps/plugin-dialog";
import { monaco } from "./monaco-setup";
import { api, basename, errorMessage, relativePath, samePath } from "./api";
import { applyWorkspaceFile, closeWorkspace, isWorkspaceFile, setWorkspaceFolders, workspaceFolders, workspaceName } from "./workspace";
import { addRecentFolder, loadSettings, saveSettings, settings } from "./settings";
import { allThemes, applyTheme, onThemeScopes } from "./themes";
import { BUILTIN_ICON_THEME, NO_ICON_THEME, allIconThemes, applyIconTheme, refreshFileIcons } from "./file-icons";
import { loadExtensions } from "./extension-host";
import { editors } from "./editor-manager";
import { clearBackups, flushBackups, initHotExit, restoreBackups } from "./hot-exit";
import { initFileConflicts } from "./file-conflicts";
import { canGoBack, canGoForward, goBack, goForward, initNavHistory } from "./nav-history";
import { applyLineOp, invertCaseSelections, type LineOp } from "./line-ops";
import * as bookmarks from "./bookmarks";
import * as tokenStyles from "./token-styles";
import { compareActiveWith, compareWithSelected, selectForCompare, selectedForCompare } from "./compare";
import { editorPrefOptions } from "./preferences";
import { FAVORITE_LANGUAGES, allLanguages, languageMenu, setDocLanguage } from "./language-menu";
import { initEditorConfig, reapplyEditorConfig } from "./editorconfig";
import { initSaveParticipants } from "./save-participants";
import { initAutoSave } from "./autosave";
import * as macro from "./macro";
import { comboFromEvent, normalizeBinding } from "./keys";
import { notify } from "./ui/notifications";
import { initSettingsEditor, openSettingsEditor } from "./ui/settings-editor";
import { initKeybindingsEditor, openKeybindingsEditor } from "./ui/keybindings-editor";
import { invoke } from "@tauri-apps/api/core";
import { type SymbolKind } from "./symbols";
import { clangdDetails, clangdState, installClangd, onClangdStatus, registerClangdProviders, startClangd } from "./clangd";
import { goToWorkspaceSymbol, indexWorkspace, initIndexing, onIndexStatus, registerNavigation } from "./navigation";
import { h, icon, makeSash } from "./ui/dom";
import { installSashCorner } from "./ui/sash-corner";
import { createMenuBar, showMenu, type MenuItem } from "./ui/menu";
import { fuzzyScore, showFolderPicker, showInputBox, showQuickPick, type PickItem } from "./ui/quickpick";
import { parseSshInput } from "./ssh-command";
import { connect, connections, disconnect, isRemote, listHosts, onRemoteChange, remoteError, remotePath, setIdentityLookup, splitRemote } from "./remote";
import { Explorer } from "./ui/explorer";
import { SearchView } from "./ui/search-view";
import { ExtensionsView } from "./ui/extensions-view";
import { BookmarksView } from "./ui/bookmarks-view";
import { PlanningView } from "./ui/planning-view";
import * as planning from "./planning";
import { parseQuickAdd, titleFromLine } from "./planning-core";
import { MenuId, MenuRegistry } from "monaco-editor/esm/vs/platform/actions/common/actions.js";
import { Outline } from "./ui/outline";
import { StatusBar } from "./ui/statusbar";
import { TerminalPanel } from "./ui/terminal-panel";
import { DebugView, createDebugToolbar } from "./ui/debug-view";
import * as dbg from "./debug";
import { ScmView, closeDiff } from "./ui/scm-view";
import * as git from "./git";
import { refreshGit } from "./git";
import { SerialMonitor } from "./ui/serial-monitor";
import { buildAndFlash, configureTasks, describeConfig, onBuildStatus, runTask, taskConfig } from "./build-tasks";
import { installEolMarkers } from "./eol-markers";
import { checkForUpdates, initUpdater, onUpdateState, promptInstall, type UpdateState } from "./updater";
import { showOnboarding } from "./ui/onboarding";
import { copilotFoldersChanged, copilotMenu, copilotSignIn, copilotSignOut, initCopilot, setCopilotEnabled } from "./copilot";
import { extHostFoldersChanged, extHostThemeChanged, handleExtensionKey, refreshWebviewThemes, initExtensionHost, onExtHostStatus, restartExtensionHost, showExtensionHostLog, startExtensionHost, stopExtensionHost } from "./ext-host";
import wordWrapIcon from "./icons/word-wrap.svg?url";
import showAllIcon from "./icons/show_all_char.svg?url";
import functionListIcon from "./icons/function-list.svg?url";
import newIcon from "./icons/new.svg?url";
import openIcon from "./icons/open.svg?url";
import openFolderIcon from "./icons/open_folder.svg?url";
import saveIcon from "./icons/save.svg?url";

const $ = (id: string) => document.getElementById(id)!;
const appWindow = getCurrentWindow();

// ------------------------------------------------------------------ commands

interface Command {
  id: string;
  label: string;
  /** Effective key: the user's keybinding (settings.keybindings) or the default. Display form, e.g. "Ctrl+Shift+O". */
  key?: string;
  defaultKey?: string;
  run: () => unknown;
}

const commands = new Map<string, Command>();
const userKey = (id: string, defaultKey: string | undefined) => (id in settings.keybindings ? settings.keybindings[id] || undefined : defaultKey);
function command(id: string, label: string, key: string | undefined, run: () => unknown) {
  commands.set(id, { id, label, key: userKey(id, key), defaultKey: key, run });
}
/** Run a command (macros record the ones run while recording). */
const exec = (id: string) => {
  const c = commands.get(id);
  return c ? macro.runTaaraCommand(id, c.run) : undefined;
};
/** Commands contributed by extensions (run in the extension host). */
const extCommandIds = new Set<string>();
const keyOf = (id: string) => commands.get(id)?.key;

/** Run a Monaco editor action on the active editor. */
function editorAction(id: string) {
  if (!editors.active) return;
  editors.editor.focus();
  editors.editor.trigger("menu", id, null);
}

// ------------------------------------------------------------------ views

const explorer = new Explorer({
  openFolder: () => exec("file.openFolder"),
  addFolder: () => addFolderToWorkspace(),
  removeFolder: async (f) => {
    await setWorkspaceFolders(workspaceFolders().filter((x) => !samePath(x, f)));
    await workspaceFoldersChanged();
  },
});
const searchView = new SearchView();
const bookmarksView = new BookmarksView();
const planningView = new PlanningView();
const extensionsView = new ExtensionsView({ reload: () => reloadWindow(), codeChanged: () => restartExtensionHost(), pickTheme: () => pickTheme(), pickIconTheme: () => pickIconTheme() });
const debugActions = {
  start: () => startDebug(),
  stop: () => dbg.stopDebugging(),
  restart: () => dbg.restartDebugging(buildBeforeDebug),
  configure: () => configureDebug(),
};
const debugView = new DebugView(debugActions);
const scmView = new ScmView();
const views: Record<string, { title: string; icon: Parameters<typeof icon>[0]; el: HTMLElement; key: string }> = {
  explorer: { title: "Explorer", icon: "files", el: explorer.el, key: "Ctrl+Shift+E" },
  search: { title: "Search", icon: "search", el: searchView.el, key: "Ctrl+Shift+F" },
  scm: { title: "Source Control", icon: "sourceControl", el: scmView.el, key: "Ctrl+Shift+G" },
  debug: { title: "Run and Debug", icon: "bug", el: debugView.el, key: "Ctrl+Shift+D" },
  extensions: { title: "Extensions", icon: "extensions", el: extensionsView.el, key: "Ctrl+Shift+X" },
  bookmarks: { title: "Bookmarks", icon: "bookmark", el: bookmarksView.el, key: "Ctrl+Shift+F2" },
  planning: { title: "Planning", icon: "planning", el: planningView.el, key: "Ctrl+Alt+P" },
};

// ------------------------------------------------------------------ debugging

async function buildBeforeDebug(): Promise<boolean> {
  const r = await runTask("build", terminal);
  return r?.code === 0;
}

function startDebug() {
  terminal.clearDebugConsole();
  terminal.showView("debug");
  showView("debug");
  return dbg.startDebugging(buildBeforeDebug);
}

/** F5: start, or continue when paused. */
function debugContinueOrStart() {
  const st = dbg.debugState();
  if (st === "inactive") startDebug();
  else if (st === "stopped") dbg.continueExecution();
}

async function configureDebug() {
  await configureTasks();
  message(
    'Debug settings live in the "debug" section of .taara/tasks.json:\n\n' +
      '"debug": {\n  "server": "auto",          // auto | stlink | openocd | none\n  "target": "127.0.0.1:3333", // GDB server address when server is "none"\n  "stopAtMain": true,\n  "load": true,\n  "buildFirst": true,\n  "initCommands": []\n}\n\n' +
      'Use "server": "none" to attach to a GDB server you start yourself (J-Link, pyOCD, QEMU, Renode, a remote probe…).',
    { title: "Configure debugging", kind: "info" },
  );
}

/** Sidebar views contributed by extensions (webview views), keyed "ext:<container>". */
const extViews = new Map<string, { title: string; el: HTMLElement; onVisibility: (visible: boolean) => void; button: HTMLElement }>();
/** The view to show once its extension has registered it (restored session). */
let wantedView = "";
let shownExtView = "";

const viewEl = (name: string) => views[name]?.el ?? extViews.get(name)?.el;

function notifyExtView() {
  const now = settings.sidebarVisible && extViews.has(settings.sidebarView) ? settings.sidebarView : "";
  if (now === shownExtView) return;
  extViews.get(shownExtView)?.onVisibility(false);
  shownExtView = now;
  extViews.get(now)?.onVisibility(true);
}

function showView(name: string, toggle = false) {
  if (toggle && settings.sidebarVisible && settings.sidebarView === name) {
    setSidebarVisible(false);
    return;
  }
  settings.sidebarView = viewEl(name) ? name : "explorer";
  setSidebarVisible(true);
  // Views stay in the DOM (hidden), so webviews keep their state.
  const host = $("sidebar-content");
  const el = viewEl(settings.sidebarView)!;
  if (el.parentElement !== host) host.append(el);
  for (const c of host.children) (c as HTMLElement).style.display = c === el ? "" : "none";
  document.querySelectorAll(".activity").forEach((a) => a.classList.toggle("active", (a as HTMLElement).dataset.view === settings.sidebarView));
  if (settings.sidebarView === "extensions") extensionsView.render();
  if (settings.sidebarView === "bookmarks") bookmarksView.render();
  if (settings.sidebarView === "planning") planningView.render();
  notifyExtView();
  syncActivityBar();
  saveSettings();
}

function setSidebarVisible(v: boolean) {
  settings.sidebarVisible = v;
  $("sidebar").style.display = v ? "" : "none";
  $("sidebar-sash").style.display = v ? "" : "none";
  document.querySelectorAll(".activity").forEach((a) => a.classList.toggle("active", v && (a as HTMLElement).dataset.view === settings.sidebarView));
  notifyExtView();
  syncToolbar(); // the Bookmarks toolbar button shows whether its view is open
  syncActivityBar();
  saveSettings();
}

function addSidebarView(v: { id: string; title: string; iconCss: string; el: HTMLElement; onVisibility: (visible: boolean) => void; aliases?: string[] }) {
  removeSidebarView(v.id);
  const mask = h("span", { class: "activity-mask" });
  if (v.iconCss) mask.style.setProperty("--icon", v.iconCss);
  const button = h("button", { class: "activity", title: v.title, dataset: { view: v.id, item: v.id } }, v.iconCss ? mask : h("span", { text: v.title.slice(0, 2) }));
  button.addEventListener("click", () => showView(v.id, true));
  $("activitybar").querySelector(".activity-spacer")!.before(button);
  extViews.set(v.id, { title: v.title, el: v.el, onVisibility: v.onVisibility, button });
  syncActivityBar();
  if (wantedView === v.id || v.aliases?.includes(wantedView)) {
    wantedView = "";
    showView(v.id);
  }
}

function removeSidebarView(id: string) {
  const v = extViews.get(id);
  if (!v) return;
  if (shownExtView === id) {
    v.onVisibility(false);
    shownExtView = "";
  }
  extViews.delete(id);
  v.button.remove();
  v.el.remove();
  if (settings.sidebarView === id) {
    wantedView = id;
    showView("explorer");
  }
}

let outline: Outline;
let terminal: TerminalPanel;
let serialMonitor: SerialMonitor;
let terminalShells: { name: string; path: string; args: string[] }[] = [];
function setOutlineVisible(v: boolean) {
  settings.outlineVisible = v;
  $("outline").style.display = v ? "" : "none";
  $("outline-sash").style.display = v ? "" : "none";
  if (v) outline.refresh();
  syncToolbar();
  saveSettings();
}

// Notepad++-style toggle buttons, placed in the menu bar row to save vertical space.
const toolbarButtons: { el: HTMLElement; isOn?: () => boolean; isEnabled?: () => boolean }[] = [];
let refreshEolMarkers = () => {};

function buildToolbar() {
  const button = (id: string, title: string, iconUrl: string, opts: { colored?: boolean; isOn?: () => boolean; isEnabled?: () => boolean } = {}) => {
    // Colored SVGs (new/save/open folder) keep their own colors, like Notepad++;
    // monochrome ones are drawn as a mask so they follow the theme.
    const img = opts.colored
      ? h("img", { class: "tool-img", src: iconUrl, alt: "", draggable: "false" })
      : h("span", { class: "tool-icon", style: { maskImage: `url("${iconUrl}")`, webkitMaskImage: `url("${iconUrl}")` } });
    const el = h("button", { class: "tool-button", title: `${title}${keyOf(id) ? ` (${keyOf(id)})` : ""}`, onclick: () => exec(id) }, img);
    el.addEventListener("mousedown", (e) => e.preventDefault()); // keep focus in the editor
    toolbarButtons.push({ el, isOn: opts.isOn, isEnabled: opts.isEnabled });
    return el;
  };
  const sep = () => h("div", { class: "toolbar-sep" });
  // Build / Flash, like the Compile / Flash Programming buttons of the Python version.
  const svgButton = (id: string, title: string, name: Parameters<typeof icon>[0]) => {
    const el = h("button", { class: "tool-button tool-svg", title: `${title}${keyOf(id) ? ` (${keyOf(id)})` : ""}`, onclick: () => exec(id) }, icon(name));
    el.addEventListener("mousedown", (e) => e.preventDefault());
    toolbarButtons.push({ el, isEnabled: () => !!settings.session.folder });
    return el;
  };
  // Sidebar view toggles drawn with the theme's icons.
  const viewButton = (id: string, title: string, name: Parameters<typeof icon>[0], isOn: () => boolean) => {
    const el = h("button", { class: "tool-button tool-svg", title: `${title}${keyOf(id) ? ` (${keyOf(id)})` : ""}`, onclick: () => exec(id) }, icon(name));
    el.addEventListener("mousedown", (e) => e.preventDefault());
    toolbarButtons.push({ el, isOn });
    return el;
  };
  $("menubar").append(
    sep(),
    h(
      "div",
      { class: "toolbar" },
      button("file.new", "New File", newIcon, { colored: true }),
      button("file.open", "Open File", openIcon),
      button("file.openFolder", "Open Folder", openFolderIcon, { colored: true }),
      button("file.save", "Save", saveIcon, { colored: true, isEnabled: () => !!editors.active && (editors.isDirty(editors.active) || !editors.active.path) }),
    ),
    sep(),
    h(
      "div",
      { class: "toolbar" },
      button("view.wordWrap", "Word Wrap", wordWrapIcon, { isOn: () => settings.wordWrap }),
      button("view.whitespace", "Show All Characters", showAllIcon, { isOn: () => settings.renderWhitespace }),
      button("view.outline", "Function List", functionListIcon, { isOn: () => settings.outlineVisible }),
      viewButton("view.bookmarks", "Bookmarks", "bookmark", () => settings.sidebarVisible && settings.sidebarView === "bookmarks"),
    ),
    sep(),
    h(
      "div",
      { class: "toolbar" },
      svgButton("build.build", "Build", "build"),
      svgButton("build.flash", "Flash Programming", "flash"),
      svgButton("debug.start", "Start Debugging", "bug"),
      svgButton("debug.stop", "Stop Debugging", "stop"),
    ),
  );
  editors.on("active", syncToolbar);
  editors.on("content", syncToolbar);
  syncToolbar();
}

function syncToolbar() {
  for (const b of toolbarButtons) {
    if (b.isOn) {
      b.el.classList.toggle("checked", b.isOn());
      b.el.setAttribute("aria-pressed", String(b.isOn()));
    }
    if (b.isEnabled) (b.el as HTMLButtonElement).disabled = !b.isEnabled();
  }
}

function buildActivityBar() {
  const bar = $("activitybar");
  for (const [name, v] of Object.entries(views)) {
    const btn = h("button", { class: "activity", title: `${v.title} (${v.key})`, dataset: { view: name, item: name } }, icon(v.icon));
    btn.addEventListener("click", () => showView(name, true));
    bar.append(btn);
  }
  bar.append(h("div", { class: "activity-spacer" }));
  const outlineBtn = h("button", { class: "activity", title: "Function List", dataset: { item: "outline" } }, icon("outline"));
  outlineBtn.addEventListener("click", () => setOutlineVisible(!settings.outlineVisible));
  bar.append(outlineBtn);
  // Right-click: choose the items shown in the bar, like VS Code.
  bar.addEventListener("contextmenu", (e) => {
    e.preventDefault();
    const clicked = (e.target as HTMLElement).closest<HTMLElement>(".activity")?.dataset.item;
    showMenu(activityBarMenu(clicked), e.clientX, e.clientY);
  });
  syncActivityBar();
}

/** Every item of the activity bar, in bar order: [id, title]. */
function activityItems(): [string, string][] {
  return [...$("activitybar").querySelectorAll<HTMLElement>(".activity[data-item]")].map((b) => {
    const id = b.dataset.item!;
    return [id, views[id]?.title ?? extViews.get(id)?.title ?? (id === "outline" ? "Function List" : id)];
  });
}

function setActivityHidden(id: string, hidden: boolean) {
  const rest = settings.hiddenActivities.filter((x) => x !== id);
  settings.hiddenActivities = hidden ? [...rest, id] : rest;
  syncActivityBar();
  saveSettings();
}

function activityBarMenu(clicked?: string): MenuItem[] {
  const items = activityItems();
  const title = items.find(([id]) => id === clicked)?.[1];
  const shown = items.filter(([id]) => !settings.hiddenActivities.includes(id)).length;
  return [
    ...(clicked && title ? [{ label: `Hide '${title}'`, disabled: shown <= 1, action: () => setActivityHidden(clicked, true) }, "-" as const] : []),
    ...items.map(([id, label]): MenuItem => {
      const hidden = settings.hiddenActivities.includes(id);
      // Keep at least one item, or the bar (and its menu) would be empty.
      return { label, checked: !hidden, disabled: !hidden && shown <= 1, action: () => setActivityHidden(id, !hidden) };
    }),
    "-",
    { label: "Reset Activity Bar", action: () => ((settings.hiddenActivities = ["debug"]), syncActivityBar(), saveSettings()) },
  ];
}

/** Hide the items the user hid; a hidden view still shows its icon while it is open, like VS Code. */
function syncActivityBar() {
  for (const b of document.querySelectorAll<HTMLElement>("#activitybar .activity[data-item]")) {
    const id = b.dataset.item!;
    const open = settings.sidebarVisible && settings.sidebarView === id;
    b.style.display = settings.hiddenActivities.includes(id) && !open ? "none" : "";
  }
}

/** Overdue / today's tasks as a badge on the Planning icon. */
function updatePlanningBadge() {
  const btn = document.querySelector<HTMLElement>('.activity[data-view="planning"]');
  const n = planning.attentionCount();
  if (btn) btn.dataset.badge = n ? String(n > 99 ? "99+" : n) : "";
}

/** "Add to Planning" from the editor: the selection or the current line becomes the title, linked to the line. */
async function addTaskFromLine() {
  const doc = editors.active;
  const ed = editors.editor;
  const pos = ed.getPosition();
  if (!doc || !pos) return;
  const sel = ed.getSelection();
  const selected = sel && !sel.isEmpty() ? doc.model.getValueInRange(sel).split(/\r?\n/)[0] : "";
  const suggested = titleFromLine(selected || doc.model.getLineContent(pos.lineNumber)).slice(0, 200);
  const line = sel && !sel.isEmpty() ? sel.startLineNumber : pos.lineNumber;
  const text = await showInputBox({
    prompt: `New task linked to ${doc.title}:${line} — add "due:fri", "start:mon", "!high" if you like`,
    value: suggested,
    validate: (v) => (v.trim() ? null : "Type a title for the task"),
  });
  if (!text?.trim()) return;
  const p = parseQuickAdd(text, new Date());
  if (!p.title) return;
  const t = planning.addTask({ ...p, link: doc.path ? { path: doc.path, line } : undefined });
  showView("planning");
  planningView.reveal(t);
}

/** The "Add to Planning" item of the editor context menu. */
function initPlanningMenu() {
  monaco.editor.registerCommand("taara.planning.addTaskFromLine", () => void exec("planning.addTaskFromLine"));
  MenuRegistry.appendMenuItem(MenuId.EditorContext, { command: { id: "taara.planning.addTaskFromLine", title: "Add to Planning..." }, group: "2_planning", order: 1 });
}

function renderWelcome() {
  const recent = settings.recentFolders.slice(0, 6);
  $("welcome").replaceChildren(
    h(
      "div",
      { class: "welcome" },
      h("h1", { text: "Taara Editor" }),
      h("p", { class: "muted", text: "Lightweight code editor for embedded developers" }),
      h(
        "div",
        { class: "welcome-cols" },
        h(
          "div",
          {},
          h("h3", { text: "Start" }),
          h("a", { text: "New File", title: keyOf("file.new"), onclick: () => exec("file.new") }),
          h("a", { text: "Open File...", title: keyOf("file.open"), onclick: () => exec("file.open") }),
          h("a", { text: "Open Folder...", title: keyOf("file.openFolder"), onclick: () => exec("file.openFolder") }),
          h("a", { text: "Connect to SSH Host...", onclick: () => remoteConnect() }),
          h("a", { text: "Install Extension from VSIX...", onclick: () => extensionsView.pickAndInstall() }),
          h("a", { text: "Welcome Tour", onclick: () => startOnboarding() }),
        ),
        h(
          "div",
          {},
          h("h3", { text: "Recent" }),
          recent.length
            ? recent.map((p) => h("a", { text: basename(p), title: p, onclick: () => openFolder(p) }))
            : h("span", { class: "muted", text: "No recent folders" }),
        ),
      ),
      h(
        "div",
        { class: "welcome-keys muted" },
        ...[
          ["Quick Open", "file.quickOpen"],
          ["Command Palette", "view.commandPalette"],
          ["Search in Files", "view.search"],
          ["Toggle Sidebar", "view.toggleSidebar"],
        ].map(([label, id]) => h("div", {}, h("span", { text: label }), h("kbd", { text: keyOf(id) ?? "" }))),
      ),
    ),
  );
}

// ------------------------------------------------------------------ file actions

// ------------------------------------------------------------------ git

async function gitAction(fn: () => Promise<unknown>) {
  try {
    await fn();
  } catch (e) {
    message(errorMessage(e), { title: "Git", kind: "error" });
  }
}

async function createBranchPrompt() {
  // git check-ref-format rules (the common ones).
  const invalid = (v: string) => /\s/.test(v) || [..."~^:?*[\\"].some((c) => v.includes(c)) || v.includes("..") || v.includes("@{") || v.startsWith("-") || v.endsWith(".lock") || v.endsWith("/");
  const name = await showInputBox({ prompt: "New branch name", validate: (v) => (v && invalid(v) ? "Invalid branch name" : null) });
  if (name) gitAction(() => git.createBranch(name));
}

async function branchPicker() {
  if (!git.gitStatus()?.is_repo) return;
  const list = await git.branches().catch(() => []);
  const pick = await showQuickPick(
    [
      { label: "+ Create new branch…", description: "", value: "__new__" },
      ...list.filter((b) => !b.current).map((b) => ({ label: b.name, description: b.remote ? "remote branch" : "", value: b.name })),
    ],
    { placeholder: `Select a branch to checkout (current: ${git.gitStatus()?.branch ?? "detached"})` },
  );
  if (!pick) return;
  if (pick === "__new__") return createBranchPrompt();
  await editors.saveAll();
  // origin/feature -> local tracking branch "feature"
  const remote = list.find((b) => b.name === pick)?.remote;
  gitAction(() => (remote ? git.git(["checkout", "--track", pick], `Checking out ${pick}…`) : git.checkout(pick)));
}

function updateGitStatus() {
  const st = git.gitStatus();
  // Badge with the number of changes on the Source Control activity icon.
  const n = st?.files.length ?? 0;
  const btn = document.querySelector<HTMLElement>('.activity[data-view="scm"]');
  if (btn) btn.dataset.badge = n ? String(n > 99 ? "99+" : n) : "";
  if (!st?.is_repo) return statusBar.setGit("", "", "", "");
  const dirty = st.files.length ? "*" : "";
  const branch = st.detached ? "(detached)" : st.branch ?? "";
  const sync = st.upstream ? `↓${st.behind} ↑${st.ahead}` : "☁ Publish";
  statusBar.setGit(
    `⎇ ${branch}${dirty}`,
    `${st.root} (Git) — ${branch}${st.upstream ? ` → ${st.upstream}` : ""}. Click to checkout a branch.`,
    git.gitBusy() ? "⟳" : sync,
    st.upstream ? `Synchronize changes: ${st.behind} incoming, ${st.ahead} outgoing` : "Publish branch to origin",
  );
}

// ------------------------------------------------------------------ remote SSH

/** Pick a host from ~/.ssh/config (or type user@host), connect, open a folder on it. */
type HostPick = { target: string; identity?: string } | "__new__";

async function remoteConnect() {
  const hosts = await listHosts().catch(() => []);
  const aliases = new Set(hosts.map((h) => h.alias.toLowerCase()));
  const base: PickItem<HostPick>[] = [
    ...settings.remote.recent
      .filter((r) => !aliases.has(r.target.toLowerCase()))
      .map((r) => ({ label: r.target, description: r.identity ? `recent · key ${basename(r.identity)}` : "recent", value: r })),
    ...hosts.map((h) => ({ label: h.alias, description: `${h.user ? h.user + "@" : ""}${h.hostname}${h.port !== 22 ? ":" + h.port : ""}  · ~/.ssh/config`, value: { target: h.alias } })),
    { label: "+ Add New SSH Host...", description: "user@host:port or a full ssh command", value: "__new__" as const },
  ];
  // Typing filters the hosts; pasting `ssh -p 2222 user@host` (or user@host:port) offers to connect to it.
  const query = async (q: string): Promise<PickItem<HostPick>[]> => {
    const parsed = parseSshInput(q);
    const filtered = q
      ? base
          .map((i) => ({ i, s: fuzzyScore(q, `${i.label} ${i.description ?? ""}`) }))
          .filter((x): x is { i: PickItem<HostPick>; s: number } => x.s !== null)
          .sort((a, b) => b.s - a.s)
          .map((x) => x.i)
      : base;
    if (typeof parsed === "string") return [{ label: "⚠ " + parsed, description: "", value: "__new__" }, ...filtered];
    if (parsed) {
      const detail = `user ${parsed.user ?? "(default)"} · host ${parsed.host} · port ${parsed.port}${parsed.identity ? ` · key ${parsed.identity}` : ""}`;
      return [{ label: `Connect to ${parsed.target}`, description: "", detail, value: { target: parsed.target, identity: parsed.identity } }, ...filtered.filter((i) => i.value !== "__new__")];
    }
    return filtered;
  };
  let pick = await showQuickPick<HostPick>(base, { placeholder: "Select a host, or paste: ssh -p 2222 user@host / user@host:port", query });
  if (!pick) return;
  if (pick === "__new__") {
    const text = await showInputBox({
      prompt: "SSH connection: user@host, user@host:port, or a command like  ssh -p 2222 -i ~/.ssh/id_ed25519 user@host",
      validate: (v) => {
        const r = parseSshInput(v);
        return r && typeof r === "object" ? null : typeof r === "string" ? r : "Format: user@host, user@host:port or ssh -p PORT user@host";
      },
    });
    const parsed = text ? parseSshInput(text) : null;
    if (!parsed || typeof parsed === "string") return;
    pick = { target: parsed.target, identity: parsed.identity };
  }
  const { target, identity } = pick;
  // Remember it first so connect() can find the key; dropped again if the connection fails.
  const previous = settings.remote.recent;
  const isConfigAlias = aliases.has(target.toLowerCase());
  if (!isConfigAlias) settings.remote.recent = [{ target, ...(identity ? { identity } : {}) }, ...previous.filter((r) => r.target !== target)].slice(0, 10);
  statusBar.setRemote(`⇄ SSH: ${target}…`, `Connecting to ${target}`, "remote-active");
  let conn;
  try {
    conn = await connect(target);
  } catch (e) {
    if (!isConfigAlias && !previous.some((r) => r.target === target)) settings.remote.recent = previous;
    updateRemoteStatus();
    if (!/Cancelled|not accepted/.test(errorMessage(e))) remoteError(e);
    return;
  }
  saveSettings();
  updateRemoteStatus();
  const auth = conn.auth.replace(/^key (.+)$/, (_, p: string) => `key ${basename(p)}`);
  const folder = await pickRemoteFolder(target, conn.home, `Open Folder on ${target} — signed in as ${conn.user} (${auth})`, false);
  if (!folder || folder === "local") return;
  if (!(await editors.closeAll(true))) return;
  await openFolder(remotePath(target, folder));
}

/** Browse folders on an SSH host. Returns a POSIX path, "local" (Local… button) or null. */
async function pickRemoteFolder(label: string, start: string, title: string, allowLocal: boolean): Promise<string | "local" | null> {
  const r = await showFolderPicker({
    title,
    start,
    list: async (dir) => (await api.readDir(remotePath(label, dir))).filter((e) => e.is_dir).map((e) => e.name),
    buttons: allowLocal ? [{ label: "Local…", title: "Open a folder on this computer instead", value: "local" }] : [],
  });
  if (!r) return null;
  return "button" in r ? "local" : r.folder;
}

/** SSH host that File > Open Folder browses by default: the one of the open remote folder, else the last connected one. */
function activeRemoteLabel(): string | null {
  const folder = settings.session.folder;
  if (isRemote(folder)) return splitRemote(folder).label;
  return connections().at(-1)?.label ?? null;
}

/** File > Open Folder: on the SSH host when working remotely (with a Local… button), else the system dialog. */
async function openFolderDialog() {
  const label = activeRemoteLabel();
  if (label) {
    const folder = settings.session.folder;
    const conn = connections().find((c) => c.label === label);
    const start = isRemote(folder) && splitRemote(folder).label === label ? splitRemote(folder).path : (conn?.home ?? "/");
    const picked = await pickRemoteFolder(label, start, `Open Folder on ${label} (SSH)`, true);
    if (!picked) return;
    if (picked !== "local") return openFolder(remotePath(label, picked));
  }
  const local = (await openDialog({ directory: true, title: "Open Folder" })) as string | null;
  if (local) await openFolder(local);
}

async function remoteClose() {
  const folder = settings.session.folder;
  if (!isRemote(folder)) return;
  if (!(await editors.closeAll(true))) return;
  await closeFolder();
  await disconnect(splitRemote(folder).label);
  updateRemoteStatus();
}

function remoteMenu() {
  const remote = isRemote(settings.session.folder);
  showQuickPick(
    [
      { label: "Connect to Host...", description: "Remote-SSH: open a folder on an SSH host", value: "connect" },
      ...(remote ? [{ label: "Close Remote Connection", description: splitRemote(settings.session.folder!).label, value: "close" }] : []),
      ...(remote ? [{ label: "New Terminal on Host", description: "", value: "terminal" }] : []),
    ],
    { placeholder: "Remote SSH" },
  ).then((v) => {
    if (v === "connect") remoteConnect();
    else if (v === "close") remoteClose();
    else if (v === "terminal") terminal.create();
  });
}

function updateRemoteStatus() {
  const folder = settings.session.folder;
  if (isRemote(folder)) {
    const { label } = splitRemote(folder);
    const c = connections().find((x) => x.label === label);
    statusBar.setRemote(`⇄ SSH: ${label}`, c ? `Connected to ${c.user}@${c.host} (${c.auth})` : `Remote folder on ${label}`, "remote-active");
  } else {
    statusBar.setRemote("⇄", "Open a Remote Window (SSH)", "");
  }
}

/** Open a folder, or a multi-root `.code-workspace` file. */
async function openFolder(path?: string, reveal = true) {
  let folder = path ?? ((await openDialog({ directory: true, title: "Open Folder" })) as string | null);
  if (!folder) return;
  const recent = folder;
  try {
    if (isWorkspaceFile(folder)) folder = (await applyWorkspaceFile(folder))[0];
    await api.readDir(folder);
  } catch (e) {
    message(`Cannot open ${folder}\n\n${errorMessage(e)}`, { title: "Taara Editor", kind: "error" });
    // A remote host may just be offline: keep it in the recent list.
    if (!isRemote(recent)) settings.recentFolders = settings.recentFolders.filter((p) => p !== recent);
    updateRemoteStatus();
    return;
  }
  if (!isWorkspaceFile(recent)) closeWorkspace();
  settings.session.folder = folder;
  addRecentFolder(recent);
  saveSettings();
  updateRemoteStatus();
  await explorer.setRoot(folder);
  indexWorkspace();
  startClangd();
  refreshGit();
  if (reveal) showView("explorer");
  updateTitle();
  renderWelcome();
  statusBar.render();
  extHostFoldersChanged();
  copilotFoldersChanged();
  planning.refresh(); // tasks of this project
}

/** The folders of the window changed (extension, Add / Remove Folder). */
async function workspaceFoldersChanged() {
  await explorer.setRoot(settings.session.folder);
  updateTitle();
  extHostFoldersChanged();
  copilotFoldersChanged();
}

async function addFolderToWorkspace() {
  const label = activeRemoteLabel();
  let picked: string | null = null;
  if (label) {
    const conn = connections().find((c) => c.label === label);
    const p = await pickRemoteFolder(label, conn?.home ?? "/", `Add Folder to Workspace (${label})`, false);
    if (p && p !== "local") picked = remotePath(label, p);
  } else picked = (await openDialog({ directory: true, title: "Add Folder to Workspace" })) as string | null;
  if (!picked) return;
  if (!settings.session.folder) return openFolder(picked);
  await setWorkspaceFolders([...workspaceFolders().filter((f) => !samePath(f, picked!)), picked]);
  await workspaceFoldersChanged();
}

async function openWorkspaceFromFile() {
  const picked = (await openDialog({ title: "Open Workspace from File", filters: [{ name: "Code Workspace", extensions: ["code-workspace"] }] })) as string | null;
  if (picked) await openFolder(picked);
}

async function closeFolder() {
  if (!(await editors.closeAll(true))) return;
  settings.session.folder = null;
  closeWorkspace();
  saveSettings();
  await explorer.setRoot(null);
  indexWorkspace();
  startClangd();
  refreshGit();
  updateTitle();
  statusBar.render();
  extHostFoldersChanged();
  planning.refresh();
}

async function openFiles() {
  const picked = await openDialog({ multiple: true, title: "Open File", defaultPath: settings.session.folder ?? undefined });
  if (!picked) return;
  for (const p of Array.isArray(picked) ? picked : [picked]) await editors.open(p);
}

/** Open whatever was dropped / passed on the command line. */
async function openPaths(paths: string[]) {
  for (const p of paths) {
    if (p.toLowerCase().endsWith(".vsix")) {
      showView("extensions");
      await extensionsView.install(p);
      continue;
    }
    const isDir = await api.readDir(p).then(
      () => true,
      () => false,
    );
    if (isDir) await openFolder(p);
    else await editors.open(p);
  }
}

async function quickOpen() {
  const root = settings.session.folder;
  if (!root) {
    openRecent();
    return;
  }
  const file = await showQuickPick(
    async () =>
      (await api.listFiles(root)).map((p) => {
        const rel = relativePath(root, p);
        return { label: basename(p), description: rel.slice(0, Math.max(0, rel.length - basename(p).length - 1)), value: p };
      }),
    { placeholder: "Search files by name", matchOn: (i) => i.label },
  );
  if (file) editors.open(file);
}

/** Recently opened folders and files in a quick pick. */
async function openRecent() {
  const items = [
    ...settings.recentFolders.map((p) => ({ label: basename(p), description: p, detail: "folder", value: { path: p, folder: true } })),
    ...settings.recentFiles.map((p) => ({ label: basename(p), description: p, value: { path: p, folder: false } })),
  ];
  const picked = await showQuickPick(items, { placeholder: items.length ? "Open a recent folder or file" : "Nothing opened recently" });
  if (picked) {
    if (picked.folder) openFolder(picked.path);
    else editors.open(picked.path);
  }
}

/**
 * Before the window closes or the updater restarts it. With hot exit, unsaved changes are
 * backed up instead of asking; without it (or if a backup can't be written) the user is
 * asked about each unsaved file, and nothing is restored next time.
 */
async function prepareQuit(): Promise<boolean> {
  if (settings.hotExit && (await flushBackups())) return true;
  if (!(await editors.confirmAll())) return false;
  await clearBackups();
  return true;
}

async function pickTheme() {
  const themes = allThemes();
  const original = settings.theme;
  const items = themes.map((t) => ({ label: t.label, description: t.source === "Built-in" ? "" : t.source, value: t.id }));
  let previewTimer: number | undefined;
  const id = await showQuickPick(items, {
    placeholder: "Select Color Theme (Up/Down to preview)",
    activeIndex: Math.max(0, themes.findIndex((t) => t.id === original)),
    onHighlight: (item) => {
      window.clearTimeout(previewTimer);
      previewTimer = window.setTimeout(() => applyTheme(item.value), 120);
    },
  });
  window.clearTimeout(previewTimer);
  settings.theme = await applyTheme(id ?? original);
  saveSettings();
}

async function pickIconTheme() {
  const original = settings.iconTheme;
  const items = [
    { label: "None", description: "Disable file icons", value: NO_ICON_THEME },
    { label: "Taara (built-in)", description: "", value: BUILTIN_ICON_THEME },
    ...allIconThemes().map((t) => ({ label: t.label, description: t.source, value: t.id })),
  ];
  let previewTimer: number | undefined;
  const id = await showQuickPick(items, {
    placeholder: "Select File Icon Theme (Up/Down to preview)",
    activeIndex: Math.max(0, items.findIndex((i) => i.value === original)),
    onHighlight: (item) => {
      window.clearTimeout(previewTimer);
      previewTimer = window.setTimeout(() => applyIconTheme(item.value), 120);
    },
  });
  window.clearTimeout(previewTimer);
  settings.iconTheme = await applyIconTheme(id ?? original);
  saveSettings();
}

/** Status bar click on the clangd item. */
async function clangdMenu() {
  const st = clangdState();
  if (st === "missing") {
    const ok = await ask("C/C++ IntelliSense (completion, errors as you type, precise go to definition) uses clangd, which is not installed.\n\nDownload the official clangd release (about 30 MB) from github.com/clangd/clangd?", {
      title: "Install clangd",
      kind: "info",
      okLabel: "Install",
      cancelLabel: "Not now",
    });
    if (ok) await installClangd().then((i) => message(`clangd ${i.version} installed.`, { title: "clangd", kind: "info" })).catch((e) => message(`clangd could not be installed:

${errorMessage(e)}`, { title: "clangd", kind: "error" }));
    return;
  }
  const action = await showQuickPick(
    [
      { label: "Restart clangd", description: "Re-read compile flags and restart", value: "restart" },
      { label: "Show detected C/C++ configuration", description: "", value: "config" },
      { label: "Set clangd path...", description: settings.clangd.path || "auto-detect", value: "path" },
      { label: settings.clangd.enabled ? "Disable clangd" : "Enable clangd", description: "", value: "toggle" },
      { label: "Install / update clangd", description: "official release from GitHub", value: "install" },
    ],
    { placeholder: "clangd" },
  );
  if (action === "restart") startClangd();
  else if (action === "config") message(clangdDetails(), { title: "C/C++ configuration", kind: "info" });
  else if (action === "toggle") {
    settings.clangd.enabled = !settings.clangd.enabled;
    saveSettings();
    startClangd();
  } else if (action === "install") installClangd().catch((e) => message(errorMessage(e), { title: "clangd", kind: "error" }));
  else if (action === "path") {
    const p = await openDialog({ title: "Select clangd.exe", filters: [{ name: "clangd", extensions: ["exe"] }] });
    if (typeof p === "string") {
      settings.clangd.path = p;
      saveSettings();
      startClangd();
    }
  }
}

function commandPalette() {
  const items = [...commands.values()]
    .filter((c) => c.id !== "view.commandPalette")
    .map((c) => ({ label: c.label, description: c.key ?? "", value: c.id }))
    .sort((a, b) => a.label.localeCompare(b.label));
  showQuickPick(items, { placeholder: "Type the name of a command to run" }).then((id) => id && exec(id));
}

function goToSymbol() {
  const doc = editors.active;
  if (!doc) return;
  const syms = editors.symbols();
  showQuickPick(
    syms.map((s) => ({ label: s.name, description: `${s.kind} · line ${s.line}`, value: s })),
    { placeholder: "Go to symbol in file" },
  ).then((s) => {
    if (s) editors.open(doc.path ?? "", { line: s.line, column: s.column, endColumn: s.column + s.name.length });
  });
}

/** Apply the editor settings to both editor groups (Settings editor, zoom...). */
function applyPreferences() {
  editors.updateOptions(editorPrefOptions());
  // Editor-wide tab settings reset the documents' own: .editorconfig wins again.
  reapplyEditorConfig();
  terminal?.setFontSize(settings.fontSize);
  refreshEolMarkers();
  syncToolbar();
}

/** Change (key = display form, "" removes it) or reset (null) a command's key. */
function setKeybinding(id: string, key: string | null) {
  const c = commands.get(id);
  if (!c) return;
  if (key === null || key === (c.defaultKey ?? "")) delete settings.keybindings[id];
  else settings.keybindings[id] = key;
  c.key = userKey(id, c.defaultKey);
  saveSettings();
  rebuildKeybindings();
}

async function macroRunMultiple() {
  if (!settings.lastMacro.length) return notify({ severity: "info", message: "Record a macro first (Macro → Start Recording)." });
  const choice = await showQuickPick(
    [
      { label: "Run a number of times…", value: "n" },
      { label: "Run until the end of the file", value: "eof" },
    ],
    { placeholder: "Run the last macro" },
  );
  if (!choice) return;
  if (choice === "eof") {
    const runs = await macro.play(settings.lastMacro, "eof");
    if (runs !== undefined) notify({ severity: "info", message: `The macro ran ${runs} time${runs === 1 ? "" : "s"}.` });
    return;
  }
  const n = await showInputBox({ prompt: "How many times? (1 - 100000)", value: "2", validate: (v) => (/^\d+$/.test(v.trim()) && +v >= 1 && +v <= 100000 ? null : "Enter a number from 1 to 100000.") });
  if (n) await macro.play(settings.lastMacro, Number(n));
}

async function macroSave() {
  if (!settings.lastMacro.length) return notify({ severity: "info", message: "Record a macro first (Macro → Start Recording)." });
  const name = await showInputBox({ prompt: "Name of the macro", validate: (v) => (v.trim() ? null : "Enter a name.") });
  if (name) macro.saveMacro(name.trim());
}

async function macroPickSaved(placeholder: string) {
  if (!settings.macros.length) {
    notify({ severity: "info", message: "No saved macros: record one, then Macro → Save Current Recorded Macro." });
    return null;
  }
  return showQuickPick(
    settings.macros.map((m) => ({ label: m.name, description: macro.describeMacro(m.steps), value: m })),
    { placeholder },
  );
}

function setZoom(size: number) {
  settings.fontSize = Math.max(8, Math.min(40, size));
  editors.updateOptions({ fontSize: settings.fontSize });
  terminal?.setFontSize(settings.fontSize);
  saveSettings();
}

async function reloadWindow() {
  if (!(await editors.confirmAll())) return;
  await saveSession();
  await stopExtensionHost(2000);
  location.reload();
}

function updateTitle() {
  const doc = editors.active;
  const parts = [];
  if (doc) parts.push((editors.isDirty(doc) ? "● " : "") + doc.title);
  const ws = workspaceName();
  if (ws) parts.push(`${ws} (Workspace)`);
  else if (settings.session.folder) parts.push(basename(settings.session.folder));
  parts.push("Taara Editor");
  appWindow.setTitle(parts.join(" - ")).catch(() => {});
}

async function saveSession() {
  settings.session.openFiles = editors.docs.filter((d) => d.path).map((d) => d.path!);
  settings.session.pinnedFiles = editors.docs.filter((d) => d.path && d.pinned).map((d) => d.path!);
  bookmarks.flushBookmarks();
  settings.session.activeFile = editors.active?.path ?? null;
  await saveSettings(true);
}

// ------------------------------------------------------------------ registrations

function registerCommands() {
  command("file.new", "File: New File", "Ctrl+N", () => editors.newUntitled());
  command("file.open", "File: Open File...", "Ctrl+O", openFiles);
  command("file.openFolder", "File: Open Folder...", "Ctrl+Shift+O", () => openFolderDialog());
  command("file.closeFolder", "File: Close Folder", undefined, closeFolder);
  command("copilot.signIn", "GitHub Copilot: Sign In", undefined, () => copilotSignIn());
  command("copilot.signOut", "GitHub Copilot: Sign Out", undefined, () => copilotSignOut());
  command("copilot.enable", "GitHub Copilot: Enable Inline Suggestions", undefined, () => setCopilotEnabled(true));
  command("copilot.disable", "GitHub Copilot: Disable Inline Suggestions", undefined, () => setCopilotEnabled(false));
  command("copilot.menu", "GitHub Copilot: Show Status Menu", undefined, () => copilotMenu());
  command("file.openWorkspace", "File: Open Workspace from File...", undefined, openWorkspaceFromFile);
  command("file.addFolderToWorkspace", "Workspaces: Add Folder to Workspace...", undefined, addFolderToWorkspace);
  command("remote.connect", "Remote-SSH: Connect to Host...", undefined, remoteConnect);
  command("remote.close", "Remote-SSH: Close Remote Connection", undefined, remoteClose);
  command("remote.menu", "Remote-SSH: Show Remote Menu", undefined, remoteMenu);
  command("file.save", "File: Save", "Ctrl+S", () => editors.saveActive());
  command("file.saveAs", "File: Save As...", "Ctrl+Shift+S", () => editors.saveAs());
  command("file.saveAll", "File: Save All", "Ctrl+Alt+S", () => editors.saveAll());
  command("file.close", "View: Close Editor", "Ctrl+W", () => editors.close());
  command("file.closeAll", "View: Close All Editors", "Ctrl+Shift+W", () => editors.closeAll());
  command("file.reopenClosed", "View: Reopen Closed Editor", "Ctrl+Shift+T", () => editors.reopenClosed());
  command("file.openRecent", "File: Open Recent...", undefined, openRecent);
  command("file.hotExit", "Preferences: Toggle Hot Exit (Restore Unsaved Changes)", undefined, () => {
    settings.hotExit = !settings.hotExit;
    saveSettings();
  });
  // Line / case / blank operations (Notepad++'s Edit menu). Monaco's own actions keep their keys.
  const lineOp = (op: LineOp) => () => editors.active && applyLineOp(editors.editor, op);
  command("edit.duplicateLine", "Edit: Duplicate Line", "Shift+Alt+Down", () => editorAction("editor.action.copyLinesDownAction"));
  command("edit.deleteLine", "Edit: Delete Line", "Ctrl+Shift+K", () => editorAction("editor.action.deleteLines"));
  command("edit.moveLineUp", "Edit: Move Line Up", "Alt+Up", () => editorAction("editor.action.moveLinesUpAction"));
  command("edit.moveLineDown", "Edit: Move Line Down", "Alt+Down", () => editorAction("editor.action.moveLinesDownAction"));
  command("edit.joinLines", "Edit: Join Lines", undefined, () => editorAction("editor.action.joinLines"));
  command("text.sortAsc", "Edit: Sort Lines Ascending", undefined, lineOp("sortAsc"));
  command("text.sortDesc", "Edit: Sort Lines Descending", undefined, lineOp("sortDesc"));
  command("text.sortAscIgnoreCase", "Edit: Sort Lines Ascending (Ignore Case)", undefined, lineOp("sortAscIgnoreCase"));
  command("text.sortNumAsc", "Edit: Sort Lines as Numbers Ascending", undefined, lineOp("sortNumAsc"));
  command("text.sortNumDesc", "Edit: Sort Lines as Numbers Descending", undefined, lineOp("sortNumDesc"));
  command("text.reverse", "Edit: Reverse Line Order", undefined, lineOp("reverse"));
  command("text.removeDuplicates", "Edit: Remove Duplicate Lines", undefined, lineOp("removeDuplicates"));
  command("text.removeConsecutiveDuplicates", "Edit: Remove Consecutive Duplicate Lines", undefined, lineOp("removeConsecutiveDuplicates"));
  command("text.removeEmpty", "Edit: Remove Empty Lines", undefined, lineOp("removeEmpty"));
  command("text.removeBlank", "Edit: Remove Empty Lines (Containing Blank Characters)", undefined, lineOp("removeBlank"));
  command("text.upper", "Edit: Convert to UPPERCASE", "Ctrl+Shift+U", () => editorAction("editor.action.transformToUppercase"));
  command("text.lower", "Edit: Convert to lowercase", "Ctrl+U", () => editorAction("editor.action.transformToLowercase"));
  command("text.title", "Edit: Convert to Title Case", undefined, () => editorAction("editor.action.transformToTitlecase"));
  command("text.invertCase", "Edit: Invert Case", undefined, () => editors.active && invertCaseSelections(editors.editor));
  command("text.camel", "Edit: Convert to camelCase", undefined, () => editorAction("editor.action.transformToCamelcase"));
  command("text.pascal", "Edit: Convert to PascalCase", undefined, () => editorAction("editor.action.transformToPascalcase"));
  command("text.snake", "Edit: Convert to snake_case", undefined, () => editorAction("editor.action.transformToSnakecase"));
  command("text.kebab", "Edit: Convert to kebab-case", undefined, () => editorAction("editor.action.transformToKebabcase"));
  command("text.trimLeading", "Edit: Trim Leading Whitespace", undefined, lineOp("trimLeading"));
  command("text.trimBoth", "Edit: Trim Leading and Trailing Whitespace", undefined, lineOp("trimBoth"));
  command("text.eolToSpace", "Edit: EOL to Space (Join All Lines)", undefined, lineOp("eolToSpace"));
  command("text.tabsToSpaces", "Edit: TAB to Space", undefined, lineOp("tabsToSpaces"));
  command("edit.spacesToTabs", "Edit: Space to TAB (Leading)", undefined, () => editorAction("editor.action.indentationToTabs"));
  // Bookmarks (Notepad++ keys).
  command("bookmark.toggle", "Bookmarks: Toggle Bookmark", "Ctrl+F2", bookmarks.toggleBookmark);
  command("bookmark.next", "Bookmarks: Next Bookmark", "F2", () => bookmarks.nextBookmark(1));
  command("bookmark.prev", "Bookmarks: Previous Bookmark", "Shift+F2", () => bookmarks.nextBookmark(-1));
  command("bookmark.clear", "Bookmarks: Clear All Bookmarks in File", undefined, bookmarks.clearBookmarks);
  command("bookmark.list", "Bookmarks: Go to Bookmark...", undefined, bookmarks.listBookmarks);
  command("bookmark.matching", "Bookmarks: Bookmark Lines Containing...", undefined, bookmarks.bookmarkMatching);
  command("bookmark.inverse", "Bookmarks: Inverse Bookmarks", undefined, bookmarks.inverseBookmarks);
  command("bookmark.copy", "Bookmarks: Copy Bookmarked Lines", undefined, () => bookmarks.bookmarkedLinesAction("copy"));
  command("bookmark.cut", "Bookmarks: Cut Bookmarked Lines", undefined, () => bookmarks.bookmarkedLinesAction("cut"));
  command("bookmark.remove", "Bookmarks: Remove Bookmarked Lines", undefined, () => bookmarks.bookmarkedLinesAction("remove"));
  command("bookmark.removeUnmarked", "Bookmarks: Remove Unmarked Lines", undefined, () => bookmarks.bookmarkedLinesAction("removeUnmarked"));
  // Token styles (Notepad++'s "Style all occurrences of token" / "Style one token").
  tokenStyles.TOKEN_STYLES.forEach((st, i) => {
    command(`tokenStyle.all${i + 1}`, `Style Token: Style All Occurrences Using ${st.name} Style`, undefined, () => tokenStyles.styleAllOccurrences(i));
    command(`tokenStyle.one${i + 1}`, `Style Token: Style One Token Using ${st.name} Style`, undefined, () => tokenStyles.styleOneToken(i));
    command(`tokenStyle.clear${i + 1}`, `Style Token: Clear ${st.name} Style`, undefined, () => tokenStyles.clearStyle(i));
  });
  command("tokenStyle.clearAll", "Style Token: Clear All Styles", undefined, () => tokenStyles.clearStyle());
  command("tokenStyle.next", "Style Token: Jump to Next Styled Text", undefined, () => tokenStyles.nextStyledToken(1));
  command("tokenStyle.prev", "Style Token: Jump to Previous Styled Text", undefined, () => tokenStyles.nextStyledToken(-1));
  command("tokenStyle.copy", "Style Token: Copy Styled Text", undefined, () => tokenStyles.copyStyledText());
  // Compare and encodings.
  command("file.compareWith", "File: Compare Active File With...", undefined, compareActiveWith);
  command("file.encoding", "File: Reopen or Save with Encoding...", undefined, () => statusBar.pickEncoding());
  command("go.back", "Go Back", "Alt+Left", goBack);
  command("go.forward", "Go Forward", "Alt+Right", goForward);
  command("file.quickOpen", "Go to File...", "Ctrl+P", quickOpen);
  command("file.exit", "File: Exit", undefined, () => appWindow.close());
  command("edit.find", "Edit: Find", "Ctrl+F", () => editorAction("actions.find"));
  command("edit.replace", "Edit: Replace", "Ctrl+H", () => editorAction("editor.action.startFindReplaceAction"));
  command("search.replaceInFiles", "Search: Replace in Files", "Ctrl+Shift+H", () => {
    showView("search");
    const sel = editors.active ? editors.active.model.getValueInRange(editors.editor.getSelection()!) : "";
    searchView.focusReplace(sel && !sel.includes("\n") ? sel : undefined);
  });
  command("edit.findInFiles", "Search: Find in Files", "Ctrl+Shift+F", () => {
    showView("search");
    const sel = editors.active ? editors.active.model.getValueInRange(editors.editor.getSelection()!) : "";
    searchView.focus(sel && !sel.includes("\n") ? sel : undefined);
  });
  command("edit.undo", "Edit: Undo", "Ctrl+Z", () => editorAction("undo"));
  command("edit.redo", "Edit: Redo", "Ctrl+Y", () => editorAction("redo"));
  command("edit.cut", "Edit: Cut", "Ctrl+X", () => editorAction("editor.action.clipboardCutAction"));
  command("edit.copy", "Edit: Copy", "Ctrl+C", () => editorAction("editor.action.clipboardCopyAction"));
  command("edit.paste", "Edit: Paste", "Ctrl+V", async () => {
    if (!editors.active) return;
    const text = await navigator.clipboard.readText();
    editors.editor.focus();
    editors.editor.trigger("menu", "type", { text });
  });
  command("edit.selectAll", "Edit: Select All", "Ctrl+A", () => editorAction("editor.action.selectAll"));
  command("edit.comment", "Edit: Toggle Line Comment", "Ctrl+/", () => editorAction("editor.action.commentLine"));
  command("edit.blockComment", "Edit: Toggle Block Comment", "Shift+Alt+A", () => editorAction("editor.action.blockComment"));
  command("edit.format", "Edit: Trim Trailing Whitespace", undefined, () => editorAction("editor.action.trimTrailingWhitespace"));
  command("go.line", "Go to Line...", "Ctrl+G", () => editorAction("editor.action.gotoLine"));
  command("go.symbol", "Go to Symbol in File...", "Ctrl+R", goToSymbol);
  command("go.workspaceSymbol", "Go to Symbol in Workspace...", "Ctrl+T", goToWorkspaceSymbol);
  command("go.references", "Find All References", "Shift+F12", () => editorAction("editor.action.referenceSearch.trigger"));
  command("view.terminal", "View: Toggle Terminal", "Ctrl+`", () => terminal.toggle());
  command("terminal.new", "Terminal: Create New Terminal", "Ctrl+Shift+`", () => terminal.create());
  command("terminal.kill", "Terminal: Kill the Active Terminal Instance", undefined, () => terminal.killActive());
  command("build.build", "Build: Build Project", "F7", () => runTask("build", terminal));
  command("build.rebuild", "Build: Rebuild Project", "Ctrl+Alt+F7", () => runTask("rebuild", terminal));
  command("build.clean", "Build: Clean Project", undefined, () => runTask("clean", terminal));
  command("build.flash", "Build: Flash Programming", "Ctrl+F8", () => runTask("flash", terminal));
  command("build.buildFlash", "Build: Build and Flash", "Ctrl+F9", () => buildAndFlash(terminal));
  command("debug.start", "Debug: Start Debugging / Continue", "F5", debugContinueOrStart);
  command("debug.stop", "Debug: Stop Debugging", "Shift+F5", () => dbg.stopDebugging());
  command("debug.restart", "Debug: Restart", "Ctrl+Shift+F5", () => (dbg.debugState() === "inactive" ? startDebug() : dbg.restartDebugging(buildBeforeDebug)));
  command("debug.pause", "Debug: Pause", "F6", () => dbg.pauseExecution());
  command("debug.stepOver", "Debug: Step Over", "F10", () => dbg.stepOver());
  command("debug.stepInto", "Debug: Step Into", "F11", () => dbg.stepInto());
  command("debug.stepOut", "Debug: Step Out", "Shift+F11", () => dbg.stepOut());
  command("debug.toggleBreakpoint", "Debug: Toggle Breakpoint", "F9", () => dbg.toggleBreakpoint());
  command("debug.removeAll", "Debug: Remove All Breakpoints", undefined, () => dbg.removeAllBreakpoints());
  command("debug.configure", "Debug: Configure Debugger (.taara/tasks.json)", undefined, configureDebug);
  command("view.debug", "View: Show Run and Debug", "Ctrl+Shift+D", () => showView("debug"));
  command("view.scm", "View: Show Source Control", "Ctrl+Shift+G", () => {
    showView("scm");
    scmView.focusMessage();
  });
  command("git.checkout", "Git: Checkout to…", undefined, () => branchPicker());
  command("git.createBranch", "Git: Create Branch…", undefined, () => createBranchPrompt());
  command("git.pull", "Git: Pull", undefined, () => gitAction(() => git.pull()));
  command("git.push", "Git: Push", undefined, () => gitAction(() => git.push()));
  command("git.sync", "Git: Sync", undefined, () => gitAction(() => git.sync()));
  command("git.fetch", "Git: Fetch", undefined, () => gitAction(() => git.fetch()));
  command("git.refresh", "Git: Refresh", undefined, () => git.refreshGit());
  command("git.closeDiff", "Git: Close Diff", undefined, () => closeDiff());
  command("view.debugConsole", "View: Show Debug Console", "Ctrl+Shift+Y", () => terminal.showView("debug"));
  command("build.configure", "Build: Configure Build Tasks (.taara/tasks.json)", undefined, configureTasks);
  command("build.showConfig", "Build: Show Detected Build Configuration", undefined, async () => {
    const c = await taskConfig().catch(() => null);
    message(c ? describeConfig(c) : "Open a project folder first.", { title: "Build configuration", kind: "info" });
  });
  command("view.problems", "View: Show Problems", "Ctrl+Shift+M", () => terminal.showView("problems"));
  // Serial Monitor (UART), a tab of the bottom panel.
  command("serial.show", "Serial Monitor: Show", "Ctrl+Alt+M", () => {
    if (terminal.currentView === "serial" && $("panel").contains(document.activeElement)) terminal.hide();
    else terminal.showView("serial");
  });
  command("serial.connect", "Serial Monitor: Connect", undefined, () => {
    terminal.showView("serial");
    void serialMonitor.connect();
  });
  command("serial.disconnect", "Serial Monitor: Disconnect", undefined, () => void serialMonitor.disconnect());
  command("serial.clear", "Serial Monitor: Clear Output", undefined, () => serialMonitor.clear());
  command("clangd.menu", "C/C++: clangd Options...", undefined, clangdMenu);
  command("clangd.restart", "C/C++: Restart clangd", undefined, () => startClangd());
  command("edit.formatDocument", "Edit: Format Document", "Shift+Alt+F", () => editorAction("editor.action.formatDocument"));
  command("go.nextProblem", "Go to Next Problem", "F8", () => editorAction("editor.action.marker.nextInFiles"));
  command("index.rebuild", "Developer: Re-index Workspace Symbols", undefined, () => indexWorkspace());
  command("go.definition", "Go to Definition", "F12", () => editorAction("editor.action.revealDefinition"));
  command("go.peekDefinition", "Peek Definition", "Alt+F12", () => editorAction("editor.action.peekDefinition"));
  command("go.nextTab", "View: Next Editor", "Ctrl+Tab", () => editors.cycle(1));
  command("go.prevTab", "View: Previous Editor", "Ctrl+Shift+Tab", () => editors.cycle(-1));
  command("view.explorer", "View: Show Explorer", "Ctrl+Shift+E", () => showView("explorer"));
  command("view.bookmarks", "View: Show Bookmarks", "Ctrl+Shift+F2", () => showView("bookmarks", true));
  command("view.planning", "View: Show Planning", "Ctrl+Alt+P", () => showView("planning", true));
  command("planning.addTask", "Planning: Add Task", undefined, () => {
    showView("planning");
    planningView.focusQuickAdd();
  });
  command("planning.addTaskFromLine", "Planning: Add Task from Current Line", undefined, () => addTaskFromLine());
  command("planning.checkReminders", "Planning: Check Reminders Now", undefined, () => planning.checkReminders());
  command("view.search", "View: Show Search", "Ctrl+Shift+F", () => exec("edit.findInFiles"));
  command("view.extensions", "View: Show Extensions", "Ctrl+Shift+X", () => {
    showView("extensions");
    extensionsView.focusSearch();
  });
  command("view.splitEditor", "View: Split Editor (Move Tab to the Other Group)", "Ctrl+\\", () => editors.splitActive());
  command("view.outline", "View: Toggle Function List", "Ctrl+Alt+O", () => setOutlineVisible(!settings.outlineVisible));
  command("view.toggleSidebar", "View: Toggle Sidebar", "Ctrl+B", () => setSidebarVisible(!settings.sidebarVisible));
  command("view.commandPalette", "Show All Commands", "Ctrl+Shift+P", commandPalette);
  command("view.wordWrap", "View: Toggle Word Wrap", "Alt+Z", () => {
    settings.wordWrap = !settings.wordWrap;
    editors.updateOptions({ wordWrap: settings.wordWrap ? "on" : "off" });
    syncToolbar();
    saveSettings();
  });
  command("view.whitespace", "View: Toggle Show All Characters", undefined, () => {
    settings.renderWhitespace = !settings.renderWhitespace;
    editors.updateOptions({ renderWhitespace: settings.renderWhitespace ? "all" : "selection", renderControlCharacters: true });
    refreshEolMarkers();
    syncToolbar();
    saveSettings();
  });
  command("view.minimap", "View: Toggle Minimap", undefined, () => {
    settings.minimap = !settings.minimap;
    editors.updateOptions({ minimap: { enabled: settings.minimap } });
    saveSettings();
  });
  command("view.zoomIn", "View: Zoom In", "Ctrl+=", () => setZoom(settings.fontSize + 1));
  command("view.zoomOut", "View: Zoom Out", "Ctrl+-", () => setZoom(settings.fontSize - 1));
  command("view.zoomReset", "View: Reset Zoom", "Ctrl+0", () => setZoom(14));
  command("view.theme", "Preferences: Color Theme", "Ctrl+K Ctrl+T", pickTheme);
  command("view.settings", "Preferences: Open Settings", "Ctrl+,", () => openSettingsEditor());
  command("view.keybindings", "Preferences: Open Keyboard Shortcuts", "Ctrl+K Ctrl+S", () => openKeybindingsEditor());
  command("macro.toggleRecord", "Macro: Start / Stop Recording", "Ctrl+Shift+R", () => macro.toggleRecording());
  command("macro.play", "Macro: Playback", "Ctrl+Alt+R", () => {
    if (!settings.lastMacro.length) return notify({ severity: "info", message: "Record a macro first (Macro → Start Recording, Ctrl+Shift+R)." });
    return macro.play();
  });
  command("macro.runMultiple", "Macro: Run a Macro Multiple Times...", undefined, macroRunMultiple);
  command("macro.save", "Macro: Save Current Recorded Macro...", undefined, macroSave);
  command("macro.runSaved", "Macro: Run Saved Macro...", undefined, async () => {
    const m = await macroPickSaved("Macro to run");
    if (m) await macro.play(m.steps);
  });
  command("macro.loadSaved", "Macro: Load Saved Macro as Current...", undefined, async () => {
    const m = await macroPickSaved("Macro to load (then Playback runs it)");
    if (m) {
      settings.lastMacro = structuredClone(m.steps);
      saveSettings();
    }
  });
  command("macro.deleteSaved", "Macro: Delete Saved Macro...", undefined, async () => {
    const m = await macroPickSaved("Macro to delete");
    if (m) macro.deleteMacro(m.name);
  });
  command("view.iconTheme", "Preferences: File Icon Theme", undefined, pickIconTheme);
  command("view.language", "Change Language Mode", "Ctrl+K M", () => statusBar.pickLanguage());
  // The usual languages are also commands (palette, or a key in Keyboard Shortcuts).
  for (const id of FAVORITE_LANGUAGES) {
    const lang = allLanguages().find((l) => l.id === id);
    if (lang) command(`language.${id}`, `Language: ${lang.label}`, undefined, () => editors.active && setDocLanguage(editors.active, id));
  }
  command("language.plaintext", "Language: None (Plain Text)", undefined, () => editors.active && setDocLanguage(editors.active, "plaintext"));
  command("ext.install", "Extensions: Install from VSIX...", undefined, () => {
    showView("extensions");
    extensionsView.pickAndInstall();
  });
  command("window.reload", "Developer: Reload Window", undefined, reloadWindow);
  command("help.about", "Help: About", undefined, async () => {
    const version = await getVersion().catch(() => "?");
    message(`Taara Editor ${version}\n\nLightweight code editor for embedded developers.\nBuilt with Rust, Tauri and Monaco.`, { title: "About Taara Editor", kind: "info" });
  });
  command("help.welcome", "Help: Welcome Tour", undefined, startOnboarding);
  command("help.checkUpdates", "Help: Check for Updates...", undefined, () => checkForUpdates(true));
  command("exthost.restart", "Developer: Restart Extension Host", undefined, () => restartExtensionHost());
  command("exthost.showLog", "Developer: Show Extension Host Log", undefined, () => showExtensionHostLog());
  for (let i = 1; i <= 9; i++) command(`go.tab${i}`, `View: Open Editor ${i}`, `Ctrl+${i}`, () => editors.activateIndex(i === 9 ? editors.docs.length - 1 : i - 1));
}

function buildMenuBar() {
  const item = (id: string, label?: string, extra: Partial<Exclude<MenuItem, "-">> = {}): MenuItem => {
    const c = commands.get(id)!;
    return { label: label ?? c.label.replace(/^[^:]+: /, ""), shortcut: c.key, action: () => exec(id), ...extra };
  };
  createMenuBar($("menubar"), [
    {
      label: "File",
      items: () => [
        item("file.new"),
        item("file.open"),
        item("file.openFolder"),
        item("file.openWorkspace", "Open Workspace from File..."),
        item("remote.connect", "Open Remote Folder (SSH)..."),
        {
          label: "Open Recent",
          submenu: () => {
            const folders: MenuItem[] = settings.recentFolders.map((p) => ({ label: p, action: () => openFolder(p) }));
            const files: MenuItem[] = settings.recentFiles.map((p) => ({ label: p, action: () => editors.open(p) }));
            if (!folders.length && !files.length) return [{ label: "(empty)", disabled: true }];
            return [
              item("file.reopenClosed", "Reopen Closed Editor", { disabled: !editors.canReopenClosed }),
              item("file.openRecent", "More..."),
              "-",
              ...folders,
              ...(folders.length && files.length ? ["-" as const] : []),
              ...files,
              "-",
              { label: "Clear Recently Opened", action: () => ((settings.recentFolders = []), (settings.recentFiles = []), saveSettings(), renderWelcome()) },
            ];
          },
        },
        item("file.addFolderToWorkspace", "Add Folder to Workspace...", { disabled: !settings.session.folder }),
        "-",
        item("file.save", undefined, { disabled: !editors.active }),
        item("file.saveAs", undefined, { disabled: !editors.active }),
        item("file.saveAll", undefined, { disabled: !editors.dirtyDocs.length }),
        item("file.encoding", "Encoding...", { disabled: !editors.active }),
        item("file.compareWith", "Compare With...", { disabled: !editors.active?.path }),
        "-",
        {
          label: "Preferences",
          submenu: () => [
            item("view.settings", "Settings"),
            item("view.keybindings", "Keyboard Shortcuts"),
            "-",
            item("view.theme", "Color Theme..."),
            item("view.iconTheme", "File Icon Theme..."),
            item("view.zoomIn"),
            item("view.zoomOut"),
            item("view.zoomReset"),
            "-",
            item("file.hotExit", "Hot Exit (Restore Unsaved Changes)", { checked: settings.hotExit }),
          ],
        },
        "-",
        item("file.close", undefined, { disabled: !editors.active }),
        item("file.closeFolder", undefined, { disabled: !settings.session.folder }),
        "-",
        item("file.exit"),
      ],
    },
    {
      label: "Edit",
      items: () => [
        item("edit.undo", undefined, { disabled: !editors.active }),
        item("edit.redo", undefined, { disabled: !editors.active }),
        "-",
        item("edit.cut", undefined, { disabled: !editors.active }),
        item("edit.copy", undefined, { disabled: !editors.active }),
        item("edit.paste", undefined, { disabled: !editors.active }),
        item("edit.selectAll", undefined, { disabled: !editors.active }),
        "-",
        item("edit.find", undefined, { disabled: !editors.active }),
        item("edit.replace", undefined, { disabled: !editors.active }),
        item("edit.findInFiles", "Find in Files"),
        item("search.replaceInFiles", "Replace in Files"),
        "-",
        item("edit.comment", undefined, { disabled: !editors.active }),
        item("edit.blockComment", undefined, { disabled: !editors.active }),
        item("edit.formatDocument", undefined, { disabled: !editors.active }),
        "-",
        {
          label: "Line Operations",
          disabled: !editors.active,
          submenu: () => [
            item("edit.duplicateLine", "Duplicate Line"),
            item("edit.deleteLine", "Delete Line"),
            item("edit.moveLineUp", "Move Line Up"),
            item("edit.moveLineDown", "Move Line Down"),
            item("edit.joinLines", "Join Lines"),
            "-",
            item("text.sortAsc", "Sort Lines Ascending"),
            item("text.sortDesc", "Sort Lines Descending"),
            item("text.sortAscIgnoreCase", "Sort Lines Ascending (Ignore Case)"),
            item("text.sortNumAsc", "Sort Lines as Numbers Ascending"),
            item("text.sortNumDesc", "Sort Lines as Numbers Descending"),
            item("text.reverse", "Reverse Line Order"),
            "-",
            item("text.removeDuplicates", "Remove Duplicate Lines"),
            item("text.removeConsecutiveDuplicates", "Remove Consecutive Duplicate Lines"),
            item("text.removeEmpty", "Remove Empty Lines"),
            item("text.removeBlank", "Remove Empty Lines (Containing Blank Characters)"),
          ],
        },
        {
          label: "Convert Case to",
          disabled: !editors.active,
          submenu: () => [
            item("text.upper", "UPPERCASE"),
            item("text.lower", "lowercase"),
            item("text.title", "Title Case"),
            item("text.invertCase", "iNVERT cASE"),
            "-",
            item("text.camel", "camelCase"),
            item("text.pascal", "PascalCase"),
            item("text.snake", "snake_case"),
            item("text.kebab", "kebab-case"),
          ],
        },
        {
          label: "Blank Operations",
          disabled: !editors.active,
          submenu: () => [
            item("edit.format", "Trim Trailing Whitespace"),
            item("text.trimLeading", "Trim Leading Whitespace"),
            item("text.trimBoth", "Trim Leading and Trailing Whitespace"),
            item("text.eolToSpace", "EOL to Space"),
            "-",
            item("text.tabsToSpaces", "TAB to Space"),
            item("edit.spacesToTabs", "Space to TAB (Leading)"),
          ],
        },
        {
          label: "Bookmarks",
          disabled: !editors.active,
          submenu: () => [
            item("bookmark.toggle", "Toggle Bookmark"),
            item("bookmark.next", "Next Bookmark", { disabled: !bookmarks.hasBookmarks() }),
            item("bookmark.prev", "Previous Bookmark", { disabled: !bookmarks.hasBookmarks() }),
            item("bookmark.list", "Go to Bookmark..."),
            item("view.bookmarks", "Show Bookmarks View"),
            item("bookmark.clear", "Clear All Bookmarks", { disabled: !bookmarks.hasBookmarks() }),
            "-",
            item("bookmark.matching", "Bookmark Lines Containing..."),
            item("bookmark.inverse", "Inverse Bookmarks"),
            "-",
            item("bookmark.copy", "Copy Bookmarked Lines", { disabled: !bookmarks.hasBookmarks() }),
            item("bookmark.cut", "Cut Bookmarked Lines", { disabled: !bookmarks.hasBookmarks() }),
            item("bookmark.remove", "Remove Bookmarked Lines", { disabled: !bookmarks.hasBookmarks() }),
            item("bookmark.removeUnmarked", "Remove Unmarked Lines", { disabled: !bookmarks.hasBookmarks() }),
          ],
        },
        {
          label: "Style Token",
          disabled: !editors.active,
          submenu: () => {
            const per = (prefix: string, label: (name: string) => string, needsStyle = false) =>
              tokenStyles.TOKEN_STYLES.map((st, i) => item(`${prefix}${i + 1}`, `${st.swatch}  ${label(st.name)}`, needsStyle ? { disabled: !tokenStyles.hasTokenStyles(i) } : {}));
            const any = tokenStyles.hasTokenStyles();
            return [
              { label: "Style All Occurrences of Token", submenu: () => per("tokenStyle.all", (n) => `Using ${n} Style`) },
              { label: "Style One Token", submenu: () => per("tokenStyle.one", (n) => `Using ${n} Style`) },
              { label: "Clear Style", disabled: !any, submenu: () => [...per("tokenStyle.clear", (n) => `Clear ${n} Style`, true), "-", item("tokenStyle.clearAll", "Clear All Styles")] },
              "-",
              item("tokenStyle.next", "Jump to Next Styled Text", { disabled: !any }),
              item("tokenStyle.prev", "Jump to Previous Styled Text", { disabled: !any }),
              item("tokenStyle.copy", "Copy Styled Text", { disabled: !any }),
            ];
          },
        },
      ],
    },
    {
      label: "View",
      items: () => [
        item("view.commandPalette", "Command Palette..."),
        "-",
        item("view.explorer", "Explorer"),
        item("view.search", "Search"),
        item("view.extensions", "Extensions"),
        item("view.bookmarks", "Bookmarks"),
        item("view.planning", "Planning"),
        item("view.outline", "Function List", { checked: settings.outlineVisible }),
        item("view.toggleSidebar", "Sidebar", { checked: settings.sidebarVisible }),
        item("serial.show", "Serial Monitor"),
        "-",
        item("view.wordWrap", "Word Wrap", { checked: settings.wordWrap }),
        item("view.whitespace", "Show All Characters", { checked: settings.renderWhitespace }),
        item("view.minimap", "Minimap", { checked: settings.minimap }),
        "-",
        item("view.theme", "Color Theme..."),
        item("view.iconTheme", "File Icon Theme..."),
        item("view.language", "Language Mode...", { disabled: !editors.active }),
      ],
    },
    {
      label: "Language",
      items: () => [...languageMenu(), "-", item("view.language", "Change Language Mode...", { disabled: !editors.active })],
    },
    {
      label: "Go",
      items: () => [
        item("go.back", undefined, { disabled: !canGoBack() }),
        item("go.forward", undefined, { disabled: !canGoForward() }),
        "-",
        item("file.quickOpen", "Go to File..."),
        item("go.symbol", undefined, { disabled: !editors.active }),
        item("go.workspaceSymbol", undefined, { disabled: !settings.session.folder }),
        item("go.line", undefined, { disabled: !editors.active }),
        "-",
        item("go.definition", undefined, { disabled: !editors.active }),
        item("go.peekDefinition", undefined, { disabled: !editors.active }),
        item("go.references", undefined, { disabled: !editors.active }),
        "-",
        item("go.nextTab", "Next Editor"),
        item("go.prevTab", "Previous Editor"),
      ],
    },
    {
      label: "Build",
      items: () => [
        item("build.build", "Build"),
        item("build.rebuild", "Rebuild"),
        item("build.clean", "Clean"),
        "-",
        item("build.flash", "Flash Programming"),
        item("build.buildFlash", "Build and Flash"),
        "-",
        item("view.problems", "Problems"),
        item("build.showConfig", "Show Build Configuration..."),
        item("build.configure", "Configure Build Tasks..."),
      ],
    },
    {
      label: "Debug",
      items: () => {
        const st = dbg.debugState();
        return [
          item("debug.start", st === "stopped" ? "Continue" : "Start Debugging", { disabled: st === "running" || st === "starting" }),
          item("debug.stop", "Stop Debugging", { disabled: st === "inactive" }),
          item("debug.restart", "Restart Debugging", { disabled: st === "inactive" }),
          "-",
          item("debug.pause", "Pause", { disabled: st !== "running" }),
          item("debug.stepOver", "Step Over", { disabled: st !== "stopped" }),
          item("debug.stepInto", "Step Into", { disabled: st !== "stopped" }),
          item("debug.stepOut", "Step Out", { disabled: st !== "stopped" }),
          "-",
          item("debug.toggleBreakpoint", "Toggle Breakpoint", { disabled: !editors.active }),
          item("debug.removeAll", "Remove All Breakpoints"),
          "-",
          item("view.debug", "Run and Debug"),
          item("view.debugConsole", "Debug Console"),
          item("debug.configure", "Configure Debugger..."),
        ];
      },
    },
    {
      label: "Terminal",
      items: () => [
        item("terminal.new", "New Terminal"),
        {
          label: "New Terminal With Profile",
          submenu: () => (terminalShells.length ? terminalShells.map((s) => ({ label: s.name, action: () => terminal.create(s) })) : [{ label: "(loading…)", disabled: true }]),
        },
        "-",
        item("view.terminal", "Toggle Terminal", { checked: settings.panelVisible }),
        item("terminal.kill", "Kill Active Terminal"),
        "-",
        item("serial.show", "Serial Monitor"),
      ],
    },
    {
      label: "Macro",
      items: () => [
        item("macro.toggleRecord", macro.isRecording() ? "Stop Recording" : "Start Recording"),
        item("macro.play", "Playback", { disabled: macro.isRecording() || !macro.hasMacro() || !editors.active }),
        item("macro.runMultiple", "Run a Macro Multiple Times...", { disabled: macro.isRecording() || !macro.hasMacro() || !editors.active }),
        item("macro.save", "Save Current Recorded Macro...", { disabled: macro.isRecording() || !macro.hasMacro() }),
        "-",
        ...(settings.macros.length
          ? [
              ...settings.macros.map((m): MenuItem => ({ label: m.name, disabled: macro.isRecording() || !editors.active, action: () => void macro.play(m.steps) })),
              "-" as const,
              item("macro.loadSaved", "Load Saved Macro as Current..."),
              item("macro.deleteSaved", "Delete Saved Macro..."),
            ]
          : [{ label: "(no saved macros)", disabled: true }]),
      ],
    },
    {
      label: "Extensions",
      items: () => [item("ext.install", "Install from VSIX..."), item("view.extensions", "Show Installed Extensions"), "-", item("window.reload", "Reload Window")],
    },
    {
      label: "Help",
      items: () => [item("help.welcome", "Welcome Tour"), item("view.commandPalette", "Show All Commands"), "-", item("help.checkUpdates", "Check for Updates..."), item("help.about", "About")],
    },
  ]);
}

/** App-level shortcuts, handled in the capture phase so they win over Monaco and WebView2 defaults. */
/** App commands that still work while the terminal has focus. */
const TERMINAL_PASSTHROUGH = new Set([
  "view.terminal", "terminal.new", "file.quickOpen", "view.commandPalette", "edit.findInFiles", "view.explorer",
  "build.build", "build.rebuild", "build.flash", "build.buildFlash", "view.problems", "serial.show",
  "view.scm", "debug.start", "debug.stop", "debug.restart", "debug.pause", "debug.stepOver", "debug.stepInto", "debug.stepOut", "view.debug", "view.debugConsole",
  "view.search", "view.extensions", "view.toggleSidebar", "go.nextTab", "go.prevTab", "go.workspaceSymbol",
  ...Array.from({ length: 9 }, (_, i) => `go.tab${i + 1}`),
]);

/** Commands Monaco runs itself with these keys when an editor has focus. */
const isEditorNative = (id: string) => id.startsWith("edit.") || ["go.line", "go.definition", "go.peekDefinition", "go.references", "go.nextProblem"].includes(id);
/** Normalized key -> command run by the window's keydown handler. */
const byKey = new Map<string, string>();
/** Chords ("ctrl+k ctrl+t") -> command; and their first keys. */
const byChord = new Map<string, string>();
/** Default keys of editor-native commands the user moved elsewhere: Monaco mustn't get them. */
const blockedKeys = new Set<string>();

function rebuildKeybindings() {
  byKey.clear();
  byChord.clear();
  blockedKeys.clear();
  const userChanged = (id: string) => id in settings.keybindings;
  // Extra keys of a few commands, unless the user changed that command's key.
  const aliases: [string, string][] = [
    ["ctrl+shift+f", "edit.findInFiles"],
    ["ctrl+shift+b", "build.build"], // VS Code's build shortcut
    ["ctrl+shift+=", "view.zoomIn"],
  ];
  for (const [k, id] of aliases) if (!userChanged(id)) byKey.set(k, id);
  for (const c of commands.values()) {
    const norm = c.key ? normalizeBinding(c.key) : "";
    if (userChanged(c.id) && c.defaultKey && isEditorNative(c.id) && !c.defaultKey.includes(" ")) blockedKeys.add(normalizeBinding(c.defaultKey));
    if (!norm) continue;
    if (norm.includes(" ")) byChord.set(norm, c.id);
    // Editor-native shortcuts are handled by Monaco itself when it has focus, unless the user moved them.
    else if (!isEditorNative(c.id) || userChanged(c.id)) byKey.set(norm, c.id);
  }
  // A key the user gave to another command isn't blocked.
  for (const k of byKey.keys()) blockedKeys.delete(k);
}

function installKeybindings() {
  rebuildKeybindings();
  let chord: string | null = null;

  window.addEventListener(
    "keydown",
    (e) => {
      if (document.querySelector(".quickpick-backdrop, .menu")) return;
      const combo = comboFromEvent(e);
      if (!combo) return;
      // Inside the terminal, keys go to the shell except a few app shortcuts (like VS Code).
      if ((e.target as HTMLElement)?.closest?.("#panel .xterm")) {
        const id = byKey.get(combo);
        if (id && TERMINAL_PASSTHROUGH.has(id)) {
          e.preventDefault();
          e.stopPropagation();
          exec(id);
        }
        return;
      }
      if (chord) {
        const id = byChord.get(`${chord} ${combo}`);
        chord = null;
        if (id) {
          e.preventDefault();
          e.stopPropagation();
          exec(id);
          return;
        }
      }
      if ([...byChord.keys()].some((c) => c.startsWith(combo + " "))) {
        chord = combo; // Monaco also uses Ctrl+K chords, so don't swallow it
        return;
      }
      // Keybindings contributed by extensions (with their `when` clauses) come first.
      if (handleExtensionKey(combo)) {
        e.preventDefault();
        e.stopPropagation();
        return;
      }
      const id = byKey.get(combo);
      if (id) {
        e.preventDefault();
        e.stopPropagation();
        exec(id);
        return;
      }
      if (blockedKeys.has(combo)) {
        e.preventDefault();
        e.stopPropagation();
        return;
      }
      // Swallow browser shortcuts that make no sense in an editor (reload, print, history...).
      if (["f5", "ctrl+r", "ctrl+shift+r", "ctrl+j", "ctrl+u", "f7", "ctrl+shift+i"].includes(combo) || (combo === "ctrl+h" && !editors.active)) {
        e.preventDefault();
      }
    },
    true,
  );
}

function registerLanguageFeatures() {
  const kindMap: Record<SymbolKind, monaco.languages.SymbolKind> = {
    function: monaco.languages.SymbolKind.Function,
    method: monaco.languages.SymbolKind.Method,
    class: monaco.languages.SymbolKind.Class,
    struct: monaco.languages.SymbolKind.Struct,
    enum: monaco.languages.SymbolKind.Enum,
    union: monaco.languages.SymbolKind.Struct,
    typedef: monaco.languages.SymbolKind.TypeParameter,
    macro: monaco.languages.SymbolKind.Constant,
    namespace: monaco.languages.SymbolKind.Namespace,
    label: monaco.languages.SymbolKind.Key,
    trait: monaco.languages.SymbolKind.Interface,
    module: monaco.languages.SymbolKind.Module,
  };

  monaco.languages.registerDocumentSymbolProvider("*", {
    provideDocumentSymbols: (model) =>
      editors.symbols(model).map((s) => {
        const range = new monaco.Range(s.line, s.column, s.endLine ?? s.line, s.endLine ? model.getLineMaxColumn(s.endLine) : s.column + s.name.length);
        return {
          name: s.name,
          detail: "",
          kind: kindMap[s.kind],
          tags: [],
          range,
          selectionRange: new monaco.Range(s.line, s.column, s.line, s.column + s.name.length),
        };
      }),
  });

  registerNavigation();
}

// ------------------------------------------------------------------ updates & onboarding

function startOnboarding() {
  showOnboarding({ exec, keyOf, remoteConnect });
}

function updateStatus(s: UpdateState) {
  switch (s.kind) {
    case "available":
      return statusBar.setUpdateStatus(`⇧ Update ${s.version}`, `Taara Editor ${s.version} is available — click to install`, "update-available", () => promptInstall());
    case "downloading":
      return statusBar.setUpdateStatus(`⇣ Downloading update${s.percent === null ? "…" : ` ${s.percent}%`}`, `Downloading Taara Editor ${s.version}`, "");
    case "installing":
      return statusBar.setUpdateStatus("⟳ Installing update…", `Installing Taara Editor ${s.version}; the editor restarts when done`, "");
    default:
      return statusBar.setUpdateStatus("", "", "");
  }
}

// ------------------------------------------------------------------ startup

const statusBar = new StatusBar($("statusbar"), $("breadcrumb"));

async function main() {
  await loadSettings();
  searchView.restoreState();
  await loadExtensions(); // registers extension themes before applying one
  settings.theme = await applyTheme(settings.theme);
  settings.iconTheme = await applyIconTheme(settings.iconTheme);
  onThemeScopes(() => refreshFileIcons()); // light/dark icon variants

  editors.init($("editor-host"), $("tabs"), $("welcome"));
  editors.startDiskWatch();
  initFileConflicts();
  editors.tabMenuExtras = (doc) => {
    const path = doc.path;
    if (!path) return [];
    const root = settings.session.folder;
    const sel = selectedForCompare();
    return [
      "-",
      { label: "Copy Path", action: () => navigator.clipboard.writeText(path) },
      { label: "Copy Relative Path", action: () => navigator.clipboard.writeText(root ? relativePath(root, path) : path) },
      { label: "Reveal in Explorer View", action: () => (editors.activate(doc), showView("explorer")) },
      ...(isRemote(path) ? [] : [{ label: "Reveal in File Explorer", action: () => void invoke("reveal_in_file_explorer", { path }).catch((e) => message(errorMessage(e), { title: "Taara Editor", kind: "error" })) }]),
      "-",
      { label: "Select for Compare", action: () => selectForCompare(path) },
      { label: sel ? `Compare with '${basename(sel)}'` : "Compare with Selected", disabled: !sel || samePath(sel, path), action: () => void compareWithSelected(path) },
      { label: "Compare With...", action: () => (editors.activate(doc), void compareActiveWith()) },
    ];
  };
  registerCommands();
  registerLanguageFeatures();
  initIndexing();
  onIndexStatus((text, detail) => statusBar.setIndexStatus(text, detail, () => indexWorkspace()));
  registerClangdProviders();
  statusBar.onRemoteClick(remoteMenu);
  setIdentityLookup((target) => settings.remote.recent.find((r) => r.target === target)?.identity);
  onRemoteChange(updateRemoteStatus);
  updateRemoteStatus();
  onClangdStatus((state, text, detail) => {
    const icon = { off: "", missing: "⚠", starting: "⟳", indexing: "⟳", installing: "⇣", ready: "✓", error: "✗" }[state];
    statusBar.setClangdStatus(text ? `${icon} ${text}` : "", detail, `clangd-${state}`, clangdMenu);
  });
  statusBar.onProblemsClick(() => terminal.showView("problems"));
  onBuildStatus((text, detail, cls) => statusBar.setBuildStatus(text, detail, cls, () => terminal.showView(cls === "build-failed" ? "problems" : "terminal")));
  buildMenuBar();
  buildToolbar();
  const eolRefreshers: (() => void)[] = [];
  editors.onEachEditor((ed) => eolRefreshers.push(installEolMarkers(ed, () => settings.renderWhitespace)));
  refreshEolMarkers = () => eolRefreshers.forEach((r) => r());
  buildActivityBar();
  planning.onPlanningChange(updatePlanningBadge);
  planning.initPlanning({
    reveal: (t) => {
      showView("planning");
      planningView.reveal(t);
    },
  });
  updatePlanningBadge();
  installKeybindings();
  initEditorConfig();
  initSaveParticipants();
  initAutoSave();
  macro.initMacros({
    exec,
    onStateChange: (recording) => statusBar.setMacroRecording(recording ? { onClick: () => exec("macro.toggleRecord") } : null),
  });
  initSettingsEditor({ applyEditorOptions: applyPreferences, exec });
  initKeybindingsEditor({
    list: () =>
      [...commands.values()].map((c) => ({ id: c.id, label: c.label, key: c.key, defaultKey: c.defaultKey, user: c.id in settings.keybindings })),
    setKey: setKeybinding,
  });

  outline = new Outline($("outline"), () => setOutlineVisible(false));
  dbg.initDebugEditor();
  git.initGitEditor();
  git.onGitChange(updateGitStatus);
  statusBar.onGitClick(() => branchPicker(), () => gitAction(() => git.sync()));
  createDebugToolbar($("editor-area"), debugActions);
  terminal = new TerminalPanel($("panel"), $("panel-sash"));
  terminal.onDebugCommand = (cmd) => dbg.consoleCommand(cmd);
  serialMonitor = new SerialMonitor();
  serialMonitor.onStatus = (text, title) => statusBar.setSerialStatus(text, title, () => terminal.showView("serial"));
  terminal.attachSerial(serialMonitor);
  initCopilot({ statusBar, terminal });
  initExtensionHost({
    statusBar,
    terminal,
    registerCommand: (id, label, run) => {
      extCommandIds.add(id);
      command(id, label, undefined, run);
      if (id in settings.keybindings) rebuildKeybindings();
    },
    unregisterCommand: (id) => {
      extCommandIds.delete(id);
      commands.delete(id);
    },
    runTaaraCommand: (id) => {
      if (extCommandIds.has(id) || !commands.has(id)) return false;
      exec(id);
      return true;
    },
    taaraCommandIds: () => [...commands.keys()].filter((id) => !extCommandIds.has(id)),
    openFolder: (path) => openFolder(path),
    workspaceFoldersChanged: () => workspaceFoldersChanged(),
    reloadWindow: () => reloadWindow(),
    addSidebarView,
    removeSidebarView,
    revealSidebarView: (id) => showView(id),
    openSettings: (query) => openSettingsEditor(query),
  });
  onExtHostStatus((s, detail) => {
    if (s === "crashed" || s === "no-node") console.warn(`[exthost] ${s}: ${detail}`);
  });
  onThemeScopes(() => {
    extHostThemeChanged();
    refreshWebviewThemes();
  });
  dbg.onDebugConsole((text, kind) => terminal.debugLog(text, kind));
  terminal.listShells().then((s) => (terminalShells = s));
  if (settings.panelVisible) terminal.show(false);
  $("sidebar").style.width = `${settings.sidebarWidth}px`;
  $("outline").style.width = `${settings.outlineWidth}px`;
  makeSash($("sidebar-sash"), () => settings.sidebarWidth, (w) => {
    settings.sidebarWidth = w;
    $("sidebar").style.width = `${w}px`;
    saveSettings();
  });
  makeSash($("outline-sash"), () => settings.outlineWidth, (w) => {
    settings.outlineWidth = w;
    $("outline").style.width = `${w}px`;
    saveSettings();
  }, true);
  // Where a side bar's sash meets the panel's: drag both at once.
  const panelSize = { getHeight: () => terminal.height, setHeight: (px: number) => terminal.setHeight(px), done: () => saveSettings() };
  installSashCorner({
    vSash: $("sidebar-sash"), hSash: $("panel-sash"), side: "left", ...panelSize,
    getWidth: () => settings.sidebarWidth,
    setWidth: (w) => ((settings.sidebarWidth = w), ($("sidebar").style.width = `${w}px`)),
  });
  installSashCorner({
    vSash: $("outline-sash"), hSash: $("panel-sash"), side: "right", ...panelSize,
    getWidth: () => settings.outlineWidth,
    setWidth: (w) => ((settings.outlineWidth = w), ($("outline").style.width = `${w}px`)),
  });
  if (settings.sidebarView.startsWith("ext:")) wantedView = settings.sidebarView;
  showView(settings.sidebarView);
  setSidebarVisible(settings.sidebarVisible);
  setOutlineVisible(settings.outlineVisible);
  renderWelcome();

  editors.on("active", updateTitle);
  editors.on("content", updateTitle);
  editors.on("docs", () => saveSession());

  // Restore the previous session.
  const { folder, openFiles, activeFile, workspaceFile } = settings.session;
  if (folder) await openFolder(workspaceFile ?? folder, false).catch(() => {});
  else explorer.render();
  // Silent: a file that is gone may still come back from its hot exit backup below.
  for (const f of openFiles) await editors.open(f, { focus: false, silent: true }).catch(() => {});
  // Unsaved changes and untitled tabs of the last session (hot exit, or a crash).
  await restoreBackups();
  initHotExit();
  for (const p of settings.session.pinnedFiles ?? []) {
    const d = editors.findByPath(p);
    if (d) editors.setPinned(d, true);
  }
  bookmarks.initBookmarks();
  tokenStyles.initTokenStyles((id) => void exec(id));
  initPlanningMenu();
  if (activeFile) {
    const d = editors.findByPath(activeFile);
    if (d) editors.activate(d);
  }
  initNavHistory();

  if (!folder) startClangd(); // openFolder() already started it otherwise

  // Files passed on the command line / "Open with".
  const startup = await api.startupPaths().catch(() => []);
  if (startup.length) await openPaths(startup);
  // ...and by later launches, which hand them to this window (single instance).
  listen<string[]>("open-paths", (e) => void openPaths(e.payload));

  statusBar.render();
  updateTitle();

  onUpdateState(updateStatus);
  initUpdater({
    beforeInstall: async () => {
      if (!(await prepareQuit())) return false;
      await saveSession();
      await saveSettings(true);
      return true;
    },
  });
  if (!settings.onboarded && !startup.length) startOnboarding();
  startExtensionHost();

  getCurrentWebview().onDragDropEvent((event) => {
    if (event.payload.type === "drop") openPaths(event.payload.paths);
  });

  await appWindow.onCloseRequested(async (event) => {
    if (!(await prepareQuit())) {
      event.preventDefault();
      return;
    }
    await saveSession();
    await stopExtensionHost(2000);
  });

  // No browser context menu outside inputs (Monaco has its own).
  window.addEventListener("contextmenu", (e) => {
    const t = e.target as HTMLElement;
    if (!t.closest("input, textarea, .monaco-editor")) e.preventDefault();
  });
}

// Monaco rejects superseded operations (peek, hover...) with "Canceled"; not an error.
window.addEventListener("unhandledrejection", (e) => {
  const r = e.reason as Error | undefined;
  if (r?.name === "Canceled" || r?.message === "Canceled") e.preventDefault();
});

// Handle for automated UI tests over the DevTools protocol. Only in dev builds
// or builds made with VITE_TAARA_TEST=1; release builds don't contain it.
if (import.meta.env.DEV || import.meta.env.VITE_TAARA_TEST === "1") {
  (window as any).__taaraDebug = {
    editors,
    monaco,
    get terminal() {
      return terminal;
    },
  };
}

main().catch((e) => {
  console.error(e);
  message(`Taara Editor failed to start:\n\n${errorMessage(e)}`, { title: "Taara Editor", kind: "error" });
});
