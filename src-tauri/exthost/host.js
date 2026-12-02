// Taara extension host: runs VS Code extensions (`main` entry point) in this
// Node.js process and gives them the `vscode` API. Started by Taara with
//   node host.js
// and driven over stdin/stdout (see core.js for the wire format).
"use strict";

const fs = require("fs");
const path = require("path");
const Module = require("module");
const T = require("./types");
const core = require("./core");
const api = require("./api");
const { rpc, state, emitters } = core;

// ------------------------------------------------------------------ `require("vscode")`

const apis = new Map(); // ext id -> api object
const isWin = process.platform === "win32";
const norm = (p) => (isWin ? p.toLowerCase() : p);

function extensionForFile(file) {
  if (!file) return undefined;
  const f = norm(file);
  let best;
  for (const e of state.extensions.values()) {
    const root = norm(e.path.replace(/[\\/]$/, "")) + path.sep;
    if (f.startsWith(root) && (!best || root.length > best.path.length)) best = e;
  }
  return best;
}

const unknownExt = { id: "unknown.extension", path: "", manifest: {} };
const origLoad = Module._load;
Module._load = function (request, parent, isMain) {
  if (request === "vscode") {
    const ext = extensionForFile(parent?.filename) ?? unknownExt;
    let a = apis.get(ext.id);
    if (!a) {
      a = api.createApi(ext);
      apis.set(ext.id, a);
    }
    return a;
  }
  return origLoad.call(this, request, parent, isMain);
};

// ------------------------------------------------------------------ extensions

function implicitEvents(manifest) {
  const c = manifest.contributes || {};
  const events = [];
  for (const cmd of c.commands || []) events.push(`onCommand:${cmd.command}`);
  for (const list of Object.values(c.views || {})) for (const v of list || []) events.push(`onView:${v.id}`);
  for (const ed of c.customEditors || []) events.push(`onCustomEditor:${ed.viewType}`);
  for (const a of c.authentication || []) events.push(`onAuthenticationRequest:${a.id}`);
  return events;
}

function addConfigDefaults(manifest) {
  const c = manifest.contributes || {};
  const sections = Array.isArray(c.configuration) ? c.configuration : c.configuration ? [c.configuration] : [];
  for (const s of sections) {
    for (const [k, v] of Object.entries(s.properties || {})) if ("default" in v && !(k in state.configDefaults)) state.configDefaults[k] = v.default;
  }
  for (const [k, v] of Object.entries(c.configurationDefaults || {})) state.configDefaults[k] = v;
}

const workspaceHash = () => {
  const f = state.workspaceFolders[0]?.uri.fsPath ?? "empty";
  let h = 0;
  for (const ch of norm(f)) h = (Math.imul(31, h) + ch.charCodeAt(0)) | 0;
  return (h >>> 0).toString(16);
};

function makeContext(entry) {
  const storage = state.storage;
  const id = entry.id;
  const globalDir = path.join(storage, "global", id);
  const wsDir = path.join(storage, "workspace", workspaceHash(), id);
  const logDir = path.join(storage, "logs", id);
  const secretsEmitter = new T.EventEmitter();
  const envVars = new Map();
  const envCollection = {
    persistent: true,
    description: undefined,
    replace: (v, value, o) => envVars.set(v, { value, type: T.EnvironmentVariableMutatorType.Replace, options: o ?? {} }),
    append: (v, value, o) => envVars.set(v, { value, type: T.EnvironmentVariableMutatorType.Append, options: o ?? {} }),
    prepend: (v, value, o) => envVars.set(v, { value, type: T.EnvironmentVariableMutatorType.Prepend, options: o ?? {} }),
    get: (v) => envVars.get(v),
    forEach: (cb, thisArg) => envVars.forEach((m, v) => cb.call(thisArg, v, m, envCollection)),
    delete: (v) => envVars.delete(v),
    clear: () => envVars.clear(),
    getScoped: () => envCollection,
    [Symbol.iterator]: () => envVars.entries(),
  };
  entry.envVars = envVars;
  return {
    subscriptions: [],
    extensionPath: entry.path,
    extensionUri: T.Uri.file(entry.path),
    asAbsolutePath: (rel) => path.join(entry.path, rel),
    storagePath: wsDir,
    storageUri: T.Uri.file(wsDir),
    globalStoragePath: globalDir,
    globalStorageUri: T.Uri.file(globalDir),
    logPath: logDir,
    logUri: T.Uri.file(logDir),
    extensionMode: T.ExtensionMode.Production,
    extension: {
      id: entry.manifest.publisher + "." + entry.manifest.name,
      extensionUri: T.Uri.file(entry.path),
      extensionPath: entry.path,
      isActive: true,
      packageJSON: entry.manifest,
      extensionKind: T.ExtensionKind.Workspace,
      exports: undefined,
      activate: async () => entry.exports,
    },
    globalState: api.mementoFor(path.join(storage, "global", id + ".state.json")),
    workspaceState: api.mementoFor(path.join(storage, "workspace", workspaceHash(), id + ".state.json")),
    secrets: {
      get: (key) => rpc.request("secrets.get", { extension: id, key }).then((v) => v ?? undefined),
      store: async (key, value) => {
        await rpc.request("secrets.set", { extension: id, key, value: String(value) });
        secretsEmitter.fire({ key });
      },
      delete: async (key) => {
        await rpc.request("secrets.delete", { extension: id, key });
        secretsEmitter.fire({ key });
      },
      keys: async () => [],
      onDidChange: secretsEmitter.event,
    },
    environmentVariableCollection: envCollection,
    languageModelAccessInformation: { onDidChange: T.noneEvent, canSendRequest: () => undefined },
  };
}

