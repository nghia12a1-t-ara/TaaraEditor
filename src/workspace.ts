// Multi-root workspaces (VS Code `.code-workspace` files): several folders in
// one window plus workspace-scoped settings. `settings.session.folder` stays the
// first folder, so code that knows a single folder keeps working; the others are
// `settings.session.extraFolders`.
import { api, basename, dirname, resolvePath, samePath } from "./api";
import { isRemote, remotePath, splitRemote } from "./remote";
import { saveSettings, settings } from "./settings";

export const WORKSPACE_EXT = ".code-workspace";

export const isWorkspaceFile = (p: string) => p.toLowerCase().endsWith(WORKSPACE_EXT);

/** Every folder of the window, the first one is `settings.session.folder`. */
export function workspaceFolders(): string[] {
  const f = settings.session.folder;
  return f ? [f, ...(settings.session.extraFolders ?? []).filter((x) => !samePath(x, f))] : [];
}

/** The open folder that contains `path` (deepest first). */
export function folderOf(path: string): string | undefined {
  const lower = path.toLowerCase();
  return workspaceFolders()
    .filter((f) => {
      const r = f.replace(/[\\/]+$/, "").toLowerCase();
      return lower === r || lower.startsWith(r + "\\") || lower.startsWith(r + "/");
    })
    .sort((a, b) => b.length - a.length)[0];
}

/** Workspace name like VS Code: the file name without `.code-workspace`. */
export function workspaceName(): string | null {
  const w = settings.session.workspaceFile;
  return w ? basename(w).slice(0, -WORKSPACE_EXT.length) : null;
}

// ------------------------------------------------------------------ the file

interface WorkspaceJson {
  folders?: { path?: string; uri?: string; name?: string }[];
  settings?: Record<string, unknown>;
  [k: string]: unknown;
}

/** JSON with comments and trailing commas (VS Code writes such files). */
export function parseJsonc(text: string): any {
  let out = "";
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (c === '"') {
      // Copy the string literal as is.
      let j = i + 1;
      while (j < text.length && text[j] !== '"') j += text[j] === "\\" ? 2 : 1;
      out += text.slice(i, j + 1);
      i = j;
    } else if (c === "/" && text[i + 1] === "/") {
      while (i < text.length && text[i] !== "\n") i++;
      out += "\n";
    } else if (c === "/" && text[i + 1] === "*") {
      const end = text.indexOf("*/", i + 2);
      i = end < 0 ? text.length : end + 1;
    } else out += c;
  }
  return JSON.parse(out.replace(/,(\s*[}\]])/g, "$1"));
}

let fileJson: WorkspaceJson | null = null;

/** Settings stored in the open `.code-workspace` (ConfigurationTarget.Workspace). */
export function workspaceSettings(): Record<string, unknown> {
  return fileJson?.settings ?? {};
}

function resolveFolder(file: string, entry: { path?: string; uri?: string }): string | null {
  if (entry.uri) {
    // file:///c%3A/x or vscode-remote://ssh-remote+host/home/x
    const m = /^file:\/\/\/?(.*)$/i.exec(entry.uri);
    if (m) return decodeURIComponent(m[1]).replace(/\//g, "\\");
    const r = /^vscode-remote:\/\/[^/]+(\/.*)$/i.exec(entry.uri);
    if (r && isRemote(file)) return remotePath(splitRemote(file).label, decodeURIComponent(r[1]));
    return null;
  }
  if (!entry.path) return null;
  const p = entry.path;
  if (isRemote(file)) return p.startsWith("/") ? remotePath(splitRemote(file).label, p) : resolvePath(dirname(file), p);
  return /^[a-zA-Z]:[\\/]|^\\\\/.test(p) ? p.replace(/\//g, "\\") : resolvePath(dirname(file), p);
}

/** Read a `.code-workspace` file: its folders (absolute) and contents. */
export async function readWorkspaceFile(file: string): Promise<{ folders: string[]; json: WorkspaceJson }> {
  const json = parseJsonc((await api.readTextFile(file)).content) as WorkspaceJson;
  const folders = (json.folders ?? []).map((f) => resolveFolder(file, f)).filter((f): f is string => !!f);
  return { folders, json };
}

/** Make the window show `file`'s folders (the caller reloads views). */
export async function applyWorkspaceFile(file: string): Promise<string[]> {
  const { folders, json } = await readWorkspaceFile(file);
  if (!folders.length) throw new Error(`${basename(file)} has no folders`);
  fileJson = json;
  settings.session.workspaceFile = file;
  settings.session.folder = folders[0];
  settings.session.extraFolders = folders.slice(1);
  saveSettings();
  return folders;
}

/** Load the workspace file of the restored session (its settings). */
export async function restoreWorkspace() {
  const file = settings.session.workspaceFile;
  if (!file) return;
  try {
    const { folders, json } = await readWorkspaceFile(file);
    fileJson = json;
    if (folders.length) {
      settings.session.folder = folders[0];
      settings.session.extraFolders = folders.slice(1);
    }
  } catch {
    fileJson = null;
  }
}

export function closeWorkspace() {
  fileJson = null;
  settings.session.workspaceFile = null;
  settings.session.extraFolders = [];
}

/** Path written into the workspace file: relative when it sits next to it. */
function folderEntry(file: string, folder: string): { path: string } {
  if (isRemote(file)) {
    const p = splitRemote(folder).path;
    const base = splitRemote(dirname(file)).path.replace(/\/+$/, "");
    return { path: p.startsWith(base + "/") ? p.slice(base.length + 1) : p };
  }
  const base = dirname(file).replace(/[\\/]+$/, "");
  return { path: folder.toLowerCase().startsWith(base.toLowerCase() + "\\") ? folder.slice(base.length + 1).replace(/\\/g, "/") : folder };
}

async function writeWorkspaceFile() {
  const file = settings.session.workspaceFile;
  if (!file || !fileJson) return;
  await api.writeTextFile(file, JSON.stringify(fileJson, null, "\t") + "\n", "utf-8");
}

/** New folder list (workspace.updateWorkspaceFolders, Add Folder to Workspace). */
export async function setWorkspaceFolders(folders: string[]) {
  settings.session.folder = folders[0] ?? null;
  settings.session.extraFolders = folders.slice(1);
  saveSettings();
  const file = settings.session.workspaceFile;
  if (file && fileJson) {
    fileJson.folders = folders.map((f) => folderEntry(file, f));
    await writeWorkspaceFile().catch(() => {});
  }
}

/** Write one workspace setting (null removes it). */
export async function updateWorkspaceSetting(key: string, value: unknown) {
  if (!settings.session.workspaceFile || !fileJson) return false;
  fileJson.settings ??= {};
  if (value === null || value === undefined) delete fileJson.settings[key];
  else fileJson.settings[key] = value;
  await writeWorkspaceFile();
  return true;
}
