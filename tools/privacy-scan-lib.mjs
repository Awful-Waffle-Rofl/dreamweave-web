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
 * A Layer A line can be waived with the marker below on the same line (a documented example that has to look
 * like a real value). Layer B ignores the marker.
 */
import { readFileSync, existsSync } from 'node:fs';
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
 * RFC 1918 addresses that are documentation or test vectors. Each entry says where it is already used on
 * origin/main (checked 2026-12-08); a new entry needs the same kind of justification.
 *   - 10.0.0.x, 10.0.1.x, 10.0.2.x: tests/verify-bridge-egress.ts (egress slot and AWS IMDS fixtures).
 *   - 192.168.1.50: tests/verify-perf-lab-altpc.ts and its fixture (the "LAN host" example).
 *   - 10.1.2.3, 172.16.0.1, 172.31.255.255, 192.168.1.1: tests/verify-bridge-hosting.ts (private-range classifier
 *     vectors, 192.168.1.1 being the conventional gateway example).
 *   - 172.18.0.2: tests/verify-bridge-spp.ts (a Docker bridge peer); 192.168.65.1: docs/ac1999-support.md (the
 *     Docker Desktop NAT address, the same on every machine).
 *   - network or broadcast style addresses (.0.0, 255.255.255) used as range edges in the classifier tests.
 */
const ALLOWED_IP_EXACT = new Set([
  '192.168.1.50', '192.168.1.1', '10.1.2.3', '172.16.0.1', '172.31.255.255', '172.31.255.254', '172.18.0.2',
  '192.168.65.1', '10.255.255.255', '10.255.255.254', '172.16.0.0', '192.168.0.0', '10.0.0.0',
]);
const ALLOWED_IP_PREFIXES = ['10.0.0.', '10.0.1.', '10.0.2.'];

const EMAIL_ALLOWED_DOMAINS = [/(^|\.)example\.(com|org|net)$/i, /(^|\.)noreply\.github\.com$/i, /^users\.noreply\.github\.com$/i];
const EMAIL_ALLOWED_LOCALS = new Set(['noreply', 'no-reply', 'git']);
/** A "TLD" that is really a file extension: icon@2x.png is not an address. */
const FILE_EXTENSIONS = new Set([
  'png', 'jpg', 'jpeg', 'gif', 'webp', 'avif', 'svg', 'ico', 'js', 'mjs', 'cjs', 'ts', 'tsx', 'mts', 'cts', 'jsx',
  'json', 'css', 'html', 'md', 'txt', 'map', 'wasm', 'dat', 'woff', 'woff2', 'ttf', 'otf', 'mp3', 'ogg', 'wav',
  'yml', 'yaml', 'sh', 'py', 'tsv', 'csv',
]);

const NAME = '[A-Za-z0-9](?:[A-Za-z0-9._-]*[A-Za-z0-9])?';
// /home/<u> and /Users/<u>: not glued to a preceding word (so https://x.com/home/feed is not a path), except
// behind a WSL drive mount (/mnt/c/Users/<u>).
const UNIX_HOME = new RegExp(`(?:(?<![A-Za-z0-9_.-])|(?<=/mnt/[a-z]))/(home|Users)/(${NAME})(?![A-Za-z0-9._-])`, 'g');
// C:\Users\<u> and C:\\Users\\<u> (JSON). C:/Users/<u> is caught by UNIX_HOME.
const WIN_HOME = new RegExp(`[A-Za-z]:\\\\{1,4}Users\\\\{1,4}(${NAME})(?![A-Za-z0-9._-])`, 'gi');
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

/**
 * Layer A hits on one line: [{ kind, text }].
 * @param {string} line
 */
