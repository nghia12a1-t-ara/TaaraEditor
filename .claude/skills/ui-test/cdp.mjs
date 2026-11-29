// Minimal Chrome DevTools Protocol driver for the WebView2 window.
// usage: node cdp.mjs <port> <script.js-with-steps> <outdir>
import fs from "node:fs";
const [port, stepsFile, outDir] = process.argv.slice(2);
const targets = await (await fetch(`http://127.0.0.1:${port}/json`)).json();
const page = targets.find((t) => t.type === "page");
const ws = new WebSocket(page.webSocketDebuggerUrl);
await new Promise((r) => ws.addEventListener("open", r));
let id = 0;
const pending = new Map();
const logs = [];
ws.addEventListener("message", (ev) => {
  const msg = JSON.parse(ev.data);
  if (msg.id && pending.has(msg.id)) { pending.get(msg.id)(msg); pending.delete(msg.id); }
  else if (msg.method === "Runtime.exceptionThrown") logs.push("EXCEPTION " + (msg.params.exceptionDetails.exception?.description ?? msg.params.exceptionDetails.text));
  else if (msg.method === "Runtime.consoleAPICalled" && ["error", "warning"].includes(msg.params.type))
    logs.push(msg.params.type.toUpperCase() + " " + msg.params.args.map((a) => a.value ?? a.description).join(" "));
});
const send = (method, params = {}) => new Promise((r) => { const i = ++id; pending.set(i, r); ws.send(JSON.stringify({ id: i, method, params })); });
await send("Runtime.enable");
const evalJs = async (expr) => {
  const r = await send("Runtime.evaluate", { expression: expr, awaitPromise: true, returnByValue: true });
  return r.result?.exceptionDetails ? "ERR " + (r.result.exceptionDetails.exception?.description) : r.result?.result?.value;
};
const shot = async (name) => {
  const r = await send("Page.captureScreenshot", { format: "png" });
  fs.writeFileSync(`${outDir}/${name}.png`, Buffer.from(r.result.data, "base64"));
};
const key = async (type, keyName, code, modifiers = 0, vk = 0) =>
  send("Input.dispatchKeyEvent", { type, key: keyName, code, modifiers, windowsVirtualKeyCode: vk });
const press = async (keyName, code, modifiers, vk) => { await key("rawKeyDown", keyName, code, modifiers, vk); await key("keyUp", keyName, code, modifiers, vk); };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const steps = (await import("file:///" + stepsFile)).default;
await steps({ evalJs, shot, press, sleep, send });
console.log("---- console errors/warnings ----\n" + (logs.join("\n") || "(none)"));
ws.close();
