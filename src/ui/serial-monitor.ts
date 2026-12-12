// Serial Monitor (UART): a tab of the bottom panel. Ports are opened on the Rust side
// (src-tauri/src/serial.rs) and stream bytes through `serial://data` events; the output is an
// xterm.js terminal, so firmware logs keep their ANSI colors and keys typed there go to the
// device like in PuTTY. Unplugged / reset boards are reopened when they come back.
import { Terminal } from "@xterm/xterm";
import { FitAddon } from "@xterm/addon-fit";
import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { save as saveDialog } from "@tauri-apps/plugin-dialog";
import { api } from "../api";
import { saveSettings, settings, type SerialSettings } from "../settings";
import { onThemeScopes } from "../themes";
import { BAUD_RATES, LINE_ENDINGS, LineStamper, formatTime, hexDump, lineEndingText, parseHex, portLabel, portsInCommand, type LineEnding } from "../serial-format";
import { h, icon } from "./dom";
import { showMenu, type MenuItem } from "./menu";
import { linkFilePaths, terminalTheme } from "./terminal-panel";

export interface PortInfo {
  name: string;
  description: string;
  manufacturer: string;
  vid: number | null;
  pid: number | null;
  serial: string;
}

type Options = Pick<SerialSettings, "baudRate" | "dataBits" | "parity" | "stopBits" | "flow" | "dtr" | "rts">;

interface Session {
  key: number;
  port: string;
  opts: Options;
  /** Backend id while the port is open. */
  id: number | null;
  state: "connecting" | "connected" | "waiting" | "closed";
  term: Terminal;
  fit: FitAddon;
  el: HTMLElement;
  decoder: TextDecoder;
  stamper: LineStamper;
  bytesIn: number;
}

const RED = "\x1b[31m";
const GREEN = "\x1b[32m";
const YELLOW = "\x1b[33m";
const CYAN = "\x1b[36m";
const DIM = "\x1b[90m";
const RESET = "\x1b[0m";

export class SerialMonitor {
  /** The view (output + input line), shown in the panel body. */
  readonly el: HTMLElement;
  /** Toolbar shown in the panel header while the view is active. */
  readonly actions: HTMLElement;
  /** Connected ports changed: text for the status bar ("" = none). */
  onStatus: (text: string, title: string) => void = () => {};

  private sessions: Session[] = [];
  private active: Session | null = null;
  private nextKey = 0;
  private ports: PortInfo[] = [];
  private visible = false;
  private pollTimer: number | null = null;
  private reconnectTimer: number | null = null;

  private tabs = h("div", { class: "panel-tabs serial-tabs" });
  private portSelect = h("select", { class: "input serial-port", title: "Serial port" }) as HTMLSelectElement;
  private baudInput = h("input", { class: "input serial-baud", title: "Baud rate", list: "serial-baud-rates", spellcheck: "false" }) as HTMLInputElement;
  private connectBtn = h("button", { class: "button serial-connect" }) as HTMLButtonElement;
  private timeBtn: HTMLButtonElement;
  private hexBtn: HTMLButtonElement;
  private body = h("div", { class: "serial-body" });
  private empty = h("div", { class: "serial-empty muted" });
  private input = h("input", { class: "input serial-input", spellcheck: "false" }) as HTMLInputElement;
  private endingSelect = h("select", { class: "input serial-ending", title: "Line ending added to what you send" }) as HTMLSelectElement;
  private hexSendBtn: HTMLButtonElement;
  private history: string[] = [];
  private historyPos = 0;

