// Source Control view (Ctrl+Shift+G) and the side-by-side diff viewer.
import { ask, message } from "@tauri-apps/plugin-dialog";
import { invoke } from "@tauri-apps/api/core";
import { api, basename, dirname, errorMessage, relativePath } from "../api";
import { editors, type ExtraTab } from "../editor-manager";
import { settings } from "../settings";
import { fileIcon } from "../file-icons";
import * as g from "../git";
import { languageForPath, monaco } from "../monaco-setup";
import { h, icon } from "./dom";
import { showMenu } from "./menu";

const STATUS_TEXT: Record<string, string> = { M: "Modified", A: "Added", D: "Deleted", R: "Renamed", C: "Copied", U: "Untracked", "!": "Conflict" };

export class ScmView {
  readonly el = h("div", { class: "view scm-view" });
  private message = h("textarea", { class: "input scm-message", rows: "3", placeholder: "Message (Ctrl+Enter to commit)", spellcheck: "false" });
  private body = h("div", { class: "scm-body" });
  private commitBtn = h("button", { class: "button scm-commit" });
  private collapsed = new Set<string>();

  constructor() {
    this.message.addEventListener("keydown", (e) => {
      if (e.key === "Enter" && e.ctrlKey) {
        e.preventDefault();
        this.commit();
      }
    });
    this.commitBtn.addEventListener("click", () => this.commit());
    this.el.append(
      h(
        "div",
        { class: "view-header" },
        h("span", { class: "view-title", text: "SOURCE CONTROL" }),
        h(
          "div",
          { class: "view-actions" },
          h("button", { class: "icon-button", title: "Commit (Ctrl+Enter)", onclick: () => this.commit() }, icon("check")),
          h("button", { class: "icon-button", title: "Refresh", onclick: () => g.refreshGit() }, icon("refresh")),
          h("button", { class: "icon-button", title: "More Actions…", onclick: (e: MouseEvent) => this.moreMenu(e) }, icon("ellipsis")),
        ),
      ),
      this.body,
    );
    g.onGitChange(() => this.render());
    this.render();
  }

  focusMessage() {
    this.message.focus();
  }

  render() {
    const st = g.gitStatus();
    if (!g.isLocalRepoFolder()) {
      this.body.replaceChildren(h("div", { class: "view-empty muted", text: "Open a local folder to use source control." }));
      return;
    }
    if (!st?.is_repo) {
      this.body.replaceChildren(
        h(
          "div",
          { class: "view-empty" },
          h("p", { text: "The folder currently open doesn't have a git repository." }),
          h("button", { class: "button", text: "Initialize Repository", onclick: () => g.initRepo().catch((e) => message(errorMessage(e), { title: "Git", kind: "error" })) }),
        ),
      );
      return;
    }
    const staged = g.stagedFiles();
    const changes = g.changedFiles();
    const conflicts = g.conflictFiles();
    const branch = st.detached ? "detached HEAD" : st.branch ?? "";
    this.message.placeholder = `Message (Ctrl+Enter to commit on '${branch}')`;
    this.commitBtn.replaceChildren(icon("check"), staged.length || !changes.length ? " Commit" : " Commit All");
    this.commitBtn.disabled = !!g.gitBusy();

    const parts: HTMLElement[] = [h("div", { class: "scm-input" }, this.message, this.commitBtn)];
    if (g.gitBusy()) parts.push(h("div", { class: "scm-busy muted", text: g.gitBusy()! }));
    if (conflicts.length) parts.push(...this.section("MERGE CHANGES", conflicts, "conflict"));
    if (staged.length) parts.push(...this.section("STAGED CHANGES", staged, "staged"));
    parts.push(...this.section("CHANGES", changes, "changes"));
    if (!staged.length && !changes.length && !conflicts.length) parts.push(h("div", { class: "view-empty muted", text: "No changes." }));
    this.body.replaceChildren(...parts);
  }

