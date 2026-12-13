/**
 * The browser half of the run's resource log (tools/playtest/browser-sampler.ts): a browser the run attached to, which /proc cannot see under the sim queue
 * (Windows msedge.exe, runner in WSL). Fakes only: a DevTools session that answers SystemInfo.getProcessInfo and Performance.getMetrics from a state object, a
 * hand-built /proc, and a Windows memory reader that returns a table.
 */
import { describe, expect, it, vi } from 'vitest';
import {
  browserRoleOf, buildBrowserSample, createBrowserProbe, isLocalBrowser, makeWinMemReader, parseProcessInfo, parseTabMetrics, parseWinMem, portOfAttach, winMemScript,
  type BrowserReading, type CdpLike, type ExecFileLike, type WinMemReader,
} from '../tools/playtest/browser-sampler.ts';
import { attachBrowserSampling, roleOf, runCleanup, SIGNAL_STOP_CAP_MS, startSampler, STOP_CAP_MS, type ProcFs, type Sample } from '../tools/playtest/sampler.ts';

const MB = 1024 * 1024;

/** A browser's CDP surface: process list and per-tab metrics come from `state` so a test can advance the clocks. */
interface BrowserState {
  procs: Array<{ type: string; id: number; cpuTime: number }>;
  tabs: Record<number, { timestamp: number; task: number; script: number; heapUsed: number; heapTotal: number } | 'gone'>;
  hang?: boolean;
  /** Performance.disable on a tab never answers. */
  hangDisable?: boolean;
}

function fakeBrowser(state: BrowserState): { browser: { newBrowserCDPSession(): Promise<CdpLike> }; page: (k: number) => unknown; calls: string[] } {
  const calls: string[] = [];
  const browserSession: CdpLike = {
    send: async (method) => {
      calls.push(`browser ${method}`);
      if (state.hang) return new Promise(() => undefined);
      if (method === 'SystemInfo.getProcessInfo') return { processInfo: state.procs };
      throw new Error(`unexpected ${method}`);
    },
  };
  const browser = { newBrowserCDPSession: async () => browserSession };
  const page = (k: number): unknown => ({
    context: () => ({
      browser: () => browser,
      newCDPSession: async (): Promise<CdpLike> => ({
        send: async (method) => {
          calls.push(`tab${k} ${method}`);
          if (method === 'Performance.disable' && state.hangDisable) return new Promise(() => undefined);
          if (method !== 'Performance.getMetrics') return {};
          const t = state.tabs[k];
          if (t === undefined || t === 'gone') throw new Error('Target closed');
          return { metrics: [
            { name: 'Timestamp', value: t.timestamp }, { name: 'TaskDuration', value: t.task }, { name: 'ScriptDuration', value: t.script },
            { name: 'JSHeapUsedSize', value: t.heapUsed }, { name: 'JSHeapTotalSize', value: t.heapTotal },
          ] };
        },
      }),
    }),
  });
  return { browser, page, calls };
}

/** A /proc holding the runner (100) and, outside its tree, a Linux msedge (300) with a renderer child (301). `portArg` is what 300's command line says. */
function procWith(portArg: string | null, ticks: Record<number, number> = {}): ProcFs {
  const tree: Partial<Record<number, { ppid: number; cmd: string; pss: number }>> = {
    100: { ppid: 1, cmd: 'node\0tools/playtest/run-guides.ts', pss: 100_000 },
    ...(portArg === null ? {} : {
      300: { ppid: 1, cmd: `msedge\0${portArg}\0--user-data-dir=x`, pss: 200_000 },
      301: { ppid: 300, cmd: 'msedge\0--type=renderer', pss: 1_000_000 },
    }),
  };
  return {
    pids: () => Object.keys(tree).map(Number),
    read: (pid, file) => {
      const p = tree[pid];
      if (!p) return null;
      if (file === 'cmdline') return p.cmd;
      if (file === 'smaps_rollup') return `Rss: ${p.pss} kB\nPss: ${p.pss} kB\n`;
      return `${pid} (x) S ${p.ppid} 1 1 0 -1 4194560 100 0 0 0 ${ticks[pid] ?? 0} 0 0 0 20 0 1 0 1 1 1`;
    },
    meminfo: () => 'MemTotal: 1024 kB\nMemAvailable: 512 kB\n',
    loadavg: () => '0.5 0.5 0.5 1/1 1',
  };
}

