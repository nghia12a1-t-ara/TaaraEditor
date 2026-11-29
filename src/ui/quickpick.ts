// Quick pick (filterable list, like VS Code's Ctrl+P) and a simple input box.
import { h } from "./dom";

export interface PickItem<T> {
  label: string;
  description?: string;
  detail?: string;
  value: T;
}

let current: { close: (v: any) => void } | null = null;

/** Fuzzy match: all query chars appear in order. Returns a score (higher = better) or null. */
export function fuzzyScore(query: string, text: string): number | null {
  if (!query) return 0;
  const q = query.toLowerCase();
  const t = text.toLowerCase();
  const idx = t.indexOf(q);
  if (idx >= 0) return 1000 - idx - t.length * 0.01;
  let ti = 0;
  let score = 0;
  for (const ch of q) {
    const found = t.indexOf(ch, ti);
    if (found < 0) return null;
    score -= found - ti;
    ti = found + 1;
  }
  return score;
}

export function showQuickPick<T>(
  items: PickItem<T>[] | (() => Promise<PickItem<T>[]>),
  opts: {
    placeholder?: string;
    activeIndex?: number;
    onHighlight?: (item: PickItem<T>) => void;
    matchOn?: (i: PickItem<T>) => string;
    initialValue?: string;
    /** Dynamic mode: results come from this function (already ranked), not fuzzy filtering. */
    query?: (q: string) => Promise<PickItem<T>[]>;
  } = {},
): Promise<T | null> {
  current?.close(null);
  return new Promise((resolve) => {
    let all: PickItem<T>[] = Array.isArray(items) ? items : [];
    let shown: PickItem<T>[] = [];
    let sel = opts.activeIndex ?? 0;
    const input = h("input", { class: "quickpick-input", placeholder: opts.placeholder ?? "", spellcheck: "false", value: opts.initialValue ?? "" });
    const list = h("div", { class: "quickpick-list" });
    const box = h("div", { class: "quickpick" }, input, list);
    const backdrop = h("div", { class: "quickpick-backdrop" }, box);
    const prevFocus = document.activeElement as HTMLElement | null;

    const close = (v: T | null) => {
      backdrop.remove();
      current = null;
      prevFocus?.focus?.();
      resolve(v);
    };
    current = { close };

    const render = () => {
      const q = opts.query ? "" : input.value.trim();
      const match = opts.matchOn ?? ((i: PickItem<T>) => i.label + " " + (i.description ?? ""));
      shown = q
        ? all
            .map((i) => ({ i, s: fuzzyScore(q, match(i)) }))
            .filter((x): x is { i: PickItem<T>; s: number } => x.s !== null)
            .sort((a, b) => b.s - a.s)
            .slice(0, 200)
            .map((x) => x.i)
        : all.slice(0, 200);
      sel = Math.max(0, Math.min(sel, shown.length - 1));
      list.replaceChildren(
        ...shown.map((item, i) =>
          h(
            "div",
            {
              class: `quickpick-item${i === sel ? " selected" : ""}`,
              onmousedown: (e: Event) => {
                e.preventDefault();
                close(item.value);
              },
            },
            h("span", { class: "qp-label", text: item.label }),
            item.description ? h("span", { class: "qp-desc", text: item.description }) : null,
            item.detail ? h("div", { class: "qp-detail", text: item.detail }) : null,
          ),
        ),
      );
      if (!shown.length) list.append(h("div", { class: "quickpick-empty", text: "No matching results" }));
      list.children[sel]?.scrollIntoView({ block: "nearest" });
      if (shown[sel]) opts.onHighlight?.(shown[sel]);
    };

    let querySeq = 0;
    let queryTimer: number | undefined;
    input.addEventListener("input", () => {
      sel = 0;
      if (!opts.query) return render();
      window.clearTimeout(queryTimer);
      queryTimer = window.setTimeout(async () => {
        const seq = ++querySeq;
        const items = await opts.query!(input.value.trim()).catch(() => []);
        if (seq !== querySeq || current?.close !== close) return;
        all = items;
        render();
      }, 80);
    });
    input.addEventListener("keydown", (e) => {
      if (e.key === "ArrowDown") sel = Math.min(sel + 1, shown.length - 1);
      else if (e.key === "ArrowUp") sel = Math.max(sel - 1, 0);
      else if (e.key === "PageDown") sel = Math.min(sel + 10, shown.length - 1);
      else if (e.key === "PageUp") sel = Math.max(sel - 10, 0);
      else if (e.key === "Enter") return close(shown[sel]?.value ?? null);
      else if (e.key === "Escape") return close(null);
      else return;
      e.preventDefault();
      render();
    });
    input.addEventListener("blur", () => setTimeout(() => current?.close === close && close(null), 100));
    backdrop.addEventListener("mousedown", (e) => {
      if (e.target === backdrop) close(null);
    });

    document.body.append(backdrop);
    input.focus();
    input.select();
    if (Array.isArray(items)) render();
    else {
      list.append(h("div", { class: "quickpick-empty", text: "Loading…" }));
      items().then((loaded) => {
        all = loaded;
        if (current?.close === close) render();
      });
    }
  });
}