  constructor() {
    const datalist = h("datalist", { id: "serial-baud-rates" }, ...BAUD_RATES.map((b) => h("option", { value: String(b) })));
    this.baudInput.value = String(settings.serial.baudRate);
    this.baudInput.addEventListener("change", () => {
      const b = Number(this.baudInput.value);
      if (Number.isInteger(b) && b > 0) {
        settings.serial.baudRate = b;
        saveSettings();
      } else this.baudInput.value = String(settings.serial.baudRate);
    });
    this.portSelect.addEventListener("change", () => {
      settings.serial.port = this.portSelect.value;
      saveSettings();
      const s = this.sessions.find((x) => x.port === this.portSelect.value);
      if (s) this.activate(s);
      this.renderToolbar();
    });
    this.connectBtn.addEventListener("click", () => this.toggleConnection());
    this.timeBtn = this.toggle("Show Timestamps", "⏱", () => {
      settings.serial.timestamps = !settings.serial.timestamps;
      this.sessions.forEach((s) => s.stamper.reset());
    });
    this.hexBtn = this.toggle("Show Received Bytes as Hex", "0x", () => (settings.serial.hex = !settings.serial.hex));
    this.hexSendBtn = this.toggle("Send as Hex (e.g. 55 AA 01)", "0x", () => {
      settings.serial.hexSend = !settings.serial.hexSend;
      this.renderInput();
    });
    this.actions = h(
      "div",
      { class: "view-actions serial-actions" },
      this.tabs,
      datalist,
      this.portSelect,
      this.baudInput,
      this.connectBtn,
      this.timeBtn,
      this.hexBtn,
      this.action("clearAll", "Clear Output", () => this.clear()),
      this.action("install", "Save Output…", () => this.saveOutput()),
      this.action("ellipsis", "Port Settings…", (e) => this.settingsMenu(e)),
    );

    for (const e of LINE_ENDINGS) this.endingSelect.append(h("option", { value: e.value, text: e.label }));
    this.endingSelect.value = settings.serial.lineEnding;
    this.endingSelect.addEventListener("change", () => {
      settings.serial.lineEnding = this.endingSelect.value as LineEnding;
      saveSettings();
    });
    this.input.addEventListener("keydown", (e) => {
      if (e.key === "Enter") {
        e.preventDefault();
        void this.sendInput();
      } else if (e.key === "ArrowUp" && this.historyPos > 0) {
        this.input.value = this.history[--this.historyPos];
        e.preventDefault();
      } else if (e.key === "ArrowDown" && this.historyPos < this.history.length) {
        this.input.value = this.history[++this.historyPos] ?? "";
        e.preventDefault();
      }
    });
    const sendBtn = h("button", { class: "button", text: "Send", onclick: () => void this.sendInput() });
    this.el = h(
      "div",
      { class: "panel-body serial-view" },
      this.body,
      h("div", { class: "serial-input-row" }, h("span", { class: "serial-prompt", text: "›" }), this.input, this.hexSendBtn, this.endingSelect, sendBtn),
    );
    this.body.append(this.empty);
    new ResizeObserver(() => this.fitActive()).observe(this.body);
    onThemeScopes(() => {
      for (const s of this.sessions) {
        s.term.options.theme = terminalTheme();
        s.el.style.background = s.term.options.theme.background ?? "";
      }
    });

    listen<{ id: number; data: number[] }>("serial://data", (e) => {
      const s = this.sessions.find((x) => x.id === e.payload.id);
      if (s) this.receive(s, Uint8Array.from(e.payload.data));
    });
    listen<{ id: number; error: string }>("serial://closed", (e) => {
      const s = this.sessions.find((x) => x.id === e.payload.id);
      if (!s) return;
      s.id = null;
      s.state = "waiting";
      this.message(s, `${YELLOW}${s.port} disconnected (${e.payload.error}). Waiting for it to come back…${RESET}`);
      this.scheduleReconnect();
      this.changed();
    });
    this.renderToolbar();
    this.renderInput();
  }

  private action(name: Parameters<typeof icon>[0], title: string, fn: (e: MouseEvent) => void) {
    return h("button", { class: "icon-button", title, onclick: fn }, icon(name)) as HTMLButtonElement;
  }

  private toggle(title: string, text: string, fn: () => void) {
    const b = h("button", { class: "icon-button serial-toggle", title }, h("span", { class: "txt-icon", text })) as HTMLButtonElement;
    b.addEventListener("click", () => {
      fn();
      saveSettings();
      this.renderToolbar();
    });
    return b;
  }

  // ---------------------------------------------------------------- visibility, ports

  /** The view is on screen: keep the port list fresh (boards come and go). */
  setVisible(v: boolean) {
    if (v === this.visible) return;
    this.visible = v;
    if (this.pollTimer !== null) clearInterval(this.pollTimer);
    this.pollTimer = null;
    if (v) {
      void this.refreshPorts();
      this.pollTimer = window.setInterval(() => void this.refreshPorts(), 2000);
      requestAnimationFrame(() => this.fitActive());
    }
  }

  focus() {
    if (this.active?.state === "connected") this.input.focus();
    else this.portSelect.focus();
  }

  async refreshPorts() {
    try {
      this.ports = await invoke<PortInfo[]>("serial_ports");
    } catch {
      this.ports = [];
    }
    this.renderPorts();
    return this.ports;
  }

