// Files changed on disk while they have unsaved edits in Taara (another editor, git, a code
// generator such as STM32CubeMX, an AI agent): tell the user instead of silently keeping
// either version, and ask before a save would overwrite the newer file.
import { api, basename, errorMessage } from "./api";
import { editors, type Doc } from "./editor-manager";
import { languageForPath } from "./monaco-setup";
import { notify } from "./ui/notifications";
import { showTextDiff } from "./ui/scm-view";

/** Diff: the file on disk (left) against the unsaved document (right, editable). */
async function compareWithDisk(doc: Doc) {
  if (!doc.path) return;
  let disk: string;
  try {
    disk = (await api.readTextFile(doc.path)).content;
  } catch (e) {
    notify({ severity: "error", message: `Cannot read ${basename(doc.path)}: ${errorMessage(e)}` });
    return;
  }
  showTextDiff({
    title: `${doc.title} (On Disk ↔ Unsaved Changes)`,
    original: disk,
    modified: doc.model,
    language: languageForPath(doc.path),
    readOnly: false,
    open: () => editors.activate(doc),
  });
}

async function onConflict(doc: Doc) {
  const stamp = doc.conflictStamp;
  const choice = await notify({
    severity: "warning",
    message: `${doc.title} was changed on disk by another program, and it has unsaved changes in Taara.`,
    detail: "Compare the two versions, reload the file (your changes are discarded) or keep editing and save over it later.",
    items: ["Compare", "Reload from Disk", "Keep My Changes"],
  });
  // Saved, closed or changed again meanwhile: this notification is out of date.
  if (!editors.docs.includes(doc) || doc.conflictStamp !== stamp) return;
  if (choice === 0) await compareWithDisk(doc);
  else if (choice === 1) await editors.reloadFromDisk(doc);
}

async function onSaveConflict(doc: Doc): Promise<"overwrite" | "cancel"> {
  const choice = await notify({
    severity: "warning",
    modal: true,
    message: `${doc.title} was changed on disk since you opened it.`,
    detail: "Saving now replaces the newer version on disk with your content.",
    items: ["Overwrite", "Compare"],
  });
  if (choice === 0) return "overwrite";
  // Compare: nothing is saved; save again after reviewing the diff.
  if (choice === 1) await compareWithDisk(doc);
  return "cancel";
}

export function initFileConflicts() {
  editors.onConflict((doc) => void onConflict(doc));
  editors.saveConflictHandler = onSaveConflict;
}
