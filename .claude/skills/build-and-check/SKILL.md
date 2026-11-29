---
name: build-and-check
description: Type-check, lint, test and build Taara Editor (Tauri + TypeScript). Use after changing code, before committing, or when the user asks to build an installer.
---

# Build and check Taara Editor

Run from the repository root (the folder with `package.json`).

## 1. Fast checks (after every change)

```bash
npx tsc --noEmit
node --check src-tauri/exthost/host.js src-tauri/exthost/api.js src-tauri/exthost/core.js src-tauri/exthost/types.js
node --check src-tauri/src/webview_bootstrap.js
```

## 2. Rust (after changing `src-tauri/`)

```bash
cd src-tauri
CARGO_BUILD_JOBS=4 cargo clippy --all-targets -- -D warnings
CARGO_BUILD_JOBS=4 cargo test --lib
```

- CI runs clippy with `--locked`: if you added a dependency, commit the updated `Cargo.lock`.
- Tauri commands with many parameters need `#[allow(clippy::too_many_arguments)]`.
- Windows-only code goes behind `#[cfg(windows)]` with a fallback (see `src/win.rs`).

## 3. Builds

| Goal | Command | Output |
|------|---------|--------|
| Dev run (hot reload) | `npm run tauri dev` | window, debug build |
| Installer to ship | `powershell -ExecutionPolicy Bypass -File scripts\build-release.ps1` | `src-tauri/target/release/bundle/nsis/Taara Editor_<ver>_x64-setup.exe` + `.sig` |
| UI-test build | `powershell -ExecutionPolicy Bypass -File scripts\build-release.ps1 -Test` | same paths, product "Taara Editor Test", identifier `com.taaramcu.editor.test`, `window.__taaraDebug` hook |

- Release builds take about 10 minutes: start them with `run_in_background` and wait for the
  notification; set `$env:CARGO_BUILD_JOBS = "4"` first (rustc crashes otherwise on this machine).
- Check the exit code before using the binary. A failed `-Test` build leaves the previous exe in
  place — which may be a non-test build that uses the user's real data folders.
- The release build signs the updater bundle with `%USERPROFILE%\.tauri\taara-editor.key`
  (loaded by the script). Never echo the key or its password file.
- Never hand a `-Test` installer to the user as the real one.

## 4. Before committing

- `npx tsc --noEmit`, clippy and `cargo test --lib` all clean.
- README updated for user-visible changes (features table, shortcuts, extension support).
- Commit only when the user asked; end messages with the attribution line the session specifies.
