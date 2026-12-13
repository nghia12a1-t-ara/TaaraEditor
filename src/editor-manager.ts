// Documents, tabs and the editors: the main group's Monaco editor, and a second one
// for documents moved to the right group (split editor).
import { invoke } from "@tauri-apps/api/core";
import { message, save as saveDialog } from "@tauri-apps/plugin-dialog";
import { monaco, languageForPath, languageForFile, extensionForLanguage } from "./monaco-setup";
import { hasNoExtension } from "./language-detect";
import { api, basename, dirname, errorMessage, samePath } from "./api";
import { addRecentFile, saveSettings, settings } from "./settings";
import { editorPrefOptions, newFileEol } from "./preferences";
import type { EditorConfigProps } from "./editorconfig-core";
import { extractSymbols, type Sym } from "./symbols";
import { isRemote, remotePath } from "./remote";
import { fileIcon, onIconThemeChange } from "./file-icons";
import { h, icon } from "./ui/dom";
import { showMenu, type MenuItem } from "./ui/menu";

/** Monaco URI for a local path or an ssh://host/path remote path. */
export function uriFor(path: string): monaco.Uri {
  return isRemote(path) ? monaco.Uri.parse(path) : monaco.Uri.file(path);
}

export interface Doc {
  uri: monaco.Uri;
  path: string | null;
  title: string;
  model: monaco.editor.ITextModel;
  viewState: monaco.editor.ICodeEditorViewState | null;
  encoding: string;
  savedVersion: number;
  /** mtime:size of the file when it was last read / written by Taara. */
  diskStamp?: string;
  /** Editor group: 1 = main (left, default), 2 = right. */
  group?: 1 | 2;
  /** Hot exit backup of the unsaved content (hot-exit.ts): its id and the model version it holds. */
  backupId?: string;
  backupVersion?: number;
  /** The file was deleted on disk while open; the content is kept and the tab marked. */
  deleted?: boolean;
  /** Model version when the file was deleted, if the doc had no unsaved changes then. */
  cleanWhenDeleted?: number;
  /** Disk stamp of an outside change the user was told about while the doc had unsaved edits. */
  conflictStamp?: string;
  /** The encoding was chosen by the user (Reopen / Save with Encoding): reloads keep it. */
  encodingForced?: boolean;
  /** Pinned tab: kept at the start of its group, not closed by Close Others / All / to the Right. */
  pinned?: boolean;
  /** Properties from .editorconfig files (editorconfig.ts), if any apply. */
  editorConfig?: EditorConfigProps;
  /** Why the last automatic save failed (auto saves don't show dialogs). */
  autoSaveError?: string;
}

/** How a save was started: automatic saves skip formatting and never ask questions. */
export interface SaveOptions {
  auto?: boolean;
}

/** What hot exit stores for an unsaved document. */
export interface DocBackup {
  path: string | null;
  title: string;
  language: string;
  encoding: string;
  content: string;
}

/** Answer to "the file changed on disk since you opened it" when saving. */
export type SaveConflictAnswer = "overwrite" | "cancel";

/** A non-text tab in the editor area (extension webview panels). */
export interface ExtraTab {
  id: string;
  title: string;
  el: HTMLElement;
  /** Icon image URL (optional). */
  iconUrl?: string;
  /** The user asked to close the tab; the owner calls removeExtraTab(). */
  onClose: () => void;
  /** Ctrl+S while this tab is active. */
  onSave?: () => Promise<boolean> | boolean;
  /** Editor group: 1 = main (left), 2 = right. */
  group?: 1 | 2;
  onVisibility?: (visible: boolean) => void;
}

export interface RevealOptions {
  line?: number;
  column?: number;
  endColumn?: number;
  focus?: boolean;
  /** Don't show an error dialog when the file can't be read. */
  silent?: boolean;
}

type Listener = () => void;

class EditorManager {
  /** Editor of the main group. */
  mainEditor!: monaco.editor.IStandaloneCodeEditor;
  /** Editor of the right group (created on first use). */
  rightEditor: monaco.editor.IStandaloneCodeEditor | null = null;
  private rightHost: HTMLElement | null = null;
  docs: Doc[] = [];
  /** Document shown by the main / right group's editor. */
  mainDoc: Doc | null = null;
  rightDoc: Doc | null = null;
  private extraOptions: monaco.editor.IEditorOptions & monaco.editor.IGlobalEditorOptions = {};
  private editorCreated: ((ed: monaco.editor.IStandaloneCodeEditor) => void)[] = [];
  private draggingDoc: Doc | null = null;

  /** True when the right group currently shows a text document. */
  private get rightShowsDoc() {
    return !!this.rightDoc && !this.activeRight && !!this.rightEditor;
  }

  /** The editor of the group the user works in. */
  get editor(): monaco.editor.IStandaloneCodeEditor {
    return this.activeGroup === 2 && this.rightShowsDoc ? this.rightEditor! : this.mainEditor;
  }

  /** The active document (of the group the user works in). */
  get active(): Doc | null {
    return this.activeGroup === 2 && this.rightShowsDoc ? this.rightDoc : this.mainDoc;
  }
  extraTabs: ExtraTab[] = [];
  /** The extra tab shown instead of the text editor in the main group, if any. */
  activeExtra: ExtraTab | null = null;
  /** The active tab of the right group (only extra tabs live there). */
  activeRight: ExtraTab | null = null;
  /** Group the user last worked in. */
  activeGroup: 1 | 2 = 1;
  private mainBody!: HTMLElement;
  private rightGroup!: HTMLElement;
  private rightBody!: HTMLElement;
  private rightTabsEl!: HTMLElement;
  private layer!: HTMLElement;
  private groupSash!: HTMLElement;
  private dropEl!: HTMLElement;
  private groupsEl!: HTMLElement;
  private dragging: ExtraTab | null = null;
  private untitled = 0;
  private listeners: { active: Listener[]; content: Listener[]; cursor: Listener[]; docs: Listener[] } = {
    active: [],
    content: [],
    cursor: [],
    docs: [],
  };
  private tabsEl!: HTMLElement;
  private hostEl!: HTMLElement;
  private welcomeEl!: HTMLElement;
  private symbolCache = new WeakMap<monaco.editor.ITextModel, { version: number; lang: string; syms: Sym[] }>();

