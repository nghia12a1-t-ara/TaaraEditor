// Macros, like Notepad++: record typing, editor commands (cursor moves, deletes, paste...) and
// Taara commands, play them back once, N times or until the end of the file, and save them.
// Mouse clicks are not recorded. Recording listens to Monaco's command service, which sees every
// command a key or menu runs in any editor (typing is the "type" command).
import { monaco } from "./monaco-setup";
import { editors } from "./editor-manager";
import { saveSettings, settings, type MacroStep } from "./settings";
import { notify } from "./ui/notifications";

export interface MacroDeps {
  /** Run a Taara command (exec in main.ts). */
  exec: (id: string) => unknown;
  /** Recording state changed (status bar indicator, menu checks). */
  onStateChange: (recording: boolean) => void;
}

let deps: MacroDeps;
let recording = false;
let playing = false;
let steps: MacroStep[] = [];
/** Inside a Taara command: Monaco commands it runs belong to it, not to the macro. */
let taaraDepth = 0;

/** Monaco commands that don't change the text or the cursor, or only open UI. */
const IGNORED = new Set([
  "setContext", "editor.action.triggerSuggest", "editor.action.triggerParameterHints", "acceptSelectedSuggestion", "acceptAlternativeSelectedSuggestion",
  "hideSuggestWidget", "selectNextSuggestion", "selectPrevSuggestion", "selectNextPageSuggestion", "selectPrevPageSuggestion", "toggleSuggestionDetails",
  "closeParameterHints", "showPrevParameterHint", "showNextParameterHint", "editor.action.showHover", "editor.action.quickCommand",
  "closeFindWidget", "closeReferenceSearch", "closeMarkersNavigation", "leaveSnippet", "cancelSelection", "removeSecondaryCursors",
  "editor.action.inlineSuggest.hide", "editor.action.inlineSuggest.trigger", "compositionStart", "compositionEnd",
  "editor.action.clipboardCopyAction", "editor.action.webvieweditor.copy",
]);

const TAARA_IGNORED = /^(macro\.|view\.commandPalette$|view\.keybindings$|view\.settings$)/;

function clone<T>(v: T): T {
  try {
    return v === undefined ? v : structuredClone(v);
  } catch {
    return v;
  }
}

function recordMonaco(id: string, args: unknown) {
  if (!recording || playing || taaraDepth > 0 || id.startsWith("_") || id.startsWith("workbench.") || IGNORED.has(id)) return;
  // Only commands aimed at a text editor (typing in the find box or a quick pick isn't one).
  if (!editors.editor.hasTextFocus() && !editors.editor.hasWidgetFocus()) return;
  const last = steps[steps.length - 1];
  if (id === "type" && typeof (args as any)?.text === "string") {
    const text = (args as any).text as string;
    if (last?.k === "type") last.text += text;
    else steps.push({ k: "type", text });
  } else if (id === "paste" && typeof (args as any)?.text === "string") steps.push({ k: "paste", text: (args as any).text });
  // Everything else, IME input included (Vietnamese Telex: replacePreviousChar / compositionType), replays as is.
  else steps.push({ k: "cmd", id, args: clone(args) });
}

/** Called by main.ts around every Taara command it runs. */
export async function runTaaraCommand(id: string, run: () => unknown) {
  const record = recording && !playing && taaraDepth === 0 && !TAARA_IGNORED.test(id);
  if (record) steps.push({ k: "taara", id });
  taaraDepth++;
  try {
    // Monaco commands triggered synchronously by the command are part of it.
    const r = run();
    return await r;
  } finally {
    taaraDepth--;
  }
}

export function initMacros(d: MacroDeps) {
  deps = d;
  const seen = new WeakSet<object>();
  editors.onEachEditor((ed) => {
    const service = (ed as any)._commandService;
    if (!service?.onDidExecuteCommand || seen.has(service)) return;
    seen.add(service);
    service.onDidExecuteCommand((e: { commandId: string; args: unknown[] }) => recordMonaco(e.commandId, e.args?.[0]));
  });
}

export const isRecording = () => recording;
export const hasMacro = () => settings.lastMacro.length > 0;

export function toggleRecording() {
  if (playing) return;
  if (!recording) {
    steps = [];
    recording = true;
    deps.onStateChange(true);
    return;
  }
  recording = false;
  deps.onStateChange(false);
  if (steps.length) {
    settings.lastMacro = steps;
    saveSettings();
  } else notify({ severity: "info", message: "Nothing was recorded: the last macro is unchanged." });
}

async function playOnce(macro: MacroStep[]) {
  for (const s of macro) {
    const ed = editors.editor;
    switch (s.k) {
      case "type":
        ed.trigger("macro", "type", { text: s.text });
        break;
      case "paste":
        ed.trigger("macro", "paste", { text: s.text });
        break;
      case "cmd":
        ed.trigger("macro", s.id, clone(s.args));
        break;
      case "taara":
        await deps.exec(s.id);
        break;
    }
  }
}

/** Play a macro `times` times, or (times = "eof") until the cursor stops moving forward or reaches the end of the file. */
export async function play(macro: MacroStep[] = settings.lastMacro, times: number | "eof" = 1) {
  if (recording) toggleRecording();
  const doc = editors.active;
  if (!doc || !macro.length || playing) return;
  playing = true;
  const ed = editors.editor;
  const model = doc.model;
  model.pushStackElement();
  // Monaco closes the undo step whenever the cursor moves after typing: hold that back so
  // the whole playback is one undo step (the instance method shadows the prototype's).
  const m = model as monaco.editor.ITextModel & { pushStackElement: () => void };
  m.pushStackElement = () => {};
  const started = Date.now();
  let runs = 0;
  try {
    ed.focus();
    for (;;) {
      if (editors.active !== doc) break; // the macro switched documents
      const before = model.getOffsetAt(ed.getPosition() ?? new monaco.Position(1, 1));
      await playOnce(macro);
      runs++;
      if (times !== "eof" ? runs >= times : false) break;
      if (times === "eof") {
        const pos = ed.getPosition();
        if (!pos) break;
        const after = model.getOffsetAt(pos);
        const end = model.getLineCount();
        if (after <= before || pos.lineNumber >= end && pos.column >= model.getLineMaxColumn(end)) break;
      }
      if (runs >= 100000 || Date.now() - started > 60000) {
        notify({ severity: "warning", message: `The macro was stopped after ${runs} runs.` });
        break;
      }
      // Let the window paint and stay responsive during long runs.
      if (runs % 200 === 0) await new Promise((r) => setTimeout(r, 0));
    }
  } finally {
    playing = false;
    delete (m as { pushStackElement?: unknown }).pushStackElement;
    model.pushStackElement();
  }
  return runs;
}

export function saveMacro(name: string, macro: MacroStep[] = settings.lastMacro) {
  settings.macros = [...settings.macros.filter((m) => m.name !== name), { name, steps: clone(macro) }].sort((a, b) => a.name.localeCompare(b.name));
  saveSettings();
}

export function deleteMacro(name: string) {
  settings.macros = settings.macros.filter((m) => m.name !== name);
  saveSettings();
}

/** A one-line summary of a macro for pickers. */
export function describeMacro(macro: MacroStep[]): string {
  const parts = macro.slice(0, 6).map((s) => (s.k === "type" ? JSON.stringify(s.text.length > 20 ? s.text.slice(0, 20) + "…" : s.text) : s.k === "paste" ? "paste" : s.id));
  return `${macro.length} step${macro.length === 1 ? "" : "s"}: ${parts.join(", ")}${macro.length > 6 ? ", …" : ""}`;
}
