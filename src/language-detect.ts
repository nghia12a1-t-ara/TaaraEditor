// Language helpers without Monaco (unit-tested): guessing the language of a file without an
// extension from its first line, and grouping languages for the Language menu.

/** Language id from the first line of a file without an extension (shebang, XML, HTML...), or null. */
export function languageFromContent(text: string): string | null {
  const first = text.slice(0, 500).replace(/^﻿/, "").trimStart().split(/\r?\n/, 1)[0] ?? "";
  const shebang = /^#!\s*(\S+)(?:\s+(\S+))?/.exec(first);
  if (shebang) {
    // "#!/usr/bin/env python3" names the interpreter in the second word.
    const prog = (shebang[1].endsWith("/env") ? (shebang[2] ?? "") : shebang[1]).split("/").pop()!.toLowerCase();
    if (/^(ba|z|k|da|a)?sh$/.test(prog)) return "shell";
    if (/^python[\d.]*$/.test(prog)) return "python";
    if (/^(node|nodejs|deno|bun)$/.test(prog)) return "javascript";
    if (/^pwsh$|^powershell$/.test(prog)) return "powershell";
    return null;
  }
  if (/^<\?xml\b/i.test(first)) return "xml";
  if (/^<!doctype html\b|^<html\b/i.test(first)) return "html";
  return null;
}

/** True when the file name has no extension ("Makefile", "build", ".bashrc" counts as one). */
export function hasNoExtension(path: string): boolean {
  const name = path.split(/[\\/]/).pop() ?? path;
  return !name.slice(1).includes(".");
}

export interface LanguageEntry {
  id: string;
  label: string;
}

/** Languages grouped by the first letter of their label, like Notepad++'s Language menu. */
export function groupByLetter(langs: LanguageEntry[]): { letter: string; langs: LanguageEntry[] }[] {
  const groups = new Map<string, LanguageEntry[]>();
  for (const l of [...langs].sort((a, b) => a.label.localeCompare(b.label, undefined, { sensitivity: "base" }))) {
    const c = l.label.charAt(0).toUpperCase();
    const letter = /[A-Z]/.test(c) ? c : "#";
    if (!groups.has(letter)) groups.set(letter, []);
    groups.get(letter)!.push(l);
  }
  return [...groups.entries()].sort(([a], [b]) => (a === "#" ? -1 : b === "#" ? 1 : a.localeCompare(b))).map(([letter, langs]) => ({ letter, langs }));
}