const reading = (procs: BrowserReading['procs'], tabs: BrowserReading['tabs'] = [], winMem: BrowserReading['winMem'] = null, local = false): BrowserReading => ({ procs, tabs, winMem, local });

describe('parsing what the browser says', () => {
  it('reads the process list, drops malformed rows, and names the GPU process the way the /proc roles do', () => {
    const procs = parseProcessInfo({ processInfo: [{ type: 'browser', id: 7, cpuTime: 1.5 }, { type: 'GPU', id: 8, cpuTime: 2 }, { type: 'renderer', id: 'x', cpuTime: 1 }, null, { type: 'utility', id: 9 }] });
    expect(procs).toEqual([{ type: 'browser', id: 7, cpuTime: 1.5 }, { type: 'GPU', id: 8, cpuTime: 2 }]);
    expect(parseProcessInfo(undefined)).toEqual([]);
    expect(browserRoleOf('GPU')).toBe('gpu');
    expect(browserRoleOf('renderer')).toBe('renderer');
  });

  it('reads a tab\'s metrics, and refuses a reply without the clock and the task time', () => {
    const r = parseTabMetrics(2, { metrics: [{ name: 'Timestamp', value: 10 }, { name: 'TaskDuration', value: 3 }, { name: 'JSHeapUsedSize', value: 5 * MB }] });
    expect(r).toEqual({ session: 2, timestampS: 10, taskS: 3, scriptS: 0, jsHeapUsedBytes: 5 * MB, jsHeapTotalBytes: 0 });
    expect(parseTabMetrics(2, { metrics: [{ name: 'Timestamp', value: 10 }] })).toBeNull();
    expect(parseTabMetrics(2, {})).toBeNull();
  });

  it('the Windows memory table: pid,workingSet,private,name per line, CRLF tolerated, noise ignored, and a row that is not a browser process dropped', () => {
    const m = parseWinMem('12,1048576,524288,msedge\r\nnot a row\r\n13,2097152,1048576,MSEdge\r\n4,12288,45056,System\r\n14,1,2,msedgewebview2\r\n15,1,2\r\n16,1,2,notepad\r\n');
    expect([...m.entries()]).toEqual([[12, { workingSetBytes: MB, privateBytes: MB / 2 }], [13, { workingSetBytes: 2 * MB, privateBytes: MB }], [14, { workingSetBytes: 1, privateBytes: 2 }]]);
  });

  it('the Windows read\'s PowerShell text: integer pids only, the process name as the fourth column; nothing is spawned for no valid pid', async () => {
    expect(winMemScript([5000, 1.5, -2, Number.NaN, 5001, 0])).toBe("Get-Process -Id 5000,5001 -ErrorAction SilentlyContinue | ForEach-Object { '{0},{1},{2},{3}' -f $_.Id,$_.WorkingSet64,$_.PrivateMemorySize64,$_.ProcessName }");
    const exec = vi.fn<ExecFileLike>();
    expect((await makeWinMemReader(exec)([1.5, -1, Number.NaN])).size).toBe(0);
    expect(exec).not.toHaveBeenCalled();
  });

  it('the Windows reader runs PowerShell with an argv (no shell) and parses its output; ENOENT tries the next path, any other failure does not', async () => {
    const seen: Array<{ file: string; args: string[] }> = [];
    const ok: ExecFileLike = (file, args, _o, cb) => { seen.push({ file, args }); cb(null, '5000,1048576,524288,msedge\r\n4,1,1,System\r\n'); return undefined; };
    const m = await makeWinMemReader(ok)([5000, 4, 7.5]);
    expect([...m.keys()]).toEqual([5000]);
    expect(seen).toHaveLength(1);
    expect(seen[0].args.slice(0, 3)).toEqual(['-NoProfile', '-NonInteractive', '-Command']);
    expect(seen[0].args[3]).toBe(winMemScript([5000, 4]));
    expect(seen[0].args[3]).not.toContain('7.5');

    const tried: string[] = [];
    const enoent: ExecFileLike = (file, _a, _o, cb) => { tried.push(file); cb(tried.length === 1 ? Object.assign(new Error('spawn ENOENT'), { code: 'ENOENT' }) : null, '5000,1,2,chrome\n'); return undefined; };
    expect((await makeWinMemReader(enoent)([5000])).size).toBe(1);
    expect(tried).toHaveLength(2);
    expect(tried[0]).not.toBe(tried[1]);

    const spawned: string[] = [];
    const timedOut: ExecFileLike = (file, _a, _o, cb) => { spawned.push(file); cb(Object.assign(new Error('timed out'), { code: 'ETIMEDOUT', killed: true }), ''); return undefined; };
    await expect(makeWinMemReader(timedOut)([5000])).rejects.toThrow('timed out');
    expect(spawned).toHaveLength(1);

    const neither: ExecFileLike = (_f, _a, _o, cb) => { cb(Object.assign(new Error('spawn ENOENT'), { code: 'ENOENT' }), ''); return undefined; };
    await expect(makeWinMemReader(neither)([5000])).rejects.toThrow('ENOENT');
  });

  it('the msedge and microsoft-edge command lines are the browser role, and a renderer of one is still a renderer', () => {
    expect(roleOf('/opt/microsoft/msedge/msedge\0--remote-debugging-port=9400')).toBe('browser');
    expect(roleOf('microsoft-edge\0--remote-debugging-pipe')).toBe('browser');
    expect(roleOf('msedge\0--type=renderer\0--remote-debugging-port=9400')).toBe('renderer');
    expect(roleOf('msedge\0--profile-directory=x')).toBe('other');
  });

  it('the debug port of an attach URL', () => {
    expect(portOfAttach('http://127.0.0.1:9400')).toBe(9400);
    expect(portOfAttach('http://127.0.0.1')).toBeNull();
    expect(portOfAttach('nonsense')).toBeNull();
    expect(portOfAttach(undefined)).toBeNull();
  });
});

