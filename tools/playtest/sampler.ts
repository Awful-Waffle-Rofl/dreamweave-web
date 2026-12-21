/**
 * The run's own resource log: every 60 s, the total PSS (proportional set size: shared pages counted once across the tree) and CPU of the run's process
 * tree, appended to `<run folder>/samples.jsonl`. The method is kit/sample.py's (the 2026-12-12 memory probe): walk /proc, take the descendants of one root
 * pid, read each one's `smaps_rollup` for PSS and `stat` for utime+stime, group by role. CPU is a rate between two samples over the processes present in both
 * (a process that exited between them has no delta).
 *
 * Linux only (/proc). Elsewhere, or when /proc cannot be read, the sampler records nothing and says so once. A browser attached over CDP (`--attach`) is not a
 * child of the run, and under the sim queue it is a Windows process /proc cannot see, so the run hands the sampler a browser probe (browser-sampler.ts) once
 * its tabs are open: every sample then also carries a `browser` block read over DevTools (CPU per process type and per session tab, Windows memory), and a
 * browser that IS a Linux process has its tree walked here as an extra root, so its PSS is in the totals.
 *
 * Everything that reads /proc goes through `ProcFs`, so tests drive it with a fake tree.
 */
import { appendFileSync, mkdirSync, readFileSync, readdirSync } from 'node:fs';
import { dirname } from 'node:path';
import type { BrowserProbe, BrowserReading, BrowserSample } from './browser-sampler.ts';
import { buildBrowserSample, createBrowserProbe, realWinMemReader, type BrowserLike, type WinMemReader } from './browser-sampler.ts';

/** Kernel clock ticks per second (`getconf CLK_TCK`): 100 on every Linux kernel this runs on. */
export const CLK_TCK = 100;

export interface ProcFs {
  /** Numeric pids under /proc. */
  pids(): number[];
  /** A /proc/<pid>/<file> as text, or null when it is gone or unreadable. */
  read(pid: number, file: 'stat' | 'smaps_rollup' | 'cmdline'): string | null;
  /** /proc/meminfo as text, or null. */
  meminfo(): string | null;
  loadavg(): string | null;
}

export const realProcFs: ProcFs = {
  pids: () => { try { return readdirSync('/proc').filter((d) => /^\d+$/.test(d)).map(Number); } catch { return []; } },
  read: (pid, file) => { try { return readFileSync(`/proc/${pid}/${file}`, file === 'cmdline' ? 'latin1' : 'utf8'); } catch { return null; } },
  meminfo: () => { try { return readFileSync('/proc/meminfo', 'utf8'); } catch { return null; } },
  loadavg: () => { try { return readFileSync('/proc/loadavg', 'utf8').trim(); } catch { return null; } },
};

/** `{ ppid, ticks }` from /proc/<pid>/stat text (the comm field may contain spaces and parentheses, so it is cut at the LAST `)`), or null. */
export function parseStat(text: string): { ppid: number; ticks: number } | null {
  const i = text.lastIndexOf(')');
  if (i < 0) return null;
  const f = text.slice(i + 1).trim().split(/\s+/);
  // After the comm: state(0) ppid(1) ... utime(11) stime(12)
  const ppid = Number(f[1]);
  const utime = Number(f[11]);
  const stime = Number(f[12]);
  return Number.isFinite(ppid) && Number.isFinite(utime) && Number.isFinite(stime) ? { ppid, ticks: utime + stime } : null;
}

/** `{ pssKb, rssKb }` from a smaps_rollup text, or null when it has no Pss line. */
export function parseSmapsRollup(text: string): { pssKb: number; rssKb: number } | null {
  let pss: number | null = null;
  let rss = 0;
  for (const line of text.split('\n')) {
    const m = /^(Pss|Rss):\s+(\d+) kB/.exec(line);
    if (!m) continue;
    if (m[1] === 'Pss') pss = Number(m[2]); else rss = Number(m[2]);
  }
  return pss === null ? null : { pssKb: pss, rssKb: rss };
}

