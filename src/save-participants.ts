// Changes made to a document just before it is written, like VS Code's save participants:
// format on save, trim trailing whitespace, final newline rules, .editorconfig line endings.
// .editorconfig properties win over the settings for the files they cover.
import { monaco } from "./monaco-setup";
import { editors, type Doc, type SaveOptions } from "./editor-manager";
import { settings } from "./settings";

/** Markdown uses two trailing spaces as a line break: never trim those files (VS Code does the same by default). */
const keepsTrailingSpaces = (doc: Doc) => doc.model.getLanguageId() === "markdown";

function edit(doc: Doc, edits: monaco.editor.IIdentifiedSingleEditOperation[]) {
  if (!edits.length) return;
  const ed = editors.editorShowing(doc);
  const before = ed?.getSelections() ?? [];
  doc.model.pushEditOperations(before, edits, () => null);
}

async function formatDocument(doc: Doc) {
  const ed = editors.editorShowing(doc);
  const action = ed?.getAction("editor.action.formatDocument");
  if (!action?.isSupported()) return; // no formatter for this language
  // A slow or stuck formatter must not block saving.
  await Promise.race([action.run(), new Promise((r) => setTimeout(r, 3000))]);
}

function trimTrailingWhitespace(doc: Doc) {
  const model = doc.model;
  const edits: monaco.editor.IIdentifiedSingleEditOperation[] = [];
  for (let l = 1; l <= model.getLineCount(); l++) {
    const text = model.getLineContent(l);
    const m = /[ \t]+$/.exec(text);
    if (m) edits.push({ range: new monaco.Range(l, m.index + 1, l, text.length + 1), text: null });
  }
  edit(doc, edits);
}

/** Keep exactly one line break at the end (only removes extra empty lines). */
function trimFinalNewlines(doc: Doc) {
  const model = doc.model;
  let last = model.getLineCount();
  while (last > 1 && model.getLineLength(last) === 0 && model.getLineLength(last - 1) === 0) last--;
  if (last === model.getLineCount()) return;
  edit(doc, [{ range: new monaco.Range(last, 1, model.getLineCount(), 1), text: null }]);
}

function insertFinalNewline(doc: Doc) {
  const model = doc.model;
  const last = model.getLineCount();
  if (model.getLineLength(last) === 0) return;
  edit(doc, [{ range: new monaco.Range(last, model.getLineMaxColumn(last), last, model.getLineMaxColumn(last)), text: model.getEOL() }]);
}

async function participate(doc: Doc, opts: SaveOptions) {
  const ec = doc.editorConfig ?? {};
  const files = settings.files;
  doc.model.pushStackElement();
  // VS Code doesn't format on automatic saves: the code would move while typing.
  if (settings.editor.formatOnSave && !opts.auto) await formatDocument(doc);
  if ((ec.trimTrailingWhitespace ?? files.trimTrailingWhitespace) && !keepsTrailingSpaces(doc)) trimTrailingWhitespace(doc);
  if (files.trimFinalNewlines) trimFinalNewlines(doc);
  if (ec.insertFinalNewline ?? files.insertFinalNewline) insertFinalNewline(doc);
  if (ec.eol && doc.model.getEOL() !== ec.eol) doc.model.pushEOL(ec.eol === "\r\n" ? monaco.editor.EndOfLineSequence.CRLF : monaco.editor.EndOfLineSequence.LF);
  doc.model.pushStackElement();
}

export function initSaveParticipants() {
  editors.onWillSave(participate);
}
