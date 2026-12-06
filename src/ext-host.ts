// Runs the code of VS Code extensions: starts the Node.js extension host
// (src-tauri/exthost/host.js) and serves its requests with Taara's UI
// (messages, pickers, editors, terminals, status bar, output channels...).
// Documents, editors, diagnostics and settings are mirrored to the host.
import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { open as openDialog, save as saveDialog } from "@tauri-apps/plugin-dialog";
import { languageForPath, monaco } from "./monaco-setup";
import { api, type ExtensionInfo } from "./api";
import { connect, isRemote, remotePath, splitRemote } from "./remote";
import { normalizeBinding } from "./keys";
import { parseJsonc, setWorkspaceFolders, updateWorkspaceSetting, workspaceFolders, workspaceSettings } from "./workspace";
import { showFolderPicker } from "./ui/quickpick";
import { editors, type Doc, type ExtraTab } from "./editor-manager";
import { h } from "./ui/dom";
import { saveSettings, settings } from "./settings";
import { installedExtensions } from "./extension-host";
import { currentThemeInfo } from "./themes";
import { allProblems, onProblemsChanged } from "./problems";
import { notify, progressNotification } from "./ui/notifications";
import { showInputBox, showQuickPick } from "./ui/quickpick";
import { renderCodicons, type StatusBar } from "./ui/statusbar";
import type { TerminalPanel } from "./ui/terminal-panel";
import { WebviewFrame, webviewTheme } from "./ui/webviews";
import { convertFileSrc } from "@tauri-apps/api/core";

export interface ExtHostDeps {
  statusBar: StatusBar;
  terminal: TerminalPanel;
  /** Add / remove a Command Palette entry. */
  registerCommand(id: string, label: string, run: () => unknown): void;
  unregisterCommand(id: string): void;
  /** Run one of Taara's own commands; returns false if there is no such command. */
  runTaaraCommand(id: string): boolean;
  taaraCommandIds(): string[];
  openFolder(path: string): Promise<void>;
  reloadWindow(): void;
  /** Sidebar views contributed by extensions (activity bar entries). */
  /** `aliases`: ids of containers merged into this one (a saved session may name them). */
  addSidebarView(v: { id: string; title: string; iconCss: string; el: HTMLElement; onVisibility: (visible: boolean) => void; aliases?: string[] }): void;
  removeSidebarView(id: string): void;
  revealSidebarView(id: string): void;
  /** workspace.updateWorkspaceFolders changed the folders of the window. */
  workspaceFoldersChanged(): Promise<void>;
  /** workbench.action.openSettings: show the Settings editor searching for `query`. */
  openSettings(query: string): void;
}

type Status = "off" | "starting" | "running" | "stopped" | "crashed" | "no-node";

const HOST_LOG = "Extension Host";
let deps: ExtHostDeps;
let procId: number | null = null;
let status: Status = "off";
let stopping = false;
let crashes: number[] = [];
let nodeDeclined = false;
const statusListeners: ((s: Status, detail: string) => void)[] = [];

export const extHostStatus = () => status;

export function onExtHostStatus(l: (s: Status, detail: string) => void) {
  statusListeners.push(l);
}

function setStatus(s: Status, detail = "") {
  status = s;
  statusListeners.forEach((l) => l(s, detail));
}

function log(text: string) {
  deps?.terminal.outputUpdate(HOST_LOG, "append", text.endsWith("\n") ? text : text + "\n");
}

/** Extensions whose code runs in the host (enabled, with a Node.js entry point). */
export function codeExtensions(): ExtensionInfo[] {
  return installedExtensions.filter((e) => !settings.disabledExtensions.includes(e.id) && typeof e.manifest?.main === "string");
}

// ------------------------------------------------------------------ remote host

/**
 * Set while the host runs on an SSH host (remote folder open): it sees POSIX
 * paths ("/home/u/x.c") where Taara has "ssh://<label>/home/u/x.c". Messages
 * are translated at the boundary (`toHost` / `fromHost`).
 */
let remote: { label: string; conn: number; prefix: string; extensions: { remote: string; local: string }[] } | null = null;
/** What the running host was started for ("local", "ssh:<label>", + workspace file). */
let hostMode = "";
let startedOnce = false;

function wantedMode() {
  const f = settings.session.folder;
  return `${isRemote(f) ? "ssh:" + splitRemote(f).label : "local"}|${settings.session.workspaceFile ?? ""}`;
}

/** Fields of host -> UI messages that hold paths / document keys. */
const PATH_KEYS = new Set(["key", "keys", "rightKey", "leftKey", "originalKey", "newKey", "$uri", "path", "cwd", "defaultPath", "extensionPath", "localResourceRoots", "icon", "file"]);
/** Fields never translated (document text, webview payloads). */
const OPAQUE_KEYS = new Set(["text", "html", "message", "content", "contents", "snippet"]);

function toHost(v: any, key = ""): any {
  if (!remote || OPAQUE_KEYS.has(key)) return v;
  if (typeof v === "string") return v.startsWith(remote.prefix + "/") ? v.slice(remote.prefix.length) : v;
  if (Array.isArray(v)) return v.map((x) => toHost(x, key));
  if (v && typeof v === "object") {
    const out: any = {};
    for (const [k, x] of Object.entries(v)) out[k] = toHost(x, k);
    return out;
  }
  return v;
}

function fromHost(v: any, key = "", inPath = false): any {
  if (!remote || OPAQUE_KEYS.has(key)) return v;
  if (typeof v === "string") return inPath && v.startsWith("/") ? remote.prefix + v : v;
  if (Array.isArray(v)) return v.map((x) => fromHost(x, key, inPath));
  if (v && typeof v === "object") {
    const out: any = {};
    for (const [k, x] of Object.entries(v)) out[k] = fromHost(x, k, PATH_KEYS.has(k));
    return out;
  }
  return v;
}

