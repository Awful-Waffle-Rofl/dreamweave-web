/**
 * The DevTools port of a browser this run launched, learned from the browser itself.
 *
 * The old way (`freePort(9360)`, then `--remote-debugging-port=<that port>`) probed a port, released it, and only then started the browser: two runs started
 * together could both be told 9360, and the second daemon then attached to the FIRST run's browser. A browser launched with `--remote-debugging-port=0`
 * picks its own free port and writes it to `<user-data-dir>/DevToolsActivePort` (line 1 = the port, line 2 = the browser's websocket path), so nothing is
 * ever probed and released, and the folder it is read from belongs to this run (a temporary profile, or the persistent one under its single-owner lock).
 *
 * A persistent profile keeps the previous run's DevToolsActivePort, so a file older than the launch is ignored (`sinceMs`).
 */
import { readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';

/** The launch argument: let the browser choose. */
export const DEVTOOLS_PORT_ARG = '--remote-debugging-port=0';

export const DEVTOOLS_FILE = 'DevToolsActivePort';

/** The port on line 1 of a DevToolsActivePort file, or null when the text is not one (empty, partly written, not a port). */
export function parseDevToolsActivePort(text: string): number | null {
  const first = text.split(/\r?\n/)[0]?.trim() ?? '';
  if (!/^\d{1,5}$/.test(first)) return null;
  const n = Number(first);
  return n >= 1 && n <= 65535 ? n : null;
}

export interface DevToolsFs { read(path: string): { text: string; mtimeMs: number } | null }

const realFs: DevToolsFs = {
  read: (path) => { try { return { text: readFileSync(path, 'utf8'), mtimeMs: statSync(path).mtimeMs }; } catch { return null; } },
};

export interface WaitOptions {
  timeoutMs?: number;
  pollMs?: number;
  fs?: DevToolsFs;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
}

/**
 * Wait for `<dir>/DevToolsActivePort` written at or after `sinceMs` (epoch ms; callers pass the launch time minus a second for coarse file times) and
 * return its port. Throws when none appears within `timeoutMs` (default 30 s).
 */
export async function waitForDevToolsPort(dir: string, sinceMs: number, o: WaitOptions = {}): Promise<number> {
  const fs = o.fs ?? realFs;
  const now = o.now ?? Date.now;
  const sleep = o.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const end = now() + (o.timeoutMs ?? 30_000);
  const file = join(dir, DEVTOOLS_FILE);
  for (;;) {
    const f = fs.read(file);
    if (f && f.mtimeMs >= sinceMs) {
      const port = parseDevToolsActivePort(f.text);
      if (port !== null) return port;
    }
    if (now() >= end) throw new Error(`the browser did not report a DevTools port in ${file} (launched with ${DEVTOOLS_PORT_ARG})`);
    await sleep(o.pollMs ?? 100);
  }
}

/** `http://127.0.0.1:<port>`: the CDP endpoint the daemon attaches to. */
export const devToolsUrl = (port: number): string => `http://127.0.0.1:${port}`;
