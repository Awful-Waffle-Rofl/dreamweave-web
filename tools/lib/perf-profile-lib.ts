/**
 * Perf-lab CPU-profile helpers (no medians, CIs or verdicts: those are tools/lib/perf-stats.ts).
 *  - captureProfile: a CDP sampling profile over its OWN window. Sampling perturbs timing, so a profile window is never the
 *    window a timing number is taken from (tools/lib/perf-frame-recorder.ts is uninstalled while one runs).
 *  - Symbolicator: maps a minified call frame back to its original `fn file:line` through the build's .map files (source-map-js).
 *  - selfMsPerFrame / inclusiveMsPerFrame: ms per frame by function key; profileDiff: per-function per-frame deltas, largest first.
 *
 * A function key is `<name> <file>:<line>`; with no map for a frame's script the key is the minified one
 * (`<functionName> <script basename>:<line>`), so symbolicated and raw keys never collide by accident.
 */
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { basename, join } from 'node:path';
import { SourceMapConsumer, type RawSourceMap } from 'source-map-js';
import type { Page } from 'playwright';

export interface ProfileCallFrame { functionName: string; url?: string; lineNumber?: number; columnNumber?: number }
export interface ProfileNode { id: number; callFrame: ProfileCallFrame; parent?: number; children?: number[] }
/** A CDP / DevTools CPU profile; timeDeltas are microseconds, timeDeltas[i] being the gap before sample i. */
export interface CpuProfile { nodes: ProfileNode[]; samples: number[]; timeDeltas: number[] }

/** One map token on a generated line. */
interface Mapping { gc: number; source: string; line: number; name: string | null }

/** How far past the reported column a named token is searched for, when the exact position carries no name. */
const NAME_SEARCH_COLS = 24;

/** Maps minified call frames to original `name file:line` keys. Build it from a dist dir (`fromDir`) or a url -> raw map lookup. */
export class Symbolicator {
  private readonly consumers = new Map<string, SourceMapConsumer | null>();
  private readonly lines = new Map<string, Map<number, Mapping[]>>();
  private readonly cache = new Map<string, string>();
  constructor(private readonly rawMapFor: (scriptUrl: string) => RawSourceMap | null) {}

