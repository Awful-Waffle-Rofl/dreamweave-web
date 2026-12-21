/**
 * The browser half of the run's resource log (`samples.jsonl`, field `browser`).
 *
 * Why it exists: sampler.ts walks /proc for the descendants of the runner, and a browser the run ATTACHES to (`--attach`, which is what the sim queue hands
 * a live job as AC_ATTACH) is not a descendant. On the sim machines it is also not a Linux process at all: the runner is in WSL and the browser is a Windows
 * msedge.exe, which /proc cannot see. So the browser is asked of the browser itself, over the DevTools connection the run already holds:
 *
 *   - `SystemInfo.getProcessInfo` (browser target): every browser process with its type and its cumulative CPU time in seconds. Works wherever the
 *     browser runs. CPU per process type (browser, renderer, gpu, utility) and the total are rates between two samples, over the processes present in both.
 *   - `Performance.getMetrics` on each session's own tab: that tab's main-thread TaskDuration and ScriptDuration (cumulative seconds) and its JS heap.
 *     This is the per-session figure. Main thread only: the compositor, raster and GPU work a tab causes is in the process totals, not in its row.
 *   - Memory. CDP has none per process. When the browser pid is a Linux process the sampler can see (checked by the debug port on its command line, or
 *     `--remote-debugging-pipe` for a browser the run launched), that pid is handed to sampler.ts as an extra root, so its tree is in the /proc totals with
 *     PSS like any other. When it is not (the Windows browser), `Get-Process` through WSL interop gives each process's working set and private bytes. A
 *     working set counts pages shared between processes once per process, so the working-set total over-states the footprint; the private total does not
 *     share pages but leaves out the shared ones entirely. Neither is PSS, and they are named differently so nobody sums them with it.
 *
 * CPU is counted over the processes present in both readings, so a process born or gone inside an interval (a renderer a navigation spawned, a GPU
 * process restart) contributes nothing for that interval: the rate can under-state, never over-state. The first reading has no rate (null).
 *
 * What is NOT possible: joining a renderer process to a tab. CDP gives no process id on a target, and Chromium may serve several same-site tabs from one
 * renderer. So the per-process rows are browser-wide (all tabs, the GPU process separately), and only the per-tab main-thread CPU and JS heap are per session.
 *
 * Everything that touches the browser or the OS goes through the small interfaces below, so tests drive it with fakes.
 */
import { execFile } from 'node:child_process';
import type { ProcFs } from './sampler.ts';

/** The one method of a CDP session this module uses. Playwright's CDPSession has it. */
export interface CdpLike { send(method: string, params?: Record<string, unknown>): Promise<unknown> }
/** The bits of a Playwright Page this module needs: a tab-level CDP session. */
export interface TabPageLike { context(): { newCDPSession(page: unknown): Promise<CdpLike> } }
/** The bits of a Playwright Browser: a browser-level CDP session. */
export interface BrowserLike { newBrowserCDPSession(): Promise<CdpLike> }

export interface CdpProcess { type: string; id: number; cpuTime: number }
export interface TabReading { session: number; timestampS: number; taskS: number; scriptS: number; jsHeapUsedBytes: number; jsHeapTotalBytes: number }
export interface WinMem { workingSetBytes: number; privateBytes: number }

/** One look at the browser. `winMem` is null when the browser is local to /proc or the Windows read failed. */
export interface BrowserReading { procs: CdpProcess[]; tabs: TabReading[]; winMem: Map<number, WinMem> | null; local: boolean }

export interface BrowserRole { n: number; cpuCores: number | null; workingSetMb?: number; privateMb?: number }
export interface BrowserTab { session: number; taskCores: number | null; scriptCores: number | null; jsHeapUsedMb: number; jsHeapTotalMb: number }
export interface BrowserSample {
  /** 'local' = the browser pid is a Linux process, so its PSS is in the sample's own totals; 'remote' = it is not (a Windows browser). */
  visibility: 'local' | 'remote';
  procs: number;
  /** Cores busy between the previous sample and this one, over the browser processes present in both; null for the first sample. */
  cpuCores: number | null;
  roles: Record<string, BrowserRole>;
  /** Windows working set / private bytes summed over the browser processes, in MB; present only for a remote browser whose read worked. */
  workingSetMb?: number;
  privateMb?: number;
  tabs: BrowserTab[];
}

