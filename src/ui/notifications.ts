// VS Code-style notifications: toasts at the bottom right with action buttons
// (showInformationMessage & co.), or a centered dialog for modal messages.
import { h } from "./dom";

export type NotifySeverity = "info" | "warning" | "error";

export interface NotifyOptions {
  severity: NotifySeverity;
  message: string;
  detail?: string;
  /** Button labels; the promise resolves with the clicked index. */
  items?: string[];
  modal?: boolean;
  /** Shown under the message, e.g. the extension's name. */
  source?: string;
}

const ICON: Record<NotifySeverity, string> = { info: "ⓘ", warning: "⚠", error: "⊗" };
let container: HTMLElement | null = null;

function host() {
  if (!container) {
    container = h("div", { class: "notifications" });
    document.body.append(container);
  }
  return container;
}

/** Show a notification; resolves with the index of the clicked button, or null when dismissed. */
export function notify(o: NotifyOptions): Promise<number | null> {
  return new Promise((resolve) => {
    const items = o.items ?? [];
    let done = false;
    const finish = (v: number | null) => {
      if (done) return;
      done = true;
      el.remove();
      backdrop?.remove();
      resolve(v);
    };
    const buttons = items.map((label, i) => {
      const b = h("button", { class: `notif-btn${i === 0 ? " primary" : ""}`, text: label });
      b.addEventListener("click", () => finish(i));
      return b;
    });
    if (o.modal) buttons.push(Object.assign(h("button", { class: "notif-btn", text: items.length ? "Cancel" : "OK" }), { onclick: () => finish(null) }));
    const close = h("button", { class: "icon-button notif-close", title: "Close", text: "✕" });
    close.addEventListener("click", () => finish(null));
    const el = h(
      "div",
      { class: `notification ${o.severity}${o.modal ? " modal" : ""}`, role: o.modal ? "alertdialog" : "status" },
      h("div", { class: "notif-main" }, h("span", { class: `notif-icon ${o.severity}`, text: ICON[o.severity] }), h("div", { class: "notif-text" }, h("div", { class: "notif-message", text: o.message }), o.detail ? h("div", { class: "notif-detail", text: o.detail }) : null), o.modal ? null : close),
      h("div", { class: "notif-foot" }, h("span", { class: "notif-source", text: o.source ? `Source: ${o.source}` : "" }), h("div", { class: "notif-buttons" }, ...buttons)),
    );
    let backdrop: HTMLElement | null = null;
    if (o.modal) {
      backdrop = h("div", { class: "notif-backdrop" }, el);
      document.body.append(backdrop);
      (buttons[0] as HTMLButtonElement | undefined)?.focus();
      backdrop.addEventListener("keydown", (e) => {
        if (e.key === "Escape") finish(null);
      });
    } else {
      host().append(el);
      // Messages without actions go away by themselves, like VS Code.
      if (!items.length && o.severity === "info") setTimeout(() => finish(null), 10000);
    }
  });
}

/** A notification with a progress bar (vscode.window.withProgress, Notification location). */
export function progressNotification(title: string, cancellable: boolean, onCancel: () => void) {
  const msg = h("div", { class: "notif-detail" });
  const bar = h("div", { class: "notif-progress" }, h("div", { class: "notif-progress-fill" }));
  const cancel = h("button", { class: "notif-btn", text: "Cancel" });
  cancel.addEventListener("click", onCancel);
  const el = h(
    "div",
    { class: "notification info", role: "status" },
    bar,
    h("div", { class: "notif-main" }, h("span", { class: "notif-icon info", text: "⟳" }), h("div", { class: "notif-text" }, h("div", { class: "notif-message", text: title }), msg)),
    cancellable ? h("div", { class: "notif-foot" }, h("span"), h("div", { class: "notif-buttons" }, cancel)) : null,
  );
  host().append(el);
  let total = 0;
  return {
    report(message?: string, increment?: number) {
      if (message !== undefined) msg.textContent = message;
      if (increment) {
        total = Math.min(100, total + increment);
        bar.classList.add("determinate");
        (bar.firstChild as HTMLElement).style.width = `${total}%`;
      }
    },
    close() {
      el.remove();
    },
  };
}