  /** Every `*.map` under `dir` (recursively), looked up by the script's basename (`index-AbC.js` -> `index-AbC.js.map`). */
  static fromDir(dir: string): Symbolicator {
    const byBase = new Map<string, string>();
    const walk = (d: string): void => {
      for (const e of readdirSync(d)) {
        const p = join(d, e);
        if (statSync(p).isDirectory()) walk(p); else if (e.endsWith('.map')) byBase.set(e.slice(0, -4), p);
      }
    };
    walk(dir);
    return new Symbolicator((url) => {
      const p = byBase.get(basename(url.replace(/[?#].*$/, '')));
      return p ? (JSON.parse(readFileSync(p, 'utf8')) as RawSourceMap) : null;
    });
  }

  get hasMaps(): boolean { return [...this.consumers.values()].some((c) => c !== null); }

  private consumer(url: string): SourceMapConsumer | null {
    if (this.consumers.has(url)) return this.consumers.get(url)!;
    let c: SourceMapConsumer | null = null;
    try { const raw = this.rawMapFor(url); c = raw ? new SourceMapConsumer(raw) : null; } catch { c = null; }
    this.consumers.set(url, c);
    return c;
  }

  private tokens(url: string, c: SourceMapConsumer): Map<number, Mapping[]> {
    let m = this.lines.get(url);
    if (!m) {
      m = new Map();
      c.eachMapping((e) => {
        if (e.source === null || e.originalLine === null) return;
        const arr = m!.get(e.generatedLine) ?? []; arr.push({ gc: e.generatedColumn, source: e.source, line: e.originalLine, name: e.name ?? null }); m!.set(e.generatedLine, arr);
      });
      for (const arr of m.values()) arr.sort((x, y) => x.gc - y.gc);
      this.lines.set(url, m);
    }
    return m;
  }

  /** The function key for a call frame: original `name file:line` when a map covers it, else the minified `name script:line`. */
  key(f: ProfileCallFrame): string {
    const url = f.url ?? '';
    const ck = `${url}|${f.lineNumber ?? ''}|${f.columnNumber ?? ''}|${f.functionName}`;
    const hit = this.cache.get(ck); if (hit !== undefined) return hit;
    const k = this.compute(f, url);
    this.cache.set(ck, k);
    return k;
  }

  private compute(f: ProfileCallFrame, url: string): string {
    const min = f.functionName || '(anon)';
    if (!url) return min;
    const c = f.lineNumber === undefined ? null : this.consumer(url);
    if (c && f.lineNumber !== undefined) {
      const line = f.lineNumber + 1, col = f.columnNumber ?? 0;
      // V8 reports the function's start, which may sit on `function` / `async` rather than on its name token, and the nearest token BEFORE
      // it belongs to another function: so look at the tokens from the reported column forward first (a named one for a named function),
      // and only then fall back to the preceding token.
      const toks = this.tokens(url, c).get(line) ?? [];
      const ahead = toks.filter((t) => t.gc >= col && t.gc <= col + NAME_SEARCH_COLS);
      const pick = ahead.find((t) => t.gc === col && (t.name || !f.functionName)) ?? (f.functionName ? ahead.find((t) => t.name) : undefined) ?? ahead[0];
      const pos = pick ? { source: pick.source, line: pick.line, name: pick.name } : c.originalPositionFor({ line, column: col });
      if (pos.source && pos.line !== null) {
        const file = pos.source.replace(/^(\.\.\/)+/, '').replace(/^.*?(?=(?:packages|node_modules)\/)/, '');
        return `${pos.name || min} ${file}:${pos.line}`;
      }
    }
    return `${min} ${basename(url.replace(/[?#].*$/, ''))}:${(f.lineNumber ?? 0) + 1}`;
  }
}

export interface PerFrameOptions { symbolicator?: Symbolicator; includeIdle?: boolean }

/** ms of one sample: the gap BEFORE the next sample (timeDeltas[i + 1]); the last sample falls back to its own gap. */
function sampleMs(p: CpuProfile, i: number): number {
  return (p.timeDeltas[i + 1] ?? p.timeDeltas[i] ?? 0) / 1000;
}

/** Self ms per frame by function key. `frames` is the number of frames the profile window covered. */
export function selfMsPerFrame(profile: CpuProfile, frames: number, opts: PerFrameOptions = {}): Map<string, number> {
  const byId = new Map<number, ProfileNode>(); for (const n of profile.nodes) byId.set(n.id, n);
  const key = (n: ProfileNode): string => opts.symbolicator ? opts.symbolicator.key(n.callFrame) : `${n.callFrame.functionName || '(anon)'} ${basename((n.callFrame.url ?? '').replace(/[?#].*$/, ''))}:${(n.callFrame.lineNumber ?? 0) + 1}`;
  const out = new Map<string, number>();
  const per = Math.max(1, frames);
  for (let i = 0; i < profile.samples.length; i++) {
    const n = byId.get(profile.samples[i]); if (!n) continue;
    if (!opts.includeIdle && n.callFrame.functionName === '(idle)') continue;
    const k = key(n);
    out.set(k, (out.get(k) ?? 0) + sampleMs(profile, i) / per);
  }
  return out;
}

/** Inclusive ms per frame by function key (a function counts once per sample however often it recurs in the stack). */
export function inclusiveMsPerFrame(profile: CpuProfile, frames: number, opts: PerFrameOptions = {}): Map<string, number> {
  const parent = new Map<number, number | undefined>(); const byId = new Map<number, ProfileNode>();
  for (const n of profile.nodes) { byId.set(n.id, n); for (const c of n.children ?? []) parent.set(c, n.id); }
  for (const n of profile.nodes) if (n.parent !== undefined) parent.set(n.id, n.parent);
  const keyOf = new Map<number, string>();
  const key = (n: ProfileNode): string => { let k = keyOf.get(n.id); if (k === undefined) { k = opts.symbolicator ? opts.symbolicator.key(n.callFrame) : `${n.callFrame.functionName || '(anon)'} ${basename((n.callFrame.url ?? '').replace(/[?#].*$/, ''))}:${(n.callFrame.lineNumber ?? 0) + 1}`; keyOf.set(n.id, k); } return k; };
  // Self ms per node first, then walk each node's stack once.
  const selfByNode = new Map<number, number>();
  for (let i = 0; i < profile.samples.length; i++) selfByNode.set(profile.samples[i], (selfByNode.get(profile.samples[i]) ?? 0) + sampleMs(profile, i));
  const out = new Map<string, number>(); const per = Math.max(1, frames);
  for (const [id, ms] of selfByNode) {
    const leaf = byId.get(id); if (!leaf) continue;
    if (!opts.includeIdle && leaf.callFrame.functionName === '(idle)') continue;
    const seen = new Set<string>();
    for (let cur: number | undefined = id; cur !== undefined; cur = parent.get(cur)) {
      const n = byId.get(cur); if (!n) break;
      const nm = n.callFrame.functionName; if (nm === '(root)') continue;
      const k = key(n); if (seen.has(k)) continue; seen.add(k);
      out.set(k, (out.get(k) ?? 0) + ms / per);
    }
  }
  return out;
}

export interface ProfileDiffRow {
  key: string;
  /** Mean over the profiles of each side (a side's missing function counts 0): a plain average, not a statistic. */
  a: number; b: number; delta: number;
  /** The per-profile values, so perf-stats can do the statistics. */
  aVals: number[]; bVals: number[];
  /** |delta| > the A/A floor handed in (0 when none): informational, the verdict is perf-stats'. */
  aboveFloor: boolean;
}

/** Per-function per-frame deltas (b - a), largest |delta| first. `aaFloorMs` is an input from perf-stats' noiseFloor, never computed here. */
export function profileDiff(a: Array<Map<string, number>>, b: Array<Map<string, number>>, aaFloorMs = 0): ProfileDiffRow[] {
  const keys = new Set<string>(); for (const m of [...a, ...b]) for (const k of m.keys()) keys.add(k);
  const mean = (v: number[]): number => v.length ? v.reduce((x, y) => x + y, 0) / v.length : 0;
  const rows: ProfileDiffRow[] = [];
  for (const key of keys) {
    const aVals = a.map((m) => m.get(key) ?? 0), bVals = b.map((m) => m.get(key) ?? 0);
    const ma = mean(aVals), mb = mean(bVals), delta = mb - ma;
    rows.push({ key, a: ma, b: mb, delta, aVals, bVals, aboveFloor: Math.abs(delta) > aaFloorMs });
  }
  return rows.sort((x, y) => Math.abs(y.delta) - Math.abs(x.delta));
}

export interface CapturedProfile { profile: CpuProfile; frames: number; wallMs: number; throttle: number }

/**
 * Capture a CDP CPU profile for `ms` of wall time, with the page's rAF frames counted over the same window. Run it in its own window,
 * never inside a timing window. `throttle` > 1 sets CPU throttling for the window and restores 1 after.
 */
export async function captureProfile(page: Page, opts: { ms: number; intervalUs?: number; throttle?: number }): Promise<CapturedProfile> {
  const cdp = await page.context().newCDPSession(page);
  const throttle = opts.throttle ?? 1;
  try {
    await cdp.send('Profiler.enable');
    await cdp.send('Profiler.setSamplingInterval', { interval: opts.intervalUs ?? 200 });
    if (throttle > 1) await cdp.send('Emulation.setCPUThrottlingRate', { rate: throttle });
    await page.evaluate(`(() => { window.__profFrames = 0; window.__profStop = false; const t = () => { if (window.__profStop) return; window.__profFrames++; requestAnimationFrame(t); }; requestAnimationFrame(t); })()`);
    const t0 = Date.now();
    await cdp.send('Profiler.start');
    await page.waitForTimeout(opts.ms);
    const { profile } = await cdp.send('Profiler.stop') as { profile: CpuProfile };
    const wallMs = Date.now() - t0;
    const frames = await page.evaluate('(() => { window.__profStop = true; return window.__profFrames; })()') as number;
    return { profile, frames, wallMs, throttle };
  } finally {
    if (throttle > 1) await cdp.send('Emulation.setCPUThrottlingRate', { rate: 1 }).catch(() => undefined);
    await cdp.send('Profiler.disable').catch(() => undefined);
    await cdp.detach().catch(() => undefined);
  }
}