  init(host: HTMLElement, tabs: HTMLElement, welcome: HTMLElement) {
    this.hostEl = host;
    this.tabsEl = tabs;
    this.welcomeEl = welcome;
    const $ = (id: string) => document.getElementById(id)!;
    this.mainBody = $("group-main-body");
    this.rightGroup = $("group-right");
    this.rightBody = $("group-right-body");
    this.rightTabsEl = $("tabs-right");
    this.layer = $("extra-layer");
    this.groupSash = $("group-sash");
    this.dropEl = $("group-drop");
    this.groupsEl = $("editor-groups");
    this.initGroups();
    this.mainEditor = monaco.editor.create(host, this.editorOptions());
    this.wireEditor(this.mainEditor, 1);

    // Open other files from "Go to Definition" / peek results.
    monaco.editor.registerEditorOpener({
      openCodeEditor: (_source, resource, selectionOrPosition) => {
        const doc = this.docs.find((d) => d.uri.toString() === resource.toString());
        const path = doc?.path ?? (resource.scheme === "file" ? resource.fsPath : resource.scheme === "ssh" ? remotePath(resource.authority, resource.path) : null);
        if (!path) return false;
        const pos = selectionOrPosition as any;
        this.open(path, pos ? { line: pos.startLineNumber ?? pos.lineNumber, column: pos.startColumn ?? pos.column } : {});
        return true;
      },
    });
    this.updateVisibility();
    onIconThemeChange(() => this.renderTabs());
  }

  private editorOptions(): monaco.editor.IStandaloneEditorConstructionOptions {
    return {
      model: null,
      automaticLayout: true,
      renderControlCharacters: true,
      cursorSmoothCaretAnimation: "on",
      guides: { bracketPairs: "active", indentation: true },
      fixedOverflowWidgets: true,
      unicodeHighlight: { ambiguousCharacters: false },
      ...editorPrefOptions(),
      ...this.extraOptions,
    };
  }

  private wireEditor(ed: monaco.editor.IStandaloneCodeEditor, group: 1 | 2) {
    ed.onDidChangeModelContent(() => {
      this.renderTabs();
      this.emit("content");
    });
    ed.onDidChangeModelLanguage(() => this.emit("active"));
    ed.onDidChangeCursorPosition(() => this.emit("cursor"));
    ed.onDidChangeCursorSelection(() => this.emit("cursor"));
    // Clicking into a group's editor makes it the active group.
    ed.onDidFocusEditorText(() => {
      if (this.activeGroup === group) return;
      this.activeGroup = group;
      this.renderTabs();
      this.emit("active");
      this.emit("cursor");
    });
    this.editorCreated.forEach((cb) => cb(ed));
  }

  /** Run `cb` for every text editor, now and when the right group's editor is created. */
  onEachEditor(cb: (ed: monaco.editor.IStandaloneCodeEditor) => void) {
    this.editorCreated.push(cb);
    cb(this.mainEditor);
    if (this.rightEditor) cb(this.rightEditor);
  }

  private ensureRightEditor() {
    if (!this.rightEditor) {
      this.rightHost = h("div", { class: "right-editor-host" });
      this.rightBody.append(this.rightHost);
      this.rightEditor = monaco.editor.create(this.rightHost, this.editorOptions());
      this.wireEditor(this.rightEditor, 2);
    }
    return this.rightEditor;
  }

  private savedListeners: ((path: string) => void)[] = [];

  /** Called after a file was written to disk. */
  onSaved(l: (path: string) => void) {
    this.savedListeners.push(l);
  }

  on(event: keyof EditorManager["listeners"], l: Listener) {
    this.listeners[event].push(l);
  }

  private emit(event: keyof EditorManager["listeners"]) {
    this.listeners[event].forEach((l) => l());
  }

  isDirty(doc: Doc) {
    return doc.model.getAlternativeVersionId() !== doc.savedVersion;
  }

  get dirtyDocs() {
    return this.docs.filter((d) => this.isDirty(d));
  }

  findByPath(path: string) {
    return this.docs.find((d) => d.path && samePath(d.path, path));
  }

  /** Get (or create) a Monaco model for a file without opening a tab. */
  async ensureModel(path: string): Promise<monaco.editor.ITextModel> {
    const uri = uriFor(path);
    const existing = monaco.editor.getModel(uri);
    if (existing) return existing;
    const file = await api.readTextFile(path);
    return monaco.editor.createModel(file.content, languageForFile(path, file.content), uri);
  }

  async open(path: string, reveal: RevealOptions = {}): Promise<Doc | null> {
    let doc = this.findByPath(path);
    if (!doc) {
      let file;
      try {
        file = await api.readTextFile(path);
      } catch (e) {
        if (!reveal.silent) await message(`Cannot open ${path}\n\n${errorMessage(e)}`, { title: "Taara Editor", kind: "error" });
        return null;
      }
      // Another await may have opened it meanwhile.
      doc = this.findByPath(path);
      if (!doc) {
        const uri = uriFor(path);
        let model = monaco.editor.getModel(uri);
        if (model) model.setValue(file.content);
        else model = monaco.editor.createModel(file.content, languageForFile(path, file.content), uri);
        doc = {
          uri,
          path,
          title: basename(path),
          model,
          viewState: null,
          encoding: file.encoding,
          savedVersion: model.getAlternativeVersionId(),
          group: this.activeGroup === 2 && !this.activeRight ? 2 : 1,
        };
        this.docs.push(doc);
        this.emit("docs");
        this.updateStamp(doc);
        this.addRecent(path);
      }
    }
    this.activate(doc);
    if (reveal.line) {
      const line = reveal.line;
      const col = reveal.column ?? 1;
      const range = new monaco.Range(line, col, line, reveal.endColumn ?? col);
      this.editor.setSelection(range);
      this.editor.revealRangeInCenterIfOutsideViewport(range, monaco.editor.ScrollType.Immediate);
    }
    if (reveal.focus !== false) this.editor.focus();
    return doc;
  }

  newUntitled(language = "plaintext", opts: { title?: string; focus?: boolean } = {}) {
    // Keep the numbering of restored "Untitled-N" tabs unique.
    const restored = /^Untitled-(\d+)$/.exec(opts.title ?? "");
    if (restored) this.untitled = Math.max(this.untitled, Number(restored[1]));
    let title = opts.title;
    if (!title || this.docs.some((d) => !d.path && d.title === title)) title = `Untitled-${++this.untitled}`;
    const uri = monaco.Uri.from({ scheme: "untitled", path: title });
    monaco.editor.getModel(uri)?.dispose();
    const model = monaco.editor.createModel("", language, uri);
    model.setEOL(newFileEol() === "\r\n" ? monaco.editor.EndOfLineSequence.CRLF : monaco.editor.EndOfLineSequence.LF);
    const doc: Doc = { uri, path: null, title, model, viewState: null, encoding: "utf-8", savedVersion: model.getAlternativeVersionId(), group: this.activeGroup === 2 && !this.activeRight ? 2 : 1 };
    this.docs.push(doc);
    this.emit("docs");
    this.activate(doc);
    if (opts.focus !== false) this.editor.focus();
    return doc;
  }

