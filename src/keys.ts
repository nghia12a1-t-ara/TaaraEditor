// Key combinations: the display form used in menus and settings ("Ctrl+Shift+K", "Alt+Left",
// "Ctrl+K Ctrl+T") and the normalized form the keydown handler matches ("ctrl+shift+k").

const NAMES: Record<string, string> = {
  left: "arrowleft",
  right: "arrowright",
  up: "arrowup",
  down: "arrowdown",
  " ": "space",
  esc: "escape",
  del: "delete",
  ins: "insert",
  pgup: "pageup",
  pgdn: "pagedown",
  plus: "=",
  "+": "=",
};

const DISPLAY: Record<string, string> = {
  arrowleft: "Left",
  arrowright: "Right",
  arrowup: "Up",
  arrowdown: "Down",
  space: "Space",
  escape: "Escape",
  pageup: "PageUp",
  pagedown: "PageDown",
  backspace: "Backspace",
  delete: "Delete",
  insert: "Insert",
  enter: "Enter",
  tab: "Tab",
  home: "Home",
  end: "End",
  contextmenu: "ContextMenu",
};

/** "Ctrl+Shift+K" -> "ctrl+shift+k" (modifiers always in the order ctrl, shift, alt). */
export function normalizeCombo(display: string): string {
  // "Ctrl++" ends with an empty part: the key is "+".
  const parts = display.trim().split("+");
  let key = parts.pop() ?? "";
  if (key === "" && parts[parts.length - 1] === "") {
    parts.pop();
    key = "+";
  }
  const mods = new Set(parts.map((p) => p.trim().toLowerCase()).map((m) => (m === "control" ? "ctrl" : m === "option" ? "alt" : m)));
  const k = key.toLowerCase();
  return [mods.has("ctrl") && "ctrl", mods.has("shift") && "shift", mods.has("alt") && "alt", NAMES[k] ?? k].filter(Boolean).join("+");
}

/** A keybinding, possibly a chord ("Ctrl+K Ctrl+T"), in normalized form. */
export function normalizeBinding(display: string): string {
  return display.trim().split(/\s+/).filter(Boolean).map(normalizeCombo).join(" ");
}

/** The normalized combo of a keydown, or null for a lone modifier key. */
export function comboFromEvent(e: KeyboardEvent): string | null {
  const k = e.key.toLowerCase();
  if (["control", "shift", "alt", "meta", "altgraph", "capslock", "dead", "unidentified", "process"].includes(k)) return null;
  // Shift turns digits into symbols ("!") and Ctrl+Shift+` arrives as "~" on US layouts.
  // Space is "space": a " " would read as a chord separator.
  let key = k === "+" ? "=" : k === "~" && e.ctrlKey ? "`" : k === " " ? "space" : k;
  const digit = /^Digit(\d)$/.exec(e.code);
  if (digit && e.shiftKey) key = digit[1];
  return [e.ctrlKey && "ctrl", e.shiftKey && "shift", e.altKey && "alt", key].filter(Boolean).join("+");
}

/** "ctrl+shift+arrowleft" -> "Ctrl+Shift+Left". */
export function displayCombo(norm: string): string {
  return norm
    .split(" ")
    .map((combo) => {
      const parts = combo.split("+");
      // "ctrl+=" splits fine; a trailing "+" can't occur (normalized to "=").
      const key = parts.pop() ?? "";
      const keyLabel = DISPLAY[key] ?? (/^f\d+$/.test(key) ? key.toUpperCase() : key.length === 1 ? key.toUpperCase() : key.charAt(0).toUpperCase() + key.slice(1));
      return [...parts.map((m) => m.charAt(0).toUpperCase() + m.slice(1)), keyLabel].join("+");
    })
    .join(" ");
}

/** Keys that can't be a shortcut on their own: they type text or navigate. */
export function needsModifier(norm: string): boolean {
  const parts = norm.split("+");
  const key = parts.pop() ?? "";
  if (parts.includes("ctrl") || parts.includes("alt")) return false;
  if (/^f\d+$/.test(key) || ["escape", "insert", "pause", "contextmenu"].includes(key)) return false;
  return true;
}
