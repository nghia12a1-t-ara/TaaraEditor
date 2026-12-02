// The `vscode` module, one instance per extension. Calls that need the UI go
// through core.rpc; the rest (file system, documents, config) is answered here.
"use strict";

const fs = require("fs");
const fsp = require("fs/promises");
const path = require("path");
const os = require("os");
const T = require("./types");
const core = require("./core");
const { rpc, state, emitters } = core;

const VSCODE_VERSION = "1.96.0";

// ------------------------------------------------------------------ helpers

const warned = new Set();
function notImplemented(what) {
  if (!warned.has(what)) {
    warned.add(what);
    console.error(`[exthost] vscode.${what} is not supported by Taara yet`);
  }
}

/** Wrap a namespace: unknown members are reported once; unknown `onX` events never fire. */
function namespace(name, obj) {
  return new Proxy(obj, {
    get(target, prop, receiver) {
      if (prop in target || typeof prop === "symbol") return Reflect.get(target, prop, receiver);
      if (prop === "then" || prop === "toJSON") return undefined;
      notImplemented(`${name}.${String(prop)}`);
      return /^on[A-Z]/.test(prop) ? T.noneEvent : undefined;
    },
  });
}

const uriOf = (x) => (T.Uri.isUri(x) ? x : typeof x === "string" ? T.Uri.file(x) : T.Uri.revive(x));

function mementoFor(file) {
  let data = {};
  try {
    data = JSON.parse(fs.readFileSync(file, "utf8"));
  } catch {}
  let timer = null;
  const flush = () => {
    try {
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file + ".tmp", JSON.stringify(data));
      fs.renameSync(file + ".tmp", file);
    } catch (e) {
      console.error("[exthost] cannot save state", file, e);
    }
  };
  return {
    keys: () => Object.keys(data),
    get: (key, def) => (key in data ? data[key] : def),
    update(key, value) {
      if (value === undefined) delete data[key];
      else data[key] = value;
      clearTimeout(timer);
      timer = setTimeout(flush, 200);
      return Promise.resolve();
    },
    setKeysForSync() {},
    _flush: flush,
  };
}

// ------------------------------------------------------------------ configuration

function lookup(key) {
  if (key in state.workspaceConfig) return state.workspaceConfig[key];
  if (key in state.config) return state.config[key];
  if (key in state.configDefaults) return state.configDefaults[key];
  // Assemble an object from dotted children ("a.b.c" for get("a.b")).
  const prefix = key + ".";
  let obj;
  for (const src of [state.configDefaults, state.config, state.workspaceConfig]) {
    for (const [k, v] of Object.entries(src)) {
      if (!k.startsWith(prefix)) continue;
      obj ??= {};
      let cur = obj;
      const parts = k.slice(prefix.length).split(".");
      parts.slice(0, -1).forEach((p) => (cur = cur[p] ??= {}));
      cur[parts[parts.length - 1]] = v;
    }
  }
  return obj;
}

function getConfiguration(section) {
  const full = (k) => (section ? (k ? `${section}.${k}` : section) : k);
  const cfg = {
    get(key, def) {
      const v = lookup(full(key));
      return v === undefined ? def : JSON.parse(JSON.stringify(v));
    },
    has(key) {
      return lookup(full(key)) !== undefined;
    },
    inspect(key) {
      const k = full(key);
      return { key: k, defaultValue: state.configDefaults[k], globalValue: state.config[k], workspaceValue: state.workspaceConfig[k], workspaceFolderValue: undefined };
    },
    async update(key, value, target) {
      // true = Global, false = Workspace; undefined: Workspace when a .code-workspace is open
      // (VS Code's default), else Global (Taara keeps folder-less settings globally).
      let t = target === true ? 1 : target === false ? 2 : target ?? (state.workspaceFile ? 2 : 1);
      if (t === 3) t = 2;
      await rpc.request("config.update", { key: full(key), value: value === undefined ? null : value, target: t });
      const store = t === 2 ? state.workspaceConfig : state.config;
      if (value === undefined) delete store[full(key)];
      else store[full(key)] = value;
    },
  };
  // VS Code also exposes the section's values as properties.
  const values = section ? lookup(section) : undefined;
  if (values && typeof values === "object") for (const [k, v] of Object.entries(values)) if (!(k in cfg)) cfg[k] = v;
  return Object.freeze(cfg);
}

// ------------------------------------------------------------------ glob (findFiles)

function globToRegExp(glob) {
  let re = "";
  let i = 0;
  let inGroup = 0;
  while (i < glob.length) {
    const c = glob[i];
    if (c === "*") {
      if (glob[i + 1] === "*") {
        re += glob[i + 2] === "/" ? "(?:.*/)?" : ".*";
        i += glob[i + 2] === "/" ? 3 : 2;
        continue;
      }
      re += "[^/]*";
    } else if (c === "?") re += "[^/]";
    else if (c === "{") {
      inGroup++;
      re += "(?:";
    } else if (c === "}" && inGroup) {
      inGroup--;
      re += ")";
    } else if (c === "," && inGroup) re += "|";
    else if (c === "[") {
      const end = glob.indexOf("]", i);
      if (end < 0) re += "\\[";
      else {
        re += "[" + glob.slice(i + 1, end).replace(/^!/, "^").replace(/\\/g, "\\\\") + "]";
        i = end;
      }
    } else re += c.replace(/[.+^$()|\\]/g, "\\$&");
    i++;
  }
  return new RegExp("^" + re + "$", process.platform === "win32" ? "i" : "");
}

function patternParts(p) {
  if (!p) return null;
  if (typeof p === "string") return { base: null, re: globToRegExp(p) };
  return { base: p.baseUri ? p.baseUri.fsPath : p.base, re: globToRegExp(p.pattern) };
}

async function findFiles(include, exclude, maxResults, token) {
  const inc = patternParts(include);
  const exc = exclude === null ? null : patternParts(exclude ?? "**/{node_modules,.git}/**");
  const roots = inc?.base ? [inc.base] : state.workspaceFolders.map((f) => f.uri.fsPath);
  const out = [];
  const limit = maxResults ?? Infinity;
  for (const root of roots) {
    const stack = [""];
    while (stack.length && out.length < limit) {
      if (token?.isCancellationRequested) return out;
      const rel = stack.pop();
      let entries;
      try {
        entries = await fsp.readdir(path.join(root, rel), { withFileTypes: true });
      } catch {
        continue;
      }
      for (const e of entries) {
        const r = rel ? `${rel}/${e.name}` : e.name;
        if (exc && (exc.re.test(r) || exc.re.test(r + "/"))) continue;
        if (e.isDirectory()) {
          if (e.name === ".git" || e.name === "node_modules") continue;
          stack.push(r);
        } else if (!inc || inc.re.test(r)) {
          out.push(T.Uri.file(path.join(root, r)));
          if (out.length >= limit) break;
        }
      }
    }
  }
  return out;
}

// ------------------------------------------------------------------ file system

const fsProviders = new Map(); // scheme -> provider
const contentProviders = new Map(); // scheme -> provider

function fsError(e, uri) {
  const m = uri?.toString?.() ?? "";
  if (e?.code === "ENOENT") return T.FileSystemError.FileNotFound(m);
  if (e?.code === "EEXIST") return T.FileSystemError.FileExists(m);
  if (e?.code === "ENOTDIR") return T.FileSystemError.FileNotADirectory(m);
  if (e?.code === "EISDIR") return T.FileSystemError.FileIsADirectory(m);
  if (e?.code === "EACCES" || e?.code === "EPERM") return T.FileSystemError.NoPermissions(m);
  return e;
}

const typeOf = (st) => (st.isSymbolicLink?.() ? T.FileType.SymbolicLink : 0) | (st.isDirectory() ? T.FileType.Directory : st.isFile() ? T.FileType.File : 0);