  /**
   * Reopen unsaved content from a hot exit backup: over the file if it can still be read
   * (so undo goes back to the version on disk), or in a tab of its own.
   */
  async restoreBackup(b: DocBackup): Promise<Doc> {
    let doc: Doc | null = null;
    if (b.path) {
      doc = this.findByPath(b.path) ?? (await this.open(b.path, { focus: false, silent: true }));
      if (!doc) {
        // The file is gone (or the SSH host is unreachable): keep the content under its path.
        const uri = uriFor(b.path);
        monaco.editor.getModel(uri)?.dispose();
        const model = monaco.editor.createModel(b.content, languageForPath(b.path), uri);
        doc = { uri, path: b.path, title: basename(b.path), model, viewState: null, encoding: b.encoding, savedVersion: -1, deleted: !isRemote(b.path), group: 1 };
        this.docs.push(doc);
        this.emit("docs");
        this.activate(doc);
        return doc;
      }
    } else doc = this.newUntitled(b.language, { title: b.title, focus: false });
    const model = doc.model;
    if (model.getValue() !== b.content) {
      model.pushStackElement();
      model.pushEditOperations([], [{ range: model.getFullModelRange(), text: b.content }], () => null);
      model.pushStackElement();
    }
    doc.encoding = b.encoding;
    this.renderTabs();
    this.emit("content");
    return doc;
  }

  // ---------------------------------------------------------------- recent / closed editors

  private addRecent(path: string) {
    addRecentFile(path);
    saveSettings();
  }

  /** Recently closed files, newest last (Reopen Closed Editor). */
  private closed: { path: string; viewState: monaco.editor.ICodeEditorViewState | null; group: 1 | 2 }[] = [];

  get canReopenClosed() {
    return this.closed.length > 0;
  }

  /** Ctrl+Shift+T: reopen the last closed file where it was. */
  async reopenClosed() {
    while (this.closed.length) {
      const c = this.closed.pop()!;
      if (this.findByPath(c.path)) continue;
      const doc = await this.open(c.path, { focus: false, silent: true });
      if (!doc) continue;
      const ed = this.editorShowing(doc);
      if (c.viewState && ed) ed.restoreViewState(c.viewState);
      if (c.group === 2 && doc.group !== 2) this.moveDoc(doc, 2);
      this.editor.focus();
      return;
    }
  }

  activate(doc: Doc) {
    if (doc.group === 2) return this.activateRightDoc(doc);
    const groupChanged = this.activeGroup !== 1;
    this.activeGroup = 1;
    if (this.mainDoc === doc && !this.activeExtra) {
      if (groupChanged) {
        this.renderTabs();
        this.emit("active");
        this.emit("cursor");
      }
      return;
    }
    if (this.activeExtra) {
      const prev = this.activeExtra;
      this.activeExtra = null;
      prev.onVisibility?.(false);
    }
    if (this.mainDoc && this.mainDoc !== doc) this.mainDoc.viewState = this.mainEditor.saveViewState();
    this.mainDoc = doc;
    this.mainEditor.setModel(doc.model);
    if (doc.viewState) this.mainEditor.restoreViewState(doc.viewState);
    this.updateVisibility();
    this.renderTabs();
    this.emit("active");
    this.emit("cursor");
  }

  private activateRightDoc(doc: Doc) {
    const ed = this.ensureRightEditor();
    const groupChanged = this.activeGroup !== 2;
    this.activeGroup = 2;
    if (this.rightDoc === doc && !this.activeRight) {
      if (groupChanged) {
        this.renderTabs();
        this.emit("active");
        this.emit("cursor");
      }
      return;
    }
    if (this.activeRight) {
      const prev = this.activeRight;
      this.activeRight = null;
      prev.onVisibility?.(false);
    }
    if (this.rightDoc && this.rightDoc !== doc) this.rightDoc.viewState = ed.saveViewState();
    this.rightDoc = doc;
    ed.setModel(doc.model);
    if (doc.viewState) ed.restoreViewState(doc.viewState);
    this.updateVisibility();
    this.renderTabs();
    this.emit("active");
    this.emit("cursor");
  }

  private groupDocs(group: 1 | 2) {
    return this.docs.filter((d) => (d.group ?? 1) === group);
  }

  /** The editor currently showing `doc`, if any. */
  editorShowing(doc: Doc) {
    if (doc.group === 2) return this.rightDoc === doc && this.rightShowsDoc ? this.rightEditor : null;
    return this.mainDoc === doc && !this.activeExtra ? this.mainEditor : null;
  }

  activateIndex(i: number) {
    const doc = this.groupDocs(this.activeGroup)[i];
    if (doc) this.activate(doc);
  }

  cycle(delta: number) {
    const docs = this.groupDocs(this.activeGroup);
    if (!this.active || docs.length < 2) return;
    const i = docs.indexOf(this.active);
    this.activate(docs[(i + delta + docs.length) % docs.length]);
  }

  /** Move a document to the other editor group (Ctrl+\, drag to the right half, tab menu). */
  moveDoc(doc: Doc, group: 1 | 2) {
    if ((doc.group ?? 1) === group) return;
    if ((doc.group ?? 1) === 2) {
      if (this.rightDoc === doc) {
        if (this.rightEditor) doc.viewState = this.rightEditor.saveViewState();
        this.rightDoc = null;
        const next = this.docs.filter((d) => d !== doc && d.group === 2).pop();
        if (next) {
          this.rightDoc = next;
          this.rightEditor?.setModel(next.model);
          if (next.viewState) this.rightEditor?.restoreViewState(next.viewState);
        } else this.rightEditor?.setModel(null);
      }
    } else if (this.mainDoc === doc) {
      doc.viewState = this.mainEditor.saveViewState();
      this.mainDoc = null;
      const next = this.docs.filter((d) => d !== doc && d.group !== 2).pop();
      if (next) {
        this.mainDoc = next;
        this.mainEditor.setModel(next.model);
        if (next.viewState) this.mainEditor.restoreViewState(next.viewState);
      } else this.mainEditor.setModel(null);
    }
    doc.group = group;
    this.activate(doc);
    this.updateVisibility();
    this.renderTabs();
    this.emit("docs");
    this.editor.focus();
  }

  /** Ctrl+\: move the active tab (document or extension tab) to the other group. */
  splitActive() {
    if (this.activeGroup === 1) {
      if (this.activeExtra) this.moveExtraTab(this.activeExtra, 2);
      else if (this.mainDoc) this.moveDoc(this.mainDoc, 2);
    } else if (this.activeRight) this.moveExtraTab(this.activeRight, 1);
    else if (this.rightDoc) this.moveDoc(this.rightDoc, 1);
  }

