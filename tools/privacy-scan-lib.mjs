/**
 * Privacy scan (2026-12-08): keeps the owner's private details out of a PUBLIC repository.
 *
 * It looks at ADDED lines only (never pre-existing content), in two layers:
 *   Layer A - generic and committed: personal home paths (/home/<user>/, /Users/<user>/, C:\Users\<user>\),
 *             RFC 1918 IPv4 literals and email addresses, minus the placeholder/documentation allowlists below.
 *   Layer B - personal and OUTSIDE the repo: extended regexes, one per line, read from
 *             ${DREAMWEAVE_PRIVATE_PATTERNS:-$HOME/.config/dreamweave/private-patterns.txt}. A hit prints the matched
 *             text and file:line, never which pattern matched. The pattern file's contents are never printed.
 *
 * This module is pure (no git, no process exit) except `scanDiffStream`, which parses a unified diff stream;
 * tools/privacy-scan.mjs is the CLI that feeds it from git and is what the pre-push hook and CI run.
 *
 * A Layer A hit in file CONTENT can be waived with `privacy-scan: allow <the exact value>` on the same line (a
 * documented example that has to look like a real value). The waiver covers only the values it names; it is not
 * honoured in commit messages or file names, and Layer B ignores it.
 */
import { readFileSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

export const ALLOW_MARKER = 'privacy-scan: allow';

/** Users that are not a person: placeholders, CI runners, shared system folders and cloud-image defaults. */
export const PLACEHOLDER_USERS = new Set([
  // Placeholders written in docs and fixtures.
  'user', 'you', 'me', 'jdoe', 'example', 'username', 'yourname', 'your-name', 'name',
  // The CI runner's home (GitHub-hosted Linux, macOS and Windows runners).
  'runner', 'runneradmin',
  // System folders under /Users and C:\Users, and the stock user of common cloud images.
  'shared', 'public', 'default', 'administrator', 'ubuntu', 'ec2-user', 'node',
]);

/**
 * RFC 1918 addresses that are documentation or test vectors, exactly (checked against origin/main 2026-12-08;
 * a blanket prefix would also admit a real home router subnet). Where each is already used:
 *   - 10.0.0.0-10.0.0.9, 10.0.0.50, 10.0.1.10-12, 10.0.2.20-21: tests/verify-bridge-egress.ts (egress slot and
 *     AWS IMDS fixtures).
 *   - 192.168.1.50: tests/verify-perf-lab-altpc.ts and its fixture (the "LAN host" example).
 *   - 10.1.2.3, 172.16.0.1, 172.31.255.255, 192.168.1.1: tests/verify-bridge-hosting.ts (private-range classifier
 *     vectors, 192.168.1.1 being the conventional gateway example).
 *   - 172.18.0.2: tests/verify-bridge-spp.ts (a Docker bridge peer); 192.168.65.1: docs/ac1999-support.md (the
 *     Docker Desktop NAT address, the same on every machine).
 *   - range edges (.0.0, 255.255.x) used by the classifier tests.
 */
const ALLOWED_IP_EXACT = new Set([
  '10.0.0.0', '10.0.0.1', '10.0.0.2', '10.0.0.3', '10.0.0.4', '10.0.0.5', '10.0.0.6', '10.0.0.7', '10.0.0.8', '10.0.0.9',
  '10.0.0.50', '10.0.1.10', '10.0.1.11', '10.0.1.12', '10.0.2.20', '10.0.2.21',
  '192.168.1.50', '192.168.1.1', '10.1.2.3', '172.16.0.1', '172.31.255.255', '172.31.255.254', '172.18.0.2',
  '192.168.65.1', '10.255.255.255', '10.255.255.254', '172.16.0.0', '192.168.0.0',
]);

/** Domains whose addresses are never personal, whatever the local part. */
const EMAIL_ALLOWED_DOMAINS = [/(^|\.)example\.(com|org|net)$/i, /^noreply\.github\.com$/i, /^users\.noreply\.github\.com$/i];
/** A local part that is only generic on the hosts that really use it (git@ on a private git host is not). */
const EMAIL_ALLOWED_LOCAL_AT = new Map([
  ['git', new Set(['github.com', 'gitlab.com', 'bitbucket.org'])],
  ['noreply', new Set(['github.com', 'anthropic.com'])],
  ['no-reply', new Set(['github.com', 'anthropic.com'])],
]);
/** A "TLD" that is really a file extension: icon@2x.png is not an address. */
const FILE_EXTENSIONS = new Set([
  'png', 'jpg', 'jpeg', 'gif', 'webp', 'avif', 'svg', 'ico', 'js', 'mjs', 'cjs', 'ts', 'tsx', 'mts', 'cts', 'jsx',
  'json', 'css', 'html', 'txt', 'map', 'wasm', 'dat', 'woff', 'woff2', 'ttf', 'otf', 'mp3', 'ogg', 'wav',
  'yml', 'yaml', 'tsv', 'csv',
]);

// A user name is taken greedily and its trailing . _ - (sentence punctuation) trimmed afterwards, so
// a path that ends the sentence, or is followed by a dash, still hits.
const NAME = '[A-Za-z0-9][A-Za-z0-9._-]*';
// /home/<u> and /Users/<u>: not glued to a preceding word (so https://x.com/home/feed is not a path), except
// behind a one-letter drive segment that itself starts the path (/mnt/c, /cygdrive/c, /c: the WSL, Cygwin and
// Git Bash spellings of C:), so a route like https://x.com/s/home/index is not read as a drive.
const UNIX_HOME = new RegExp(`(?:(?<![A-Za-z0-9_.-])|(?<=/(?:mnt|cygdrive)/[a-z])|(?<=(?<![A-Za-z0-9_./-])/[a-z]))/(home|Users)/(${NAME})`, 'g');
// C:\Users\<u> and C:\\Users\\<u> (JSON).
const WIN_HOME = new RegExp(`[A-Za-z]:\\\\{1,4}Users\\\\{1,4}(${NAME})`, 'gi');
// \\wsl$\<distro>\home\<u> and \\wsl.localhost\...
const WSL_HOME = new RegExp(`\\\\{1,4}wsl(?:\\$|\\.localhost)\\\\{1,4}[^\\\\\\s"']+\\\\{1,4}(?:home|Users)\\\\{1,4}(${NAME})`, 'gi');
const IPV4 = /(?<![\d.])(?:10\.\d{1,3}\.\d{1,3}\.\d{1,3}|192\.168\.\d{1,3}\.\d{1,3}|172\.(?:1[6-9]|2\d|3[01])\.\d{1,3}\.\d{1,3})(?![\d]|\.\d)/g;
const EMAIL = /[A-Za-z0-9._%+-]+@[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)*\.[A-Za-z]{2,}/g;

/** A placeholder user: the allowlist above, or a single character (/home/x, C:\\Users\\u). */
function isPlaceholderUser(name) {
  return name.length === 1 || PLACEHOLDER_USERS.has(name.toLowerCase());
}

/** Is every octet 0-255? (999.1.1.1 is a version string or a typo, not an address.) */
function validOctets(ip) {
  return ip.split('.').every((o) => o.length <= 3 && Number(o) <= 255 && !(o.length > 1 && o.startsWith('0')));
}

/** Drop sentence punctuation glued to the end of a captured name, and the same part of the matched text. */
function trimName(matched, name) {
  const trimmed = name.replace(/[._-]+$/, '');
  return { name: trimmed, text: trimmed.length === name.length ? matched : matched.slice(0, matched.length - (name.length - trimmed.length)) };
}

/**
 * Layer A hits on one line: [{ kind, text }].
 * `waiver: false` ignores the allow marker (commit messages, file names).
 * @param {string} line
 * @param {{ waiver?: boolean }} [opts]
 */
export function scanLayerA(line, opts = {}) {
  if (line.length < 6) return [];
  const hits = [];
  const home = (matched, rawName) => {
    const { name, text } = trimName(matched, rawName);
    if (name && !isPlaceholderUser(name)) hits.push({ kind: 'home path', text });
  };
  if (line.includes('/home/') || line.includes('/Users/')) {
    for (const m of line.matchAll(UNIX_HOME)) home(m[0], m[2]);
  }
  const lower = line.toLowerCase();
  if (lower.includes('users') && line.includes(':')) for (const m of line.matchAll(WIN_HOME)) home(m[0], m[1]);
  if (lower.includes('wsl') && (lower.includes('home') || lower.includes('users'))) for (const m of line.matchAll(WSL_HOME)) home(m[0], m[1]);
  if (/(?:10|172|192)\.\d/.test(line)) {
    for (const m of line.matchAll(IPV4)) {
      const ip = m[0];
      if (!validOctets(ip)) continue;
      if (ALLOWED_IP_EXACT.has(ip)) continue;
      hits.push({ kind: 'private IP', text: ip });
    }
  }
  if (line.includes('@')) {
    for (const m of line.matchAll(EMAIL)) {
      const email = m[0];
      const at = email.lastIndexOf('@');
      const local = email.slice(0, at).toLowerCase();
      const domain = email.slice(at + 1).toLowerCase();
      const dot = domain.lastIndexOf('.');
      // icon@2x.png: an extension, not a TLD, when nothing dotted precedes it (an address on a dotted domain is one).
      if (FILE_EXTENSIONS.has(domain.slice(dot + 1)) && !domain.slice(0, dot).includes('.')) continue;
      if (EMAIL_ALLOWED_DOMAINS.some((re) => re.test(domain))) continue;
      const genericAt = EMAIL_ALLOWED_LOCAL_AT.get(local) ?? (local.startsWith('noreply') ? EMAIL_ALLOWED_LOCAL_AT.get('noreply') : undefined);
      if (genericAt && genericAt.has(domain)) continue;
      hits.push({ kind: 'email', text: email });
    }
  }
  if (hits.length === 0 || opts.waiver === false) return hits;
  // The waiver names the values it covers, whole: "privacy-scan: allow 192.0.2.7, /home/jdoe". Prose after the
  // marker waives nothing, and a value that merely starts with the hit does not cover it.
  const at = line.indexOf(ALLOW_MARKER);
  if (at < 0) return hits;
  const waived = new Set(line.slice(at + ALLOW_MARKER.length).split(/[\s,]+/).map((t) => t.replace(/^["'`(]+|["'`).,;:]+$/g, '')));
  return hits.filter((h) => !waived.has(h.text));
}

/**
 * Credential rule (2026-12-11): a credential written as a value is a leak in a public repository, whatever
 * the file. Applies to added text lines and to the text inside a gzip file. It reads `name SEP value` where
 *   - name is a credential word (CRED_NAMES below, or a named `...key`, or `auth*`), optionally prefixed
 *     (DB_PASSWORD, access_token, client_secret, id_token) and optionally suffixed (_hash, _value), optionally
 *     wrapped in quotes (plain or JSON-escaped);
 *   - SEP is `=`, `:` or a URL-encoded `%3D`, with optional spaces (`password = x`, `Authorization: Bearer x`);
 *   - value is quoted (any characters, escapes and apostrophes included) or bare (to the next delimiter).
 * Not credentials: an empty value, REDACTED and the placeholder shapes below. Identity names (account, user,
 * login, sid, session) are not credentials on their own and are not in the list. A bare `key` and a bare `pass`
 * are deliberately out (cacheKey/art_key and PASS=FAIL are everywhere). A bare value after a SPACED separator
 * (`password = x`, `password: x`) must look like a literal (a digit or a symbol in it), so `password: string`,
 * `token = getToken()` and `auth.token` stay clean (in a data file - .md .json .yml .env .ini .toml .txt .conf .cfg, Config.js - a bare word
 * is a value and is flagged: `password: swordfish`); a quoted or tight (`name=value`) value has no such test.
 * tools/lib/trace-redact.ts has its own list (it is TypeScript; this file is .mjs and cannot import it):
 * tests/verify-privacy-scan.ts drives both lists against each other in both directions.
 * A hit never prints more than the name for a value under 8 characters, and 3 characters of a longer one.
 */
/** The bare credential names: the ONE source of the regex below (an `_` in a name matches `_`, `-` or nothing). */
export const CRED_NAMES = [
  'password', 'passwd', 'passphrase', 'pwd', 'secret', 'token',
  'auth', 'authorization', 'authentication', 'auth_token', 'auth_key', 'auth_secret', 'auth_header', 'auth_code', 'auth_cookie',
];
/** Words that make `<word>_key` / `<word>key` a credential name. */
export const CRED_KEY_KINDS = ['api', 'access', 'secret', 'private', 'signing', 'master', 'encryption'];
const CRED_CORE = `(?:${[...CRED_NAMES].sort((a, b) => b.length - a.length).map((n) => n.replace(/_/g, '[_-]?')).join('|')}|(?:${CRED_KEY_KINDS.join('|')})[_-]?key)`;
// A name is one run of [a-z0-9_-] (so a prefix is part of it, and the scan starts once per run, not once per character).
const CRED_RE = new RegExp(
  `(?<![a-z0-9_-])(?<name>[a-z0-9_-]*${CRED_CORE}(?:[_-]?(?:hash|value|str|string))?)(?<nq>\\\\?["'])?(?<w1>\\s*)(?<sep>=|:|%3d)(?<w2>\\s*)(?:(?:bearer|basic)\\s+)?`
  + `(?:(?<q>\\\\?["'])(?<qv>(?:(?!\\k<q>)[^\\\\]|\\\\(?!\\k<q>).)*)|(?![$\\x7b(\\[<\\s"'\\\\])(?<uv>[^\\s&"'\`\\\\,;)}\\]<>]+))`,
  'gi',
);
const PLACEHOLDER_VALUE = /^(?:redacted|x{3,}|\*+|\.{2,}|…+|<.*>|\$\{?[A-Za-z_(].*|%[A-Za-z_]+%|\{\{.*\}\}|%s|%d|null|undefined|true|false|none|string|number|boolean|any|unknown|never|void|changeme|example|placeholder|secret|password|token|value|hidden|masked|removed|your[-_ ]?\w*)$/i;

/** Cheap pre-test on a line, built from the same names (no second list to drift). */
const CRED_PREFILTER = new RegExp(`${CRED_NAMES.map((n) => n.replace(/_/g, '[_-]?')).join('|')}|[_a-z-]key`, 'i');

/** GitHub Actions workflow files, where `id-token: write` is a permission, not a credential. */
const WORKFLOW_FILE = /(?:^|\/)\.github\/(?:workflows|actions)\/.*\.ya?ml$/i;

/** Files whose spaced `name: value` / `name = value` is data, not code: a bare word there is a value. */
const DATA_FILE = /(?:\.(?:md|json|jsonc|ya?ml|env|ini|toml|txt|conf|cfg)|(?:^|\/)\.env[^/]*|(?:^|\/)(?:config|settings)[^/]*\.(?:js|mjs|cjs))(?: \(gzip\))?$/i;

/** Credential hits on one line: [{ kind: 'credential', text }]. */
export function scanCredentials(line, opts = {}) {
  if (line.length < 4 || !CRED_PREFILTER.test(line)) return [];
  if (!line.includes('=') && !line.includes(':') && !/%3d/i.test(line)) return [];
  const markAt = opts.waiver === false ? -1 : line.indexOf(ALLOW_MARKER);
  const waived = markAt < 0 ? new Set() : new Set(line.slice(markAt + ALLOW_MARKER.length).split(/\s+/).map((t) => t.replace(/^["'`(]+|["'`).,;]+$/g, '').replace(/["']/g, '')));
  const dataFile = typeof opts.file === 'string' && DATA_FILE.test(opts.file.replace(/\.gz(?= \(gzip\)$|$)/i, ''));
  const out = [];
  for (const m of line.matchAll(CRED_RE)) {
    const g = m.groups;
    if (markAt >= 0 && m.index > markAt) continue; // the marker's own text is not a second credential
    const quoted = g.q !== undefined;
    const value = quoted ? g.qv : g.uv;
    if (!value || PLACEHOLDER_VALUE.test(value) || /^ID_\w+$/.test(value)) continue; // ID_ (upper case): client string-table ids
    if (g.name.toLowerCase() === 'id-token' && /^(?:write|read|none)$/.test(value) && typeof opts.file === 'string' && WORKFLOW_FILE.test(opts.file)) continue; // Actions permission
    if (/(?:^|[_-])sync[_-]?token$/i.test(g.name) || /SyncToken$/.test(g.name)) continue; // Chrome GPU command-buffer sync tokens in traces, not credentials
    // a ternary's `? 'password' : 'text'` is code, not a credential
    if (g.sep === ':' && g.nq && /\?\s*\\?["']?$/.test(line.slice(Math.max(0, m.index - 8), m.index))) continue;
    if (!quoted && (g.w1 || g.w2) && !dataFile && !/[0-9!@#%^&*+/~-]/.test(value)) continue; // in code, a spaced bare value must look like a literal
    if (waived.has(`${g.name}=${value}`) || waived.has(`${g.name}:${value}`)) continue;
    out.push({ kind: 'credential', text: `${g.name}=${value.length >= 8 ? `${value.slice(0, 3)}...` : '...'}` });
  }
  return out;
}

/** Where the personal pattern file lives (env override first). */
export function patternsPath(env = process.env) {
  return env.DREAMWEAVE_PRIVATE_PATTERNS || join(env.HOME || homedir(), '.config', 'dreamweave', 'private-patterns.txt');
}

/**
 * Load Layer B. Returns { regexes, lines, skipped }. A missing DEFAULT file is a skip (`skipped` is the reason).
 * Everything else that could leave a pattern unenforced throws, so the scan fails (exit 2) instead of passing:
 * a missing file at an explicit $DREAMWEAVE_PRIVATE_PATTERNS, an unreadable file or a directory, a line that is
 * not a valid regular expression, a pattern that matches the empty string. An error names the line NUMBER only,
 * never the pattern.
 * @param {string} path
 * @param {Record<string, string | undefined>} [env]
 */
export function loadLayerB(path, env = process.env) {
  try {
    statSync(path);
  } catch (e) {
    // ENOENT is a missing file; anything else (an unreadable parent directory, say) is a file we cannot vouch for.
    if (/** @type {NodeJS.ErrnoException} */ (e).code !== 'ENOENT') throw new Error('the personal patterns file cannot be reached');
    if (env.DREAMWEAVE_PRIVATE_PATTERNS) throw new Error('$DREAMWEAVE_PRIVATE_PATTERNS names a file that does not exist');
    return { regexes: [], lines: [], skipped: 'no personal patterns file' };
  }
  let text;
  try { text = readFileSync(path, 'utf8'); } catch { throw new Error('the personal patterns file exists but cannot be read'); }
  const regexes = [];
  const lines = [];
  const bad = [];
  text.split(/\r?\n/).forEach((raw, i) => {
    const line = raw.trim();
    if (!line || line.startsWith('#')) return;
    try {
      const re = new RegExp(translateEre(line), 'gi');
      if (re.test('')) { bad.push(`line ${i + 1} matches the empty string`); return; }
      re.lastIndex = 0;
      regexes.push(re);
      lines.push(i + 1);
    } catch {
      bad.push(`line ${i + 1} is not a valid regular expression`);
    }
  });
  if (bad.length) throw new Error(`the personal patterns file has unusable patterns, so they would not be enforced: ${bad.join('; ')}`);
  return { regexes, lines, skipped: null };
}

/** Translate GNU/POSIX ERE spellings into JavaScript: [[:digit:]] classes and \< \> word edges. */
function translateEre(p) {
  return p
    .replace(/\[:alpha:\]/g, 'A-Za-z').replace(/\[:digit:\]/g, '0-9').replace(/\[:alnum:\]/g, 'A-Za-z0-9')
    .replace(/\[:upper:\]/g, 'A-Z').replace(/\[:lower:\]/g, 'a-z').replace(/\[:space:\]/g, '\\s')
    .replace(/\[:punct:\]/g, '!-\\/:-@\\[-`{-~')
    .replace(/\\[<>]/g, '\\b');
}

/**
 * Layer B hits on one line: [{ kind, text }]. The kind never says which pattern matched. A pattern that matches
 * zero-width text (a bare lookahead) cannot say what it found, so it throws, naming its line NUMBER only.
 * @param {string} line
 * @param {RegExp[]} regexes
 * @param {number[]} [patternLines] source line number of each regex, for the error
 */
export function scanLayerB(line, regexes, patternLines = []) {
  const hits = [];
  regexes.forEach((re, i) => {
    re.lastIndex = 0;
    for (const m of line.matchAll(re)) {
      if (!m[0]) throw new Error(`personal pattern at line ${patternLines[i] ?? i + 1} matches zero-width text and cannot be enforced`);
      hits.push({ kind: 'personal pattern', text: m[0] });
    }
  });
  return hits;
}

/**
 * Parse a unified diff (git diff -U0, or git log -p -U0 with `COMMIT:<sha>` header lines) and call
 * onAdded(file, lineNo, text, commit) for every ADDED line. Hunk bodies are consumed by the counts in the
 * `@@` header, so an added line that itself starts with `++` is never mistaken for a file header.
 * @param {AsyncIterable<string>|Iterable<string>} lines
 * @param {(file: string, line: number, text: string, commit: string|null) => void} onAdded
 */
export async function scanDiffStream(lines, onAdded) {
  let file = null;
  let commit = null;
  let remOld = 0;
  let remNew = 0;
  let lineNo = 0;
  for await (const raw of lines) {
    if (remOld > 0 || remNew > 0) {
      const c = raw[0];
      if (c === '+') { onAdded(file, lineNo++, raw.slice(1), commit); remNew--; continue; }
      if (c === '-') { remOld--; continue; }
      if (c === ' ') { remOld--; remNew--; lineNo++; continue; }
      if (c === '\\') continue; // "\ No newline at end of file"
      remOld = remNew = 0; // malformed or truncated hunk: fall through and treat the line as a header
    }
    if (raw.startsWith('COMMIT:')) { commit = raw.slice(7); file = null; continue; }
    if (raw.startsWith('diff ')) { file = null; continue; }
    if (raw.startsWith('+++ ')) {
      let f = raw.slice(4).replace(/\t.*$/, '');
      if (f.startsWith('"') && f.endsWith('"')) f = f.slice(1, -1);
      file = f === '/dev/null' ? null : f.replace(/^b\//, '');
      continue;
    }
    const h = /^@@ -\d+(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/.exec(raw);
    if (h) {
      remOld = h[1] === undefined ? 1 : Number(h[1]);
      remNew = h[3] === undefined ? 1 : Number(h[3]);
      lineNo = Number(h[2]);
    }
  }
}
