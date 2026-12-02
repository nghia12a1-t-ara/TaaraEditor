// GitHub Copilot inline suggestions ("ghost text") through the official Copilot
// Language Server (@github/copilot-language-server, installed by copilot.rs and
// run with Node.js). Sign-in uses GitHub's device flow; the server keeps the
// token in its own config folder, like in every other editor.
import { invoke } from "@tauri-apps/api/core";
import { getVersion } from "@tauri-apps/api/app";
import { monaco } from "./monaco-setup";
import { LspClient } from "./lsp-client";
import { editors, type Doc } from "./editor-manager";
import { saveSettings, settings } from "./settings";
import { toLspUri } from "./clangd";
import { isRemote, splitRemote } from "./remote";
import { workspaceFolders } from "./workspace";
import { notify, progressNotification } from "./ui/notifications";
import { showQuickPick } from "./ui/quickpick";
import type { StatusBar } from "./ui/statusbar";
import type { TerminalPanel } from "./ui/terminal-panel";

const LOG = "GitHub Copilot";
const MIN_NODE = 20;

interface Deps {
  statusBar: StatusBar;
  terminal: TerminalPanel;
}

type State = "off" | "starting" | "ready" | "signed-out" | "error" | "warning" | "inactive" | "installing";

let deps: Deps;
let client: LspClient | null = null;
let state: State = "off";
let detail = "";
let user = "";
let startSeq = 0;
const opened = new Map<Doc, { uri: string; version: number; model: monaco.editor.ITextModel; sub: monaco.IDisposable }>();

function log(text: string) {
  deps?.terminal.outputUpdate(LOG, "append", text.endsWith("\n") ? text : text + "\n");
}

function setState(s: State, d = "") {
  state = s;
  detail = d;
  render();
}

function render() {
  if (!deps) return;
  const text = { off: "✦ Copilot (off)", starting: "⟳ Copilot", ready: "✦ Copilot", "signed-out": "✦ Copilot: Sign in", error: "⚠ Copilot", warning: "⚠ Copilot", inactive: "✦ Copilot (inactive)", installing: "⇣ Copilot" }[state];
  const tip = [state === "ready" && user ? `GitHub Copilot — signed in as ${user}` : "GitHub Copilot", detail].filter(Boolean).join("\n");
  deps.statusBar.setExtItem({ handle: "taara.copilot", text, tooltip: tip, alignment: 2, priority: 1000, visible: true, onClick: () => copilotMenu() });
}

// ------------------------------------------------------------------ URIs

function uriOf(doc: Doc): string {
  if (!doc.path) return `untitled:${doc.title}`;
  if (isRemote(doc.path)) {
    const { label, path } = splitRemote(doc.path);
    return `vscode-remote://ssh-remote+${encodeURIComponent(label)}${path.split("/").map(encodeURIComponent).join("/")}`;
  }
  return toLspUri(doc.path);
}

const folderUri = (f: string) => (isRemote(f) ? `vscode-remote://ssh-remote+${encodeURIComponent(splitRemote(f).label)}${splitRemote(f).path}` : toLspUri(f));

// ------------------------------------------------------------------ lifecycle

async function findNode(): Promise<string | null> {
  const n = await invoke<{ path: string; version: string } | null>("node_find").catch(() => null);
  const major = Number(n?.version.replace(/^v/, "").split(".")[0] ?? 0);
  if (n && major >= MIN_NODE) return n.path;
  const choice = await notify({ severity: "info", message: `GitHub Copilot needs Node.js ${MIN_NODE} or newer. Download Node.js 22 LTS from nodejs.org (about 30 MB, checksum verified)?`, items: ["Install Node.js", "Not Now"], source: "GitHub Copilot" });
  if (choice !== 0) return null;
  const p = progressNotification("Installing Node.js…", false, () => {});
  try {
    return (await invoke<{ path: string }>("node_install")).path;
  } catch (e) {
    notify({ severity: "error", message: `Could not install Node.js: ${e}` });
    return null;
  } finally {
    p.close();
  }
}