const fileSystem = {
  async stat(uri) {
    uri = uriOf(uri);
    const p = fsProviders.get(uri.scheme);
    if (p) return p.stat(uri);
    try {
      const st = await fsp.stat(uri.fsPath);
      return { type: typeOf(st), ctime: st.ctimeMs, mtime: st.mtimeMs, size: st.size };
    } catch (e) {
      throw fsError(e, uri);
    }
  },
  async readFile(uri) {
    uri = uriOf(uri);
    const p = fsProviders.get(uri.scheme);
    if (p) return p.readFile(uri);
    try {
      return new Uint8Array(await fsp.readFile(uri.fsPath));
    } catch (e) {
      throw fsError(e, uri);
    }
  },
  async writeFile(uri, content) {
    uri = uriOf(uri);
    const p = fsProviders.get(uri.scheme);
    if (p) return p.writeFile(uri, content, { create: true, overwrite: true });
    try {
      await fsp.mkdir(path.dirname(uri.fsPath), { recursive: true });
      await fsp.writeFile(uri.fsPath, content);
    } catch (e) {
      throw fsError(e, uri);
    }
  },
  async readDirectory(uri) {
    uri = uriOf(uri);
    const p = fsProviders.get(uri.scheme);
    if (p) return p.readDirectory(uri);
    try {
      const entries = await fsp.readdir(uri.fsPath, { withFileTypes: true });
      return entries.map((e) => [e.name, e.isDirectory() ? T.FileType.Directory : e.isFile() ? T.FileType.File : e.isSymbolicLink() ? T.FileType.SymbolicLink : 0]);
    } catch (e) {
      throw fsError(e, uri);
    }
  },
  async createDirectory(uri) {
    uri = uriOf(uri);
    const p = fsProviders.get(uri.scheme);
    if (p) return p.createDirectory(uri);
    await fsp.mkdir(uri.fsPath, { recursive: true }).catch((e) => Promise.reject(fsError(e, uri)));
  },
  async delete(uri, options) {
    uri = uriOf(uri);
    const p = fsProviders.get(uri.scheme);
    if (p) return p.delete(uri, { recursive: !!options?.recursive });
    await fsp.rm(uri.fsPath, { recursive: !!options?.recursive, force: false }).catch((e) => Promise.reject(fsError(e, uri)));
  },
  async rename(source, target, options) {
    source = uriOf(source);
    target = uriOf(target);
    const p = fsProviders.get(source.scheme);
    if (p) return p.rename(source, target, { overwrite: !!options?.overwrite });
    if (!options?.overwrite && fs.existsSync(target.fsPath)) throw T.FileSystemError.FileExists(target);
    await fsp.rename(source.fsPath, target.fsPath).catch((e) => Promise.reject(fsError(e, source)));
  },
  async copy(source, target, options) {
    source = uriOf(source);
    target = uriOf(target);
    if (!options?.overwrite && fs.existsSync(target.fsPath)) throw T.FileSystemError.FileExists(target);
    await fsp.cp(source.fsPath, target.fsPath, { recursive: true, force: !!options?.overwrite }).catch((e) => Promise.reject(fsError(e, source)));
  },
  isWritableFileSystem(scheme) {
    return scheme === "file" ? true : fsProviders.has(scheme) ? !fsProviders.get(scheme).isReadonly : undefined;
  },
};

// ------------------------------------------------------------------ documents

async function openTextDocument(arg) {
  if (arg === undefined || (arg && typeof arg === "object" && !T.Uri.isUri(arg) && ("content" in arg || "language" in arg))) {
    const key = await rpc.request("newUntitled", { language: arg?.language, content: arg?.content ?? "" });
    return waitForDocument(key);
  }
  const uri = uriOf(arg);
  const key = core.keyFromUri(uri);
  const existing = core.getDocument(key);
  if (existing) return existing.api;
  if (uri.scheme === "file") {
    // Opened in Taara (in the background) so the document is shared with the editor.
    const opened = await rpc.request("openDocument", { key }).catch(() => null);
    const doc = opened ? core.getDocument(opened) : null;
    if (doc) return doc.api;
    let text;
    try {
      text = await fsp.readFile(uri.fsPath, "utf8");
    } catch (e) {
      throw fsError(e, uri);
    }
    return addDocument(key, guessLanguage(uri.fsPath), text.replace(/^﻿/, ""), 1).api;
  }
  // Virtual documents: a content provider or a file system provider.
  let text;
  const cp = contentProviders.get(uri.scheme);
  if (cp) text = await cp.provideTextDocumentContent(uri, T.CancellationToken.None);
  else if (fsProviders.has(uri.scheme)) text = Buffer.from(await fsProviders.get(uri.scheme).readFile(uri)).toString("utf8");
  else throw new Error(`cannot open ${uri.toString()}: no provider for scheme '${uri.scheme}'`);
  return addDocument(key, guessLanguage(uri.path), text ?? "", 1).api;
}

function waitForDocument(key) {
  const doc = core.getDocument(key);
  if (doc) return Promise.resolve(doc.api);
  return new Promise((resolve) => {
    const d = emitters.openDoc.event((td) => {
      if (core.sameKey(core.keyFromUri(td.uri), key)) {
        d.dispose();
        resolve(td);
      }
    });
  });
}

const LANG_BY_EXT = { c: "c", h: "c", cpp: "cpp", cc: "cpp", cxx: "cpp", hpp: "cpp", hh: "cpp", js: "javascript", mjs: "javascript", cjs: "javascript", ts: "typescript", tsx: "typescriptreact", jsx: "javascriptreact", json: "json", jsonc: "jsonc", md: "markdown", py: "python", rs: "rust", go: "go", java: "java", cs: "csharp", sh: "shellscript", ps1: "powershell", bat: "bat", cmd: "bat", yml: "yaml", yaml: "yaml", xml: "xml", html: "html", css: "css", s: "asm", asm: "asm", ld: "linkerscript", mk: "makefile", cmake: "cmake", toml: "toml", ini: "ini", txt: "plaintext" };

function guessLanguage(p) {
  const base = path.basename(p).toLowerCase();
  if (base === "makefile") return "makefile";
  if (base === "cmakelists.txt") return "cmake";
  return LANG_BY_EXT[path.extname(base).slice(1)] ?? "plaintext";
}

function addDocument(key, languageId, text, version, eol) {
  const doc = new core.Document(key, languageId, text, version, eol ?? (text.includes("\r\n") ? "\r\n" : "\n"));
  state.documents.set(core.docKey(key), doc);
  emitters.openDoc.fire(doc.api);
  return doc;
}

/** Serialize a WorkspaceEdit for the UI. */
function serializeEdit(edit) {
  return edit._edits.map((e) =>
    e.kind === "text"
      ? { kind: "text", key: core.keyFromUri(e.uri), range: core.fromRange(e.edit.range), text: e.edit.newText ?? "" }
      : e.kind === "rename"
        ? { kind: "rename", key: core.keyFromUri(e.uri), newKey: core.keyFromUri(e.newUri), overwrite: !!e.options.overwrite }
        : { kind: e.kind, key: core.keyFromUri(e.uri), overwrite: !!e.options.overwrite, ignoreIfExists: !!e.options.ignoreIfExists, recursive: !!e.options.recursive, contents: e.options.contents ? Buffer.from(e.options.contents).toString("utf8") : undefined },
  );
}

// ------------------------------------------------------------------ diagnostics

const extDiagnostics = new Map(); // collection name -> Map(key -> diags)

function toDiag(d) {
  const diag = new T.Diagnostic(new T.Range(d.range[0], d.range[1], d.range[2], d.range[3]), d.message, d.severity);
  diag.source = d.source;
  diag.code = d.code;
  return diag;
}

