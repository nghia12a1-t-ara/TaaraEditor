// Extension webviews: iframes on the `taara-webview` scheme (src-tauri/src/webview.rs),
// with VS Code's theme variables and acquireVsCodeApi() provided by a bootstrap script.
import { invoke } from "@tauri-apps/api/core";
import { currentThemeInfo, themeColors } from "../themes";
import { settings } from "../settings";
import { h } from "./dom";

export const WEBVIEW_ORIGIN = navigator.userAgent.includes("Windows") ? "http://taara-webview.localhost" : "taara-webview://localhost";

// ------------------------------------------------------------------ theme

/** VS Code's defaults for the colors webviews use most (dark / light). */
const DEFAULTS: Record<string, [string, string]> = {
  foreground: ["#cccccc", "#616161"],
  descriptionForeground: ["#ccccccb3", "#717171"],
  disabledForeground: ["#cccccc80", "#61616180"],
  errorForeground: ["#f48771", "#a1260d"],
  focusBorder: ["#007fd4", "#0090f1"],
  "widget.shadow": ["#0000005c", "#00000029"],
  "widget.border": ["#303031", "#c8c8c8"],
  "selection.background": ["#264f78", "#add6ff"],
  "icon.foreground": ["#c5c5c5", "#424242"],
  "sash.hoverBorder": ["#007fd4", "#0090f1"],
  "editor.background": ["#1e1e1e", "#ffffff"],
  "editor.foreground": ["#d4d4d4", "#000000"],
  "editor.selectionBackground": ["#264f78", "#add6ff"],
  "editor.inactiveSelectionBackground": ["#3a3d41", "#e5ebf1"],
  "editor.lineHighlightBackground": ["#ffffff0a", "#0000000a"],
  "editor.findMatchHighlightBackground": ["#ea5c0055", "#ea5c0055"],
  "editorWidget.background": ["#252526", "#f3f3f3"],
  "editorWidget.foreground": ["#cccccc", "#616161"],
  "editorWidget.border": ["#454545", "#c8c8c8"],
  "editorHoverWidget.background": ["#252526", "#f3f3f3"],
  "editorHoverWidget.border": ["#454545", "#c8c8c8"],
  "editorError.foreground": ["#f14c4c", "#e51400"],
  "editorWarning.foreground": ["#cca700", "#bf8803"],
  "editorInfo.foreground": ["#3794ff", "#1a85ff"],
  "editorLineNumber.foreground": ["#858585", "#237893"],
  "editorGroupHeader.tabsBackground": ["#252526", "#f3f3f3"],
  "editorGroup.border": ["#444444", "#e7e7e7"],
  "tab.activeBackground": ["#1e1e1e", "#ffffff"],
  "tab.inactiveBackground": ["#2d2d2d", "#ececec"],
  "sideBar.background": ["#252526", "#f3f3f3"],
  "sideBar.foreground": ["#cccccc", "#616161"],
  "sideBar.border": ["#2b2b2b", "#e5e5e5"],
  "sideBarTitle.foreground": ["#bbbbbb", "#6f6f6f"],
  "sideBarSectionHeader.background": ["#00000000", "#00000000"],
  "sideBarSectionHeader.foreground": ["#cccccc", "#616161"],
  "sideBarSectionHeader.border": ["#cccccc33", "#61616133"],
  "panel.background": ["#1e1e1e", "#ffffff"],
  "panel.border": ["#80808059", "#80808059"],
  "panelTitle.activeForeground": ["#e7e7e7", "#424242"],
  "input.background": ["#3c3c3c", "#ffffff"],
  "input.foreground": ["#cccccc", "#616161"],
  "input.border": ["#00000000", "#cecece"],
  "input.placeholderForeground": ["#a6a6a6", "#767676"],
  "inputOption.activeBackground": ["#007fd466", "#0090f133"],
  "inputOption.activeBorder": ["#007acc", "#007acc"],
  "inputOption.activeForeground": ["#ffffff", "#000000"],
  "inputValidation.errorBackground": ["#5a1d1d", "#f2dede"],
  "inputValidation.errorBorder": ["#be1100", "#be1100"],
  "inputValidation.warningBackground": ["#352a05", "#f6f5d2"],
  "inputValidation.warningBorder": ["#b89500", "#b89500"],
  "inputValidation.infoBackground": ["#063b49", "#d6ecf2"],
  "inputValidation.infoBorder": ["#007acc", "#007acc"],
  "button.background": ["#0e639c", "#007acc"],
  "button.foreground": ["#ffffff", "#ffffff"],
  "button.hoverBackground": ["#1177bb", "#0062a3"],
  "button.border": ["#00000000", "#00000000"],
  "button.secondaryBackground": ["#3a3d41", "#5f6a79"],
  "button.secondaryForeground": ["#ffffff", "#ffffff"],
  "button.secondaryHoverBackground": ["#45494e", "#4c5561"],
  "dropdown.background": ["#3c3c3c", "#ffffff"],
  "dropdown.foreground": ["#f0f0f0", "#616161"],
  "dropdown.border": ["#3c3c3c", "#cecece"],
  "dropdown.listBackground": ["#252526", "#ffffff"],
  "checkbox.background": ["#3c3c3c", "#ffffff"],
  "checkbox.border": ["#6b6b6b", "#919191"],
  "checkbox.foreground": ["#f0f0f0", "#616161"],
  "badge.background": ["#4d4d4d", "#c4c4c4"],
  "badge.foreground": ["#ffffff", "#333333"],
  "activityBarBadge.background": ["#007acc", "#007acc"],
  "activityBarBadge.foreground": ["#ffffff", "#ffffff"],
  "progressBar.background": ["#0e70c0", "#0e70c0"],
  "list.activeSelectionBackground": ["#04395e", "#0060c0"],
  "list.activeSelectionForeground": ["#ffffff", "#ffffff"],
  "list.inactiveSelectionBackground": ["#37373d", "#e4e6f1"],
  "list.hoverBackground": ["#2a2d2e", "#e8e8e8"],
  "list.focusOutline": ["#007fd4", "#0090f1"],
  "list.highlightForeground": ["#2aaaff", "#0066bf"],
  "list.errorForeground": ["#f88070", "#b01011"],
  "list.warningForeground": ["#cca700", "#855f00"],
  "scrollbar.shadow": ["#000000", "#dddddd"],
  "scrollbarSlider.background": ["#79797966", "#64646466"],
  "scrollbarSlider.hoverBackground": ["#646464b3", "#646464b3"],
  "scrollbarSlider.activeBackground": ["#bfbfbf66", "#00000099"],
  "textLink.foreground": ["#3794ff", "#006ab1"],
  "textLink.activeForeground": ["#3794ff", "#006ab1"],
  "textPreformat.foreground": ["#d7ba7d", "#a31515"],
  "textPreformat.background": ["#ffffff1a", "#0000001a"],
  "textBlockQuote.background": ["#222222", "#f2f2f2"],
  "textBlockQuote.border": ["#007acc80", "#007acc80"],
  "textCodeBlock.background": ["#0a0a0a66", "#dcdcdc66"],
  "textSeparator.foreground": ["#ffffff2e", "#0000002e"],
  "toolbar.hoverBackground": ["#5a5d5e50", "#b8b8b850"],
  "toolbar.activeBackground": ["#63666750", "#a6a6a650"],
  "menu.background": ["#252526", "#ffffff"],
  "menu.foreground": ["#cccccc", "#616161"],
  "menu.selectionBackground": ["#04395e", "#0060c0"],
  "menu.selectionForeground": ["#ffffff", "#ffffff"],
  "menu.separatorBackground": ["#606060", "#d4d4d4"],
  "menu.border": ["#454545", "#d4d4d4"],
  "quickInput.background": ["#252526", "#f3f3f3"],
  "quickInput.foreground": ["#cccccc", "#616161"],
  "quickInputList.focusBackground": ["#04395e", "#0060c0"],
  "keybindingLabel.background": ["#8080802b", "#dddddd66"],
  "keybindingLabel.foreground": ["#cccccc", "#555555"],
  "keybindingLabel.border": ["#33333399", "#cccccc66"],
  "keybindingLabel.bottomBorder": ["#44444499", "#bbbbbb66"],
  "notifications.background": ["#252526", "#f3f3f3"],
  "notifications.foreground": ["#cccccc", "#616161"],
  "statusBar.background": ["#007acc", "#007acc"],
  "statusBar.foreground": ["#ffffff", "#ffffff"],
  "titleBar.activeBackground": ["#3c3c3c", "#dddddd"],
  "diffEditor.insertedTextBackground": ["#9ccc2c33", "#9ccc2c40"],
  "diffEditor.removedTextBackground": ["#ff000033", "#ff000033"],
  "diffEditor.insertedLineBackground": ["#9bb95533", "#9bb95533"],
  "diffEditor.removedLineBackground": ["#ff000033", "#ff000033"],
  "gitDecoration.addedResourceForeground": ["#81b88b", "#587c0c"],
  "gitDecoration.modifiedResourceForeground": ["#e2c08d", "#895503"],
  "gitDecoration.deletedResourceForeground": ["#c74e39", "#ad0707"],
  "gitDecoration.untrackedResourceForeground": ["#73c991", "#007100"],
  "charts.foreground": ["#cccccc", "#616161"],
  "charts.red": ["#f14c4c", "#e51400"],
  "charts.blue": ["#3794ff", "#1a85ff"],
  "charts.yellow": ["#cca700", "#bf8803"],
  "charts.orange": ["#d18616", "#d18616"],
  "charts.green": ["#89d185", "#388a34"],
  "charts.purple": ["#b180d7", "#652d90"],
  "terminal.background": ["#1e1e1e", "#ffffff"],
  "terminal.foreground": ["#cccccc", "#333333"],
  "terminal.ansiRed": ["#cd3131", "#cd3131"],
  "terminal.ansiGreen": ["#0dbc79", "#00bc00"],
  "terminal.ansiYellow": ["#e5e510", "#949800"],
  "terminal.ansiBlue": ["#2472c8", "#0451a5"],
  "terminal.ansiMagenta": ["#bc3fbc", "#bc05bc"],
  "terminal.ansiCyan": ["#11a8cd", "#0598bc"],
  "chat.requestBackground": ["#1e1e1e9e", "#ffffff9e"],
  "chat.requestBorder": ["#ffffff1a", "#0000001a"],
  "chat.slashCommandBackground": ["#34414b", "#d2ecff"],
  "chat.slashCommandForeground": ["#40a6ff", "#306ca2"],
  "commandCenter.foreground": ["#cccccc", "#333333"],
  "banner.background": ["#04395e", "#004386"],
  "banner.foreground": ["#ffffff", "#ffffff"],
  "peekViewEditor.background": ["#001f33", "#f2f8fc"],
  "editorGutter.addedBackground": ["#2ea043", "#2ea043"],
  "editorGutter.modifiedBackground": ["#0078d4", "#005fb8"],
  "editorGutter.deletedBackground": ["#f85149", "#f85149"],
};

