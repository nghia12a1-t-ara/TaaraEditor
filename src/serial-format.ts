// Pure helpers of the Serial Monitor (ui/serial-monitor.ts): timestamps, hex dumps,
// line endings, hex input. No DOM, unit-tested in tests/run.ts.

export type LineEnding = "none" | "lf" | "cr" | "crlf";

export const LINE_ENDINGS: { value: LineEnding; label: string }[] = [
  { value: "none", label: "No line ending" },
  { value: "lf", label: "LF (\\n)" },
  { value: "cr", label: "CR (\\r)" },
  { value: "crlf", label: "CR+LF (\\r\\n)" },
];

export const BAUD_RATES = [1200, 2400, 4800, 9600, 19200, 38400, 57600, 115200, 230400, 460800, 921600, 1000000, 2000000];

export function lineEndingText(e: LineEnding): string {
  return e === "lf" ? "\n" : e === "cr" ? "\r" : e === "crlf" ? "\r\n" : "";
}

/** `12:03:04.512` */
export function formatTime(d: Date): string {
  const p = (n: number, w = 2) => String(n).padStart(w, "0");
  return `${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}.${p(d.getMilliseconds(), 3)}`;
}

const DIM = "\x1b[90m";
const RESET = "\x1b[0m";

/**
 * Puts a `[time] ` prefix at the start of each received line. Text arrives in arbitrary
 * chunks, so it remembers whether the last chunk ended a line. A lone CR (progress bars
 * redrawing a line) does not start a new one.
 */
export class LineStamper {
  private atLineStart = true;

  push(text: string, now: Date): string {
    if (!text) return "";
    const stamp = `${DIM}[${formatTime(now)}]${RESET} `;
    let out = "";
    for (const ch of text) {
      if (this.atLineStart && ch !== "\n" && ch !== "\r") {
        out += stamp;
        this.atLineStart = false;
      }
      out += ch;
      if (ch === "\n") this.atLineStart = true;
    }
    return out;
  }

  /** Next text starts a line (after a message the monitor wrote itself). */
  reset() {
    this.atLineStart = true;
  }
}

/**
 * Hex dump of received bytes, 16 per row: `48 65 6C 6C 6F 0D 0A   |Hello..|`.
 * Each chunk starts its own rows (a chunk is what arrived together).
 */
export function hexDump(bytes: Uint8Array, prefix = ""): string {
  const rows: string[] = [];
  for (let i = 0; i < bytes.length; i += 16) {
    const row = bytes.subarray(i, i + 16);
    const hex = [...row].map((b) => b.toString(16).toUpperCase().padStart(2, "0")).join(" ");
    const ascii = [...row].map((b) => (b >= 0x20 && b < 0x7f ? String.fromCharCode(b) : ".")).join("");
    rows.push(`${prefix}${hex.padEnd(16 * 3 - 1)}  ${DIM}|${ascii}|${RESET}\r\n`);
  }
  return rows.join("");
}

/**
 * Bytes typed as hex: `55 AA 01`, `0x55,0xAA`, `55AA01`. Throws a plain sentence when the
 * text is not hex.
 */
export function parseHex(text: string): Uint8Array {
  const cleaned = text.replace(/0x/gi, " ").replace(/[\s,;:-]+/g, " ").trim();
  if (!cleaned) return new Uint8Array();
  const groups = cleaned.split(" ");
  const out: number[] = [];
  for (const g of groups) {
    if (!/^[0-9a-f]+$/i.test(g)) throw new Error(`"${g}" is not a hex number.`);
    // "5" is one byte; longer groups are read two digits at a time ("55AA01").
    if (g.length <= 2) out.push(parseInt(g, 16));
    else {
      if (g.length % 2) throw new Error(`"${g}" has an odd number of hex digits.`);
      for (let i = 0; i < g.length; i += 2) out.push(parseInt(g.slice(i, i + 2), 16));
    }
  }
  return Uint8Array.from(out);
}

/** COM ports named in a command line (a flash tool talking to a UART bootloader), upper-cased. */
export function portsInCommand(cmd: string): string[] {
  return [...new Set([...cmd.matchAll(/\bCOM(\d+)\b/gi)].map((m) => `COM${m[1]}`))];
}

/** Label of a port in the picker: `COM5 — STLink Virtual COM Port`. */
export function portLabel(p: { name: string; description: string; manufacturer: string }): string {
  // Windows often names the device "USB Serial Device (COM5)": drop the repeated port.
  const desc = p.description.replace(/\s*\(COM\d+\)\s*$/i, "");
  return desc ? `${p.name} — ${desc}` : p.name;
}