/** MemAvailable and MemTotal in MB from /proc/meminfo text. */
export function parseMeminfo(text: string): { availableMb: number | null; totalMb: number | null } {
  const kb = (key: string): number | null => { const m = new RegExp(`^${key}:\\s+(\\d+) kB`, 'm').exec(text); return m ? Math.round(Number(m[1]) / 1024) : null; };
  return { availableMb: kb('MemAvailable'), totalMb: kb('MemTotal') };
}

/** A process's role for the per-role totals (the names sample.py uses where they exist). */
export function roleOf(cmdline: string): string {
  const c = cmdline.replace(/\0/g, ' ');
  if (c.includes('--type=renderer')) return 'renderer';
  if (c.includes('--type=gpu-process')) return 'gpu';
  if (c.includes('--type=zygote')) return 'zygote';
  if (c.includes('--type=utility')) return 'utility';
  if (c.includes('--type=')) return /--type=(\S+)/.exec(c)![1];
  if (/chrom(e|ium)|headless_shell|headless-shell|msedge|microsoft-edge/i.test(c) && c.includes('--remote-debugging')) return 'browser';
  if (/daemon\.ts/.test(c)) return 'daemon';
  if (/vite/.test(c)) return 'vite';
  if (/run-guides/.test(c)) return 'runner';
  if (/npm exec|npx/.test(c)) return 'wrapper';
  return 'other';
}

/** pid -> ppid for every readable process, then every descendant of `root` (the root itself included). */
export function descendantsOf(root: number, ppids: ReadonlyMap<number, number>): Set<number> {
  const kids = new Map<number, number[]>();
  for (const [pid, ppid] of ppids) (kids.get(ppid) ?? kids.set(ppid, []).get(ppid)!).push(pid);
  const out = new Set<number>([root]);
  const stack = [root];
  while (stack.length > 0) for (const c of kids.get(stack.pop()!) ?? []) if (!out.has(c)) { out.add(c); stack.push(c); }
  return out;
}

export interface Reading { pid: number; role: string; pssKb: number; rssKb: number; ticks: number }

/** One look at the trees under `root` (and under any extra roots, such as a browser the run attached to): a reading per live descendant that exposes smaps_rollup. */
export function readTree(root: number, fs: ProcFs = realProcFs, extraRoots: readonly number[] = []): Reading[] {
  const ppids = new Map<number, number>();
  const ticks = new Map<number, number>();
  for (const pid of fs.pids()) {
    const t = fs.read(pid, 'stat');
    const st = t === null ? null : parseStat(t);
    if (st) { ppids.set(pid, st.ppid); ticks.set(pid, st.ticks); }
  }
  const out: Reading[] = [];
  const wanted = new Set<number>();
  for (const r of [root, ...extraRoots]) if (r === root || ppids.has(r)) for (const pid of descendantsOf(r, ppids)) wanted.add(pid);
  for (const pid of wanted) {
    const sm = fs.read(pid, 'smaps_rollup');
    const mem = sm === null ? null : parseSmapsRollup(sm);
    if (!mem) continue;
    out.push({ pid, role: roleOf(fs.read(pid, 'cmdline') ?? ''), pssKb: mem.pssKb, rssKb: mem.rssKb, ticks: ticks.get(pid) ?? 0 });
  }
  return out;
}

export interface RoleTotal { n: number; pssMb: number; cpuCores: number }

export interface Sample {
  /** ISO time of the reading. */
  t: string;
  /** Seconds since the sampler started. */
  elapsedS: number;
  procs: number;
  pssMb: number;
  rssMb: number;
  /** Cores busy between the previous sample and this one, over the processes present in both; null for the first sample. */
  cpuCores: number | null;
  memAvailableMb: number | null;
  loadavg: string | null;
  roles: Record<string, RoleTotal>;
  /** The browser as DevTools reports it (see browser-sampler.ts); absent when no probe is attached or the browser did not answer this time. */
  browser?: BrowserSample;
}

const round1 = (n: number): number => Math.round(n * 10) / 10;