  /** Ask to save a dirty doc. Returns false if the user cancelled. */
  private async confirmSave(doc: Doc): Promise<boolean> {
    if (!this.isDirty(doc)) return true;
    const answer = await message(`Do you want to save the changes you made to ${doc.title}?\n\nYour changes will be lost if you don't save them.`, {
      title: "Taara Editor",
      kind: "warning",
      buttons: { yes: "Save", no: "Don't Save", cancel: "Cancel" },
    });
    if (answer === "Save" || answer === "Yes") return this.save(doc);
    return answer === "Don't Save" || answer === "No";
  }

  async close(doc: Doc | null = this.active): Promise<boolean> {
    if (!doc) return true;
    if (!(await this.confirmSave(doc))) return false;
    if (doc.path) {
      const ed = this.editorShowing(doc);
      this.closed = this.closed.filter((c) => !samePath(c.path, doc.path!));
      this.closed.push({ path: doc.path, viewState: ed ? ed.saveViewState() : doc.viewState, group: doc.group ?? 1 });
      if (this.closed.length > 30) this.closed.shift();
    }
    const i = this.groupDocs(doc.group ?? 1).indexOf(doc);
    this.docs.splice(this.docs.indexOf(doc), 1);
    if (doc.group === 2) {
      if (this.rightDoc === doc) {
        this.rightDoc = null;
        const rest = this.groupDocs(2);
        const next = rest[Math.min(i, rest.length - 1)];
        if (next) this.activateRightDoc(next);
        else {
          this.rightEditor?.setModel(null);
          const extras = this.rightExtras();
          if (extras.length && !this.activeRight) this.activateExtra(extras[extras.length - 1]);
          else if (!extras.length) this.activeGroup = 1;
          this.updateVisibility();
          this.emit("active");
        }
      }
    } else if (this.mainDoc === doc) {
      this.mainDoc = null;
      const rest = this.groupDocs(1);
      const next = rest[Math.min(i, rest.length - 1)];
      if (next) this.activate(next);
      else {
        this.mainEditor.setModel(null);
        this.updateVisibility();
        const leftExtras = this.extraTabs.filter((t) => t.group !== 2);
        if (leftExtras.length && !this.activeExtra) this.activateExtra(leftExtras[leftExtras.length - 1]);
        this.emit("active");
      }
    }
    // Views that show this model elsewhere (a diff tab) let go of it while it is still alive.
    for (const l of this.closeListeners) l(doc);
    doc.model.dispose();
    this.renderTabs();
    this.emit("docs");
    return true;
  }

  async closeOthers(keep: Doc) {
    for (const d of [...this.docs]) if (d !== keep && !d.pinned && !(await this.close(d))) return false;
    return true;
  }

  /** Close every tab (pinned ones too only with `includePinned`, e.g. when the folder closes). */
  async closeAll(includePinned = false): Promise<boolean> {
    for (const d of [...this.docs]) if ((includePinned || !d.pinned) && !(await this.close(d))) return false;
    return true;
  }

  /** Close the tabs after `doc` in its group. */
  async closeToTheRight(doc: Doc) {
    const group = this.groupDocs(doc.group ?? 1);
    for (const d of group.slice(group.indexOf(doc) + 1)) if (!d.pinned && !(await this.close(d))) return false;
    return true;
  }

  /** Close the tabs without unsaved changes. */
  async closeSaved() {
    for (const d of [...this.docs]) if (!d.pinned && !this.isDirty(d)) await this.close(d);
  }

  /** Pin / unpin: pinned tabs come first in their group. */
  setPinned(doc: Doc, pinned: boolean) {
    doc.pinned = pinned;
    this.docs.splice(this.docs.indexOf(doc), 1);
    const lastPinned = this.docs.reduce((at, d, i) => (d.pinned && (d.group ?? 1) === (doc.group ?? 1) ? i : at), -1);
    this.docs.splice(lastPinned + 1, 0, doc);
    this.renderTabs();
    this.emit("docs");
  }

  /** More tab context menu items, added by main.ts (compare, reveal...). */
  tabMenuExtras: ((doc: Doc) => MenuItem[]) | null = null;

  /** Confirm all unsaved changes (used before quitting). */
  async confirmAll(): Promise<boolean> {
    for (const d of this.dirtyDocs) {
      this.activate(d);
      if (!(await this.confirmSave(d))) return false;
    }
    return true;
  }

  /** Asked before saving over a file that changed on disk since Taara read it (file-conflicts.ts). */
  saveConflictHandler: ((doc: Doc) => Promise<SaveConflictAnswer>) | null = null;

  private willSaveHooks: ((doc: Doc, opts: SaveOptions) => Promise<void> | void)[] = [];

  /** Run before a document is written (save-participants.ts: format, trim whitespace...). */
  onWillSave(hook: (doc: Doc, opts: SaveOptions) => Promise<void> | void) {
    this.willSaveHooks.push(hook);
  }

  async save(doc: Doc | null = this.active, opts: SaveOptions = {}): Promise<boolean> {
    if (!doc) return false;
    if (!doc.path) return opts.auto ? false : this.saveAs(doc);
    if (doc.diskStamp && !doc.deleted && !isRemote(doc.path) && this.saveConflictHandler) {
      const [st] = await invoke<([number, number] | null)[]>("stat_files", { paths: [doc.path] }).catch(() => [null]);
      // An automatic save never overwrites a newer file (the user is told by the disk watch).
      if (st && `${st[0]}:${st[1]}` !== doc.diskStamp && (opts.auto || (await this.saveConflictHandler(doc)) === "cancel")) return false;
    }
    for (const hook of this.willSaveHooks) {
      try {
        await hook(doc, opts);
      } catch (e) {
        console.warn("Save participant failed", e);
      }
    }
    try {
      this.saving.add(doc);
      try {
        await api.writeTextFile(doc.path, doc.model.getValue(), doc.encoding);
      } finally {
        this.saving.delete(doc);
      }
      doc.autoSaveError = undefined;
      doc.savedVersion = doc.model.getAlternativeVersionId();
      doc.deleted = false;
      doc.conflictStamp = undefined;
      await this.updateStamp(doc);
      const saved = doc.path;
      this.savedListeners.forEach((l) => l(saved));
      this.renderTabs();
      this.emit("content");
      return true;
    } catch (e) {
      if (opts.auto) doc.autoSaveError = errorMessage(e);
      else await message(`Failed to save ${doc.path}\n\n${errorMessage(e)}`, { title: "Taara Editor", kind: "error" });
      return false;
    }
  }

