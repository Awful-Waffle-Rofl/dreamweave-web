/**
 * The run's own resource log: every 60 s, the total PSS (proportional set size: shared pages counted once across the tree) and CPU of the run's process
 * tree, appended to `<run folder>/samples.jsonl`. The method is kit/sample.py's (the 2026-12-12 memory probe): walk /proc, take the descendants of one root
 * pid, read each one's `smaps_rollup` for PSS and `stat` for utime+stime, group by role. CPU is a rate between two samples over the processes present in both
 * (a process that exited between them has no delta).
 *
 * Linux only (/proc). Elsewhere, or when /proc cannot be read, the sampler records nothing and says so once. A browser attached over CDP (`--attach`) is not a
 * child of the run, so its tabs are not counted: the daemons and the runner still are.
 *
 * Everything that reads /proc goes through `ProcFs`, so tests drive it with a fake tree.
 */
import { appendFileSync, mkdirSync, readFileSync, readdirSync } from 'node:fs';
import { dirname } from 'node:path';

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
  if (/chrom(e|ium)|headless_shell|headless-shell/i.test(c) && c.includes('--remote-debugging')) return 'browser';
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

/** One look at the tree under `root`: a reading per live descendant that exposes smaps_rollup. */
export function readTree(root: number, fs: ProcFs = realProcFs): Reading[] {
  const ppids = new Map<number, number>();
  const ticks = new Map<number, number>();
  for (const pid of fs.pids()) {
    const t = fs.read(pid, 'stat');
    const st = t === null ? null : parseStat(t);
    if (st) { ppids.set(pid, st.ppid); ticks.set(pid, st.ticks); }
  }
  const out: Reading[] = [];
  for (const pid of descendantsOf(root, ppids)) {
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

export interface Sampler { stop(): Promise<void>; samples(): readonly Sample[] }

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

/** Start sampling now and every `everyMs` (default 60 s); the first sample is written at once. `stop()` takes one last sample and ends the timer. */
export function startSampler(o: SamplerOptions): Sampler {
  const fs = o.fs ?? realProcFs;
  const now = o.now ?? Date.now;
  const root = o.root ?? process.pid;
  const log = o.log ?? ((l: string) => console.log(l));
  const append = o.append ?? ((line: string) => { mkdirSync(dirname(o.file), { recursive: true }); appendFileSync(o.file, line + '\n'); });
  const all: Sample[] = [];
  if (fs.pids().length === 0) { log('[run] resource log: /proc is not readable here, so samples.jsonl is not written'); return { stop: async () => undefined, samples: () => all }; }
  const t0 = now();
  let prev: Reading[] | null = null;
  let prevAt = t0;
  const take = (): void => {
    try {
      const at = now();
      const cur = readTree(root, fs);
      const mem = fs.meminfo();
      const s = buildSample(cur, prev, (at - prevAt) / 1000, { t: new Date(at).toISOString(), elapsedS: (at - t0) / 1000, memAvailableMb: mem === null ? null : parseMeminfo(mem).availableMb, loadavg: fs.loadavg() });
      prev = cur;
      prevAt = at;
      all.push(s);
      append(JSON.stringify(s));
    } catch (e) { log(`[run] resource log: a sample failed: ${(e as Error).message}`); }
  };
  take();
  const timer = setInterval(take, o.everyMs ?? 60_000);
  timer.unref();
  return { stop: async () => { clearInterval(timer); take(); }, samples: () => all };
}
