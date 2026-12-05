// .editorconfig parsing and glob matching (https://spec.editorconfig.org). No imports, so it
// can be unit tested with plain Node (scripts/test-ts.mjs).

export interface EditorConfigFile {
  root: boolean;
  sections: { glob: string; props: Record<string, string> }[];
}

/** What Taara applies from the properties of a file. */
export interface EditorConfigProps {
  insertSpaces?: boolean;
  indentSize?: number;
  tabSize?: number;
  eol?: "\n" | "\r\n";
  trimTrailingWhitespace?: boolean;
  insertFinalNewline?: boolean;
}

export function parseEditorConfig(text: string): EditorConfigFile {
  const out: EditorConfigFile = { root: false, sections: [] };
  let current: Record<string, string> | null = null;
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith("#") || line.startsWith(";")) continue;
    const section = /^\[(.*)\]$/.exec(line);
    if (section) {
      current = {};
      out.sections.push({ glob: section[1], props: current });
      continue;
    }
    const eq = line.indexOf("=");
    if (eq < 0) continue;
    const key = line.slice(0, eq).trim().toLowerCase();
    // Values are case-insensitive; inline comments aren't part of the spec but are common.
    const value = line.slice(eq + 1).trim().replace(/\s+[#;].*$/, "").toLowerCase();
    if (current) current[key] = value;
    else if (key === "root") out.root = value === "true";
  }
  return out;
}

/** Find the closing brace of a `{...}` group starting at `i`, or -1. */
function closingBrace(glob: string, i: number) {
  let depth = 0;
  for (let j = i; j < glob.length; j++) {
    if (glob[j] === "\\") j++;
    else if (glob[j] === "{") depth++;
    else if (glob[j] === "}" && --depth === 0) return j;
  }
  return -1;
}

/** Split the inside of a brace group on top-level commas. */
function splitAlternatives(body: string) {
  const parts: string[] = [];
  let depth = 0;
  let start = 0;
  for (let j = 0; j < body.length; j++) {
    if (body[j] === "\\") j++;
    else if (body[j] === "{") depth++;
    else if (body[j] === "}") depth--;
    else if (body[j] === "," && depth === 0) {
      parts.push(body.slice(start, j));
      start = j + 1;
    }
  }
  parts.push(body.slice(start));
  return parts;
}

const escapeRe = (c: string) => c.replace(/[.+^$()|[\]\\{}*?/]/g, "\\$&");

/** EditorConfig glob → regular expression source (no anchors). */
function globSource(glob: string): string {
  let re = "";
  for (let i = 0; i < glob.length; i++) {
    const c = glob[i];
    if (c === "\\" && i + 1 < glob.length) {
      re += escapeRe(glob[++i]);
    } else if (c === "*") {
      if (glob[i + 1] === "*") {
        i++;
        // "a/**/b" also matches "a/b".
        if (glob[i + 1] === "/" && re.endsWith("\\/")) {
          i++;
          re += "(?:.*\\/)?";
        } else re += ".*";
      } else re += "[^/]*";
    } else if (c === "?") {
      re += "[^/]";
    } else if (c === "[") {
      const end = glob.indexOf("]", i + 1);
      if (end < 0) re += "\\[";
      else {
        let body = glob.slice(i + 1, end);
        const negate = body.startsWith("!") || body.startsWith("^");
        if (negate) body = body.slice(1);
        re += `[${negate ? "^" : ""}${body.replace(/\\/g, "\\\\").replace(/]/g, "\\]")}]`;
        i = end;
      }
    } else if (c === "{") {
      const end = closingBrace(glob, i);
      if (end < 0) {
        re += "\\{";
        continue;
      }
      const body = glob.slice(i + 1, end);
      const range = /^(-?\d+)\.\.(-?\d+)$/.exec(body);
      if (range) {
        // Numbers are checked after matching (see matchesGlob); here: any integer.
        re += `(-?\\d+)`;
      } else {
        const alts = splitAlternatives(body);
        // A single "alternative" ({abc}) is literal, per the spec.
        re += alts.length > 1 ? `(?:${alts.map(globSource).join("|")})` : `\\{${globSource(body)}\\}`;
      }
      i = end;
    } else re += escapeRe(c);
  }
  return re;
}

/** Numeric ranges ({1..3}) of a glob, in order, to check the captured numbers. */
function numericRanges(glob: string): [number, number][] {
  return [...glob.matchAll(/\{(-?\d+)\.\.(-?\d+)\}/g)].map((m) => {
    const a = Number(m[1]);
    const b = Number(m[2]);
    return [Math.min(a, b), Math.max(a, b)];
  });
}

/**
 * Does `relPath` (relative to the .editorconfig's folder, "/" separators) match `glob`?
 * A glob without "/" matches the file name in any folder.
 */
export function matchesGlob(glob: string, relPath: string): boolean {
  let g = glob;
  if (!g.includes("/")) g = "**/" + g;
  else if (g.startsWith("/")) g = g.slice(1);
  const src = globSource(g).replace(/^\.\*\\\//, "(?:.*\\/)?");
  const m = new RegExp(`^${src}$`).exec(relPath);
  if (!m) return false;
  const ranges = numericRanges(g);
  return ranges.every(([lo, hi], k) => {
    const n = Number(m[k + 1]);
    return n >= lo && n <= hi;
  });
}

/**
 * Properties for a file. `files` go from the outermost .editorconfig to the nearest one, each
 * with the file's path relative to that config's folder; later sections win.
 */
export function resolveProps(files: { config: EditorConfigFile; relPath: string }[]): Record<string, string> {
  const props: Record<string, string> = {};
  for (const { config, relPath } of files) {
    for (const s of config.sections) if (matchesGlob(s.glob, relPath)) Object.assign(props, s.props);
  }
  return props;
}

/** Translate raw properties into what the editor uses ("unset" and unknown values are ignored). */
export function interpretProps(p: Record<string, string>): EditorConfigProps {
  const out: EditorConfigProps = {};
  const num = (v: string | undefined) => (v && /^\d+$/.test(v) && Number(v) > 0 ? Number(v) : undefined);
  if (p.indent_style === "space") out.insertSpaces = true;
  else if (p.indent_style === "tab") out.insertSpaces = false;
  const tabWidth = num(p.tab_width);
  const indentSize = p.indent_size === "tab" ? (tabWidth ?? undefined) : num(p.indent_size);
  if (indentSize) out.indentSize = indentSize;
  // tab_width defaults to indent_size.
  const tab = tabWidth ?? (p.indent_size !== "tab" ? num(p.indent_size) : undefined);
  if (tab) out.tabSize = tab;
  if (p.end_of_line === "lf") out.eol = "\n";
  else if (p.end_of_line === "crlf") out.eol = "\r\n";
  if (p.trim_trailing_whitespace === "true") out.trimTrailingWhitespace = true;
  else if (p.trim_trailing_whitespace === "false") out.trimTrailingWhitespace = false;
  if (p.insert_final_newline === "true") out.insertFinalNewline = true;
  else if (p.insert_final_newline === "false") out.insertFinalNewline = false;
  return out;
}
