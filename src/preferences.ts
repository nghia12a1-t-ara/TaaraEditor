// Monaco editor options from the user's settings (Settings UI). Pure: callers apply the result
// with editors.updateOptions() so both editor groups get it.
import type { monaco } from "./monaco-setup";
import { settings } from "./settings";

type Options = monaco.editor.IEditorOptions & monaco.editor.IGlobalEditorOptions;

export function editorPrefOptions(): Options {
  const e = settings.editor;
  return {
    fontFamily: settings.fontFamily,
    fontSize: settings.fontSize,
    tabSize: settings.tabSize,
    insertSpaces: settings.insertSpaces,
    wordWrap: settings.wordWrap ? "on" : "off",
    renderWhitespace: settings.renderWhitespace ? "all" : "selection",
    minimap: { enabled: settings.minimap },
    rulers: e.rulers,
    lineNumbers: e.lineNumbers,
    renderLineHighlight: e.renderLineHighlight,
    cursorStyle: e.cursorStyle,
    cursorBlinking: e.cursorBlinking,
    fontLigatures: e.fontLigatures,
    stickyScroll: { enabled: e.stickyScroll },
    bracketPairColorization: { enabled: e.bracketPairColorization },
    scrollBeyondLastLine: e.scrollBeyondLastLine,
    smoothScrolling: e.smoothScrolling,
    mouseWheelZoom: e.mouseWheelZoom,
    multiCursorModifier: e.multiCursorModifier,
    autoClosingBrackets: e.autoClosingBrackets,
    formatOnPaste: e.formatOnPaste,
  };
}

/** End of line for new files. */
export function newFileEol(): "\n" | "\r\n" {
  const eol = settings.files.eol;
  return eol === "auto" ? "\r\n" : eol;
}