  /** Ctrl+S: the active extra tab (e.g. an extension's diff) or the active document. */
  async saveActive(): Promise<boolean> {
    const extra = this.activeGroup === 2 ? this.activeRight : this.activeExtra;
    if (extra?.onSave) return extra.onSave();
    return this.save();
  }

  // ---------------------------------------------------------------- files changed outside Taara

  private saving = new Set<Doc>();

  private async updateStamp(doc: Doc) {
    if (!doc.path || doc.path.startsWith("ssh://")) return;
    const [st] = await invoke<([number, number] | null)[]>("stat_files", { paths: [doc.path] }).catch(() => [null]);
    doc.diskStamp = st ? `${st[0]}:${st[1]}` : undefined;
  }

  /**
   * Reload open files that changed on disk (e.g. edited by a tool or an AI agent) when they
   * have no unsaved changes, keeping the undo history. Polls file stats, which is cheap.
   */
  startDiskWatch(intervalMs = 1500) {
    window.setInterval(() => this.checkDisk(), intervalMs);
  }

  private checking = false;

  private async checkDisk() {
    if (this.checking) return;
    const docs = this.docs.filter((d) => d.path && !d.path.startsWith("ssh://") && d.diskStamp && !this.saving.has(d));
    if (!docs.length) return;
    this.checking = true;
    try {
      const stats = await invoke<([number, number] | null)[]>("stat_files", { paths: docs.map((d) => d.path) });
      for (let i = 0; i < docs.length; i++) {
        const doc = docs[i];
        const st = stats[i];
        if (!this.docs.includes(doc) || this.saving.has(doc)) continue;
        if (!st) {
          // Deleted (or moved) outside Taara: keep the content, mark the tab, make it unsaved.
          if (!doc.deleted) {
            doc.deleted = true;
            doc.cleanWhenDeleted = this.isDirty(doc) ? undefined : doc.model.getAlternativeVersionId();
            doc.savedVersion = -1;
            this.renderTabs();
            this.emit("content");
          }
          continue;
        }
        const stamp = `${st[0]}:${st[1]}`;
        if (doc.deleted) {
          // Back again (e.g. a git checkout or an editor that saves by delete + rename).
          doc.deleted = false;
          const file = await api.readTextFile(doc.path!).catch(() => null);
          if (file && file.content === doc.model.getValue()) {
            doc.diskStamp = stamp;
            doc.savedVersion = doc.model.getAlternativeVersionId();
            this.renderTabs();
            this.emit("content");
            continue;
          }
          // Not edited since it disappeared (a tool that saves by delete + rename): reload.
          if (doc.cleanWhenDeleted === doc.model.getAlternativeVersionId()) doc.savedVersion = doc.cleanWhenDeleted;
          this.renderTabs();
        }
        if (stamp === doc.diskStamp) continue;
        if (this.isDirty(doc)) {
          // Keep the user's unsaved edits, but tell them (once per outside change).
          if (doc.conflictStamp !== stamp) {
            doc.conflictStamp = stamp;
            this.conflictListeners.forEach((l) => l(doc));
          }
          continue;
        }
        doc.diskStamp = stamp;
        await this.reloadFromDisk(doc);
      }
    } catch {
      /* stat failed; try again next time */
    } finally {
      this.checking = false;
    }
  }

  /**
   * Replace the document's content with the file on disk (one undo step) and mark it saved.
   * Returns false if the file can't be read.
   */
  async reloadFromDisk(doc: Doc, encoding = doc.encodingForced ? doc.encoding : undefined): Promise<boolean> {
    if (!doc.path) return false;
    const file = await api.readTextFile(doc.path, encoding).catch(() => null);
    if (!file || !this.docs.includes(doc)) return false;
    const model = doc.model;
    const changed = file.content !== model.getValue();
    if (changed) {
      model.pushStackElement();
      model.pushEditOperations([], [{ range: model.getFullModelRange(), text: file.content }], () => null);
      model.pushStackElement();
    }
    doc.encoding = file.encoding;
    doc.savedVersion = model.getAlternativeVersionId();
    doc.deleted = false;
    doc.conflictStamp = undefined;
    await this.updateStamp(doc);
    this.renderTabs();
    this.emit("content");
    if (changed) this.reloadedListeners.forEach((l) => l(doc));
    return true;
  }

  /** Read the file again, decoded with `encoding`. Unsaved changes are discarded (after asking). */
  async reopenWithEncoding(doc: Doc, encoding: string): Promise<boolean> {
    if (!doc.path) return false;
    if (this.isDirty(doc)) {
      const answer = await message(`Reopening ${doc.title} with another encoding discards your unsaved changes.`, {
        title: "Taara Editor",
        kind: "warning",
        buttons: { ok: "Discard and Reopen", cancel: "Cancel" },
      });
      if (answer !== "Discard and Reopen" && answer !== "Ok") return false;
    }
    try {
      await api.readTextFile(doc.path, encoding);
    } catch (e) {
      await message(`Cannot reopen ${doc.title}\n\n${errorMessage(e)}`, { title: "Taara Editor", kind: "error" });
      return false;
    }
    doc.encodingForced = true;
    const ok = await this.reloadFromDisk(doc, encoding);
    this.emit("active");
    return ok;
  }

  /** Save with another encoding; the old one is kept if the content can't be written in it. */
  async saveWithEncoding(doc: Doc, encoding: string): Promise<boolean> {
    const old = { encoding: doc.encoding, forced: doc.encodingForced };
    doc.encoding = encoding;
    doc.encodingForced = true;
    const ok = await this.save(doc);
    if (!ok) {
      doc.encoding = old.encoding;
      doc.encodingForced = old.forced;
    }
    this.emit("active");
    return ok;
  }

  private conflictListeners: ((doc: Doc) => void)[] = [];

  /** A document with unsaved changes was changed on disk by another program. */
  onConflict(l: (doc: Doc) => void) {
    this.conflictListeners.push(l);
  }

  private reloadedListeners: ((doc: Doc) => void)[] = [];

  /** A clean document was reloaded because its file changed on disk. */
  onReloaded(l: (doc: Doc) => void) {
    this.reloadedListeners.push(l);
  }