const round1 = (n: number): number => Math.round(n * 10) / 10;
const round2 = (n: number): number => Math.round(n * 100) / 100;
const MB = 1024 * 1024;

/** CDP names the GPU process `GPU`; the /proc roles say `gpu`. One vocabulary. */
export function browserRoleOf(type: string): string { return type === 'GPU' ? 'gpu' : (type || 'other').toLowerCase(); }

/** `SystemInfo.getProcessInfo`'s reply as a list; entries that are not { type, id, cpuTime } are dropped. */
export function parseProcessInfo(reply: unknown): CdpProcess[] {
  const list = (reply as { processInfo?: unknown } | null)?.processInfo;
  if (!Array.isArray(list)) return [];
  const out: CdpProcess[] = [];
  for (const p of list as Array<Partial<CdpProcess>>) {
    if (p && typeof p.id === 'number' && Number.isInteger(p.id) && typeof p.cpuTime === 'number' && Number.isFinite(p.cpuTime)) out.push({ type: String(p.type ?? 'other'), id: p.id, cpuTime: p.cpuTime });
  }
  return out;
}

/** A tab's Performance.getMetrics reply as a reading, or null when the numbers we need are missing. */
export function parseTabMetrics(session: number, reply: unknown): TabReading | null {
  const list = (reply as { metrics?: unknown } | null)?.metrics;
  if (!Array.isArray(list)) return null;
  const get = (name: string): number | null => { const m = (list as Array<{ name?: string; value?: number }>).find((x) => x?.name === name); return typeof m?.value === 'number' && Number.isFinite(m.value) ? m.value : null; };
  const ts = get('Timestamp'); const task = get('TaskDuration');
  if (ts === null || task === null) return null;
  return { session, timestampS: ts, taskS: task, scriptS: get('ScriptDuration') ?? 0, jsHeapUsedBytes: get('JSHeapUsedSize') ?? 0, jsHeapTotalBytes: get('JSHeapTotalSize') ?? 0 };
}

/** The sample for `cur` against `prev` (`dtS` seconds earlier). Pure. */
export function buildBrowserSample(cur: BrowserReading, prev: BrowserReading | null, dtS: number): BrowserSample {
  const before = new Map((prev?.procs ?? []).map((p) => [p.id, p.cpuTime]));
  const haveRate = prev !== null && dtS > 0;
  const roles: Record<string, BrowserRole> = {};
  let cpuS = 0;
  let ws = 0;
  let priv = 0;
  let haveMem = false;
  for (const p of cur.procs) {
    const was = before.get(p.id);
    const d = was === undefined ? 0 : Math.max(0, p.cpuTime - was);
    cpuS += d;
    const g = roles[browserRoleOf(p.type)] ?? (roles[browserRoleOf(p.type)] = { n: 0, cpuCores: haveRate ? 0 : null });
    g.n++;
    if (haveRate) g.cpuCores = (g.cpuCores ?? 0) + d / dtS;
    const m = cur.winMem?.get(p.id);
    if (m) {
      haveMem = true; ws += m.workingSetBytes; priv += m.privateBytes;
      g.workingSetMb = (g.workingSetMb ?? 0) + m.workingSetBytes / MB; g.privateMb = (g.privateMb ?? 0) + m.privateBytes / MB;
    }
  }
  for (const g of Object.values(roles)) {
    if (g.cpuCores !== null) g.cpuCores = round2(g.cpuCores);
    if (g.workingSetMb !== undefined) g.workingSetMb = round1(g.workingSetMb);
    if (g.privateMb !== undefined) g.privateMb = round1(g.privateMb);
  }
  const prevTabs = new Map((prev?.tabs ?? []).map((t) => [t.session, t]));
  const tabs: BrowserTab[] = cur.tabs.map((t) => {
    const p = prevTabs.get(t.session);
    const wall = p ? t.timestampS - p.timestampS : 0;
    const rate = (a: number, b: number): number | null => (p && wall > 0 ? round2(Math.max(0, a - b) / wall) : null);
    return { session: t.session, taskCores: p ? rate(t.taskS, p.taskS) : null, scriptCores: p ? rate(t.scriptS, p.scriptS) : null, jsHeapUsedMb: round1(t.jsHeapUsedBytes / MB), jsHeapTotalMb: round1(t.jsHeapTotalBytes / MB) };
  });
  return {
    visibility: cur.local ? 'local' : 'remote',
    procs: cur.procs.length,
    cpuCores: prev === null || dtS <= 0 ? null : round2(cpuS / dtS),
    roles,
    ...(haveMem ? { workingSetMb: round1(ws / MB), privateMb: round1(priv / MB) } : {}),
    tabs,
  };
}

