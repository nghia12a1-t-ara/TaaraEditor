// Status bar + breadcrumb.
import { monaco, languageName } from "../monaco-setup";
import { api, relativePath, samePath } from "../api";
import { editors } from "../editor-manager";
import { saveSettings, settings } from "../settings";
import { symbolAt, type Sym } from "../symbols";
import { fileIcon } from "../file-icons";
import { kindBadge } from "./outline";
import { closeBreadcrumbPicker, showBreadcrumbPicker, type PickerItem } from "./breadcrumb-picker";
import { h } from "./dom";
import { onProblemsChanged, problemCounts } from "../problems";
import { showQuickPick } from "./quickpick";
import { ENCODINGS, encodingLabel } from "../encodings";

/** A status bar item created by an extension (vscode.window.createStatusBarItem). */
export interface ExtStatusItem {
  handle: string;
  text: string;
  tooltip: string;
  alignment: number; // 1 = left, 2 = right
  priority: number;
  visible: boolean;
  backgroundColor?: string;
  onClick?: () => void;
}

const CODICONS: Record<string, string> = {
  check: "✓", error: "⊗", warning: "⚠", info: "ⓘ", sync: "⟳", loading: "⟳", "sync~spin": "⟳", "loading~spin": "⟳", smiley: "☺", bell: "🔔",
  "cloud-upload": "☁", "cloud-download": "☁", gear: "⚙", "git-branch": "⎇", star: "★", "star-full": "★", circle: "○", "circle-filled": "●",
  copilot: "✦", sparkle: "✦", comment: "💬", "comment-discussion": "💬", terminal: "▣", play: "▶", debug: "⚑", rocket: "🚀", close: "✕", x: "✕",
};

/** Replace `$(icon)` codicon references with a close Unicode symbol (Taara has no codicon font). */
export function renderCodicons(text: string) {
  return text.replace(/\$\(([a-z0-9-]+(?:~[a-z]+)?)\)/gi, (_, n: string) => CODICONS[n.toLowerCase()] ?? CODICONS[n.toLowerCase().split("~")[0]] ?? "").replace(/^\s+/, "");
}

export class StatusBar {
  private left = h("div", { class: "status-left" });
  private index: { text: string; title: string; onClick?: () => void } = { text: "", title: "" };

  private clangd: { text: string; title: string; onClick?: () => void; cls: string } = { text: "", title: "", cls: "" };
  private problemsClick: () => void = () => {};
  private extItems = new Map<string, ExtStatusItem>();
  private messages = new Map<number, string>();

  setExtItem(item: ExtStatusItem) {
    this.extItems.set(item.handle, item);
    this.render();
  }

  removeExtItem(handle: string) {
    if (this.extItems.delete(handle)) this.render();
  }

  setMessage(id: number, text: string | null) {
    if (text === null) this.messages.delete(id);
    else this.messages.set(id, text);
    this.render();
  }

  private extElements(alignment: number) {
    return [...this.extItems.values()]
      .filter((i) => i.visible && i.alignment === alignment && i.text)
      .sort((a, b) => (alignment === 1 ? b.priority - a.priority : a.priority - b.priority))
      .map((i) => {
        const el = this.item(renderCodicons(i.text), i.tooltip, i.onClick);
        el.classList.add("ext-item");
        if (i.backgroundColor?.includes("error")) el.classList.add("error");
        else if (i.backgroundColor?.includes("warning")) el.classList.add("warning");
        return el;
      });
  }

  setIndexStatus(text: string, title: string, onClick?: () => void) {
    this.index = { text, title, onClick };
    this.render();
  }

  setClangdStatus(text: string, title: string, cls: string, onClick?: () => void) {
    this.clangd = { text, title, onClick, cls };
    this.render();
  }

  private build: { text: string; title: string; cls: string; onClick?: () => void } = { text: "", title: "", cls: "" };
  private serial: { text: string; title: string; onClick?: () => void } = { text: "", title: "" };

  private remote: { text: string; title: string; cls: string; onClick?: () => void } = { text: "", title: "", cls: "" };
  private remoteClick: () => void = () => {};

  setRemote(text: string, title: string, cls: string) {
    this.remote = { text, title, cls, onClick: () => this.remoteClick() };
    this.render();
  }

