// Apply .editorconfig files to open documents: indentation when a file opens, line endings
// and whitespace rules when it is saved (save-participants.ts). Local and SSH files.
import { api, basename, dirname } from "./api";
import { editors, type Doc } from "./editor-manager";
import { interpretProps, parseEditorConfig, resolveProps, type EditorConfigFile } from "./editorconfig-core";
import { settings } from "./settings";

/** Parsed .editorconfig by its path (null: no such file), kept until one is saved. */
const cache = new Map<string, Promise<EditorConfigFile | null>>();
const applied = new WeakSet<Doc>();

function load(path: string) {
  let p = cache.get(path.toLowerCase());
  if (!p) {
    p = api.readTextFile(path).then(
      (f) => parseEditorConfig(f.content),
      () => null,
    );
    cache.set(path.toLowerCase(), p);
  }
  return p;
}

const sep = (path: string) => (path.includes("\\") && !path.startsWith("ssh://") ? "\\" : "/");

/** .editorconfig files that apply to `path`, outermost first, with the path relative to each. */
async function configsFor(path: string) {
  const s = sep(path);
  const found: { config: EditorConfigFile; relPath: string }[] = [];
  let dir = dirname(path);
  for (let depth = 0; depth < 32; depth++) {
    const config = await load(`${dir}${dir.endsWith(s) ? "" : s}.editorconfig`);
    if (config) {
      const rel = path.slice(dir.length).replace(/^[\\/]+/, "").replace(/\\/g, "/");
      found.unshift({ config, relPath: rel });
      if (config.root) break;
    }
    const up = dirname(dir);
    if (!up || up === dir || up.endsWith("://") || /^ssh:\/\/[^/]+$/.test(up)) break;
    dir = up;
  }
  return found;
}

export async function applyEditorConfig(doc: Doc) {
  applied.add(doc);
  if (!settings.editor.editorConfig || !doc.path) {
    doc.editorConfig = undefined;
    return;
  }
  const configs = await configsFor(doc.path);
  if (!editors.docs.includes(doc) || doc.model.isDisposed()) return;
  const props = interpretProps(resolveProps(configs));
  doc.editorConfig = Object.keys(props).length ? props : undefined;
  const opts: { insertSpaces?: boolean; tabSize?: number; indentSize?: number } = {};
  if (props.insertSpaces !== undefined) opts.insertSpaces = props.insertSpaces;
  if (props.tabSize) opts.tabSize = props.tabSize;
  if (props.indentSize) opts.indentSize = props.indentSize;
  if (Object.keys(opts).length) doc.model.updateOptions(opts);
}

/** Apply again to every open document (settings changed, or a .editorconfig was saved). */
export function reapplyEditorConfig() {
  cache.clear();
  for (const doc of editors.docs) void applyEditorConfig(doc);
}

export function initEditorConfig() {
  editors.on("docs", () => {
    for (const doc of editors.docs) if (!applied.has(doc)) void applyEditorConfig(doc);
  });
  editors.onSaved((path) => {
    if (basename(path).toLowerCase() === ".editorconfig") reapplyEditorConfig();
  });
  for (const doc of editors.docs) void applyEditorConfig(doc);
}