/**
 * Is `pid` a Linux process that IS this browser? The kernel's pid namespace and Windows' are unrelated, so a bare /proc/<pid> proves nothing.
 * A run that attached by URL is matched by the debug port on the command line, and by nothing else: `--remote-debugging-pipe` is on every
 * Playwright-launched browser, including another job's, so for an attached run it would match a stranger. Only a run that launched its own browser
 * (`launchedByRun`: no attach URL) accepts the pipe form.
 */
export function isLocalBrowser(pid: number, port: number | null, fs: ProcFs, launchedByRun = false): boolean {
  const c = fs.read(pid, 'cmdline');
  if (c === null || c === '') return false;
  const s = c.replace(/\0/g, ' ');
  if (launchedByRun) return s.includes('--remote-debugging-pipe');
  return port !== null && new RegExp(`--remote-debugging-port=${port}(\\s|$)`).test(s);
}

/** The debug port in an attach URL (`http://127.0.0.1:9400`), or null. */
export function portOfAttach(attach: string | undefined | null): number | null {
  if (!attach) return null;
  try { const p = Number(new URL(attach).port); return Number.isInteger(p) && p > 0 ? p : null; } catch { return null; }
}

/** Reads Windows working set and private bytes for these pids (integers only: they go into a command line). */
export type WinMemReader = (pids: readonly number[]) => Promise<Map<number, WinMem>>;

const PS_CANDIDATES = ['powershell.exe', '/mnt/c/Windows/System32/WindowsPowerShell/v1.0/powershell.exe'];
/** The whole Windows read, ceiling in ms. The child is killed a second earlier, so the child's own timeout is the normal way out and this is the backstop. */
export const WIN_MEM_TIMEOUT_MS = 15_000;
/** Browser process names the Windows read accepts. A row for any other name is a pid that is not this browser (a wrong namespace or a reused pid). */
const BROWSER_PROCESS_NAME = /^(msedge|chrome|chromium|msedgewebview2|headless_shell)$/i;

/** The PowerShell text for these pids (integers only: they go into a command line). One `pid,workingSet,private,name` row per live process. */
export function winMemScript(pids: readonly number[]): string {
  const ids = pids.filter((p) => Number.isInteger(p) && p > 0);
  return `Get-Process -Id ${ids.join(',')} -ErrorAction SilentlyContinue | ForEach-Object { '{0},{1},{2},{3}' -f $_.Id,$_.WorkingSet64,$_.PrivateMemorySize64,$_.ProcessName }`;
}

export type ExecFileLike = (file: string, args: string[], opts: { timeout: number; windowsHide: boolean }, cb: (e: (Error & { code?: string | number }) | null, stdout: string) => void) => unknown;

/**
 * `Get-Process` through WSL interop. Rejects when PowerShell cannot be run or times out; the caller treats that as "no memory this sample". The next
 * PowerShell path is tried only when the first does not exist (ENOENT): after a timeout a second spawn would outlive the caller's ceiling.
 */
export function makeWinMemReader(exec: ExecFileLike = execFile as unknown as ExecFileLike): WinMemReader {
  return async (pids) => {
    const ids = pids.filter((p) => Number.isInteger(p) && p > 0);
    if (ids.length === 0) return new Map();
    const script = winMemScript(ids);
    let lastErr: Error = new Error('powershell.exe not found');
    for (const exe of PS_CANDIDATES) {
      try {
        const out = await new Promise<string>((res, rej) => {
          exec(exe, ['-NoProfile', '-NonInteractive', '-Command', script], { timeout: WIN_MEM_TIMEOUT_MS - 1000, windowsHide: true }, (e, stdout) => (e ? rej(e) : res(String(stdout))));
        });
        return parseWinMem(out);
      } catch (e) {
        lastErr = e as Error;
        if ((e as { code?: unknown }).code !== 'ENOENT') throw lastErr;
      }
    }
    throw lastErr;
  };
}

export const realWinMemReader: WinMemReader = makeWinMemReader();