function getDiagnostics(uri) {
  if (uri) {
    const key = core.keyFromUri(uriOf(uri));
    const ui = [...state.uiDiagnostics.entries()].find(([k]) => core.sameKey(k, key))?.[1] ?? [];
    const own = [...extDiagnostics.values()].flatMap((m) => [...m.entries()].filter(([k]) => core.sameKey(k, key)).flatMap(([, v]) => v));
    return [...ui.map(toDiag), ...own];
  }
  const all = new Map();
  for (const [k, v] of state.uiDiagnostics) all.set(k, v.map(toDiag));
  for (const m of extDiagnostics.values()) for (const [k, v] of m) all.set(k, [...(all.get(k) ?? []), ...v]);
  return [...all.entries()].map(([k, v]) => [core.uriFromKey(k), v]);
}

function createDiagnosticCollection(name) {
  name = name || `diag${extDiagnostics.size}`;
  const map = new Map();
  extDiagnostics.set(name, map);
  const publish = (key) => {
    const diags = map.get(key) ?? [];
    rpc.notify("diagnostics.set", {
      owner: name,
      key,
      diagnostics: diags.map((d) => ({ range: core.fromRange(d.range), message: String(d.message), severity: d.severity ?? 0, source: d.source, code: typeof d.code === "object" ? d.code?.value : d.code })),
    });
    emitters.diagnostics.fire({ uris: [core.uriFromKey(key)] });
  };
  const col = {
    name,
    set(uriOrEntries, diags) {
      if (Array.isArray(uriOrEntries)) {
        for (const [u, d] of uriOrEntries) col.set(u, d);
        return;
      }
      const key = core.keyFromUri(uriOf(uriOrEntries));
      map.set(key, diags ? [...diags] : []);
      publish(key);
    },
    delete(uri) {
      const key = core.keyFromUri(uriOf(uri));
      map.delete(key);
      publish(key);
    },
    clear() {
      const keys = [...map.keys()];
      map.clear();
      keys.forEach(publish);
    },
    forEach(cb, thisArg) {
      for (const [k, v] of map) cb.call(thisArg, core.uriFromKey(k), v, col);
    },
    get(uri) {
      return map.get(core.keyFromUri(uriOf(uri)));
    },
    has(uri) {
      return map.has(core.keyFromUri(uriOf(uri)));
    },
    dispose() {
      col.clear();
      extDiagnostics.delete(name);
    },
    [Symbol.iterator]: function* () {
      for (const [k, v] of map) yield [core.uriFromKey(k), v];
    },
  };
  return col;
}

// ------------------------------------------------------------------ webviews

// Webviews are iframes on Taara's `taara-webview` scheme (see src-tauri/src/webview.rs).
// The UI tells the origin (the host may run on Linux over SSH while the UI is on Windows).
const webviewOrigin = () => state.env.webviewOrigin ?? (process.platform === "win32" ? "http://taara-webview.localhost" : "taara-webview://localhost");

let webviewSeq = 0;
const webviews = new Map(); // handle -> { emitter, ... }

function makeWebview(handle, ext, options) {
  const received = new T.EventEmitter();
  let html = "";
  let opts = { ...(options || {}) };
  const wv = {
    get html() {
      return html;
    },
    set html(v) {
      html = String(v);
      rpc.notify("webview.html", { handle, html });
    },
    get options() {
      return opts;
    },
    set options(v) {
      opts = { ...(v || {}) };
      rpc.notify("webview.options", { handle, options: serializeWebviewOptions(opts) });
    },
    get cspSource() {
      return webviewOrigin();
    },
    onDidReceiveMessage: received.event,
    postMessage(message) {
      rpc.notify("webview.post", { handle, message });
      return Promise.resolve(true);
    },
    asWebviewUri(uri) {
      uri = uriOf(uri);
      if (uri.scheme !== "file") return uri;
      // Forward slashes keep relative URLs (fonts/x.woff in a CSS file) working.
      const p = uri.fsPath.replace(/\\/g, "/").replace(/^\/+/, "");
      const [scheme, authority] = webviewOrigin().split("://");
      return T.Uri.from({ scheme, authority, path: "/res/" + p });
    },
  };
  webviews.set(handle, { received, ext });
  return wv;
}

function serializeWebviewOptions(o) {
  return {
    enableScripts: !!o.enableScripts,
    enableForms: o.enableForms,
    retainContextWhenHidden: !!o.retainContextWhenHidden,
    localResourceRoots: (o.localResourceRoots || []).map((u) => uriOf(u).fsPath),
  };
}

rpc.on("webview.message", ({ handle, message }) => webviews.get(handle)?.received.fire(message));

const viewProviders = new Map(); // viewId -> { provider, ext, options }
const panelSerializers = new Map(); // viewType -> { serializer, ext }
const panels = new Map(); // handle -> panel internals

function createPanelObject(handle, viewType, title, column, options, ext) {
  const disposeEmitter = new T.EventEmitter();
  const viewState = new T.EventEmitter();
  const webview = makeWebview(handle, ext, options);
  let disposed = false;
  const p = {
    viewType,
    webview,
    options: options || {},
    _title: title,
    _icon: undefined,
    active: true,
    visible: true,
    viewColumn: column,
    get title() {
      return p._title;
    },
    set title(v) {
      p._title = v;
      rpc.notify("webviewPanel.update", { handle, title: v });
    },
    get iconPath() {
      return p._icon;
    },
    set iconPath(v) {
      p._icon = v;
      const icon = v && (T.Uri.isUri(v) ? v.fsPath : v.dark ? uriOf(v.dark).fsPath : undefined);
      rpc.notify("webviewPanel.update", { handle, icon });
    },
    onDidDispose: disposeEmitter.event,
    onDidChangeViewState: viewState.event,
    reveal(col, preserveFocus) {
      rpc.notify("webviewPanel.reveal", { handle, viewColumn: col, preserveFocus: !!preserveFocus });
    },
    dispose() {
      if (disposed) return;
      disposed = true;
      rpc.notify("webviewPanel.dispose", { handle });
      panels.delete(handle);
      webviews.delete(handle);
      disposeEmitter.fire();
    },
  };
  panels.set(handle, { panel: p, disposeEmitter, viewState });
  return p;
}

rpc.on("webviewPanel.closed", ({ handle }) => {
  const e = panels.get(handle);
  if (!e) return;
  panels.delete(handle);
  webviews.delete(handle);
  e.disposeEmitter.fire();
});
rpc.on("webviewPanel.viewState", ({ handle, active, visible, viewColumn }) => {
  const e = panels.get(handle);
  if (!e) return;
  Object.assign(e.panel, { active, visible, viewColumn: viewColumn ?? e.panel.viewColumn });
  e.viewState.fire({ webviewPanel: e.panel });
});

const views = new Map(); // handle -> view internals

rpc.handle("webviewView.resolve", async ({ viewId, handle, state: savedState }) => {
  if (!viewProviders.has(viewId)) await require("./host").activateByEvent(`onView:${viewId}`);
  const entry = viewProviders.get(viewId);
  if (!entry) throw new Error(`No webview view provider for ${viewId}`);
  const disposeEmitter = new T.EventEmitter();
  const visibility = new T.EventEmitter();
  const webview = makeWebview(handle, entry.ext, entry.options?.webviewOptions);
  let title;
  let description;
  let badge;
  const view = {
    viewType: viewId,
    webview,
    visible: true,
    get title() {
      return title;
    },
    set title(v) {
      title = v;
      rpc.notify("webviewView.update", { handle, title: v });
    },
    get description() {
      return description;
    },
    set description(v) {
      description = v;
      rpc.notify("webviewView.update", { handle, description: v });
    },
    get badge() {
      return badge;
    },
    set badge(v) {
      badge = v;
      rpc.notify("webviewView.update", { handle, badge: v ? { value: v.value, tooltip: v.tooltip } : null });
    },
    onDidDispose: disposeEmitter.event,
    onDidChangeVisibility: visibility.event,
    show(preserveFocus) {
      rpc.notify("webviewView.show", { handle, preserveFocus: !!preserveFocus });
    },
  };
  views.set(handle, { view, disposeEmitter, visibility });
  const cts = new T.CancellationTokenSource();
  await entry.provider.resolveWebviewView(view, { state: savedState }, cts.token);
  return true;
});
rpc.on("webviewView.visibility", ({ handle, visible }) => {
  const e = views.get(handle);
  if (!e) return;
  e.view.visible = visible;
  e.visibility.fire();
});
rpc.on("webviewView.disposed", ({ handle }) => {
  const e = views.get(handle);
  if (!e) return;
  views.delete(handle);
  webviews.delete(handle);
  e.disposeEmitter.fire();
});
rpc.handle("webviewPanel.deserialize", async ({ viewType, handle, title, state: savedState, viewColumn, options }) => {
  if (!panelSerializers.has(viewType)) await require("./host").activateByEvent(`onWebviewPanel:${viewType}`);
  const entry = panelSerializers.get(viewType);
  if (!entry) return false;
  const panel = createPanelObject(handle, viewType, title, viewColumn ?? 1, options, entry.ext);
  await entry.serializer.deserializeWebviewPanel(panel, savedState);
  return true;
});