/** Single-line input box. Resolves to null when cancelled. */
export function showInputBox(opts: { prompt: string; value?: string; selectBaseName?: boolean; password?: boolean; validate?: (v: string) => string | null; /** Shown until the value is edited. */ initialError?: string }): Promise<string | null> {
  current?.close(null);
  return new Promise((resolve) => {
    const input = h("input", { class: "quickpick-input", value: opts.value ?? "", spellcheck: "false", type: opts.password ? "password" : "text", autocomplete: "off" });
    const msg = h("div", { class: "inputbox-message", text: opts.prompt });
    const box = h("div", { class: "quickpick" }, input, msg);
    const backdrop = h("div", { class: "quickpick-backdrop" }, box);
    const close = (v: string | null) => {
      backdrop.remove();
      current = null;
      resolve(v);
    };
    current = { close };
    const check = () => {
      const err = opts.validate?.(input.value) ?? null;
      msg.textContent = err ?? opts.prompt;
      msg.classList.toggle("error", !!err);
      return !err;
    };
    input.addEventListener("input", check);
    if (opts.initialError) {
      msg.textContent = opts.initialError;
      msg.classList.add("error");
    }
    input.addEventListener("keydown", (e) => {
      // Passwords are taken verbatim (spaces are significant).
      if (e.key === "Enter" && check() && input.value.trim()) close(opts.password ? input.value : input.value.trim());
      else if (e.key === "Escape") close(null);
    });
    input.addEventListener("blur", () => setTimeout(() => current?.close === close && close(null), 100));
    document.body.append(backdrop);
    input.focus();
    const v = input.value;
    const dot = v.lastIndexOf(".");
    if (opts.selectBaseName && dot > 0) input.setSelectionRange(0, dot);
    else input.select();
  });
}

// ------------------------------------------------------------------ folder picker

export interface FolderPickerOptions {
  title: string;
  /** Folder shown first (POSIX path, e.g. the remote home). */
  start: string;
  /** Sub-folder names of a folder; throws if it can't be read. */
  list: (dir: string) => Promise<string[]>;
  /** Extra buttons next to OK (e.g. "Local…"); clicking one resolves `{ button }`. */
  buttons?: { label: string; title?: string; value: string }[];
}

export type FolderPickResult = { folder: string } | { button: string } | null;

/** Collapse `//`, `.` and `..` in an absolute POSIX path; keeps a trailing slash. */
function normalizePosix(p: string): string {
  const trailing = p.endsWith("/");
  const out: string[] = [];
  for (const part of p.split("/")) {
    if (!part || part === ".") continue;
    if (part === "..") out.pop();
    else out.push(part);
  }
  const s = "/" + out.join("/");
  return trailing && s !== "/" ? s + "/" : s;
}

/**
 * Browse folders like VS Code's "simple file dialog": the input holds a path,
 * the list shows the sub-folders of its directory part filtered by the last
 * segment. Enter / click on a folder goes into it; "Open this folder" or OK
 * accepts. Works with any POSIX file system (used for SSH hosts).
 */
