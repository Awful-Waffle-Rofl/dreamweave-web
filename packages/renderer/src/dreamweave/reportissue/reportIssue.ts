/**
 * DreamWeave fork: the in-game "Report Issue" request behind the Help menu's "Report an issue".
 *
 * The report goes to the server as one quiet `@reportissue` Talk line (never shown in chat); the server answers with
 * one System chat line starting `[ISSUE] `, which is swallowed while a report is pending and shown in the form instead.
 * Mirrors WebLaunchCode (webpages/launchCode.ts). The wire format is shared with the server and pinned by tests:
 *
 *   @reportissue v1|cat=<cat>|<key>=<value>|...||<description>
 */

import { ChatMessageType } from '@ac/shared';

export const REPORT_TIMEOUT_MS = 10_000;
export const DESCRIPTION_MIN = 10;
export const DESCRIPTION_MAX = 1000;
export const HEADER_KEYS_MAX = 20;
export const HEADER_KEY_MAX_LEN = 16;
export const HEADER_VALUE_MAX_LEN = 120;

export const REPORT_CATEGORIES = [
  { id: 'bug', label: 'Bug' },
  { id: 'stuck', label: "Stuck or can't move" },
  { id: 'graphics', label: 'Graphics' },
  { id: 'performance', label: 'Performance' },
  { id: 'disconnect', label: 'Disconnect' },
  { id: 'quest', label: 'Quest or NPC' },
  { id: 'other', label: 'Other' },
] as const;
export type ReportCategory = typeof REPORT_CATEGORIES[number]['id'];

export function isReportCategory(s: string): s is ReportCategory {
  return REPORT_CATEGORIES.some((c) => c.id === s);
}

const PREFIX = '[ISSUE] ';
const SENT_RE = /^\[ISSUE\] Report (R-[A-Z0-9]{4,8}) sent\. Thank you!$/;

export type ReportResult =
  | { ok: true; id: string }
  | { ok: false; why: 'server'; message: string }
  | { ok: false; why: 'timeout' | 'send-failed' | 'busy' };

/** What the player sees for each failure that is not the server's own text. */
export const REPORT_FAILURE_TEXT = {
  timeout: 'The server did not answer. Try again.',
  'send-failed': 'Could not reach the server.',
  busy: 'A report is already being sent. Try again in a moment.',
} as const;

/** The ordered header pairs after `cat`. Values are free text here; buildReportText cleans them. */
export type ReportDiagnostics = ReadonlyArray<readonly [string, string]>;

/** A header value: no `|`, `=`, CR/LF or other control characters, trimmed, at most 120 characters. */
export function cleanHeaderValue(v: string): string {
  // eslint-disable-next-line no-control-regex
  return v.replace(/[|=\u0000-\u001f\u007f]/g, '').trim().slice(0, HEADER_VALUE_MAX_LEN).trim();
}

/** A header key: lowercase [a-z0-9_], at most 16 characters; '' when nothing valid is left. */
export function cleanHeaderKey(k: string): string {
  return k.toLowerCase().replace(/[^a-z0-9_]/g, '').slice(0, HEADER_KEY_MAX_LEN);
}

/**
 * The description as sent: line breaks become one space each (a Talk line is one line; the server's header/description split
 * must not meet a stray newline), then trimmed.
 */
export function normalizeDescription(s: string): string {
  return s.replace(/[\r\n]+/g, ' ').trim();
}

export type DescriptionCheck = { ok: boolean; length: number };

/** 10..1000 characters of the normalized description. */
export function checkDescription(s: string): DescriptionCheck {
  const length = normalizeDescription(s).length;
  return { ok: length >= DESCRIPTION_MIN && length <= DESCRIPTION_MAX, length };
}

/** The exact Talk line. `cat` always leads; keys that clean to nothing, empty values and keys past the cap of 20 (cat included) are dropped. */
export function buildReportText(cat: ReportCategory, diagnostics: ReportDiagnostics, description: string): string {
  const pairs: string[] = [`cat=${cat}`];
  const seen = new Set<string>(['cat']);
  for (const [rawKey, rawValue] of diagnostics) {
    if (pairs.length >= HEADER_KEYS_MAX) break;
    const key = cleanHeaderKey(rawKey);
    const value = cleanHeaderValue(rawValue);
    if (!key || !value || seen.has(key)) continue;
    seen.add(key);
    pairs.push(`${key}=${value}`);
  }
  return `@reportissue v1|${pairs.join('|')}||${normalizeDescription(description)}`;
}

/** Parses one `[ISSUE] ` line; null when it is not one. */
export function parseReportReply(text: string): ReportResult | null {
  if (!text.startsWith(PREFIX)) return null;
  const m = SENT_RE.exec(text);
  if (m) return { ok: true, id: m[1]! };
  return { ok: false, why: 'server', message: text.slice(PREFIX.length) };
}

export interface ReportIssueSenderDeps {
  send(line: string): boolean;
  now(): number;
  /** Runs fn after ms; returns a function that cancels it. */
  schedule(fn: () => void, ms: number): () => void;
}

export class ReportIssueSender {
  private pending: { resolve: (r: ReportResult) => void; promise: Promise<ReportResult>; cancel: () => void } | null = null;

  constructor(private readonly deps: ReportIssueSenderDeps) {}

  get isPending(): boolean { return this.pending !== null; }

  /** Drops a pending report (logout or character switch): its timer is cancelled and its promise never settles, so a late reply is chat. */
  reset(): void {
    const entry = this.pending;
    if (!entry) return;
    this.pending = null;
    entry.cancel();
  }

