// Problems: the markers of language servers (clangd) and extensions, for the Problems
// panel and the status bar counter.
import { monaco } from "./monaco-setup";

export type Severity = "error" | "warning" | "info";

export interface Problem {
  path: string;
  line: number;
  column: number;
  severity: Severity;
  message: string;
  source: string;
}

const listeners: (() => void)[] = [];

export function onProblemsChanged(l: () => void) {
  listeners.push(l);
}

monaco.editor.onDidChangeMarkers(() => listeners.forEach((l) => l()));

/** Everything for the Problems view: the markers of open files. */
export function allProblems(): Problem[] {
  const out: Problem[] = [];
  for (const m of monaco.editor.getModelMarkers({})) {
    if (m.resource.scheme !== "file") continue;
    out.push({
      path: m.resource.fsPath,
      line: m.startLineNumber,
      column: m.startColumn,
      severity: m.severity === monaco.MarkerSeverity.Error ? "error" : m.severity === monaco.MarkerSeverity.Warning ? "warning" : "info",
      message: m.message,
      source: m.source ?? m.owner,
    });
  }
  const rank = { error: 0, warning: 1, info: 2 };
  return out.sort((a, b) => a.path.localeCompare(b.path) || rank[a.severity] - rank[b.severity] || a.line - b.line);
}

export function problemCounts() {
  let errors = 0;
  let warnings = 0;
  for (const p of allProblems()) {
    if (p.severity === "error") errors++;
    else if (p.severity === "warning") warnings++;
  }
  return { errors, warnings };
}