function themeKindClass(): { kind: string; light: boolean } {
  // Not settings.theme: it is updated only after the theme listeners (this refresh) ran.
  const ui = currentThemeInfo().uiTheme;
  if (ui === "vs") return { kind: "vscode-light", light: true };
  if (ui === "hc-black") return { kind: "vscode-dark vscode-high-contrast", light: false };
  if (ui === "hc-light") return { kind: "vscode-light vscode-high-contrast-light", light: true };
  return { kind: "vscode-dark", light: false };
}

/** CSS variables and body classes for webviews, from the active Taara theme. */
export function webviewTheme() {
  const { kind, light } = themeKindClass();
  const colors: Record<string, string> = {};
  for (const [k, v] of Object.entries(DEFAULTS)) colors[k] = v[light ? 1 : 0];
  Object.assign(colors, themeColors());
  const vars: Record<string, string> = {};
  for (const [k, v] of Object.entries(colors)) if (typeof v === "string") vars[`--vscode-${k.replace(/\./g, "-")}`] = v;
  const editorFont = settings.fontFamily;
  Object.assign(vars, {
    "--vscode-font-family": `-apple-system, BlinkMacSystemFont, "Segoe WPC", "Segoe UI", system-ui, "Ubuntu", "Droid Sans", sans-serif`,
    "--vscode-font-weight": "normal",
    "--vscode-font-size": "13px",
    "--vscode-editor-font-family": editorFont,
    "--vscode-editor-font-weight": "normal",
    "--vscode-editor-font-size": `${settings.fontSize}px`,
  });
  return { vars, kind, id: currentThemeInfo().id };
}