// ------------------------------------------------------------------ status bar / output / progress

let itemSeq = 0;

function createStatusBarItem(ext, a, b, c) {
  let id, alignment, priority;
  if (typeof a === "string") [id, alignment, priority] = [a, b, c];
  else [id, alignment, priority] = [`${ext.id}.${++itemSeq}`, a, b];
  const handle = `${ext.id}/${id}/${++itemSeq}`;
  const data = { handle, id, alignment: alignment ?? T.StatusBarAlignment.Left, priority: priority ?? 0, text: "", tooltip: "", command: undefined, visible: false, name: undefined, color: undefined, backgroundColor: undefined, accessibilityInformation: undefined };
  let timer = null;
  const sync = () => {
    clearTimeout(timer);
    timer = setTimeout(() => {
      const cmd = data.command;
      rpc.notify("statusBar.update", {
        ...data,
        tooltip: typeof data.tooltip === "string" ? data.tooltip : data.tooltip?.value ?? "",
        command: typeof cmd === "string" ? { command: cmd, arguments: [] } : cmd ? { command: cmd.command, arguments: cmd.arguments ?? [] } : undefined,
        color: data.color?.id ?? data.color,
        backgroundColor: data.backgroundColor?.id,
      });
    }, 0);
  };
  const item = {};
  for (const k of ["text", "tooltip", "command", "name", "color", "backgroundColor", "accessibilityInformation"]) {
    Object.defineProperty(item, k, {
      get: () => data[k],
      set: (v) => {
        data[k] = v;
        sync();
      },
      enumerable: true,
    });
  }
  Object.assign(item, {
    id,
    alignment: data.alignment,
    priority: data.priority,
    show() {
      data.visible = true;
      sync();
    },
    hide() {
      data.visible = false;
      sync();
    },
    dispose() {
      clearTimeout(timer);
      rpc.notify("statusBar.dispose", { handle });
    },
  });
  return item;
}

const LOG_LEVELS = ["off", "trace", "debug", "info", "warning", "error"];

function createOutputChannel(ext, name, options) {
  const log = typeof options === "object" && options?.log;
  rpc.notify("output.create", { name, languageId: typeof options === "string" ? options : undefined, log: !!log });
  const send = (op, text) => rpc.notify("output.update", { name, op, text });
  const ch = {
    name,
    logLevel: T.LogLevel.Info,
    onDidChangeLogLevel: T.noneEvent,
    append: (v) => send("append", String(v)),
    appendLine: (v) => send("append", String(v) + "\n"),
    replace: (v) => send("replace", String(v)),
    clear: () => send("clear", ""),
    show: (a, b) => rpc.notify("output.show", { name, preserveFocus: typeof a === "boolean" ? a : !!b }),
    hide: () => {},
    dispose: () => rpc.notify("output.dispose", { name }),
  };
  if (log) {
    const stamp = () => new Date().toISOString().replace("T", " ").replace("Z", "");
    const line = (lvl) => (msg, ...args) => {
      if (T.LogLevel[lvl[0].toUpperCase() + lvl.slice(1)] < ch.logLevel && lvl !== "error") return;
      const extra = args.map((a) => (a instanceof Error ? a.stack || a.message : typeof a === "object" ? JSON.stringify(a) : String(a))).join(" ");
      send("append", `${stamp()} [${lvl}] ${msg instanceof Error ? msg.stack || msg.message : msg}${extra ? " " + extra : ""}\n`);
    };
    Object.assign(ch, { trace: line("trace"), debug: line("debug"), info: line("info"), warn: line("warning"), error: line("error") });
    void LOG_LEVELS;
  }
  return ch;
}

let progressSeq = 0;

async function withProgress(options, task) {
  const id = ++progressSeq;
  const cts = new T.CancellationTokenSource();
  const loc = typeof options.location === "object" ? 10 : options.location;
  progressHandlers.set(id, cts);
  rpc.notify("progress.start", { id, title: options.title, location: loc, cancellable: !!options.cancellable });
  try {
    return await task({ report: (v) => rpc.notify("progress.report", { id, message: v?.message, increment: v?.increment }) }, cts.token);
  } finally {
    progressHandlers.delete(id);
    rpc.notify("progress.end", { id });
  }
}
const progressHandlers = new Map();
rpc.on("progress.cancel", ({ id }) => progressHandlers.get(id)?.cancel());

// ------------------------------------------------------------------ messages / pickers

async function showMessage(severity, message, rest) {
  let options = {};
  let items = rest;
  if (rest.length && rest[0] && typeof rest[0] === "object" && !("title" in rest[0])) {
    options = rest[0];
    items = rest.slice(1);
  }
  items = items.filter((i) => i !== undefined);
  const idx = await rpc.request("message", {
    severity,
    message: String(message),
    detail: options.detail,
    modal: !!options.modal,
    items: items.map((i) => (typeof i === "string" ? i : i.title)),
  });
  return typeof idx === "number" ? items[idx] : undefined;
}

async function showQuickPick(itemsOrPromise, options, token) {
  const items = await itemsOrPromise;
  if (token?.isCancellationRequested) return undefined;
  const list = (items || []).map((i) => (typeof i === "string" ? { label: i } : i));
  const r = await rpc.request("quickPick", {
    items: list.map((i) => ({ label: i.label, description: i.description, detail: i.detail, picked: !!i.picked, separator: i.kind === T.QuickPickItemKind.Separator })),
    placeHolder: options?.placeHolder,
    title: options?.title,
    canPickMany: !!options?.canPickMany,
  });
  if (r === null || r === undefined) return undefined;
  if (Array.isArray(r)) return r.map((i) => items[i]);
  const picked = items[r];
  options?.onDidSelectItem?.(picked);
  return picked;
}

async function showInputBox(options, token) {
  let value = options?.value;
  let validation = undefined;
  for (;;) {
    const r = await rpc.request("inputBox", {
      value,
      prompt: options?.prompt,
      placeHolder: options?.placeHolder,
      title: options?.title,
      password: !!options?.password,
      validationMessage: validation,
    });
    if (r === null || r === undefined || token?.isCancellationRequested) return undefined;
    const msg = options?.validateInput ? await options.validateInput(r) : undefined;
    const text = typeof msg === "string" ? msg : msg?.message;
    if (!text || (typeof msg === "object" && msg?.severity && msg.severity < 3)) return r;
    value = r;
    validation = text;
  }
}

// ------------------------------------------------------------------ tabs

let tabState = { groups: [] };