/** The sample for `cur`, with the CPU rate against `prev` (taken `dtS` seconds earlier). Pure. */
export function buildSample(cur: readonly Reading[], prev: readonly Reading[] | null, dtS: number, meta: { t: string; elapsedS: number; memAvailableMb: number | null; loadavg: string | null }): Sample {
  const before = new Map((prev ?? []).map((r) => [r.pid, r.ticks]));
  const roles: Record<string, RoleTotal> = {};
  let cpuTicks = 0;
  let pss = 0;
  let rss = 0;
  for (const r of cur) {
    const was = before.get(r.pid);
    const dTicks = was === undefined ? 0 : Math.max(0, r.ticks - was);
    cpuTicks += dTicks;
    pss += r.pssKb;
    rss += r.rssKb;
    const g = roles[r.role] ?? (roles[r.role] = { n: 0, pssMb: 0, cpuCores: 0 });
    g.n++;
    g.pssMb += r.pssKb / 1024;
    g.cpuCores += dtS > 0 ? dTicks / CLK_TCK / dtS : 0;
  }
  for (const g of Object.values(roles)) { g.pssMb = round1(g.pssMb); g.cpuCores = Math.round(g.cpuCores * 100) / 100; }
  return {
    t: meta.t, elapsedS: round1(meta.elapsedS), procs: cur.length, pssMb: round1(pss / 1024), rssMb: round1(rss / 1024),
    cpuCores: prev === null || dtS <= 0 ? null : Math.round((cpuTicks / CLK_TCK / dtS) * 100) / 100,
    memAvailableMb: meta.memAvailableMb, loadavg: meta.loadavg, roles,
  };
}

export interface Sampler {
  /** Take the last sample and end the timer; waits on the browser at most `capMs` (default STOP_CAP_MS) in all. */
  stop(capMs?: number): Promise<void>;
  samples(): readonly Sample[];
  /** Hand over the browser probe once the run's tabs are open (null: nothing to add). From the next sample on, the line carries a `browser` block. */
  attachBrowser(probe: BrowserProbe | null): void;
}

export interface SamplerOptions {
  /** The file samples.jsonl is appended to. */
  file: string;
  root?: number;
  everyMs?: number;
  fs?: ProcFs;
  /** Appends one line; defaults to the real file (created with its folder). */
  append?: (line: string) => void;
  now?: () => number;
  log?: (line: string) => void;
}

/** The longest `stop()` waits on the browser, ms. */
export const STOP_CAP_MS = 10_000;
/** The same wait on the SIGINT/SIGTERM path: the queue's TERM-to-KILL grace is short, and the session closers still have to run inside it. */
export const SIGNAL_STOP_CAP_MS = 2_000;

/**
 * The end-of-run cleanup, in order: the sampler first (its last line reads the browser, which is gone once the sessions close), then each closer (every
 * session's daemon and tab, then the shared browser and server). `stopCapMs` bounds the whole sampler stop, so a browser that never answers delays the
 * closers by at most that long.
 */
export async function runCleanup(sampler: Pick<Sampler, 'stop'> | null, closers: ReadonlyArray<() => Promise<void>>, stopCapMs: number): Promise<void> {
  await sampler?.stop(stopCapMs);
  for (const close of closers) await close();
}

/** Resolves when `p` does, or after `ms`, whichever is first. Never rejects. */
function capped(p: Promise<unknown>, ms: number): Promise<void> {
  let t: ReturnType<typeof setTimeout>;
  return Promise.race([p.then(() => undefined, () => undefined), new Promise<void>((r) => { t = setTimeout(r, ms); t.unref?.(); })]).finally(() => clearTimeout(t));
}

