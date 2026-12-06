// The spot where a side bar's vertical sash meets the panel's horizontal sash: like VS Code,
// hovering it shows a four-way cursor and dragging it resizes both at once.

export interface SashCornerOptions {
  /** Vertical sash (side bar or function list) and the panel's horizontal sash. */
  vSash: HTMLElement;
  hSash: HTMLElement;
  /** Which end of the horizontal sash the vertical one touches. */
  side: "left" | "right";
  getWidth: () => number;
  setWidth: (w: number) => void;
  getHeight: () => number;
  setHeight: (h: number) => void;
  /** Drag finished (save the settings). */
  done: () => void;
}

const SIZE = 10;
const shown = (el: HTMLElement) => el.style.display !== "none" && el.offsetParent !== null;

export function installSashCorner(o: SashCornerOptions) {
  const corner = document.createElement("div");
  corner.className = "sash-corner";
  document.body.append(corner);

  const place = () => {
    if (!shown(o.vSash) || !shown(o.hSash)) {
      corner.style.display = "none";
      return;
    }
    const v = o.vSash.getBoundingClientRect();
    const hr = o.hSash.getBoundingClientRect();
    // The sashes only meet when the panel spans the editor area right up to that side bar.
    const touches = o.side === "left" ? Math.abs(hr.left - v.right) < 8 : Math.abs(hr.right - v.left) < 8;
    if (!touches || hr.height === 0 || v.height === 0) {
      corner.style.display = "none";
      return;
    }
    corner.style.display = "";
    corner.style.left = `${v.left + v.width / 2 - SIZE / 2}px`;
    corner.style.top = `${hr.top + hr.height / 2 - SIZE / 2}px`;
  };

  // Anything that moves either sash changes the size of one of these.
  const ro = new ResizeObserver(() => place());
  for (const id of ["workbench", "sidebar", "outline", "panel", "editor-area"]) {
    const el = document.getElementById(id);
    if (el) ro.observe(el);
  }
  // Showing / hiding a side bar or the panel toggles its sash's display.
  const mo = new MutationObserver(() => place());
  mo.observe(o.vSash, { attributes: true, attributeFilter: ["style"] });
  mo.observe(o.hSash, { attributes: true, attributeFilter: ["style"] });
  window.addEventListener("resize", place);
  place();

  const highlight = (on: boolean) => {
    o.vSash.classList.toggle("hover", on);
    o.hSash.classList.toggle("hover", on);
  };
  corner.addEventListener("pointerenter", () => highlight(true));
  corner.addEventListener("pointerleave", () => {
    if (!corner.classList.contains("active")) highlight(false);
  });
  corner.addEventListener("pointerdown", (e) => {
    e.preventDefault();
    const startX = e.clientX;
    const startY = e.clientY;
    const startW = o.getWidth();
    const startH = o.getHeight();
    try {
      corner.setPointerCapture(e.pointerId);
    } catch {
      // Synthetic events (UI tests) have no capturable pointer.
    }
    corner.classList.add("active");
    o.vSash.classList.add("active");
    o.hSash.classList.add("active");
    const move = (ev: PointerEvent) => {
      const dx = (ev.clientX - startX) * (o.side === "left" ? 1 : -1);
      o.setWidth(Math.round(Math.max(160, Math.min(window.innerWidth * 0.6, startW + dx))));
      o.setHeight(startH - (ev.clientY - startY));
    };
    const up = () => {
      corner.classList.remove("active");
      o.vSash.classList.remove("active");
      o.hSash.classList.remove("active");
      highlight(false);
      corner.removeEventListener("pointermove", move);
      corner.removeEventListener("pointerup", up);
      corner.removeEventListener("lostpointercapture", up);
      o.done();
    };
    corner.addEventListener("pointermove", move);
    corner.addEventListener("pointerup", up);
    // The window lost the mouse mid-drag (Alt+Tab...): don't stay stuck in drag mode.
    corner.addEventListener("lostpointercapture", up);
  });
}