export async function stopCopilot() {
  startSeq++;
  const c = client;
  client = null;
  for (const o of opened.values()) o.sub.dispose();
  opened.clear();
  if (c) await c.stop();
  setState("off");
}

export async function startCopilot() {
  await stopCopilot();
  const seq = startSeq;
  if (!settings.copilot.enabled) return;
  setState("starting", "Starting the Copilot language server…");
  let server = await invoke<{ script: string; version: string } | null>("copilot_find").catch(() => null);
  if (!server) {
    setState("installing", "Downloading the Copilot language server from npmjs.com…");
    try {
      server = await invoke<{ script: string; version: string }>("copilot_install");
    } catch (e) {
      setState("error", `Could not install the Copilot language server: ${e}`);
      notify({ severity: "error", message: `Could not install GitHub Copilot: ${e}` });
      return;
    }
  }
  if (seq !== startSeq) return;
  const node = await findNode();
  if (seq !== startSeq) return;
  if (!node) return setState("error", "Node.js is not installed");

  let c: LspClient;
  try {
    c = await LspClient.start(node, [server.script, "--stdio"]);
  } catch (e) {
    return setState("error", String(e));
  }
  if (seq !== startSeq) return void c.stop();
  client = c;
  log(`[taara] Copilot language server ${server.version} (${node})`);
  c.onLog((line) => log(line));
  c.onExit((code) => {
    if (client !== c) return;
    client = null;
    opened.forEach((o) => o.sub.dispose());
    opened.clear();
    setState("error", `The Copilot language server exited (code ${code ?? "?"}). Click to restart.`);
  });
  c.onNotification("window/logMessage", (p) => log(p?.message ?? ""));
  c.onNotification("window/showMessage", (p) => notify({ severity: p?.type === 1 ? "error" : p?.type === 2 ? "warning" : "info", message: String(p?.message ?? ""), source: "GitHub Copilot" }));
  c.onRequest("window/showMessageRequest", async (p) => {
    const actions: { title: string }[] = p?.actions ?? [];
    const i = await notify({ severity: p?.type === 1 ? "error" : p?.type === 2 ? "warning" : "info", message: String(p?.message ?? ""), items: actions.map((a) => a.title), source: "GitHub Copilot" });
    return i === null ? null : actions[i];
  });
  c.onRequest("window/showDocument", async (p) => {
    const uri = String(p?.uri ?? "");
    if (/^https?:\/\//i.test(uri)) {
      await invoke("open_external", { url: uri });
      return { success: true };
    }
    return { success: false };
  });
  c.onRequest("workspace/configuration", (p) => (p?.items ?? []).map(() => null));
  c.onNotification("didChangeStatus", (p) => {
    const kind = p?.kind as string;
    const msg = String(p?.message ?? "");
    if (kind === "Normal") setState(user ? "ready" : state === "signed-out" ? "signed-out" : "ready", msg);
    else if (kind === "Error") setState(/sign|auth/i.test(msg) ? "signed-out" : "error", msg);
    else if (kind === "Warning") setState("warning", msg);
    else if (kind === "Inactive") setState("inactive", msg);
  });

  const version = await getVersion().catch(() => "0");
  try {
    await c.request("initialize", {
      processId: null,
      clientInfo: { name: "Taara Editor", version },
      workspaceFolders: workspaceFolders().map((f) => ({ uri: folderUri(f), name: f.split(/[\\/]/).filter(Boolean).pop() })),
      capabilities: { workspace: { workspaceFolders: true }, window: { showDocument: { support: true } } },
      initializationOptions: { editorInfo: { name: "Taara Editor", version }, editorPluginInfo: { name: "Taara Copilot", version } },
    });
  } catch (e) {
    if (client === c) setState("error", String(e));
    return;
  }
  if (seq !== startSeq) return;
  c.notify("initialized", {});
  c.notify("workspace/didChangeConfiguration", { settings: {} });
  syncDocuments();
  await refreshStatus();
}

async function refreshStatus() {
  if (!client) return;
  const r = await client.request<{ status: string; user?: string }>("checkStatus", {}).catch(() => null);
  user = r?.user ?? "";
  if (r?.status === "OK" || r?.status === "MaybeOk") setState("ready", "");
  else if (r?.status === "NotAuthorized") setState("error", "Your GitHub account has no Copilot access. Sign up for Copilot Free on github.com.");
  else setState("signed-out", "Click to sign in to GitHub Copilot");
}

