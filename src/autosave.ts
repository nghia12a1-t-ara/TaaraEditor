// Auto Save (files.autoSave), like VS Code: after a delay, when the editor loses focus to
// another tab, or when the window loses focus. Only files with a path; untitled tabs are
// covered by hot exit. Automatic saves never ask questions: a failure is shown once.
import { editors, type Doc } from "./editor-manager";
import { settings } from "./settings";
import { notify } from "./ui/notifications";

let timer: number | undefined;
/** Error already shown for a document, so a failing auto save doesn't nag every second. */
const shown = new WeakMap<Doc, string>();

async function saveDoc(doc: Doc) {
  if (!doc.path || doc.deleted || doc.conflictStamp || !editors.isDirty(doc) || !editors.docs.includes(doc)) return;
  const ok = await editors.save(doc, { auto: true });
  if (!ok && doc.autoSaveError && shown.get(doc) !== doc.autoSaveError) {
    shown.set(doc, doc.autoSaveError);
    notify({ severity: "warning", message: `Auto Save could not save ${doc.title}: ${doc.autoSaveError}` });
  }
}

export async function saveDirty() {
  for (const doc of editors.dirtyDocs) await saveDoc(doc);
}

export function initAutoSave() {
  editors.on("content", () => {
    window.clearTimeout(timer);
    if (settings.files.autoSave !== "afterDelay") return;
    timer = window.setTimeout(() => void saveDirty(), Math.max(100, settings.files.autoSaveDelay));
  });
  // onFocusChange: leaving a document (another tab or group) saves it.
  let previous: Doc | null = editors.active;
  editors.on("active", () => {
    const now = editors.active;
    if (previous && previous !== now && settings.files.autoSave === "onFocusChange") void saveDoc(previous);
    previous = now;
  });
  window.addEventListener("blur", () => {
    if (settings.files.autoSave === "onFocusChange" || settings.files.autoSave === "onWindowChange") void saveDirty();
  });
}
