// Value types of the `vscode` API (Uri, Position, Range, EventEmitter, ...),
// implemented to behave like VS Code's own for what extensions rely on.
"use strict";

const isWindows = process.platform === "win32";

// ------------------------------------------------------------------ Disposable / events

class Disposable {
  static from(...items) {
    return new Disposable(() => {
      for (const d of items) d?.dispose?.();
    });
  }
  constructor(fn) {
    this._fn = fn;
  }
  dispose() {
    const fn = this._fn;
    this._fn = undefined;
    if (typeof fn === "function") fn();
  }
}

class EventEmitter {
  constructor() {
    this._listeners = [];
    this._disposed = false;
    this.event = (listener, thisArgs, disposables) => {
      const entry = { listener, thisArgs };
      this._listeners.push(entry);
      const d = new Disposable(() => {
        const i = this._listeners.indexOf(entry);
        if (i >= 0) this._listeners.splice(i, 1);
      });
      if (Array.isArray(disposables)) disposables.push(d);
      return d;
    };
  }
  fire(data) {
    for (const { listener, thisArgs } of [...this._listeners]) {
      try {
        listener.call(thisArgs, data);
      } catch (e) {
        console.error("[exthost] event listener failed:", e);
      }
    }
  }
  dispose() {
    this._listeners = [];
    this._disposed = true;
  }
}

/** An event that never fires. */
const noneEvent = (_l, _t, disposables) => {
  const d = new Disposable(() => {});
  if (Array.isArray(disposables)) disposables.push(d);
  return d;
};

class CancellationError extends Error {
  constructor() {
    super("Canceled");
    this.name = "Canceled";
  }
}

class CancellationTokenSource {
  constructor() {
    this._emitter = new EventEmitter();
    this.token = { isCancellationRequested: false, onCancellationRequested: this._emitter.event };
  }
  cancel() {
    if (!this.token.isCancellationRequested) {
      this.token.isCancellationRequested = true;
      this._emitter.fire();
    }
  }
  dispose() {
    this._emitter.dispose();
  }
}

const CancellationToken = { None: Object.freeze({ isCancellationRequested: false, onCancellationRequested: noneEvent }) };

// ------------------------------------------------------------------ Uri