  private section(title: string, files: g.GitFile[], kind: "staged" | "changes" | "conflict"): HTMLElement[] {
    if (!files.length && kind !== "changes") return [];
    const closed = this.collapsed.has(title);
    const actions =
      kind === "staged"
        ? [this.action("remove", "Unstage All Changes", () => this.run(() => g.unstage(files.map((f) => f.path))))]
        : [
            this.action("discard", "Discard All Changes", () => this.discard(files)),
            this.action("add", "Stage All Changes", () => this.run(() => g.stage(files.map((f) => f.path)))),
          ];
    const head = h(
      "div",
      { class: "section-head scm-section-head" },
      icon(closed ? "chevronRight" : "chevronDown", "twistie"),
      h("span", { text: title }),
      h("span", { class: "spacer" }),
      h("span", { class: "row-actions" }, ...(files.length ? actions : [])),
      h("span", { class: "badge", text: String(files.length) }),
    );
    head.addEventListener("click", () => {
      if (closed) this.collapsed.delete(title);
      else this.collapsed.add(title);
      this.render();
    });
    if (closed) return [head];
    return [head, ...files.map((f) => this.fileRow(f, kind))];
  }

  private action(name: Parameters<typeof icon>[0], title: string, fn: () => void) {
    return h(
      "button",
      {
        class: "icon-button",
        title,
        onclick: (e: Event) => {
          e.stopPropagation();
          fn();
        },
      },
      icon(name),
    );
  }

  private fileRow(f: g.GitFile, kind: "staged" | "changes" | "conflict") {
    const root = g.gitStatus()?.root ?? null;
    const letter = kind === "conflict" ? "!" : kind === "staged" ? (f.index === "?" ? "U" : f.index) : f.index === "?" ? "U" : f.worktree;
    const cls = { M: "git-modified", A: "git-added", D: "git-deleted", R: "git-renamed", U: "git-untracked", "!": "git-conflict" }[letter] ?? "git-modified";
    const dir = relativePath(root, dirname(f.path));
    const row = h(
      "div",
      { class: `tree-row scm-file ${cls}`, title: `${f.path} • ${STATUS_TEXT[letter] ?? letter}${f.orig_path ? ` (from ${basename(f.orig_path)})` : ""}` },
      fileIcon(basename(f.path)),
      h("span", { class: `tree-label${letter === "D" ? " struck" : ""}`, text: basename(f.path) }),
      h("span", { class: "tree-desc", text: dir === dirname(f.path) ? "" : dir }),
      h(
        "span",
        { class: "row-actions" },
        this.action("file", "Open File", () => editors.open(f.path)),
        kind === "staged"
          ? this.action("remove", "Unstage Changes", () => this.run(() => g.unstage([f.path])))
          : this.action("discard", "Discard Changes", () => this.discard([f])),
        kind !== "staged" ? this.action("add", "Stage Changes", () => this.run(() => g.stage([f.path]))) : null,
      ),
      h("span", { class: `scm-letter ${cls}`, text: letter }),
    );
    row.addEventListener("click", () => {
      if (letter === "D") return;
      openDiff(f, kind === "staged");
    });
    return row;
  }

  private async run(fn: () => Promise<unknown>) {
    try {
      await fn();
    } catch (e) {
      await message(errorMessage(e), { title: "Git", kind: "error" });
    }
  }

  private async discard(files: g.GitFile[]) {
    const untracked = files.filter((f) => f.index === "?").length;
    const what = files.length === 1 ? `'${basename(files[0].path)}'` : `${files.length} files`;
    const ok = await ask(
      untracked
        ? `Are you sure you want to DELETE ${untracked === files.length ? what : `${untracked} untracked file(s)`} and discard the changes in the others?\n\nThis is IRREVERSIBLE!`
        : `Are you sure you want to discard the changes in ${what}?\n\nThis is IRREVERSIBLE!`,
      { title: "Discard Changes", kind: "warning", okLabel: untracked ? "Delete / Discard" : "Discard", cancelLabel: "Cancel" },
    );
    if (ok) await this.run(() => g.discard(files));
  }

