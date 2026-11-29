---
name: release
description: Prepare a Taara Editor release — bump the version in all manifests, verify, and (only with the user's approval) tag and push so GitHub Actions builds the signed installer and auto-update files. Use when the user asks to release, publish or bump the version.
---

# Releasing Taara Editor

Repository: `github.com/nghia12a1-t-ara/TaaraEditor` (this folder is the repo root). The
in-app updater reads `https://github.com/nghia12a1-t-ara/TaaraEditor/releases/latest/download/latest.json`,
configured with the public key in `src-tauri/tauri.conf.json` (`plugins.updater`).

## Steps

1. Make sure the work is committed and checks pass (see the `build-and-check` skill).
2. Bump the version everywhere (package.json, src-tauri/Cargo.toml, src-tauri/tauri.conf.json):
   ```bash
   node scripts/version.mjs            # show current versions
   node scripts/version.mjs set 0.2.0  # semver, no "v"
   ```
   Then let Cargo refresh `Cargo.lock` (`cd src-tauri && cargo check`), and commit
   `Release 0.2.0` with the lock file.
3. **Ask the user before pushing or tagging** — a `v*` tag starts the Release workflow, which
   builds and uploads a public release draft:
   ```bash
   git tag v0.2.0
   git push origin main v0.2.0
   ```
4. The workflow (`.github/workflows/release.yml`) checks `node scripts/version.mjs check <tag>`,
   builds with tauri-action and creates a **draft** release with the installer, its `.sig`
   and `latest.json`. The user reviews and clicks "Publish release" on GitHub; installed editors
   only see published releases.

## Notes

- Signing uses the repository secrets `TAURI_SIGNING_PRIVATE_KEY` and
  `TAURI_SIGNING_PRIVATE_KEY_PASSWORD`; the local copy is `%USERPROFILE%\.tauri\taara-editor.key`
  (+ `.key.password.txt`). Never print, copy into the repo, or commit them. Losing the key means
  installed copies can no longer update.
- A local signed build: `scripts\build-release.ps1` (not `-Test`, whose output is a separate
  "Taara Editor Test" app for UI tests and must not be shipped).
- `workflow_dispatch` on the Release workflow rebuilds an existing tag (input `tag`).
- CI (`ci.yml`) runs on pushes / PRs: `npm run build`, clippy `-D warnings`, `cargo test`.