export function showFolderPicker(opts: FolderPickerOptions): Promise<FolderPickResult> {
  current?.close(null);
  return new Promise((resolve) => {
    type Row = { kind: "open" | "up" | "dir"; label: string; name?: string };
    const start = normalizePosix(opts.start.endsWith("/") ? opts.start : opts.start + "/");
    const input = h("input", { class: "quickpick-input", value: start, spellcheck: "false", autocomplete: "off" });
    const ok = h("button", { class: "fp-btn primary", text: "OK", title: "Open the folder typed in the box" });
    const extra = (opts.buttons ?? []).map((b) => {
      const el = h("button", { class: "fp-btn", text: b.label, title: b.title ?? "" });
      el.addEventListener("mousedown", (e) => e.preventDefault());
      el.addEventListener("click", () => close({ button: b.value }));
      return el;
    });
    const msg = h("div", { class: "fp-message" });
    const list = h("div", { class: "quickpick-list" });
    const head = h("div", { class: "fp-head" }, h("span", { class: "fp-title", text: opts.title }), ...extra, ok);
    const box = h("div", { class: "quickpick folder-picker" }, head, input, msg, list);
    const backdrop = h("div", { class: "quickpick-backdrop" }, box);
    const prevFocus = document.activeElement as HTMLElement | null;
    const cache = new Map<string, Promise<string[]>>();
    let rows: Row[] = [];
    let sel = 0;
    let seq = 0;

    const close = (v: FolderPickResult) => {
      backdrop.remove();
      current = null;
      prevFocus?.focus?.();
      resolve(v);
    };
    current = { close };

    const split = () => {
      const v = input.value.startsWith("/") ? input.value : "/" + input.value;
      const i = v.lastIndexOf("/");
      return { dir: normalizePosix(v.slice(0, i + 1) || "/"), filter: v.slice(i + 1) };
    };
    const folderOfInput = () => {
      const { dir, filter } = split();
      return normalizePosix(filter ? `${dir}${filter}` : dir).replace(/(.)\/$/, "$1");
    };
    const load = (dir: string) => {
      let p = cache.get(dir);
      if (!p) {
        p = opts.list(dir).then((names) => names.sort((a, b) => Number(a.startsWith(".")) - Number(b.startsWith(".")) || a.localeCompare(b)));
        cache.set(dir, p);
        p.catch(() => cache.delete(dir));
      }
      return p;
    };

    const draw = () => {
      sel = Math.max(0, Math.min(sel, rows.length - 1));
      list.replaceChildren(
        ...rows.map((r, i) => {
          const el = h("div", { class: `quickpick-item fp-${r.kind}${i === sel ? " selected" : ""}` }, h("span", { class: "qp-label", text: r.label }));
          el.addEventListener("mousedown", (e) => {
            e.preventDefault();
            sel = i;
            activate();
          });
          return el;
        }),
      );
      list.children[sel]?.scrollIntoView({ block: "nearest" });
    };

    const refresh = async () => {
      const { dir, filter } = split();
      const mine = ++seq;
      msg.textContent = "Loading…";
      msg.classList.remove("error");
      let names: string[];
      try {
        names = await load(dir);
      } catch (e) {
        if (mine !== seq) return;
        // SFTP errors often repeat themselves ("No such file: No such file").
        const why = (e instanceof Error ? e.message : String(e)).replace(/^(.+): \1$/, "$1");
        msg.textContent = `Cannot read ${dir}: ${why}`;
        msg.classList.add("error");
        rows = dir !== "/" ? [{ kind: "up", label: "📁 .." }] : [];
        sel = 0;
        return draw();
      }
      if (mine !== seq) return;
      const f = filter.toLowerCase();
      const matches = names.filter((n) => n.toLowerCase().startsWith(f));
      const exact = !!filter && names.includes(filter);
      msg.textContent = filter
        ? matches.length
          ? ""
          : `No folder named "${filter}" in ${dir}`
        : `${names.length} folder${names.length === 1 ? "" : "s"} in ${dir}`;
      rows = [
        ...(!filter || exact ? [{ kind: "open" as const, label: `✓ Open this folder   ${folderOfInput()}` }] : []),
        ...(!filter && dir !== "/" ? [{ kind: "up" as const, label: "📁 .." }] : []),
        ...matches.map((n) => ({ kind: "dir" as const, label: `📁 ${n}`, name: n })),
      ];
      // Typing a name highlights the first matching folder (Enter goes into it).
      sel = filter && exact ? Math.min(1, rows.length - 1) : 0;
      draw();
    };

    const navigate = (path: string) => {
      input.value = normalizePosix(path.endsWith("/") ? path : path + "/");
      sel = 0;
      refresh();
    };

    const activate = () => {
      const r = rows[sel];
      const { dir } = split();
      if (!r || r.kind === "open") return close({ folder: folderOfInput() });
      if (r.kind === "up") return navigate(dir + "../");
      navigate(dir + r.name + "/");
    };

    ok.addEventListener("mousedown", (e) => e.preventDefault());
    ok.addEventListener("click", () => close({ folder: folderOfInput() }));
    input.addEventListener("input", () => {
      sel = 0;
      refresh();
    });
    input.addEventListener("keydown", (e) => {
      if (e.key === "ArrowDown") sel = Math.min(sel + 1, rows.length - 1);
      else if (e.key === "ArrowUp") sel = Math.max(sel - 1, 0);
      else if (e.key === "Enter") {
        e.preventDefault();
        return activate();
      } else if (e.key === "Tab") {
        // Complete to the highlighted folder.
        const r = rows[sel];
        if (r?.kind === "dir" || r?.kind === "up") {
          e.preventDefault();
          activate();
        }
        return;
      } else if (e.key === "Backspace" && input.selectionStart === input.value.length && input.value.endsWith("/") && input.value !== "/") {
        // Backspace right after a "/" goes up one folder.
        e.preventDefault();
        return navigate(split().dir + "../");
      } else if (e.key === "Escape") return close(null);
      else return;
      e.preventDefault();
      draw();
    });
    input.addEventListener("blur", () => setTimeout(() => current?.close === close && document.activeElement !== input && close(null), 150));
    backdrop.addEventListener("mousedown", (e) => {
      if (e.target === backdrop) close(null);
    });

    document.body.append(backdrop);
    input.focus();
    input.setSelectionRange(input.value.length, input.value.length);
    refresh();
  });
}