function buildTabGroups() {
  return tabState.groups.map((g) => {
    const group = { viewColumn: g.viewColumn, isActive: !!g.isActive, tabs: [], activeTab: undefined };
    group.tabs = g.tabs.map((t) => {
      let input;
      if (t.kind === "text") input = new T.TabInputText(core.uriFromKey(t.key));
      else if (t.kind === "diff") input = new T.TabInputTextDiff(core.uriFromKey(t.originalKey), core.uriFromKey(t.key));
      // VS Code reports panels as "mainThreadWebview-<viewType>".
      else if (t.kind === "webview") input = new T.TabInputWebview(`mainThreadWebview-${t.viewType}`);
      else if (t.kind === "terminal") input = new T.TabInputTerminal();
      const tab = { label: t.label, group, input, isActive: !!t.isActive, isDirty: !!t.isDirty, isPinned: !!t.isPinned, isPreview: !!t.isPreview, _ui: t };
      if (tab.isActive) group.activeTab = tab;
      return tab;
    });
    return group;
  });
}

let tabGroupsCache = [];
const tabId = (t) => `${t.kind}|${t.handle ?? t.key ?? ""}|${t.originalKey ?? ""}`;
rpc.on("tabs", (s) => {
  const before = new Map(tabGroupsCache.flatMap((g) => g.tabs).map((t) => [tabId(t._ui), t]));
  tabState = s;
  tabGroupsCache = buildTabGroups();
  const after = tabGroupsCache.flatMap((g) => g.tabs);
  const afterIds = new Set(after.map((t) => tabId(t._ui)));
  const opened = after.filter((t) => !before.has(tabId(t._ui)));
  const closed = [...before.entries()].filter(([id]) => !afterIds.has(id)).map(([, t]) => t);
  const changed = after.filter((t) => {
    const b = before.get(tabId(t._ui));
    return b && (b.isActive !== t.isActive || b.isDirty !== t.isDirty || b.label !== t.label);
  });
  if (opened.length || closed.length || changed.length) emitters.tabs.fire({ opened, closed, changed });
  emitters.tabGroups.fire({ opened: [], closed: [], changed: tabGroupsCache });
});

const tabGroups = {
  get all() {
    return tabGroupsCache;
  },
  get activeTabGroup() {
    return tabGroupsCache.find((g) => g.isActive) ?? tabGroupsCache[0] ?? { viewColumn: 1, isActive: true, tabs: [], activeTab: undefined };
  },
  onDidChangeTabs: emitters.tabs.event,
  onDidChangeTabGroups: emitters.tabGroups.event,
  async close(tabOrGroup, preserveFocus) {
    const list = (Array.isArray(tabOrGroup) ? tabOrGroup : [tabOrGroup]).flatMap((x) => (x.tabs ? x.tabs : [x]));
    return !!(await rpc.request("tabs.close", { tabs: list.map((t) => t._ui), preserveFocus: !!preserveFocus }));
  },
};

// ------------------------------------------------------------------ terminals

let termSeq = 0;
const terminals = new Map(); // id -> terminal
const termEmitters = {
  open: new T.EventEmitter(),
  close: new T.EventEmitter(),
  active: new T.EventEmitter(),
  state: new T.EventEmitter(),
  shellIntegration: new T.EventEmitter(),
  execStart: new T.EventEmitter(),
  execEnd: new T.EventEmitter(),
};
const executions = new Map(); // execId -> { execution, push, end, terminal }
let execSeq = 0;

/** A TerminalShellExecution whose read() yields the output as it arrives. */
function makeExecution(commandLine, cwd) {
  const chunks = [];
  let done = false;
  let wake = null;
  const execution = {
    commandLine: { value: commandLine, isTrusted: true, confidence: T.TerminalShellExecutionCommandLineConfidence.High },
    cwd,
    read() {
      return (async function* () {
        for (;;) {
          if (chunks.length) yield chunks.shift();
          else if (done) return;
          else await new Promise((r) => (wake = r));
        }
      })();
    },
  };
  const poke = () => {
    const w = wake;
    wake = null;
    w?.();
  };
  return {
    execution,
    push: (data) => {
      chunks.push(data);
      poke();
    },
    end: () => {
      done = true;
      poke();
    },
  };
}