/** A file of a remote extension -> the same file in its local copy (icons). */
function localExtFile(p: string): string | null {
  if (!remote) return p;
  const posix = p.startsWith(remote.prefix) ? p.slice(remote.prefix.length) : p;
  for (const e of remote.extensions) if (posix.startsWith(e.remote + "/")) return e.local + "\\" + posix.slice(e.remote.length + 1).replace(/\//g, "\\");
  return null;
}

// Remote process ids start at 2^30 (remote_host.rs), local ones are small.
const isRemoteProc = (id: number) => id >= 2 ** 30;
const procWrite = (id: number, text: string) => invoke(isRemoteProc(id) ? "ssh_proc_write" : "proc_write", { id, text });
const procKill = (id: number) => invoke(isRemoteProc(id) ? "ssh_proc_kill" : "proc_kill", { id });

// ------------------------------------------------------------------ RPC

let nextId = 1;
const pending = new Map<number, { resolve: (v: any) => void; reject: (e: Error) => void }>();
let queue: string[] = [];
let flushing: Promise<void> = Promise.resolve();
let flushScheduled = false;

/** Messages are batched and written in order (one proc_write per tick). */
function send(msg: object) {
  if (procId === null) return;
  queue.push(JSON.stringify(toHost(msg)));
  if (flushScheduled) return;
  flushScheduled = true;
  queueMicrotask(() => {
    flushScheduled = false;
    const text = queue.join("\n") + "\n";
    queue = [];
    const id = procId;
    flushing = flushing.then(() => (id === null ? undefined : procWrite(id, text).then(() => undefined, (e) => log(`[taara] write failed: ${e}`))));
  });
}

export function hostRequest<T = unknown>(m: string, a: object = {}): Promise<T> {
  if (procId === null) return Promise.reject(new Error("The extension host is not running"));
  const id = nextId++;
  return new Promise((resolve, reject) => {
    pending.set(id, { resolve, reject });
    send({ t: "req", id, m, a });
  });
}

export function hostNotify(m: string, a: object = {}) {
  send({ t: "evt", m, a });
}

type Handler = (a: any) => unknown;
const handlers: Record<string, Handler> = {};
const events: Record<string, Handler> = {};

async function onLine(line: string) {
  let msg: any;
  try {
    msg = fromHost(JSON.parse(line));
  } catch {
    log(line);
    return;
  }
  if (msg.t === "res") {
    const p = pending.get(msg.id);
    if (!p) return;
    pending.delete(msg.id);
    if ("e" in msg) p.reject(new Error(msg.e));
    else p.resolve(msg.r);
  } else if (msg.t === "req") {
    try {
      const fn = handlers[msg.m];
      if (!fn) throw new Error(`Taara does not support '${msg.m}' yet`);
      const r = await fn(msg.a ?? {});
      send({ t: "res", id: msg.id, r: r === undefined ? null : r });
    } catch (e) {
      send({ t: "res", id: msg.id, e: e instanceof Error ? e.message : String(e) });
    }
  } else if (msg.t === "evt") {
    try {
      events[msg.m]?.(msg.a ?? {});
    } catch (e) {
      console.error(`[exthost] ${msg.m}`, e);
    }
  }
}

// ------------------------------------------------------------------ lifecycle

interface NodeInfo {
  path: string;
  version: string;
  source: string;
}

async function findNode(interactive: boolean): Promise<NodeInfo | null> {
  const node = await invoke<NodeInfo | null>("node_find").catch(() => null);
  if (node) return node;
  if (!interactive || nodeDeclined) return null;
  const names = codeExtensions().map((e) => e.displayName).join(", ");
  const choice = await notify({
    severity: "info",
    message: `${names} need${codeExtensions().length === 1 ? "s" : ""} Node.js to run. Download Node.js 22 LTS from nodejs.org (about 30 MB, checksum verified)?`,
    items: ["Install Node.js", "Not Now"],
    source: "Taara Extension Host",
  });
  if (choice !== 0) {
    nodeDeclined = true;
    return null;
  }
  const p = progressNotification("Installing Node.js…", false, () => {});
  try {
    const n = await invoke<NodeInfo>("node_install");
    p.close();
    notify({ severity: "info", message: `Node.js ${n.version} installed.` });
    return n;
  } catch (e) {
    p.close();
    notify({ severity: "error", message: `Could not install Node.js: ${e}` });
    return null;
  }
}

let listening = false;

async function listenOnce() {
  if (listening) return;
  listening = true;
  await listen<{ id: number; stream: string; line: string }>("proc://line", (e) => {
    if (e.payload.id !== procId) return;
    if (e.payload.stream === "out") onLine(e.payload.line);
    else log(e.payload.line);
  });
  await listen<{ id: number; code: number | null }>("proc://exit", (e) => {
    if (e.payload.id !== procId) return;
    procId = null;
    for (const p of pending.values()) p.reject(new Error("The extension host stopped"));
    pending.clear();
    resetUiState();
    if (stopping) {
      setStatus("stopped");
      return;
    }
    log(`[taara] extension host exited with code ${e.payload.code ?? "?"}`);
    const now = Date.now();
    crashes = [...crashes.filter((t) => now - t < 60000), now];
    if (crashes.length <= 3) {
      setStatus("crashed", "restarting");
      setTimeout(() => startExtensionHost(), 1000);
    } else {
      setStatus("crashed", `The extension host crashed ${crashes.length} times in a minute`);
      notify({ severity: "error", message: "The extension host terminated unexpectedly several times and was not restarted.", items: ["Restart", "Show Log"] }).then((i) => {
        if (i === 0) {
          crashes = [];
          startExtensionHost();
        } else if (i === 1) deps.terminal.outputShow(HOST_LOG);
      });
    }
  });
}

function themeKind() {
  const ui = currentThemeInfo().uiTheme;
  return ui === "vs" ? 1 : ui === "hc-black" ? 3 : ui === "hc-light" ? 4 : 2;
}

/** Folders the host can reach: the remote ones on an SSH host, else the local ones. */
function folders() {
  return workspaceFolders()
    .filter((f) => (remote ? f.startsWith(remote.prefix + "/") : !isRemote(f)))
    .map((f) => ({ path: f, name: f.split(/[\\/]/).filter(Boolean).pop() ?? f }));
}

/** Workspace-scoped settings: the .code-workspace file, else the folder's .vscode/settings.json. */
async function workspaceConfig(): Promise<Record<string, unknown>> {
  if (settings.session.workspaceFile) return workspaceSettings();
  const f = settings.session.folder;
  if (!f) return {};
  try {
    const file = await api.readTextFile(`${f}${isRemote(f) ? "/" : "\\"}.vscode${isRemote(f) ? "/" : "\\"}settings.json`);
    const v = parseJsonc(file.content);
    return v && typeof v === "object" ? v : {};
  } catch {
    return {};
  }
}

/** Write a workspace-scoped setting (ConfigurationTarget.Workspace / WorkspaceFolder). */
async function writeWorkspaceConfig(key: string, value: unknown) {
  if (await updateWorkspaceSetting(key, value)) return;
  const f = settings.session.folder;
  if (!f) throw new Error("Unable to write to Workspace Settings because no workspace is opened.");
  const sep = isRemote(f) ? "/" : "\\";
  const dir = `${f}${sep}.vscode`;
  const path = `${dir}${sep}settings.json`;
  let json: Record<string, unknown> = {};
  try {
    json = parseJsonc((await api.readTextFile(path)).content) ?? {};
  } catch {
    await api.createDir(dir).catch(() => {});
  }
  if (value === null || value === undefined) delete json[key];
  else json[key] = value;
  await api.writeTextFile(path, JSON.stringify(json, null, 4) + "\n", "utf-8");
}

function editorDefaults() {
  return {
    "editor.fontSize": settings.fontSize,
    "editor.fontFamily": settings.fontFamily,
    "editor.tabSize": settings.tabSize,
    "editor.insertSpaces": settings.insertSpaces,
    "editor.wordWrap": settings.wordWrap ? "on" : "off",
    "editor.minimap.enabled": settings.minimap,
    "files.eol": "auto",
    "window.zoomLevel": 0,
  };
}

/** Start (or restart) the host when there are extensions with code. */
export async function startExtensionHost(interactive = true): Promise<void> {
  if (!deps || procId !== null || status === "starting") return;
  startedOnce = true;
  if (!settings.extensionHost.enabled) return setStatus("off", "disabled in settings");
  const exts = codeExtensions();
  if (!exts.length) return setStatus("off", "no extension needs it");
  setStatus("starting");
  const mode = wantedMode();
  const folder = settings.session.folder;
  try {
    await listenOnce();
    if (!settings.extensionHost.machineId) {
      settings.extensionHost.machineId = Array.from(crypto.getRandomValues(new Uint8Array(32)), (b) => b.toString(16).padStart(2, "0")).join("");
      saveSettings();
    }
    stopping = false;
    // A page reload loses procId: stop the host the previous page started.
    const previous = Number(sessionStorage.getItem("taara.exthost.proc"));
    if (previous) await procKill(previous).catch(() => {});

    let storage: string;
    let extPaths: string[];
    let shell: string;
    if (isRemote(folder)) {
      // Remote folder: run the host on the SSH host (Node.js, scripts and extensions are copied there).
      const { label } = splitRemote(folder);
      const conn = await connect(label);
      const p = progressNotification(`Setting up extensions on ${label}…`, false, () => {});
      const unlisten = await listen<string>("remote-host://progress", (e) => p.report(e.payload));
      let info: { node: string; node_version: string; script: string; storage: string; home: string; extensions: { id: string; path: string; local: string }[] };
      try {
        info = await invoke("ssh_host_prepare", { id: conn.id, extensions: exts.map((e) => ({ id: e.id, version: e.version, path: e.path })) });
      } finally {
        unlisten();
        p.close();
      }
      remote = { label, conn: conn.id, prefix: remotePath(label, "/").slice(0, -1), extensions: info.extensions.map((x) => ({ remote: x.path, local: x.local })) };
      await invoke("webview_set_remote", { conn: conn.id, extensions: info.extensions.map((x) => [x.path, x.local]) });
      const q = (s: string) => `'${s.replace(/'/g, `'\\''`)}'`;
      const cwd = splitRemote(folder).path;
      procId = await invoke<number>("ssh_proc_start", { id: conn.id, command: `cd ${q(cwd)} 2>/dev/null; VSCODE_PID= TAARA_EXTENSION_HOST=1 exec ${q(info.node)} ${q(info.script)}` });
      log(`[taara] starting extension host on ${label} with Node.js ${info.node_version} (${info.node})`);
      storage = info.storage;
      extPaths = exts.map((e) => info.extensions.find((x) => x.id === e.id)?.path ?? e.path);
      shell = "/bin/bash";
    } else {
      remote = null;
      await invoke("webview_set_remote", { conn: null, extensions: [] });
      const node = await findNode(interactive);
      if (!node) return setStatus("no-node", "Node.js is not installed");
      const paths = await invoke<{ script: string; storage: string }>("exthost_paths");
      procId = await invoke<number>("proc_start", {
        command: node.path,
        args: [paths.script],
        cwd: folders()[0]?.path ?? null,
        env: { VSCODE_PID: "", TAARA_EXTENSION_HOST: "1" },
      });
      log(`[taara] starting extension host with Node.js ${node.version} (${node.source}: ${node.path})`);
      storage = paths.storage;
      extPaths = exts.map((e) => e.path);
      shell = (await deps.terminal.listShells().catch(() => []))[0]?.path ?? "";
    }
    sessionStorage.setItem("taara.exthost.proc", String(procId));
    hostMode = mode;
    const info = await hostRequest<{ node: string; pid: number }>("init", {
      storage,
      env: {
        machineId: settings.extensionHost.machineId,
        sessionId: crypto.randomUUID(),
        language: "en",
        shell,
        remoteName: remote ? "ssh-remote" : undefined,
        // Extensions build webview URLs with it; the UI is always this Windows app.
        webviewOrigin: "http://taara-webview.localhost",
      },
      config: settings.extConfig,
      workspaceConfig: await workspaceConfig(),
      workspaceFile: settings.session.workspaceFile,
      configDefaults: editorDefaults(),
      folders: folders(),
      colorThemeKind: themeKind(),
      extensions: exts.map((e, i) => ({ path: extPaths[i], manifest: e.manifest })),
    });
    registerContributedCommands(exts);
    registerKeybindings(exts);
    await registerViewContainers(exts);
    syncAllDocuments();
    syncEditors();
    syncTabs();
    lastDiags.clear();
    syncDiagnostics();
    setStatus("running", `Node.js ${info.node}, ${exts.length} extension${exts.length === 1 ? "" : "s"}${remote ? ` on ${remote.label}` : ""}`);
    await hostRequest("start");
  } catch (e) {
    log(`[taara] extension host failed to start: ${e}`);
    setStatus("crashed", String(e));
    if (remote || isRemote(folder)) {
      notify({ severity: "error", message: `Extensions could not start on the remote host: ${e instanceof Error ? e.message : e}`, items: ["Show Log"] }).then((i) => i === 0 && showExtensionHostLog());
    }
  }
}

/** Deactivate extensions (lets them clean up, e.g. lock files), then stop the process. */
export async function stopExtensionHost(timeoutMs = 3000): Promise<void> {
  if (procId === null) return;
  stopping = true;
  const id = procId;
  await Promise.race([hostRequest("deactivate").catch(() => {}), new Promise((r) => setTimeout(r, timeoutMs))]);
  await procKill(id).catch(() => {});
  if (procId === id) procId = null;
  remote = null;
  hostMode = "";
  resetUiState();
  setStatus("stopped");
}

export async function restartExtensionHost() {
  await stopExtensionHost();
  crashes = [];
  status = "off";
  await startExtensionHost();
}

export function showExtensionHostLog() {
  deps.terminal.outputShow(HOST_LOG, false);
}

/** Clear everything the extensions put into the UI (status items, terminals stay). */
function resetUiState() {
  for (const h of statusHandles) deps.statusBar.removeExtItem(h);
  statusHandles.clear();
  for (const id of contributedIds) deps.unregisterCommand(id);
  contributedIds.clear();
  for (const p of progress.values()) p.close?.();
  progress.clear();
  for (const d of known.values()) d.subs.forEach((s) => s.dispose());
  known.clear();
  for (const p of panels.values()) {
    p.frame.dispose();
    editors.removeExtraTab(p.tab);
  }
  panels.clear();
  for (const c of containers.values()) deps.removeSidebarView(c.id);
  containers.clear();
  containerAlias.clear();
  viewSections.clear();
  contextKeys.clear();
}

// ------------------------------------------------------------------ commands

const contributedIds = new Set<string>();
const contextKeys = new Map<string, unknown>();

/** Commands from `contributes.commands` appear in the Command Palette before activation. */
function registerContributedCommands(exts: ExtensionInfo[]) {
  for (const e of exts) {
    const c = e.manifest?.contributes ?? {};
    const hidden = new Set<string>((c.menus?.commandPalette ?? []).filter((m: any) => m.when === "false").map((m: any) => m.command));
    for (const cmd of c.commands ?? []) {
      if (!cmd?.command || hidden.has(cmd.command)) continue;
      const title = typeof cmd.title === "string" ? cmd.title : (cmd.title?.value ?? cmd.command);
      const category = typeof cmd.category === "string" ? cmd.category : cmd.category?.value;
      contributedIds.add(cmd.command);
      deps.registerCommand(cmd.command, category ? `${category}: ${title}` : title, () => executeExtensionCommand(cmd.command));
    }
  }
}

export async function executeExtensionCommand(id: string, args: unknown[] = []) {
  try {
    return await hostRequest("executeCommand", { id, args });
  } catch (e) {
    notify({ severity: "error", message: `Command '${id}' failed: ${e instanceof Error ? e.message : e}` });
  }
}

function isContributed(id: string) {
  return codeExtensions().some((e) => (e.manifest?.contributes?.commands ?? []).some((c: any) => c?.command === id));
}

const reviveArg = (a: any) => (a && typeof a === "object" && "$uri" in a ? (a.$uri as string) : a);

async function builtinCommand(id: string, args: any[]): Promise<{ handled: boolean; result?: unknown }> {
  const [a0, a1] = args.map(reviveArg);
  switch (id) {
    case "setContext":
      contextKeys.set(String(a0), a1);
      updateContainers();
      for (const d of diffs.values()) renderDiffToolbar(d);
      return { handled: true };
    case "vscode.open":
    case "vscode.openWith":
      if (typeof a0 === "string" && /^https?:/i.test(a0)) await invoke("open_external", { url: a0 });
      else if (typeof a0 === "string") await openKey(a0, {});
      return { handled: true };
    case "vscode.diff": {
      const left = typeof args[0] === "object" && args[0] && "$uri" in args[0] ? (args[0].$uri as string) : null;
      const right = typeof args[1] === "object" && args[1] && "$uri" in args[1] ? (args[1].$uri as string) : null;
      if (left && right) await openDiff(left, right, typeof args[2] === "string" ? args[2] : "", (args[3] ?? {}) as { preserveFocus?: boolean });
      return { handled: true };
    }
    case "vscode.changes": {
      // [title, [[resource, original, modified], ...]]: one diff tab per file.
      const list = Array.isArray(args[1]) ? (args[1] as any[]) : [];
      for (const entry of list) {
        const [, orig, mod] = entry ?? [];
        if (orig?.$uri && mod?.$uri) await openDiff(orig.$uri, mod.$uri, `${typeof args[0] === "string" ? args[0] + ": " : ""}${String(mod.$uri).split(/[\\/]/).pop()}`, {});
      }
      return { handled: true };
    }
    case "vscode.openFolder":
      if (typeof a0 === "string") await deps.openFolder(a0);
      return { handled: true };
    case "workbench.action.reloadWindow":
      deps.reloadWindow();
      return { handled: true };
    case "workbench.action.focusFirstEditorGroup":
    case "workbench.action.focusActiveEditorGroup":
      editors.editor.focus();
      return { handled: true };
    case "workbench.action.files.save":
      return { handled: true, result: await editors.save() };
    case "workbench.action.files.saveAs":
      return { handled: true, result: await editors.saveAs() };
    case "workbench.action.closeActiveEditor":
      return { handled: true, result: await editors.close() };
    case "workbench.action.openSettings":
    case "workbench.action.openSettings2":
    case "workbench.action.openGlobalSettings":
      deps.openSettings(typeof a0 === "string" ? a0.replace(/^@ext:/, "") : typeof (a0 as any)?.query === "string" ? (a0 as any).query : "");
      return { handled: true };
    case "workbench.action.openSettingsJson":
      notify({ severity: "info", message: `Extension settings are stored in Taara's settings.json under "extConfig"${a0 ? ` (${a0})` : ""}.` });
      return { handled: true };
    case "revealInExplorer":
    case "revealFileInOS":
    case "workbench.action.lockEditorGroup":
    case "workbench.action.unlockEditorGroup":
    case "workbench.action.pinEditor":
    case "workbench.action.moveEditorToNewWindow":
    case "workbench.action.terminal.clearSelection":
    case "notebook.cell.quitEdit":
      return { handled: true };
  }
  // "<viewId>.focus" / "workbench.view.extension.<containerId>": show a contributed view.
  const viewFocus = /^(.+)\.(focus|open)$/.exec(id);
  if (viewFocus && viewSections.has(viewFocus[1])) {
    await revealView(viewFocus[1]);
    return { handled: true };
  }
  const container = /^workbench\.view\.extension\.(.+)$/.exec(id);
  const containerId = container ? (containerAlias.get(container[1]) ?? container[1]) : "";
  if (container && containers.has(containerId)) {
    // A merged twin (e.g. Claude Code's chat under its Sessions icon): expand its own section.
    const own = containerId !== container[1] ? containers.get(containerId)!.views.find((v) => v.source === container[1] && evalWhen(v.when) && evalWhen(v.containerWhen)) : undefined;
    if (own) await revealView(own.id);
    else deps.revealSidebarView(`ext:${containerId}`);
    return { handled: true };
  }
  if (/^workbench\.action\.(newGroup|splitEditor|focus(Left|Right|Above|Below|Next|Previous|First|Second|Third)Group|moveEditorTo|moveEditorToNewWindow|joinTwoGroups|joinAllGroups|closeGroup|closeEditorsInGroup|evenEditorWidths|toggleEditorGroupLayout|(un)?lockEditorGroup|(un)?pinEditor|keepEditor)/.test(id))
    return { handled: true }; // Taara has a single editor group
  if (deps.runTaaraCommand(id)) return { handled: true };
  return { handled: false };
}

// ------------------------------------------------------------------ keybindings

interface KeyBinding {
  key: string;
  command: string;
  when?: string;
  args?: unknown;
}
let keybindings: KeyBinding[] = [];

function registerKeybindings(exts: ExtensionInfo[]) {
  keybindings = [];
  for (const e of exts) {
    for (const k of e.manifest?.contributes?.keybindings ?? []) {
      // Same form as the window's keydown handler ("ctrl+shift+escape"); chords aren't supported.
      const key = normalizeBinding(String(k?.win ?? k?.key ?? "").replace(/\b(cmd|meta)\b/gi, "ctrl"));
      if (!key || !k.command || key.includes(" ")) continue;
      keybindings.push({ key, command: k.command, when: k.when, args: k.args });
    }
  }
}

/** Context keys that depend on where the focus is (for keybinding `when` clauses). */
function focusContext() {
  const el = document.activeElement as HTMLElement | null;
  const editorTextFocus = editors.editor?.hasTextFocus?.() ?? false;
  contextKeys.set("editorTextFocus", editorTextFocus);
  contextKeys.set("editorFocus", editorTextFocus || !!editors.editor?.hasWidgetFocus?.());
  contextKeys.set("terminalFocus", !!el?.closest?.("#panel .xterm"));
  contextKeys.set("webviewFocus", el?.tagName === "IFRAME");
  contextKeys.set("editorLangId", editors.active?.model.getLanguageId() ?? "");
  contextKeys.set("resourceExtname", editors.active?.path?.match(/\.[^.\\/]+$/)?.[0] ?? "");
}

/** Run an extension keybinding for this key combo ("ctrl+shift+escape"); true if one matched. */
export function handleExtensionKey(combo: string): boolean {
  if (!keybindings.length || procId === null) return false;
  const matches = keybindings.filter((k) => k.key === combo);
  if (!matches.length) return false;
  focusContext();
  // Later contributions win, like VS Code.
  const hit = [...matches].reverse().find((k) => evalWhen(k.when));
  if (!hit) return false;
  runCommandFromUi(hit.command, hit.args === undefined ? [] : [hit.args]);
  return true;
}

// ------------------------------------------------------------------ when clauses

/** Evaluate a VS Code `when` clause against the context keys (common subset). */
export function evalWhen(expr: string | undefined): boolean {
  if (!expr || !expr.trim()) return true;
  const tokens = expr.match(/\s*(&&|\|\||===|!==|==|!=|=~|<=|>=|<|>|!|\(|\)|'[^']*'|"[^"]*"|[^\s&|!=<>()'"]+)/g)?.map((t) => t.trim()) ?? [];
  let i = 0;
  const value = (tok: string): unknown => {
    if (tok === "true") return true;
    if (tok === "false") return false;
    if (/^-?\d+(\.\d+)?$/.test(tok)) return Number(tok);
    if (/^['"]/.test(tok)) return tok.slice(1, -1);
    if (tok.startsWith("config.")) return settings.extConfig[tok.slice(7)] ?? configDefault(tok.slice(7));
    return contextKeys.get(tok);
  };
  const primary = (): unknown => {
    const t = tokens[i++];
    if (t === "!") return !primary();
    if (t === "(") {
      const v = or();
      i++; // ")"
      return v;
    }
    const left = value(t ?? "");
    const op = tokens[i];
    if (op && ["==", "===", "!=", "!==", "<", ">", "<=", ">=", "=~"].includes(op)) {
      i++;
      const rt = tokens[i++] ?? "";
      const right = /^['"]/.test(rt) || !contextKeys.has(rt) ? value(rt) ?? rt : value(rt);
      switch (op) {
        case "==":
        case "===":
          return String(left) === String(right);
        case "!=":
        case "!==":
          return String(left) !== String(right);
        case "<":
          return Number(left) < Number(right);
        case ">":
          return Number(left) > Number(right);
        case "<=":
          return Number(left) <= Number(right);
        case ">=":
          return Number(left) >= Number(right);
        default:
          return false;
      }
    }
    return left;
  };
  const and = (): unknown => {
    let v = primary();
    while (tokens[i] === "&&") {
      i++;
      const r = primary();
      v = !!v && !!r;
    }
    return v;
  };
  const or = (): unknown => {
    let v = and();
    while (tokens[i] === "||") {
      i++;
      const r = and();
      v = !!v || !!r;
    }
    return v;
  };
  try {
    return !!or();
  } catch {
    return false;
  }
}

/** Settings contributed by installed extensions (contributes.configuration), for the Settings editor. */
export function extensionConfigSchema(): { extension: string; key: string; schema: any }[] {
  const out: { extension: string; key: string; schema: any }[] = [];
  for (const e of codeExtensions()) {
    const c = e.manifest?.contributes?.configuration;
    for (const section of Array.isArray(c) ? c : c ? [c] : []) {
      for (const [key, schema] of Object.entries<any>(section?.properties ?? {})) {
        // Deprecated settings and ones only meant for the workspace / machine are left out, like VS Code.
        if (!schema || schema.deprecationMessage || schema.markdownDeprecationMessage || schema.included === false) continue;
        out.push({ extension: e.displayName, key, schema });
      }
    }
  }
  return out;
}

export function extensionConfigValue(key: string): unknown {
  return key in settings.extConfig ? settings.extConfig[key] : configDefault(key);
}

/** Change an extension setting (user scope), as config.update with ConfigurationTarget.Global does. */
export function setExtensionConfig(key: string, value: unknown) {
  if (value === null || value === undefined || JSON.stringify(value) === JSON.stringify(configDefault(key))) delete settings.extConfig[key];
  else settings.extConfig[key] = value;
  saveSettings();
  // null: the host falls back to the extension's default.
  hostNotify("config.changed", { values: { [key]: key in settings.extConfig ? settings.extConfig[key] : null } });
}

export function extensionConfigDefault(key: string): unknown {
  return configDefault(key);
}

function configDefault(key: string): unknown {
  for (const e of codeExtensions()) {
    const c = e.manifest?.contributes?.configuration;
    for (const section of Array.isArray(c) ? c : c ? [c] : []) {
      const p = section?.properties?.[key];
      if (p && "default" in p) return p.default;
    }
  }
  return undefined;
}

// ------------------------------------------------------------------ webview views (sidebar)

interface Container {
  id: string;
  title: string;
  iconCss: string;
  when?: string;
  el: HTMLElement;
  /** `source`: the manifest container a view came from (differs from `id` for merged twins). */
  views: { id: string; name: string; when?: string; containerWhen?: string; collapsed: boolean; source: string }[];
  shown: boolean;
  visible: boolean;
}

/** Containers merged into another one (same extension, title and icon): id -> target id. */
const containerAlias = new Map<string, string>();

interface ViewSection {
  id: string;
  container: string;
  name: string;
  el: HTMLElement;
  body: HTMLElement;
  frame: WebviewFrame | null;
  handle: string | null;
  resolving: Promise<void> | null;
}

const containers = new Map<string, Container>();
const viewSections = new Map<string, ViewSection>();
const registeredViews = new Set<string>();
const frames = new Map<string, WebviewFrame>(); // handle -> frame (views and panels)
let viewSeq = 0;

async function iconCss(ext: ExtensionInfo, icon: string | undefined) {
  if (!icon) return "";
  try {
    const path = `${ext.path}\\${icon.replace(/^\.?[\\/]/, "").replace(/\//g, "\\")}`;
    if (/\.svg$/i.test(icon)) {
      const svg = (await api.readTextFile(path)).content;
      return `url("data:image/svg+xml;charset=utf-8,${encodeURIComponent(svg)}")`;
    }
    return `url("${convertFileSrc(path)}")`;
  } catch {
    return "";
  }
}

/** Activity bar containers + their webview views, from the manifests. */
async function registerViewContainers(exts: ExtensionInfo[]) {
  for (const e of exts) {
    const c = e.manifest?.contributes ?? {};
    const mine: Container[] = [];
    // Activity bar containers without a `when` come first: when twins are merged below, the first
    // one is the expanded section, and that is the one VS Code shows for the icon. (Claude Code:
    // Sessions, with Account & Usage, rather than the chat VS Code puts in its secondary sidebar.)
    const unconditional = (c.viewsContainers?.activitybar ?? []).filter((vc: any) => !vc?.when);
    const rest = [...(c.viewsContainers?.activitybar ?? []).filter((vc: any) => vc?.when), ...(c.viewsContainers?.secondarySidebar ?? []), ...(c.viewsContainers?.panel ?? [])];
    for (const vc of [...unconditional, ...rest]) {
      if (!vc?.id || containers.has(vc.id) || containerAlias.has(vc.id)) continue;
      const icon = await iconCss(e, vc.icon);
      const title = vc.title ?? vc.id;
      // VS Code puts some of these in a secondary sidebar Taara doesn't have: containers of one
      // extension that look the same share a single activity bar entry, as stacked sections.
      const twin = mine.find((x) => x.title === title && x.iconCss === icon);
      const views = (c.views?.[vc.id] ?? [])
        .filter((v: any) => v?.id && (v.type === "webview" || !v.type))
        .map((v: any) => ({ id: v.id, name: typeof v.name === "string" ? v.name : v.id, when: v.when, containerWhen: vc.when, collapsed: !!twin, source: vc.id }));
      if (!views.length) continue;
      if (twin) {
        twin.views.push(...views);
        containerAlias.set(vc.id, twin.id);
        continue;
      }
      const el = h("div", { class: "view ext-view" });
      const container: Container = { id: vc.id, title, iconCss: icon, when: undefined, el, views, shown: false, visible: false };
      containers.set(vc.id, container);
      mine.push(container);
    }
  }
  updateContainers();
}

/** Show / hide containers and views whose `when` changed. */
function updateContainers() {
  for (const c of containers.values()) {
    const visibleViews = c.views.filter((v) => evalWhen(v.when) && evalWhen(v.containerWhen));
    const show = evalWhen(c.when) && visibleViews.length > 0;
    if (show && !c.shown) {
      c.shown = true;
      deps.addSidebarView({
        id: `ext:${c.id}`,
        title: c.title,
        iconCss: c.iconCss,
        el: c.el,
        aliases: [...containerAlias].filter(([, to]) => to === c.id).map(([from]) => `ext:${from}`),
        onVisibility: (v) => {
          c.visible = v;
          if (v) renderContainer(c);
          for (const view of c.views) {
            const sec = viewSections.get(view.id);
            if (sec?.handle) hostNotify("webviewView.visibility", { handle: sec.handle, visible: v });
          }
        },
      });
    } else if (!show && c.shown) {
      c.shown = false;
      deps.removeSidebarView(`ext:${c.id}`);
    }
    if (c.visible) renderContainer(c);
  }
}

function renderContainer(c: Container) {
  const views = c.views.filter((v) => evalWhen(v.when) && evalWhen(v.containerWhen));
  const sections = views.map((v) => {
    let sec = viewSections.get(v.id);
    if (!sec) {
      const body = h("div", { class: "ext-view-body" });
      const el = h("div", { class: "ext-view-section" }, body);
      sec = { id: v.id, container: c.id, name: v.name, el, body, frame: null, handle: null, resolving: null };
      viewSections.set(v.id, sec);
    }
    sec.el.querySelector(".ext-view-section-head")?.remove();
    // Several views: collapsible section headers (like VS Code's view panes).
    const collapsed = views.length > 1 && v.collapsed;
    sec.el.classList.toggle("collapsed", collapsed);
    if (views.length > 1) {
      const head = h("div", { class: "ext-view-section-head", title: collapsed ? "Expand" : "Collapse" }, h("span", { class: "chevron", text: collapsed ? "›" : "⌄" }), h("span", { text: v.name }));
      head.addEventListener("click", () => {
        v.collapsed = !v.collapsed;
        renderContainer(c);
      });
      sec.el.prepend(head);
    }
    return { sec, collapsed };
  });
  const keep = new Set(sections.map((x) => x.sec.el));
  for (const child of [...c.el.children]) if (!keep.has(child as HTMLElement)) child.remove();
  // Append only new sections: moving an existing one would reload its iframe.
  for (const { sec } of sections) if (sec.el.parentElement !== c.el) c.el.append(sec.el);
  for (const { sec, collapsed } of sections) if (!collapsed) resolveView(sec);
}

function frameEvents(handle: string) {
  return {
    onMessage: (message: unknown) => hostNotify("webview.message", { handle, message }),
    onLink: (href: string) => {
      if (/^command:/i.test(href)) {
        const [cmd, q] = href.slice(8).split("?");
        let args: unknown[] = [];
        try {
          args = q ? [].concat(JSON.parse(decodeURIComponent(q))) : [];
        } catch {}
        runCommandFromUi(cmd, args);
      } else invoke("open_external", { url: href }).catch((e) => notify({ severity: "error", message: String(e) }));
    },
    onKeydown: (init: KeyboardEventInit) => window.dispatchEvent(new KeyboardEvent("keydown", { ...init, bubbles: true, cancelable: true })),
  };
}

function resolveView(sec: ViewSection) {
  if (sec.frame || sec.resolving || !registeredViews.has(sec.id) || procId === null) {
    if (!registeredViews.has(sec.id) && !sec.frame && !sec.body.firstChild) sec.body.append(h("div", { class: "ext-view-empty muted", text: "Loading…" }));
    return;
  }
  const handle = `view-${++viewSeq}`;
  const ext = codeExtensions().find((e) => (Object.values(e.manifest?.contributes?.views ?? {}) as any[]).flat().some((v: any) => v?.id === sec.id));
  const frame = new WebviewFrame(handle, frameEvents(handle), ext ? [ext.path] : [], `${ext?.id ?? "unknown"}/${sec.id}`);
  sec.frame = frame;
  sec.handle = handle;
  frames.set(handle, frame);
  sec.body.replaceChildren(frame.iframe);
  sec.resolving = hostRequest("webviewView.resolve", { viewId: sec.id, handle })
    .then(() => undefined)
    .catch((e) => {
      sec.body.replaceChildren(h("div", { class: "ext-view-empty muted", text: `Could not load this view: ${e instanceof Error ? e.message : e}` }));
      frames.delete(handle);
      sec.frame = null;
      sec.handle = null;
    })
    .finally(() => (sec.resolving = null));
}

async function revealView(viewId: string) {
  const sec = viewSections.get(viewId);
  const c = sec ? containers.get(sec.container) : [...containers.values()].find((x) => x.views.some((v) => v.id === viewId));
  if (!c) return;
  const view = c.views.find((v) => v.id === viewId);
  if (view?.collapsed) {
    view.collapsed = false;
    if (c.visible) renderContainer(c);
  }
  if (!c.shown) {
    // Asked for explicitly: show it even if its `when` clause says otherwise.
    c.when = undefined;
    if (view) view.containerWhen = undefined;
    updateContainers();
  }
  deps.revealSidebarView(`ext:${c.id}`);
  await viewSections.get(viewId)?.resolving;
  viewSections.get(viewId)?.frame?.focus();
}

// ------------------------------------------------------------------ text editor decorations

interface DecoType {
  className: string;
  whole: boolean;
  ruler?: string;
  style: HTMLStyleElement;
}
const decoTypes = new Map<string, DecoType>();
const decoIds = new Map<string, string[]>(); // `${docKey}|${type}` -> decoration ids

function themeColor(v: any): string | undefined {
  if (!v) return undefined;
  if (typeof v === "string") return v;
  if (v.themeColor) return webviewTheme().vars[`--vscode-${String(v.themeColor).replace(/\./g, "-")}`];
  return undefined;
}

function decoCss(o: Record<string, any>) {
  const rules: string[] = [];
  const add = (prop: string, v: unknown) => v !== undefined && v !== null && v !== "" && rules.push(`${prop}: ${v};`);
  add("background-color", themeColor(o.backgroundColor));
  add("color", themeColor(o.color));
  add("border", o.border);
  add("border-color", themeColor(o.borderColor));
  add("border-style", o.borderStyle);
  add("border-width", o.borderWidth);
  add("border-radius", o.borderRadius);
  add("outline", o.outline);
  add("font-style", o.fontStyle);
  add("font-weight", o.fontWeight);
  add("text-decoration", o.textDecoration);
  add("opacity", o.opacity);
  add("cursor", o.cursor);
  return rules.join(" ");
}

function pseudoCss(sel: string, o: Record<string, any> | undefined) {
  if (!o?.contentText) return "";
  const text = JSON.stringify(String(o.contentText));
  return `${sel} { content: ${text}; ${decoCss(o)} margin: ${o.margin ?? "0 0 0 1em"}; }`;
}

function createDecorationType(key: string, options: Record<string, any>) {
  disposeDecorationType(key);
  const className = `extdeco-${key.replace(/[^a-zA-Z0-9_-]/g, "_")}`;
  const light = themeKind() === 1 || themeKind() === 4;
  const dark = { ...options, ...((light ? options.light : options.dark) ?? {}) };
  const style = document.createElement("style");
  style.textContent = [`.monaco-editor .${className} { ${decoCss(dark)} }`, pseudoCss(`.monaco-editor .${className}::after`, dark.after), pseudoCss(`.monaco-editor .${className}::before`, dark.before)].join("\n");
  document.head.append(style);
  decoTypes.set(key, { className, whole: !!options.isWholeLine, ruler: themeColor(options.overviewRulerColor), style });
}

function disposeDecorationType(key: string) {
  const t = decoTypes.get(key);
  if (!t) return;
  t.style.remove();
  decoTypes.delete(key);
  for (const [k, ids] of decoIds) {
    if (!k.endsWith(`|${key}`)) continue;
    const doc = findDoc(k.slice(0, k.length - key.length - 1));
    doc?.model.deltaDecorations(ids, []);
    decoIds.delete(k);
  }
}

function setDecorations(docKey: string, typeKey: string, ranges: { range: number[]; hoverMessage?: string }[]) {
  const doc = findDoc(docKey);
  const t = decoTypes.get(typeKey);
  if (!doc || !t) return;
  const id = `${docKey}|${typeKey}`;
  decoIds.set(
    id,
    doc.model.deltaDecorations(
      decoIds.get(id) ?? [],
      ranges.map((r) => ({
        range: toRange(r.range),
        options: {
          isWholeLine: t.whole,
          className: t.className,
          hoverMessage: r.hoverMessage ? { value: r.hoverMessage } : undefined,
          overviewRuler: t.ruler ? { color: t.ruler, position: monaco.editor.OverviewRulerLane.Center } : undefined,
        },
      })),
    ),
  );
}

// ------------------------------------------------------------------ diff tabs (vscode.diff)

interface DiffTab {
  leftKey: string;
  rightKey: string;
  tab: ExtraTab;
  editor: monaco.editor.IStandaloneDiffEditor;
  original: monaco.editor.ITextModel;
  modified: monaco.editor.ITextModel;
  toolbar: HTMLElement;
  subs: monaco.IDisposable[];
  syncing: boolean;
}
const diffs = new Map<string, DiffTab>();
let diffSeq = 0;

const isFileKey = (key: string) => /^[a-zA-Z]:[\\/]/.test(key) || key.startsWith("\\\\");

/** Text of a document: open editor, file on disk, or the extension's virtual document. */
async function documentText(key: string): Promise<{ key: string; text: string; languageId?: string }> {
  const doc = findDoc(key);
  if (doc) return { key, text: doc.model.getValue(), languageId: doc.model.getLanguageId() };
  if (isFileKey(key)) {
    const f = await api.readTextFile(key).catch(() => null);
    return { key, text: f?.content ?? "" };
  }
  const r = await hostRequest<{ key: string; text: string; languageId: string }>("getDocumentText", { key });
  return r;
}

/** Path part of a key, for the file name and language ("_scheme:/c%3A/x/main.c" -> "c:/x/main.c"). */
function keyPath(key: string) {
  if (isFileKey(key)) return key;
  try {
    return decodeURIComponent(key.replace(/^[A-Za-z_][\w+.-]*:(\/\/[^/]*)?/, ""));
  } catch {
    return key;
  }
}

async function openDiff(leftKey: string, rightKey: string, title: string, opts: { preserveFocus?: boolean }) {
  const existing = diffs.get(rightKey);
  if (existing) {
    editors.activateExtra(existing.tab);
    return;
  }
  const [left, right] = await Promise.all([documentText(leftKey), documentText(rightKey)]);
  const path = keyPath(rightKey);
  const lang = languageForPath(path);
  const base = path.split(/[\\/]/).pop() ?? "file";
  const n = ++diffSeq;
  const original = monaco.editor.createModel(left.text, lang, monaco.Uri.from({ scheme: "taara-diff-original", path: `/${n}/${base}` }));
  const modified = monaco.editor.createModel(right.text, lang, monaco.Uri.from({ scheme: "taara-diff-modified", path: `/${n}/${base}` }));
  const toolbar = h("div", { class: "diff-tab-toolbar" });
  const host = h("div", { class: "diff-tab-editor" });
  const el = h("div", { class: "diff-tab" }, toolbar, host);
  const editor = monaco.editor.createDiffEditor(host, {
    automaticLayout: true,
    renderSideBySide: true,
    originalEditable: false,
    readOnly: false,
    fontFamily: settings.fontFamily,
    fontSize: settings.fontSize,
    minimap: { enabled: false },
    renderOverviewRuler: true,
    ignoreTrimWhitespace: false,
  });
  editor.setModel({ original, modified });
  const d: DiffTab = {
    leftKey,
    rightKey,
    editor,
    original,
    modified,
    toolbar,
    subs: [],
    syncing: false,
    tab: {
      id: `diff:${rightKey}`,
      title: title || `${base} (diff)`,
      el,
      onClose: () => closeDiff(rightKey),
      // Saving the proposed side = accepting it (VS Code: files.autoSave off).
      onSave: () => {
        hostNotify("documents.save", { key: right.key });
        return true;
      },
      onVisibility: (visible) => {
        syncTabs();
        if (visible) {
          editor.layout();
          renderDiffToolbar(d);
          if (!opts.preserveFocus) editor.getModifiedEditor().focus();
        }
      },
    },
  };
  // Edits of the proposed text go to the extension's document.
  d.subs.push(
    modified.onDidChangeContent((e) => {
      if (d.syncing) return;
      hostNotify("documents.change", {
        key: right.key,
        version: e.versionId,
        isDirty: true,
        changes: e.changes.map((c) => ({ range: [c.range.startLineNumber - 1, c.range.startColumn - 1, c.range.endLineNumber - 1, c.range.endColumn - 1], text: c.text })),
      });
    }),
  );
  diffs.set(rightKey, d);
  editors.addExtraTab(d.tab, true);
  renderDiffToolbar(d);
  syncTabs();
  // Jump to the first change once the diff is computed.
  const once = editor.onDidUpdateDiff(() => {
    once.dispose();
    const first = editor.getLineChanges()?.[0];
    if (first) editor.getModifiedEditor().revealLineInCenter(Math.max(1, first.modifiedStartLineNumber));
  });
  d.subs.push(once);
}

function closeDiff(rightKey: string) {
  const d = diffs.get(rightKey);
  if (!d) return;
  diffs.delete(rightKey);
  d.subs.forEach((s) => s.dispose());
  d.editor.dispose();
  d.original.dispose();
  d.modified.dispose();
  editors.removeExtraTab(d.tab);
  syncTabs();
}

/** Buttons from the extensions' `editor/title` menus whose `when` holds for this diff. */
function renderDiffToolbar(d: DiffTab) {
  const scheme = /^([A-Za-z_][\w+.-]*):/.exec(d.rightKey)?.[1] ?? "file";
  contextKeys.set("resourceScheme", scheme);
  contextKeys.set("isInDiffEditor", true);
  contextKeys.set("activeEditor", "workbench.editors.textDiffEditor");
  const buttons: HTMLElement[] = [];
  for (const e of codeExtensions()) {
    const c = e.manifest?.contributes ?? {};
    const titles = new Map<string, { title: string; icon?: string }>((c.commands ?? []).map((x: any) => [x.command, { title: typeof x.title === "string" ? x.title : (x.title?.value ?? x.command), icon: typeof x.icon === "string" ? x.icon : undefined }]));
    for (const m of c.menus?.["editor/title"] ?? []) {
      if (!m?.command || !evalWhen(m.when)) continue;
      const info = titles.get(m.command);
      const label = info?.title ?? m.command;
      const iconText = info?.icon?.startsWith("$(") ? renderCodicons(info.icon) : "";
      const b = h("button", { class: `diff-tab-button${/accept/i.test(m.command) ? " primary" : ""}`, title: label, text: `${iconText ? iconText + " " : ""}${label}` });
      b.addEventListener("click", () => runCommandFromUi(m.command, [{ $uri: d.rightKey }]));
      buttons.push(b);
    }
  }
  d.toolbar.replaceChildren(h("span", { class: "diff-tab-title", text: d.tab.title }), h("span", { class: "spacer" }), ...buttons);
  contextKeys.delete("resourceScheme");
  contextKeys.delete("isInDiffEditor");
  contextKeys.delete("activeEditor");
}

// ------------------------------------------------------------------ webview panels (editor tabs)

interface Panel {
  handle: string;
  viewType: string;
  frame: WebviewFrame;
  tab: ExtraTab;
}
const panels = new Map<string, Panel>();

function panelTabs() {
  return [...panels.values()].map((p) => ({
    label: p.tab.title,
    kind: "webview",
    viewType: p.viewType,
    handle: p.handle,
    isActive: editors.activeExtra === p.tab || editors.activeRight === p.tab,
    isDirty: false,
    isPinned: false,
    isPreview: false,
    group: p.tab.group ?? 1,
  }));
}

export function refreshWebviewThemes() {
  for (const f of frames.values()) f.updateTheme();
}

// ------------------------------------------------------------------ documents

interface Known {
  key: string;
  model: monaco.editor.ITextModel;
  subs: monaco.IDisposable[];
}
const known = new Map<Doc, Known>();

export function keyOf(doc: Doc) {
  return doc.path ?? `untitled:${doc.title}`;
}

function findDoc(key: string): Doc | undefined {
  if (key.startsWith("untitled:")) return editors.docs.find((d) => !d.path && d.title === key.slice(9));
  return editors.findByPath(key);
}

const toRange = (r: number[]) => new monaco.Range(r[0] + 1, r[1] + 1, r[2] + 1, r[3] + 1);

function openDocInHost(doc: Doc) {
  const key = keyOf(doc);
  const model = doc.model;
  const subs = [
    model.onDidChangeContent((e) => {
      hostNotify("documents.change", {
        key,
        version: e.versionId,
        isDirty: editors.isDirty(doc),
        reason: e.isUndoing ? "undo" : e.isRedoing ? "redo" : undefined,
        changes: e.changes.map((c) => ({ range: [c.range.startLineNumber - 1, c.range.startColumn - 1, c.range.endLineNumber - 1, c.range.endColumn - 1], text: c.text })),
      });
    }),
    model.onDidChangeLanguage(() => hostNotify("documents.language", { key, languageId: model.getLanguageId() })),
  ];
  known.set(doc, { key, model, subs });
  const text = model.getValueLength() > 20_000_000 ? "" : model.getValue();
  hostNotify("documents.open", { key, languageId: model.getLanguageId(), text, version: model.getVersionId(), eol: model.getEOL(), isDirty: editors.isDirty(doc) });
}

function syncAllDocuments() {
  if (procId === null) return;
  for (const [doc, k] of [...known]) {
    if (!editors.docs.includes(doc) || doc.model !== k.model || keyOf(doc) !== k.key) {
      k.subs.forEach((s) => s.dispose());
      known.delete(doc);
      hostNotify("documents.close", { key: k.key });
    }
  }
  for (const doc of editors.docs) if (!known.has(doc)) openDocInHost(doc);
}

// ------------------------------------------------------------------ editors / tabs

let editorTimer: number | undefined;

function editorState() {
  // Every visible text editor (main group, right group), like window.visibleTextEditors.
  const shown: { doc: Doc; ed: monaco.editor.IStandaloneCodeEditor; column: number }[] = [];
  if (editors.mainDoc && !editors.activeExtra) shown.push({ doc: editors.mainDoc, ed: editors.mainEditor, column: 1 });
  if (editors.rightDoc && !editors.activeRight && editors.rightEditor) shown.push({ doc: editors.rightDoc, ed: editors.rightEditor, column: 2 });
  const active = editors.active;
  const activeShown = active && shown.some((x) => x.doc === active) && !(editors.activeGroup === 1 ? editors.activeExtra : editors.activeRight);
  return {
    active: activeShown ? keyOf(active) : null,
    editors: shown.map(({ doc, ed, column }) => ({
      key: keyOf(doc),
      selections: (ed.getSelections() ?? []).map((s) => [s.selectionStartLineNumber - 1, s.selectionStartColumn - 1, s.positionLineNumber - 1, s.positionColumn - 1]),
      visibleRanges: ed.getVisibleRanges().map((r) => [r.startLineNumber - 1, r.startColumn - 1, r.endLineNumber - 1, r.endColumn - 1]),
      viewColumn: column,
    })),
  };
}

function syncEditors(now = false) {
  if (procId === null) return;
  window.clearTimeout(editorTimer);
  if (now) hostNotify("editors", editorState());
  else editorTimer = window.setTimeout(() => hostNotify("editors", editorState()), 30);
}

let tabsTimer: number | undefined;

function syncTabs() {
  if (procId === null) return;
  window.clearTimeout(tabsTimer);
  tabsTimer = window.setTimeout(() => {
    const extraTabs = [
      ...panelTabs(),
      ...[...diffs.values()].map((d) => ({ label: d.tab.title, kind: "diff", key: d.rightKey, originalKey: d.leftKey, isActive: editors.activeExtra === d.tab || editors.activeRight === d.tab, isDirty: false, isPinned: false, isPreview: false, group: d.tab.group ?? 1 })),
    ];
    const groups = [
      {
        viewColumn: 1,
        isActive: editors.activeGroup === 1,
        tabs: [
          ...editors.docs.filter((d) => d.group !== 2).map((d) => ({ label: d.title, kind: "text", key: keyOf(d), isActive: d === editors.mainDoc && !editors.activeExtra, isDirty: editors.isDirty(d), isPinned: false, isPreview: false })),
          ...extraTabs.filter((t) => t.group !== 2),
        ],
      },
    ];
    const right = [
      ...editors.docs.filter((d) => d.group === 2).map((d) => ({ label: d.title, kind: "text", key: keyOf(d), isActive: d === editors.rightDoc && !editors.activeRight, isDirty: editors.isDirty(d), isPinned: false, isPreview: false, group: 2 })),
      ...extraTabs.filter((t) => t.group === 2),
    ];
    if (right.length) groups.push({ viewColumn: 2, isActive: editors.activeGroup === 2, tabs: right });
    hostNotify("tabs", { groups });
  }, 50);
}

// ------------------------------------------------------------------ diagnostics

const extDiagOwners = new Set<string>();
const extDiags = new Map<string, Map<string, monaco.editor.IMarkerData[]>>(); // owner -> key -> markers
let lastDiags = new Map<string, string>();

function syncDiagnostics() {
  if (procId === null) return;
  const byKey = new Map<string, object[]>();
  for (const p of allProblems()) {
    if (extDiagOwners.has(p.source)) continue;
    const list = byKey.get(p.path) ?? [];
    list.push({ range: [p.line - 1, p.column - 1, p.line - 1, p.column - 1], message: p.message, severity: p.severity === "error" ? 0 : p.severity === "warning" ? 1 : 2, source: p.source });
    byKey.set(p.path, list);
  }
  const next = new Map<string, string>();
  for (const [k, v] of byKey) next.set(k, JSON.stringify(v));
  for (const [k, v] of next) if (lastDiags.get(k) !== v) hostNotify("diagnostics", { key: k, diagnostics: byKey.get(k) });
  for (const k of lastDiags.keys()) if (!next.has(k)) hostNotify("diagnostics", { key: k, diagnostics: [] });
  lastDiags = next;
}

function applyExtDiagnostics(model: monaco.editor.ITextModel) {
  const key = model.uri.scheme === "file" ? model.uri.fsPath : model.uri.scheme === "untitled" ? `untitled:${model.uri.path}` : model.uri.toString();
  for (const [owner, map] of extDiags) {
    const entry = [...map.entries()].find(([k]) => k.toLowerCase() === key.toLowerCase());
    monaco.editor.setModelMarkers(model, `ext:${owner}`, entry?.[1] ?? []);
  }
}

// ------------------------------------------------------------------ edits

function applyTextEdits(text: string, edits: { range: number[]; text: string }[]) {
  const lineStarts = [0];
  for (let i = 0; i < text.length; i++) if (text[i] === "\n") lineStarts.push(i + 1);
  const offset = (l: number, c: number) => Math.min(text.length, (lineStarts[Math.min(l, lineStarts.length - 1)] ?? text.length) + c);
  const sorted = edits.map((e) => ({ s: offset(e.range[0], e.range[1]), e: offset(e.range[2], e.range[3]), t: e.text })).sort((a, b) => b.s - a.s);
  for (const e of sorted) text = text.slice(0, e.s) + e.t + text.slice(e.e);
  return text;
}

function editModel(model: monaco.editor.ITextModel, edits: { range: number[]; text: string }[], undoStops = true) {
  if (undoStops) model.pushStackElement();
  model.pushEditOperations(
    editors.active?.model === model ? editors.editor.getSelections() : [],
    edits.map((e) => ({ range: toRange(e.range), text: e.text, forceMoveMarkers: true })),
    () => null,
  );
  if (undoStops) model.pushStackElement();
}

async function openKey(key: string, o: { selection?: number[]; preserveFocus?: boolean }) {
  const existing = findDoc(key);
  if (existing) editors.activate(existing);
  else if (!key.startsWith("untitled:") && !/^[a-z][\w+.-]+:\/\//i.test(key)) await editors.open(key, { focus: !o.preserveFocus });
  else return false;
  if (o.selection) {
    const r = toRange(o.selection);
    editors.editor.setSelection(r);
    editors.editor.revealRangeInCenterIfOutsideViewport(r);
  }
  if (!o.preserveFocus) editors.editor.focus();
  syncAllDocuments();
  syncEditors(true);
  return true;
}

// ------------------------------------------------------------------ requests from extensions

const statusHandles = new Set<string>();
const progress = new Map<number, { close?: () => void; report?: (m?: string, i?: number) => void }>();
const terminals = new Map<number, number>(); // host terminal id -> panel session key

Object.assign(handlers, {
  async message(a: { severity: "info" | "warning" | "error"; message: string; detail?: string; items: string[]; modal: boolean }) {
    return notify({ severity: a.severity, message: a.message, detail: a.detail, items: a.items, modal: a.modal });
  },
  async quickPick(a: { items: { label: string; description?: string; detail?: string; separator?: boolean }[]; placeHolder?: string; title?: string; canPickMany: boolean }) {
    const items = a.items.map((it, i) => ({ ...it, i })).filter((it) => !it.separator);
    const r = await showQuickPick(
      items.map((it) => ({ label: renderCodicons(it.label), description: it.description ? renderCodicons(it.description) : undefined, detail: it.detail, value: it.i })),
      { placeholder: a.placeHolder ?? a.title ?? "" },
    );
    if (r === null) return null;
    return a.canPickMany ? [r] : r;
  },
  async inputBox(a: { value?: string; prompt?: string; placeHolder?: string; title?: string; password: boolean; validationMessage?: string }) {
    const prompt = [a.title, a.prompt ?? a.placeHolder].filter(Boolean).join(" — ") || "Input";
    // The extension validates after submit; its message is shown when the box reopens.
    return showInputBox({ prompt, value: a.value ?? "", password: a.password, initialError: a.validationMessage });
  },
  async openDialog(a: { canSelectFiles: boolean; canSelectFolders: boolean; canSelectMany: boolean; defaultPath?: string; title?: string; filters?: Record<string, string[]> }) {
    if (remote) {
      // Extensions on an SSH host pick paths on that host.
      const r = remote;
      const start = a.defaultPath && isRemote(a.defaultPath) ? splitRemote(a.defaultPath).path : isRemote(settings.session.folder) ? splitRemote(settings.session.folder).path : "/";
      if (!a.canSelectFolders) {
        const p = await showInputBox({ prompt: `${a.title ?? "Open"} — path of a file on ${r.label}`, value: start.endsWith("/") ? start : start + "/" });
        return p ? [remotePath(r.label, p)] : null;
      }
      const picked = await showFolderPicker({
        title: a.title ?? `Select Folder on ${r.label}`,
        start,
        list: async (dir) => (await api.readDir(remotePath(r.label, dir))).filter((e) => e.is_dir).map((e) => e.name),
      });
      return picked && "folder" in picked ? [remotePath(r.label, picked.folder)] : null;
    }
    const r = await openDialog({
      directory: a.canSelectFolders && !a.canSelectFiles,
      multiple: a.canSelectMany,
      defaultPath: a.defaultPath,
      title: a.title,
      filters: a.filters ? Object.entries(a.filters).map(([name, extensions]) => ({ name, extensions })) : undefined,
    });
    return r === null ? null : Array.isArray(r) ? r : [r];
  },
  async saveDialog(a: { defaultPath?: string; title?: string; filters?: Record<string, string[]> }) {
    if (remote) {
      const start = a.defaultPath && isRemote(a.defaultPath) ? splitRemote(a.defaultPath).path : "";
      const p = await showInputBox({ prompt: `${a.title ?? "Save As"} — path on ${remote.label}`, value: start });
      return p ? remotePath(remote.label, p) : null;
    }
    return saveDialog({ defaultPath: a.defaultPath, title: a.title, filters: a.filters ? Object.entries(a.filters).map(([name, extensions]) => ({ name, extensions })) : undefined });
  },
  async executeCommand(a: { id: string; args: any[] }) {
    const b = await builtinCommand(a.id, a.args ?? []);
    if (b.handled) return b.result ?? null;
    if (isContributed(a.id)) return hostRequest("executeCommand", { id: a.id, args: a.args });
    throw new Error(`command '${a.id}' not found`);
  },
  getCommands: () => deps.taaraCommandIds(),
  async "config.update"(a: { key: string; value: unknown; target?: number | null }) {
    // ConfigurationTarget: 1 Global (Taara's settings), 2 Workspace / 3 WorkspaceFolder
    // (the .code-workspace file, or .vscode/settings.json of the folder).
    if (a.target === 2 || a.target === 3) {
      await writeWorkspaceConfig(a.key, a.value);
      hostNotify("config.changed", { values: { [a.key]: a.value }, scope: "workspace" });
      return true;
    }
    if (a.value === null) delete settings.extConfig[a.key];
    else settings.extConfig[a.key] = a.value;
    saveSettings();
    hostNotify("config.changed", { values: { [a.key]: a.value } });
    return true;
  },
  async "workspace.updateFolders"(a: { folders: { path: string }[] }) {
    // Paths come translated (ssh://... for a remote host).
    await setWorkspaceFolders(a.folders.map((f) => f.path));
    await deps.workspaceFoldersChanged();
    return true;
  },
  openDocument: () => null,
  async showTextDocument(a: { key: string; selection?: number[]; preserveFocus: boolean }) {
    return openKey(a.key, a);
  },
  async newUntitled(a: { language?: string; content: string }) {
    const doc = editors.newUntitled(a.language ?? "plaintext");
    if (a.content) doc.model.setValue(a.content);
    doc.savedVersion = doc.model.getAlternativeVersionId();
    syncAllDocuments();
    syncEditors(true);
    return keyOf(doc);
  },
  async "editor.edit"(a: { key: string; edits: { range?: number[]; text?: string; eol?: string }[]; undoStopBefore: boolean }) {
    const doc = findDoc(a.key);
    if (!doc) return false;
    const text = a.edits.filter((e) => e.range) as { range: number[]; text: string }[];
    if (text.length) editModel(doc.model, text, a.undoStopBefore);
    const eol = a.edits.find((e) => e.eol)?.eol;
    if (eol) doc.model.pushEOL(eol === "\r\n" ? monaco.editor.EndOfLineSequence.CRLF : monaco.editor.EndOfLineSequence.LF);
    return true;
  },
  async "editor.insertSnippet"(a: { key: string; snippet: string; ranges?: number[][] }) {
    const doc = findDoc(a.key);
    if (!doc) return false;
    if (editors.active !== doc) editors.activate(doc);
    if (a.ranges?.length) editors.editor.setSelections(a.ranges.map((r) => new monaco.Selection(r[0] + 1, r[1] + 1, r[2] + 1, r[3] + 1)));
    const ctrl = editors.editor.getContribution("snippetController2") as { insert(template: string): void } | null;
    if (ctrl) ctrl.insert(a.snippet);
    else editors.editor.trigger("exthost", "type", { text: a.snippet });
    return true;
  },
  async applyEdit(a: { edits: { kind: string; key: string; range?: number[]; text?: string; newKey?: string; overwrite?: boolean; ignoreIfExists?: boolean; contents?: string }[] }) {
    const byKey = new Map<string, { range: number[]; text: string }[]>();
    for (const e of a.edits) {
      if (e.kind === "create") {
        const exists = await api.readTextFile(e.key).then(() => true, () => false);
        if (exists && e.ignoreIfExists) continue;
        if (exists && !e.overwrite) return false;
        await invoke("create_dir", { path: e.key.replace(/[\\/][^\\/]*$/, "") }).catch(() => {});
        await invoke("write_text_file", { path: e.key, content: e.contents ?? "", encoding: "utf-8" });
      } else if (e.kind === "rename" && e.newKey) {
        await invoke("rename_path", { from: e.key, to: e.newKey });
        await editors.onPathRenamed(e.key, e.newKey);
      } else if (e.kind === "delete") {
        return false; // not supported yet
      } else if (e.kind === "text" && e.range) {
        const list = byKey.get(e.key) ?? [];
        list.push({ range: e.range, text: e.text ?? "" });
        byKey.set(e.key, list);
      }
    }
    for (const [key, edits] of byKey) {
      const doc = findDoc(key);
      if (doc) editModel(doc.model, edits);
      else {
        const file = await api.readTextFile(key);
        await api.writeTextFile(key, applyTextEdits(file.content, edits), file.encoding);
      }
    }
    return true;
  },
  async saveDocument(a: { key: string }) {
    const doc = findDoc(a.key);
    return doc ? editors.save(doc) : false;
  },
  async saveAll() {
    await editors.saveAll();
    return editors.dirtyDocs.length === 0;
  },
  getLanguages: () => monaco.languages.getLanguages().map((l) => l.id),
  async setLanguage(a: { key: string; languageId: string }) {
    const doc = findDoc(a.key);
    if (doc) monaco.editor.setModelLanguage(doc.model, a.languageId);
    return true;
  },
  "clipboard.read": () => navigator.clipboard.readText().catch(() => ""),
  "clipboard.write": (a: { text: string }) => navigator.clipboard.writeText(a.text).then(() => true),
  async openExternal(a: { url: string }) {
    await invoke("open_external", { url: a.url });
    return true;
  },
  "secrets.get": (a: { extension: string; key: string }) => invoke("secret_get", { extension: a.extension, name: a.key }),
  "secrets.set": (a: { extension: string; key: string; value: string }) => invoke("secret_set", { extension: a.extension, name: a.key, value: a.value }),
  "secrets.delete": (a: { extension: string; key: string }) => invoke("secret_delete", { extension: a.extension, name: a.key }),
  async "terminal.create"(a: { id: number; name: string; cwd?: string; env?: Record<string, string | null>; shellPath?: string; shellArgs?: string[] | string; hideFromUser: boolean }) {
    const key = await deps.terminal.createForExtension(a);
    terminals.set(a.id, key);
    if (deps.terminal.supportsShellIntegration(key)) hostNotify("terminal.shellIntegration", { id: a.id, cwd: a.cwd ?? settings.session.folder });
    return null;
  },
  async "tabs.close"(a: { tabs: { kind: string; key?: string; handle?: string }[] }) {
    for (const t of a.tabs) {
      if (t.kind === "diff" && t.key) {
        closeDiff(t.key);
        continue;
      }
      if (t.kind === "webview" && t.handle) {
        closePanel(t.handle);
        hostNotify("webviewPanel.closed", { handle: t.handle });
        continue;
      }
      const doc = t.key ? findDoc(t.key) : undefined;
      if (doc && !(await editors.close(doc))) return false;
    }
    return true;
  },
} satisfies Record<string, Handler>);

// ------------------------------------------------------------------ notifications from extensions

Object.assign(events, {
  "commands.registered": () => {},
  "commands.unregistered": () => {},
  "statusBar.update": (a: { handle: string; text: string; tooltip: string; alignment: number; priority: number; visible: boolean; backgroundColor?: string; command?: { command: string; arguments: unknown[] } }) => {
    statusHandles.add(a.handle);
    const cmd = a.command;
    deps.statusBar.setExtItem({
      handle: a.handle,
      text: a.text,
      tooltip: a.tooltip,
      alignment: a.alignment,
      priority: a.priority,
      visible: a.visible,
      backgroundColor: a.backgroundColor,
      onClick: cmd ? () => runCommandFromUi(cmd.command, cmd.arguments) : undefined,
    });
  },
  "statusBar.dispose": (a: { handle: string }) => {
    statusHandles.delete(a.handle);
    deps.statusBar.removeExtItem(a.handle);
  },
  "statusMessage.set": (a: { id: number; text: string }) => deps.statusBar.setMessage(a.id, a.text),
  "statusMessage.clear": (a: { id: number }) => deps.statusBar.setMessage(a.id, null),
  "output.create": (a: { name: string }) => deps.terminal.outputCreate(a.name),
  "output.update": (a: { name: string; op: "append" | "replace" | "clear"; text: string }) => deps.terminal.outputUpdate(a.name, a.op, a.text),
  "output.show": (a: { name: string; preserveFocus: boolean }) => deps.terminal.outputShow(a.name, a.preserveFocus),
  "output.dispose": (a: { name: string }) => deps.terminal.outputDispose(a.name),
  "progress.start": (a: { id: number; title?: string; location: number; cancellable: boolean }) => {
    if (a.location === 15) {
      const p = progressNotification(a.title ?? "Working…", a.cancellable, () => hostNotify("progress.cancel", { id: a.id }));
      progress.set(a.id, { close: p.close, report: p.report });
    } else {
      deps.statusBar.setMessage(100000 + a.id, `⟳ ${a.title ?? ""}`);
      progress.set(a.id, {
        close: () => deps.statusBar.setMessage(100000 + a.id, null),
        report: (m) => deps.statusBar.setMessage(100000 + a.id, `⟳ ${[a.title, m].filter(Boolean).join(": ")}`),
      });
    }
  },
  "progress.report": (a: { id: number; message?: string; increment?: number }) => progress.get(a.id)?.report?.(a.message, a.increment),
  "progress.end": (a: { id: number }) => {
    progress.get(a.id)?.close?.();
    progress.delete(a.id);
  },
  "diagnostics.set": (a: { owner: string; key: string; diagnostics: { range: number[]; message: string; severity: number; source?: string; code?: string }[] }) => {
    extDiagOwners.add(a.owner);
    const map = extDiags.get(a.owner) ?? new Map();
    extDiags.set(a.owner, map);
    const sev = [monaco.MarkerSeverity.Error, monaco.MarkerSeverity.Warning, monaco.MarkerSeverity.Info, monaco.MarkerSeverity.Hint];
    map.set(
      a.key,
      a.diagnostics.map((d) => ({ startLineNumber: d.range[0] + 1, startColumn: d.range[1] + 1, endLineNumber: d.range[2] + 1, endColumn: d.range[3] + 1, message: d.message, severity: sev[d.severity] ?? sev[0], source: d.source ?? a.owner, code: d.code })),
    );
    const doc = findDoc(a.key);
    if (doc) applyExtDiagnostics(doc.model);
  },
  "editor.select": (a: { key: string; selections: number[][] }) => {
    if (editors.active && keyOf(editors.active) === a.key) editors.editor.setSelections(a.selections.map((s) => new monaco.Selection(s[0] + 1, s[1] + 1, s[2] + 1, s[3] + 1)));
  },
  "editor.reveal": (a: { key: string; range: number[]; type: number }) => {
    if (!editors.active || keyOf(editors.active) !== a.key) return;
    const r = toRange(a.range);
    if (a.type === 1) editors.editor.revealRangeInCenter(r);
    else if (a.type === 2) editors.editor.revealRangeInCenterIfOutsideViewport(r);
    else if (a.type === 3) editors.editor.revealRangeAtTop(r);
    else editors.editor.revealRange(r);
  },
  "decorationType.create": (a: { key: string; options: Record<string, any> }) => createDecorationType(a.key, a.options),
  "decorationType.dispose": (a: { key: string }) => disposeDecorationType(a.key),
  "editor.decorations": (a: { key: string; type: string; ranges: { range: number[]; hoverMessage?: string }[] }) => setDecorations(a.key, a.type, a.ranges),
  "extension.activated": (a: { id: string; ms: number; reason: string }) => log(`[taara] activated ${a.id} in ${a.ms} ms (${a.reason})`),
  "extension.error": (a: { id: string; message: string }) => {
    const name = codeExtensions().find((e) => e.id.toLowerCase() === a.id)?.displayName ?? a.id;
    notify({ severity: "error", message: `Activating extension '${name}' failed: ${a.message}`, items: ["Show Log"] }).then((i) => i === 0 && showExtensionHostLog());
  },
  "terminal.sendText": (a: { id: number; text: string }) => {
    const key = terminals.get(a.id);
    if (key !== undefined) deps.terminal.sendText(key, a.text);
  },
  "terminal.show": (a: { id: number; preserveFocus: boolean }) => {
    const key = terminals.get(a.id);
    if (key !== undefined) deps.terminal.showTerminal(key, !a.preserveFocus);
  },
  "terminal.exec": (a: { id: number; execId: string; commandLine: string }) => {
    const key = terminals.get(a.id);
    if (key === undefined || !deps.terminal.executeCommand(key, a.execId, a.commandLine)) hostNotify("terminal.execEnd", { id: a.id, execId: a.execId, code: undefined });
  },
  "terminal.dispose": (a: { id: number }) => {
    const key = terminals.get(a.id);
    if (key !== undefined) deps.terminal.killTerminal(key);
    terminals.delete(a.id);
  },
  "virtualDocument.changed": (a: { key: string; text: string }) => {
    const d = diffs.get(a.key);
    if (!d || d.modified.getValue() === a.text) return;
    d.syncing = true;
    d.modified.setValue(a.text);
    d.syncing = false;
  },
  "webviewView.register": (a: { viewId: string }) => {
    registeredViews.add(a.viewId);
    const sec = viewSections.get(a.viewId);
    if (sec && containers.get(sec.container)?.visible) resolveView(sec);
  },
  "webviewView.unregister": (a: { viewId: string }) => registeredViews.delete(a.viewId),
  "webviewView.update": (a: { handle: string; title?: string; badge?: { value: number } | null }) => {
    const sec = [...viewSections.values()].find((x) => x.handle === a.handle);
    if (sec && a.title !== undefined) sec.name = a.title;
  },
  "webviewView.show": (a: { handle: string }) => {
    const sec = [...viewSections.values()].find((x) => x.handle === a.handle);
    if (sec) revealView(sec.id);
  },
  "webview.html": (a: { handle: string; html: string }) => frames.get(a.handle)?.setHtml(a.html),
  "webview.options": (a: { handle: string; options: { localResourceRoots: string[] } }) => {
    const f = frames.get(a.handle);
    if (f && a.options.localResourceRoots?.length) f.setOptions(a.options.localResourceRoots);
  },
  "webview.post": (a: { handle: string; message: unknown }) => frames.get(a.handle)?.post(a.message),
  "webviewPanel.create": (a: { handle: string; viewType: string; title: string; viewColumn: number; preserveFocus: boolean; options: { localResourceRoots: string[] }; ext: string; extensionPath: string }) => {
    const roots = a.options.localResourceRoots?.length ? a.options.localResourceRoots : [a.extensionPath];
    const frame = new WebviewFrame(a.handle, frameEvents(a.handle), roots, `${a.ext}/${a.viewType}`);
    frames.set(a.handle, frame);
    const el = h("div", { class: "webview-panel" }, frame.iframe);
    const tab: ExtraTab = {
      id: a.handle,
      title: a.title,
      el,
      onClose: () => {
        closePanel(a.handle);
        hostNotify("webviewPanel.closed", { handle: a.handle });
      },
      onVisibility: (visible) => {
        hostNotify("webviewPanel.viewState", { handle: a.handle, active: visible, visible, viewColumn: tab.group ?? 1 });
        syncTabs();
        if (visible) setTimeout(() => frame.focus(), 0);
      },
    };
    panels.set(a.handle, { handle: a.handle, viewType: a.viewType, frame, tab });
    // ViewColumn.Beside (-2) or a column > 1: the right group, like VS Code's split.
    if (a.viewColumn === -2 || a.viewColumn >= 2) tab.group = 2;
    editors.addExtraTab(tab, true);
    syncTabs();
  },
  "webviewPanel.update": (a: { handle: string; title?: string; icon?: string }) => {
    const p = panels.get(a.handle);
    if (!p) return;
    if (a.title !== undefined) p.tab.title = a.title;
    const icon = a.icon ? localExtFile(a.icon) : null;
    if (icon) p.tab.iconUrl = convertFileSrc(icon);
    editors.updateExtraTab(p.tab);
    syncTabs();
  },
  "webviewPanel.reveal": (a: { handle: string; preserveFocus: boolean }) => {
    const p = panels.get(a.handle);
    if (p) editors.activateExtra(p.tab);
  },
  "webviewPanel.dispose": (a: { handle: string }) => closePanel(a.handle),
} satisfies Record<string, Handler>);

function closePanel(handle: string) {
  const p = panels.get(handle);
  if (!p) return;
  panels.delete(handle);
  frames.delete(handle);
  p.frame.dispose();
  editors.removeExtraTab(p.tab);
  syncTabs();
}

async function runCommandFromUi(id: string, args: unknown[] = []) {
  const b = await builtinCommand(id, args).catch(() => ({ handled: false }));
  if (!b.handled) await executeExtensionCommand(id, args);
}

// ------------------------------------------------------------------ setup

export function initExtensionHost(d: ExtHostDeps) {
  deps = d;
  editors.on("docs", () => {
    syncAllDocuments();
    syncTabs();
  });
  editors.on("active", () => {
    syncAllDocuments();
    syncEditors();
    syncTabs();
  });
  editors.on("cursor", () => syncEditors());
  editors.on("content", () => syncTabs());
  editors.onEachEditor((ed) => ed.onDidScrollChange(() => syncEditors()));
  editors.onReloaded((doc) => hostNotify("documents.dirty", { key: keyOf(doc), isDirty: false }));
  editors.onSaved((path) => {
    const doc = editors.findByPath(path);
    if (doc) hostNotify("documents.save", { key: keyOf(doc) });
  });
  onProblemsChanged(() => syncDiagnostics());
  monaco.editor.onDidCreateModel((m) => {
    if (extDiags.size) applyExtDiagnostics(m);
  });
  window.addEventListener("focus", () => hostNotify("window.focus", { focused: true }));
  window.addEventListener("blur", () => hostNotify("window.focus", { focused: false }));
  d.terminal.envProvider = () => (procId === null ? Promise.resolve({}) : hostRequest<Record<string, string>>("terminal.env", { base: {} }));
  d.terminal.onShellExec = (key, e) => {
    for (const [id, k] of terminals) {
      if (k !== key) continue;
      if (e.type === "start") hostNotify("terminal.execStart", { id, execId: e.execId });
      else if (e.type === "data") hostNotify("terminal.execData", { id, execId: e.execId, data: e.data });
      else hostNotify("terminal.execEnd", { id, execId: e.execId, code: e.code });
    }
  };
  d.terminal.onExtensionTerminalExit = (key, code) => {
    for (const [id, k] of terminals) {
      if (k !== key) continue;
      terminals.delete(id);
      hostNotify("terminal.closed", { id, code });
    }
  };
}

/** The open folder changed. */
export function extHostFoldersChanged() {
  // Local <-> remote, or another .code-workspace: a new host, like VS Code reloads the window.
  if (procId !== null && hostMode && hostMode !== wantedMode()) {
    setTimeout(() => restartExtensionHost(), 0);
    return;
  }
  // Not running (e.g. no Node.js on this PC) but a remote folder was opened: try there.
  if (procId === null && startedOnce && status !== "starting" && hostMode !== wantedMode()) {
    setTimeout(() => startExtensionHost(), 0);
    return;
  }
  hostNotify("workspace.folders", { folders: folders() });
}

export function extHostThemeChanged() {
  hostNotify("theme", { kind: themeKind() });
}
