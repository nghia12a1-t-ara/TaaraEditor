---
name: ui-test
description: Drive the real Taara Editor window end-to-end over the Chrome DevTools Protocol (WebView2) — click, type, run commands, read state, take screenshots, inspect extension webviews. Use to verify a UI change, reproduce a bug, or test an extension (e.g. Claude Code) inside Taara.
---

# UI tests over the DevTools protocol

The test build exposes `window.__taaraDebug = { editors, monaco, terminal }` and WebView2 opens a
DevTools port when started with `WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS=--remote-debugging-port=N`.
`cdp.mjs` connects to that port and runs a steps module.

## Rules (non-negotiable)

1. **Only the `-Test` build.** It uses identifier `com.taaramcu.editor.test`, so its settings and
   extensions live in `...\com.taaramcu.editor.test`. The user's installed Taara uses
   `com.taaramcu.editor` — never delete, reset or write those folders, and never
   `Stop-Process` every `taara-editor` (the user may have their own window open).
   `run-ui-test.ps1` refuses to run unless the newest installer is a Test build.
2. Test projects live in the session scratchpad, never in the user's repositories.
3. With Claude Code installed: do not send prompts; remove only lock files your run created
   (the runner does this for locks whose owner process is gone).

## Run

```powershell
# 1. build (≈10 min, run in background)
$env:CARGO_BUILD_JOBS = "4"; powershell -ExecutionPolicy Bypass -File scripts\build-release.ps1 -Test
# 2. run a steps module (copy example-steps.mjs to the scratchpad and adapt it)
powershell -ExecutionPolicy Bypass -File .claude\skills\ui-test\run-ui-test.ps1 -Steps <steps.mjs> -Fresh -Shots <scratchpad>\shots
```

`-Fresh` resets the test data folders first (first-run state: the welcome tour shows unless the
steps save `onboarded: true`). Read screenshots with the Read tool.

## Writing steps

A steps module exports `async ({ evalJs, shot, press, sleep, send }) => {}` — see
`example-steps.mjs`. Useful patterns:

- Backend commands: `window.__TAURI_INTERNALS__.invoke("save_settings", { settings })`, then
  `location.reload()` to start from a known session (folder, open files, theme).
- Command Palette: `press("P", "KeyP", 10, 80)` (Ctrl+Shift), set `.quickpick-input` value,
  dispatch `input`, press Enter. Quick pick items react to `mousedown`, not `click`.
- Menus open on `pointerdown` (`.menubar-item`).
- Editors: `__taaraDebug.editors.editor` (focused group), `.mainEditor`, `.rightEditor`,
  `.active`, `.docs`, `.moveDoc(doc, 2)`; edit through `model.pushEditOperations` or
  `editor.trigger("t", "type", { text })`.
- Output channels: `__taaraDebug.terminal.outputShow("Extension Host")` then read `.output-text`.
- Drag & drop: dispatch `dragstart` on the tab with a `new DataTransfer()`, then `dragover` /
  `drop` on `#editor-groups` with `clientX` / `clientY`, then `dragend` on `window`.
- Native dialogs (Tauri `message` / `ask` / file dialogs) can't be clicked over CDP: avoid them
  in tests or stop the app afterwards.

## Inside extension webviews

Webviews are cross-origin iframes (`http://taara-webview.localhost/view/<handle>`), so `evalJs`
can't reach them. Use `iframe-eval.mjs`, which attaches to the iframe target:

```bash
node .claude/skills/ui-test/iframe-eval.mjs 9333 "document.body.innerText.slice(0, 300)" 3000 view-1
```

(arguments: port, expression, ms to keep printing the iframe's console, URL filter such as
`view-1` or `panel-1`). Messages the webview sends show up in the extension's own output channel
(Claude Code: "Claude VSCode") and the host log ("Extension Host").