/** The open folders changed. */
export function copilotFoldersChanged() {
  if (client) startCopilot();
}

// ------------------------------------------------------------------ sign in / out

export async function copilotSignIn() {
  if (!settings.copilot.enabled) {
    settings.copilot.enabled = true;
    saveSettings();
  }
  if (!client) await startCopilot();
  const c = client;
  if (!c) return;
  const r = await c.request<{ status?: string; user?: string; userCode?: string; verificationUri?: string; command?: { command: string; arguments?: unknown[] } }>("signIn", {}).catch((e) => {
    notify({ severity: "error", message: `Copilot sign-in failed: ${e instanceof Error ? e.message : e}` });
    return null;
  });
  if (!r) return;
  if (r.status === "AlreadySignedIn" || r.status === "OK") return refreshStatus();
  if (!r.userCode) return refreshStatus();
  await navigator.clipboard.writeText(r.userCode).catch(() => {});
  const choice = await notify({
    severity: "info",
    message: `Your one-time code is ${r.userCode} (copied to the clipboard). Paste it on GitHub to sign in to Copilot.`,
    items: ["Copy & Open GitHub", "Cancel"],
    source: "GitHub Copilot",
  });
  if (choice !== 0) return;
  const p = progressNotification("Waiting for GitHub sign-in…", false, () => {});
  try {
    if (r.command) await c.request("workspace/executeCommand", r.command);
    else if (r.verificationUri) {
      await invoke("open_external", { url: r.verificationUri });
      await c.request("signInConfirm", { userCode: r.userCode });
    }
  } catch (e) {
    notify({ severity: "error", message: `Copilot sign-in failed: ${e instanceof Error ? e.message : e}` });
  } finally {
    p.close();
  }
  await refreshStatus();
  if (state === "ready") notify({ severity: "info", message: `Signed in to GitHub Copilot${user ? ` as ${user}` : ""}.` });
}

export async function copilotSignOut() {
  if (!client) return;
  await client.request("signOut", {}).catch(() => {});
  user = "";
  setState("signed-out", "Signed out");
}

export function copilotMenu() {
  const items = [
    ...(state === "signed-out" || (!user && client) ? [{ label: "Sign in to GitHub Copilot", value: "signin" }] : []),
    ...(!settings.copilot.enabled ? [{ label: "Enable GitHub Copilot", description: "Inline suggestions while you type", value: "enable" }] : []),
    ...(settings.copilot.enabled ? [{ label: "Disable GitHub Copilot", value: "disable" }] : []),
    ...(user ? [{ label: "Sign Out", description: user, value: "signout" }] : []),
    ...(state === "error" ? [{ label: "Restart Copilot", value: "restart" }] : []),
    { label: "Show Copilot Log", value: "log" },
  ];
  showQuickPick(items, { placeholder: detail || "GitHub Copilot" }).then((v) => {
    if (v === "signin") copilotSignIn();
    else if (v === "enable") setCopilotEnabled(true);
    else if (v === "disable") setCopilotEnabled(false);
    else if (v === "signout") copilotSignOut();
    else if (v === "restart") startCopilot();
    else if (v === "log") deps.terminal.outputShow(LOG, false);
  });
}

export async function setCopilotEnabled(on: boolean) {
  settings.copilot.enabled = on;
  saveSettings();
  if (on) {
    await startCopilot();
    if (state === "signed-out") copilotSignIn();
  } else {
    await stopCopilot();
    render();
  }
}

// ------------------------------------------------------------------ documents

