// Extension host core: the JSON-lines RPC with Taara's UI, and the shared
// state (extensions, commands, documents, editors) the `vscode` API reads.
//
// Wire format (one JSON object per line, both directions):
//   { t: "req", id, m, a }   request  -> answered by { t: "res", id, r } or { t: "res", id, e }
//   { t: "evt", m, a }       notification
// Documents are identified by a "key": the file system path for files,
// "untitled:<name>" for untitled editors, the full URI string otherwise.
"use strict";

const readline = require("readline");
const T = require("./types");

// ------------------------------------------------------------------ RPC

// Keep the protocol channel to ourselves: anything extensions print to
// stdout goes to stderr (shown in the "Extension Host" output channel).
const protoWrite = process.stdout.write.bind(process.stdout);
process.stdout.write = (chunk, encoding, cb) => process.stderr.write(chunk, encoding, cb);
for (const level of ["log", "info", "debug"]) console[level] = (...a) => console.error(...a);

let nextId = 1;
const pending = new Map();
const handlers = new Map();
const eventHandlers = new Map();

function send(msg) {
  protoWrite(JSON.stringify(msg) + "\n");
}

const rpc = {
  /** Ask the UI something; resolves with its answer. */
  request(m, a) {
    const id = nextId++;
    return new Promise((resolve, reject) => {
      pending.set(id, { resolve, reject });
      send({ t: "req", id, m, a });
    });
  },
  notify(m, a) {
    send({ t: "evt", m, a });
  },
  /** Handle a request from the UI (return value or promise is the answer). */
  handle(m, fn) {
    handlers.set(m, fn);
  },
  /** Handle a notification from the UI. */
  on(m, fn) {
    if (!eventHandlers.has(m)) eventHandlers.set(m, []);
    eventHandlers.get(m).push(fn);
  },
};

function errorText(e) {
  return e instanceof Error ? e.message || String(e) : typeof e === "string" ? e : JSON.stringify(e);
}

readline.createInterface({ input: process.stdin, crlfDelay: Infinity }).on("line", async (line) => {
  if (!line.trim()) return;
  let msg;
  try {
    msg = JSON.parse(line);
  } catch {
    console.error("[exthost] bad message:", line.slice(0, 200));
    return;
  }
  if (msg.t === "res") {
    const p = pending.get(msg.id);
    if (!p) return;
    pending.delete(msg.id);
    if ("e" in msg) p.reject(new Error(msg.e));
    else p.resolve(msg.r);
  } else if (msg.t === "req") {
    const fn = handlers.get(msg.m);
    try {
      if (!fn) throw new Error(`Unknown request ${msg.m}`);
      const r = await fn(msg.a ?? {});
      send({ t: "res", id: msg.id, r: r === undefined ? null : r });
    } catch (e) {
      send({ t: "res", id: msg.id, e: errorText(e) });
    }
  } else if (msg.t === "evt") {
    for (const fn of eventHandlers.get(msg.m) ?? []) {
      try {
        fn(msg.a ?? {});
      } catch (e) {
        console.error(`[exthost] ${msg.m} handler failed:`, e);
      }
    }
  }
});
process.stdin.on("end", () => process.exit(0));

// ------------------------------------------------------------------ keys <-> URIs

function uriFromKey(key) {
  if (key.startsWith("untitled:")) return T.Uri.from({ scheme: "untitled", path: key.slice(9) });
  // File system paths: "c:\x", "\\server\share", "/home/x".
  if (/^[a-zA-Z]:[\\/]/.test(key) || key.startsWith("\\\\") || key.startsWith("/")) return T.Uri.file(key);
  // Any other "scheme:..." (ssh://host/x, _claude_vscode_fs_right:/c%3A/x, ...).
  if (/^[A-Za-z_][\w+.-]*:/.test(key)) return T.Uri.parse(key);
  return T.Uri.file(key);
}

function keyFromUri(uri) {
  if (typeof uri === "string") uri = uri.includes("://") ? T.Uri.parse(uri) : T.Uri.file(uri);
  if (uri.scheme === "file") return uri.fsPath;
  if (uri.scheme === "untitled") return "untitled:" + uri.path;
  return uri.toString();
}