const URI_REGEX = /^(([^:/?#]+?):)?(\/\/([^/?#]*))?([^?#]*)(\?([^#]*))?(#(.*))?/;

function decode(s) {
  try {
    return decodeURIComponent(s);
  } catch {
    return s;
  }
}

/** Percent-encode like VS Code's Uri.toString(): keep unreserved chars and, for paths, '/'. */
function encodeComponent(s, isPath) {
  let out = "";
  for (const ch of s) {
    if (/[A-Za-z0-9\-._~]/.test(ch) || (isPath && ch === "/")) out += ch;
    else out += encodeURIComponent(ch).replace(/[!'()*]/g, (c) => "%" + c.charCodeAt(0).toString(16).toUpperCase());
  }
  return out;
}

class Uri {
  constructor(scheme, authority, path, query, fragment) {
    this.scheme = scheme || "file";
    this.authority = authority || "";
    this.path = path || "";
    this.query = query || "";
    this.fragment = fragment || "";
    if (this.path && this.path[0] !== "/" && (this.authority || this.scheme === "file")) this.path = "/" + this.path;
  }

  static isUri(thing) {
    return thing instanceof Uri || (!!thing && typeof thing.scheme === "string" && typeof thing.path === "string" && typeof thing.with === "function");
  }

  static parse(value, _strict) {
    const m = URI_REGEX.exec(String(value));
    if (!m) return new Uri("file", "", "", "", "");
    return new Uri(m[2] || "file", decode(m[4] || ""), decode(m[5] || ""), decode(m[7] || ""), decode(m[9] || ""));
  }

  static file(fsPath) {
    let p = String(fsPath);
    let authority = "";
    if (isWindows) p = p.replace(/\\/g, "/");
    if (p.startsWith("//")) {
      // UNC: //server/share/path
      const i = p.indexOf("/", 2);
      authority = i < 0 ? p.slice(2) : p.slice(2, i);
      p = i < 0 ? "/" : p.slice(i);
    }
    if (/^[a-zA-Z]:/.test(p)) p = "/" + p;
    return new Uri("file", authority, p, "", "");
  }

  static from(c) {
    return new Uri(c.scheme, c.authority, c.path, c.query, c.fragment);
  }

  static joinPath(base, ...segments) {
    if (!base.path) throw new Error("[UriError]: cannot call joinPath on URI without path");
    const parts = [base.path, ...segments].join("/").split("/");
    const out = [];
    for (const part of parts) {
      if (part === "" || part === ".") continue;
      if (part === "..") out.pop();
      else out.push(part);
    }
    return base.with({ path: "/" + out.join("/") });
  }

  static revive(data) {
    if (!data) return data;
    if (data instanceof Uri) return data;
    return new Uri(data.scheme, data.authority, data.path, data.query, data.fragment);
  }

  get fsPath() {
    let value;
    if (this.authority && this.path.length > 1 && this.scheme === "file") value = `//${this.authority}${this.path}`;
    else if (/^\/[a-zA-Z]:/.test(this.path)) value = this.path[1].toLowerCase() + this.path.slice(2);
    else value = this.path;
    return isWindows ? value.replace(/\//g, "\\") : value;
  }

  with(change) {
    if (!change) return this;
    const { scheme = this.scheme, authority = this.authority, path = this.path, query = this.query, fragment = this.fragment } = change;
    const n = (v) => (v === null ? "" : v);
    if (scheme === this.scheme && authority === this.authority && path === this.path && query === this.query && fragment === this.fragment) return this;
    return new Uri(n(scheme), n(authority), n(path), n(query), n(fragment));
  }

  toString(skipEncoding = false) {
    const enc = skipEncoding ? (s) => s : encodeComponent;
    let out = `${this.scheme}:`;
    if (this.authority || this.scheme === "file") out += "//";
    if (this.authority) out += enc(this.authority.toLowerCase(), false);
    if (this.path) {
      let p = this.path;
      // Drive letters are lower-cased; their ':' is encoded (file:///c%3A/x).
      const m = /^\/([a-zA-Z]):(.*)$/.exec(p);
      if (m) p = `/${m[1].toLowerCase()}:${m[2]}`;
      out += skipEncoding ? p : enc(p, true);
    }
    if (this.query) out += "?" + enc(this.query, false);
    if (this.fragment) out += "#" + enc(this.fragment, false);
    return out;
  }

  toJSON() {
    return { $mid: 1, scheme: this.scheme, authority: this.authority, path: this.path, query: this.query, fragment: this.fragment, fsPath: this.fsPath, external: this.toString() };
  }
}

// ------------------------------------------------------------------ positions

class Position {
  constructor(line, character) {
    if (line < 0 || character < 0) throw new Error("Illegal argument: line/character must be non-negative");
    this.line = line;
    this.character = character;
  }
  static isPosition(o) {
    return o instanceof Position || (!!o && typeof o.line === "number" && typeof o.character === "number");
  }
  isBefore(o) {
    return this.line < o.line || (this.line === o.line && this.character < o.character);
  }
  isBeforeOrEqual(o) {
    return this.isBefore(o) || this.isEqual(o);
  }
  isAfter(o) {
    return !this.isBeforeOrEqual(o);
  }
  isAfterOrEqual(o) {
    return !this.isBefore(o);
  }
  isEqual(o) {
    return this.line === o.line && this.character === o.character;
  }
  compareTo(o) {
    return this.isBefore(o) ? -1 : this.isEqual(o) ? 0 : 1;
  }
  translate(a, b) {
    if (typeof a === "object" && a) return new Position(this.line + (a.lineDelta || 0), this.character + (a.characterDelta || 0));
    return new Position(this.line + (a || 0), this.character + (b || 0));
  }
  with(a, b) {
    if (typeof a === "object" && a) return new Position(a.line ?? this.line, a.character ?? this.character);
    return new Position(a ?? this.line, b ?? this.character);
  }
  toJSON() {
    return { line: this.line, character: this.character };
  }
}

class Range {
  constructor(a, b, c, d) {
    let start, end;
    if (typeof a === "number") {
      start = new Position(a, b);
      end = new Position(c, d);
    } else {
      start = new Position(a.line, a.character);
      end = new Position(b.line, b.character);
    }
    if (end.isBefore(start)) [start, end] = [end, start];
    this.start = start;
    this.end = end;
  }
  static isRange(o) {
    return o instanceof Range || (!!o && Position.isPosition(o.start) && Position.isPosition(o.end));
  }
  get isEmpty() {
    return this.start.isEqual(this.end);
  }
  get isSingleLine() {
    return this.start.line === this.end.line;
  }
  contains(x) {
    if (Range.isRange(x)) return this.contains(x.start) && this.contains(x.end);
    return x.isAfterOrEqual ? x.isAfterOrEqual(this.start) && x.isBeforeOrEqual(this.end) : new Position(x.line, x.character).isAfterOrEqual(this.start) && new Position(x.line, x.character).isBeforeOrEqual(this.end);
  }
  isEqual(o) {
    return this.start.isEqual(o.start) && this.end.isEqual(o.end);
  }
  intersection(o) {
    const start = this.start.isAfter(o.start) ? this.start : o.start;
    const end = this.end.isBefore(o.end) ? this.end : o.end;
    return start.isAfter(end) ? undefined : new Range(start, end);
  }
  union(o) {
    return new Range(this.start.isBefore(o.start) ? this.start : o.start, this.end.isAfter(o.end) ? this.end : o.end);
  }
  with(a, b) {
    if (a && !Position.isPosition(a)) return new Range(a.start ?? this.start, a.end ?? this.end);
    return new Range(a ?? this.start, b ?? this.end);
  }
  toJSON() {
    return [this.start.toJSON(), this.end.toJSON()];
  }
}

class Selection extends Range {
  constructor(a, b, c, d) {
    let anchor, active;
    if (typeof a === "number") {
      anchor = new Position(a, b);
      active = new Position(c, d);
    } else {
      anchor = a;
      active = b;
    }
    super(anchor, active);
    this.anchor = new Position(anchor.line, anchor.character);
    this.active = new Position(active.line, active.character);
  }
  static isSelection(o) {
    return o instanceof Selection || (Range.isRange(o) && Position.isPosition(o.anchor) && Position.isPosition(o.active));
  }
  get isReversed() {
    return this.anchor.isAfter(this.active);
  }
}

// ------------------------------------------------------------------ edits

class TextEdit {
  static replace(range, newText) {
    return new TextEdit(range, newText);
  }
  static insert(position, newText) {
    return new TextEdit(new Range(position, position), newText);
  }
  static delete(range) {
    return new TextEdit(range, "");
  }
  static setEndOfLine(eol) {
    const e = new TextEdit(new Range(0, 0, 0, 0), "");
    e.newEol = eol;
    return e;
  }
  constructor(range, newText) {
    this.range = range;
    this.newText = newText;
  }
}

class WorkspaceEdit {
  constructor() {
    this._edits = []; // { kind: "text", uri, edit } | { kind: "create"|"delete"|"rename", ... }
  }
  replace(uri, range, newText) {
    this._edits.push({ kind: "text", uri, edit: new TextEdit(range, newText) });
  }
  insert(uri, position, newText) {
    this.replace(uri, new Range(position, position), newText);
  }
  delete(uri, range) {
    this.replace(uri, range, "");
  }
  has(uri) {
    return this._edits.some((e) => e.uri?.toString() === uri.toString());
  }
  set(uri, edits) {
    this._edits = this._edits.filter((e) => !(e.kind === "text" && e.uri.toString() === uri.toString()));
    for (const e of edits || []) {
      const edit = Array.isArray(e) ? e[0] : e;
      if (edit && edit.range) this._edits.push({ kind: "text", uri, edit });
    }
  }
  get(uri) {
    return this._edits.filter((e) => e.kind === "text" && e.uri.toString() === uri.toString()).map((e) => e.edit);
  }
  createFile(uri, options) {
    this._edits.push({ kind: "create", uri, options: options || {} });
  }
  deleteFile(uri, options) {
    this._edits.push({ kind: "delete", uri, options: options || {} });
  }
  renameFile(oldUri, newUri, options) {
    this._edits.push({ kind: "rename", uri: oldUri, newUri, options: options || {} });
  }
  entries() {
    const map = new Map();
    for (const e of this._edits) {
      if (e.kind !== "text") continue;
      const k = e.uri.toString();
      if (!map.has(k)) map.set(k, [e.uri, []]);
      map.get(k)[1].push(e.edit);
    }
    return [...map.values()];
  }
  get size() {
    return new Set(this._edits.map((e) => e.uri.toString())).size;
  }
}

class SnippetString {
  constructor(value) {
    this.value = value || "";
  }
  appendText(s) {
    this.value += s.replace(/[$}\\]/g, "\\$&");
    return this;
  }
  appendTabstop(n) {
    this.value += "$" + (n ?? 0);
    return this;
  }
  appendPlaceholder(v, n) {
    this.value += "${" + (n ?? 1) + ":" + (typeof v === "string" ? v : "") + "}";
    return this;
  }
  appendVariable(name, def) {
    this.value += "${" + name + (def ? ":" + def : "") + "}";
    return this;
  }
}

class MarkdownString {
  constructor(value, supportThemeIcons) {
    this.value = value || "";
    this.supportThemeIcons = !!supportThemeIcons;
    this.isTrusted = false;
    this.supportHtml = false;
  }
  appendText(s) {
    this.value += s.replace(/[\\`*_{}[\]()#+\-.!]/g, "\\$&");
    return this;
  }
  appendMarkdown(s) {
    this.value += s;
    return this;
  }
  appendCodeblock(code, lang) {
    this.value += "\n```" + (lang || "") + "\n" + code + "\n```\n";
    return this;
  }
}

// ------------------------------------------------------------------ misc classes

class ThemeColor {
  constructor(id) {
    this.id = id;
  }
}
class ThemeIcon {
  constructor(id, color) {
    this.id = id;
    this.color = color;
  }
}
ThemeIcon.File = new ThemeIcon("file");
ThemeIcon.Folder = new ThemeIcon("folder");

class Location {
  constructor(uri, rangeOrPosition) {
    this.uri = uri;
    this.range = Position.isPosition(rangeOrPosition) ? new Range(rangeOrPosition, rangeOrPosition) : rangeOrPosition;
  }
}

class Diagnostic {
  constructor(range, message, severity) {
    this.range = range;
    this.message = message;
    this.severity = severity ?? 0;
  }
}

class DiagnosticRelatedInformation {
  constructor(location, message) {
    this.location = location;
    this.message = message;
  }
}

class CodeActionKind {
  constructor(value) {
    this.value = value;
  }
  append(part) {
    return new CodeActionKind(this.value ? `${this.value}.${part}` : part);
  }
  intersects(o) {
    return this.contains(o) || o.contains(this);
  }
  contains(o) {
    return this.value === o.value || o.value.startsWith(this.value + ".");
  }
}
CodeActionKind.Empty = new CodeActionKind("");
CodeActionKind.QuickFix = new CodeActionKind("quickfix");
CodeActionKind.Refactor = new CodeActionKind("refactor");
CodeActionKind.RefactorExtract = new CodeActionKind("refactor.extract");
CodeActionKind.RefactorInline = new CodeActionKind("refactor.inline");
CodeActionKind.RefactorRewrite = new CodeActionKind("refactor.rewrite");
CodeActionKind.Source = new CodeActionKind("source");
CodeActionKind.SourceOrganizeImports = new CodeActionKind("source.organizeImports");
CodeActionKind.SourceFixAll = new CodeActionKind("source.fixAll");
CodeActionKind.Notebook = new CodeActionKind("notebook");

class CodeAction {
  constructor(title, kind) {
    this.title = title;
    this.kind = kind;
  }
}

class CompletionItem {
  constructor(label, kind) {
    this.label = label;
    this.kind = kind;
  }
}
class CompletionList {
  constructor(items, isIncomplete) {
    this.items = items || [];
    this.isIncomplete = !!isIncomplete;
  }
}
class Hover {
  constructor(contents, range) {
    this.contents = Array.isArray(contents) ? contents : [contents];
    this.range = range;
  }
}

class RelativePattern {
  constructor(base, pattern) {
    this.baseUri = typeof base === "string" ? Uri.file(base) : base.uri ? base.uri : base;
    this.base = this.baseUri.fsPath;
    this.pattern = pattern;
  }
}

class FileSystemError extends Error {
  static FileNotFound(m) {
    return new FileSystemError(m, "FileNotFound");
  }
  static FileExists(m) {
    return new FileSystemError(m, "FileExists");
  }
  static FileNotADirectory(m) {
    return new FileSystemError(m, "FileNotADirectory");
  }
  static FileIsADirectory(m) {
    return new FileSystemError(m, "FileIsADirectory");
  }
  static NoPermissions(m) {
    return new FileSystemError(m, "NoPermissions");
  }
  static Unavailable(m) {
    return new FileSystemError(m, "Unavailable");
  }
  constructor(messageOrUri, code) {
    super(Uri.isUri(messageOrUri) ? messageOrUri.toString(true) : messageOrUri || code || "Unknown");
    this.code = code || "Unknown";
    this.name = `${this.code} (FileSystemError)`;
  }
}

class TreeItem {
  constructor(labelOrUri, collapsibleState) {
    if (Uri.isUri(labelOrUri)) this.resourceUri = labelOrUri;
    else this.label = labelOrUri;
    this.collapsibleState = collapsibleState ?? 0;
  }
}

class TabInputText {
  constructor(uri) {
    this.uri = uri;
  }
}
class TabInputTextDiff {
  constructor(original, modified) {
    this.original = original;
    this.modified = modified;
  }
}
class TabInputCustom {
  constructor(uri, viewType) {
    this.uri = uri;
    this.viewType = viewType;
  }
}
class TabInputWebview {
  constructor(viewType) {
    this.viewType = viewType;
  }
}
class TabInputNotebook {
  constructor(uri, notebookType) {
    this.uri = uri;
    this.notebookType = notebookType;
  }
}
class TabInputNotebookDiff {
  constructor(original, modified, notebookType) {
    this.original = original;
    this.modified = modified;
    this.notebookType = notebookType;
  }
}
class TabInputTerminal {}

class NotebookRange {
  constructor(start, end) {
    this.start = start;
    this.end = end;
  }
  get isEmpty() {
    return this.start === this.end;
  }
}
class NotebookCellData {
  constructor(kind, value, languageId) {
    this.kind = kind;
    this.value = value;
    this.languageId = languageId;
  }
}
class NotebookCellOutputItem {
  static text(value, mime) {
    return new NotebookCellOutputItem(Buffer.from(String(value)), mime || "text/plain");
  }
  static error(err) {
    return NotebookCellOutputItem.text(JSON.stringify({ name: err?.name, message: err?.message, stack: err?.stack }), "application/vnd.code.notebook.error");
  }
  static json(v, mime) {
    return NotebookCellOutputItem.text(JSON.stringify(v), mime || "application/json");
  }
  constructor(data, mime) {
    this.data = data;
    this.mime = mime;
  }
}
class NotebookEdit {
  static insertCells(index, cells) {
    return new NotebookEdit(new NotebookRange(index, index), cells);
  }
  static deleteCells(range) {
    return new NotebookEdit(range, []);
  }
  static replaceCells(range, cells) {
    return new NotebookEdit(range, cells);
  }
  constructor(range, newCells) {
    this.range = range;
    this.newCells = newCells;
  }
}

class TerminalLink {
  constructor(startIndex, length, tooltip) {
    this.startIndex = startIndex;
    this.length = length;
    this.tooltip = tooltip;
  }
}

// Language model / chat value types: Taara has no chat UI, but extensions build
// these objects for their tools and participants (e.g. at activation).
class LanguageModelTextPart {
  constructor(value) {
    this.value = value;
  }
}
class LanguageModelDataPart {
  constructor(data, mimeType) {
    this.data = data;
    this.mimeType = mimeType;
  }
  static json(value, mime = "text/x-json") {
    return new LanguageModelDataPart(Buffer.from(JSON.stringify(value)), mime);
  }
  static text(value, mime = "text/plain") {
    return new LanguageModelDataPart(Buffer.from(String(value)), mime);
  }
  static image(data, mime) {
    return new LanguageModelDataPart(data, mime);
  }
}
class LanguageModelPromptTsxPart {
  constructor(value) {
    this.value = value;
  }
}
class LanguageModelToolCallPart {
  constructor(callId, name, input) {
    this.callId = callId;
    this.name = name;
    this.input = input;
  }
}
class LanguageModelToolResultPart {
  constructor(callId, content) {
    this.callId = callId;
    this.content = content;
  }
}
class LanguageModelToolResult {
  constructor(content) {
    this.content = content;
  }
}
class LanguageModelChatMessage {
  constructor(role, content, name) {
    this.role = role;
    this.content = typeof content === "string" ? [new LanguageModelTextPart(content)] : content ?? [];
    this.name = name;
  }
  static User(content, name) {
    return new LanguageModelChatMessage(1, content, name);
  }
  static Assistant(content, name) {
    return new LanguageModelChatMessage(2, content, name);
  }
}
class LanguageModelError extends Error {
  static NotFound(m) {
    return Object.assign(new LanguageModelError(m), { code: "NotFound" });
  }
  static NoPermissions(m) {
    return Object.assign(new LanguageModelError(m), { code: "NoPermissions" });
  }
  static Blocked(m) {
    return Object.assign(new LanguageModelError(m), { code: "Blocked" });
  }
}
class ChatResponseMarkdownPart {
  constructor(value) {
    this.value = typeof value === "string" ? new MarkdownString(value) : value;
  }
}
class ChatResponseProgressPart {
  constructor(value) {
    this.value = value;
  }
}
class ChatResponseReferencePart {
  constructor(value, iconPath) {
    this.value = value;
    this.iconPath = iconPath;
  }
}
class ChatResponseFileTreePart {
  constructor(value, baseUri) {
    this.value = value;
    this.baseUri = baseUri;
  }
}
class ChatResponseAnchorPart {
  constructor(value, title) {
    this.value = value;
    this.title = title;
  }
}
class ChatResponseCommandButtonPart {
  constructor(value) {
    this.value = value;
  }
}

// ------------------------------------------------------------------ enums

const enums = {
  ViewColumn: { Active: -1, Beside: -2, One: 1, Two: 2, Three: 3, Four: 4, Five: 5, Six: 6, Seven: 7, Eight: 8, Nine: 9 },
  StatusBarAlignment: { Left: 1, Right: 2 },
  DiagnosticSeverity: { Error: 0, Warning: 1, Information: 2, Hint: 3 },
  DiagnosticTag: { Unnecessary: 1, Deprecated: 2 },
  ConfigurationTarget: { Global: 1, Workspace: 2, WorkspaceFolder: 3 },
  EndOfLine: { LF: 1, CRLF: 2 },
  ExtensionMode: { Production: 1, Development: 2, Test: 3 },
  ExtensionKind: { UI: 1, Workspace: 2 },
  UIKind: { Desktop: 1, Web: 2 },
  ProgressLocation: { SourceControl: 1, Window: 10, Notification: 15 },
  TextEditorRevealType: { Default: 0, InCenter: 1, InCenterIfOutsideViewport: 2, AtTop: 3 },
  TextEditorSelectionChangeKind: { Keyboard: 1, Mouse: 2, Command: 3 },
  TextEditorCursorStyle: { Line: 1, Block: 2, Underline: 3, LineThin: 4, BlockOutline: 5, UnderlineThin: 6 },
  TextEditorLineNumbersStyle: { Off: 0, On: 1, Relative: 2, Interval: 3 },
  TextDocumentChangeReason: { Undo: 1, Redo: 2 },
  TextDocumentSaveReason: { Manual: 1, AfterDelay: 2, FocusOut: 3 },
  OverviewRulerLane: { Left: 1, Center: 2, Right: 4, Full: 7 },
  DecorationRangeBehavior: { OpenOpen: 0, ClosedClosed: 1, OpenClosed: 2, ClosedOpen: 3 },
  FileType: { Unknown: 0, File: 1, Directory: 2, SymbolicLink: 64 },
  FilePermission: { Readonly: 1 },
  FileChangeType: { Changed: 1, Created: 2, Deleted: 3 },
  QuickPickItemKind: { Separator: -1, Default: 0 },
  CompletionItemKind: { Text: 0, Method: 1, Function: 2, Constructor: 3, Field: 4, Variable: 5, Class: 6, Interface: 7, Module: 8, Property: 9, Unit: 10, Value: 11, Enum: 12, Keyword: 13, Snippet: 14, Color: 15, File: 16, Reference: 17, Folder: 18, EnumMember: 19, Constant: 20, Struct: 21, Event: 22, Operator: 23, TypeParameter: 24, User: 25, Issue: 26 },
  CompletionTriggerKind: { Invoke: 0, TriggerCharacter: 1, TriggerForIncompleteCompletions: 2 },
  CodeActionTriggerKind: { Invoke: 1, Automatic: 2 },
  SymbolKind: { File: 0, Module: 1, Namespace: 2, Package: 3, Class: 4, Method: 5, Property: 6, Field: 7, Constructor: 8, Enum: 9, Interface: 10, Function: 11, Variable: 12, Constant: 13, String: 14, Number: 15, Boolean: 16, Array: 17, Object: 18, Key: 19, Null: 20, EnumMember: 21, Struct: 22, Event: 23, Operator: 24, TypeParameter: 25 },
  TreeItemCollapsibleState: { None: 0, Collapsed: 1, Expanded: 2 },
  CommentThreadCollapsibleState: { Collapsed: 0, Expanded: 1 },
  CommentThreadState: { Unresolved: 0, Resolved: 1 },
  CommentMode: { Editing: 0, Preview: 1 },
  NotebookCellKind: { Markup: 1, Code: 2 },
  NotebookEditorRevealType: { Default: 0, InCenter: 1, InCenterIfOutsideViewport: 2, AtTop: 3 },
  ColorThemeKind: { Light: 1, Dark: 2, HighContrast: 3, HighContrastLight: 4 },
  LogLevel: { Off: 0, Trace: 1, Debug: 2, Info: 3, Warning: 4, Error: 5 },
  EnvironmentVariableMutatorType: { Replace: 1, Append: 2, Prepend: 3 },
  TerminalLocation: { Panel: 1, Editor: 2 },
  TerminalExitReason: { Unknown: 0, Shutdown: 1, Process: 2, User: 3, Extension: 4 },
  TerminalShellExecutionCommandLineConfidence: { Low: 0, Medium: 1, High: 2 },
  TerminalShellType: {},
  TaskRevealKind: { Always: 1, Silent: 2, Never: 3 },
  TaskPanelKind: { Shared: 1, Dedicated: 2, New: 3 },
  IndentAction: { None: 0, Indent: 1, IndentOutdent: 2, Outdent: 3 },
  InlineCompletionTriggerKind: { Invoke: 0, Automatic: 1 },
  SignatureHelpTriggerKind: { Invoke: 1, TriggerCharacter: 2, ContentChange: 3 },
  DocumentHighlightKind: { Text: 0, Read: 1, Write: 2 },
  ChatResultFeedbackKind: { Unhelpful: 0, Helpful: 1 },
  LanguageModelChatMessageRole: { User: 1, Assistant: 2 },
  SecretStorageChangeKind: {},
};

module.exports = {
  Disposable,
  EventEmitter,
  noneEvent,
  CancellationError,
  CancellationTokenSource,
  CancellationToken,
  Uri,
  Position,
  Range,
  Selection,
  TextEdit,
  WorkspaceEdit,
  SnippetString,
  MarkdownString,
  ThemeColor,
  ThemeIcon,
  Location,
  Diagnostic,
  DiagnosticRelatedInformation,
  CodeActionKind,
  CodeAction,
  CompletionItem,
  CompletionList,
  Hover,
  RelativePattern,
  FileSystemError,
  TreeItem,
  TabInputText,
  TabInputTextDiff,
  TabInputCustom,
  TabInputWebview,
  TabInputNotebook,
  TabInputNotebookDiff,
  TabInputTerminal,
  NotebookRange,
  NotebookCellData,
  NotebookCellOutputItem,
  NotebookEdit,
  TerminalLink,
  LanguageModelChatMessage,
  LanguageModelTextPart,
  LanguageModelDataPart,
  LanguageModelPromptTsxPart,
  LanguageModelToolCallPart,
  LanguageModelToolResultPart,
  LanguageModelToolResult,
  LanguageModelError,
  ChatResponseMarkdownPart,
  ChatResponseProgressPart,
  ChatResponseReferencePart,
  ChatResponseFileTreePart,
  ChatResponseAnchorPart,
  ChatResponseCommandButtonPart,
  ...enums,
};