function syncDocuments() {
  const c = client;
  if (!c?.running) return;
  for (const [doc, o] of [...opened]) {
    if (!editors.docs.includes(doc) || doc.model !== o.model || o.model.isDisposed()) {
      o.sub.dispose();
      opened.delete(doc);
      c.notify("textDocument/didClose", { textDocument: { uri: o.uri } });
    }
  }
  for (const doc of editors.docs) {
    if (opened.has(doc) || doc.model.isDisposed()) continue;
    const model = doc.model;
    const o = { uri: uriOf(doc), version: 1, model, sub: null as unknown as monaco.IDisposable };
    o.sub = model.onDidChangeContent((e) => {
      if (!client?.running) return;
      o.version++;
      // Copilot requires incremental sync; edits are sent in reverse document order.
      const changes = [...e.changes].sort((a, b) => b.rangeOffset - a.rangeOffset);
      client.notify("textDocument/didChange", {
        textDocument: { uri: o.uri, version: o.version },
        contentChanges: changes.map((ch) => ({ range: { start: { line: ch.range.startLineNumber - 1, character: ch.range.startColumn - 1 }, end: { line: ch.range.endLineNumber - 1, character: ch.range.endColumn - 1 } }, text: ch.text })),
      });
    });
    opened.set(doc, o);
    c.notify("textDocument/didOpen", { textDocument: { uri: o.uri, languageId: model.getLanguageId(), version: 1, text: model.getValue() } });
  }
  focusActive();
}

function focusActive() {
  const doc = editors.active;
  const o = doc ? opened.get(doc) : undefined;
  client?.notify("textDocument/didFocus", o ? { textDocument: { uri: o.uri } } : {});
}

// ------------------------------------------------------------------ inline suggestions

interface CopilotItem {
  insertText: string;
  range: { start: { line: number; character: number }; end: { line: number; character: number } };
  command?: { command: string; arguments?: unknown[]; title?: string };
}
type Completions = monaco.languages.InlineCompletions<monaco.languages.InlineCompletion & { raw: CopilotItem }>;

function registerProvider() {
  monaco.editor.registerCommand("taara.copilot.accepted", (_accessor, raw: CopilotItem) => {
    if (raw?.command) client?.request("workspace/executeCommand", raw.command).catch(() => {});
  });
  monaco.languages.registerInlineCompletionsProvider({ pattern: "**" }, <monaco.languages.InlineCompletionsProvider<Completions>>{
    async provideInlineCompletions(model, position, context, token): Promise<Completions | undefined> {
      const c = client;
      if (!c?.running || state !== "ready") return;
      const entry = [...opened.values()].find((o) => o.model === model);
      if (!entry) return;
      const opts = model.getOptions();
      const res = await c
        .request<{ items?: CopilotItem[] }>(
          "textDocument/inlineCompletion",
          {
            textDocument: { uri: entry.uri, version: entry.version },
            position: { line: position.lineNumber - 1, character: position.column - 1 },
            context: { triggerKind: context.triggerKind === monaco.languages.InlineCompletionTriggerKind.Explicit ? 1 : 2 },
            formattingOptions: { tabSize: opts.tabSize, insertSpaces: opts.insertSpaces },
          },
          { isCancellationRequested: token.isCancellationRequested, onCancellationRequested: (cb) => token.onCancellationRequested(cb) },
        )
        .catch(() => null);
      if (!res?.items?.length || token.isCancellationRequested) return;
      const eol = model.getEOL();
      return {
        items: res.items.map((it) => ({
          insertText: it.insertText.replace(/\r?\n/g, eol),
          range: new monaco.Range(it.range.start.line + 1, it.range.start.character + 1, it.range.end.line + 1, it.range.end.character + 1),
          command: { id: "taara.copilot.accepted", title: "Accept", arguments: [it] },
          raw: it,
        })),
      };
    },
    handleItemDidShow(_completions, item) {
      client?.notify("textDocument/didShowCompletion", { item: item.raw });
    },
    handlePartialAccept(_completions, item, acceptedCharacters) {
      client?.notify("textDocument/didPartiallyAcceptCompletion", { item: item.raw, acceptedLength: acceptedCharacters });
    },
    freeInlineCompletions() {},
  });
}

// ------------------------------------------------------------------ setup

export function initCopilot(d: Deps) {
  deps = d;
  registerProvider();
  editors.on("docs", () => syncDocuments());
  editors.on("active", () => {
    syncDocuments();
    focusActive();
  });
  render();
  if (settings.copilot.enabled) startCopilot();
}
