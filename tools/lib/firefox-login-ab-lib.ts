/**
 * The pure half of tools/firefox-login-ab.ts: every check that can fail a login or a run, the row of one login, and the before/after summary.
 * No browser, no files. Selftest: tools/firefox-login-ab.selftest.ts.
 */
import { distinctPictures, longestFreeze } from '../portal-tunnel-proof.ts';

export type Build = 'B' | 'A';
/** After the world appears: the block and program-count window, and how long links are recorded. */
export const WINDOW_AFTER_WORLD_MS = 5000;
export const LINK_RECORD_AFTER_WORLD_MS = 30_000;
/** Fewest different pictures from the tunnel's start to 3 s after the world (measured logins had 35 to 103). */
export const MIN_TUNNEL_PICTURES = 5;

/** What the page hook recorded. Times are epoch ms. `installState` is the tunnel state when the hook attached to the game UI. */
export interface LoginData {
  gaps: Array<[number, number]>; trans: Array<[number, number]>; links: Array<{ at: number; done: number | null }>;
  installState: number | null;
}
export interface LoginRaw { data: LoginData; pictures: Array<{ t: number; hash: string }>; scripts: string[]; preset: string; reloaded: boolean }

export interface Row {
  n: number; build: Build; programs: number; linksAfterWindow: number; unfinishedLinks: number; tunnelMs: number;
  longestBlockDocMs: number; blockedDocMs: number; longestBlockMs: number; blockedMs: number; longestStopMs: number;
  /** null: at least one program's status was never learned, so the last finish is unknown. */
  lastLinkVsWorldMs: number | null;
  pictures: number; reloaded: boolean; preset: string;
}

export const COLUMNS = [
  ['programs', 'programs submitted to world+5s (page contexts)'], ['linksAfterWindow', 'links after world+5s'], ['unfinishedLinks', 'unfinished links'],
  ['tunnelMs', 'tunnel ms'], ['longestBlockDocMs', 'longest block ms, document start to world+5s'], ['blockedDocMs', 'blocks >50 ms sum, document start to world+5s'],
  ['longestBlockMs', 'longest block ms, tunnel start to world+5s'], ['blockedMs', 'blocks >50 ms sum, tunnel start to world+5s'],
  ['longestStopMs', 'longest picture stop ms'], ['lastLinkVsWorldMs', 'last link finished vs world ms'],
] as const;

/** `--order`: only A and B, both present. */
export function orderProblem(order: string): string | null {
  return /^[AB]+$/.test(order) && order.includes('A') && order.includes('B') ? null : `--order must be made of A and B and hold both, got ${JSON.stringify(order)}`;
}

/** The two builds' JavaScript name lists (content-hashed): the same list means the same program, so there is nothing to compare. */
export function bundlesProblem(before: ReadonlySet<string>, after: ReadonlySet<string>): string | null {
  if (!before.size || !after.size) return 'a build has no assets/*.js';
  return before.size === after.size && [...before].every((f) => after.has(f)) ? 'the two builds have identical assets/*.js names: nothing to compare' : null;
}

/** `scripts` are the /assets/*.js the page loaded: every one in its own build, and at least one that the other build does not have. */
export function buildProblem(scripts: readonly string[], own: ReadonlySet<string>, other: ReadonlySet<string>): string | null {
  if (!scripts.length) return 'the page reported no /assets/*.js';
  const foreign = scripts.filter((f) => !own.has(f));
  if (foreign.length) return `the page ran files that are not in its build: ${foreign.slice(0, 3).join(', ')}`;
  return scripts.some((f) => !other.has(f)) ? null : 'every file the page ran is also in the other build: the builds cannot be told apart';
}

/** `preset` is the JSON of the page's graphics state: High must be both chosen and active. */
export function presetProblem(preset: string): string | null {
  let s: { chosen?: unknown; active?: unknown };
  try { s = JSON.parse(preset) as typeof s; } catch { return `unreadable graphics preset ${JSON.stringify(preset)}`; }
  return s?.chosen === 'high' && s.active === 'high' ? null : `not at High: ${preset}`;
}

const up = (s: number): boolean => s >= 2 && s <= 5;

/** Tunnel start and the world appearing. Throws when the recording cannot say. */
export function tunnelTimes(d: LoginData): { up: number; world: number } {
  if (d.installState === null) throw new Error('the hook never attached to the game UI');
  if (up(d.installState)) throw new Error('the tunnel had begun before the hook attached, so its start is unknown');
  const start = d.trans.find(([, s]) => up(s))?.[0];
  if (start === undefined) throw new Error('no tunnel was seen');
  const world = (d.trans.find(([t, s]) => t > start && s === 6) ?? d.trans.find(([t, s]) => t > start && s === 0))?.[0];
  if (world === undefined) throw new Error('the tunnel was never left');
  return { up: start, world };
}

