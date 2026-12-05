// Go Back / Go Forward (Alt+Left / Alt+Right, mouse back/forward buttons), like VS Code:
// a history of places the cursor was, across files. Small cursor moves update the current
// place; switching files or jumping more than a few lines (Go to Definition, Ctrl+G,
// search results, clicks far away) adds a new one.
import { editors, type Doc } from "./editor-manager";

interface Place {
  key: string;
  path: string | null;
  /** For untitled documents, which have no path to reopen. */
  doc: Doc;
  line: number;
  column: number;
}

const MAX = 50;
/** Moves within this many lines stay the same place. */
const NEAR = 10;
const history: Place[] = [];
let index = -1;
let navigating = false;
const listeners: (() => void)[] = [];

const keyOf = (d: Doc) => d.path?.toLowerCase() ?? d.uri.toString();

function here(): Place | null {
  const doc = editors.active;
  const pos = doc ? editors.editor.getPosition() : null;
  if (!doc || !pos) return null;
  return { key: keyOf(doc), path: doc.path, doc, line: pos.lineNumber, column: pos.column };
}

let pending = false;

/**
 * Record once per turn: opening a file first shows it at its old cursor (line 1), then
 * moves to the target line in the same turn, and only the target is a place.
 */
function record() {
  if (navigating || pending) return;
  pending = true;
  queueMicrotask(() => {
    pending = false;
    if (!navigating) recordNow();
  });
}

function recordNow() {
  const p = here();
  if (!p) return;
  const cur = history[index];
  if (cur && cur.key === p.key && Math.abs(cur.line - p.line) <= NEAR) {
    history[index] = p;
    return;
  }
  history.splice(index + 1);
  history.push(p);
  if (history.length > MAX) history.shift();
  index = history.length - 1;
  listeners.forEach((l) => l());
}

/** The place can still be shown: its file has a path, or its untitled tab is open. */
const reachable = (p: Place) => p.path !== null || editors.docs.includes(p.doc);

async function go(delta: -1 | 1) {
  // Forget places in untitled tabs that were closed.
  for (let j = history.length - 1; j >= 0; j--) {
    if (reachable(history[j])) continue;
    history.splice(j, 1);
    if (j <= index) index--;
  }
  if (index < 0 && history.length) index = 0;
  const i = index + delta;
  if (i < 0 || i >= history.length) return;
  index = i;
  const p = history[i];
  navigating = true;
  try {
    const open = editors.docs.includes(p.doc) ? p.doc : null;
    if (open) {
      editors.activate(open);
      const pos = { lineNumber: p.line, column: p.column };
      editors.editor.setPosition(pos);
      editors.editor.revealPositionInCenterIfOutsideViewport(pos);
      editors.editor.focus();
    } else if (p.path) {
      const doc = await editors.open(p.path, { line: p.line, column: p.column });
      if (doc) p.doc = doc;
    }
  } finally {
    navigating = false;
  }
  listeners.forEach((l) => l());
}

export const goBack = () => go(-1);
export const goForward = () => go(1);
export const canGoBack = () => index > 0;
export const canGoForward = () => index < history.length - 1;

export function onNavHistoryChange(l: () => void) {
  listeners.push(l);
}

export function initNavHistory() {
  // The tab restored by the session is the first place (no cursor event will report it).
  recordNow();
  editors.on("cursor", record);
  editors.on("active", record);
  // Mouse back / forward buttons. Also keeps WebView2 from navigating the page itself.
  const mouse = (e: MouseEvent) => {
    if (e.button !== 3 && e.button !== 4) return;
    e.preventDefault();
    if (e.type === "mouseup") void go(e.button === 3 ? -1 : 1);
  };
  window.addEventListener("mousedown", mouse, true);
  window.addEventListener("mouseup", mouse, true);
}
