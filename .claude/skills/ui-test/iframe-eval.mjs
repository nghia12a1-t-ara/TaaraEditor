// Evaluate an expression inside the first iframe target (webview) and print console messages for a while.
// usage: node iframe-eval.mjs <port> <expr> [watchMs] [urlFilter]
const [port, expr, watchMs = "0", filter = "taara-webview"] = process.argv.slice(2);
const targets = await (await fetch(`http://127.0.0.1:${port}/json`)).json();
const t = targets.find((x) => x.type === "iframe" && x.url.includes(filter));
if (!t) {
  console.log("no iframe target");
  process.exit(0);
}
const ws = new WebSocket(t.webSocketDebuggerUrl);
await new Promise((r) => ws.addEventListener("open", r));
let id = 0;
const pending = new Map();
ws.addEventListener("message", (ev) => {
  const m = JSON.parse(ev.data);
  if (m.id && pending.has(m.id)) {
    pending.get(m.id)(m);
    pending.delete(m.id);
  } else if (m.method === "Runtime.consoleAPICalled") console.log("console." + m.params.type + ":", m.params.args.map((a) => a.value ?? a.description).join(" ").slice(0, 400));
  else if (m.method === "Runtime.exceptionThrown") console.log("EXCEPTION:", (m.params.exceptionDetails.exception?.description ?? m.params.exceptionDetails.text).slice(0, 600));
  else if (m.method === "Log.entryAdded") console.log("log." + m.params.entry.level + ":", m.params.entry.text.slice(0, 400), m.params.entry.url ?? "");
});
const send = (method, params = {}) => new Promise((r) => { const i = ++id; pending.set(i, r); ws.send(JSON.stringify({ id: i, method, params })); });
await send("Runtime.enable");
await send("Log.enable");
const r = await send("Runtime.evaluate", { expression: expr, awaitPromise: true, returnByValue: true });
console.log("RESULT:", JSON.stringify(r.result?.result?.value ?? r.result?.exceptionDetails?.exception?.description ?? r.result).slice(0, 4000));
await new Promise((res) => setTimeout(res, Number(watchMs)));
ws.close();