describe('is the browser a Linux process /proc can see?', () => {
  it('a run that attached: yes only when the command line carries the attached debug port exactly; another job\'s debugging pipe is a stranger', () => {
    expect(isLocalBrowser(300, 9400, procWith('--remote-debugging-port=9400'))).toBe(true);
    expect(isLocalBrowser(300, 9400, procWith('--remote-debugging-pipe'))).toBe(false);
    // A Windows pid that happens to be a different Linux process, or one on another port, or a longer port that starts the same: not this browser.
    expect(isLocalBrowser(300, 9400, procWith('--remote-debugging-port=94000'))).toBe(false);
    expect(isLocalBrowser(300, 9400, procWith('--remote-debugging-port=9401'))).toBe(false);
    expect(isLocalBrowser(100, 9400, procWith(null))).toBe(false);
    expect(isLocalBrowser(300, 9400, procWith(null))).toBe(false);
    expect(isLocalBrowser(300, null, procWith('--remote-debugging-port=9400'))).toBe(false);
  });

  it('a run that launched its own browser (no attach URL): the debugging pipe, and only that', () => {
    expect(isLocalBrowser(300, null, procWith('--remote-debugging-pipe'), true)).toBe(true);
    expect(isLocalBrowser(300, null, procWith('--remote-debugging-port=9400'), true)).toBe(false);
    expect(isLocalBrowser(300, null, procWith(null), true)).toBe(false);
  });

  it('through the probe: an attached run does not adopt a pipe-launched Linux browser that shares the pid, and a launched run does', async () => {
    const st: BrowserState = { procs: [{ type: 'browser', id: 300, cpuTime: 1 }], tabs: {} };
    const fb = fakeBrowser(st);
    const attached = await createBrowserProbe({ browser: fb.browser, tabs: [], attach: 'http://127.0.0.1:9400', fs: procWith('--remote-debugging-pipe'), winMem: null, log: () => undefined });
    expect((await attached!.read())!.local).toBe(false);
    expect(attached!.localRoots()).toEqual([]);
    const launched = await createBrowserProbe({ browser: fb.browser, tabs: [], attach: null, fs: procWith('--remote-debugging-pipe'), winMem: null, log: () => undefined });
    expect((await launched!.read())!.local).toBe(true);
    expect(launched!.localRoots()).toEqual([300]);
  });
});