export function picturesProblem(pictures: ReadonlyArray<{ t: number; hash: string }>, start: number, world: number): string | null {
  const distinct = distinctPictures(pictures);
  if (!distinct.length) return 'no compositor screenshots';
  if (!distinct.some((p) => p.t <= start)) return 'no picture at or before the tunnel start: the recording lost its beginning';
  if (!pictures.some((p) => p.t >= world)) return 'no picture at or after the world appearing: the recording ends early';
  const seen = distinct.filter((p) => p.t >= start && p.t < world + 3000).length;
  return seen >= MIN_TUNNEL_PICTURES ? null : `only ${seen} different pictures around the tunnel (need ${MIN_TUNNEL_PICTURES})`;
}

/** Each gap's overlap with [from, to]. */
function overlaps(gaps: LoginData['gaps'], from: number, to: number): number[] {
  return gaps.map(([t, ms]) => Math.min(t + ms, to) - Math.max(t, from)).filter((o) => o > 0);
}

/** One login's row. Throws on anything that makes the login worthless: wrong build, not at High, no tunnel, no link, too few pictures. */
export function loginRow(n: number, build: Build, raw: LoginRaw, own: ReadonlySet<string>, other: ReadonlySet<string>): Row {
  const wrong = buildProblem(raw.scripts, own, other) ?? presetProblem(raw.preset);
  if (wrong) throw new Error(wrong);
  const d = raw.data;
  const { up: start, world } = tunnelTimes(d);
  if (!d.links.length) throw new Error('no program link was seen');
  const noPictures = picturesProblem(raw.pictures, start, world);
  if (noPictures) throw new Error(noPictures);
  const end = world + WINDOW_AFTER_WORLD_MS;
  const doc = overlaps(d.gaps, -Infinity, end), tunnel = overlaps(d.gaps, start, end);
  const sum = (v: number[]): number => Math.round(v.reduce((s, x) => s + x, 0));
  const max = (v: number[]): number => Math.round(Math.max(0, ...v));
  const done = d.links.flatMap((l) => (l.done === null ? [] : [l.done]));
  const unfinished = d.links.length - done.length;
  return {
    n, build, programs: d.links.filter((l) => l.at < end).length, linksAfterWindow: d.links.filter((l) => l.at >= end).length, unfinishedLinks: unfinished,
    tunnelMs: Math.round(world - start), longestBlockDocMs: max(doc), blockedDocMs: sum(doc), longestBlockMs: max(tunnel), blockedMs: sum(tunnel),
    longestStopMs: Math.round(longestFreeze(distinctPictures(raw.pictures), start, world + 3000, world + 3000)),
    lastLinkVsWorldMs: unfinished ? null : Math.round(Math.max(...done) - world),
    pictures: distinctPictures(raw.pictures).filter((p) => p.t >= start && p.t < world + 3000).length, reloaded: raw.reloaded, preset: raw.preset,
  };
}

/** A build with no measured login that was not reloaded has nothing to compare. */
export function comparisonProblem(rows: readonly Row[]): string | null {
  const missing = (['B', 'A'] as const).filter((k) => !rows.some((r) => r.build === k && !r.reloaded));
  return missing.length ? `no usable login for build ${missing.join(' and ')}` : null;
}

const median = (v: number[]): number => { const s = [...v].sort((a, b) => a - b), m = s.length >> 1; return s.length % 2 ? s[m]! : (s[m - 1]! + s[m]!) / 2; };

/** The before/after table. Reloaded logins (loaded twice) are left out of the medians. A column with an unknown value in a build reads n/a. */
export function summary(rows: readonly Row[]): string[] {
  const used = rows.filter((r) => !r.reloaded);
  const out = ['metric | before median (min..max) | after median (min..max) | after - before | larger than the spread of equal logins'];
  for (const [key, name] of COLUMNS) {
    const of = (k: Build): Array<number | null> => used.filter((r) => r.build === k).map((r) => r[key]);
    const b = of('B'), a = of('A');
    if (!a.length || !b.length) continue;
    const known = (v: Array<number | null>): v is number[] => v.every((x) => x !== null);
    const cell = (v: Array<number | null>): string => (known(v) ? `${Math.round(median(v))} (${Math.round(Math.min(...v))}..${Math.round(Math.max(...v))})` : 'n/a');
    if (!known(a) || !known(b)) { out.push(`${name} | ${cell(b)} | ${cell(a)} | n/a | n/a`); continue; }
    const spread = Math.max(Math.max(...a) - Math.min(...a), Math.max(...b) - Math.min(...b));
    const d = median(a) - median(b);
    const verdict = a.length < 2 || b.length < 2 ? 'n/a (one login)' : `${Math.abs(d) > spread ? 'yes' : 'no'} (spread ${Math.round(spread)})`;
    out.push(`${name} | ${cell(b)} | ${cell(a)} | ${Math.round(d)} | ${verdict}`);
  }
  if (used.length !== rows.length) out.push(`${rows.length - used.length} reloaded login(s) left out of the medians`);
  return out;
}