  async commit() {
    const msg = this.message.value.trim();
    if (!msg) {
      this.message.focus();
      this.message.classList.add("scm-message-error");
      setTimeout(() => this.message.classList.remove("scm-message-error"), 1200);
      return;
    }
    await editors.saveAll();
    try {
      if (!g.stagedFiles().length) {
        const changes = g.changedFiles();
        if (!changes.length) return void message("There are no changes to commit.", { title: "Git", kind: "info" });
        // VS Code's "smart commit": offer to stage everything.
        const ok = await ask("There are no staged changes to commit.\n\nWould you like to stage all your changes and commit them directly?", {
          title: "Commit",
          kind: "info",
          okLabel: "Stage All & Commit",
          cancelLabel: "Cancel",
        });
        if (!ok) return;
        await g.stage(changes.map((f) => f.path));
      }
      await g.commit(msg);
      this.message.value = "";
    } catch (e) {
      await message(errorMessage(e), { title: "Commit failed", kind: "error" });
    }
  }

  private moreMenu(e: MouseEvent) {
    const r = (e.currentTarget as HTMLElement).getBoundingClientRect();
    const run = (fn: () => Promise<unknown>) => () => this.run(fn);
    showMenu(
      [
        { label: "Pull", action: run(() => g.pull()) },
        { label: "Push", action: run(() => g.push()) },
        { label: "Sync (Pull, then Push)", action: run(() => g.sync()) },
        { label: "Fetch", action: run(() => g.fetch()) },
        "-",
        { label: "Commit Staged (Amend)", action: run(async () => this.message.value.trim() && (await g.commit(this.message.value.trim(), true), (this.message.value = ""))) },
        "-",
        { label: "Stage All Changes", action: run(() => g.stage(g.changedFiles().map((f) => f.path))) },
        { label: "Unstage All Changes", action: run(() => g.unstage(g.stagedFiles().map((f) => f.path))) },
        { label: "Discard All Changes", action: () => this.discard(g.changedFiles()) },
      ],
      r.left,
      r.bottom,
    );
  }
}

// ------------------------------------------------------------------ diff viewer

/** A diff shown as an editor tab (Source Control, Compare, files changed on disk), like VS Code. */
interface TextDiffTab {
  tab: ExtraTab;
  editor: monaco.editor.IStandaloneDiffEditor;
  /** Models created for this diff (disposed with it); a live document model isn't in here. */
  owned: monaco.editor.ITextModel[];
  title: HTMLElement;
  openBtn: HTMLElement;
  open?: () => void;
  modified: monaco.editor.ITextModel;
}
const textDiffs = new Map<string, TextDiffTab>();
// A diff whose right side is an open document closes with that document (before its model goes).
editors.onWillClose((doc) => {
  for (const [key, d] of textDiffs) if (d.modified === doc.model) disposeDiff(key);
});

function disposeDiff(key: string) {
  const d = textDiffs.get(key);
  if (!d) return;
  textDiffs.delete(key);
  d.editor.setModel(null);
  d.editor.dispose();
  d.owned.forEach((m) => m.dispose());
  editors.removeExtraTab(d.tab);
}

/** Close the active diff tab (or the last one opened). */
export function closeDiff() {
  const active = [...textDiffs.entries()].find(([, d]) => editors.activeExtra === d.tab || editors.activeRight === d.tab);
  const key = active?.[0] ?? [...textDiffs.keys()].pop();
  if (key) disposeDiff(key);
}

/**
 * Show changes of a file side by side: working tree vs index (unstaged),
 * or index vs HEAD (staged), like VS Code.
 */
export async function openDiff(f: g.GitFile, staged: boolean) {
  const root = g.gitStatus()?.root ?? "";
  const lang = languageForPath(f.path);
  // Left side: HEAD for staged changes, the index for unstaged ones.
  const left = (await invoke<string | null>("git_show", { root, rev: staged ? "HEAD" : "", path: f.path })) ?? "";
  let right: monaco.editor.ITextModel | string;
  if (staged) right = (await invoke<string | null>("git_show", { root, rev: "", path: f.path })) ?? "";
  else {
    // Working tree: the open editor model (live, editable) or the file on disk.
    const doc = editors.findByPath(f.path);
    if (doc) right = doc.model;
    else {
      const file = await api.readTextFile(f.path).catch(() => null);
      if (!file) {
        // An untracked folder with its own .git (a nested repository) is listed as one entry.
        const isFolder = await api.readDir(f.path.replace(/[\\/]$/, "")).then(() => true, () => false);
        if (isFolder) {
          message(`${basename(f.path.replace(/[\\/]$/, ""))} is a folder with its own Git repository (or an untracked folder), so it has no diff. Open it as a folder, or add it as a submodule, to see its changes.`, { title: "Source Control", kind: "info" });
          return;
        }
      }
      right = file?.content ?? "";
    }
  }
  showTextDiff({
    key: `git:${staged ? "staged" : "working"}:${f.path.toLowerCase()}`,
    title: `${basename(f.path)} (${staged ? "Index ↔ HEAD" : "Working Tree ↔ Index"})`,
    tabTitle: `${basename(f.path)} (${staged ? "Index" : "Working Tree"})`,
    original: left,
    modified: right,
    language: lang,
    readOnly: staged || typeof right === "string",
    open: () => editors.open(f.path),
  });
}

