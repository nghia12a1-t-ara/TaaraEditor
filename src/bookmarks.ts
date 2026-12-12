// Bookmarks like Notepad++: Ctrl+F2 or a click on a line number toggles, F2 / Shift+F2 go to
// the next / previous one in the file, and the bookmarked lines can be copied, cut, removed,
// inverted or set from a search ("Bookmark Lines Containing..."). Kept per file in the settings,
// so they survive restarts; the Bookmarks view (ui/bookmarks-view.ts) lists them for all files.
import { monaco } from "./monaco-setup";
import { editors, type Doc } from "./editor-manager";
import { saveSettings, settings } from "./settings";
import { showInputBox, showQuickPick } from "./ui/quickpick";

const ids = new WeakMap<monaco.editor.ITextModel, string[]>();
const listeners: (() => void)[] = [];
let marginOn = false;

const options = (): monaco.editor.IModelDecorationOptions => ({
  glyphMarginClassName: "bookmark-glyph",
  glyphMarginHoverMessage: { value: "Bookmark" },
  // Its own lane: a breakpoint on the same line stays visible.
  glyphMargin: { position: monaco.editor.GlyphMarginLane.Right },
  stickiness: monaco.editor.TrackedRangeStickiness.NeverGrowsWhenTypingAtEdges,
  overviewRuler: { color: "#3794ff", position: monaco.editor.OverviewRulerLane.Left },
  minimap: { color: "#3794ff", position: monaco.editor.MinimapPosition.Inline },
});

const storeKey = (doc: Doc) => doc.path?.toLowerCase() ?? null;

/** Bookmarked line numbers of a model, sorted. */
export function bookmarkedLines(model: monaco.editor.ITextModel): number[] {
  const lines = (ids.get(model) ?? []).map((id) => model.getDecorationRange(id)?.startLineNumber).filter((l): l is number => !!l);
  return [...new Set(lines)].sort((a, b) => a - b);
}

function setLines(doc: Doc, lines: number[]) {
  const model = doc.model;
  const max = model.getLineCount();
  const valid = [...new Set(lines.filter((l) => l >= 1 && l <= max))].sort((a, b) => a - b);
  ids.set(model, model.deltaDecorations(ids.get(model) ?? [], valid.map((l) => ({ range: new monaco.Range(l, 1, l, 1), options: options() }))));
  if (valid.length && !marginOn) {
    marginOn = true;
    editors.updateOptions({ glyphMargin: true });
  }
  persist(doc);
  listeners.forEach((l) => l());
}

/** Store the current lines (they move with edits) in the settings. */
function persist(doc: Doc) {
  const key = storeKey(doc);
  // Not restored yet (a "docs" listener such as the session save can run before ours):
  // storing its empty list now would delete the stored bookmarks of a file being opened.
  if (!key || doc.model.isDisposed() || !ids.has(doc.model)) return;
  const lines = bookmarkedLines(doc.model);
  if (lines.length) settings.bookmarks[key] = { path: doc.path!, lines };
  else delete settings.bookmarks[key];
  saveSettings();
}

export function flushBookmarks() {
  editors.docs.forEach(persist);
}

const target = () => {
  const doc = editors.active;
  return doc ? { doc, editor: editors.editor } : null;
};

/** Toggle one line of the model shown in `editor` (a click on its line number). */
export function toggleBookmarkAt(editor: monaco.editor.ICodeEditor, line: number) {
  const doc = editors.docs.find((d) => d.model === editor.getModel());
  if (!doc) return;
  const current = new Set(bookmarkedLines(doc.model));
  if (!current.delete(line)) current.add(line);
  setLines(doc, [...current]);
}

export function toggleBookmark() {
  const t = target();
  if (!t) return;
  const sel = t.editor.getSelections() ?? [];
  const lines = [...new Set(sel.map((s) => s.positionLineNumber))];
  const current = new Set(bookmarkedLines(t.doc.model));
  const allSet = lines.every((l) => current.has(l));
  lines.forEach((l) => (allSet ? current.delete(l) : current.add(l)));
  setLines(t.doc, [...current]);
}

function goTo(editor: monaco.editor.ICodeEditor, line: number) {
  editor.setPosition({ lineNumber: line, column: 1 });
  editor.revealLineInCenterIfOutsideViewport(line);
  editor.focus();
}

