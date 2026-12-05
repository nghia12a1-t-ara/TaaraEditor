// Hot exit (like Notepad++ and VS Code): unsaved content, including untitled tabs, is copied
// to backup files a moment after each change. Quitting with hot exit on doesn't ask to save,
// and the next start (also after a crash or power loss) reopens the tabs with their changes.
import { invoke } from "@tauri-apps/api/core";
import { editors, type Doc, type DocBackup } from "./editor-manager";

interface StoredBackup extends DocBackup {
  id: string;
  /** When the backup was written (ms), to restore tabs in a stable order. */
  time: number;
  /** Order of the tab when it was written. */
  order: number;
}

const DELAY_MS = 1000;
/** Backup ids written by this window, with the document they belong to. */
const written = new Map<string, Doc>();
let timer: number | undefined;
let running: Promise<boolean> | null = null;
let again = false;

const newId = () => `b-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;

/** An empty untitled tab has nothing worth keeping. */
const needsBackup = (d: Doc) => editors.isDirty(d) && (d.path !== null || d.model.getValueLength() > 0);

function schedule() {
  window.clearTimeout(timer);
  timer = window.setTimeout(() => void flushBackups(), DELAY_MS);
}

/** Write the backups that changed and delete those no longer needed. Returns false if a write failed. */
export function flushBackups(): Promise<boolean> {
  window.clearTimeout(timer);
  if (running) {
    again = true;
    return running.then(() => flushBackups());
  }
  running = (async () => {
    let ok = true;
    const docs = editors.docs;
    for (const [i, d] of docs.entries()) {
      if (!needsBackup(d)) continue;
      const version = d.model.getAlternativeVersionId();
      if (d.backupId && d.backupVersion === version) continue;
      d.backupId ??= newId();
      const data: StoredBackup = {
        id: d.backupId,
        path: d.path,
        title: d.title,
        language: d.model.getLanguageId(),
        encoding: d.encoding,
        content: d.model.getValue(),
        time: Date.now(),
        order: i,
      };
      try {
        await invoke("backup_write", { id: d.backupId, data: JSON.stringify(data) });
        d.backupVersion = version;
        written.set(d.backupId, d);
      } catch (e) {
        console.warn("Hot exit backup failed", e);
        ok = false;
      }
    }
    // Saved, reverted or closed documents: their backups go away.
    for (const [id, d] of [...written]) {
      if (docs.includes(d) && needsBackup(d) && d.backupId === id) continue;
      await invoke("backup_delete", { id }).catch((e) => console.warn(e));
      written.delete(id);
      if (d.backupId === id) d.backupId = d.backupVersion = undefined;
    }
    return ok;
  })();
  return running.finally(() => {
    running = null;
    if (again) {
      again = false;
      schedule();
    }
  });
}

/** Remove every backup (quitting without hot exit, after the user answered the save prompts). */
export async function clearBackups() {
  window.clearTimeout(timer);
  await running;
  for (const id of written.keys()) await invoke("backup_delete", { id }).catch(() => {});
  written.clear();
  for (const d of editors.docs) d.backupId = d.backupVersion = undefined;
}

/** Reopen the unsaved content of the last session. Call after the session's files are open. */
export async function restoreBackups(): Promise<number> {
  const raw = await invoke<string[]>("backup_list").catch(() => [] as string[]);
  const backups: StoredBackup[] = [];
  for (const text of raw) {
    try {
      const b = JSON.parse(text) as StoredBackup;
      if (typeof b.id === "string" && typeof b.content === "string") backups.push(b);
    } catch {
      /* unreadable backup: leave it on disk */
    }
  }
  // Two backups of the same file (leftovers of an older crash): the newest wins.
  const newest = new Map<string, StoredBackup>();
  for (const b of backups) {
    if (!b.path) continue;
    const key = b.path.toLowerCase();
    const other = newest.get(key);
    if (!other || b.time > other.time) newest.set(key, b);
  }
  const keep = backups.filter((b) => !b.path || newest.get(b.path.toLowerCase()) === b);
  for (const b of backups) if (!keep.includes(b)) await invoke("backup_delete", { id: b.id }).catch(() => {});
  keep.sort((a, b) => (a.order ?? 0) - (b.order ?? 0) || a.time - b.time);
  for (const b of keep) {
    try {
      const doc = await editors.restoreBackup({ path: b.path ?? null, title: b.title ?? "Untitled", language: b.language ?? "plaintext", encoding: b.encoding ?? "utf-8", content: b.content });
      doc.backupId = b.id;
      doc.backupVersion = doc.model.getAlternativeVersionId();
      written.set(b.id, doc);
    } catch (e) {
      console.warn("Could not restore backup", b.id, e);
    }
  }
  return keep.length;
}

export function initHotExit() {
  editors.on("content", schedule);
  // A closed tab's backup is removed right away, not a second later.
  editors.on("docs", () => void flushBackups());
}