  onRemoteClick(fn: () => void) {
    this.remoteClick = fn;
  }

  private gitInfo = { branch: "", title: "", sync: "", syncTitle: "" };
  private gitBranchClick: () => void = () => {};
  private gitSyncClick: () => void = () => {};

  setGit(branch: string, title: string, sync: string, syncTitle: string) {
    this.gitInfo = { branch, title, sync, syncTitle };
    this.render();
  }

  onGitClick(branch: () => void, sync: () => void) {
    this.gitBranchClick = branch;
    this.gitSyncClick = sync;
  }

  private update: { text: string; title: string; cls: string; onClick?: () => void } = { text: "", title: "", cls: "" };

  setUpdateStatus(text: string, title: string, cls: string, onClick?: () => void) {
    this.update = { text, title, cls, onClick };
    this.render();
  }

  private macro: { onClick?: () => void } | null = null;

  /** "REC" while a macro is being recorded; null hides it. */
  setMacroRecording(state: { onClick?: () => void } | null) {
    this.macro = state;
    this.render();
  }

  /** Serial Monitor ports ("⇌ COM5 · 115200"); "" hides the item. */
  setSerialStatus(text: string, title: string, onClick?: () => void) {
    this.serial = { text, title, onClick };
    this.render();
  }

  setBuildStatus(text: string, title: string, cls: string, onClick?: () => void) {
    this.build = { text, title, cls, onClick };
    this.render();
  }

  onProblemsClick(fn: () => void) {
    this.problemsClick = fn;
  }

  private problems() {
    const { errors, warnings } = problemCounts();
    const b = this.item(`⊗ ${errors}  ⚠ ${warnings}`, "Problems: click to show the Problems panel", () => this.problemsClick());
    b.classList.toggle("has-errors", errors > 0);
    return b;
  }
  private right = h("div", { class: "status-right" });

  constructor(host: HTMLElement, private breadcrumb: HTMLElement) {
    host.append(this.left, this.right);
    const update = () => this.render();
    editors.on("active", update);
    editors.on("cursor", update);
    editors.on("content", update);
    onProblemsChanged(update);
  }

  private item(text: string, title: string, onClick?: () => void) {
    return h("button", { class: `status-item${onClick ? " clickable" : ""}`, title, text, onclick: onClick });
  }

  render() {
    const doc = editors.active;
    const folder = settings.session.folder;
    this.left.replaceChildren(
      // VS Code-style remote indicator at the far left.
      ...(this.remote.text ? [Object.assign(this.item(this.remote.text, this.remote.title, this.remote.onClick), { className: `status-item clickable remote-indicator ${this.remote.cls}` })] : []),
      ...(this.macro ? [Object.assign(this.item("● REC", "Recording a macro: click or press the Record shortcut again to stop", this.macro.onClick), { className: "status-item clickable macro-recording" })] : []),
      folder ? this.item(`📁 ${folder.split(/[\\/]/).filter(Boolean).pop()}`, folder) : this.item("No folder", ""),
      ...(this.gitInfo.branch ? [this.item(this.gitInfo.branch, this.gitInfo.title, () => this.gitBranchClick()), this.item(this.gitInfo.sync, this.gitInfo.syncTitle, () => this.gitSyncClick())] : []),
      ...(this.index.text ? [this.item(`⚡ ${this.index.text}`, this.index.title, this.index.onClick)] : []),
      ...(this.clangd.text ? [Object.assign(this.item(this.clangd.text, this.clangd.title, this.clangd.onClick), { className: `status-item clickable ${this.clangd.cls}` })] : []),
      this.problems(),
      ...(this.build.text ? [Object.assign(this.item(this.build.text, this.build.title, this.build.onClick), { className: `status-item clickable ${this.build.cls}` })] : []),
      ...(this.serial.text ? [Object.assign(this.item(this.serial.text, this.serial.title, this.serial.onClick), { className: `status-item clickable serial-status${this.serial.text.includes("⚠") ? " warning" : ""}` })] : []),
      ...this.extElements(1),
      ...[...this.messages.values()].slice(-1).map((m) => this.item(renderCodicons(m), m)),
      ...(this.update.text ? [Object.assign(this.item(this.update.text, this.update.title, this.update.onClick), { className: `status-item${this.update.onClick ? " clickable" : ""} ${this.update.cls}` })] : []),
    );
    if (!doc) {
      this.right.replaceChildren(...this.extElements(2).reverse());
      this.breadcrumb.replaceChildren();
      return;
    }
    const ed = editors.editor;
    const pos = ed.getPosition();
    const sel = ed.getSelection();
    const selLen = sel && !sel.isEmpty() ? doc.model.getValueLengthInRange(sel) : 0;
    const opts = doc.model.getOptions();
    const eol = doc.model.getEOL() === "\r\n" ? "CRLF" : "LF";
    this.right.replaceChildren(
      ...this.extElements(2).reverse(),
      this.item(`Ln ${pos?.lineNumber ?? 1}, Col ${pos?.column ?? 1}${selLen ? ` (${selLen} selected)` : ""}`, "Go to Line (Ctrl+G)", () => {
        ed.focus();
        ed.trigger("statusbar", "editor.action.gotoLine", null);
      }),
      this.item(opts.insertSpaces ? `Spaces: ${opts.tabSize}` : `Tab Size: ${opts.tabSize}`, "Select Indentation", () => this.pickIndent()),
      this.item(encodingLabel(doc.encoding), "Select Encoding", () => this.pickEncoding()),
      this.item(eol, "Select End of Line Sequence", () => {
        doc.model.pushEOL(eol === "CRLF" ? monaco.editor.EndOfLineSequence.LF : monaco.editor.EndOfLineSequence.CRLF);
        this.render();
      }),
      this.item(languageName(doc.model.getLanguageId()), "Select Language Mode", () => this.pickLanguage()),
    );
    this.renderBreadcrumb();
  }

