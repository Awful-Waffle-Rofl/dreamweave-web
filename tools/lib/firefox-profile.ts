/**
 * Stop the lab Firefox's Gecko profiler and take the profile: `moz:profiler.stop` writes a file to the lab downloads folder and returns its path.
 * A profile records page URLs, and a login URL carries the account and password, so the file is ALWAYS removed, read or not.
 */
import { execFileSync } from 'node:child_process';
import { readFileSync, rmSync } from 'node:fs';
import { gunzipSync } from 'node:zlib';

export async function stopProfile(
  send: (method: string, params: object, timeoutMs?: number) => Promise<unknown>,
  toLocal: (path: string) => string = (p) => (p.startsWith('/') ? p : execFileSync('wslpath', ['-u', p]).toString().trim()),
): Promise<Buffer> {
  const { path } = await send('moz:profiler.stop', {}, 180_000) as { path: string };
  const local = toLocal(path);
  try {
    const raw = readFileSync(local);
    return raw[0] === 0x1f && raw[1] === 0x8b ? gunzipSync(raw) : raw;
  } finally {
    rmSync(local, { force: true });
  }
}