  private renderPorts() {
    const want = this.portSelect.value || settings.serial.port;
    const names = new Set(this.ports.map((p) => p.name));
    const options = this.ports.map((p) => h("option", { value: p.name, text: portLabel(p), title: [p.manufacturer, p.vid !== null ? `VID:PID ${hex4(p.vid)}:${hex4(p.pid ?? 0)}` : "", p.serial ? `S/N ${p.serial}` : ""].filter(Boolean).join("  ") }));
    // A remembered or open port that is unplugged stays selectable.
    for (const name of new Set([want, ...this.sessions.map((s) => s.port)])) if (name && !names.has(name)) options.push(h("option", { value: name, text: `${name} (not found)` }));
    if (!options.length) options.push(h("option", { value: "", text: "No serial port found" }));
    const key = options.map((o) => `${(o as HTMLOptionElement).value}|${o.textContent}`).join("\n");
    if (this.portSelect.dataset.key !== key) {
      this.portSelect.replaceChildren(...options);
      this.portSelect.dataset.key = key;
    }
    this.portSelect.value = [...this.portSelect.options].some((o) => o.value === want) ? want : (this.portSelect.options[0]?.value ?? "");
    this.renderToolbar();
  }

  // ---------------------------------------------------------------- sessions

  private create(port: string): Session {
    const theme = terminalTheme();
    const term = new Terminal({
      fontFamily: settings.fontFamily,
      fontSize: Math.max(10, settings.fontSize - 1),
      cursorBlink: false,
      cursorStyle: "underline",
      cursorInactiveStyle: "none",
      scrollback: 50_000,
      allowProposedApi: true,
      // Firmware often prints "\n" alone.
      convertEol: true,
      theme,
      minimumContrastRatio: 4.5,
    });
    const fit = new FitAddon();
    term.loadAddon(fit);
    const el = h("div", { class: "terminal-instance", style: { background: theme.background ?? "" } });
    this.body.append(el);
    const s: Session = {
      key: ++this.nextKey,
      port,
      opts: this.currentOptions(),
      id: null,
      state: "closed",
      term,
      fit,
      el,
      decoder: new TextDecoder("utf-8"),
      stamper: new LineStamper(),
      bytesIn: 0,
    };
    this.sessions.push(s);
    term.open(el);
    linkFilePaths(term, () => settings.session.folder);
    // Typing in the output sends keys right away (a CLI on the device), like PuTTY.
    term.onData((data) => {
      if (s.state === "connected") void this.write(s, new TextEncoder().encode(data));
    });
    term.attachCustomKeyEventHandler((ev) => {
      if (ev.type !== "keydown") return true;
      const key = ev.key.toLowerCase();
      if (ev.ctrlKey && !ev.altKey && key === "c" && term.hasSelection()) {
        void navigator.clipboard.writeText(term.getSelection());
        term.clearSelection();
        return false;
      }
      if (ev.ctrlKey && !ev.altKey && key === "v") {
        void navigator.clipboard.readText().then((t) => term.paste(t));
        ev.preventDefault();
        return false;
      }
      // Let the app's shortcuts (Ctrl+S, F7, Ctrl+F8...) through.
      if ((ev.ctrlKey && !["c", "d", "z", "x"].includes(key)) || /^F\d+$/.test(ev.key)) return false;
      return true;
    });
    this.activate(s);
    return s;
  }

  private activate(s: Session) {
    this.active = s;
    for (const x of this.sessions) x.el.style.display = x === s ? "" : "none";
    this.empty.style.display = "none";
    if ([...this.portSelect.options].some((o) => o.value === s.port)) this.portSelect.value = s.port;
    this.renderTabs();
    this.renderToolbar();
    this.renderInput();
    requestAnimationFrame(() => this.fitActive());
  }

  private fitActive() {
    if (!this.active || !this.visible || !this.body.offsetHeight) return;
    try {
      this.active.fit.fit();
    } catch {}
  }

  private currentOptions(): Options {
    const { baudRate, dataBits, parity, stopBits, flow, dtr, rts } = settings.serial;
    return { baudRate: Number(baudRate), dataBits: Number(dataBits), parity, stopBits: Number(stopBits), flow, dtr, rts };
  }

  /** Connect / Disconnect button. */
  async toggleConnection() {
    const s = this.sessions.find((x) => x.port === this.portSelect.value);
    if (s && (s.state === "connected" || s.state === "connecting" || s.state === "waiting")) await this.disconnect(s);
    else await this.connect();
  }

