// Compare any two files side by side (like Notepad++'s Compare plugin / VS Code's
// "Select for Compare"). An open file is compared with its live content, and the right side
// can be edited when it is an open document.
import { api, basename, errorMessage } from "./api";
import { editors } from "./editor-manager";
import { languageForPath } from "./monaco-setup";
import { settings } from "./settings";
import { notify } from "./ui/notifications";
import { showQuickPick } from "./ui/quickpick";
import { showTextDiff } from "./ui/scm-view";
import { open as openDialog } from "@tauri-apps/plugin-dialog";

let selected: string | null = null;

/** The file picked with "Select for Compare". */
export const selectedForCompare = () => selected;

export function selectForCompare(path: string) {
  selected = path;
}

async function textOf(path: string): Promise<string> {
  const doc = editors.findByPath(path);
  return doc ? doc.model.getValue() : (await api.readTextFile(path)).content;
}

/** Diff `left` (original) against `right` (modified). */
export async function compareFiles(left: string, right: string) {
  let original: string;
  try {
    original = await textOf(left);
    if (!editors.findByPath(right)) await api.readTextFile(right); // fail early if unreadable
  } catch (e) {
    notify({ severity: "error", message: `Cannot compare: ${errorMessage(e)}` });
    return;
  }
  const doc = editors.findByPath(right);
  const sameName = basename(left) === basename(right);
  showTextDiff({
    title: sameName ? `${basename(left)} (${left} ↔ ${right})` : `${basename(left)} ↔ ${basename(right)}`,
    original,
    modified: doc ? doc.model : (await api.readTextFile(right)).content,
    language: languageForPath(right),
    readOnly: !doc,
    open: () => editors.open(right),
  });
}

/** "Compare with Selected": the selected file on the left, this one on the right. */
export async function compareWithSelected(path: string) {
  if (!selected) return;
  await compareFiles(selected, path);
}

/** Pick a file to compare the active one with: open files, recent files, or browse. */
export async function compareActiveWith() {
  const active = editors.active;
  if (!active?.path) {
    notify({ severity: "info", message: "Save the file first to compare it with another one." });
    return;
  }
  const seen = new Set<string>([active.path.toLowerCase()]);
  const items: { label: string; description: string; value: string }[] = [];
  const add = (path: string, kind: string) => {
    if (seen.has(path.toLowerCase())) return;
    seen.add(path.toLowerCase());
    items.push({ label: basename(path), description: `${kind} · ${path}`, value: path });
  };
  editors.docs.forEach((d) => d.path && add(d.path, "open"));
  settings.recentFiles.forEach((p) => add(p, "recent"));
  items.push({ label: "Browse...", description: "Choose a file on disk", value: "__browse__" });
  let other = await showQuickPick(items, { placeholder: `Compare ${active.title} with...` });
  if (other === "__browse__") other = (await openDialog({ title: `Compare ${active.title} with`, defaultPath: settings.session.folder ?? undefined })) as string | null;
  if (other) await compareFiles(other, active.path);
}
