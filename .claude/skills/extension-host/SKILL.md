---
name: extension-host
description: Work on Taara's VS Code extension support — add or fix a `vscode` API, debug an extension that misbehaves (Claude Code or others), webviews, diff tabs, activation, contributions. Use when an extension fails, logs "is not supported by Taara yet", or a new API is needed.
---

# Extension host

## How it fits together

```
extension code ──require("vscode")──> src-tauri/exthost/api.js (one API object per extension)
      │                                   │ state / documents: core.js     value types: types.js
      │                                   ▼
      │                          JSON lines over stdin/stdout  (core.js `rpc`)
      ▼                                   │
Node.js process  <── proc_start (process.rs: line bridge, job object kills the tree) ──> Rust
                                          │  proc://line events
                                          ▼
                     src/ext-host.ts: `handlers` (host -> UI requests), `events` (notifications),
                     hostRequest / hostNotify (UI -> host), document / editor / tab sync
```

- Wire format: `{t:"req",id,m,a}` → `{t:"res",id,r|e}`, `{t:"evt",m,a}`. Documents are
  identified by a **key**: the fs path for files, `untitled:<name>`, otherwise the full URI string
  (`_claude_vscode_fs_right:/c%3A/...`). `core.uriFromKey` / `keyFromUri` convert; positions on
  the wire are 0-based `[line, character]`, Monaco is 1-based (`toRange` in ext-host.ts).
- Host start: `startExtensionHost()` (Node from PATH or downloaded), `init` (extensions,
  folders, config, storage) then `start` (activation `*`, `onStartupFinished`,
  `workspaceContains:`, open languages). Restart: command "Developer: Restart Extension Host".
- Logs: OUTPUT panel → "Extension Host" (host stderr, activation times, unsupported API
  warnings) and each extension's own channel (Claude Code: "Claude VSCode").

## Adding or fixing an API

1. Find what the extension calls. For bundled extensions grep the shipped `extension.js`
   (unpacked under the test build's `%LOCALAPPDATA%\com.taaramcu.editor.test\extensions\`, or
   download the VSIX from Open VSX into the scratchpad — read only, never execute it there).
   Unknown members are logged once as `vscode.<ns>.<name> is not supported by Taara yet`.
2. Implement it in `api.js` (namespace objects in `createApi`). If it needs the UI, send a request
   (`rpc.request("name", args)`) or notification (`rpc.notify`) and handle it in `ext-host.ts`
   (`handlers` / `events`, both `satisfies Record<string, Handler>`). Serialize Uris as keys,
   never pass class instances over the wire.
3. Built-in VS Code commands that extensions run (`vscode.diff`, `setContext`,
   `workbench.action.*`, `<viewId>.focus`) are mapped in `builtinCommand()` in ext-host.ts.
4. Test with a small sample extension (a folder with `package.json` + `extension.js`, zipped as
   `extension/...` into a `.vsix`, installed with `invoke("install_vsix", { path })`) through the
   `ui-test` skill, or headless: drive `host.js` from a Node script that answers the requests
   (fast for API-only changes).

## Webviews (keep these properties)

- Served by `src-tauri/src/webview.rs` on `http://taara-webview.localhost` (`/view/<handle>`,
  `/res/<c:/path>` limited to the extensions folder + `localResourceRoots`,
  `/__taara/bootstrap.js`). `asWebviewUri` produces `/res/...` URLs with forward slashes so
  relative CSS/font URLs resolve.
- iframes are sandboxed **without `allow-same-origin`** (opaque origin). Tauri trusts the app's own
  schemes for IPC, so a same-origin webview could call backend commands — verified, do not
  "fix" a webview by adding same-origin. Storage is emulated by the bootstrap.
- The bootstrap re-dispatches host messages with `origin: window.origin, source: window`
  (Claude Code ignores other messages), sets `--vscode-*` theme variables (`webviewTheme()` in
  `src/ui/webviews.ts`), forwards shortcuts, links (opened via `open_external`) and focus requests.
- Webview elements are never re-parented (moving an iframe reloads it): panels float in
  `#extra-layer` and are positioned over their editor group.

## Claude Code specifics

- Chat: webview views `claudeVSCodeSidebar` (+ sessions list, merged into one activity entry)
  and panels `claudeVSCodePanel` (editor tabs; `ViewColumn.Beside` → right group).
- Proposed edits: `vscode.diff(file, _claude_vscode_fs_right:...)` → diff tab (ext-host.ts
  `openDiff`) with its `editor/title` Accept / Reject buttons; it waits for the tab to appear in
  `tabGroups`, closing it = reject. After accept the CLI writes the file; `editor-manager`
  reloads clean documents changed on disk.
- `environmentVariableCollection` (CLAUDE_CODE_SSE_PORT) is applied to new terminals; the IDE
  lock file in `~/.claude/ide/` names "Taara Editor".
- Folder trust prompts and sign-in come from Claude itself; Taara only renders the dialogs.

## Remote (SSH) host

- A remote folder (`ssh://<label>/...`) runs the host **on the SSH host**: `ssh_host_prepare`
  (src-tauri/src/remote_host.rs) copies Node.js / the exthost scripts / extensions to
  `~/.taara-server/`, then `ssh_proc_start` runs it over an exec channel (ids >= 2^30, same
  `proc://` events). `hostMode` in ext-host.ts restarts the host when local <-> remote or the
  `.code-workspace` changes.
- Paths: `toHost` strips `ssh://<label>` from every outgoing string; `fromHost` adds it back only
  to fields in `PATH_KEYS` that start with `/`. A new message field holding a path must use one of
  those names (or be added there), never a bare string array.
- Webview resources: `webview_set_remote` maps remote extension folders to their local copies;
  other remote `localResourceRoots` are read over SFTP.
- Shell integration: terminal-panel.ts installs `__taara_exec` (OSC 633 C/D markers) in remote
  shells; `terminal.exec` / `terminal.execStart|Data|End` carry it to api.js.
- Testing needs a reachable Linux SSH host; the test user types the password in the test window.
