# Taara Editor (Rust / Tauri) — notes for Claude

Lightweight VS Code–style editor for embedded (STM32) developers: Tauri 2 (Rust backend,
WebView2) + Monaco + vanilla TypeScript, with a Node.js extension host that runs VS Code
extensions (Claude Code is the reference extension). Windows is the only shipped target.

User-facing features, shortcuts and the release process are in [README.md](README.md) — keep it
updated when you add or change a feature. The user writes in Vietnamese; answer in Vietnamese,
but keep code, comments, commit messages and README in English.

## Layout

- `src/` — front end (TypeScript, bundled by Vite). Entry and wiring: `main.ts` (commands,
  menus, keybindings, session). `editor-manager.ts` owns documents, tabs and the two editor
  groups. `ext-host.ts` is the UI side of the extension host. `ui/` holds views and widgets.
- `src-tauri/src/` — Rust commands, one module per area (`fs_cmds`, `search`, `index`, `lsp`,
  `pty`, `serial`, `remote` (SSH), `process` (process bridge for the extension host), `git`, `extensions`,
  `marketplace`, `exthost` (Node.js), `webview` (extension webview scheme), `secrets`, `win`).
  Every command is registered in `lib.rs` (`generate_handler!`).
- `src-tauri/exthost/` — the extension host itself: plain CommonJS run by Node.js
  (`host.js` entry, `core.js` RPC + documents, `api.js` the `vscode` module, `types.js`).
  Bundled as a Tauri resource; no build step.
- `scripts/` — `version.mjs` (bump/check versions), `build-release.ps1` (signed builds).
- `.github/workflows/` — CI (tsc, clippy, tests) and tag-triggered releases.

## Commands

Run from this folder (PowerShell or Git Bash):

```bash
npx tsc --noEmit                                   # front-end type check (fast, run after every TS change)
npm test                                           # unit tests of pure TS modules (tests/run.ts, Node 22 strip-types)
cd src-tauri && cargo clippy --all-targets -- -D warnings && cargo test --lib
npm run tauri dev                                  # dev run with hot reload
powershell -ExecutionPolicy Bypass -File scripts\build-release.ps1 -Test   # isolated UI-test build
```

- Set `CARGO_BUILD_JOBS=4` for release builds: full parallelism makes rustc crash
  (STATUS_ACCESS_VIOLATION) on this machine. A release build takes ~10 minutes — run it in the
  background.
- A global `CXX` points at Qt's MinGW; `src-tauri/.cargo/config.toml` resets it for MSVC. Don't remove.
- Windows Defender sometimes locks files in `target/` ("os error 32"): just retry.
- `cargo tauri build` / release builds need the updater signing key (`build-release.ps1` loads it
  from `%USERPROFILE%\.tauri\`). Never print, copy or commit the key or its password.

More detail: the `build-and-check`, `ui-test`, `release` and `extension-host` skills in `.claude/skills/`.

## Safety rules (learned the hard way)

- **Never touch the user's installed Taara.** It uses `%APPDATA%\com.taaramcu.editor` and
  `%LOCALAPPDATA%\com.taaramcu.editor` (settings, extensions, secrets). UI tests must use the
  `-Test` build (identifier `com.taaramcu.editor.test`) and only clean the `.test` folders.
  Stop only the process you started (`Start-Process -PassThru`), never every `taara-editor`.
- Claude Code running in a test writes `~/.claude/ide/<port>.lock`; remove only lock files your
  test created (snapshot the folder first). Don't send prompts to Claude from tests.
- Don't commit unless asked, never push or tag without the user's OK (tags trigger releases).
- Webview iframes must stay sandboxed **without** `allow-same-origin`: Tauri treats the app's own
  custom schemes as trusted, so a same-origin webview could call backend commands.
- Downloads (clangd, Node.js, Open VSX) are always checksum-verified; keep it that way.

## Conventions

- No UI framework: build DOM with `h(tag, attrs, ...children)` from `src/ui/dom.ts`; style with
  CSS variables from the theme (`--bg`, `--fg`, `--border`, `--focus`, ...) in `src/styles.css`.
- New settings: add to the `Settings` interface **and** `defaults` in `settings.ts`; nested objects
  also need a merge line in `loadSettings()` or old settings files lose the new defaults.
- New Rust command: `#[tauri::command]` in its module, register in `lib.rs`, call with
  `invoke("name", { camelCaseArgs })` from TS. Plugin permissions live in `capabilities/default.json`.
  Long work goes through `tauri::async_runtime::spawn_blocking`.
- Errors shown to users are plain sentences; Rust commands return `Result<T, String>`.
- Comments explain *why*; keep the existing style (2-space TS, long lines are fine, rustfmt defaults).
- Remote SSH paths are `ssh://<label>/<posix path>`; `api.ts` routes them to `remote.ts`.
  Don't assume a document path is a local file — check `isRemote()`.
- Editor code must work for both groups: use `editors.editor` / `editors.active` (they follow the
  focused group) or `editors.onEachEditor()` for listeners, not `editors.mainEditor`.

## Gotchas when editing files with tools

- The Bash tool rewrites escape sequences (`\n`, `\x1b`, `\\`) inside heredocs. For content with
  backslashes (regexes, Windows paths, `"\n"` literals) use the Write/Edit tools, or write a Python
  patch script with Write and run it.
- Python on Windows defaults to cp1252 stdout and CRLF output: use
  `open(p, 'w', encoding='utf-8', newline='\n')` and `sys.stdout.reconfigure(encoding='utf-8')`.
- PowerShell drops a bare `--` (`npm run x -- --flag` breaks); call `npx tauri ...` directly.