export function scanLayerA(line) {
  if (line.length < 7 || line.includes(ALLOW_MARKER)) return [];
  const hits = [];
  if (line.includes('/home/') || line.includes('/Users/')) {
    for (const m of line.matchAll(UNIX_HOME)) {
      if (!isPlaceholderUser(m[2])) hits.push({ kind: 'home path', text: m[0] });
    }
  }
  if (line.toLowerCase().includes('users') && line.includes(':')) {
    for (const m of line.matchAll(WIN_HOME)) {
      if (!isPlaceholderUser(m[1])) hits.push({ kind: 'home path', text: m[0] });
    }
  }
  if (/(?:10|172|192)\.\d/.test(line)) {
    for (const m of line.matchAll(IPV4)) {
      const ip = m[0];
      if (!validOctets(ip)) continue;
      if (ALLOWED_IP_EXACT.has(ip) || ALLOWED_IP_PREFIXES.some((p) => ip.startsWith(p))) continue;
      hits.push({ kind: 'private IP', text: ip });
    }
  }
  if (line.includes('@')) {
    for (const m of line.matchAll(EMAIL)) {
      const email = m[0];
      const at = email.lastIndexOf('@');
      const local = email.slice(0, at).toLowerCase();
      const domain = email.slice(at + 1).toLowerCase();
      const tld = domain.slice(domain.lastIndexOf('.') + 1);
      if (FILE_EXTENSIONS.has(tld)) continue;
      if (EMAIL_ALLOWED_LOCALS.has(local) || local.startsWith('noreply') || local.endsWith('+noreply')) continue;
      if (EMAIL_ALLOWED_DOMAINS.some((re) => re.test(domain))) continue;
      hits.push({ kind: 'email', text: email });
    }
  }
  return hits;
}

/** Where the personal pattern file lives (env override first). */
export function patternsPath(env = process.env) {
  return env.DREAMWEAVE_PRIVATE_PATTERNS || join(env.HOME || homedir(), '.config', 'dreamweave', 'private-patterns.txt');
}

/**
 * Load Layer B. Returns { regexes, skipped, warnings }. `skipped` is a reason string when the file is
 * missing or unreadable. A warning names a line NUMBER only, never a pattern.
 * @param {string} path
 */
export function loadLayerB(path) {
  if (!existsSync(path)) return { regexes: [], skipped: 'no personal patterns file', warnings: [] };
  let text;
  try { text = readFileSync(path, 'utf8'); } catch { return { regexes: [], skipped: 'personal patterns file unreadable', warnings: [] }; }
  const regexes = [];
  const warnings = [];
  text.split(/\r?\n/).forEach((raw, i) => {
    const line = raw.trim();
    if (!line || line.startsWith('#')) return;
    try {
      const re = new RegExp(posixClasses(line), 'gi');
      if (re.test('')) { warnings.push(`line ${i + 1} matches the empty string and was ignored`); return; }
      re.lastIndex = 0;
      regexes.push(re);
    } catch {
      warnings.push(`line ${i + 1} is not a valid regular expression and was ignored`);
    }
  });
  return { regexes, skipped: null, warnings };
}

/** Translate the POSIX bracket classes ERE users write ([[:digit:]]) into their JavaScript spelling. */
function posixClasses(p) {
  return p
    .replace(/\[:alpha:\]/g, 'A-Za-z').replace(/\[:digit:\]/g, '0-9').replace(/\[:alnum:\]/g, 'A-Za-z0-9')
    .replace(/\[:upper:\]/g, 'A-Z').replace(/\[:lower:\]/g, 'a-z').replace(/\[:space:\]/g, '\\s')
    .replace(/\[:punct:\]/g, '!-\\/:-@\\[-`{-~');
}

/**
 * Layer B hits on one line: [{ kind, text }]. The kind never says which pattern matched.
 * @param {string} line
 * @param {RegExp[]} regexes
 */
export function scanLayerB(line, regexes) {
  const hits = [];
  for (const re of regexes) {
    re.lastIndex = 0;
    for (const m of line.matchAll(re)) if (m[0]) hits.push({ kind: 'personal pattern', text: m[0] });
  }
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
