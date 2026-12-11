/**
 * tools/lib/gl-sync-calls.ts: find the WebGL calls that are slow per call in Firefox, so a test can force each call site to be listed and classified.
 *
 * Firefox runs WebGL in its graphics process, so a call that returns data makes a synchronous round trip (about 80-260 us a call, against under
 * 2 us in Edge). Per-call costs, us (docs: dw-web-firefox-perf-2026-12-10.md section 4a, bench.html / bench2.html / probes.html):
 *   getQueryParameter 109-111 | getError 93-115 | readPixels 1x1 260 | finish 130 | getVertexAttrib and getFramebufferAttachmentParameter 80-83.
 * clientWaitSync and getBufferSubData are the same kind of call (a result comes back from the GPU process) but are not in that table: unmeasured.
 * `getParameter` is left out on purpose: Firefox answers it from a client-side cache (about 0 us), so it would only be noise.
 *
 * The scan is text-based and so has two blind spots, both accepted (it forces a classification, nothing more):
 *   - `finish` and `getError` are generic method names, so they only count when the receiver's last name contains "gl" (`gl`, `this.gl`, `_gl`, `gl2`).
 *     A context aliased to a name without "gl" is missed for those two. The other six names are WebGL-only and match on any receiver.
 *   - It cannot see inside three.js (node_modules).
 * This file is the scanner only; tests/verify-gl-sync-call-sites.ts holds the allowlist and the assertions. The scanner lives under tools/ so the
 * test itself imports it rather than reading packages/ source text (tests/verify-test-suite-hygiene.ts bans the latter in new tests).
 */
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';

/** Calls that are expensive per call in Firefox, with the cost text a failure message quotes. */
export const GL_SYNC_CALLS: Readonly<Record<string, string>> = {
  getQueryParameter: 'about 110 us a call in Firefox (0.05-0.13 us in Edge)',
  getError: 'about 93-115 us a call in Firefox',
  readPixels: 'about 260 us for a 1x1 read in Firefox',
  finish: 'about 130 us a call in Firefox (1.7 us in Edge)',
  getVertexAttrib: 'about 80-83 us a call in Firefox (0.3 us in Edge)',
  getFramebufferAttachmentParameter: 'about 80-83 us a call in Firefox (0.3 us in Edge)',
  clientWaitSync: 'a synchronous round trip to the graphics process in Firefox (not in the 2026-12-10 cost table: unmeasured)',
  getBufferSubData: 'a synchronous readback from the graphics process in Firefox (not in the 2026-12-10 cost table: unmeasured)',
};

/** Names that are also ordinary method names elsewhere (`feed.finish()`), so they need a gl-like receiver. */
const NEEDS_GL_RECEIVER = new Set(['finish', 'getError']);

export interface GlSyncSite {
  file: string; // repo-relative, forward slashes
  line: number; // 1-based
  call: string;
}

/** Blank out comments and string contents (keeping newlines, so line numbers hold). */
export function stripCommentsAndStrings(src: string): string {
  let out = '';
  const n = src.length;
  let i = 0;
  while (i < n) {
    const c = src[i];
    const c2 = src[i + 1];
    if (c === '/' && c2 === '/') {
      while (i < n && src[i] !== '\n') i++;
      continue;
    }
    if (c === '/' && c2 === '*') {
      i += 2;
      while (i < n && !(src[i] === '*' && src[i + 1] === '/')) { if (src[i] === '\n') out += '\n'; i++; }
      i += 2;
      continue;
    }
    if (c === "'" || c === '"' || c === '`') {
      out += c;
      i++;
      while (i < n && src[i] !== c) {
        if (src[i] === '\\') { i += 2; continue; }
        if (src[i] === '\n') out += '\n';
        i++;
      }
      out += c;
      i++;
      continue;
    }
    out += c;
    i++;
  }
  return out;
}

/** Every Firefox-slow GL call in one source text. */
export function findGlSyncCalls(file: string, src: string): GlSyncSite[] {
  const code = stripCommentsAndStrings(src);
  const names = Object.keys(GL_SYNC_CALLS).join('|');
  // receiver (last identifier before the dot), then `.name(` or `?.name(`.
  const re = new RegExp(`([A-Za-z_$][\\w$]*)\\s*(?:\\?\\.|\\.)\\s*(${names})\\s*\\(`, 'g');
  const out: GlSyncSite[] = [];
  let m: RegExpExecArray | null;
  while ((m = re.exec(code)) !== null) {
    const receiver = m[1];
    const call = m[2];
    if (NEEDS_GL_RECEIVER.has(call) && !/gl/i.test(receiver)) continue;
    const line = code.slice(0, m.index).split('\n').length;
    out.push({ file, line, call });
  }
  return out;
}

/** Every .ts/.tsx file under `dir`, skipping node_modules, dot folders and .d.ts. */
function* walk(dir: string): Generator<string> {
  for (const entry of readdirSync(dir).sort()) {
    const full = join(dir, entry);
    if (statSync(full).isDirectory()) {
      if (entry === 'node_modules' || entry.startsWith('.')) continue;
      yield* walk(full);
    } else if (/\.tsx?$/.test(entry) && !entry.endsWith('.d.ts')) {
      yield full;
    }
  }
}

/** Scan a source tree; file paths in the result are relative to `scanRoot`. */
export function scanGlSyncCalls(scanRoot: string): GlSyncSite[] {
  const sites: GlSyncSite[] = [];
  for (const full of walk(scanRoot)) {
    const rel = relative(scanRoot, full).split('\\').join('/');
    sites.push(...findGlSyncCalls(rel, readFileSync(full, 'utf-8')));
  }
  return sites;
}