  /** Open the port chosen in the toolbar (or `port`), in its own tab. */
  async connect(port = this.portSelect.value) {
    if (!port) {
      await this.refreshPorts();
      port = this.portSelect.value;
      if (!port) return;
    }
    settings.serial.port = port;
    saveSettings();
    let s = this.sessions.find((x) => x.port === port);
    if (s && (s.state === "connected" || s.state === "connecting")) return this.activate(s);
    s ??= this.create(port);
    s.opts = this.currentOptions();
    this.activate(s);
    await this.open(s);
  }

  private async open(s: Session, quiet = false): Promise<boolean> {
    s.state = "connecting";
    this.changed();
    const o = s.opts;
    try {
      s.id = await invoke<number>("serial_open", { port: s.port, baud: o.baudRate, dataBits: o.dataBits, parity: o.parity, stopBits: o.stopBits, flow: o.flow, dtr: o.dtr, rts: o.rts });
      s.state = "connected";
      s.decoder = new TextDecoder("utf-8");
      const fmt = `${o.dataBits}${o.parity[0].toUpperCase()}${o.stopBits}`;
      this.message(s, `${DIM}Connected to ${s.port} at ${o.baudRate} baud (${fmt}${o.flow !== "none" ? `, ${o.flow} flow control` : ""}).${RESET}`);
      this.changed();
      if (s === this.active && this.visible) this.input.focus();
      return true;
    } catch (e) {
      s.id = null;
      if (quiet) {
        s.state = "waiting";
      } else {
        s.state = "closed";
        this.message(s, `${RED}${e}${RESET}`);
      }
      this.changed();
      return false;
    }
  }

  async disconnect(s = this.active) {
    if (!s) return;
    const id = s.id;
    s.id = null;
    const was = s.state;
    s.state = "closed";
    if (id !== null) await invoke("serial_close", { id }).catch(() => {});
    if (was !== "closed") this.message(s, `${DIM}Disconnected from ${s.port}.${RESET}`);
    this.changed();
  }

  private async closeSession(s: Session) {
    await this.disconnect(s);
    s.term.dispose();
    s.el.remove();
    const i = this.sessions.indexOf(s);
    this.sessions.splice(i, 1);
    if (this.active === s) {
      const next = this.sessions[Math.min(i, this.sessions.length - 1)];
      if (next) this.activate(next);
      else {
        this.active = null;
        this.empty.style.display = "";
      }
    }
    this.changed();
  }

  /** Reopen ports that went away (unplugged, board reset) once they are back. */
  private scheduleReconnect() {
    if (this.reconnectTimer !== null) return;
    this.reconnectTimer = window.setInterval(async () => {
      const waiting = this.sessions.filter((s) => s.state === "waiting");
      if (!waiting.length) {
        clearInterval(this.reconnectTimer!);
        this.reconnectTimer = null;
        return;
      }
      const present = new Set((await invoke<PortInfo[]>("serial_ports").catch(() => [] as PortInfo[])).map((p) => p.name.toUpperCase()));
      for (const s of waiting) {
        if (s.state !== "waiting" || !present.has(s.port.toUpperCase())) continue;
        if (await this.open(s, true)) this.message(s, `${GREEN}Reconnected to ${s.port}.${RESET}`);
      }
    }, 1000);
  }

  // ---------------------------------------------------------------- data

  private receive(s: Session, bytes: Uint8Array) {
    s.bytesIn += bytes.length;
    const now = new Date();
    if (settings.serial.hex) {
      const prefix = settings.serial.timestamps ? `${DIM}[${formatTime(now)}]${RESET} ` : "";
      s.term.write(hexDump(bytes, prefix));
      s.stamper.reset();
      return;
    }
    const text = s.decoder.decode(bytes, { stream: true });
    s.term.write(settings.serial.timestamps ? s.stamper.push(text, now) : text);
  }

  /** A line from the monitor itself, on a line of its own. */
  private message(s: Session, text: string) {
    const b = s.term.buffer.active;
    const col = b.cursorX;
    s.term.write(`${col ? "\r\n" : ""}${text}\r\n`);
    s.stamper.reset();
  }

  private async write(s: Session, bytes: Uint8Array): Promise<boolean> {
    if (s.id === null) return false;
    try {
      await invoke("serial_write", { id: s.id, data: Array.from(bytes) });
      return true;
    } catch (e) {
      this.message(s, `${RED}${e}${RESET}`);
      return false;
    }
  }