describe('the browser sample', () => {
  it('CPU is a rate over the processes present in both readings, per process type; the first sample has none; a new process has no delta', () => {
    const a = reading([{ type: 'browser', id: 1, cpuTime: 10 }, { type: 'renderer', id: 2, cpuTime: 100 }, { type: 'GPU', id: 3, cpuTime: 50 }]);
    const first = buildBrowserSample(a, null, 0);
    expect(first.cpuCores).toBeNull();
    expect(first.visibility).toBe('remote');
    expect(first.procs).toBe(3);
    expect(Object.values(first.roles).map((r) => r.cpuCores)).toEqual([null, null, null]); // no data, not idle
    const b = reading([{ type: 'browser', id: 1, cpuTime: 16 }, { type: 'renderer', id: 2, cpuTime: 220 }, { type: 'GPU', id: 3, cpuTime: 80 }, { type: 'renderer', id: 4, cpuTime: 999 }], [], null, true);
    const s = buildBrowserSample(b, a, 60);
    expect(s.visibility).toBe('local');
    expect(s.roles.browser).toEqual({ n: 1, cpuCores: 0.1 });
    expect(s.roles.renderer).toEqual({ n: 2, cpuCores: 2 }); // pid 2: 120 s over 60 s; pid 4 is new, no delta
    expect(s.roles.gpu).toEqual({ n: 1, cpuCores: 0.5 });
    expect(s.cpuCores).toBe(2.6);
  });

  it('a process that vanished contributes nothing, and a cpuTime that goes backwards (a counter reset) is clamped to zero, never negative', () => {
    const a = reading([{ type: 'renderer', id: 2, cpuTime: 100 }, { type: 'renderer', id: 3, cpuTime: 500 }, { type: 'GPU', id: 4, cpuTime: 50 }]);
    const b = reading([{ type: 'renderer', id: 2, cpuTime: 130 }, { type: 'GPU', id: 4, cpuTime: 10 }]); // 3 exited, 4's counter restarted lower
    const s = buildBrowserSample(b, a, 60);
    expect(s.procs).toBe(2);
    expect(s.roles.renderer).toEqual({ n: 1, cpuCores: 0.5 });
    expect(s.roles.gpu).toEqual({ n: 1, cpuCores: 0 });
    expect(s.cpuCores).toBe(0.5);
  });

  it('per tab: main-thread task and script cores over the page\'s own clock, JS heap in MB, one row per session', () => {
    const t0 = [{ session: 1, timestampS: 100, taskS: 10, scriptS: 4, jsHeapUsedBytes: 50 * MB, jsHeapTotalBytes: 80 * MB }, { session: 2, timestampS: 100, taskS: 20, scriptS: 8, jsHeapUsedBytes: 60 * MB, jsHeapTotalBytes: 90 * MB }];
    const t1 = [{ session: 1, timestampS: 160, taskS: 40, scriptS: 16, jsHeapUsedBytes: 70 * MB, jsHeapTotalBytes: 100 * MB }, { session: 2, timestampS: 160, taskS: 23, scriptS: 8, jsHeapUsedBytes: 61 * MB, jsHeapTotalBytes: 90 * MB }];
    const first = buildBrowserSample(reading([{ type: 'browser', id: 1, cpuTime: 0 }], t0), null, 0);
    expect(first.tabs.map((t) => t.taskCores)).toEqual([null, null]);
    const s = buildBrowserSample(reading([{ type: 'browser', id: 1, cpuTime: 0 }], t1), reading([{ type: 'browser', id: 1, cpuTime: 0 }], t0), 60);
    expect(s.tabs).toEqual([
      { session: 1, taskCores: 0.5, scriptCores: 0.2, jsHeapUsedMb: 70, jsHeapTotalMb: 100 },
      { session: 2, taskCores: 0.05, scriptCores: 0, jsHeapUsedMb: 61, jsHeapTotalMb: 90 },
    ]);
  });

  it('Windows memory: working set and private bytes, in MB, per process type and in total; none at all when the read gave nothing', () => {
    const procs = [{ type: 'browser', id: 1, cpuTime: 0 }, { type: 'renderer', id: 2, cpuTime: 0 }, { type: 'renderer', id: 3, cpuTime: 0 }, { type: 'GPU', id: 4, cpuTime: 0 }];
    const mem = new Map([[1, { workingSetBytes: 100 * MB, privateBytes: 60 * MB }], [2, { workingSetBytes: 300 * MB, privateBytes: 200 * MB }], [3, { workingSetBytes: 310 * MB, privateBytes: 210 * MB }], [4, { workingSetBytes: 500 * MB, privateBytes: 450 * MB }]]);
    const s = buildBrowserSample(reading(procs, [], mem), null, 0);
    expect(s.workingSetMb).toBe(1210);
    expect(s.privateMb).toBe(920);
    expect(s.roles.renderer).toMatchObject({ n: 2, workingSetMb: 610, privateMb: 410 });
    expect(s.roles.gpu).toMatchObject({ workingSetMb: 500, privateMb: 450 });
    const none = buildBrowserSample(reading(procs), null, 0);
    expect(none.workingSetMb).toBeUndefined();
    expect(none.roles.renderer.workingSetMb).toBeUndefined();
  });
});