rpc.on("terminal.shellIntegration", ({ id, cwd }) => {
  const term = terminals.get(id);
  if (!term) return;
  const si = {
    cwd: cwd ? core.uriFromKey(cwd) : undefined,
    executeCommand(commandLine, args) {
      const line = args?.length ? [commandLine, ...args.map((a) => (/[\s'"$]/.test(a) ? `'${String(a).replace(/'/g, `'\\''`)}'` : a))].join(" ") : String(commandLine);
      const execId = String(++execSeq);
      const x = makeExecution(line, si.cwd);
      executions.set(execId, { ...x, terminal: term, si });
      rpc.notify("terminal.exec", { id, execId, commandLine: line });
      return x.execution;
    },
  };
  term.shellIntegration = si;
  termEmitters.shellIntegration.fire({ terminal: term, shellIntegration: si });
});
rpc.on("terminal.execStart", ({ execId }) => {
  const x = executions.get(execId);
  if (x) termEmitters.execStart.fire({ terminal: x.terminal, shellIntegration: x.si, execution: x.execution });
});
rpc.on("terminal.execData", ({ execId, data }) => executions.get(execId)?.push(data));
rpc.on("terminal.execEnd", ({ execId, code }) => {
  const x = executions.get(execId);
  if (!x) return;
  executions.delete(execId);
  x.end();
  termEmitters.execEnd.fire({ terminal: x.terminal, shellIntegration: x.si, execution: x.execution, exitCode: typeof code === "number" && !Number.isNaN(code) ? code : undefined });
});
let activeTerminalId = null;

function createTerminal(ext, a, b, c) {
  const options = typeof a === "object" && a !== null ? a : { name: a, shellPath: b, shellArgs: c };
  const id = ++termSeq;
  let resolvePid;
  const processId = new Promise((r) => (resolvePid = r));
  const term = {
    name: options.name ?? "Terminal",
    processId,
    creationOptions: Object.freeze({ ...options }),
    exitStatus: undefined,
    state: { isInteractedWith: false, shell: undefined },
    shellIntegration: undefined,
    sendText(text, addNewLine = true) {
      rpc.notify("terminal.sendText", { id, text: String(text) + (addNewLine ? "\r" : "") });
    },
    show(preserveFocus) {
      rpc.notify("terminal.show", { id, preserveFocus: !!preserveFocus });
    },
    hide() {},
    dispose() {
      rpc.notify("terminal.dispose", { id });
    },
    _resolvePid: resolvePid,
  };
  terminals.set(id, term);
  rpc
    .request("terminal.create", {
      id,
      name: term.name,
      cwd: options.cwd ? (typeof options.cwd === "string" ? options.cwd : uriOf(options.cwd).fsPath) : undefined,
      env: options.env,
      shellPath: options.shellPath,
      shellArgs: options.shellArgs,
      hideFromUser: !!options.hideFromUser,
      location: options.location,
    })
    .then((pid) => resolvePid(pid ?? undefined))
    .catch((e) => {
      console.error("[exthost] terminal.create failed:", e.message);
      resolvePid(undefined);
    });
  termEmitters.open.fire(term);
  return term;
}

rpc.on("terminal.closed", ({ id, code }) => {
  const t = terminals.get(id);
  if (!t) return;
  terminals.delete(id);
  t.exitStatus = { code, reason: T.TerminalExitReason.Process };
  if (activeTerminalId === id) activeTerminalId = null;
  termEmitters.close.fire(t);
});
rpc.on("terminal.active", ({ id }) => {
  activeTerminalId = id;
  termEmitters.active.fire(terminals.get(id));
});

// ------------------------------------------------------------------ commands

async function executeCommand(id, ...args) {
  const c = state.commands.get(id);
  if (c) return c.fn.apply(c.thisArg, args);
  // Built-in, another extension's (not yet activated) or Taara's own command.
  return rpc.request("executeCommand", { id, args: args.map(serializeArg) });
}

/** Commands may receive Uris, Ranges, ...: send them in a form the UI understands. */
function serializeArg(a) {
  if (a === undefined) return null;
  if (T.Uri.isUri(a)) return { $uri: core.keyFromUri(a) };
  if (a instanceof T.Range || a instanceof T.Position) return a.toJSON();
  if (Array.isArray(a)) return a.map(serializeArg);
  if (a && typeof a === "object" && typeof a.then !== "function") {
    try {
      return JSON.parse(JSON.stringify(a));
    } catch {
      return null;
    }
  }
  return typeof a === "function" ? null : a;
}

// ------------------------------------------------------------------ the API object

function extensionObject(entry) {
  return {
    id: entry.manifest.publisher + "." + entry.manifest.name,
    extensionUri: T.Uri.file(entry.path),
    extensionPath: entry.path,
    get isActive() {
      return entry.active;
    },
    packageJSON: entry.manifest,
    extensionKind: T.ExtensionKind.Workspace,
    get exports() {
      return entry.exports;
    },
    activate: () => require("./host").activateExtension(entry).then(() => entry.exports),
  };
}

function createApi(ext) {
  const vscode = { ...T, version: VSCODE_VERSION };

  vscode.commands = namespace("commands", {
    registerCommand(id, fn, thisArg) {
      if (state.commands.has(id)) console.error(`[exthost] command '${id}' already exists`);
      state.commands.set(id, { fn, thisArg, ext });
      rpc.notify("commands.registered", { ids: [id], ext: ext.id });
      return new T.Disposable(() => {
        if (state.commands.get(id)?.fn === fn) {
          state.commands.delete(id);
          rpc.notify("commands.unregistered", { ids: [id] });
        }
      });
    },
    registerTextEditorCommand(id, fn, thisArg) {
      return vscode.commands.registerCommand(id, (...args) => {
        const ed = core.activeEditor();
        if (!ed) return;
        return ed.edit((b) => fn.call(thisArg, ed, b, ...args));
      });
    },
    executeCommand,
    async getCommands(filterInternal) {
      const ui = await rpc.request("getCommands", {}).catch(() => []);
      const all = [...new Set([...state.commands.keys(), ...ui])];
      return filterInternal ? all.filter((c) => !c.startsWith("_")) : all;
    },
  });

  vscode.window = namespace("window", {
    get activeTextEditor() {
      return core.activeEditor();
    },
    get visibleTextEditors() {
      return core.visibleEditors();
    },
    onDidChangeActiveTextEditor: emitters.activeEditor.event,
    onDidChangeVisibleTextEditors: emitters.visibleEditors.event,
    onDidChangeTextEditorSelection: emitters.selection.event,
    onDidChangeTextEditorVisibleRanges: emitters.visibleRanges.event,
    onDidChangeTextEditorOptions: T.noneEvent,
    onDidChangeTextEditorViewColumn: T.noneEvent,
    get activeNotebookEditor() {
      return undefined;
    },
    visibleNotebookEditors: [],
    onDidChangeActiveNotebookEditor: T.noneEvent,
    onDidChangeVisibleNotebookEditors: T.noneEvent,
    onDidChangeNotebookEditorSelection: T.noneEvent,
    get state() {
      return { focused: state.focused, active: state.focused };
    },
    onDidChangeWindowState: emitters.windowState.event,
    get activeColorTheme() {
      return { kind: state.colorThemeKind };
    },
    onDidChangeActiveColorTheme: emitters.colorTheme.event,
    showInformationMessage: (m, ...r) => showMessage("info", m, r),
    showWarningMessage: (m, ...r) => showMessage("warning", m, r),
    showErrorMessage: (m, ...r) => showMessage("error", m, r),
    showQuickPick,
    showInputBox,
    async showOpenDialog(o) {
      const r = await rpc.request("openDialog", {
        canSelectFiles: o?.canSelectFiles ?? true,
        canSelectFolders: !!o?.canSelectFolders,
        canSelectMany: !!o?.canSelectMany,
        defaultPath: o?.defaultUri ? uriOf(o.defaultUri).fsPath : undefined,
        title: o?.title,
        filters: o?.filters,
      });
      return r ? r.map((p) => T.Uri.file(p)) : undefined;
    },
    async showSaveDialog(o) {
      const r = await rpc.request("saveDialog", { defaultPath: o?.defaultUri ? uriOf(o.defaultUri).fsPath : undefined, title: o?.title, filters: o?.filters });
      return r ? T.Uri.file(r) : undefined;
    },
    async showWorkspaceFolderPick() {
      const f = state.workspaceFolders;
      if (f.length <= 1) return f[0];
      const pick = await showQuickPick(f.map((x) => ({ label: x.name, description: x.uri.fsPath, folder: x })));
      return pick?.folder;
    },
    async showTextDocument(docOrUri, columnOrOptions, preserveFocus) {
      const uri = T.Uri.isUri(docOrUri) ? docOrUri : docOrUri.uri;
      const options = typeof columnOrOptions === "object" ? columnOrOptions : { viewColumn: columnOrOptions, preserveFocus };
      const key = core.keyFromUri(uri);
      if (!core.getDocument(key)) await openTextDocument(uri);
      const sel = options?.selection;
      await rpc.request("showTextDocument", {
        key,
        selection: sel ? core.fromRange(sel) : undefined,
        preserveFocus: !!options?.preserveFocus,
        preview: options?.preview,
        viewColumn: options?.viewColumn,
      });
      return core.editorFor(state.editors.find((e) => core.sameKey(e.key, key)) ?? { key, selections: [[0, 0, 0, 0]], visibleRanges: [], viewColumn: 1 });
    },
    createTextEditorDecorationType(options) {
      const key = `deco-${ext.id}-${++itemSeq}`;
      rpc.notify("decorationType.create", { key, options: JSON.parse(JSON.stringify(options || {}, (k, v) => (v && v.id && Object.keys(v).length === 1 ? { themeColor: v.id } : v))) });
      return { key, dispose: () => rpc.notify("decorationType.dispose", { key }) };
    },
    createStatusBarItem: (a, b, c) => createStatusBarItem(ext, a, b, c),
    setStatusBarMessage(text, hide) {
      const id = ++itemSeq;
      rpc.notify("statusMessage.set", { id, text });
      const d = new T.Disposable(() => rpc.notify("statusMessage.clear", { id }));
      if (typeof hide === "number") setTimeout(() => d.dispose(), hide);
      else if (hide && typeof hide.then === "function") hide.then(() => d.dispose(), () => d.dispose());
      return d;
    },
    createOutputChannel: (name, opts) => createOutputChannel(ext, name, opts),
    withProgress,
    withScmProgress: (task) => task({ report() {} }),
    registerWebviewViewProvider(viewId, provider, options) {
      viewProviders.set(viewId, { provider, ext, options });
      rpc.notify("webviewView.register", { viewId, ext: ext.id, retainContextWhenHidden: !!options?.webviewOptions?.retainContextWhenHidden });
      return new T.Disposable(() => {
        viewProviders.delete(viewId);
        rpc.notify("webviewView.unregister", { viewId });
      });
    },
    createWebviewPanel(viewType, title, showOptions, options) {
      const handle = `panel-${++webviewSeq}`;
      const column = typeof showOptions === "object" ? showOptions.viewColumn : showOptions;
      const preserveFocus = typeof showOptions === "object" ? !!showOptions.preserveFocus : false;
      const panel = createPanelObject(handle, viewType, title, column ?? 1, options, ext);
      rpc.notify("webviewPanel.create", { handle, viewType, title, viewColumn: column ?? 1, preserveFocus, options: serializeWebviewOptions(options || {}), ext: ext.id, extensionPath: ext.path });
      return panel;
    },
    registerWebviewPanelSerializer(viewType, serializer) {
      panelSerializers.set(viewType, { serializer, ext });
      return new T.Disposable(() => panelSerializers.delete(viewType));
    },
    registerCustomEditorProvider() {
      notImplemented("window.registerCustomEditorProvider");
      return new T.Disposable(() => {});
    },
    registerUriHandler(handler) {
      ext.uriHandler = handler;
      return new T.Disposable(() => (ext.uriHandler = undefined));
    },
    registerTreeDataProvider() {
      notImplemented("window.registerTreeDataProvider");
      return new T.Disposable(() => {});
    },
    createTreeView() {
      notImplemented("window.createTreeView");
      const e = new T.EventEmitter();
      return { visible: false, onDidChangeVisibility: e.event, onDidChangeSelection: e.event, onDidExpandElement: e.event, onDidCollapseElement: e.event, selection: [], reveal: async () => {}, dispose() {} };
    },
    registerTerminalLinkProvider: () => new T.Disposable(() => {}),
    registerTerminalProfileProvider: () => new T.Disposable(() => {}),
    registerFileDecorationProvider: () => new T.Disposable(() => {}),
    get terminals() {
      return [...terminals.values()];
    },
    get activeTerminal() {
      return activeTerminalId ? terminals.get(activeTerminalId) : undefined;
    },
    onDidOpenTerminal: termEmitters.open.event,
    onDidCloseTerminal: termEmitters.close.event,
    onDidChangeActiveTerminal: termEmitters.active.event,
    onDidChangeTerminalState: termEmitters.state.event,
    onDidChangeTerminalShellIntegration: termEmitters.shellIntegration.event,
    onDidStartTerminalShellExecution: termEmitters.execStart.event,
    onDidEndTerminalShellExecution: termEmitters.execEnd.event,
    createTerminal: (a, b, c) => createTerminal(ext, a, b, c),
    tabGroups,
  });

  vscode.workspace = namespace("workspace", {
    get workspaceFolders() {
      return state.workspaceFolders.length ? state.workspaceFolders : undefined;
    },
    get name() {
      return state.workspaceFolders[0]?.name;
    },
    get rootPath() {
      return state.workspaceFolders[0]?.uri.fsPath;
    },
    get workspaceFile() {
      return state.workspaceFile ? core.uriFromKey(state.workspaceFile) : undefined;
    },
    isTrusted: true,
    onDidGrantWorkspaceTrust: T.noneEvent,
    getWorkspaceFolder(uri) {
      const norm = (p) => (process.platform === "win32" ? p.toLowerCase() : p);
      const p = norm(uriOf(uri).fsPath);
      return state.workspaceFolders.filter((f) => p === norm(f.uri.fsPath) || p.startsWith(norm(f.uri.fsPath).replace(/[\\/]$/, "") + path.sep)).sort((a, b) => b.uri.fsPath.length - a.uri.fsPath.length)[0];
    },
    asRelativePath(pathOrUri, includeWorkspaceFolder) {
      const p = typeof pathOrUri === "string" ? pathOrUri : uriOf(pathOrUri).fsPath;
      const f = vscode.workspace.getWorkspaceFolder(T.Uri.file(p));
      if (!f) return p;
      const rel = path.relative(f.uri.fsPath, p).replace(/\\/g, "/");
      return (includeWorkspaceFolder ?? state.workspaceFolders.length > 1) ? `${f.name}/${rel}` : rel;
    },
    onDidChangeWorkspaceFolders: emitters.folders.event,
    getConfiguration,
    onDidChangeConfiguration: emitters.config.event,
    get textDocuments() {
      return [...state.documents.values()].map((d) => d.api);
    },
    openTextDocument,
    onDidOpenTextDocument: emitters.openDoc.event,
    onDidCloseTextDocument: emitters.closeDoc.event,
    onDidChangeTextDocument: emitters.changeDoc.event,
    onDidSaveTextDocument: emitters.saveDoc.event,
    onWillSaveTextDocument: emitters.willSaveDoc.event,
    notebookDocuments: [],
    onDidOpenNotebookDocument: T.noneEvent,
    onDidCloseNotebookDocument: T.noneEvent,
    onDidChangeNotebookDocument: T.noneEvent,
    onDidSaveNotebookDocument: T.noneEvent,
    onDidCreateFiles: T.noneEvent,
    onDidDeleteFiles: T.noneEvent,
    onDidRenameFiles: T.noneEvent,
    onWillCreateFiles: T.noneEvent,
    onWillDeleteFiles: T.noneEvent,
    onWillRenameFiles: T.noneEvent,
    async applyEdit(edit) {
      return !!(await rpc.request("applyEdit", { edits: serializeEdit(edit) }));
    },
    async saveAll(includeUntitled) {
      return !!(await rpc.request("saveAll", { includeUntitled: !!includeUntitled }));
    },
    async save(uri) {
      const ok = await rpc.request("saveDocument", { key: core.keyFromUri(uriOf(uri)) });
      return ok ? uriOf(uri) : undefined;
    },
    findFiles,
    fs: fileSystem,
    registerFileSystemProvider(scheme, provider, options) {
      provider.isReadonly = !!options?.isReadonly;
      fsProviders.set(scheme, provider);
      return new T.Disposable(() => fsProviders.delete(scheme));
    },
    registerTextDocumentContentProvider(scheme, provider) {
      contentProviders.set(scheme, provider);
      const sub = provider.onDidChange?.((uri) => {
        const doc = core.getDocument(core.keyFromUri(uri));
        if (!doc) return;
        Promise.resolve(provider.provideTextDocumentContent(uri, T.CancellationToken.None)).then((text) => {
          const changes = doc.applyChanges([{ range: [0, 0, doc._lines.length, 0], text: text ?? "" }]);
          doc._version++;
          emitters.changeDoc.fire({ document: doc.api, contentChanges: changes, reason: undefined });
          rpc.notify("virtualDocument.changed", { key: doc.key, text: doc._text });
        });
      });
      return new T.Disposable(() => {
        contentProviders.delete(scheme);
        sub?.dispose?.();
      });
    },
    createFileSystemWatcher(_glob) {
      const e = { c: new T.EventEmitter(), m: new T.EventEmitter(), d: new T.EventEmitter() };
      return { ignoreCreateEvents: false, ignoreChangeEvents: false, ignoreDeleteEvents: false, onDidCreate: e.c.event, onDidChange: e.m.event, onDidDelete: e.d.event, dispose() {} };
    },
    registerTaskProvider: () => new T.Disposable(() => {}),
    registerNotebookSerializer: () => new T.Disposable(() => {}),
    updateWorkspaceFolders(start, deleteCount, ...add) {
      const current = state.workspaceFolders.map((f) => ({ path: f.uri.fsPath, name: f.name }));
      const added = add.filter(Boolean).map((f) => ({ path: uriOf(f.uri).fsPath, name: f.name ?? path.basename(uriOf(f.uri).fsPath) }));
      const next = [...current];
      next.splice(start, deleteCount ?? 0, ...added);
      // No duplicates (VS Code rejects such updates).
      const seen = new Set();
      for (const f of next) {
        if (seen.has(f.path)) return false;
        seen.add(f.path);
      }
      if (start < 0 || start > current.length) return false;
      // Like VS Code: workspaceFolders and the event change after this call returns.
      setTimeout(() => state.applyFolders?.(next), 0);
      rpc.request("workspace.updateFolders", { folders: next.map((f) => ({ path: f.path })) }).catch((e) => console.error("[exthost] updateWorkspaceFolders:", e.message));
      return true;
    },
  });

  vscode.languages = namespace("languages", {
    getDiagnostics,
    onDidChangeDiagnostics: emitters.diagnostics.event,
    createDiagnosticCollection,
    async getLanguages() {
      return rpc.request("getLanguages", {}).catch(() => []);
    },
    async setTextDocumentLanguage(document, languageId) {
      await rpc.request("setLanguage", { key: core.keyFromUri(document.uri), languageId });
      const doc = core.getDocument(core.keyFromUri(document.uri));
      if (doc) doc._languageId = languageId;
      return document;
    },
    match(selector, document) {
      const sels = Array.isArray(selector) ? selector : [selector];
      let best = 0;
      for (const s of sels) {
        if (typeof s === "string") best = Math.max(best, s === "*" ? 5 : s === document.languageId ? 10 : 0);
        else if (s) {
          if (s.language && s.language !== "*" && s.language !== document.languageId) continue;
          if (s.scheme && s.scheme !== "*" && s.scheme !== document.uri.scheme) continue;
          if (s.pattern && !patternParts(s.pattern).re.test(document.uri.fsPath.replace(/\\/g, "/"))) continue;
          best = Math.max(best, s.language === document.languageId ? 10 : 5);
        }
      }
      return best;
    },
    registerCodeActionsProvider: () => new T.Disposable(() => {}),
    registerCompletionItemProvider: () => new T.Disposable(() => {}),
    registerHoverProvider: () => new T.Disposable(() => {}),
    registerDefinitionProvider: () => new T.Disposable(() => {}),
    registerReferenceProvider: () => new T.Disposable(() => {}),
    registerDocumentSymbolProvider: () => new T.Disposable(() => {}),
    registerCodeLensProvider: () => new T.Disposable(() => {}),
    registerInlineCompletionItemProvider: () => new T.Disposable(() => {}),
    registerDocumentFormattingEditProvider: () => new T.Disposable(() => {}),
    registerDocumentLinkProvider: () => new T.Disposable(() => {}),
    registerSignatureHelpProvider: () => new T.Disposable(() => {}),
    setLanguageConfiguration: () => new T.Disposable(() => {}),
  });

  vscode.env = namespace("env", {
    appName: "Taara Editor",
    appRoot: state.env.appRoot ?? "",
    appHost: "desktop",
    uriScheme: "taara",
    language: state.env.language ?? "en",
    machineId: state.env.machineId ?? "",
    sessionId: state.env.sessionId ?? "",
    get remoteName() {
      return state.env.remoteName ?? undefined;
    },
    shell: state.env.shell ?? process.env.ComSpec ?? "",
    uiKind: T.UIKind.Desktop,
    isNewAppInstall: false,
    isTelemetryEnabled: false,
    onDidChangeTelemetryEnabled: T.noneEvent,
    onDidChangeShell: T.noneEvent,
    logLevel: T.LogLevel.Info,
    onDidChangeLogLevel: T.noneEvent,
    clipboard: {
      readText: () => rpc.request("clipboard.read", {}).then((t) => t ?? ""),
      writeText: (text) => rpc.request("clipboard.write", { text: String(text) }).then(() => undefined),
    },
    async openExternal(target) {
      return !!(await rpc.request("openExternal", { url: T.Uri.isUri(target) ? target.toString(true) : String(target) }).catch(() => false));
    },
    asExternalUri: async (uri) => uri,
    createTelemetryLogger: (sender) => ({ logUsage() {}, logError() {}, dispose() {}, isUsageEnabled: false, isErrorsEnabled: false, onDidChangeEnableStates: T.noneEvent, sender }),
  });

  vscode.extensions = namespace("extensions", {
    getExtension(id) {
      const e = state.extensions.get(String(id).toLowerCase());
      return e ? extensionObject(e) : undefined;
    },
    get all() {
      return [...state.extensions.values()].map(extensionObject);
    },
    onDidChange: emitters.extensionsChanged.event,
  });

  vscode.comments = namespace("comments", {
    createCommentController(id, label) {
      return { id, label, options: undefined, commentingRangeProvider: undefined, createCommentThread: (uri, range, comments) => ({ uri, range, comments, collapsibleState: 0, canReply: true, dispose() {} }), dispose() {} };
    },
  });

  vscode.notebooks = namespace("notebooks", {
    createNotebookController: (id, notebookType, label) => ({ id, notebookType, label, supportedLanguages: [], dispose() {}, createNotebookCellExecution() {}, onDidChangeSelectedNotebooks: T.noneEvent }),
    registerNotebookCellStatusBarItemProvider: () => new T.Disposable(() => {}),
    createRendererMessaging: () => ({ onDidReceiveMessage: T.noneEvent, postMessage: async () => false }),
  });

  vscode.authentication = namespace("authentication", {
    getSession: async () => undefined,
    getAccounts: async () => [],
    onDidChangeSessions: T.noneEvent,
    registerAuthenticationProvider: () => new T.Disposable(() => {}),
  });

  vscode.debug = namespace("debug", {
    activeDebugSession: undefined,
    activeDebugConsole: { append() {}, appendLine() {} },
    breakpoints: [],
    onDidStartDebugSession: T.noneEvent,
    onDidTerminateDebugSession: T.noneEvent,
    onDidChangeActiveDebugSession: T.noneEvent,
    onDidChangeBreakpoints: T.noneEvent,
    onDidReceiveDebugSessionCustomEvent: T.noneEvent,
    registerDebugConfigurationProvider: () => new T.Disposable(() => {}),
    registerDebugAdapterDescriptorFactory: () => new T.Disposable(() => {}),
    registerDebugAdapterTrackerFactory: () => new T.Disposable(() => {}),
    startDebugging: async () => false,
  });

  vscode.tasks = namespace("tasks", {
    taskExecutions: [],
    onDidStartTask: T.noneEvent,
    onDidEndTask: T.noneEvent,
    onDidStartTaskProcess: T.noneEvent,
    onDidEndTaskProcess: T.noneEvent,
    registerTaskProvider: () => new T.Disposable(() => {}),
    fetchTasks: async () => [],
  });

  vscode.scm = namespace("scm", {
    createSourceControl: (id, label) => ({ id, label, inputBox: { value: "" }, createResourceGroup: (gid, glabel) => ({ id: gid, label: glabel, resourceStates: [], dispose() {} }), dispose() {} }),
  });

  vscode.l10n = namespace("l10n", {
    t(message, ...args) {
      const msg = typeof message === "object" ? message.message : message;
      const values = typeof message === "object" ? message.args ?? {} : args.length === 1 && typeof args[0] === "object" ? args[0] : args;
      return String(msg).replace(/\{(\w+)\}/g, (m, k) => (values[k] !== undefined ? String(values[k]) : m));
    },
    bundle: undefined,
    uri: undefined,
  });

  vscode.lm = namespace("lm", {
    selectChatModels: async () => [],
    onDidChangeChatModels: T.noneEvent,
    registerTool: () => new T.Disposable(() => {}),
    tools: [],
    invokeTool: async () => {
      throw new Error("Language model tools are not available in Taara");
    },
    registerMcpServerDefinitionProvider: () => new T.Disposable(() => {}),
  });
  vscode.chat = namespace("chat", { createChatParticipant: (id) => ({ id, dispose() {} }) });

  return new Proxy(vscode, {
    get(target, prop, receiver) {
      if (prop in target || typeof prop === "symbol" || prop === "then" || prop === "default" || prop === "__esModule") {
        if (prop === "default") return receiver;
        if (prop === "__esModule") return false;
        return Reflect.get(target, prop, receiver);
      }
      notImplemented(String(prop));
      return undefined;
    },
  });
}

rpc.handle("getDocumentText", async ({ key }) => {
  const doc = core.getDocument(key) ?? core.getDocument(core.keyFromUri(core.uriFromKey(key)));
  if (doc) return { key: doc.key, text: doc._text, languageId: doc._languageId, version: doc._version };
  const opened = await openTextDocument(core.uriFromKey(key));
  const d = core.getDocument(core.keyFromUri(opened.uri));
  return { key: d.key, text: d._text, languageId: d._languageId, version: d._version };
});

module.exports = { createApi, addDocument, getConfiguration, mementoFor, findFiles, VSCODE_VERSION, executeCommand, serializeArg, viewProviders, panelSerializers, osHome: os.homedir() };