  private async sendInput() {
    const s = this.active;
    const text = this.input.value;
    if (!s || s.state !== "connected") {
      if (s?.state === "waiting") return;
      await this.connect();
      return;
    }
    let bytes: Uint8Array;
    try {
      bytes = settings.serial.hexSend ? parseHex(text) : new TextEncoder().encode(text + lineEndingText(settings.serial.lineEnding));
    } catch (e) {
      this.message(s, `${RED}${(e as Error).message}${RESET}`);
      return;
    }
    if (text && this.history[this.history.length - 1] !== text) this.history.push(text);
    if (this.history.length > 100) this.history.shift();
    this.historyPos = this.history.length;
    this.input.value = "";
    if (!(await this.write(s, bytes))) return;
    if (settings.serial.echo) this.message(s, `${CYAN}→ ${settings.serial.hexSend ? [...bytes].map((b) => b.toString(16).toUpperCase().padStart(2, "0")).join(" ") : text}${RESET}`);
  }

  clear() {
    this.active?.term.clear();
    this.active?.term.write("\x1b[2K\r");
  }

  private async saveOutput() {
    const s = this.active;
    if (!s) return;
    const b = s.term.buffer.active;
    const lines: string[] = [];
    for (let i = 0; i < b.length; i++) {
      const line = b.getLine(i);
      if (!line) continue;
      const text = line.translateToString(true);
      if (line.isWrapped && lines.length) lines[lines.length - 1] += text;
      else lines.push(text);
    }
    while (lines.length && !lines[lines.length - 1]) lines.pop();
    const stamp = new Date().toISOString().slice(0, 19).replace(/[:T]/g, "-");
    const path = await saveDialog({ title: "Save Serial Output", defaultPath: `${s.port}-${stamp}.log`, filters: [{ name: "Log", extensions: ["log", "txt"] }] });
    if (!path) return;
    try {
      await api.writeTextFile(path, lines.join("\r\n") + "\r\n", "utf-8");
      this.message(s, `${DIM}Saved to ${path}${RESET}`);
    } catch (e) {
      this.message(s, `${RED}Could not save: ${e}${RESET}`);
    }
  }

  private settingsMenu(e: MouseEvent) {
    const sv = settings.serial;
    const set = <K extends keyof SerialSettings>(k: K, v: SerialSettings[K]) => () => {
      sv[k] = v;
      saveSettings();
      this.renderToolbar();
    };
    const s = this.active;
    const signal = (name: "dtr" | "rts") => async () => {
      sv[name] = !sv[name];
      saveSettings();
      if (s?.id !== null && s) {
        s.opts[name] = sv[name];
        await invoke("serial_set_signals", { id: s.id, [name]: sv[name] }).catch((err) => this.message(s, `${RED}${err}${RESET}`));
      }
    };
    const items: MenuItem[] = [
      { label: "Data Bits", submenu: [5, 6, 7, 8].map((n) => ({ label: String(n), checked: sv.dataBits === n, action: set("dataBits", n) })) },
      { label: "Parity", submenu: (["none", "even", "odd"] as const).map((p) => ({ label: cap(p), checked: sv.parity === p, action: set("parity", p) })) },
      { label: "Stop Bits", submenu: [1, 2].map((n) => ({ label: String(n), checked: sv.stopBits === n, action: set("stopBits", n) })) },
      { label: "Flow Control", submenu: (["none", "hardware", "software"] as const).map((f) => ({ label: f === "hardware" ? "Hardware (RTS/CTS)" : f === "software" ? "Software (XON/XOFF)" : "None", checked: sv.flow === f, action: set("flow", f) })) },
      "-",
      { label: "DTR", checked: sv.dtr, action: () => void signal("dtr")() },
      { label: "RTS", checked: sv.rts, disabled: sv.flow === "hardware", action: () => void signal("rts")() },
      { label: "Reset Board (Pulse DTR)", disabled: s?.state !== "connected", action: () => void this.pulseDtr() },
      "-",
      { label: "Echo Sent Text", checked: sv.echo, action: set("echo", !sv.echo) },
      "-",
      { label: "Close Port Tab", disabled: !s, action: () => s && void this.closeSession(s) },
    ];
    const r = (e.currentTarget as HTMLElement).getBoundingClientRect();
    showMenu(items, r.left, r.bottom);
  }

