// Breadcrumb drop-down (like VS Code's): opened from a breadcrumb item, it lists a
// folder's children (folders expand in place), a file's siblings, or the symbols of
// the file. Type to filter; arrows, Enter, Right/Left (expand/collapse), Esc.
import { h } from "./dom";

export interface PickerItem {
  label: string;
  icon: HTMLElement;
  /** Shown dimmed after the label (e.g. ":42" for symbols). */
  detail?: string;
  /** Folders: loads the children when expanded. */
  children?: () => Promise<PickerItem[]>;
  /** Files / symbols: what happens when picked. */
  onPick?: () => void;
  /** The item the breadcrumb shows (pre-selected). */
  current?: boolean;
}

interface Row {
  item: PickerItem;
  depth: number;
  expanded: boolean;
  /** Loaded children (folders). */
  kids?: Row[];
  loading?: boolean;
}

let openPicker: { close: () => void; anchor: HTMLElement } | null = null;

export function closeBreadcrumbPicker() {
  openPicker?.close();
}

/** Toggle the picker under `anchor`; `load` gives the top-level items. */
export async function showBreadcrumbPicker(anchor: HTMLElement, load: () => Promise<PickerItem[]>) {
  if (openPicker) {
    const same = openPicker.anchor === anchor;
    openPicker.close();
    if (same) return; // second click on the same crumb closes it
  }
  const filter = h("input", { class: "bc-filter", placeholder: "Type to filter", spellcheck: "false" });
  const list = h("div", { class: "bc-list", role: "tree" });
  const box = h("div", { class: "bc-picker" }, filter, list);
  document.body.append(box);
  const r = anchor.getBoundingClientRect();
  box.style.left = `${Math.max(4, Math.min(r.left, window.innerWidth - 320))}px`;
  box.style.top = `${r.bottom + 2}px`;
  box.style.maxHeight = `${Math.max(160, window.innerHeight - r.bottom - 40)}px`;
  anchor.classList.add("open");

  let roots: Row[] = [];
  let visible: Row[] = [];
  let sel = 0;

  const close = () => {
    box.remove();
    anchor.classList.remove("open");
    window.removeEventListener("mousedown", outside, true);
    window.removeEventListener("blur", close);
    window.removeEventListener("resize", close);
    if (openPicker?.close === close) openPicker = null;
  };
  const outside = (e: MouseEvent) => {
    if (!box.contains(e.target as Node) && !anchor.contains(e.target as Node)) close();
  };
  openPicker = { close, anchor };
  window.addEventListener("mousedown", outside, true);
  window.addEventListener("blur", close);
  window.addEventListener("resize", close);

  const flatten = (rows: Row[], out: Row[] = []) => {
    for (const row of rows) {
      out.push(row);
      if (row.expanded && row.kids) flatten(row.kids, out);
    }
    return out;
  };

  const render = () => {
    const q = filter.value.trim().toLowerCase();
    // Filtering searches everything loaded so far (expanded folders included).
    visible = q ? flattenAll(roots).filter((row) => row.item.label.toLowerCase().includes(q)) : flatten(roots);
    sel = Math.max(0, Math.min(sel, visible.length - 1));
    list.replaceChildren(
      ...visible.map((row, i) => {
        const el = h(
          "div",
          { class: `bc-row${i === sel ? " selected" : ""}${row.item.current ? " current" : ""}`, role: "treeitem", style: { paddingLeft: `${8 + (q ? 0 : row.depth * 14)}px` } },
          h("span", { class: "bc-twistie", text: row.item.children ? (row.loading ? "⟳" : row.expanded ? "⌄" : "›") : "" }),
          row.item.icon,
          h("span", { class: "bc-label", text: row.item.label }),
          row.item.detail ? h("span", { class: "bc-detail", text: row.item.detail }) : null,
        );
        el.addEventListener("mousedown", (e) => {
          e.preventDefault();
          sel = i;
          activate(row);
        });
        return el;
      }),
    );
    if (!visible.length) list.append(h("div", { class: "bc-empty", text: q ? "No matches" : "Empty" }));
    list.children[sel]?.scrollIntoView({ block: "nearest" });
  };

  const flattenAll = (rows: Row[], out: Row[] = []) => {
    for (const row of rows) {
      out.push(row);
      if (row.kids) flattenAll(row.kids, out);
    }
    return out;
  };

  const expand = async (row: Row, open: boolean) => {
    if (!row.item.children) return;
    row.expanded = open;
    if (open && !row.kids) {
      row.loading = true;
      render();
      try {
        row.kids = (await row.item.children()).map((item) => ({ item, depth: row.depth + 1, expanded: false }));
      } catch {
        row.kids = [];
      }
      row.loading = false;
    }
    render();
  };

  const activate = (row: Row | undefined) => {
    if (!row) return;
    if (row.item.children) {
      expand(row, !row.expanded);
      return;
    }
    close();
    row.item.onPick?.();
  };

  filter.addEventListener("input", () => {
    sel = 0;
    render();
  });
  filter.addEventListener("keydown", (e) => {
    const row = visible[sel];
    if (e.key === "ArrowDown") sel = Math.min(sel + 1, visible.length - 1);
    else if (e.key === "ArrowUp") sel = Math.max(sel - 1, 0);
    else if (e.key === "PageDown") sel = Math.min(sel + 10, visible.length - 1);
    else if (e.key === "PageUp") sel = Math.max(sel - 10, 0);
    else if (e.key === "Enter") return e.preventDefault(), activate(row);
    else if (e.key === "ArrowRight" && row?.item.children && !filter.value) return e.preventDefault(), expand(row, true);
    else if (e.key === "ArrowLeft" && row && !filter.value) {
      e.preventDefault();
      if (row.expanded) expand(row, false);
      else {
        // Jump to the parent folder.
        const parent = visible.slice(0, sel).reverse().find((x) => x.depth < row.depth);
        if (parent) sel = visible.indexOf(parent);
        render();
      }
      return;
    } else if (e.key === "Escape") return e.preventDefault(), close();
    else return;
    e.preventDefault();
    render();
  });

  list.append(h("div", { class: "bc-empty", text: "Loading…" }));
  filter.focus();
  try {
    roots = (await load()).map((item) => ({ item, depth: 0, expanded: false }));
  } catch {
    roots = [];
  }
  if (openPicker?.close !== close) return; // closed while loading
  sel = Math.max(0, roots.findIndex((r) => r.item.current));
  render();
}