/** Start sampling now and every `everyMs` (default 60 s); the first sample is written at once. `stop()` takes one last sample and ends the timer. */
export function startSampler(o: SamplerOptions): Sampler {
  const fs = o.fs ?? realProcFs;
  const now = o.now ?? Date.now;
  const root = o.root ?? process.pid;
  const log = o.log ?? ((l: string) => console.log(l));
  const append = o.append ?? ((line: string) => { mkdirSync(dirname(o.file), { recursive: true }); appendFileSync(o.file, line + '\n'); });
  const all: Sample[] = [];
  const none: Sampler = { stop: async () => undefined, samples: () => all, attachBrowser: () => undefined };
  if (fs.pids().length === 0) { log('[run] resource log: /proc is not readable here, so samples.jsonl is not written'); return none; }
  const t0 = now();
  let prev: Reading[] | null = null;
  let prevAt = t0;
  let probe: BrowserProbe | null = null;
  let prevBrowser: BrowserReading | null = null;
  let prevBrowserAt = t0;
  let inFlight: Promise<void> | null = null;
  // The /proc half is read at once, so the instant of the reading is the tick's; the browser is asked next and may take a moment. A tick that arrives while
  // the previous one is still waiting on the browser is skipped, so a hung browser cannot pile up reads.
  const take = (): Promise<void> => {
    if (inFlight !== null) return inFlight;
    let work: Promise<void>;
    try {
      const at = now();
      const cur = readTree(root, fs, probe?.localRoots() ?? []);
      const mem = fs.meminfo();
      const s = buildSample(cur, prev, (at - prevAt) / 1000, { t: new Date(at).toISOString(), elapsedS: (at - t0) / 1000, memAvailableMb: mem === null ? null : parseMeminfo(mem).availableMb, loadavg: fs.loadavg() });
      prev = cur;
      prevAt = at;
      const p = probe;
      const emit = (): void => { all.push(s); append(JSON.stringify(s)); };
      if (p === null) { try { emit(); } catch (e) { log(`[run] resource log: a sample failed: ${(e as Error).message}`); } return Promise.resolve(); }
      work = p.read().then((b) => {
        if (b !== null) { s.browser = buildBrowserSample(b, prevBrowser, (at - prevBrowserAt) / 1000); prevBrowser = b; prevBrowserAt = at; }
      }, () => undefined).then(emit).catch((e: Error) => log(`[run] resource log: a sample failed: ${e.message}`));
    } catch (e) { log(`[run] resource log: a sample failed: ${(e as Error).message}`); return Promise.resolve(); }
    inFlight = work.finally(() => { inFlight = null; });
    return inFlight;
  };
  void take();
  const timer = setInterval(() => { void take(); }, o.everyMs ?? 60_000);
  timer.unref();
  return {
    // A browser that hangs must not hold the exit: the wait for the last reading and the probe's close share one cap.
    stop: async (capMs = STOP_CAP_MS) => {
      clearInterval(timer);
      await capped((async () => { await inFlight; await take(); if (probe !== null) await probe.close().catch(() => undefined); })(), capMs);
    },
    samples: () => all,
    attachBrowser: (p) => { probe = p; },
  };
}

export interface BrowserSamplingOptions {
  /** One entry per session: its number and its Playwright page. */
  tabs: ReadonlyArray<{ session: number; page: unknown }>;
  /** The DevTools URL the run attached to (the debug port identifies a browser that is a Linux process); undefined when the run launched its own browser. */
  attach?: string | undefined;
  fs?: ProcFs;
  winMem?: WinMemReader | null;
  log?: (line: string) => void;
}

/** Give `sampler` the browser the run's tabs live in. Never throws: a browser that cannot be asked leaves samples.jsonl as it was, with one line saying so. */
export async function attachBrowserSampling(sampler: Sampler, o: BrowserSamplingOptions): Promise<void> {
  const log = o.log ?? ((l: string) => console.log(l));
  try {
    const first = o.tabs[0]?.page as { context(): { browser(): BrowserLike | null } } | undefined;
    const browser = first?.context().browser() ?? null;
    if (!browser || typeof browser.newBrowserCDPSession !== 'function') { log('[run] resource log: the run has no browser connection to sample; samples.jsonl has no browser block'); return; }
    sampler.attachBrowser(await createBrowserProbe({ browser, tabs: o.tabs, attach: o.attach ?? null, fs: o.fs ?? realProcFs, winMem: o.winMem === undefined ? realWinMemReader : o.winMem, log }));
  } catch (e) { log(`[run] resource log: the browser could not be sampled (${(e as Error).message})`); }
}