/** Same document? (Windows paths are case-insensitive.) */
function sameKey(a, b) {
  return process.platform === "win32" ? a.toLowerCase() === b.toLowerCase() : a === b;
}

// ------------------------------------------------------------------ documents

class LineInfo {
  constructor(lineNumber, text, eolLength) {
    this.lineNumber = lineNumber;
    this.text = text;
    this.range = new T.Range(lineNumber, 0, lineNumber, text.length);
    this.rangeIncludingLineBreak = new T.Range(lineNumber, 0, lineNumber, text.length + eolLength);
    this.firstNonWhitespaceCharacterIndex = /^\s*/.exec(text)[0].length;
    this.isEmptyOrWhitespace = this.firstNonWhitespaceCharacterIndex === text.length;
  }
}

const DEFAULT_WORD = /(-?\d*\.\d\w*)|([^`~!@#$%^&*()\-=+[{\]}\\|;:'",.<>/?\s]+)/g;

class Document {
  constructor(key, languageId, text, version, eol) {
    this.key = key;
    this._uri = uriFromKey(key);
    this._languageId = languageId || "plaintext";
    this._version = version || 1;
    this._eol = eol === "\r\n" ? "\r\n" : "\n";
    this._isDirty = false;
    this._isClosed = false;
    this._setText(text);
    const self = this;
    // The object extensions see (VS Code's TextDocument shape).
    this.api = Object.freeze({
      get uri() {
        return self._uri;
      },
      get fileName() {
        return self._uri.scheme === "file" ? self._uri.fsPath : self._uri.path;
      },
      get isUntitled() {
        return self._uri.scheme === "untitled";
      },
      get languageId() {
        return self._languageId;
      },
      get version() {
        return self._version;
      },
      get isDirty() {
        return self._isDirty;
      },
      get isClosed() {
        return self._isClosed;
      },
      get eol() {
        return self._eol === "\r\n" ? T.EndOfLine.CRLF : T.EndOfLine.LF;
      },
      get lineCount() {
        return self._lines.length;
      },
      get encoding() {
        return "utf8";
      },
      get notebook() {
        return undefined;
      },
      save: () => rpc.request("saveDocument", { key: self.key }),
      getText: (range) => self.getText(range),
      lineAt: (x) => self.lineAt(typeof x === "number" ? x : x.line),
      offsetAt: (p) => self.offsetAt(p),
      positionAt: (o) => self.positionAt(o),
      validateRange: (r) => self.validateRange(r),
      validatePosition: (p) => self.validatePosition(p),
      getWordRangeAtPosition: (p, re) => self.getWordRangeAtPosition(p, re),
    });
  }

  _setText(text) {
    this._text = text;
    this._lines = text.split(/\r\n|\r|\n/);
    this._offsets = null;
  }

  _lineOffsets() {
    if (!this._offsets) {
      this._offsets = [];
      const re = /\r\n|\r|\n/g;
      let pos = 0;
      this._offsets.push(0);
      let m;
      while ((m = re.exec(this._text))) {
        pos = m.index + m[0].length;
        this._offsets.push(pos);
      }
    }
    return this._offsets;
  }

  getText(range) {
    if (!range) return this._text;
    const r = this.validateRange(range);
    return this._text.slice(this.offsetAt(r.start), this.offsetAt(r.end));
  }

  lineAt(line) {
    if (line < 0 || line >= this._lines.length) throw new Error("Illegal value for `line`");
    const offs = this._lineOffsets();
    const eolLen = line + 1 < offs.length ? offs[line + 1] - offs[line] - this._lines[line].length : 0;
    return new LineInfo(line, this._lines[line], eolLen);
  }

  offsetAt(pos) {
    const p = this.validatePosition(pos);
    return this._lineOffsets()[p.line] + p.character;
  }

  positionAt(offset) {
    offset = Math.max(0, Math.min(Math.floor(offset), this._text.length));
    const offs = this._lineOffsets();
    let lo = 0;
    let hi = offs.length - 1;
    while (lo < hi) {
      const mid = (lo + hi + 1) >> 1;
      if (offs[mid] <= offset) lo = mid;
      else hi = mid - 1;
    }
    return new T.Position(lo, Math.min(offset - offs[lo], this._lines[lo].length));
  }

  validatePosition(p) {
    let line = Math.max(0, Math.min(p.line, this._lines.length - 1));
    let character = p.line > line ? this._lines[line].length : Math.max(0, Math.min(p.character, this._lines[line].length));
    if (p.line < 0) character = 0;
    return new T.Position(line, character);
  }

  validateRange(r) {
    return new T.Range(this.validatePosition(r.start), this.validatePosition(r.end));
  }

  getWordRangeAtPosition(pos, regex) {
    const p = this.validatePosition(pos);
    const text = this._lines[p.line];
    const re = new RegExp((regex || DEFAULT_WORD).source, ((regex || DEFAULT_WORD).flags.replace("g", "") || "") + "g");
    let m;
    while ((m = re.exec(text))) {
      if (m.index <= p.character && m.index + m[0].length >= p.character && m[0].length) return new T.Range(p.line, m.index, p.line, m.index + m[0].length);
      if (!m[0].length) re.lastIndex++;
    }
    return undefined;
  }

  /** Apply UI content changes ({ range: [l1,c1,l2,c2] 0-based, text }), in order. */
  applyChanges(changes) {
    const out = [];
    for (const c of changes) {
      const range = new T.Range(c.range[0], c.range[1], c.range[2], c.range[3]);
      const start = this.offsetAt(range.start);
      const end = this.offsetAt(range.end);
      this._setText(this._text.slice(0, start) + c.text + this._text.slice(end));
      out.push({ range, rangeOffset: start, rangeLength: end - start, text: c.text });
    }
    return out;
  }
}

// ------------------------------------------------------------------ shared state

const state = {
  /** id (lower-case) -> extension entry */
  extensions: new Map(),
  /** command id -> { fn, thisArg, ext } */
  commands: new Map(),
  /** document key (lower-case on Windows) -> Document */
  documents: new Map(),
  /** [{ key, selections: [[al,ac,l,c]], visibleRanges: [[l1,c1,l2,c2]], viewColumn }] */
  editors: [],
  activeKey: null,
  workspaceFolders: [],
  /** Flat user settings, e.g. { "claudeCode.useTerminal": true } */
  config: {},
  /** Flat workspace settings (.code-workspace "settings" or .vscode/settings.json); override `config`. */
  workspaceConfig: {},
  /** Key of the open .code-workspace file, if any. */
  workspaceFile: null,
  /** Flat defaults from extension manifests + Taara's editor settings */
  configDefaults: {},
  /** Diagnostics reported by Taara (clangd, build): key -> [{ range, message, severity, source, code }] */
  uiDiagnostics: new Map(),
  env: {},
  storage: "",
  focused: true,
  colorThemeKind: 2,
};

const docKey = (key) => (process.platform === "win32" ? key.toLowerCase() : key);

const emitters = {
  openDoc: new T.EventEmitter(),
  closeDoc: new T.EventEmitter(),
  changeDoc: new T.EventEmitter(),
  saveDoc: new T.EventEmitter(),
  willSaveDoc: new T.EventEmitter(),
  activeEditor: new T.EventEmitter(),
  visibleEditors: new T.EventEmitter(),
  selection: new T.EventEmitter(),
  visibleRanges: new T.EventEmitter(),
  config: new T.EventEmitter(),
  folders: new T.EventEmitter(),
  diagnostics: new T.EventEmitter(),
  windowState: new T.EventEmitter(),
  colorTheme: new T.EventEmitter(),
  tabs: new T.EventEmitter(),
  tabGroups: new T.EventEmitter(),
  extensionsChanged: new T.EventEmitter(),
};

function getDocument(key) {
  return state.documents.get(docKey(key));
}

// ------------------------------------------------------------------ editors

const editorCache = new Map();

/** The TextEditor object for an editor state entry (stable identity per document). */
function editorFor(entry) {
  if (!entry) return undefined;
  const doc = getDocument(entry.key);
  if (!doc) return undefined;
  const k = docKey(entry.key);
  let ed = editorCache.get(k);
  if (!ed || ed._doc !== doc) {
    ed = makeEditor(doc);
    editorCache.set(k, ed);
  }
  ed._entry = entry;
  return ed;
}

const toSel = (s) => new T.Selection(s[0], s[1], s[2], s[3]);
const fromRange = (r) => [r.start.line, r.start.character, r.end.line, r.end.character];

function makeEditor(doc) {
  const ed = {
    _doc: doc,
    _entry: null,
    get document() {
      return doc.api;
    },
    get selections() {
      return (ed._entry?.selections ?? [[0, 0, 0, 0]]).map(toSel);
    },
    set selections(v) {
      const sels = v.map((s) => [s.anchor.line, s.anchor.character, s.active.line, s.active.character]);
      if (ed._entry) ed._entry.selections = sels;
      rpc.notify("editor.select", { key: doc.key, selections: sels });
    },
    get selection() {
      return ed.selections[0];
    },
    set selection(s) {
      ed.selections = [s];
    },
    get visibleRanges() {
      return (ed._entry?.visibleRanges ?? []).map((r) => new T.Range(r[0], r[1], r[2], r[3]));
    },
    get viewColumn() {
      return ed._entry?.viewColumn ?? 1;
    },
    options: { tabSize: 4, insertSpaces: true, cursorStyle: 1, lineNumbers: 1 },
    async edit(callback, options) {
      const edits = [];
      const builder = {
        replace: (loc, text) => edits.push({ range: fromRange(T.Range.isRange(loc) ? loc : new T.Range(loc, loc)), text }),
        insert: (pos, text) => edits.push({ range: [pos.line, pos.character, pos.line, pos.character], text }),
        delete: (range) => edits.push({ range: fromRange(range), text: "" }),
        setEndOfLine: (eol) => edits.push({ eol: eol === T.EndOfLine.CRLF ? "\r\n" : "\n" }),
      };
      callback(builder);
      return !!(await rpc.request("editor.edit", { key: doc.key, edits, undoStopBefore: options?.undoStopBefore !== false, undoStopAfter: options?.undoStopAfter !== false }));
    },
    async insertSnippet(snippet, location) {
      const value = typeof snippet === "string" ? snippet : snippet.value;
      const ranges = !location ? undefined : Array.isArray(location) ? location : [location];
      return !!(await rpc.request("editor.insertSnippet", { key: doc.key, snippet: value, ranges: ranges?.map((l) => fromRange(T.Range.isRange(l) ? l : new T.Range(l, l))) }));
    },
    setDecorations(type, rangesOrOptions) {
      const ranges = (rangesOrOptions || []).map((x) => {
        const r = T.Range.isRange(x) ? x : x.range;
        return { range: fromRange(r), hoverMessage: x.hoverMessage ? String(x.hoverMessage.value ?? x.hoverMessage) : undefined, renderOptions: x.renderOptions };
      });
      rpc.notify("editor.decorations", { key: doc.key, type: type.key, ranges });
    },
    revealRange(range, revealType) {
      rpc.notify("editor.reveal", { key: doc.key, range: fromRange(range), type: revealType ?? 0 });
    },
    show(column) {
      rpc.request("showTextDocument", { key: doc.key, viewColumn: column }).catch(() => {});
    },
    hide() {},
  };
  return ed;
}

function activeEditor() {
  if (!state.activeKey) return undefined;
  return editorFor(state.editors.find((e) => sameKey(e.key, state.activeKey)));
}

function visibleEditors() {
  return state.editors.map(editorFor).filter(Boolean);
}

module.exports = {
  rpc,
  state,
  emitters,
  Document,
  docKey,
  getDocument,
  uriFromKey,
  keyFromUri,
  sameKey,
  editorFor,
  activeEditor,
  visibleEditors,
  fromRange,
  errorText,
};
