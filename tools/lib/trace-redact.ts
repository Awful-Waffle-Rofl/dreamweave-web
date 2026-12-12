/**
 * Redaction of a trace's strings. A trace of the game holds every page URL the browser had open, and the lab's game URL carries the login (`?account=...&password=...`); a browser's own
 * pages carry telemetry keys. A fixture that is committed, and a summary or run record that is shared, must not carry them. `redactText` replaces the VALUE of every query parameter whose
 * name is a credential with `REDACTED`; `redactDeep` does it to every string in a value (event arguments, urls, names). Nothing else is edited.
 */

/** Query parameter names whose values are credentials: password and variants, account / user names, tokens, secrets, any `...key`, auth and session ids. */
export const SECRET_NAMES: readonly { pattern: string; sample: string; credential: boolean }[] = [
  { pattern: 'pass(?:word|wd|phrase)?', sample: 'password', credential: true },
  { pattern: 'pwd', sample: 'pwd', credential: true },
  { pattern: 'account', sample: 'account', credential: false },
  { pattern: 'user(?:name)?', sample: 'username', credential: false },
  { pattern: 'login', sample: 'login', credential: false },
  { pattern: 'token', sample: 'token', credential: true },
  { pattern: 'secret', sample: 'secret', credential: true },
  { pattern: '[a-z0-9_-]*key', sample: 'apikey', credential: true },
  { pattern: 'auth[a-z0-9_-]*', sample: 'authorization', credential: true },
  { pattern: 'sid', sample: 'sid', credential: false },
  { pattern: 'session[a-z0-9_-]*', sample: 'sessionid', credential: false },
];
const SECRET_PARAM = new RegExp(`(^|[?&;#])((?:${SECRET_NAMES.map((n) => n.pattern).join('|')})=)([^&\\s"'\\\\#<>]*)`, 'gi');

export const REDACTED = 'REDACTED';

export function redactText(s: string): string {
  return s.replace(SECRET_PARAM, (_m, lead: string, name: string, value: string) => `${lead}${name}${value === '' ? '' : REDACTED}`);
}

/** A copy of `v` with every string passed through redactText (objects and arrays are walked; numbers, booleans and null are kept). */
export function redactDeep<T>(v: T): T {
  if (typeof v === 'string') return redactText(v) as unknown as T;
  if (Array.isArray(v)) return v.map((x) => redactDeep(x)) as unknown as T;
  if (v && typeof v === 'object') {
    const out: Record<string, unknown> = {};
    for (const [k, x] of Object.entries(v as Record<string, unknown>)) out[k] = redactDeep(x);
    return out as T;
  }
  return v;
}

/** What a committed or shared file must not hold: a credential parameter with a value, a home path, a non-loopback IPv4 address. Answers each problem found. */
export function leakProblems(text: string): string[] {
  const out: string[] = [];
  for (const m of text.matchAll(new RegExp(SECRET_PARAM.source, 'gi'))) if (m[3] !== '' && m[3] !== REDACTED) out.push(`${m[2]}${m[3].slice(0, 12)}...`);
  if (/(?:^|[^A-Za-z0-9])\/(?:home|Users)\/[A-Za-z0-9_.-]+/.test(text)) out.push('a home path (/home/<user> or /Users/<user>)');
  if (/[A-Za-z]:\\{1,2}Users\\{1,2}[A-Za-z0-9_.-]+/.test(text)) out.push('a Windows home path (C:\\Users\\<user>)');
  // A dotted quad is an address unless it is a version (preceded by a letter, '/' or 'v': "Edg/158.0.0.0") or has a part above 255. Loopback and the unspecified address are fine.
  for (const m of text.matchAll(/(?<![\d.A-Za-z/])(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})(?![\d.])/g)) {
    const p = [m[1], m[2], m[3], m[4]].map(Number);
    if (p.some((x) => x > 255) || p[0] === 127 || p.every((x) => x === 0)) continue;
    out.push(`IPv4 ${m[0]}`);
  }
  return out;
}
