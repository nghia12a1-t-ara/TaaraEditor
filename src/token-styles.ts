// Token styles like Notepad++ (right click → "Style all occurrences of token" / "Style one token"
// / "Clear style"): paint the selected text, or the word at the cursor, with one of five colors
// so it stands out while reading code. Decorations live on the model, so both editor groups
// showing a file see them, and they move with edits. Like Notepad++ they are not saved.
import { monaco } from "./monaco-setup";
import { editors } from "./editor-manager";
import { MenuId, MenuRegistry } from "monaco-editor/esm/vs/platform/actions/common/actions.js";

/** Notepad++'s default colors for styles 1–5, and an emoji square of about the same color for menus. */
export const TOKEN_STYLES = [
  { color: "#00ffff", swatch: "🟦", name: "1st" },
  { color: "#ff8000", swatch: "🟧", name: "2nd" },
  { color: "#ffff00", swatch: "🟨", name: "3rd" },
  { color: "#8000ff", swatch: "🟪", name: "4th" },
  { color: "#008000", swatch: "🟩", name: "5th" },
] as const;
const COUNT = TOKEN_STYLES.length;
// Huge files: Monaco would slow down with more decorations than this.
const MAX_MATCHES = 20000;

/** Decoration ids per model, one list per style. */
const ids = new WeakMap<monaco.editor.ITextModel, string[][]>();

const options = (n: number): monaco.editor.IModelDecorationOptions => ({
  className: `token-style token-style-${n + 1}`,
  stickiness: monaco.editor.TrackedRangeStickiness.NeverGrowsWhenTypingAtEdges,
  overviewRuler: { color: TOKEN_STYLES[n].color, position: monaco.editor.OverviewRulerLane.Center },
  minimap: { color: TOKEN_STYLES[n].color, position: monaco.editor.MinimapPosition.Inline },
});

const listsOf = (model: monaco.editor.ITextModel) => {
  let l = ids.get(model);
  if (!l) ids.set(model, (l = Array.from({ length: COUNT }, () => [])));
  return l;
};

const target = () => {
  const doc = editors.active;
  return doc ? { model: doc.model, editor: editors.editor } : null;
};

/** The token to style: the selection, or else the word at the cursor. */
function tokenAt(editor: monaco.editor.ICodeEditor, model: monaco.editor.ITextModel) {
  const sel = editor.getSelection();
  if (!sel) return null;
  if (!sel.isEmpty()) return { text: model.getValueInRange(sel), range: monaco.Range.lift(sel), word: false };
  const w = model.getWordAtPosition(sel.getPosition());
  if (!w) return null;
  return { text: w.word, range: new monaco.Range(sel.positionLineNumber, w.startColumn, sel.positionLineNumber, w.endColumn), word: true };
}

/** Put style `n` on `ranges`, taking any other style off the text they cover. */
function apply(model: monaco.editor.ITextModel, n: number, ranges: monaco.IRange[]) {
  const lists = listsOf(model);
  const hits = (r: monaco.IRange) => ranges.some((x) => monaco.Range.areIntersecting(r, x));
  for (let s = 0; s < COUNT; s++) {
    const drop = lists[s].filter((id) => {
      const r = model.getDecorationRange(id);
      return !r || hits(r);
    });
    if (drop.length) {
      model.deltaDecorations(drop, []);
      lists[s] = lists[s].filter((id) => !drop.includes(id));
    }
  }
  lists[n].push(...model.deltaDecorations([], ranges.map((range) => ({ range, options: options(n) }))));
}

/** Style every occurrence of the token (whole word, case sensitive when it is the word at the cursor). */
export function styleAllOccurrences(n: number) {
  const t = target();
  const tok = t && tokenAt(t.editor, t.model);
  if (!t || !tok) return;
  const separators = tok.word ? t.editor.getOption(monaco.editor.EditorOption.wordSeparators) : null;
  const matches = t.model.findMatches(tok.text, false, false, true, separators, false, MAX_MATCHES);
  apply(t.model, n, matches.map((m) => m.range));
}

/** Style only the selected text, or the word at the cursor. */
export function styleOneToken(n: number) {
  const t = target();
  const tok = t && tokenAt(t.editor, t.model);
  if (t && tok) apply(t.model, n, [tok.range]);
}