describe('the probe (a fake DevTools browser)', () => {
  const state = (): BrowserState => ({
    procs: [{ type: 'browser', id: 5000, cpuTime: 1 }, { type: 'renderer', id: 5001, cpuTime: 2 }, { type: 'GPU', id: 5002, cpuTime: 3 }],
    tabs: { 1: { timestamp: 10, task: 1, script: 1, heapUsed: 10 * MB, heapTotal: 20 * MB }, 2: { timestamp: 10, task: 2, script: 1, heapUsed: 12 * MB, heapTotal: 22 * MB } },
  });

  it('a Windows browser: the pids go to the Windows reader, nothing is walked in /proc, and each session\'s tab is read', async () => {
    const st = state();
    const fb = fakeBrowser(st);
    const asked: number[][] = [];
    const winMem: WinMemReader = async (pids) => { asked.push([...pids]); return new Map(pids.map((p) => [p, { workingSetBytes: MB, privateBytes: MB }])); };
    const probe = await createBrowserProbe({ browser: fb.browser, tabs: [{ session: 1, page: fb.page(1) }, { session: 2, page: fb.page(2) }], attach: 'http://127.0.0.1:9400', fs: procWith(null), winMem, log: () => undefined });
    const r = await probe!.read();
    expect(r!.local).toBe(false);
    expect(probe!.localRoots()).toEqual([]);
    expect(asked).toEqual([[5000, 5001, 5002]]);
    expect(r!.tabs.map((t) => t.session)).toEqual([1, 2]);
    expect(r!.winMem!.size).toBe(3);
    expect(fb.calls.filter((c) => c.endsWith('Performance.enable'))).toHaveLength(2);
  });

  it('a Linux browser (its command line carries the attached port): its pid becomes an extra /proc root and the Windows reader is not asked', async () => {
    const st = state();
    st.procs = [{ type: 'browser', id: 300, cpuTime: 1 }, { type: 'renderer', id: 301, cpuTime: 2 }];
    const fb = fakeBrowser(st);
    const winMem = vi.fn(async () => new Map());
    const probe = await createBrowserProbe({ browser: fb.browser, tabs: [], attach: 'http://127.0.0.1:9400', fs: procWith('--remote-debugging-port=9400'), winMem, log: () => undefined });
    const r = await probe!.read();
    expect(r!.local).toBe(true);
    expect(probe!.localRoots()).toEqual([300]);
    expect(winMem).not.toHaveBeenCalled();
  });

  it('a tab that is gone leaves its row out and the rest still come; a hung browser answers null instead of hanging', async () => {
    const st = state();
    st.tabs[2] = 'gone';
    const fb = fakeBrowser(st);
    const probe = await createBrowserProbe({ browser: fb.browser, tabs: [{ session: 1, page: fb.page(1) }, { session: 2, page: fb.page(2) }], attach: null, fs: procWith(null), winMem: null, log: () => undefined, timeoutMs: 30 });
    expect((await probe!.read())!.tabs.map((t) => t.session)).toEqual([1]);
    st.hang = true;
    expect(await probe!.read()).toBeNull();
  });

  it('Windows memory that cannot be read is said once, three failures stop the attempts, and the CPU still comes', async () => {
    const fb = fakeBrowser(state());
    const logs: string[] = [];
    const winMem = vi.fn<WinMemReader>(async () => { throw new Error('no powershell'); });
    const probe = await createBrowserProbe({ browser: fb.browser, tabs: [], attach: null, fs: procWith(null), winMem, log: (l) => logs.push(l) });
    for (let i = 0; i < 5; i++) { const r = await probe!.read(); expect(r!.winMem).toBeNull(); expect(r!.procs).toHaveLength(3); }
    expect(winMem).toHaveBeenCalledTimes(3);
    expect(logs.filter((l) => l.includes('Windows memory'))).toHaveLength(1);
  });

  it('no browser DevTools session means no probe, and says so', async () => {
    const logs: string[] = [];
    const probe = await createBrowserProbe({ browser: { newBrowserCDPSession: async () => { throw new Error('not a chromium'); } }, tabs: [], fs: procWith(null), log: (l) => logs.push(l) });
    expect(probe).toBeNull();
    expect(logs.join('\n')).toContain('not a chromium');
  });
});