/** F2 / Shift+F2: next or previous bookmark in the file, wrapping around. */
export function nextBookmark(dir: 1 | -1) {
  const t = target();
  if (!t) return;
  const lines = bookmarkedLines(t.doc.model);
  if (!lines.length) return;
  const cur = t.editor.getPosition()?.lineNumber ?? 1;
  const next = dir > 0 ? (lines.find((l) => l > cur) ?? lines[0]) : ([...lines].reverse().find((l) => l < cur) ?? lines[lines.length - 1]);
  goTo(t.editor, next);
}

export function clearBookmarks() {
  const t = target();
  if (t) setLines(t.doc, []);
}

export function inverseBookmarks() {
  const t = target();
  if (!t) return;
  const set = new Set(bookmarkedLines(t.doc.model));
  const all = Array.from({ length: t.doc.model.getLineCount() }, (_, i) => i + 1);
  setLines(t.doc, all.filter((l) => !set.has(l)));
}

/** Bookmark every line containing a text or matching a regular expression (/.../ form). */
export async function bookmarkMatching() {
  const t = target();
  if (!t) return;
  const selected = t.editor.getModel()?.getValueInRange(t.editor.getSelection()!) ?? "";
  const query = await showInputBox({
    prompt: "Bookmark lines containing this text (or /regular expression/i). Press Enter to confirm.",
    value: selected.includes("\n") ? "" : selected,
    validate: (v) => {
      if (!v) return "Type a text to search for";
      const m = /^\/(.+)\/([a-z]*)$/.exec(v);
      if (m) {
        try {
          new RegExp(m[1], m[2]);
        } catch (e) {
          return String(e instanceof Error ? e.message : e);
        }
      }
      return null;
    },
  });
  if (!query) return;
  const m = /^\/(.+)\/([a-z]*)$/.exec(query);
  const test = m ? ((re: RegExp) => (s: string) => re.test(s))(new RegExp(m[1], m[2].replace("g", ""))) : (s: string) => s.includes(query);
  const model = t.doc.model;
  const lines = new Set(bookmarkedLines(model));
  for (let l = 1; l <= model.getLineCount(); l++) if (test(model.getLineContent(l))) lines.add(l);
  setLines(t.doc, [...lines]);
}

/** Copy, cut or remove the bookmarked lines, or remove the others (Notepad++'s Search → Bookmark). */
export async function bookmarkedLinesAction(action: "copy" | "cut" | "remove" | "removeUnmarked") {
  const t = target();
  if (!t) return;
  const model = t.doc.model;
  const marked = bookmarkedLines(model);
  if (!marked.length) return;
  const eol = model.getEOL();
  if (action === "copy" || action === "cut") await navigator.clipboard.writeText(marked.map((l) => model.getLineContent(l)).join(eol) + eol);
  if (action === "copy") return;
  const set = new Set(marked);
  const count = model.getLineCount();
  const drop = action === "removeUnmarked" ? Array.from({ length: count }, (_, i) => i + 1).filter((l) => !set.has(l)) : marked;
  if (!drop.length) return;
  // Delete whole lines, one edit per block of consecutive lines (edits must not overlap).
  const blocks: [number, number][] = [];
  for (const l of drop) {
    const last = blocks[blocks.length - 1];
    if (last && last[1] === l - 1) last[1] = l;
    else blocks.push([l, l]);
  }
  const edits = blocks.map(([a, b]) => ({
    range:
      b < count
        ? new monaco.Range(a, 1, b + 1, 1)
        : a > 1
          ? new monaco.Range(a - 1, model.getLineMaxColumn(a - 1), b, model.getLineMaxColumn(b)) // the last line: take the break before it
          : new monaco.Range(1, 1, b, model.getLineMaxColumn(b)),
    text: "",
  }));
  t.editor.pushUndoStop();
  t.editor.executeEdits("taara.bookmarks", edits);
  t.editor.pushUndoStop();
  // Lines that remain keep their bookmarks (the decorations moved with the edit).
  setLines(t.doc, action === "removeUnmarked" ? bookmarkedLines(model) : []);
}

/** Quick pick of the bookmarks of all open files. */
export async function listBookmarks() {
  const items = editors.docs.flatMap((doc) =>
    bookmarkedLines(doc.model).map((line) => ({
      label: `${doc.title}:${line}`,
      description: doc.model.getLineContent(line).trim().slice(0, 120),
      value: { doc, line },
    })),
  );
  const picked = await showQuickPick(items, { placeholder: items.length ? "Go to bookmark" : "No bookmarks in the open files (Ctrl+F2 adds one)" });
  if (!picked || !editors.docs.includes(picked.doc)) return;
  editors.activate(picked.doc);
  goTo(editors.editor, picked.line);
}