  /** Boards whose reset is wired to DTR (through a transistor or a capacitor). */
  private async pulseDtr() {
    const s = this.active;
    if (!s || s.id === null) return;
    await invoke("serial_set_signals", { id: s.id, dtr: !s.opts.dtr });
    await new Promise((r) => setTimeout(r, 100));
    if (s.id !== null) await invoke("serial_set_signals", { id: s.id, dtr: s.opts.dtr }).catch(() => {});
  }

  // ---------------------------------------------------------------- flash integration

  /**
   * Close the ports a flash command uses (a UART bootloader on the same COM port) and return
   * a function that reopens them afterwards. ST-LINK / SWD flashing does not touch them.
   */
  async releaseFor(command: string): Promise<() => Promise<void>> {
    const names = new Set(portsInCommand(command));
    const held = this.sessions.filter((s) => names.has(s.port.toUpperCase()) && (s.state === "connected" || s.state === "waiting"));
    for (const s of held) {
      await this.disconnect(s);
      this.message(s, `${DIM}Port released for flashing…${RESET}`);
    }
    return async () => {
      for (const s of held) if (this.sessions.includes(s) && s.state === "closed" && !(await this.open(s, true))) this.scheduleReconnect();
    };
  }

  // ---------------------------------------------------------------- rendering

  private changed() {
    this.renderTabs();
    this.renderToolbar();
    this.renderInput();
    const open = this.sessions.filter((s) => s.state === "connected" || s.state === "waiting");
    const text = open.map((s) => `${s.port}${s.state === "waiting" ? " ⚠" : ""}`).join(", ");
    const title = open.map((s) => `${s.port}: ${s.state === "waiting" ? "waiting for the device" : `${s.opts.baudRate} baud`}`).join("\n");
    this.onStatus(text ? `⇌ ${text}${open.length === 1 && open[0].state === "connected" ? ` · ${open[0].opts.baudRate}` : ""}` : "", title ? `Serial Monitor\n${title}` : "");
  }

  private renderTabs() {
    this.tabs.replaceChildren(
      // One port: the port picker and the Connect button already say everything.
      ...(this.sessions.length > 1
        ? this.sessions.map((s) => {
            const tab = h(
              "div",
              { class: `panel-tab${s === this.active ? " active" : ""}`, title: `${s.port} — ${stateText(s)}` },
              h("span", { class: `serial-dot ${s.state}` }),
              h("span", { text: s.port }),
              h("button", { class: "icon-button tab-close", title: "Close", onclick: (e: MouseEvent) => (e.stopPropagation(), void this.closeSession(s)) }, icon("close")),
            );
            tab.addEventListener("click", () => this.activate(s));
            return tab;
          })
        : []),
    );
  }

  private renderToolbar() {
    const s = this.sessions.find((x) => x.port === this.portSelect.value);
    const busy = s && (s.state === "connected" || s.state === "connecting" || s.state === "waiting");
    this.connectBtn.textContent = busy ? (s!.state === "waiting" ? "Stop Waiting" : "Disconnect") : "Connect";
    this.connectBtn.classList.toggle("secondary", !!busy);
    this.connectBtn.disabled = !this.portSelect.value;
    this.baudInput.disabled = !!busy;
    this.timeBtn.classList.toggle("active", settings.serial.timestamps);
    this.hexBtn.classList.toggle("active", settings.serial.hex);
    this.hexSendBtn.classList.toggle("active", settings.serial.hexSend);
    this.empty.textContent = this.ports.length
      ? "Choose a port and a baud rate, then Connect. Keys typed in the output go straight to the device; the line below sends a whole line."
      : "No serial port found. Plug in the board (ST-LINK Virtual COM Port or a USB-UART adapter).";
  }

  private renderInput() {
    const s = this.active;
    const on = s?.state === "connected";
    this.input.disabled = !on;
    this.input.placeholder = on
      ? settings.serial.hexSend
        ? "Hex bytes to send (55 AA 01), Enter to send"
        : `Text to send to ${s!.port}, Enter to send (↑ ↓ history)`
      : s?.state === "waiting"
        ? `Waiting for ${s.port}…`
        : "Not connected";
    this.endingSelect.disabled = settings.serial.hexSend;
  }
}

function stateText(s: Session) {
  return s.state === "connected" ? `${s.opts.baudRate} baud` : s.state === "waiting" ? "waiting for the device" : s.state === "connecting" ? "connecting" : "disconnected";
}

function hex4(n: number) {
  return n.toString(16).toUpperCase().padStart(4, "0");
}

function cap(s: string) {
  return s[0].toUpperCase() + s.slice(1);
}