async function activateExtension(entry, reason) {
  if (entry.active) return;
  if (entry.activating) return entry.activating;
  entry.activating = (async () => {
    // Dependencies first.
    for (const dep of entry.manifest.extensionDependencies || []) {
      const d = state.extensions.get(dep.toLowerCase());
      if (d) await activateExtension(d, `dependency of ${entry.id}`);
    }
    const started = Date.now();
    try {
      const main = path.resolve(entry.path, entry.manifest.main);
      const mod = require(main);
      entry.context = makeContext(entry);
      entry.exports = typeof mod.activate === "function" ? await mod.activate(entry.context) : undefined;
      entry.module = mod;
      entry.active = true;
      entry.context.extension.exports = entry.exports;
      console.error(`[exthost] activated ${entry.id} in ${Date.now() - started} ms (${reason})`);
      rpc.notify("extension.activated", { id: entry.id, ms: Date.now() - started, reason });
    } catch (e) {
      console.error(`[exthost] activating ${entry.id} failed:`, e);
      rpc.notify("extension.error", { id: entry.id, message: core.errorText(e), stack: e?.stack });
      throw e;
    } finally {
      entry.activating = null;
    }
  })();
  return entry.activating;
}

/** Activate every extension listening to `event` (e.g. "onCommand:x", "onLanguage:c"). */
async function activateByEvent(event) {
  const targets = [...state.extensions.values()].filter((e) => !e.active && (e.events.includes(event) || e.events.includes("*")));
  await Promise.all(targets.map((e) => activateExtension(e, event).catch(() => {})));
}

const languagesSeen = new Set();
function onLanguage(languageId) {
  if (languagesSeen.has(languageId)) return;
  languagesSeen.add(languageId);
  activateByEvent(`onLanguage:${languageId}`);
  activateByEvent("onLanguage");
}

async function checkWorkspaceContains() {
  for (const e of state.extensions.values()) {
    if (e.active) continue;
    for (const ev of e.events) {
      if (!ev.startsWith("workspaceContains:")) continue;
      const found = await api.findFiles(ev.slice("workspaceContains:".length), undefined, 1).catch(() => []);
      if (found.length) {
        activateExtension(e, ev).catch(() => {});
        break;
      }
    }
  }
}

// ------------------------------------------------------------------ requests from the UI

function setFolders(folders) {
  state.workspaceFolders = (folders || []).map((f, index) => ({ uri: T.Uri.file(f.path), name: f.name ?? path.basename(f.path), index }));
}

/** New folder list: fires onDidChangeWorkspaceFolders when something changed. */
function applyFolders(folders) {
  const before = state.workspaceFolders;
  setFolders(folders);
  const added = state.workspaceFolders.filter((f) => !before.some((b) => b.uri.fsPath === f.uri.fsPath));
  const removed = before.filter((b) => !state.workspaceFolders.some((f) => f.uri.fsPath === b.uri.fsPath));
  if (!added.length && !removed.length) return;
  emitters.folders.fire({ added, removed });
  if (added.length) checkWorkspaceContains();
}

