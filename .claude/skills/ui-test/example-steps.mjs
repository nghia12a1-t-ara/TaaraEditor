// Example UI test: open a folder and a file, run a command from the palette, check the result.
// Copy it to the scratchpad, adapt, then run:
//   powershell -ExecutionPolicy Bypass -File .claude\skills\ui-test\run-ui-test.ps1 -Steps <copy> -Fresh
//
// Helpers given by cdp.mjs: evalJs(expr) evaluates in the editor page (awaits promises, returns JSON
// values), shot(name) saves <shots>/<name>.png, press(key, code, modifiers, keyCode) sends a key
// (modifiers: 1 Alt, 2 Ctrl, 4 Meta, 8 Shift), sleep(ms), send(method, params) raw CDP.
// window.__taaraDebug = { editors, monaco, terminal } exists only in -Test / dev builds.

const FOLDER = String.raw`C:\path\to\a\test\project`; // a scratch copy, never the user's work
const FILE = String.raw`${FOLDER}\main.c`;

export default async ({ evalJs, shot, sleep, press }) => {
  const invoke = (cmd, args = {}) =>
    evalJs(`window.__TAURI_INTERNALS__.invoke(${JSON.stringify(cmd)}, ${JSON.stringify(args)}).then(r => JSON.stringify(r), e => "ERR " + e)`);
  const waitFor = async (expr, ms = 15000) => {
    for (let t = 0; t < ms; t += 250) {
      if (await evalJs(expr)) return true;
      await sleep(250);
    }
    return false;
  };

  // Settings of the TEST build (identifier com.taaramcu.editor.test), then reload to apply them.
  await invoke("save_settings", { settings: { theme: "taara.dark", onboarded: true, session: { folder: FOLDER, openFiles: [FILE], activeFile: FILE } } });
  await evalJs("location.reload()");
  await waitFor(`window.__taaraDebug?.editors.docs.length === 1`);

  // Command Palette: Ctrl+Shift+P, type, Enter.
  await press("P", "KeyP", 10, 80);
  await waitFor(`!!document.querySelector(".quickpick-input")`, 4000);
  await evalJs(`(() => { const i = document.querySelector(".quickpick-input"); i.value = "Toggle Word Wrap"; i.dispatchEvent(new Event("input")); return 1; })()`);
  await sleep(300);
  await press("Enter", "Enter", 0, 13);
  await sleep(300);

  console.log("word wrap :", await evalJs(`window.__taaraDebug.editors.editor.getRawOptions().wordWrap`));
  console.log("tabs      :", await evalJs(`[...document.querySelectorAll("#tabs .tab")].map(t => t.innerText.trim()).join(" | ")`));
  await shot("example");
};