  send(cat: ReportCategory, diagnostics: ReportDiagnostics, description: string): Promise<ReportResult> {
    // One report in flight: the reply line carries no correlation id, so a second request would steal the first's answer.
    if (this.pending) return Promise.resolve({ ok: false, why: 'busy' });
    let resolve!: (r: ReportResult) => void;
    const promise = new Promise<ReportResult>((res) => { resolve = res; });
    const entry = { resolve, promise, cancel: () => {} };
    this.pending = entry;
    const settle = (r: ReportResult): void => {
      if (this.pending !== entry) return;
      this.pending = null;
      entry.cancel();
      resolve(r);
    };
    // '@', not '/': ACE runs only '@' lines as commands (GameActionTalk.cs); a '/' line is said aloud in local chat.
    if (!this.deps.send(buildReportText(cat, diagnostics, description))) {
      settle({ ok: false, why: 'send-failed' });
      return promise;
    }
    entry.cancel = this.deps.schedule(() => settle({ ok: false, why: 'timeout' }), REPORT_TIMEOUT_MS);
    return promise;
  }

  /** True (swallow the line) only for an `[ISSUE] ` System line while a report is pending. */
  onServerLine(text: string, chatType: number): boolean {
    const entry = this.pending;
    if (!entry || chatType !== ChatMessageType.System || !text.startsWith(PREFIX)) return false;
    const r = parseReportReply(text);
    if (!r) return false;
    // The reply carries no correlation id, so a late reply to a timed-out report can answer a retry: accepted (the player sees a sent report either way).
    this.pending = null;
    entry.cancel();
    entry.resolve(r);
    return true;
  }
}

/** Where each diagnostic comes from; any source may be absent or throw, and that key is then left out. */
export interface DiagnosticSources {
  build?: () => string | undefined;
  edition?: () => string | undefined;
  userAgent?: () => string | undefined;
  platform?: () => string | undefined;
  gfx?: () => string | undefined;
  canvas?: () => { width: number; height: number } | undefined;
  dpr?: () => number | undefined;
  fps?: () => number | undefined;
  gl?: () => string | null | undefined;
  position?: () => { cellId: number; x: number; y: number; z: number } | null | undefined;
  errors?: () => number | undefined;
  trace?: () => string | undefined;
  browserId?: () => string | undefined;
}

/** A short "Chrome 131 Windows" from a user-agent string (not the full string). */
export function shortUserAgent(ua: string, platform = ''): string {
  // Edge and Opera also say Chrome, so the more specific token wins whatever its position in the string.
  const m = /(Edg|OPR|Firefox)\/(\d+)/.exec(ua) ?? /(Chrome|Version)\/(\d+)/.exec(ua);
  let browser = 'Browser';
  if (m) {
    if (m[1] === 'Edg') browser = `Edge ${m[2]}`;
    else if (m[1] === 'OPR') browser = `Opera ${m[2]}`;
    else if (m[1] === 'Firefox') browser = `Firefox ${m[2]}`;
    else if (m[1] === 'Chrome') browser = `Chrome ${m[2]}`;
    else if (/Safari\//.test(ua)) browser = `Safari ${m[2]}`;
  }
  const hay = `${ua} ${platform}`;
  let os = 'Unknown OS';
  if (/Android/i.test(hay)) os = 'Android';
  else if (/iPhone|iPad|iPod/i.test(hay)) os = 'iOS';
  else if (/Win/i.test(hay)) os = 'Windows';
  else if (/Mac/i.test(hay)) os = 'macOS';
  else if (/CrOS/i.test(hay)) os = 'ChromeOS';
  else if (/Linux|X11/i.test(hay)) os = 'Linux';
  return `${browser} ${os}`;
}

const hex8 = (n: number): string => (n >>> 0).toString(16).padStart(8, '0');
const r1 = (n: number): string => (Math.round(n * 10) / 10).toFixed(1);

/** The client diagnostics header pairs, in a fixed order. A source that is missing, throws or returns nothing is skipped. */
export function collectDiagnostics(src: DiagnosticSources): Array<[string, string]> {
  const out: Array<[string, string]> = [];
  const add = (key: string, get: (() => string | null | undefined) | undefined): void => {
    if (!get) return;
    try {
      const v = get();
      if (typeof v === 'string' && v !== '') out.push([key, v]);
    } catch { /* a diagnostic that cannot be read is left out */ }
  };
  const num = <T>(get: (() => T | null | undefined) | undefined, fmt: (v: T) => string | undefined): (() => string | undefined) | undefined =>
    get ? () => { const v = get(); return v === null || v === undefined ? undefined : fmt(v); } : undefined;
  add('build', src.build);
  add('ed', src.edition);
  add('ua', src.userAgent ? () => { const ua = src.userAgent!(); return ua ? shortUserAgent(ua, src.platform?.() ?? '') : undefined; } : undefined);
  add('gfx', src.gfx);
  add('res', num(src.canvas, (c) => `${Math.round(c.width)}x${Math.round(c.height)}`));
  add('dpr', num(src.dpr, (d) => (Number.isFinite(d) ? String(Math.round(d * 100) / 100) : undefined)));
  add('fps', num(src.fps, (f) => (Number.isFinite(f) && f > 0 ? String(Math.round(f)) : undefined)));
  add('gl', src.gl);
  add('cell', num(src.position, (p) => (p.cellId ? hex8(p.cellId) : undefined)));
  add('pos', num(src.position, (p) => (p.cellId ? `${r1(p.x)},${r1(p.y)},${r1(p.z)}` : undefined)));
  add('errs', num(src.errors, (n) => String(n)));
  add('trace', src.trace);
  add('bid', src.browserId);
  return out;
}
