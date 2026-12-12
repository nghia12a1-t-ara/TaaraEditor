// Bookmarks view (sidebar): the bookmarks of every file, open or not, grouped by file.
// A click jumps to the line (opening the file if needed); × removes a bookmark.
import { api, dirname, relativePath, samePath } from "../api";
import { allBookmarks, clearAllBookmarks, goToBookmark, onBookmarksChange, removeBookmarks, type BookmarkFile } from "../bookmarks";
import { editors } from "../editor-manager";
import { fileIcon } from "../file-icons";
import { settings } from "../settings";
import { h, icon, type icons } from "./dom";

export class BookmarksView {
  readonly el = h("div", { class: "view bookmarks-view" });
  private list = h("div", { class: "bookmarks-list", tabindex: "0" });
  private collapseBtn = h("button", { class: "icon-button", title: "Collapse All" }, icon("collapse"));
  private collapsed = new Set<string>();
  /** Text of closed files, to show the bookmarked lines (path -> lines). */
  private fileText = new Map<string, string[] | null>();
  private loading = new Set<string>();
  private timer = 0;

  constructor() {
    this.collapseBtn.addEventListener("click", () => {
      const files = allBookmarks();
      const allClosed = files.length > 0 && files.every((f) => this.collapsed.has(f.key));
      this.collapsed = allClosed ? new Set() : new Set(files.map((f) => f.key));
      this.render();
    });
    this.el.append(
      h(
        "div",
        { class: "view-header" },
        h("span", { class: "view-title", text: "BOOKMARKS" }),
        h(
          "div",
          { class: "view-actions" },
          this.action("refresh", "Refresh", () => {
            this.fileText.clear();
            this.render();
          }),
          this.action("clearAll", "Remove All Bookmarks", () => clearAllBookmarks()),
          this.collapseBtn,
        ),
      ),
      this.list,
    );
    // Lines move while typing: refresh shortly after edits, only while the view is on screen.
    const later = () => {
      window.clearTimeout(this.timer);
      this.timer = window.setTimeout(() => this.isShown() && this.render(), 150);
    };
    onBookmarksChange(later);
    editors.on("content", later);
    editors.on("docs", later);
    editors.onSaved((path) => this.fileText.delete(path));
  }

  private isShown() {
    return !!this.el.offsetParent;
  }

  private action(name: keyof typeof icons, title: string, fn: () => void) {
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

  render() {
    const files = allBookmarks().sort((a, b) => a.title.localeCompare(b.title) || (a.path ?? "").localeCompare(b.path ?? ""));
    const allClosed = files.length > 0 && files.every((f) => this.collapsed.has(f.key));
    this.collapseBtn.title = allClosed ? "Expand All" : "Collapse All";
    this.collapseBtn.replaceChildren(icon(allClosed ? "expandAll" : "collapse"));
    if (!files.length) {
      this.list.replaceChildren(
        h(
          "div",
          { class: "view-empty muted" },
          h("p", { text: "No bookmarks yet." }),
          h("p", { text: "Click a line number, or press Ctrl+F2, to bookmark a line. F2 / Shift+F2 jump between the bookmarks of a file." }),
        ),
      );
      return;
    }
    const root = settings.session.folder;
    const rows: HTMLElement[] = [];
    for (const f of files) {
      const closed = this.collapsed.has(f.key);
      const dir = f.path ? dirname(f.path) : "";
      const head = h(
        "div",
        { class: "tree-row bookmark-file", title: f.path ?? f.title },
        icon(closed ? "chevronRight" : "chevronDown", "twistie"),
        fileIcon(f.title),
        h("span", { class: "tree-label", text: f.title }),
        h("span", { class: "tree-desc", text: !f.path || (root && samePath(dir, root)) ? "" : relativePath(root, dir) }),
        h("span", { class: "row-actions" }, this.action("close", "Remove the Bookmarks of This File", () => removeBookmarks(f))),
        h("span", { class: "badge", text: String(f.lines.length) }),
      );
      head.addEventListener("click", () => {
        if (closed) this.collapsed.delete(f.key);
        else this.collapsed.add(f.key);
        this.render();
      });
      rows.push(head);
      if (closed) continue;
      const text = f.doc ? null : this.closedFileLines(f);
      for (const { line, text: live } of f.lines) {
        const content = (live ?? text?.[line - 1] ?? "").trim();
        const row = h(
          "div",
          { class: "tree-row bookmark-line", title: `${f.path ?? f.title}:${line}${content ? `\n${content}` : ""}` },
          h("span", { class: "bookmark-mark" }),
          h("span", { class: "bookmark-num", text: String(line) }),
          h("span", { class: "bookmark-text", text: content || (text === undefined ? "…" : "") }),
          h("span", { class: "row-actions" }, this.action("close", "Remove Bookmark", () => removeBookmarks(f, line))),
        );
        row.addEventListener("click", () => void goToBookmark(f, line));
        rows.push(row);
      }
    }
    const scroll = this.list.scrollTop;
    this.list.replaceChildren(...rows);
    this.list.scrollTop = scroll;
  }

  /** Lines of a closed file (read once, then cached); undefined while loading. */
  private closedFileLines(f: BookmarkFile): string[] | null | undefined {
    const path = f.path;
    if (!path) return null;
    if (this.fileText.has(path)) return this.fileText.get(path);
    if (!this.loading.has(path)) {
      this.loading.add(path);
      api
        .readTextFile(path)
        .then((r) => this.fileText.set(path, r.content.split(/\r?\n/)))
        .catch(() => this.fileText.set(path, null))
        .finally(() => {
          this.loading.delete(path);
          if (this.isShown()) this.render();
        });
    }
    return undefined;
  }
}