  private crumbKey = "";

  /**
   * Folders › file › symbol, like VS Code. Clicking a folder lists its folders and files
   * (folders expand in place); clicking the file or the symbol lists the file's symbols.
   */
  private renderBreadcrumb() {
    const doc = editors.active;
    if (!doc) return;
    const rel = doc.path ? relativePath(settings.session.folder, doc.path) : doc.title;
    const parts = rel.split(/[\\/]/);
    const line = editors.editor.getPosition()?.lineNumber ?? 1;
    const syms = editors.symbols();
    const sym = symbolAt(syms, line);
    // Re-render only when something changed (an open drop-down stays anchored).
    const key = `${doc.path ?? doc.title}|${rel}|${sym?.name ?? ""}:${sym?.line ?? 0}`;
    if (key === this.crumbKey && this.breadcrumb.childElementCount) return;
    this.crumbKey = key;
    closeBreadcrumbPicker();

    // Absolute path of each shown folder: the last parts.length segments of the document path.
    const path = doc.path;
    const sep = path && !path.startsWith("ssh://") && path.includes("\\") ? "\\" : "/";
    const abs = path ? path.split(/[\\/]/) : [];
    const offset = abs.length - parts.length;
    const folderAt = (i: number) => abs.slice(0, offset + i + 1).join(sep);

    const crumbs: HTMLElement[] = [];
    parts.forEach((p, i) => {
      if (i) crumbs.push(h("span", { class: "crumb-sep", text: "›" }));
      const isFile = i === parts.length - 1;
      const c = h("span", { class: isFile ? "crumb file" : "crumb folder", text: p, title: isFile ? "Show symbols in this file" : "Show the contents of this folder" });
      if (path && !isFile && offset + i >= 0) {
        const dir = folderAt(i);
        const next = folderAt(i + 1);
        c.addEventListener("click", () => showBreadcrumbPicker(c, () => this.folderItems(dir, next, path)));
      } else if (isFile) {
        c.addEventListener("click", () => showBreadcrumbPicker(c, async () => this.symbolItems(syms, sym)));
      }
      crumbs.push(c);
    });
    if (sym) {
      crumbs.push(h("span", { class: "crumb-sep", text: "›" }));
      const c = h("span", { class: "crumb symbol", text: sym.name, title: "Show symbols in this file" });
      c.addEventListener("click", () => showBreadcrumbPicker(c, async () => this.symbolItems(syms, sym)));
      crumbs.push(c);
    }
    this.breadcrumb.replaceChildren(...crumbs);
  }