/** Remove style `n`, or every style when `n` is omitted. */
export function clearStyle(n?: number) {
  const t = target();
  if (!t) return;
  const lists = listsOf(t.model);
  for (let s = 0; s < COUNT; s++) {
    if (n !== undefined && s !== n) continue;
    t.model.deltaDecorations(lists[s], []);
    lists[s] = [];
  }
}

/** Styled ranges of the active file, sorted; only style `n` when given. */
function styledRanges(model: monaco.editor.ITextModel, n?: number) {
  const lists = listsOf(model);
  const out: monaco.Range[] = [];
  for (let s = 0; s < COUNT; s++) {
    if (n !== undefined && s !== n) continue;
    for (const id of lists[s]) {
      const r = model.getDecorationRange(id);
      if (r && !r.isEmpty()) out.push(r);
    }
  }
  return out.sort(monaco.Range.compareRangesUsingStarts);
}

export function hasTokenStyles(n?: number) {
  const t = target();
  return !!t && styledRanges(t.model, n).length > 0;
}

/** Jump to the next / previous styled text (any style), wrapping around, and select it. */
export function nextStyledToken(dir: 1 | -1) {
  const t = target();
  if (!t) return;
  const ranges = styledRanges(t.model);
  if (!ranges.length) return;
  const sel = t.editor.getSelection()!;
  const next =
    dir > 0
      ? (ranges.find((r) => monaco.Position.isBefore(sel.getEndPosition(), r.getStartPosition()) || (r.getStartPosition().equals(sel.getEndPosition()) && !r.equalsRange(sel))) ?? ranges[0])
      : ([...ranges].reverse().find((r) => monaco.Position.isBefore(r.getStartPosition(), sel.getStartPosition())) ?? ranges[ranges.length - 1]);
  t.editor.setSelection(next);
  t.editor.revealRangeInCenterIfOutsideViewport(next);
  t.editor.focus();
}

/** Copy the text of every styled range (one per line), like Notepad++'s "Copy Styled Text". */
export async function copyStyledText(n?: number) {
  const t = target();
  if (!t) return;
  const ranges = styledRanges(t.model, n);
  if (!ranges.length) return;
  const eol = t.model.getEOL();
  await navigator.clipboard.writeText(ranges.map((r) => t.model.getValueInRange(r)).join(eol));
}

/** The swatch colors as CSS (translucent, so text stays readable in light and dark themes). */
function injectCss() {
  const css = TOKEN_STYLES.map((s, i) => `.monaco-editor .token-style-${i + 1} { background-color: ${s.color}66; }`).join("\n");
  document.head.append(Object.assign(document.createElement("style"), { textContent: css }));
}

/**
 * Add the Notepad++ submenus to Monaco's editor context menu. `run` runs a Taara command by id
 * (so macros record it); the ids are the ones main.ts registers.
 */
export function initTokenStyles(run: (id: string) => void) {
  injectCss();
  const group = "1_modification_tokenstyle";
  const submenu = (id: string, title: string, order: number, items: { id: string; title: string }[]) => {
    // This Monaco has no `MenuId.for`; the constructor throws on a duplicate id, and init runs once.
    const menu = new MenuId(id);
    MenuRegistry.appendMenuItem(MenuId.EditorContext, { submenu: menu, title, group, order });
    items.forEach((item, i) => {
      // Monaco needs its own command to put an item in its menu: forward to the Taara command.
      monaco.editor.registerCommand(`taara.${item.id}`, () => run(item.id));
      MenuRegistry.appendMenuItem(menu, { command: { id: `taara.${item.id}`, title: item.title }, group: i < COUNT ? "1_styles" : "2_all", order: i });
    });
  };
  const perStyle = (prefix: string) => TOKEN_STYLES.map((s, i) => ({ id: `${prefix}${i + 1}`, title: `${s.swatch}  Using ${s.name} Style` }));
  submenu("taara.tokenStyle.allMenu", "Style all occurrences of token", 1, perStyle("tokenStyle.all"));
  submenu("taara.tokenStyle.oneMenu", "Style one token", 2, perStyle("tokenStyle.one"));
  submenu("taara.tokenStyle.clearMenu", "Clear style", 3, [
    ...TOKEN_STYLES.map((s, i) => ({ id: `tokenStyle.clear${i + 1}`, title: `${s.swatch}  Clear ${s.name} Style` })),
    { id: "tokenStyle.clearAll", title: "Clear all Styles" },
  ]);
}