  async saveAs(doc: Doc | null = this.active): Promise<boolean> {
    if (!doc) return false;
    // An untitled document whose language was set (Language menu) gets that language's extension.
    const lang = doc.model.getLanguageId();
    const ext = !doc.path && lang !== "plaintext" && !/\.[^.]+$/.test(doc.title) ? (extensionForLanguage(lang) ?? "") : "";
    const name = doc.title + ext;
    const target = await saveDialog({
      defaultPath: doc.path ?? (settings.session.folder ? `${settings.session.folder}\\${name}` : name),
    });
    if (!target) return false;
    if (doc.path && samePath(doc.path, target)) return this.save(doc);
    const other = this.findByPath(target);
    if (other && other !== doc) await this.close(other);

    // Re-home the content in a model with the new URI / language.
    const uri = uriFor(target);
    monaco.editor.getModel(uri)?.dispose();
    // Saved without an extension the name says nothing: keep the language the document had.
    const byName = languageForFile(target, doc.model.getValue());
    const model = monaco.editor.createModel(doc.model.getValue(), byName === "plaintext" && hasNoExtension(target) ? lang : byName, uri);
    const old = doc.model;
    const ed = this.editorShowing(doc);
    const view = ed ? ed.saveViewState() : doc.viewState;
    Object.assign(doc, { uri, path: target, title: basename(target), model, viewState: view });
    if (ed) {
      ed.setModel(model);
      if (view) ed.restoreViewState(view);
    }
    old.dispose();
    doc.savedVersion = -1;
    doc.deleted = false;
    doc.diskStamp = undefined;
    const ok = await this.save(doc);
    if (ok) this.addRecent(target);
    this.emit("active");
    this.emit("docs");
    return ok;
  }

  async saveAll() {
    for (const d of this.dirtyDocs) if (!(await this.save(d))) return;
  }

  /** Re-key open docs after a file/folder was renamed in the explorer. */
  async onPathRenamed(from: string, to: string) {
    for (const d of this.docs) {
      if (!d.path) continue;
      const low = d.path.toLowerCase();
      const f = from.toLowerCase();
      if (low === f || low.startsWith(f + "\\") || low.startsWith(f + "/")) {
        const target = to + d.path.slice(from.length);
        const uri = uriFor(target);
        const model = monaco.editor.createModel(d.model.getValue(), languageForPath(target), uri);
        const dirty = this.isDirty(d);
        const old = d.model;
        const ed = this.editorShowing(d);
        const view = ed ? ed.saveViewState() : d.viewState;
        Object.assign(d, { uri, path: target, title: basename(target), model, viewState: view });
        d.savedVersion = dirty ? -1 : model.getAlternativeVersionId();
        if (ed) {
          ed.setModel(model);
          if (view) ed.restoreViewState(view);
        }
        old.dispose();
      }
    }
    this.renderTabs();
    this.emit("active");
  }

  symbols(model: monaco.editor.ITextModel | null | undefined = this.active?.model): Sym[] {
    if (!model || model.isDisposed()) return [];
    const version = model.getVersionId();
    const lang = model.getLanguageId();
    const cached = this.symbolCache.get(model);
    if (cached && cached.version === version && cached.lang === lang) return cached.syms;
    const syms = model.getValueLength() > 5_000_000 ? [] : extractSymbols(model.getValue(), lang);
    this.symbolCache.set(model, { version, lang, syms });
    return syms;
  }

  updateOptions(opts: monaco.editor.IEditorOptions & monaco.editor.IGlobalEditorOptions) {
    this.extraOptions = { ...this.extraOptions, ...opts };
    this.mainEditor.updateOptions(opts);
    this.rightEditor?.updateOptions(opts);
  }

  private updateVisibility() {
    const extra = this.activeExtra;
    const empty = !this.mainDoc && !extra;
    const text = !!this.mainDoc && !extra;
    const right = this.rightExtras().length > 0 || this.groupDocs(2).length > 0;
    this.hostEl.style.display = text ? "" : "none";
    this.tabsEl.style.display = empty && !right ? "none" : "";
    this.welcomeEl.style.display = empty ? "" : "none";
    document.getElementById("breadcrumb")!.style.display = text ? "" : "none";
    this.rightGroup.style.display = right ? "" : "none";
    this.groupSash.style.display = right ? "" : "none";
    if (this.rightHost) this.rightHost.style.display = this.rightShowsDoc ? "" : "none";
    if (!right && this.activeGroup === 2) this.activeGroup = 1;
    this.positionExtras();
  }

  private rightExtras() {
    return this.extraTabs.filter((t) => t.group === 2);
  }

  /** Place the visible extra tabs over their group's body (they never move in the DOM). */
  private positionExtras() {
    const base = this.layer.getBoundingClientRect();
    for (const t of this.extraTabs) {
      const visible = t.group === 2 ? t === this.activeRight : t === this.activeExtra;
      t.el.style.display = visible ? "" : "none";
      if (!visible) continue;
      const r = (t.group === 2 ? this.rightBody : this.mainBody).getBoundingClientRect();
      Object.assign(t.el.style, { left: `${r.left - base.left}px`, top: `${r.top - base.top}px`, width: `${r.width}px`, height: `${r.height}px` });
    }
  }

  // ---------------------------------------------------------------- editor groups

