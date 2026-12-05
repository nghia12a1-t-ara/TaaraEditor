// Notepad++-style line, case and blank operations (Edit menu). They work on the selected
// lines, or on the whole document when nothing spanning lines is selected; one undo step.
import { monaco } from "./monaco-setup";
import { invert, transformLines, type LineOp } from "./line-transform";

export type { LineOp };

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