rpc.handle("init", async (a) => {
  state.storage = a.storage;
  state.env = a.env || {};
  state.config = a.config || {};
  state.workspaceConfig = a.workspaceConfig || {};
  state.workspaceFile = a.workspaceFile || null;
  state.colorThemeKind = a.colorThemeKind ?? 2;
  Object.assign(state.configDefaults, a.configDefaults || {});
  setFolders(a.folders);
  for (const e of a.extensions || []) {
    const id = `${e.manifest.publisher}.${e.manifest.name}`.toLowerCase();
    const entry = { id, path: e.path, manifest: e.manifest, active: false, activating: null, exports: undefined, events: [...(e.manifest.activationEvents || []), ...implicitEvents(e.manifest)] };
    state.extensions.set(id, entry);
    addConfigDefaults(e.manifest);
  }
  return { node: process.version, pid: process.pid, vscode: api.VSCODE_VERSION };
});

/** Startup: "*" and onStartupFinished, workspaceContains, languages already open. */
rpc.handle("start", async () => {
  await activateByEvent("*");
  checkWorkspaceContains();
  for (const d of state.documents.values()) onLanguage(d._languageId);
  setTimeout(() => activateByEvent("onStartupFinished"), 0);
  return true;
});

rpc.handle("activate", ({ event }) => activateByEvent(event));

/** Variables extensions set for terminals (environmentVariableCollection), applied to `base`. */
rpc.handle("terminal.env", ({ base }) => {
  const env = {};
  const current = (name) => (name in env ? env[name] : (base || {})[name] ?? process.env[name] ?? "");
  for (const e of state.extensions.values()) {
    for (const [name, m] of e.envVars ?? []) {
      if (m.type === T.EnvironmentVariableMutatorType.Replace) env[name] = m.value;
      else if (m.type === T.EnvironmentVariableMutatorType.Append) env[name] = current(name) + m.value;
      else if (m.type === T.EnvironmentVariableMutatorType.Prepend) env[name] = m.value + current(name);
    }
  }
  return env;
});

rpc.handle("executeCommand", async ({ id, args }) => {
  if (!state.commands.has(id)) await activateByEvent(`onCommand:${id}`);
  const c = state.commands.get(id);
  if (!c) throw new Error(`command '${id}' not found`);
  const revived = (args || []).map(reviveArg);
  const r = await c.fn.apply(c.thisArg, revived);
  return api.serializeArg(r);
});

function reviveArg(a) {
  if (a && typeof a === "object" && "$uri" in a) return core.uriFromKey(a.$uri);
  if (Array.isArray(a)) return a.map(reviveArg);
  return a;
}

rpc.handle("handleUri", async ({ extension, uri }) => {
  const e = state.extensions.get(extension.toLowerCase());
  if (!e) return false;
  await activateByEvent(`onUri`);
  await activateExtension(e, "onUri").catch(() => {});
  if (!e.uriHandler) return false;
  await e.uriHandler.handleUri(T.Uri.parse(uri));
  return true;
});

rpc.handle("deactivate", async () => {
  for (const e of state.extensions.values()) {
    if (!e.active) continue;
    try {
      await e.module?.deactivate?.();
    } catch (err) {
      console.error(`[exthost] deactivate ${e.id} failed:`, err);
    }
    for (const d of e.context?.subscriptions ?? []) {
      try {
        d?.dispose?.();
      } catch {}
    }
    e.context?.globalState._flush();
    e.context?.workspaceState._flush();
  }
  return true;
});

// ------------------------------------------------------------------ document / editor sync

rpc.on("documents.open", ({ key, languageId, text, version, eol, isDirty }) => {
  const existing = core.getDocument(key);
  if (existing) {
    existing._isClosed = false;
    return;
  }
  const doc = new core.Document(key, languageId, text, version, eol);
  doc._isDirty = !!isDirty;
  state.documents.set(core.docKey(key), doc);
  emitters.openDoc.fire(doc.api);
  onLanguage(doc._languageId);
});

rpc.on("documents.change", ({ key, version, changes, isDirty, reason }) => {
  const doc = core.getDocument(key);
  if (!doc) return;
  const contentChanges = doc.applyChanges(changes || []);
  doc._version = version ?? doc._version + 1;
  doc._isDirty = !!isDirty;
  emitters.changeDoc.fire({ document: doc.api, contentChanges, reason: reason === "undo" ? T.TextDocumentChangeReason.Undo : reason === "redo" ? T.TextDocumentChangeReason.Redo : undefined });
});

