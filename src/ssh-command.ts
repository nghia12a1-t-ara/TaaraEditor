// Parse what users paste to connect: a full `ssh` command line, an `ssh://`
// URL, or `user@host[:port]`. No imports, so it can be unit-tested with plain Node.

export interface SshTarget {
  /** Canonical connection label: `[user@]host[:port]` (port only when not 22). */
  target: string;
  user?: string;
  host: string;
  port: number;
  /** Key file from `-i` / `-o IdentityFile=`. */
  identity?: string;
}

/** ssh options that take an argument (OpenSSH 9). */
const WITH_ARG = new Set("BbcDEeFIiJLlmOoPpQRSWw".split(""));

/** Split like a shell: whitespace separated, '…' and "…" quoting, limited backslash escapes. */
function shellSplit(text: string): string[] | null {
  const out: string[] = [];
  let cur = "";
  let has = false;
  let quote: "'" | '"' | null = null;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (quote) {
      if (c === quote) quote = null;
      else if (c === "\\" && quote === '"' && i + 1 < text.length && /["\\$`]/.test(text[i + 1])) cur += text[++i];
      else cur += c;
    } else if (c === "'" || c === '"') {
      quote = c;
      has = true;
    } else if (/\s/.test(c)) {
      if (has || cur) out.push(cur);
      cur = "";
      has = false;
    } else if (c === "\\" && i + 1 < text.length && /[\s'"\\]/.test(text[i + 1])) {
      // `\ ` and `\"` escape; other backslashes are kept (Windows paths like C:\Users\me\.ssh).
      cur += text[++i];
      has = true;
    } else {
      cur += c;
      has = true;
    }
  }
  if (quote) return null;
  if (has || cur) out.push(cur);
  return out;
}

const validHost = (h: string) => /^(\[[0-9A-Fa-f:.]+\]|[A-Za-z0-9_.-]+)$/.test(h);

/** `user@host:port`, `ssh://user@host:port/path`, `host`; null if malformed. */
function parseDestination(dest: string): { user?: string; host: string; port?: number } | null {
  let d = dest;
  const url = /^ssh:\/\//i.test(d);
  if (url) d = d.slice(6).replace(/\/.*$/, "");
  let user: string | undefined;
  const at = d.lastIndexOf("@");
  if (at >= 0) {
    user = d.slice(0, at);
    d = d.slice(at + 1);
    if (!user || /\s/.test(user)) return null;
  }
  let port: number | undefined;
  // [v6]:port, or host:port (only one colon, so a bare IPv6 address is not split)
  const m = /^(\[[^\]]+\]):(\d+)$/.exec(d) ?? (d.split(":").length === 2 ? /^([^:]+):(\d+)$/.exec(d) : null);
  if (m) {
    d = m[1];
    port = Number(m[2]);
  }
  if (!d || !validHost(d)) return null;
  return { user, host: d, port };
}

/**
 * Parse user input. Returns null when it is clearly not a connection
 * (so it can be used as a filter for the host list instead), or an error string.
 */
export function parseSshInput(input: string): SshTarget | string | null {
  const text = input.trim();
  if (!text) return null;
  const words = shellSplit(text);
  if (!words?.length) return "Unbalanced quotes";
  const isCommand = /^ssh(\.exe)?$/i.test(words[0]);
  if (!isCommand) {
    // A single token: user@host[:port] or ssh://… (a bare word is an alias / filter text).
    if (words.length !== 1 || !(/@/.test(words[0]) || /^ssh:\/\//i.test(words[0]) || /:\d+$/.test(words[0]))) return null;
    const d = parseDestination(words[0]);
    if (!d) return "Format: user@host, user@host:port or ssh -p PORT user@host";
    return finish(d.user, d.host, d.port);
  }

  let user: string | undefined;
  let port: number | undefined;
  let identity: string | undefined;
  let dest: string | undefined;
  for (let i = 1; i < words.length && !dest; i++) {
    const w = words[i];
    if (w === "--") {
      dest = words[i + 1];
      break;
    }
    if (!w.startsWith("-") || w === "-") {
      dest = w;
      break;
    }
    // Bundled flags like -vAp2222: walk the letters until one takes an argument.
    for (let j = 1; j < w.length; j++) {
      const f = w[j];
      if (!WITH_ARG.has(f)) continue;
      let arg = w.slice(j + 1);
      if (!arg) {
        arg = words[++i];
        if (arg === undefined) return `Option -${f} needs a value`;
      }
      if (f === "p") port = Number(arg);
      else if (f === "l") user = arg;
      else if (f === "i") identity = arg;
      else if (f === "o") {
        const om = /^\s*(\w+)\s*(?:=\s*|\s+)(.+)$/.exec(arg);
        const key = om?.[1].toLowerCase();
        if (key === "port") port = Number(om![2].trim());
        else if (key === "user") user = om![2].trim();
        else if (key === "identityfile") identity = om![2].trim();
      }
      break;
    }
  }
  if (!dest) return "No host in the ssh command";
  const d = parseDestination(dest);
  if (!d) return `Not a valid host: ${dest}`;
  // As in OpenSSH, an explicit user@ / :port in the destination wins over -l / -p.
  return finish(d.user ?? user, d.host, d.port ?? port, identity);
}

function finish(user: string | undefined, host: string, port: number | undefined, identity?: string): SshTarget | string {
  const p = port ?? 22;
  if (!Number.isInteger(p) || p < 1 || p > 65535) return `Invalid port: ${port}`;
  const target = `${user ? `${user}@` : ""}${host}${p !== 22 ? `:${p}` : ""}`;
  return { target, user, host, port: p, ...(identity ? { identity } : {}) };
}
