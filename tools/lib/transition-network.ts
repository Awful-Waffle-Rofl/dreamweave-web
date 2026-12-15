/**
 * transition-network: the pure half of tools/probe-transition-network.ts. A portal / teleport transition must make no network request when the
 * game files come from the player's local folder: the only traffic is the game-server connection, which is a WebSocket and never an HTTP request.
 * This module redacts a request URL (never a query string: the sim URL carries a password), summarises an initiator stack, and judges a list of
 * requests recorded inside a transition window.
 */

export interface NetRecord {
  /** The phase the request started in (a hop name, or `idle` for the control window). */
  phase: string;
  /** ms since the phase began. */
  t: number;
  method: string;
  /** origin + path only. No query, no hash, no userinfo. */
  url: string;
  /** Playwright resource type: document, script, fetch, xhr, image, font, stylesheet, other ... */
  type: string;
  status: number | null;
  /** Encoded body size in bytes, or null when unknown. */
  bytes: number | null;
  fromCache: boolean | null;
  /** True for a request made by a Web Worker (it has no frame). */
  worker: boolean;
  /** Top frames of the initiating script stack ("fn path:line"), or [] when the request had none (parser / worker). */
  stack: string[];
}

/** origin + pathname of a URL. Anything unparseable is reduced to its first 80 characters before any `?` or `#`. */
export function redactUrl(raw: string): string {
  try {
    const u = new URL(raw);
    if (u.protocol === 'data:' || u.protocol === 'blob:') return `${u.protocol}...`;
    return `${u.origin}${u.pathname}`;
  } catch {
    return raw.split(/[?#]/)[0]!.slice(0, 80);
  }
}

/** "fn path:line" for one CDP call frame, with the URL redacted. */
export function frameText(f: { functionName?: string; url?: string; lineNumber?: number }): string {
  const fn = f.functionName && f.functionName.length > 0 ? f.functionName : '(anonymous)';
  return `${fn} ${redactUrl(f.url ?? '')}:${(f.lineNumber ?? 0) + 1}`;
}

/** The first `max` frames of a CDP initiator's stack (descending through `parent` stacks when the top one is empty). */
export function stackFrames(initiator: { stack?: { callFrames?: Array<{ functionName?: string; url?: string; lineNumber?: number }>; parent?: unknown } } | null | undefined, max = 6): string[] {
  const out: string[] = [];
  let st = initiator?.stack as { callFrames?: Array<{ functionName?: string; url?: string; lineNumber?: number }>; parent?: unknown } | undefined;
  while (st && out.length < max) {
    for (const f of st.callFrames ?? []) { if (out.length < max) out.push(frameText(f)); }
    st = st.parent as typeof st;
  }
  return out;
}

export type RequestClass = 'dev-module' | 'script-chunk' | 'dat-or-binary' | 'image-or-font' | 'external-origin' | 'other';

/** What a recorded request looks like, for the report. `pageOrigin` is the page's own origin (compared against the redacted URL's origin). */
export function classify(rec: Pick<NetRecord, 'url' | 'type'>, pageOrigin: string): RequestClass {
  const origin = (() => { try { return new URL(rec.url).origin; } catch { return ''; } })();
  const path = (() => { try { return new URL(rec.url).pathname; } catch { return rec.url; } })();
  if (origin && origin !== pageOrigin) return 'external-origin';
  if (/^\/(@vite|@fs|@id|node_modules\/\.vite|src\/|packages\/)/.test(path)) return 'dev-module';
  if (rec.type === 'script' || /\.(m?js|ts)$/.test(path)) return 'script-chunk';
  if (/\.(dat|bin|wasm)$/i.test(path) || rec.type === 'fetch' || rec.type === 'xhr') return 'dat-or-binary';
  if (rec.type === 'image' || rec.type === 'font' || /\.(png|jpe?g|webp|svg|woff2?|ttf)$/i.test(path)) return 'image-or-font';
  return 'other';
}

export interface TransitionVerdict {
  /** The requests that fail the rule. */
  violations: NetRecord[];
  /** Total request bytes (encoded) of the violations. */
  violationBytes: number;
}

/**
 * The rule: a transition window makes NO HTTP request. `allowDevModules` exempts Vite's on-demand module transforms (a dev server only; a production
 * build serves none of them): the probe prints them separately and never lets the flag hide a non-module request.
 */
export function judgeTransition(records: readonly NetRecord[], pageOrigin: string, opts: { allowDevModules?: boolean } = {}): TransitionVerdict {
  const violations = records.filter((r) => !(opts.allowDevModules === true && classify(r, pageOrigin) === 'dev-module'));
  return { violations, violationBytes: violations.reduce((n, r) => n + (r.bytes ?? 0), 0) };
}

/** One line per distinct (class, path) with a count and the byte total, biggest first, for the report. */
export function summarise(records: readonly NetRecord[], pageOrigin: string): Array<{ cls: RequestClass; url: string; type: string; count: number; bytes: number; sampleStack: string[] }> {
  const m = new Map<string, { cls: RequestClass; url: string; type: string; count: number; bytes: number; sampleStack: string[] }>();
  for (const r of records) {
    const k = `${r.type} ${r.url}`;
    const e = m.get(k) ?? { cls: classify(r, pageOrigin), url: r.url, type: r.type, count: 0, bytes: 0, sampleStack: r.stack };
    e.count++;
    e.bytes += r.bytes ?? 0;
    if (e.sampleStack.length === 0 && r.stack.length > 0) e.sampleStack = r.stack;
    m.set(k, e);
  }
  return [...m.values()].sort((a, b) => b.bytes - a.bytes || b.count - a.count);
}