/** `pid,workingSet,private,name` lines; a row whose name is not a browser process is dropped. */
export function parseWinMem(text: string): Map<number, WinMem> {
  const out = new Map<number, WinMem>();
  for (const line of text.split(/\r?\n/)) {
    const m = /^(\d+),(\d+),(\d+),([^,\s]+)$/.exec(line.trim());
    if (m && BROWSER_PROCESS_NAME.test(m[4])) out.set(Number(m[1]), { workingSetBytes: Number(m[2]), privateBytes: Number(m[3]) });
  }
  return out;
}

export interface BrowserProbe {
  /** Pids of the browser processes that are Linux processes (so sampler.ts can walk their trees); empty for a Windows browser or before the first read. */
  localRoots(): number[];
  read(): Promise<BrowserReading | null>;
  close(): Promise<void>;
}

export interface ProbeOptions {
  browser: BrowserLike;
  /** One entry per session: the session number and its tab. */
  tabs: ReadonlyArray<{ session: number; page: unknown }>;
  attach?: string | null;
  fs: ProcFs;
  winMem?: WinMemReader | null;
  /** Ceiling on every CDP call and on the Windows read, ms. A hung browser must not hang the sampler. */
  timeoutMs?: number;
  log?: (line: string) => void;
}

function within<T>(p: Promise<T>, ms: number, what: string): Promise<T> {
  let t: ReturnType<typeof setTimeout>;
  return Promise.race([p, new Promise<T>((_, rej) => { t = setTimeout(() => rej(new Error(`${what} timed out after ${ms} ms`)), ms); t.unref?.(); })]).finally(() => clearTimeout(t));
}

/** Open the browser-level and per-tab CDP sessions. A tab whose session cannot be opened is left out (logged once); no browser session means no probe. */
export async function createBrowserProbe(o: ProbeOptions): Promise<BrowserProbe | null> {
  const log = o.log ?? ((l: string) => console.log(l));
  const ms = o.timeoutMs ?? 5000;
  const port = portOfAttach(o.attach);
  let bsess: CdpLike;
  try { bsess = await within(o.browser.newBrowserCDPSession(), ms, 'the browser DevTools session'); } catch (e) { log(`[run] resource log: the browser could not be sampled (${(e as Error).message}); samples.jsonl has no browser block`); return null; }
  const tabSessions: Array<{ session: number; cdp: CdpLike }> = [];
  for (const t of o.tabs) {
    try {
      const page = t.page as TabPageLike;
      const cdp = await within(page.context().newCDPSession(t.page), ms, `tab s${t.session} DevTools session`);
      await within(cdp.send('Performance.enable'), ms, `tab s${t.session} Performance.enable`);
      tabSessions.push({ session: t.session, cdp });
    } catch (e) { log(`[run] resource log: session ${t.session}'s tab cannot be sampled (${(e as Error).message})`); }
  }
  let roots: number[] = [];
  let winFailures = 0;
  let winWarned = false;
  return {
    localRoots: () => roots,
    read: async () => {
      let procs: CdpProcess[];
      try { procs = parseProcessInfo(await within(bsess.send('SystemInfo.getProcessInfo'), ms, 'SystemInfo.getProcessInfo')); } catch { return null; }
      if (procs.length === 0) return null;
      const main = procs.find((p) => p.type === 'browser');
      const local = main !== undefined && isLocalBrowser(main.id, port, o.fs, !o.attach);
      roots = local ? [main!.id] : [];
      const tabs: TabReading[] = [];
      for (const t of tabSessions) {
        try { const r = parseTabMetrics(t.session, await within(t.cdp.send('Performance.getMetrics'), ms, `tab s${t.session} Performance.getMetrics`)); if (r) tabs.push(r); } catch { /* the tab is gone or busy: no row this sample */ }
      }
      let winMem: Map<number, WinMem> | null = null;
      if (!local && o.winMem && winFailures < 3) {
        try { winMem = await within(o.winMem(procs.map((p) => p.id)), WIN_MEM_TIMEOUT_MS, 'the Windows memory read'); winFailures = 0; } catch (e) {
          winFailures++;
          if (!winWarned) { winWarned = true; log(`[run] resource log: Windows memory for the browser could not be read (${(e as Error).message}); samples keep its CPU only`); }
        }
      }
      return { procs, tabs, winMem, local };
    },
    close: async () => {
      for (const t of tabSessions) await within(t.cdp.send('Performance.disable'), 2000, `tab s${t.session} Performance.disable`).catch(() => undefined);
      tabSessions.length = 0;
    },
  };
}