export interface BookmarkFile {
  /** Settings key (lower-cased path), or `untitled:<title>` for an unsaved new file. */
  key: string;
  path: string | null;
  title: string;
  /** Open file: its document (lines follow edits, text is known). */
  doc: Doc | null;
  lines: { line: number; text: string | null }[];
}

/** Bookmarks of every file: the open ones (live) and the stored ones of closed files. */
export function allBookmarks(): BookmarkFile[] {
  const out: BookmarkFile[] = [];
  const seen = new Set<string>();
  for (const doc of editors.docs) {
    const key = storeKey(doc) ?? `untitled:${doc.title}`;
    seen.add(key);
    const lines = bookmarkedLines(doc.model);
    if (lines.length) out.push({ key, path: doc.path, title: doc.title, doc, lines: lines.map((line) => ({ line, text: doc.model.getLineContent(line) })) });
  }
  for (const [key, b] of Object.entries(settings.bookmarks)) {
    if (seen.has(key) || !b.lines.length) continue;
    out.push({ key, path: b.path, title: b.path.split(/[\\/]/).pop() ?? b.path, doc: null, lines: b.lines.map((line) => ({ line, text: null })) });
  }
  return out;
}

/** Remove one bookmark (`line`) or all bookmarks of a file. */
export function removeBookmarks(f: BookmarkFile, line?: number) {
  const doc = f.doc && editors.docs.includes(f.doc) ? f.doc : null;
  if (doc) return setLines(doc, line === undefined ? [] : bookmarkedLines(doc.model).filter((l) => l !== line));
  const stored = settings.bookmarks[f.key];
  if (!stored) return;
  stored.lines = line === undefined ? [] : stored.lines.filter((l) => l !== line);
  if (!stored.lines.length) delete settings.bookmarks[f.key];
  saveSettings();
  listeners.forEach((l) => l());
}

/** Remove the bookmarks of every file, open or not. */
export function clearAllBookmarks() {
  for (const doc of editors.docs) if (bookmarkedLines(doc.model).length) setLines(doc, []);
  for (const key of Object.keys(settings.bookmarks)) delete settings.bookmarks[key];
  saveSettings();
  listeners.forEach((l) => l());
}

/** Open the file of a bookmark (if needed) and put the cursor on its line. */
export async function goToBookmark(f: BookmarkFile, line: number) {
  const doc = f.doc && editors.docs.includes(f.doc) ? f.doc : null;
  if (doc) {
    editors.activate(doc);
    goTo(editors.editor, line);
  } else if (f.path) {
    // Opening restores the stored bookmarks (initBookmarks).
    await editors.open(f.path, { line, column: 1 });
  }
}

export function hasBookmarks() {
  const doc = editors.active;
  return !!doc && bookmarkedLines(doc.model).length > 0;
}

export function onBookmarksChange(l: () => void) {
  listeners.push(l);
}

export function initBookmarks() {
  // Files opened (or restored) get their stored bookmarks back.
  const restore = () => {
    for (const doc of editors.docs) {
      if (ids.has(doc.model)) continue;
      const key = storeKey(doc);
      const stored = key ? settings.bookmarks[key] : undefined;
      if (stored?.lines.length) setLines(doc, stored.lines);
      else ids.set(doc.model, []);
    }
  };
  editors.on("docs", restore);
  restore();
  // A click on a line number toggles a bookmark. On mouse up, so dragging over the line
  // numbers still selects lines.
  editors.onEachEditor((ed) => {
    let down: number | null = null;
    ed.onMouseDown((e) => {
      down = null;
      const ev = e.event;
      if (!settings.editor.bookmarkOnLineNumberClick || e.target.type !== monaco.editor.MouseTargetType.GUTTER_LINE_NUMBERS || !e.target.position) return;
      if (!ev.leftButton || ev.shiftKey || ev.ctrlKey || ev.altKey || ev.metaKey || ev.detail > 1) return;
      down = e.target.position.lineNumber;
    });
    ed.onMouseUp((e) => {
      const line = down;
      down = null;
      if (line === null || e.target.type !== monaco.editor.MouseTargetType.GUTTER_LINE_NUMBERS || e.target.position?.lineNumber !== line) return;
      toggleBookmarkAt(ed, line);
      // The click also selected the whole line: leave just the cursor there.
      ed.setPosition({ lineNumber: line, column: 1 });
    });
  });
  // Lines move with edits: store where they are now when a file is saved.
  editors.onSaved((path) => {
    const doc = editors.findByPath(path);
    if (doc) persist(doc);
  });
}