/** VS Code's default webview styles (the page's own CSS comes after and wins). */
const DEFAULT_CSS = `
html { scrollbar-color: var(--vscode-scrollbarSlider-background) var(--vscode-editor-background); }
body { background-color: transparent; color: var(--vscode-foreground); font-family: var(--vscode-font-family); font-weight: var(--vscode-font-weight); font-size: var(--vscode-font-size); margin: 0; padding: 0 20px; }
img, video { max-width: 100%; max-height: 100%; }
a, a code { color: var(--vscode-textLink-foreground); }
p > a { text-decoration: var(--text-link-decoration); }
a:hover { color: var(--vscode-textLink-activeForeground); }
a:focus, input:focus, select:focus, textarea:focus { outline: 1px solid -webkit-focus-ring-color; outline-offset: -1px; }
code { font-family: var(--vscode-editor-font-family); color: var(--vscode-textPreformat-foreground); background-color: var(--vscode-textPreformat-background); padding: 1px 3px; border-radius: 4px; }
pre code { padding: 0; }
blockquote { background: var(--vscode-textBlockQuote-background); border-color: var(--vscode-textBlockQuote-border); }
kbd { background-color: var(--vscode-keybindingLabel-background); color: var(--vscode-keybindingLabel-foreground); border-style: solid; border-width: 1px; border-radius: 3px; border-color: var(--vscode-keybindingLabel-border); border-bottom-color: var(--vscode-keybindingLabel-bottomBorder); box-shadow: inset 0 -1px 0 var(--vscode-widget-shadow); vertical-align: middle; padding: 1px 3px; }
::-webkit-scrollbar { width: 10px; height: 10px; }
::-webkit-scrollbar-corner { background-color: var(--vscode-editor-background); }
::-webkit-scrollbar-thumb { background-color: var(--vscode-scrollbarSlider-background); }
::-webkit-scrollbar-thumb:hover { background-color: var(--vscode-scrollbarSlider-hoverBackground); }
::-webkit-scrollbar-thumb:active { background-color: var(--vscode-scrollbarSlider-activeBackground); }
::highlight(find-highlight) { background-color: var(--vscode-editor-findMatchHighlightBackground); }
`;

