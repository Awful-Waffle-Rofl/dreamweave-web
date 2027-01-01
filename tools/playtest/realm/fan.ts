/**
 * `realm.ts fan`: one command per private server, side by side in one job, one page server and one browser; plus the
 * measurement of what that costs (memory, CPU, a `@test ping` round trip under load).
 */
import { spawn, execFile, type ChildProcess } from 'node:child_process';
import { createWriteStream, existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { chromium, type Browser } from 'playwright';
import { adminCommand } from '../../lib/game-session.ts';
import { login, type Player } from './chars.ts';
import { groupCommand, mergeReports, type GroupResult } from './fan-lib.ts';
import type { ReadyCharacter } from './lib.ts';
import { sleep, type Ace } from './stack.ts';

// ---- measuring ----

interface Proc { pid: number; pgrp: number; rssMb: number }
function procs(): Proc[] {
  const out: Proc[] = [];
  for (const name of readdirSync('/proc')) {
    if (!/^\d+$/.test(name)) continue;
    try {
      const stat = readFileSync(`/proc/${name}/stat`, 'utf8');
      const pgrp = Number(stat.slice(stat.lastIndexOf(')') + 2).split(' ')[2]);
      const rss = Number(/VmRSS:\s+(\d+)/.exec(readFileSync(`/proc/${name}/status`, 'utf8'))?.[1] ?? 0);
      out.push({ pid: Number(name), pgrp, rssMb: Math.round(rss / 1024) });
    } catch { /* gone */ }
  }
  return out;
}

const meminfoMb = (key: string): number => Math.round(Number(new RegExp(`${key}:\\s+(\\d+)`).exec(readFileSync('/proc/meminfo', 'utf8'))?.[1] ?? 0) / 1024);
function cpuTicks(): { busy: number; total: number } {
  const f = readFileSync('/proc/stat', 'utf8').split('\n')[0].trim().split(/\s+/).slice(1, 9).map(Number);
  const total = f.reduce((a, b) => a + b, 0);
  return { total, busy: total - f[3] - f[4] };
}

const POWERSHELL = '/mnt/c/Windows/System32/WindowsPowerShell/v1.0/powershell.exe';
const ps = (script: string): Promise<string> => new Promise((resolve) => execFile(POWERSHELL, ['-NoProfile', '-Command', script], { timeout: 60_000 }, (err, stdout) => resolve(err ? '' : stdout.trim())));

export interface Measure {
  browserMbPeak: number;
  /** Logical processors the browser kept busy, averaged over each interval: the peak interval and the whole run. */
  browserCoresPeak: number;
  browserCoresMean: number;
  windowsCores: number;
  windowsFreeMbMin: number | null;
  linuxFreeMbMin: number;
  linuxCpuPeakPct: number;
  linuxCpuMeanPct: number;
  linuxCpus: number;
  mysqlMbPeak: number;
  aceMbPeak: number[];
  runnerMbPeak: number[];
  otherMbPeak: number;
  pingMs: Array<{ n: number; sent: number; answered: number; median: number | null; p95: number | null; max: number | null }>;
}

const quantile = (v: number[], q: number): number | null => v.length ? [...v].sort((a, b) => a - b)[Math.min(v.length - 1, Math.floor(q * v.length))] : null;

// ---- the fan ----

export interface FanServer { ace: Ace; env: NodeJS.ProcessEnv; bridge: string; cases: string; probe: ReadyCharacter | null }

export interface FanOptions {
  page: string;
  out: string;
  command: string[];
  servers: FanServer[];
  /** Process groups of the shared parts (MySQL, page server, bridges), for the memory count. */
  mysqlPid: () => number | undefined;
  groupTimeoutMin: number;
  onChild: (c: ChildProcess) => void;
}

/** Writes the merged report from what the groups have written so far, and returns its exit code. */
export function writeMerged(out: string, groups: readonly GroupResult[]): number {
  for (const g of groups) {
    const dir = join(out, `g${g.n}`);
    try { g.report = JSON.parse(readFileSync(join(dir, 'report.json'), 'utf8')); } catch { g.report = null; }
    g.summary = existsSync(join(dir, 'summary.md')) ? readFileSync(join(dir, 'summary.md'), 'utf8') : null;
  }
  const merged = mergeReports(groups);
  writeFileSync(join(out, 'report.json'), `${JSON.stringify(merged.report, null, 1)}\n`);
  writeFileSync(join(out, 'summary.md'), merged.summary);
  return merged.exitCode;
}

export async function fan(o: FanOptions): Promise<number> {
  mkdirSync(o.out, { recursive: true });
  const groups: GroupResult[] = o.servers.map((s, i) => ({ n: i + 1, cases: s.cases, exit: null, seconds: 0, report: null, summary: null }));
  writeMerged(o.out, groups);

  // One login before the groups start: the shared browser imports the game files and the page server compiles once,
  // not in every group at the same time.
  const probes: Array<{ n: number; player: Player; times: number[]; sent: number }> = [];
  for (const [i, s] of o.servers.entries()) {
    if (!s.probe) continue;
    const t = Date.now();
    const player = await login({ base: o.page, bridge: s.bridge, account: s.probe.account, password: s.probe.password });
    probes.push({ n: i + 1, player, times: [], sent: 0 });
    console.log(`[fan] g${i + 1} probe client ${s.probe.name} in the world after ${Math.round((Date.now() - t) / 1000)} s`);
  }

  const m: Measure = {
    browserMbPeak: 0, browserCoresPeak: 0, browserCoresMean: 0, windowsCores: 0, windowsFreeMbMin: null, linuxFreeMbMin: meminfoMb('MemAvailable'), linuxCpuPeakPct: 0, linuxCpuMeanPct: 0,
    linuxCpus: readFileSync('/proc/cpuinfo', 'utf8').split('\n').filter((l) => l.startsWith('processor')).length,
    mysqlMbPeak: 0, aceMbPeak: o.servers.map(() => 0), runnerMbPeak: o.servers.map(() => 0), otherMbPeak: 0, pingMs: [],
  };
  const children: Array<ChildProcess | null> = o.servers.map(() => null);
  let done = false;

  const linux = (async () => {
    const t0 = cpuTicks();
    let last = t0;
    while (!done) {
      await sleep(5000);
      const now = cpuTicks();
      m.linuxCpuPeakPct = Math.max(m.linuxCpuPeakPct, Math.round(100 * (now.busy - last.busy) / Math.max(1, now.total - last.total)));
      m.linuxCpuMeanPct = Math.round(100 * (now.busy - t0.busy) / Math.max(1, now.total - t0.total));
      last = now;
      m.linuxFreeMbMin = Math.min(m.linuxFreeMbMin, meminfoMb('MemAvailable'));
      const all = procs();
      const group = (pid: number | undefined): number => pid ? all.filter((p) => p.pgrp === pid).reduce((a, p) => a + p.rssMb, 0) : 0;
      m.mysqlMbPeak = Math.max(m.mysqlMbPeak, group(o.mysqlPid()));
      o.servers.forEach((s, i) => { m.aceMbPeak[i] = Math.max(m.aceMbPeak[i], group(s.ace.pid)); m.runnerMbPeak[i] = Math.max(m.runnerMbPeak[i], group(children[i]?.pid)); });
    }
  })();

  // The browser runs on the Windows side: its memory and processor time are read there.
  const windows = (async () => {
    if (!process.env.AC_ATTACH || !existsSync(POWERSHELL)) return;
    let browser: Browser | null = null;
    try {
      browser = await chromium.connectOverCDP(process.env.AC_ATTACH);
      const cdp = await browser.newBrowserCDPSession();
      m.windowsCores = Number(await ps('$env:NUMBER_OF_PROCESSORS')) || 0;
      let first: { at: number; cpu: number } | null = null;
      let last: { at: number; cpu: number } | null = null;
      while (!done) {
        const { processInfo } = await cdp.send('SystemInfo.getProcessInfo');
        const cpu = processInfo.reduce((a, p) => a + p.cpuTime, 0);
        const now = { at: Date.now(), cpu };
        if (last && now.cpu >= last.cpu) m.browserCoresPeak = Math.max(m.browserCoresPeak, Math.round(10 * (now.cpu - last.cpu) / ((now.at - last.at) / 1000)) / 10);
        first ??= now;
        if (now.at > first.at) m.browserCoresMean = Math.round(10 * Math.max(0, now.cpu - first.cpu) / ((now.at - first.at) / 1000)) / 10;
        last = now;
        const ids = processInfo.map((p) => p.id).join(',');
        // Two calls: the memory counter can be refused to a session that may still list processes.
        const mb = Number(await ps(`[int]((Get-Process -Id ${ids} -ErrorAction SilentlyContinue | Measure-Object WorkingSet64 -Sum).Sum / 1MB)`));
        const free = Number(await ps("[int](Get-Counter '\\Memory\\Available MBytes').CounterSamples[0].CookedValue"));
        if (mb > 0) m.browserMbPeak = Math.max(m.browserMbPeak, mb);
        if (free > 0) m.windowsFreeMbMin = Math.min(m.windowsFreeMbMin ?? free, free);
        await sleep(10_000);
      }
    } catch (e) { console.warn(`[fan] browser not measured: ${(e as Error).message.slice(0, 200)}`); }
    finally { await browser?.close().catch(() => undefined); }
  })();

  const pinging = Promise.all(probes.map(async (p) => {
    while (!done) {
      const before = p.player.chat.length;
      const t = Date.now();
      p.sent++;
      try {
        await adminCommand(p.player.page, '@test ping');
        // Its own short step: waitUntil's half second would round every round trip up.
        while (!p.player.chat.slice(before).some((l) => /ping OK/i.test(l))) {
          if (Date.now() - t > 30_000) throw new Error('no answer');
          await sleep(20);
        }
        p.times.push(Date.now() - t);
      } catch { /* counted as unanswered */ }
      await sleep(5000);
    }
  }));

  await Promise.all(o.servers.map(async (s, i) => {
    const n = i + 1;
    const dir = join(o.out, `g${n}`);
    mkdirSync(dir, { recursive: true });
    const words = groupCommand(o.command, s.cases, dir);
    const log = createWriteStream(join(dir, 'runner.log'));
    const t0 = Date.now();
    await sleep(i * 3000);
    console.log(`[fan] g${n} (${s.cases}) starting: ${words.join(' ')}`);
    const code = await new Promise<number>((resolve) => {
      const c = spawn(words[0], words.slice(1), { env: s.env, stdio: ['ignore', 'pipe', 'pipe'], detached: true });
      children[i] = c;
      o.onChild(c);
      for (const stream of [c.stdout, c.stderr]) {
        let rest = '';
        stream.setEncoding('utf8');
        stream.on('data', (chunk: string) => {
          log.write(chunk);
          const lines = (rest + chunk).split('\n');
          rest = lines.pop() ?? '';
          for (const l of lines) console.log(`[g${n}] ${l.slice(0, 400)}`);
        });
        stream.on('end', () => { if (rest) console.log(`[g${n}] ${rest.slice(0, 400)}`); });
      }
      const limit = o.groupTimeoutMin > 0 ? setTimeout(() => {
        console.warn(`[fan] g${n} passed its ${o.groupTimeoutMin} min limit; ending it`);
        try { process.kill(-c.pid!, 'SIGKILL'); } catch { /* gone */ }
      }, o.groupTimeoutMin * 60_000) : null;
      c.once('error', (e) => { console.error(`[fan] g${n} ${words[0]}: ${e.message}`); resolve(127); });
      c.once('close', (x, sig) => { if (limit) clearTimeout(limit); resolve(x ?? (sig ? 124 : 0)); });
    });
    log.end();
    // The group's own leftovers (a daemon it did not stop) go with it.
    try { process.kill(-children[i]!.pid!, 'SIGKILL'); } catch { /* nothing left */ }
    groups[i].exit = code;
    groups[i].seconds = Math.round((Date.now() - t0) / 1000);
    writeMerged(o.out, groups);
    console.log(`[fan] g${n} finished with exit ${code} after ${groups[i].seconds} s`);
  }));
  done = true;
  await Promise.all([linux, windows, pinging]);
  m.pingMs = probes.map((p) => ({ n: p.n, sent: p.sent, answered: p.times.length, median: quantile(p.times, 0.5), p95: quantile(p.times, 0.95), max: p.times.length ? Math.max(...p.times) : null }));
  for (const p of probes) await p.player.close();
  writeFileSync(join(o.out, 'measure.json'), `${JSON.stringify(m, null, 1)}\n`);
  console.log(`[fan] measured (${o.servers.length} servers): ${JSON.stringify(m)}`);
  const exitCode = writeMerged(o.out, groups);
  console.log(readFileSync(join(o.out, 'summary.md'), 'utf8'));
  return exitCode;
}