  private initGroups() {
    const relayout = () => this.positionExtras();
    const ro = new ResizeObserver(relayout);
    ro.observe(this.mainBody);
    ro.observe(this.rightBody);
    ro.observe(this.groupsEl);
    window.addEventListener("resize", relayout);

    // Resize the right group.
    this.groupSash.addEventListener("mousedown", (e) => {
      e.preventDefault();
      const startX = e.clientX;
      const startW = this.rightGroup.getBoundingClientRect().width;
      const total = this.groupsEl.getBoundingClientRect().width;
      this.groupSash.classList.add("active");
      // Iframes would swallow the mouse moves while dragging.
      this.layer.style.pointerEvents = "none";
      this.extraTabs.forEach((t) => (t.el.style.pointerEvents = "none"));
      const move = (ev: MouseEvent) => {
        const w = Math.max(220, Math.min(total - 220, startW - (ev.clientX - startX)));
        this.rightGroup.style.width = `${w}px`;
        this.positionExtras();
      };
      const up = () => {
        this.groupSash.classList.remove("active");
        this.layer.style.pointerEvents = "";
        this.extraTabs.forEach((t) => (t.el.style.pointerEvents = ""));
        window.removeEventListener("mousemove", move);
        window.removeEventListener("mouseup", up);
      };
      window.addEventListener("mousemove", move);
      window.addEventListener("mouseup", up);
    });

    // Drag an extension tab to the right half to split, or back to the left.
    const target = (x: number): 1 | 2 => {
      const right = this.rightGroup.style.display !== "none" ? this.rightGroup.getBoundingClientRect() : null;
      if (right) return x >= right.left ? 2 : 1;
      const main = this.mainBody.getBoundingClientRect();
      return x > main.left + main.width / 2 ? 2 : 1;
    };
    const showDrop = (g: 1 | 2 | null) => {
      if (g === null) {
        this.dropEl.style.display = "none";
        return;
      }
      const base = this.groupsEl.getBoundingClientRect();
      const right = this.rightGroup.style.display !== "none" ? this.rightGroup.getBoundingClientRect() : null;
      const main = this.mainBody.getBoundingClientRect();
      const r = g === 2 ? (right ?? { left: main.left + main.width / 2, width: main.width / 2 }) : { left: main.left, width: right ? right.left - main.left : main.width };
      Object.assign(this.dropEl.style, { display: "block", left: `${r.left - base.left}px`, width: `${r.width}px` });
    };
    this.groupsEl.addEventListener("dragover", (e) => {
      const from = this.dragging?.group ?? this.draggingDoc?.group;
      if (!this.dragging && !this.draggingDoc) return;
      e.preventDefault();
      const g = target(e.clientX);
      showDrop(g === (from ?? 1) ? null : g);
    });
    this.groupsEl.addEventListener("dragleave", (e) => {
      if (!this.groupsEl.contains(e.relatedTarget as Node)) showDrop(null);
    });
    this.groupsEl.addEventListener("drop", (e) => {
      const t = this.dragging;
      const doc = this.draggingDoc;
      showDrop(null);
      if (t) {
        e.preventDefault();
        this.moveExtraTab(t, target(e.clientX));
      } else if (doc) {
        e.preventDefault();
        this.moveDoc(doc, target(e.clientX));
      }
    });
    window.addEventListener("dragend", () => {
      this.dragging = null;
      this.draggingDoc = null;
      showDrop(null);
      this.layer.style.pointerEvents = "";
      this.extraTabs.forEach((x) => (x.el.style.pointerEvents = ""));
    });
  }

  /** Move an extra tab to the other editor group (its content is not reloaded). */
  moveExtraTab(t: ExtraTab, group: 1 | 2) {
    if ((t.group ?? 1) === group) return;
    const wasLeftActive = this.activeExtra === t;
    const wasRightActive = this.activeRight === t;
    t.group = group;
    if (wasLeftActive) {
      this.activeExtra = null;
      const other = this.extraTabs.filter((x) => x !== t && x.group !== 2).pop();
      if (!this.mainDoc && other) this.activeExtra = other;
      else if (this.mainDoc) {
        this.mainEditor.setModel(this.mainDoc.model);
        if (this.mainDoc.viewState) this.mainEditor.restoreViewState(this.mainDoc.viewState);
      }
    }
    if (wasRightActive) this.activeRight = this.rightExtras().filter((x) => x !== t).pop() ?? null;
    if (group === 2) this.activeRight = t;
    else {
      if (!this.activeExtra && this.mainDoc) this.mainDoc.viewState = this.mainEditor.saveViewState();
      this.activeExtra = t;
    }
    this.activeGroup = group;
    this.updateVisibility();
    this.renderTabs();
    t.onVisibility?.(true);
    this.emit("docs");
    this.emit("active");
  }

  // ---------------------------------------------------------------- extra tabs

  private closeListeners: ((doc: Doc) => void)[] = [];

  /** Called when a document closes, before its model is disposed. */
  onWillClose(l: (doc: Doc) => void) {
    this.closeListeners.push(l);
  }

  /** The extra tab (diff, webview panel) shown in the focused group, if that group shows one. */
  get visibleExtra(): ExtraTab | null {
    return this.activeGroup === 2 ? (this.rightShowsDoc ? null : this.activeRight) : this.activeExtra;
  }

  /** Close what the focused group shows: an extra tab, or the document (Ctrl+W). */
  closeVisible(): Promise<boolean> {
    const extra = this.visibleExtra;
    if (!extra) return this.close();
    extra.onClose();
    return Promise.resolve(true);
  }

  addExtraTab(t: ExtraTab, activate = true) {
    t.group ??= 1;
    this.extraTabs.push(t);
    t.el.classList.add("extra-tab-host");
    t.el.style.display = "none";
    this.layer.append(t.el);
    if (activate) this.activateExtra(t);
    else {
      this.updateVisibility();
      this.renderTabs();
    }
    this.emit("docs");
  }

  activateExtra(t: ExtraTab) {
    this.activeGroup = t.group === 2 ? 2 : 1;
    if (t.group === 2) {
      if (this.activeRight === t) return;
      const prev = this.activeRight;
      this.activeRight = t;
      this.updateVisibility();
      this.renderTabs();
      prev?.onVisibility?.(false);
      t.onVisibility?.(true);
      this.emit("active");
      return;
    }
    if (this.activeExtra === t) return;
    const prev = this.activeExtra;
    if (!prev && this.mainDoc) this.mainDoc.viewState = this.mainEditor.saveViewState();
    this.activeExtra = t;
    this.updateVisibility();
    this.renderTabs();
    prev?.onVisibility?.(false);
    t.onVisibility?.(true);
    this.emit("active");
  }

  removeExtraTab(t: ExtraTab) {
    const i = this.extraTabs.indexOf(t);
    if (i < 0) return;
    this.extraTabs.splice(i, 1);
    t.el.remove();
    if (this.activeRight === t) {
      // The right group shows its document again, or another extension tab.
      this.activeRight = this.rightDoc ? null : (this.rightExtras().pop() ?? null);
      this.activeRight?.onVisibility?.(true);
      if (!this.activeRight && !this.rightDoc) this.activeGroup = 1;
    }
    if (this.activeExtra === t) {
      this.activeExtra = null;
      const others = this.extraTabs.filter((x) => x.group !== 2);
      const other = others[Math.min(i, others.length - 1)];
      if (!this.mainDoc && other) this.activateExtra(other);
      else if (this.mainDoc) {
        this.mainEditor.setModel(this.mainDoc.model);
        if (this.mainDoc.viewState) this.mainEditor.restoreViewState(this.mainDoc.viewState);
      }
    }
    this.updateVisibility();
    this.renderTabs();
    this.emit("docs");
    this.emit("active");
  }

  updateExtraTab(_t: ExtraTab) {
    this.renderTabs();
  }