const escapeAttr = (s: string) => s.replace(/&/g, "&amp;").replace(/"/g, "&quot;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

/** Insert the bootstrap (with the page's CSP nonce, so CSP allows it) at the top of <head>. */
function compose(html: string, handle: string, state: unknown, storage: Record<string, string>): string {
  const nonce = /nonce-([A-Za-z0-9+/=_-]+)/.exec(html)?.[1];
  const theme = webviewTheme();
  const config = escapeAttr(JSON.stringify({ handle, state, theme, css: DEFAULT_CSS, storage }));
  // Theme classes on <body> from the start, as VS Code does (page scripts may read them early).
  html = html.replace(/<body([^>]*)>/i, (_m, attrs: string) => {
    const cls = /\sclass\s*=\s*"([^"]*)"/i.exec(attrs);
    const extra = ` data-vscode-theme-kind="${theme.kind.split(" ").pop()}" data-vscode-theme-id="${escapeAttr(theme.id)}"`;
    return cls ? `<body${attrs.replace(cls[0], ` class="${cls[1]} ${theme.kind}"`)}${extra}>` : `<body${attrs} class="${theme.kind}"${extra}>`;
  });
  const inject = `<meta name="taara-webview" content="${config}"><script src="${WEBVIEW_ORIGIN}/__taara/bootstrap.js"${nonce ? ` nonce="${nonce}"` : ""}></script>`;
  const head = /<head[^>]*>/i.exec(html);
  if (head) return html.slice(0, head.index + head[0].length) + inject + html.slice(head.index + head[0].length);
  const htmlTag = /<html[^>]*>/i.exec(html);
  if (htmlTag) return html.slice(0, htmlTag.index + htmlTag[0].length) + `<head>${inject}</head>` + html.slice(htmlTag.index + htmlTag[0].length);
  return `<!DOCTYPE html><html><head>${inject}</head><body>${html}</body></html>`;
}

// ------------------------------------------------------------------ frames

export interface FrameEvents {
  onMessage(message: unknown): void;
  onLink(href: string): void;
  onKeydown(init: KeyboardEventInit): void;
  onFocus?(): void;
}

const frames = new Map<Window, WebviewFrame>();
let listening = false;

