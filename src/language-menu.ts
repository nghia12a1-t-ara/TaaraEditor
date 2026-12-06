// Language menu, like Notepad++: set the language of the active document (mostly for new,
// unsaved files the editor can't detect), with the usual languages first and all the others
// grouped by letter.
import { monaco } from "./monaco-setup";
import { editors, type Doc } from "./editor-manager";
import { groupByLetter, type LanguageEntry } from "./language-detect";
import type { MenuItem } from "./ui/menu";

/** Languages at the top of the menu (and in the Command Palette). */
export const FAVORITE_LANGUAGES = ["c", "cpp", "python", "shell", "markdown", "json", "html"];

export function allLanguages(): LanguageEntry[] {
  const seen = new Set<string>();
  const out: LanguageEntry[] = [];
  for (const l of monaco.languages.getLanguages()) {
    if (seen.has(l.id)) continue;
    seen.add(l.id);
    out.push({ id: l.id, label: l.aliases?.[0] ?? l.id });
  }
  return out;
}

export function setDocLanguage(doc: Doc, id: string) {
  if (doc.model.getLanguageId() === id) return;
  // The status bar (editor onDidChangeModelLanguage) and the extension host follow.
  monaco.editor.setModelLanguage(doc.model, id);
}

export function languageMenu(): MenuItem[] {
  const doc = editors.active;
  const current = doc?.model.getLanguageId();
  const langs = allLanguages();
  const byId = new Map(langs.map((l) => [l.id, l]));
  const entry = (l: LanguageEntry): MenuItem => ({
    label: l.label,
    checked: l.id === current,
    disabled: !doc,
    action: () => doc && setDocLanguage(doc, l.id),
  });
  const favorites = FAVORITE_LANGUAGES.map((id) => byId.get(id)).filter((l): l is LanguageEntry => !!l);
  return [
    entry({ id: "plaintext", label: "None (Plain Text)" }),
    "-",
    ...favorites.map(entry),
    "-",
    ...groupByLetter(langs.filter((l) => l.id !== "plaintext")).map(
      (g): MenuItem => ({
        label: g.letter,
        // Mark the letter that holds the current language, like Notepad++.
        checked: g.langs.some((l) => l.id === current),
        submenu: () => g.langs.map(entry),
      }),
    ),
  ];
}