  /** Folders first, then files; the entry on the way to the open file is pre-selected. */
  private async folderItems(dir: string, onPath: string, openFile: string): Promise<PickerItem[]> {
    const entries = (await api.readDir(dir)).filter((e) => e.name !== ".git");
    entries.sort((a, b) => Number(b.is_dir) - Number(a.is_dir) || a.name.localeCompare(b.name, undefined, { sensitivity: "base" }));
    return entries.map((e) =>
      e.is_dir
        ? { label: e.name, icon: fileIcon(e.name, { isDir: true }), current: samePath(e.path, onPath), children: () => this.folderItems(e.path, openFile, openFile) }
        : { label: e.name, icon: fileIcon(e.name), current: samePath(e.path, openFile) || samePath(e.path, onPath), onPick: () => editors.open(e.path) },
    );
  }

  private symbolItems(syms: Sym[], current: Sym | undefined): PickerItem[] {
    return syms.map((s) => ({
      label: s.name,
      icon: h("span", { class: `bc-kind kind-${s.kind}`, text: kindBadge[s.kind] ?? "•", title: s.kind }),
      detail: `:${s.line}`,
      current: s === current,
      onPick: () => {
        const ed = editors.editor;
        ed.revealLineInCenter(s.line);
        ed.setPosition({ lineNumber: s.line, column: s.column });
        ed.focus();
      },
    }));
  }

  async pickLanguage() {
    const doc = editors.active;
    if (!doc) return;
    const langs = monaco.languages.getLanguages().map((l) => ({
      label: l.aliases?.[0] ?? l.id,
      description: `(${l.id})`,
      value: l.id,
    }));
    langs.sort((a, b) => a.label.localeCompare(b.label));
    const id = await showQuickPick(langs, { placeholder: "Select Language Mode" });
    if (id) {
      monaco.editor.setModelLanguage(doc.model, id);
      this.render();
    }
  }

  /** Like VS Code: Reopen with Encoding (decode the file differently) or Save with Encoding. */
  async pickEncoding() {
    const doc = editors.active;
    if (!doc) return;
    const action = await showQuickPick(
      [
        ...(doc.path ? [{ label: "Reopen with Encoding", description: "Read the file again with another encoding", value: "reopen" as const }] : []),
        { label: "Save with Encoding", description: "Write the file in another encoding", value: "save" as const },
      ],
      { placeholder: `Current encoding: ${encodingLabel(doc.encoding)}` },
    );
    if (!action) return;
    const enc = await showQuickPick(
      ENCODINGS.map(([value, label]) => ({ label, description: value === doc.encoding ? "current" : value, value })),
      {
        placeholder: action === "reopen" ? "Select encoding to reopen the file with" : "Select encoding to save with",
        activeIndex: Math.max(0, ENCODINGS.findIndex((e) => e[0] === doc.encoding)),
      },
    );
    if (!enc) return;
    if (action === "reopen") await editors.reopenWithEncoding(doc, enc);
    else await editors.saveWithEncoding(doc, enc);
    this.render();
  }

  private async pickIndent() {
    const doc = editors.active;
    if (!doc) return;
    const items = [
      ...[2, 4, 8].map((n) => ({ label: `Indent Using Spaces: ${n}`, value: `s${n}` })),
      ...[2, 4, 8].map((n) => ({ label: `Indent Using Tabs: ${n}`, value: `t${n}` })),
      { label: "Convert Indentation to Spaces", value: "toSpaces" },
      { label: "Convert Indentation to Tabs", value: "toTabs" },
    ];
    const v = await showQuickPick(items, { placeholder: "Select indentation" });
    if (!v) return;
    if (v === "toSpaces") editors.editor.trigger("statusbar", "editor.action.indentationToSpaces", null);
    else if (v === "toTabs") editors.editor.trigger("statusbar", "editor.action.indentationToTabs", null);
    else {
      const insertSpaces = v[0] === "s";
      const tabSize = Number(v.slice(1));
      doc.model.updateOptions({ insertSpaces, tabSize });
      settings.insertSpaces = insertSpaces;
      settings.tabSize = tabSize;
      saveSettings();
    }
    this.render();
  }
}