/**
 * Side-by-side diff in an editor tab. `modified` may be a live document model (edits in the diff
 * go straight to the document, Ctrl+S saves it) or plain text. Opening the same `key` again
 * refreshes that tab instead of adding one.
 */
export function showTextDiff(o: { key?: string; title: string; tabTitle?: string; original: string; modified: monaco.editor.ITextModel | string; language: string; readOnly: boolean; open?: () => void }) {
  const key = o.key ?? o.title;
  let d = textDiffs.get(key);
  if (!d) {
    const host = h("div", { class: "diff-tab-editor" });
    const title = h("span", { class: "diff-tab-title" });
    const inline = h("button", { class: "icon-button", title: "Toggle Inline View", text: "⇄" });
    const openBtn = h("button", { class: "icon-button", title: "Open File" }, icon("file"));
    const el = h("div", { class: "diff-tab" }, h("div", { class: "diff-tab-toolbar" }, title, h("span", { class: "spacer" }), inline, openBtn), host);
    const editor = monaco.editor.createDiffEditor(host, {
      automaticLayout: true,
      readOnly: false,
      originalEditable: false,
      renderSideBySide: true,
      fontFamily: settings.fontFamily,
      fontSize: settings.fontSize,
      ignoreTrimWhitespace: false,
    });
    let sideBySide = true;
    inline.addEventListener("click", () => {
      sideBySide = !sideBySide;
      editor.updateOptions({ renderSideBySide: sideBySide });
    });
    const created: TextDiffTab = {
      editor,
      owned: [],
      title,
      openBtn,
      modified: null as unknown as monaco.editor.ITextModel,
      tab: {
        id: `textdiff:${key}`,
        title: o.tabTitle ?? o.title,
        el,
        onClose: () => disposeDiff(key),
        // Ctrl+S in the diff saves the document shown on the right.
        onSave: () => {
          const doc = editors.docs.find((x) => x.model === created.modified);
          return doc ? editors.save(doc) : true;
        },
        onVisibility: (visible) => {
          if (!visible) return;
          editor.layout();
          editor.getModifiedEditor().focus();
        },
      },
    };
    openBtn.addEventListener("click", () => created.open?.());
    d = created;
    textDiffs.set(key, d);
  }
  // New content (the file may have changed since the tab was opened).
  const oldOwned = d.owned;
  const original = monaco.editor.createModel(o.original, o.language);
  const modified = typeof o.modified === "string" ? monaco.editor.createModel(o.modified, o.language) : o.modified;
  d.owned = typeof o.modified === "string" ? [original, modified] : [original];
  d.modified = modified;
  d.editor.setModel({ original, modified });
  d.editor.updateOptions({ readOnly: o.readOnly });
  oldOwned.forEach((m) => m.dispose());
  d.title.textContent = o.title;
  d.open = o.open;
  d.openBtn.style.display = o.open ? "" : "none";
  if (editors.extraTabs.includes(d.tab)) editors.activateExtra(d.tab);
  else editors.addExtraTab(d.tab, true);
  // Jump to the first change once the diff is computed.
  const editor = d.editor;
  const once = editor.onDidUpdateDiff(() => {
    once.dispose();
    const first = editor.getLineChanges()?.[0];
    if (first) editor.getModifiedEditor().revealLineInCenter(Math.max(1, first.modifiedStartLineNumber || first.modifiedEndLineNumber || 1));
    editor.getModifiedEditor().focus();
  });
}