  private extraTabEl(t: ExtraTab) {
    const active = t.group === 2 ? t === this.activeRight : t === this.activeExtra;
    const tab = h(
      "div",
      { class: `tab extra${active ? " active" : ""}`, title: t.title, draggable: "true" },
      t.iconUrl ? h("img", { class: "tab-icon", src: t.iconUrl, alt: "" }) : null,
      h("span", { class: "tab-label", text: t.title }),
      h(
        "span",
        {
          class: "tab-close",
          title: "Close",
          onclick: (e: Event) => {
            e.stopPropagation();
            t.onClose();
          },
        },
        icon("close"),
      ),
    );
    tab.addEventListener("mousedown", (e) => {
      if (e.button === 0) this.activateExtra(t);
    });
    tab.addEventListener("auxclick", (e) => {
      if (e.button === 1) t.onClose();
    });
    tab.addEventListener("dragstart", (e) => {
      this.dragging = t;
      e.dataTransfer?.setData("text/x-taara-extra", t.id);
      if (e.dataTransfer) e.dataTransfer.effectAllowed = "move";
      // Let the drop target see the mouse over iframes.
      this.extraTabs.forEach((x) => (x.el.style.pointerEvents = "none"));
    });
    tab.addEventListener("contextmenu", (e) => {
      e.preventDefault();
      showMenu(
        [
          t.group === 2
            ? { label: "Move to Main Group", action: () => this.moveExtraTab(t, 1) }
            : { label: "Move to Right Group (Split)", action: () => this.moveExtraTab(t, 2) },
          "-",
          { label: "Close", action: () => t.onClose() },
        ],
        e.clientX,
        e.clientY,
      );
    });
    return tab;
  }

  renderTabs() {
    // Disambiguate identical file names with their parent folder.
    const counts = new Map<string, number>();
    this.docs.forEach((d) => counts.set(d.title, (counts.get(d.title) ?? 0) + 1));
    this.tabsEl.replaceChildren(
      ...this.groupDocs(1).map((doc) => this.docTabEl(doc, counts)),
      ...this.extraTabs.filter((t) => t.group !== 2).map((t) => this.extraTabEl(t)),
    );
    this.tabsEl.querySelector(".tab.active")?.scrollIntoView({ block: "nearest", inline: "nearest" });
    this.rightTabsEl.replaceChildren(...this.groupDocs(2).map((doc) => this.docTabEl(doc, counts)), ...this.rightExtras().map((t) => this.extraTabEl(t)));
    this.rightTabsEl.querySelector(".tab.active")?.scrollIntoView({ block: "nearest", inline: "nearest" });
    this.tabsEl.parentElement?.classList.toggle("focused-group", this.activeGroup === 1 && this.rightGroup.style.display !== "none");
    this.rightGroup.classList.toggle("focused-group", this.activeGroup === 2);
  }

  private docTabEl(doc: Doc, counts: Map<string, number>) {
    const dirty = this.isDirty(doc);
    const shown = doc.group === 2 ? this.rightDoc === doc && !this.activeRight : this.mainDoc === doc && !this.activeExtra;
    const tab = h(
      "div",
      {
        class: `tab${shown ? " active" : ""}${dirty ? " dirty" : ""}${doc.deleted ? " deleted" : ""}`,
        title: `${doc.path ?? doc.title}${doc.deleted ? " (deleted from disk)" : ""}`,
        draggable: "true",
      },
      fileIcon(doc.title),
      h("span", { class: "tab-label", text: doc.title }),
      (counts.get(doc.title) ?? 0) > 1 && doc.path ? h("span", { class: "tab-desc", text: basename(dirname(doc.path)) }) : null,
      doc.pinned
        ? h(
            "span",
            {
              class: "tab-close tab-pin",
              title: "Unpin",
              onclick: (e: Event) => {
                e.stopPropagation();
                this.setPinned(doc, false);
              },
            },
            icon("pin"),
          )
        : h(
            "span",
            {
              class: "tab-close",
              title: "Close (Ctrl+W)",
              onclick: (e: Event) => {
                e.stopPropagation();
                this.close(doc);
              },
            },
            icon("close"),
          ),
    );
    if (doc.pinned) tab.classList.add("pinned");
    tab.addEventListener("mousedown", (e) => {
      if (e.button === 0) this.activate(doc);
    });
    tab.addEventListener("auxclick", (e) => {
      if (e.button === 1 && !doc.pinned) this.close(doc);
    });
    tab.addEventListener("contextmenu", (e) => {
      e.preventDefault();
      const group = this.groupDocs(doc.group ?? 1);
      showMenu(
        [
          { label: "Close", shortcut: "Ctrl+W", action: () => this.close(doc) },
          { label: "Close Others", action: () => this.closeOthers(doc) },
          { label: "Close to the Right", disabled: group.indexOf(doc) === group.length - 1, action: () => this.closeToTheRight(doc) },
          { label: "Close Saved", action: () => this.closeSaved() },
          { label: "Close All", action: () => this.closeAll() },
          { label: "Reopen Closed Editor", shortcut: "Ctrl+Shift+T", disabled: !this.canReopenClosed, action: () => this.reopenClosed() },
          "-",
          { label: doc.pinned ? "Unpin" : "Pin", action: () => this.setPinned(doc, !doc.pinned) },
          doc.group === 2
            ? { label: "Move to Main Group", shortcut: "Ctrl+\\", action: () => this.moveDoc(doc, 1) }
            : { label: "Move to Right Group (Split)", shortcut: "Ctrl+\\", action: () => this.moveDoc(doc, 2) },
          ...(this.tabMenuExtras?.(doc) ?? []),
        ],
        e.clientX,
        e.clientY,
      );
    });
    // Drag to reorder, or to the other group.
    tab.addEventListener("dragstart", (e) => {
      this.draggingDoc = doc;
      e.dataTransfer?.setData("text/x-taara-tab", String(this.docs.indexOf(doc)));
      this.extraTabs.forEach((x) => (x.el.style.pointerEvents = "none"));
    });
    tab.addEventListener("dragover", (e) => e.preventDefault());
    tab.addEventListener("drop", (e) => {
      const raw = e.dataTransfer?.getData("text/x-taara-tab");
      const from = raw ? Number(raw) : NaN;
      const to = this.docs.indexOf(doc);
      if (Number.isNaN(from) || from === to || this.docs[from]?.group !== doc.group) return;
      e.preventDefault();
      e.stopPropagation();
      const [moved] = this.docs.splice(from, 1);
      this.docs.splice(to, 0, moved);
      // Dropped among pinned tabs = pinned; after them = not pinned.
      const prev = this.docs.slice(0, this.docs.indexOf(moved)).filter((d) => (d.group ?? 1) === (moved.group ?? 1)).pop();
      const next = this.docs.slice(this.docs.indexOf(moved) + 1).find((d) => (d.group ?? 1) === (moved.group ?? 1));
      moved.pinned = moved.pinned ? !!(next?.pinned || prev?.pinned) : !!next?.pinned;
      this.draggingDoc = null;
      this.renderTabs();
    });
    return tab;
  }
}

export const editors = new EditorManager();