describe('what reaches samples.jsonl', () => {
  it('a sample line carries the browser block with a CPU rate and per-session tabs, after the probe is attached to the sampler through the run\'s pages', async () => {
    vi.useFakeTimers();
    try {
      const st: BrowserState = {
        procs: [{ type: 'browser', id: 5000, cpuTime: 10 }, { type: 'renderer', id: 5001, cpuTime: 100 }],
        tabs: { 1: { timestamp: 100, task: 10, script: 5, heapUsed: 40 * MB, heapTotal: 50 * MB }, 3: { timestamp: 100, task: 1, script: 1, heapUsed: 30 * MB, heapTotal: 40 * MB } },
      };
      const fb = fakeBrowser(st);
      const lines: string[] = [];
      let now = 1_000_000;
      const sampler = startSampler({ file: '/x/samples.jsonl', root: 100, everyMs: 60_000, fs: procWith(null), append: (l) => lines.push(l), now: () => now, log: () => undefined });
      expect(JSON.parse(lines[0]).browser).toBeUndefined();
      await attachBrowserSampling(sampler, {
        tabs: [{ session: 1, page: fb.page(1) }, { session: 3, page: fb.page(3) }], attach: 'http://127.0.0.1:9400', fs: procWith(null),
        winMem: async (pids) => new Map(pids.map((p) => [p, { workingSetBytes: 100 * MB, privateBytes: 80 * MB }])), log: () => undefined,
      });
      now += 60_000; st.procs[1].cpuTime = 160; st.tabs[1] = { timestamp: 160, task: 25, script: 8, heapUsed: 45 * MB, heapTotal: 55 * MB };
      await vi.advanceTimersByTimeAsync(60_000); // browser reading 1: no rate yet
      now += 60_000; st.procs[1].cpuTime = 220; st.tabs[1] = { timestamp: 220, task: 55, script: 20, heapUsed: 47 * MB, heapTotal: 56 * MB };
      await vi.advanceTimersByTimeAsync(60_000); // reading 2: the rate
      await sampler.stop();
      const parsed = lines.map((l) => JSON.parse(l) as Sample);
      expect(parsed[1].browser!.cpuCores).toBeNull();
      const b = parsed[2].browser!;
      expect(b.visibility).toBe('remote');
      expect(b.roles.renderer.cpuCores).toBe(1);
      expect(b.workingSetMb).toBe(200);
      expect(b.privateMb).toBe(160);
      expect(b.tabs.map((t) => [t.session, t.jsHeapUsedMb])).toEqual([[1, 47], [3, 30]]);
      expect(b.tabs[0].taskCores).toBe(0.5);
      // The sampler's own totals are the /proc tree only: the Windows browser is not in them.
      expect(parsed[2].procs).toBe(1);
      expect(parsed[2].pssMb).toBeCloseTo(100_000 / 1024, 1);
    } finally { vi.useRealTimers(); }
  });

  it('a Linux browser outside the runner\'s tree gets its PSS into the totals, as an extra root', async () => {
    vi.useFakeTimers();
    try {
      const st: BrowserState = { procs: [{ type: 'browser', id: 300, cpuTime: 1 }, { type: 'renderer', id: 301, cpuTime: 1 }], tabs: {} };
      const fb = fakeBrowser(st);
      const lines: string[] = [];
      let now = 5_000_000;
      const fs = procWith('--remote-debugging-port=9400');
      const sampler = startSampler({ file: '/x/s', root: 100, everyMs: 60_000, fs, append: (l) => lines.push(l), now: () => now, log: () => undefined });
      const before = JSON.parse(lines[0]) as Sample;
      expect(before.procs).toBe(1);
      await attachBrowserSampling(sampler, { tabs: [{ session: 1, page: fb.page(1) }], attach: 'http://127.0.0.1:9400', fs, winMem: null, log: () => undefined });
      now += 60_000;
      await vi.advanceTimersByTimeAsync(60_000); // this tick reads the browser, learns its pid ...
      now += 60_000;
      await vi.advanceTimersByTimeAsync(60_000); // ... and the next one walks its tree
      await sampler.stop();
      const parsed = lines.map((l) => JSON.parse(l) as Sample);
      const last = parsed[parsed.length - 1];
      expect(last.procs).toBe(3);
      expect(last.pssMb).toBeCloseTo((100_000 + 200_000 + 1_000_000) / 1024, 0);
      expect(last.roles.renderer.n).toBe(1);
      expect(last.browser!.visibility).toBe('local');
    } finally { vi.useRealTimers(); }
  });

  it('a browser that never answers does not stall the sampler: the tick is skipped while one is waiting, the line still comes without a browser block', async () => {
    vi.useFakeTimers();
    try {
      const st: BrowserState = { procs: [{ type: 'browser', id: 1, cpuTime: 1 }], tabs: {} };
      const fb = fakeBrowser(st);
      const lines: string[] = [];
      let now = 1_000;
      const sampler = startSampler({ file: '/x/s', root: 100, everyMs: 1_000, fs: procWith(null), append: (l) => lines.push(l), now: () => now, log: () => undefined });
      const probe = await createBrowserProbe({ browser: fb.browser, tabs: [], fs: procWith(null), winMem: null, timeoutMs: 1_500, log: () => undefined });
      sampler.attachBrowser(probe);
      st.hang = true;
      now += 1_000;
      await vi.advanceTimersByTimeAsync(1_000); // tick 1 starts waiting on the browser
      now += 1_000;
      await vi.advanceTimersByTimeAsync(1_000); // tick 2 is skipped: one is still waiting
      expect(lines).toHaveLength(1);
      await vi.advanceTimersByTimeAsync(1_000); // the wait times out and the line is written without a browser block
      expect(lines).toHaveLength(2);
      expect(JSON.parse(lines[1]).browser).toBeUndefined();
      const stopping = sampler.stop(); // waits out the next hung read, on the fake clock
      await vi.advanceTimersByTimeAsync(25_000);
      await stopping;
    } finally { vi.useRealTimers(); }
  });

  it('stop() does not wait on a browser that never answers: it is back within the one cap, and still ends the timer', async () => {
    vi.useFakeTimers();
    try {
      const lines: string[] = [];
      const sampler = startSampler({ file: '/x/s', root: 100, everyMs: 60_000, fs: procWith(null), append: (l) => lines.push(l), now: () => 1_000, log: () => undefined });
      const never = new Promise<never>(() => undefined);
      sampler.attachBrowser({ localRoots: () => [], read: () => never, close: () => never });
      let done = false;
      const stopping = sampler.stop().then(() => { done = true; });
      await vi.advanceTimersByTimeAsync(STOP_CAP_MS - 1);
      expect(done).toBe(false);
      await vi.advanceTimersByTimeAsync(3);
      await stopping;
      expect(done).toBe(true);
    } finally { vi.useRealTimers(); }
  });

  it('a tab whose Performance.disable never answers does not hold close(): 2 s a tab, then it is done', async () => {
    vi.useFakeTimers();
    try {
      const st: BrowserState = { procs: [{ type: 'browser', id: 5000, cpuTime: 1 }], tabs: {}, hangDisable: true };
      const fb = fakeBrowser(st);
      const probe = await createBrowserProbe({ browser: fb.browser, tabs: [{ session: 1, page: fb.page(1) }, { session: 2, page: fb.page(2) }], fs: procWith(null), winMem: null, log: () => undefined });
      let done = false;
      const closing = probe!.close().then(() => { done = true; });
      await vi.advanceTimersByTimeAsync(3_999);
      expect(done).toBe(false);
      await vi.advanceTimersByTimeAsync(2);
      await closing;
      expect(done).toBe(true);
    } finally { vi.useRealTimers(); }
  });

  it('cleanup on the signal path: a probe that never answers delays the session closers by the short cap and no more', async () => {
    vi.useFakeTimers();
    try {
      const sampler = startSampler({ file: '/x/s', root: 100, everyMs: 60_000, fs: procWith(null), append: () => undefined, now: () => 1_000, log: () => undefined });
      const never = new Promise<never>(() => undefined);
      sampler.attachBrowser({ localRoots: () => [], read: () => never, close: () => never });
      const order: string[] = [];
      const done = runCleanup(sampler, [async () => { order.push('session 1'); }, async () => { order.push('session 2'); }, async () => { order.push('shared'); }], SIGNAL_STOP_CAP_MS);
      await vi.advanceTimersByTimeAsync(SIGNAL_STOP_CAP_MS - 1);
      expect(order).toEqual([]);
      await vi.advanceTimersByTimeAsync(2);
      await done;
      expect(order).toEqual(['session 1', 'session 2', 'shared']);
      expect(SIGNAL_STOP_CAP_MS).toBeLessThan(STOP_CAP_MS);
    } finally { vi.useRealTimers(); }
  });

  it('cleanup on the normal path: the sampler stops before any closer runs, and the closers run in order, each after the one before finished', async () => {
    const order: string[] = [];
    const sampler = { stop: async (cap?: number) => { await new Promise((r) => setTimeout(r, 5)); order.push(`stop ${cap}`); } };
    const slow = async (): Promise<void> => { order.push('session 1 start'); await new Promise((r) => setTimeout(r, 5)); order.push('session 1 end'); };
    await runCleanup(sampler, [slow, async () => { order.push('shared'); }], STOP_CAP_MS);
    expect(order).toEqual([`stop ${STOP_CAP_MS}`, 'session 1 start', 'session 1 end', 'shared']);
    const none: string[] = [];
    await runCleanup(null, [async () => { none.push('only'); }], STOP_CAP_MS);
    expect(none).toEqual(['only']);
  });

  it('a run with no browser connection says so and the sampler carries on without a browser block', async () => {
    const logs: string[] = [];
    const lines: string[] = [];
    const sampler = startSampler({ file: '/x/s', root: 100, fs: procWith(null), append: (l) => lines.push(l), log: () => undefined });
    await attachBrowserSampling(sampler, { tabs: [{ session: 1, page: { context: () => ({ browser: () => null }) } }], log: (l) => logs.push(l) });
    await attachBrowserSampling(sampler, { tabs: [], log: (l) => logs.push(l) });
    await sampler.stop();
    expect(logs).toHaveLength(2);
    expect(lines.map((l) => (JSON.parse(l) as Sample).browser)).toEqual([undefined, undefined]);
  });
});
