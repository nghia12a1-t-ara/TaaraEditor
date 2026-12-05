// Notepad++-style line, case and blank operations (Edit menu). They work on the selected
// lines, or on the whole document when nothing spanning lines is selected; one undo step.
import { monaco } from "./monaco-setup";

export type LineOp =
  | "sortAsc"
  | "sortDesc"
  | "sortAscIgnoreCase"
  | "sortNumAsc"
  | "sortNumDesc"
  | "reverse"
  | "removeDuplicates"
  | "removeConsecutiveDuplicates"
  | "removeEmpty"
  | "removeBlank"
  | "trimLeading"
  | "trimBoth"
  | "tabsToSpaces"
  | "invertCase"
  | "eolToSpace";

const collator = new Intl.Collator(undefined, { sensitivity: "variant" });
const collatorNoCase = new Intl.Collator(undefined, { sensitivity: "base" });
/** The number a line starts with (after blanks), for numeric sorts; lines without one go last. */
const leadingNumber = (s: string) => {
  const m = /^\s*([-+]?(?:\d+\.?\d*|\.\d+)(?:e[-+]?\d+)?)/i.exec(s);
  return m ? Number(m[1]) : NaN;
};
const byNumber = (dir: 1 | -1) => (a: string, b: string) => {
  const x = leadingNumber(a);
  const y = leadingNumber(b);
  if (Number.isNaN(x) || Number.isNaN(y)) return Number.isNaN(x) === Number.isNaN(y) ? 0 : Number.isNaN(x) ? 1 : -1;
  return (x - y) * dir;
};

/** Expand tabs to spaces, keeping columns aligned to tab stops. */
function expandTabs(line: string, tabSize: number) {
  if (!line.includes("\t")) return line;
  let out = "";
  for (const ch of line) {
    if (ch === "\t") out += " ".repeat(tabSize - (out.length % tabSize));
    else out += ch;
  }
  return out;
}

const invert = (s: string) => [...s].map((c) => (c === c.toUpperCase() ? c.toLowerCase() : c.toUpperCase())).join("");

/** Pure transformation of a block of lines (exported for tests). */
export function transformLines(op: LineOp, lines: string[], tabSize = 4): string[] {
  switch (op) {
    case "sortAsc":
      return [...lines].sort(collator.compare);
    case "sortDesc":
      return [...lines].sort((a, b) => collator.compare(b, a));
    case "sortAscIgnoreCase":
      return [...lines].sort(collatorNoCase.compare);
    case "sortNumAsc":
      return [...lines].sort(byNumber(1));
    case "sortNumDesc":
      return [...lines].sort(byNumber(-1));
    case "reverse":
      return [...lines].reverse();
    case "removeDuplicates": {
      const seen = new Set<string>();
      return lines.filter((l) => !seen.has(l) && (seen.add(l), true));
    }
    case "removeConsecutiveDuplicates":
      return lines.filter((l, i) => i === 0 || l !== lines[i - 1]);
    case "removeEmpty":
      return lines.filter((l) => l.length > 0);
    case "removeBlank":
      return lines.filter((l) => l.trim().length > 0);
    case "trimLeading":
      return lines.map((l) => l.replace(/^[ \t]+/, ""));
    case "trimBoth":
      return lines.map((l) => l.replace(/^[ \t]+|[ \t]+$/g, ""));
    case "tabsToSpaces":
      return lines.map((l) => expandTabs(l, tabSize));
    case "invertCase":
      return lines.map(invert);
    case "eolToSpace":
      return [lines.join(" ")];
  }
}

/** Invert the case of the selected text (every selection; nothing when nothing is selected). */
export function invertCaseSelections(editor: monaco.editor.ICodeEditor) {
  const model = editor.getModel();
  const sels = (editor.getSelections() ?? []).filter((s) => !s.isEmpty());
  if (!model || !sels.length) return;
  editor.pushUndoStop();
  editor.executeEdits(
    "taara.lineops",
    sels.map((s) => ({ range: s, text: invert(model.getValueInRange(s)) })),
    sels,
  );
  editor.pushUndoStop();
}

/**
 * Apply `op` to the lines of the primary selection (a selection ending at column 1 doesn't
 * include that last line, like VS Code), or to the whole document. A final empty line (the
 * newline at the end of the file) is left alone so sorting doesn't move it to the top.
 */
export function applyLineOp(editor: monaco.editor.ICodeEditor, op: LineOp) {
  const model = editor.getModel();
  const sel = editor.getSelection();
  if (!model || !sel) return;
  let start = 1;
  let end = model.getLineCount();
  const multiLine = sel.startLineNumber !== sel.endLineNumber;
  if (multiLine) {
    start = sel.startLineNumber;
    end = sel.endColumn === 1 ? sel.endLineNumber - 1 : sel.endLineNumber;
  }
  if (!multiLine && end > 1 && model.getLineLength(end) === 0) end--;
  const lines: string[] = [];
  for (let l = start; l <= end; l++) lines.push(model.getLineContent(l));
  const result = transformLines(op, lines, model.getOptions().tabSize);
  if (result.length === lines.length && result.every((l, i) => l === lines[i])) return;
  const range = new monaco.Range(start, 1, end, model.getLineMaxColumn(end));
  // Removing every line of the block: also remove its line break.
  const text = result.join(model.getEOL());
  const editRange = result.length === 0 && end < model.getLineCount() ? new monaco.Range(start, 1, end + 1, 1) : range;
  editor.pushUndoStop();
  editor.executeEdits("taara.lineops", [{ range: editRange, text, forceMoveMarkers: true }]);
  editor.pushUndoStop();
  if (multiLine && result.length) {
    const last = start + result.length - 1;
    editor.setSelection(new monaco.Range(start, 1, last, model.getLineMaxColumn(last)));
  }
}
