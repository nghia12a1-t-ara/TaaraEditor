# Taara Editor (Rust version)

A lightweight code editor for embedded developers, the Rust/Tauri rewrite of the
[Python Taara IDE](https://github.com/nghia12a1-t-ara/TaaraMCU-IDE): a fast editor with build, flash, debug, Git
and Remote SSH for STM32 projects, and support for VS Code extensions (`.vsix`).

- **Backend:** Rust + [Tauri 2](https://v2.tauri.app). It uses the system WebView2, so it ships no Chromium.
- **Editor:** [Monaco](https://microsoft.github.io/monaco-editor/), the editor core of VS Code.
- **UI:** plain TypeScript + CSS, with no UI framework.
- **Installer:** NSIS per-user `setup.exe` (no administrator rights), updates itself from GitHub Releases.

## Install

Download `Taara.Editor_<version>_x64-setup.exe` from the
[latest release](https://github.com/nghia12a1-t-ara/TaaraEditor/releases/latest) and run it.
The first start shows a short welcome tour (theme, tool check, where to start); reopen it with
Help → Welcome Tour.

## Features

| Area | What you get |
|------|--------------|
| Editing | Monaco: multi-cursor, find/replace with regex, folding, bracket colorization, minimap, sticky scroll, word-based completion |
| Line / case / blank operations | Edit menu, like Notepad++: duplicate / delete / move / join lines; sort ascending, descending, ignoring case or as numbers; reverse; remove duplicate, consecutive duplicate, empty or blank lines; UPPERCASE (Ctrl+Shift+U), lowercase (Ctrl+U), Title Case, iNVERT cASE, camelCase, PascalCase, snake_case, kebab-case; trim leading / trailing whitespace, EOL to space, TAB to space, space to TAB. They apply to the selected lines, or to the whole file |
| Bookmarks | **Click a line number** or press Ctrl+F2 to toggle (dragging over the line numbers still selects lines; can be turned off in Settings), F2 / Shift+F2 jump to the next / previous one, Go to Bookmark lists them in all open files. Bookmark Lines Containing… (text or `/regex/`), Inverse, Copy / Cut / Remove Bookmarked Lines, Remove Unmarked Lines. Saved per file. **Bookmarks view** (activity bar, toolbar button or Ctrl+Shift+F2): the bookmarks of every file, open or closed, grouped by file with the line text; click to jump there, × to remove |
| Style Token | Like Notepad++: right click (or Edit → Style Token) → Style all occurrences of token / Style one token / Clear style, with five colors. Uses the selection, or the word at the cursor (whole word, case sensitive). Jump to Next / Previous Styled Text, Copy Styled Text. Shown in the scrollbar and minimap; not saved |
| Macros | Like Notepad++ (Macro menu): **Start / Stop Recording** (Ctrl+Shift+R, **● REC** in the status bar) records typing, cursor moves, deletes, paste, editor commands and Taara commands (not mouse clicks); **Playback** (Ctrl+Alt+R); **Run a Macro Multiple Times…** (a count, or until the end of the file); **Save Current Recorded Macro…**, saved macros listed in the Macro menu, Load / Delete Saved Macro. Playback is one undo step |
| Compare | Compare any two files side by side: Select for Compare / Compare with Selected in the Explorer and tab menus, or File → Compare With… (open, recent or any file). An open file's right side is editable |
| Files | Open file/folder, tabs (drag to reorder, middle-click to close), dirty markers, Save/Save As/Save All, CRLF/LF. **Encodings**: UTF-8 (with or without BOM), UTF-16 LE/BE detected; **Reopen with Encoding** / **Save with Encoding** (status bar or File → Encoding…) for Windows 1250–1258, ISO 8859-2/15, KOI8-R, CP 866, Shift JIS, EUC-JP, GBK, GB 18030, Big5, EUC-KR; saving refuses characters the encoding can't hold instead of corrupting them. Tab menu: Pin, Close Others / to the Right / Saved / All, Copy (Relative) Path, Reveal in Explorer view / File Explorer. **Open Recent** (folders and files), **Reopen Closed Editor** (Ctrl+Shift+T). One window: opening a file from Windows ("Open with", double-click) adds a tab to the running editor |
| Explorer | Lazy file tree, new file/folder, rename, copy path, reveal active file. **Multi-root workspaces**: open a VS Code `.code-workspace` file (File → Open Workspace from File…, also from extensions), Add / Remove Folder to Workspace, workspace settings |
| Search | VS Code-style Search view: regex / case / whole word, **Replace** (preserve case, `$1` groups, live preview, per match / per file / all), files to include / exclude globs, open-editors-only, `.gitignore` toggle, searches unsaved editor content, parallel and cancellable. Quick Open (Ctrl+P) |
| Code navigation | Workspace symbol index in Rust (incremental, parallel): Go to Definition / Peek (F12, Ctrl+Click) for functions, prototypes, macros, enum members, typedefs, globals and struct fields; definition → declaration jump; `#include` navigation; Find All References (Shift+F12); Go to Symbol in Workspace (Ctrl+T) and in File (Ctrl+R); Function List; clickable breadcrumb (a folder lists its folders and files, expandable in place; the file or symbol lists the file's symbols; type to filter) |
| C/C++ IntelliSense | **clangd** (LSP): semantic completion, hover, signature help, errors as you type (with a problems counter), Format Document (Shift+Alt+F), precise definition/references. One-click install of the official clangd (SHA-256 verified). Works without `compile_commands.json`: detects the STM32 device (`-DSTM32F407xx` → Cortex-M4), HAL/LL defines, include folders and the ARM GCC system headers from Makefile / CubeIDE / Keil / **EIDE** projects |
| Terminal | Integrated terminal (Ctrl+`): PowerShell / Command Prompt / Git Bash in a real ConPTY, several terminals, theme colors, Ctrl+C/Ctrl+V copy-paste, **Ctrl+Click on `file.c:12:5` in the output opens it**, resizable / maximizable panel |
| Build / Flash | Build (F7 / Ctrl+Shift+B), Rebuild, Clean, Flash (Ctrl+F8), Build & Flash (Ctrl+F9), toolbar buttons. Auto-detected from Makefile targets (`build` / `clean` / `run` like the Python version), STM32CubeIDE `Debug/makefile`, CMake / CMakePresets, or `.taara/tasks.json`. Flash with STM32CubeProgrammer (standalone or **bundled in STM32CubeIDE**), OpenOCD or st-flash; `${elf}` / `${bin}` resolve to the newest output. Saves all files first; gcc / ld errors go to the **Problems** panel (Ctrl+Shift+M) and the editor |
| Planning | **Planning view** (calendar icon in the activity bar, Ctrl+Alt+P): a to-do list with a **start date** and a **deadline** (optional time of day) and a priority. Quick add understands `Port I2C driver due:fri start:mon !high` (dates: today, tomorrow, mon…sun, +3d, +2w, 20/12, 2026-12-20, `@17:00` for a time). Tasks are grouped into Overdue / Today / In Progress / Upcoming / No Date / Completed; click one to edit title, notes, dates, priority and project in place; right-click for quick dates. **Add to Planning…** in the editor context menu links a task to a line of code (TODO / FIXME comments become the title). Tasks belong to the open project or to all projects. **Reminders** when a task starts, before its deadline (1 day by default, configurable) and when it is overdue, with Open / Go to Code / Remind Me in 1 Hour / Mark as Done; when Taara is in the background also a Windows notification and a flashing taskbar button. The Planning icon shows how many tasks are overdue or for today |
| Activity bar | Right-click it to show or hide its items (Explorer, Search, Source Control, Run and Debug, Extensions, Bookmarks, Planning, extension views, Function List), like VS Code. Run and Debug is hidden by default; its icon shows while its view is open (Ctrl+Shift+D, F5) |
| Serial Monitor | **SERIAL MONITOR** tab of the bottom panel (Ctrl+Alt+M, View / Terminal menu): pick a COM port (ST-LINK Virtual COM Port, USB-UART adapters, with their USB names) and a baud rate (1200 to 2 000 000 or any value), Connect. Several ports at once as tabs. Output keeps the firmware's ANSI colors; **timestamps** per line, **hex view** of received bytes, Ctrl+Click on `file.c:42` in the output. Keys typed in the output go to the device (like PuTTY); the input line sends a whole line with a chosen line ending (None / LF / CR / CR+LF), history with ↑ ↓, or **hex bytes** (`55 AA 01`). Data bits, parity, stop bits, flow control, DTR / RTS and a DTR reset pulse in the ⋯ menu; Save Output… to a `.log` file. A board that is unplugged or re-enumerates after a reset is **reconnected automatically**; Flash releases the port when the flash command uses it (UART bootloader, `port=COM5`) and reopens it afterwards. Connected ports show in the status bar |
| Remote SSH | Built in (pure Rust, `russh`): **⇄** status-bar button or File → Open Remote Folder (SSH). Hosts from `~/.ssh/config` and recently used hosts; **paste a full command** (`ssh -p 50579 -i ~/.ssh/id_work user@host`, also `-l`, `-o Port=/User=/IdentityFile=`, `user@host:port`, `ssh://user@host:port`) and it is parsed into user / host / port / key, then a **folder browser on the host** picks the folder to open (type a path, Tab / Enter to go into a folder, Backspace to go up). While working remotely, File → Open Folder (Ctrl+Shift+O) browses the host by default, with a **Local…** button for a folder on this computer; auth via Windows ssh-agent, `~/.ssh/id_*` keys (ed25519 / ECDSA / RSA, passphrase prompt) or password; `~/.ssh/known_hosts` checked like OpenSSH (fingerprint prompt for new hosts, connection refused when a host key changed). Remote folder in the Explorer over SFTP, edit and save remote files, Search (grep on the host), Quick Open (find on the host), terminal = shell on the host, session restored on restart. Passwords are never stored |
| Debugging | **Run and Debug** view (Ctrl+Shift+D) and Debug menu, like VS Code: F5 builds, starts the GDB server (**ST-LINK_gdbserver** from STM32CubeIDE/CubeProgrammer, or OpenOCD), loads the program and stops at `main()`; or `"server": "none"` to attach to any GDB server (J-Link, pyOCD, QEMU, Renode…). Breakpoints in the gutter / F9 (saved per project, follow edits), F10 / F11 / Shift+F11 / F6 / Shift+F5 / Ctrl+Shift+F5, floating debug toolbar, Variables (expandable structs and pointers, double-click to edit), Watch, Call Stack, hover values, Debug Console for GDB commands. Uses `arm-none-eabi-gdb` from EIDE, CubeIDE or PATH |
| Git | **Source Control** view (Ctrl+Shift+G) with a change-count badge: staged / changes / merge conflicts, stage / unstage / discard per file or all, commit (Ctrl+Enter, smart commit, amend), pull / push (publishes new branches) / sync / fetch, side-by-side **diff viewer** that opens as an editor tab, like VS Code (one tab per file; other files open next to it; Ctrl+S in it saves the file). Editor gutter shows added / modified / deleted lines while you type; Explorer colors files by status (M / U / A / D); branch and ahead/behind in the status bar (click to checkout or create a branch). Uses your installed git, so its config, hooks and credentials apply |
| GitHub Copilot | Inline suggestions (ghost text, Tab to accept, Ctrl+→ word by word) through GitHub's official **Copilot Language Server** (`@github/copilot-language-server` from npm, sha512 verified, run with Node.js). Enable from the **✦ Copilot** status-bar item or "GitHub Copilot: Enable Inline Suggestions"; sign in with GitHub's device code flow. Works for local and remote (SSH) files |
| Languages | C/C++, ASM, linker scripts, Makefile, CMake, Python, Rust, JSON, YAML, XML, Markdown, shell… plus anything installed from a `.vsix`. **Language menu** (like Notepad++): None (Plain Text), the usual ones (C, C++, Python, Shell, Markdown, JSON, HTML), then every language by letter; also Change Language Mode (Ctrl+K M, or click the language in the status bar) and "Language: …" commands. Handy for new unsaved files: Save As then suggests the language's extension. Files without an extension are recognized from their first line (`#!/bin/bash`, `#!/usr/bin/env python3`, `<?xml`, `<!DOCTYPE html>`) |
| Themes | Dark, Light, Monokai, Khaki, plus any VS Code color theme or file icon theme (File → Preferences → File Icon Theme) from a `.vsix` |
| Extensions | Search and install from the [Open VSX](https://open-vsx.org) marketplace (Ctrl+Shift+X), or install a local `.vsix` (button, drag & drop, double-click). Uses the extension's themes, grammars, languages and snippets |
| Toolbar | Notepad++-style toggles in the menu bar row: Word Wrap, Show All Characters (spaces, tabs and `CRLF`/`LF` markers), Function List |
| Updates | Checks GitHub Releases a few seconds after startup (can be turned off in the welcome tour) and shows **⇧ Update x.y.z** in the status bar; Help → Check for Updates… on demand. Install and Restart / Skip This Version / Later. Updates are signed and verified before installing |
| Settings | **File → Preferences → Settings** (Ctrl+,): searchable list by category (Text Editor, Files, Workbench, Terminal, C/C++, Extensions), "Modified only" filter, reset to default per setting; changes apply at once. Also lists the settings of installed extensions (their `contributes.configuration`), and extensions that open their settings page land on it. Editor settings include rulers, line numbers (relative), cursor style and blinking, font ligatures, current line highlight, sticky scroll, bracket pair colorization, auto closing brackets, multi-cursor modifier, smooth scrolling, Ctrl+wheel zoom, format on paste |
| On save / Auto Save | **Trim trailing whitespace** (not in Markdown), **insert final newline**, **trim final newlines**, **format on save** (needs a formatter such as clangd; skipped on automatic saves), end of line for new files. **Auto Save**: off, after a delay, when the editor loses focus, or when the window loses focus; automatic saves never overwrite a file changed on disk and report errors once instead of showing dialogs |
| EditorConfig | `.editorconfig` files (up to `root = true`, local and SSH folders) set `indent_style`, `indent_size`, `tab_width`, `end_of_line`, `trim_trailing_whitespace` and `insert_final_newline` for the files they cover; they win over the settings. Saving a `.editorconfig` applies it to open files. Can be turned off (Settings → Files → EditorConfig) |
| Keyboard shortcuts | **File → Preferences → Keyboard Shortcuts** (Ctrl+K Ctrl+S): every command with its key, search by name, id or key (`"ctrl+s"` in quotes for an exact key), double-click (or Enter) to record a new key, remove or reset; conflicts are flagged. Editor keys (Ctrl+Shift+K, Alt+Up…) can be moved too |
| Hot exit | Like Notepad++: unsaved changes and untitled tabs are backed up a second after each edit, quitting doesn't ask to save, and the next start (also after a crash or power loss) reopens them with their changes. Turn it off in File → Preferences → Hot Exit (then quitting asks about each unsaved file) |
| Files changed outside | Open files reload when another program changes them. If the tab has unsaved changes, a notification offers **Compare** (disk ↔ your version) / Reload / Keep; saving over a newer file asks first. A file deleted on disk keeps its content, its tab is struck through and marked unsaved |
| Navigation | **Go Back / Go Forward** (Alt+Left / Alt+Right, mouse back / forward buttons) through the places you jumped to, across files |
| Session | Window size/position, open folder, open files, active tab, panels, theme and preferences are restored |

The symbol parser is a fast heuristic written in TypeScript ([src/symbols.ts](src/symbols.ts)).
It handles typical firmware code: `typedef struct {…} X_t`, `__attribute__((weak))`,
return types on their own line, C++ methods and constructors, and ASM labels. ctags is not needed.

## Quick start (developers)

Prerequisites: Rust (MSVC toolchain), Node.js 18+. WebView2 ships with Windows 10/11.
The Tauri CLI comes with `npm install`.

```bash
npm install
npm run tauri dev                                              # run with hot reload
npm test                                                       # unit tests of the pure TS modules (tests/run.ts)
powershell -ExecutionPolicy Bypass -File scripts\build-release.ps1  # signed release exe + installer
```

The release build signs the update bundle, so it needs the updater key: the script reads
`%USERPROFILE%\.tauri\taara-editor.key` (and `taara-editor.key.password.txt`) or the
`TAURI_SIGNING_PRIVATE_KEY` / `TAURI_SIGNING_PRIVATE_KEY_PASSWORD` environment variables.
`-Test` keeps the `window.__taaraDebug` hook used by automated UI tests; normal release builds
don't contain it.

Outputs:

- `src-tauri/target/release/taara-editor.exe` is the portable exe.
- `src-tauri/target/release/bundle/nsis/Taara Editor_<version>_x64-setup.exe` is the installer
  (plus `.exe.sig`, its update signature).

Tests:

```bash
cd src-tauri && cargo test     # Rust: encodings, search/replace/globs, symbol parser, index, VSIX, marketplace
npx tsc --noEmit               # frontend type check
```

> **Note:** If `CC`/`CXX` are set globally to MinGW (for example by Qt), MSVC builds break.
> [src-tauri/.cargo/config.toml](src-tauri/.cargo/config.toml) overrides them for this project only.

## Releasing

GitHub Actions ([.github/workflows](.github/workflows)):

- **CI** (`ci.yml`, every push / pull request): `tsc` + Vite build, `cargo clippy -D warnings`, `cargo test`.
- **Release** (`release.yml`, on a `v*` tag): builds the installer, signs the update and creates a
  **draft** GitHub Release with the installer, `.sig` and `latest.json`.

One-time setup: in the GitHub repository, Settings → Secrets and variables → Actions, add
`TAURI_SIGNING_PRIVATE_KEY` (the content of `taara-editor.key`) and
`TAURI_SIGNING_PRIVATE_KEY_PASSWORD`. The public key is in
[tauri.conf.json](src-tauri/tauri.conf.json) (`plugins.updater.pubkey`). Back up the private key:
without it, installed copies can't be updated any more.

To release a version:

```bash
node scripts/version.mjs set 0.2.0      # package.json, Cargo.toml, tauri.conf.json
git commit -am "Release 0.2.0"
git tag v0.2.0 && git push origin main v0.2.0
```

Then review the draft release on GitHub and click **Publish release**. Installed editors find the
update through `https://github.com/nghia12a1-t-ara/TaaraEditor/releases/latest/download/latest.json`,
so only published (non-draft, non-prerelease) releases are offered.

## Keyboard shortcuts

| Action | Shortcut |
|--------|----------|
| New File / Open File / Open Folder | Ctrl+N / Ctrl+O / Ctrl+Shift+O |
| Save / Save As / Save All | Ctrl+S / Ctrl+Shift+S / Ctrl+Alt+S |
| Close Tab / Reopen Closed Tab / Switch Tabs | Ctrl+W / Ctrl+Shift+T / Ctrl+1…9, Ctrl+Tab |
| Find / Replace / Find in Files / Replace in Files | Ctrl+F / Ctrl+H / Ctrl+Shift+F / Ctrl+Shift+H |
| Quick Open / Command Palette | Ctrl+P / Ctrl+Shift+P |
| Go to Line / Symbol in File / Symbol in Workspace | Ctrl+G / Ctrl+R / Ctrl+T |
| Go Back / Go Forward | Alt+Left / Alt+Right |
| Toggle Bookmark / Next / Previous / Bookmarks view | Ctrl+F2 or click the line number / F2 / Shift+F2 / Ctrl+Shift+F2 |
| UPPERCASE / lowercase | Ctrl+Shift+U / Ctrl+U |
| Duplicate / Delete / Move Line | Shift+Alt+Down / Ctrl+Shift+K / Alt+Up, Alt+Down |
| Go to Definition / Peek / References | F12 or Ctrl+Click / Alt+F12 / Shift+F12 |
| Toggle Sidebar / Function List | Ctrl+B / Ctrl+Alt+O |
| Split Editor (move tab to the other group) | Ctrl+\ |
| Explorer / Search / Extensions | Ctrl+Shift+E / F / X |
| Word Wrap / Zoom | Alt+Z / Ctrl+= Ctrl+- Ctrl+0 |
| Color Theme / Settings / Keyboard Shortcuts | Ctrl+K Ctrl+T / Ctrl+, / Ctrl+K Ctrl+S |
| Change Language Mode | Ctrl+K M |
| Record Macro / Playback | Ctrl+Shift+R / Ctrl+Alt+R |
| Toggle Terminal / New Terminal | Ctrl+` / Ctrl+Shift+` |
| Serial Monitor | Ctrl+Alt+M |
| Planning view | Ctrl+Alt+P |
| Start or Continue / Stop / Restart debugging | F5 / Shift+F5 / Ctrl+Shift+F5 |
| Step Over / Into / Out / Pause | F10 / F11 / Shift+F11 / F6 |
| Toggle Breakpoint | F9 |
| Source Control | Ctrl+Shift+G (commit with Ctrl+Enter) |
| Build / Flash / Build and Flash | F7 or Ctrl+Shift+B / Ctrl+F8 / Ctrl+F9 |

## Where data is stored

- `%APPDATA%\com.taaramcu.editor\settings.json` stores settings and the session.
- `%LOCALAPPDATA%\com.taaramcu.editor\extensions\<publisher>.<name>-<version>\` stores unpacked extensions.
- `%LOCALAPPDATA%\com.taaramcu.editor\backups\` holds hot exit backups of unsaved content (removed once saved or closed).

## Project structure

```
TaaraEditor/
├── index.html, src/            # Frontend (TypeScript, bundled by Vite)
│   ├── main.ts                 # Wiring: commands, menus, keybindings, session
│   ├── editor-manager.ts       # Documents, tabs, save/close logic
│   ├── monaco-setup.ts         # Monaco with only the languages we need
│   ├── themes.ts               # VS Code theme JSON -> Monaco rules + workbench CSS vars
│   ├── file-icons.ts           # File icon themes (VS Code iconThemes format)
│   ├── textmate.ts             # TextMate grammars (vscode-textmate + Oniguruma WASM)
│   ├── extension-host.ts       # Applies .vsix contributions
│   ├── symbols.ts              # Function list / breadcrumb parser
│   ├── navigation.ts           # Definition, references, workspace symbols, #include
│   ├── lsp-client.ts           # JSON-RPC client for language servers
│   ├── clangd.ts               # clangd features for Monaco (completion, hover, diagnostics...)
│   ├── build-tasks.ts          # Build / flash orchestration
│   ├── problems.ts             # gcc / ld output parser, Problems store, build markers
│   ├── remote.ts               # ssh:// paths, connect flow (host key / password prompts), remote search
│   ├── gdb-mi.ts               # GDB/MI parser and client
│   ├── debug.ts                # Debug session: server, breakpoints, stepping, variables, watch, hover
│   ├── git.ts                  # Git status, operations, editor gutter
│   ├── line-diff.ts            # Myers line diff for the gutter
│   ├── text-search.ts          # Search / replace in open editors (unsaved content)
│   ├── hot-exit.ts             # Backups of unsaved content, restored on the next start
│   ├── file-conflicts.ts       # Files changed on disk while they have unsaved edits
│   ├── nav-history.ts          # Go Back / Go Forward
│   ├── line-ops.ts             # Line, case and blank operations
│   ├── bookmarks.ts            # Bookmarks (Ctrl+F2 / F2)
│   ├── planning.ts             # Planning: task store and reminders (planning-core.ts: dates, groups, tested)
│   ├── token-styles.ts         # Style Token (Notepad++ token highlighting)
│   ├── serial-format.ts        # Serial Monitor helpers: timestamps, hex dump, hex input
│   ├── compare.ts              # Compare two files
│   ├── encodings.ts            # Encodings for Reopen / Save with Encoding
│   ├── preferences.ts          # Editor settings -> Monaco options
│   ├── save-participants.ts    # Format / trim whitespace / final newline / EOL before saving
│   ├── autosave.ts             # Auto Save
│   ├── editorconfig.ts         # .editorconfig lookup and application (parser: editorconfig-core.ts)
│   ├── keys.ts                 # Key combination parsing and display
│   ├── macro.ts                # Macro recording and playback
│   ├── updater.ts              # Update check / download / install (GitHub Releases)
│   └── ui/                     # Explorer, search, extensions, outline, status bar, menus, quick pick, welcome tour, Settings and Keyboard Shortcuts editors, terminal panel, Serial Monitor
├── tests/run.ts                # Unit tests (npm test, Node's built-in TypeScript support)
├── scripts/
│   ├── version.mjs             # Set / check the version in all three manifests
│   └── build-release.ps1       # Local signed release build
└── src-tauri/                  # Rust backend
    ├── src/fs_cmds.rs          # Read/write with encoding detection, explorer ops, file listing
    ├── src/search.rs           # Search / replace in files (globs, .gitignore, parallel, cancellable)
    ├── src/symbols.rs          # Symbol parser for the index (C/C++, ASM, Python, Rust, JS/TS)
    ├── src/index.rs            # Incremental workspace symbol index
    ├── src/lsp.rs              # Language server bridge, clangd install, embedded compile-flag detection
    ├── src/pty.rs              # Terminal sessions (ConPTY via portable-pty), task runner
    ├── src/serial.rs           # Serial Monitor: COM ports (serialport), reader threads, DTR/RTS
    ├── src/tasks.rs            # Build / clean / flash command detection, flash tools, artifacts
    ├── src/remote.rs           # Remote SSH: ssh_config, auth, known_hosts, SFTP, exec, remote shells
    ├── src/remote_host.rs      # Remote extension host: Node.js / scripts / extensions on the SSH host
    ├── src/copilot.rs          # GitHub Copilot language server install (npm, sha512 verified)
    ├── src/debug.rs            # Process bridge for GDB/MI and GDB servers, debug tool detection
    ├── src/git.rs              # git status (porcelain v2), git commands, file contents at HEAD / index
    ├── src/extensions.rs       # .vsix install/uninstall/list, package.nls.json resolution
    ├── src/marketplace.rs      # Open VSX search / manifest / verified download
    ├── src/settings.rs         # settings.json persistence
    ├── src/backup.rs           # Hot exit backups of unsaved content
    └── tauri.conf.json         # Window + NSIS installer config
```

## VS Code extension support

Extensions follow VS Code's own format. A `.vsix` is unpacked as is, and `package.json` → `contributes` is read.

| Contribution | Status |
|--------------|--------|
| `themes` (color themes, incl. `include` chains, JSONC) | ✅ |
| `grammars` (TextMate `.tmLanguage.json` / plist, injections) | ✅ |
| `languages` (ids, extensions, filenames, `language-configuration.json`) | ✅ |
| `snippets` | ✅ |
| `iconThemes` (file icon themes: Material Icon Theme, vscode-icons…; SVG or icon fonts, light variants) | ✅ |
| `productIconThemes` | ⏳ planned |
| `commands` (Command Palette), `configuration` (defaults, `getConfiguration` / `update`) | ✅ extension host |
| Extension code (`main`, `activationEvents`) | ✅ extension host (Node.js) |
| Webviews: sidebar views (`viewsContainers` + `views`) and panels as editor tabs; `keybindings` with `when` clauses | ✅ extension host |
| `vscode.diff` (diff tabs with `editor/title` buttons such as Accept / Reject), decorations, `environmentVariableCollection` for terminals | ✅ extension host |
| Other `menus`, tree views, custom editors, debug adapters, notebooks | ⏳ |
| Web-only extensions (`browser` entry point) | ✗ |
| VS Code Remote extensions (Remote-SSH, Open Remote - SSH) | ✗ rely on VS Code's remote server architecture; use Taara's built-in Remote SSH instead (extensions then run on the host, see below) |
| Marketplace (Open VSX): search, categories, platform-specific builds (win32-x64), SHA-256 verified download | ✅ |

### Extension host

Extensions with a Node.js entry point (`main`) run in a separate **Node.js process**
([src-tauri/exthost/](src-tauri/exthost/)), like VS Code's extension host, so a slow or crashing
extension can't freeze the editor. The host starts only when an enabled extension has code.

- **Node.js:** the `node.exe` on PATH (18 or newer) is used. Without one, Taara offers to download
  Node.js 22 LTS from nodejs.org (about 30 MB, checked against the release's SHA-256 list) into
  `%LOCALAPPDATA%\com.taaramcu.editor\tools\`.
- **Protocol:** JSON lines over stdin/stdout. Extensions' own `console.log` / stdout goes to the
  **Extension Host** output channel (Developer: Show Extension Host Log).
- **Activation:** `*`, `onStartupFinished`, `onCommand:`, `onLanguage:`, `workspaceContains:`,
  `onView:`, `onUri`, plus the implicit events of contributed commands and views.
- **`vscode` API:** `commands`, `window` (messages as notifications, quick pick, input box with
  validation, open/save dialogs, status bar items, output channels incl. log channels, progress,
  `activeTextEditor` / selections / `edit` / `insertSnippet`, `tabGroups`, terminals),
  `workspace` (folders, `getConfiguration`, text documents and their events, `openTextDocument`,
  `applyEdit`, `fs`, `findFiles`, content and file system providers), `languages` (diagnostics,
  `match`), `env` (clipboard, `openExternal`), `extensions`, `ExtensionContext` (`globalState`,
  `workspaceState`, `secrets`, storage / log URIs, `environmentVariableCollection`) and the value
  types (`Uri`, `Range`, `Selection`, `WorkspaceEdit`, `EventEmitter`, ...). Members that aren't
  implemented are reported once in the host log instead of crashing the extension.
- **Secrets** are encrypted with Windows DPAPI (`secrets.json`, readable only by your Windows
  account). Extension state lives in `%LOCALAPPDATA%\com.taaramcu.editor\ext-storage\`.
- Processes started by extensions are in a Windows job object with the host, so they end with it.
- **Webviews** are iframes served from Taara's own `taara-webview` scheme, with VS Code's
  `acquireVsCodeApi()` (messages, `getState`/`setState`), theme CSS variables (`--vscode-*`,
  `vscode-dark`/`vscode-light` body classes) and default styles. They run **sandboxed with an
  opaque origin**: they can't reach the editor page nor call Taara's backend, and only load files
  from the extension folder / `localResourceRoots`. `localStorage` is emulated and kept per view.
- Tested with **Claude Code**: its chat runs in the sidebar or in an editor tab, with the active
  file as context, sign-in from `~/.claude`, the folder trust prompt, and its IDE MCP server
  (`claude` in the terminal sees "Taara Editor" via `/ide`).
- **Proposed edits** (Claude Code and others): `vscode.diff` opens a side-by-side diff tab whose
  right side can be edited; the extension's `editor/title` buttons (Accept / Reject) appear above
  it, closing the tab rejects, Ctrl+S saves the proposal.
- **Split editor**: drag any tab (a file, or a webview / diff tab such as the Claude Code chat)
  to the right half of the editor, press **Ctrl+\**, or right-click the tab → Move to Right Group;
  drag it back (or Ctrl+\ again) to merge. The right group has its own editor, the status bar and
  commands follow the group you click into, and extensions see both as visible editors. Panels
  opened with `ViewColumn.Beside` go to the right group. Webviews are never reloaded when they move.
- **Remote (SSH) folders**: like VS Code Remote-SSH, the extension host runs **on the SSH host**, so
  extensions see the host's files, tools and processes. On connect Taara copies to
  `~/.taara-server/` on the host: Node.js 22 for Linux when the host has no Node.js 18+ (downloaded
  on this PC from nodejs.org, SHA-256 verified, so the host needs no internet access), the
  extension host scripts, and each extension (the Linux build from Open VSX for platform-specific
  extensions, otherwise a copy). Paths are translated between `ssh://host/path` and the host's
  `/path`; webview resources come from the local copy of the extension or over SFTP; terminals
  and dialogs of extensions work on the host. Linux hosts (x64 / arm64) only.
- **Multi-root workspaces**: `workspace.workspaceFile`, `updateWorkspaceFolders` and
  `ConfigurationTarget.Workspace` (written into the `.code-workspace` file, or the folder's
  `.vscode/settings.json`) work; opening another workspace restarts the host like VS Code reloads
  the window.
- **Shell integration** for extension terminals on SSH hosts: `terminal.shellIntegration.executeCommand`
  streams the command's output (`execution.read()`) and reports its exit code
  (`onDidEndTerminalShellExecution`).
- Chat participants and language model tools (`vscode.chat`, `vscode.lm`) are accepted but there is
  no chat UI; the value types (`LanguageModelTextPart`, `LanguageModelToolResult`...) exist.
- View containers of one extension that share a title and icon (Claude Code's chat and sessions,
  which VS Code splits between its two sidebars) get one activity bar entry with collapsible
  sections. The section VS Code shows for the icon (an activity bar container with no `when`)
  comes first and open: for Claude Code that is Sessions, with Account & Usage and the session
  list; the sidebar chat is the collapsed section below it.
- Files changed outside Taara (by `claude`, git, a build...) are reloaded automatically when they
  have no unsaved changes (undo still works).
- Remote (ssh://) folders: extensions run locally and don't see the remote folder yet.

## Roadmap

- [x] Text editor with VS Code-like workbench
- [x] Declarative VSIX support (themes, grammars, languages, snippets)
- [x] File icon themes from VSIX
- [x] Open VSX marketplace (search, install, update)
- [x] Node extension host + `vscode` API subset, webviews (Claude Code runs)
- [x] LSP (clangd) integration
- [x] Build / flash for STM32 (ported from the Python version)
- [x] Debugging (ST-LINK GDB server / OpenOCD / any GDB server + GDB/MI)
- [x] Integrated terminal
- [x] Git integration (Source Control, diff, gutter)
- [x] Remote SSH
- [x] Auto-update from GitHub Releases, CI / release workflows, first-run welcome tour
- [ ] Debug views for MCUs (registers, SVD peripherals, memory, disassembly)