rpc.on("documents.dirty", ({ key, isDirty }) => {
  const doc = core.getDocument(key);
  if (doc && doc._isDirty !== !!isDirty) {
    doc._isDirty = !!isDirty;
    emitters.changeDoc.fire({ document: doc.api, contentChanges: [], reason: undefined });
  }
});

rpc.on("documents.save", ({ key }) => {
  const doc = core.getDocument(key);
  if (!doc) return;
  doc._isDirty = false;
  emitters.saveDoc.fire(doc.api);
});

rpc.on("documents.close", ({ key }) => {
  const doc = core.getDocument(key);
  if (!doc) return;
  state.documents.delete(core.docKey(key));
  doc._isClosed = true;
  emitters.closeDoc.fire(doc.api);
});

rpc.on("documents.language", ({ key, languageId }) => {
  const doc = core.getDocument(key);
  if (!doc) return;
  emitters.closeDoc.fire(doc.api);
  doc._languageId = languageId;
  emitters.openDoc.fire(doc.api);
  onLanguage(languageId);
});

rpc.on("editors", ({ active, editors, kind }) => {
  const prevActive = state.activeKey;
  const prevVisible = state.editors.map((e) => e.key).join("|");
  const prevSel = new Map(state.editors.map((e) => [core.docKey(e.key), JSON.stringify(e.selections)]));
  const prevRanges = new Map(state.editors.map((e) => [core.docKey(e.key), JSON.stringify(e.visibleRanges)]));
  state.editors = editors || [];
  state.activeKey = active ?? null;
  if (state.editors.map((e) => e.key).join("|") !== prevVisible) emitters.visibleEditors.fire(core.visibleEditors());
  if ((prevActive ?? "") !== (state.activeKey ?? "")) emitters.activeEditor.fire(core.activeEditor());
  for (const e of state.editors) {
    const ed = core.editorFor(e);
    if (!ed) continue;
    if (prevSel.has(core.docKey(e.key)) && prevSel.get(core.docKey(e.key)) !== JSON.stringify(e.selections))
      emitters.selection.fire({ textEditor: ed, selections: ed.selections, kind: kind === "mouse" ? T.TextEditorSelectionChangeKind.Mouse : kind === "keyboard" ? T.TextEditorSelectionChangeKind.Keyboard : T.TextEditorSelectionChangeKind.Command });
    if (prevRanges.has(core.docKey(e.key)) && prevRanges.get(core.docKey(e.key)) !== JSON.stringify(e.visibleRanges)) emitters.visibleRanges.fire({ textEditor: ed, visibleRanges: ed.visibleRanges });
  }
});

rpc.on("config.changed", ({ values, scope }) => {
  const changed = Object.keys(values || {});
  const store = scope === "workspace" ? state.workspaceConfig : state.config;
  for (const k of changed) {
    if (values[k] === null) delete store[k];
    else store[k] = values[k];
  }
  emitters.config.fire({
    affectsConfiguration: (section) => changed.some((k) => k === section || k.startsWith(section + ".") || section.startsWith(k + ".")),
  });
});

rpc.on("workspace.folders", ({ folders }) => applyFolders(folders));

rpc.on("diagnostics", ({ key, diagnostics }) => {
  if (diagnostics?.length) state.uiDiagnostics.set(key, diagnostics);
  else state.uiDiagnostics.delete(key);
  emitters.diagnostics.fire({ uris: [core.uriFromKey(key)] });
});

rpc.on("window.focus", ({ focused }) => {
  state.focused = !!focused;
  emitters.windowState.fire({ focused: state.focused, active: state.focused });
});

rpc.on("theme", ({ kind }) => {
  state.colorThemeKind = kind;
  emitters.colorTheme.fire({ kind });
});

// ------------------------------------------------------------------ robustness

process.on("uncaughtException", (e) => console.error("[exthost] uncaught exception:", e));
process.on("unhandledRejection", (e) => console.error("[exthost] unhandled rejection:", e));

module.exports = { activateExtension, activateByEvent };
state.applyFolders = applyFolders; // used by workspace.updateWorkspaceFolders (api.js)
console.error(`[exthost] Taara extension host ready (Node ${process.version}, pid ${process.pid})`);