function listen() {
  if (listening) return;
  listening = true;
  window.addEventListener("message", (e) => {
    const frame = e.source ? frames.get(e.source as Window) : undefined;
    const d = e.data;
    if (!frame || !d || d.__taara !== 1) return;
    if (d.type === "ready") frame.ready();
    else if (d.type === "message") frame.events.onMessage(d.message);
    else if (d.type === "setState") frame.state = d.state;
    else if (d.type === "link") frame.events.onLink(String(d.href));
    else if (d.type === "keydown") frame.events.onKeydown(d);
    else if (d.type === "focus") frame.events.onFocus?.();
    else if (d.type === "storage") frame.saveStorage(d.data);
    else if (d.type === "requestFocus") frame.requestFocus();
  });
}

export class WebviewFrame {
  readonly iframe: HTMLIFrameElement;
  state: unknown = undefined;
  private queue: unknown[] = [];
  private isReady = false;
  private version = 0;
  private roots: string[] = [];
  private win: Window | null = null;

  constructor(
    readonly handle: string,
    readonly events: FrameEvents,
    roots: string[],
    /** localStorage of the webview persists under this key (e.g. extension + view type). */
    private storageKey = "",
  ) {
    listen();
    this.roots = roots;
    this.iframe = h("iframe", {
      class: "webview-frame",
      allow: "clipboard-read; clipboard-write; autoplay",
      // No allow-same-origin: an opaque origin can't use Taara's IPC (Tauri treats our own
      // protocols as trusted), nor reach the editor page.
      sandbox: "allow-scripts allow-forms allow-pointer-lock allow-downloads allow-popups allow-modals",
    }) as HTMLIFrameElement;
    this.iframe.addEventListener("load", () => this.track());
  }

  private track() {
    if (this.win) frames.delete(this.win);
    this.win = this.iframe.contentWindow;
    if (this.win) frames.set(this.win, this);
  }

  setOptions(roots: string[]) {
    this.roots = roots;
  }

  async setHtml(html: string) {
    this.isReady = false;
    await invoke("webview_set_html", { handle: this.handle, html: compose(html, this.handle, this.state, this.loadStorage()), roots: this.roots });
    // The content window exists as soon as the src is set; register it early so "ready" isn't missed.
    this.iframe.src = `${WEBVIEW_ORIGIN}/view/${encodeURIComponent(this.handle)}?v=${++this.version}`;
    this.track();
  }

  private readyAt = 0;

  ready() {
    this.isReady = true;
    this.readyAt = Date.now();
    const q = this.queue;
    this.queue = [];
    for (const m of q) this.send({ __taara: 1, type: "message", message: m });
  }

  post(message: unknown) {
    if (!this.isReady) this.queue.push(message);
    else this.send({ __taara: 1, type: "message", message });
  }

  private send(data: unknown) {
    // Opaque origin: "*" is the only target origin that reaches it.
    this.iframe.contentWindow?.postMessage(data, "*");
  }

  private loadStorage(): Record<string, string> {
    if (!this.storageKey) return {};
    try {
      return JSON.parse(localStorage.getItem(`taara.webview.${this.storageKey}`) ?? "{}");
    } catch {
      return {};
    }
  }

  saveStorage(data: Record<string, string>) {
    if (!this.storageKey) return;
    try {
      localStorage.setItem(`taara.webview.${this.storageKey}`, JSON.stringify(data ?? {}));
    } catch {
      /* quota */
    }
  }

  updateTheme() {
    if (this.isReady) this.send({ __taara: 1, type: "theme", theme: webviewTheme() });
  }

  private lastFocusRequest = 0;

  /** The page focused one of its elements: give the frame the focus (if shown; at most once a second). */
  requestFocus() {
    const now = Date.now();
    // Not while loading (pages focus their input on startup; that shouldn't take the editor's focus).
    if (now - this.readyAt < 1500 || now - this.lastFocusRequest < 1000 || !this.iframe.isConnected || !this.iframe.offsetParent) return;
    this.lastFocusRequest = now;
    this.iframe.focus();
  }

  focus() {
    this.iframe.focus();
    this.send({ __taara: 1, type: "focus" });
  }

  dispose() {
    if (this.win) frames.delete(this.win);
    this.iframe.remove();
    invoke("webview_dispose", { handle: this.handle }).catch(() => {});
  }
}
