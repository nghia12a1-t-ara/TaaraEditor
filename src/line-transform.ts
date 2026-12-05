// Pure line transformations for line-ops.ts (no imports, so Node can unit test them:
// node --experimental-strip-types tests/run.ts).

export type LineOp =
  | "sortAsc"
  | "sortDesc"
  | "sortAscIgnoreCase"
  | "sortNumAsc"
  | "sortNumDesc"
  | "reverse"
  | "removeDuplicates"
  | "removeConsecutiveDuplicates"
  | "removeEmpty"
  | "removeBlank"
  | "trimLeading"
  | "trimBoth"
  | "tabsToSpaces"
  | "invertCase"
  | "eolToSpace";

const collator = new Intl.Collator(undefined, { sensitivity: "variant" });
const collatorNoCase = new Intl.Collator(undefined, { sensitivity: "base" });
/** The number a line starts with (after blanks), for numeric sorts; lines without one go last. */
const leadingNumber = (s: string) => {
  const m = /^\s*([-+]?(?:\d+\.?\d*|\.\d+)(?:e[-+]?\d+)?)/i.exec(s);
  return m ? Number(m[1]) : NaN;
};
const byNumber = (dir: 1 | -1) => (a: string, b: string) => {
  const x = leadingNumber(a);
  const y = leadingNumber(b);
  if (Number.isNaN(x) || Number.isNaN(y)) return Number.isNaN(x) === Number.isNaN(y) ? 0 : Number.isNaN(x) ? 1 : -1;
  return (x - y) * dir;
};

/** Expand tabs to spaces, keeping columns aligned to tab stops. */
function expandTabs(line: string, tabSize: number) {
  if (!line.includes("\t")) return line;
  let out = "";
  for (const ch of line) {
    if (ch === "\t") out += " ".repeat(tabSize - (out.length % tabSize));
    else out += ch;
  }
  return out;
}

export const invert = (s: string) => [...s].map((c) => (c === c.toUpperCase() ? c.toLowerCase() : c.toUpperCase())).join("");

/** Pure transformation of a block of lines (exported for tests). */
export function transformLines(op: LineOp, lines: string[], tabSize = 4): string[] {
  switch (op) {
    case "sortAsc":
      return [...lines].sort(collator.compare);
    case "sortDesc":
      return [...lines].sort((a, b) => collator.compare(b, a));
    case "sortAscIgnoreCase":
      return [...lines].sort(collatorNoCase.compare);
    case "sortNumAsc":
      return [...lines].sort(byNumber(1));
    case "sortNumDesc":
      return [...lines].sort(byNumber(-1));
    case "reverse":
      return [...lines].reverse();
    case "removeDuplicates": {
      const seen = new Set<string>();
      return lines.filter((l) => !seen.has(l) && (seen.add(l), true));
    }
    case "removeConsecutiveDuplicates":
      return lines.filter((l, i) => i === 0 || l !== lines[i - 1]);
    case "removeEmpty":
      return lines.filter((l) => l.length > 0);
    case "removeBlank":
      return lines.filter((l) => l.trim().length > 0);
    case "trimLeading":
      return lines.map((l) => l.replace(/^[ \t]+/, ""));
    case "trimBoth":
      return lines.map((l) => l.replace(/^[ \t]+|[ \t]+$/g, ""));
    case "tabsToSpaces":
      return lines.map((l) => expandTabs(l, tabSize));
    case "invertCase":
      return lines.map(invert);
    case "eolToSpace":
      return [lines.join(" ")];
  }
}
