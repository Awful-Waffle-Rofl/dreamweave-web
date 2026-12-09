/**
 * The perf lab on the alt PC (PERF_HOST=alt): the preflight's alt mode, the floor key's GPU source, the crowd LAN allowance and the Edge launcher.
 *
 * Fixtures in tests/fixtures/perf-lab-altpc are copies of REAL output (CLAUDE.md: test data for code that reads a runtime's output comes from that runtime):
 * netstat.exe -ano, nvidia-smi.exe and CDP SystemInfo.getInfo / getProcessInfo from the main PC's Edge on 2026-12-07 (the CDP file is trimmed to gpu.devices; the
 * command line carried a user name), the altpc probe's JSON line (altpc probe-cache.json, re-serialised compact), and `ss -ltnpH` plus /proc cmdline of a real
 * `tsx services/ws-tcp-bridge/src/bridge.ts 9399 192.168.1.50 9000` started for the capture. The alt PC itself was not contacted.
 */
import { spawn } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  ALT_PROBE_ARGS, DEFAULT_GPU_BUSY_MAX_PCT, gpuBusyMaxPctFrom, gpuBusyReason, parseAltProbe, parseGpuUtil, parseNetstatListeners, perfHostFrom, perfHostProblem,
} from '../tools/lib/perf-host.ts';
import { DEFAULT_OVERALL_TIMEOUT_MS, GPU_CALL_TIMEOUT_MS, GPU_CHECK_MARGIN_MS, GPU_MAX_READINGS, gpuCheckLimitMs, idleOverrideProblem, preflight, runLive, type HealthProbe, type PreflightOpts, type LockOpts, type Runner } from '../tools/lib/perf-preflight.ts';
import { BrowserMismatchError, NoEdgeError, NoGpuError, parseCdpGpuInfo, parseNvidiaSmiIdentity, resolveGpus, type GpuSourceDef } from '../tools/lib/machine-gpu.ts';
import { machineInfo, parseArgs as perfAbParseArgs } from '../tools/perf-ab.ts';
import { machineFingerprint } from '../tools/lib/perf-floor.ts';
import {
  CROWD_ALLOW_UPSTREAM_ENV, bridgeScriptArgs, crowdUpstreamError, discoverBridgeUpstream, isPrivateLanIPv4, judgeUpstream, listenersOf, parseUpstreamAllowlist, realUpstreamProbe, singleLoopbackListener, splitCmdline, upstreamFromBridgeArgs, type UpstreamProbe,
} from '../tools/lib/crowd-upstream.ts';
import { CrowdTargetError, __setCrowdUpstreamOptsForTests, assertLocalCrowdPage, assertLocalCrowdTarget } from '../tools/lib/crowd-spawn.ts';
import type { PerfPage } from '../tools/lib/perf-scenario.ts';
import { resolveBridgeConfig } from '../services/ws-tcp-bridge/src/bridgeUtil';
import {
  EXIT_NO_CDP, EXIT_PORT_BUSY, EXIT_START_FAILED, EXIT_UP, EXIT_USAGE, CHROME_EXE_WSL, browserPidFrom, commandLineMismatch, edgeArgs, taskkillArgs, main as edgeMain, parseEdgeArgs, profileWinPath, realEdgeDeps, startEdge, stopEdge, type EdgeDeps, type EdgeOptions, type EdgeRecord,
} from '../tools/perf-edge.ts';

const FIX = resolve(import.meta.dirname, 'fixtures/perf-lab-altpc');
const fx = (n: string): string => readFileSync(join(FIX, n), 'utf8');
const fxJson = (n: string): unknown => JSON.parse(fx(n));
const NETSTAT = fx('netstat-ano.txt');
const PROBE = fx('altpc-probe.json');
const UTIL = fx('nvidia-smi-util.txt');
const SS_QUIET = 'State  Recv-Q Send-Q  Local Address:Port Peer Address:Port\nLISTEN 0      511         127.0.0.1:7717      0.0.0.0:*   \n';
const BRIDGE_SS = fx('bridge-ss.txt');
const BRIDGE_CMD = fxJson('bridge-cmdline.json') as string[];

/** The probe fixture with `idle_input_s` replaced (a value or `undefined` to delete the key). Only a number or null is varied; the rest is the real line. */
function probeWith(over: Record<string, unknown>): string {
  const o = JSON.parse(PROBE) as Record<string, unknown>;
  for (const [k, v] of Object.entries(over)) { if (v === undefined) delete o[k]; else o[k] = v; }
  return `${JSON.stringify(o)}\r\n`;
}

// -- perf-host: mode selection and parsers ---------------------------------------------------------------------------

describe('PERF_HOST selects the mode; it is never detected', () => {
  it('unset and main are the main PC, alt is the alt PC', () => {
    expect(perfHostFrom({})).toBe('main');
    expect(perfHostFrom({ PERF_HOST: 'main' })).toBe('main');
    expect(perfHostFrom({ PERF_HOST: 'alt' })).toBe('alt');
  });
  it('anything else throws: a typo must not pick a mode', () => {
    for (const bad of ['ALT', 'Alt', ' alt', 'alt ', '', '1', 'altpc', 'true']) expect(() => perfHostFrom({ PERF_HOST: bad }), JSON.stringify(bad)).toThrow(/not a valid perf host/);
    expect(perfHostProblem({ PERF_HOST: 'ALT' })).toMatch(/not a valid perf host/);
    expect(perfHostProblem({ PERF_HOST: 'alt' })).toBeNull();
  });
  it('idleOverrideProblem (the one launch-time check every live tool calls) reports a bad PERF_HOST, and in alt mode a bad GPU threshold', () => {
    expect(idleOverrideProblem({ PERF_HOST: 'nope' })).toMatch(/not a valid perf host/);
    expect(idleOverrideProblem({ PERF_HOST: 'alt', PERF_GPU_BUSY_MAX_PCT: 'abc' })).toMatch(/GPU busy threshold/);
    expect(idleOverrideProblem({ PERF_GPU_BUSY_MAX_PCT: 'abc' }), 'the GPU threshold is only read in alt mode').toBeNull();
    expect(idleOverrideProblem({ PERF_HOST: 'alt', PERF_GPU_BUSY_MAX_PCT: '20' })).toBeNull();
    expect(idleOverrideProblem({ PERF_IDLE_MIN_SECS: 'x' })).toMatch(/idle minimum/);
  });
});

describe('parseAltProbe (the real altpc probe line)', () => {
  it('reads idle, cpu and free RAM from the real line', () => {
    expect(parseAltProbe(PROBE)).toEqual({ idleInputS: 9635, cpuPct30s: 12.5, freeRamGb: 22.79 });
  });
  it('takes the last JSON line and ignores noise before it', () => {
    expect(parseAltProbe(`WARNING: something\r\n${probeWith({ idle_input_s: 12 })}`).idleInputS).toBe(12);
  });
  it('an explicit null idle is returned as null (the preflight refuses it)', () => {
    expect(parseAltProbe(probeWith({ idle_input_s: null })).idleInputS).toBeNull();
  });
  it('a missing key, a string, a negative, NaN-ish or no JSON at all throws', () => {
    expect(() => parseAltProbe(probeWith({ idle_input_s: undefined }))).toThrow(/no idle_input_s/);
    expect(() => parseAltProbe(probeWith({ idle_input_s: '9635' }))).toThrow(/not a non-negative number or null/);
    expect(() => parseAltProbe(probeWith({ idle_input_s: -1 }))).toThrow(/not a non-negative number or null/);
    expect(() => parseAltProbe('')).toThrow(/no JSON line/);
    expect(() => parseAltProbe('{"idle_input_s": 5')).toThrow(/bad JSON/);
    expect(() => parseAltProbe('Access is denied\r\n')).toThrow(/no JSON line/);
  });
});

describe('parseNetstatListeners (real netstat.exe -ano output)', () => {
  it('lists the LISTENING TCP ports, IPv4 and IPv6, once each, and ignores ESTABLISHED and UDP rows', () => {
    expect(parseNetstatListeners(NETSTAT)).toEqual([135, 445, 3306, 5040, 5357, 7680, 33060, 49664, 49665, 49666]);
    expect(parseNetstatListeners(NETSTAT)).not.toContain(9366); // an ESTABLISHED local port
    expect(parseNetstatListeners(NETSTAT)).not.toContain(500); // a UDP row
  });
  it('sees the lab ports when something listens on them', () => {
    const withVite = `${NETSTAT}  TCP    127.0.0.1:3215         0.0.0.0:0              LISTENING       777\r\n  TCP    [::1]:9345             [::]:0                 LISTENING       778\r\n`;
    const p = parseNetstatListeners(withVite);
    expect(p).toContain(3215);
    expect(p).toContain(9345);
  });
  it('a missing header, no LISTENING row or an error text throws (never "nothing is listening")', () => {
    expect(() => parseNetstatListeners('')).toThrow(/no Proto\/Local Address header/);
    expect(() => parseNetstatListeners('Access is denied.\r\n')).toThrow(/header/);
    const onlyEstablished = NETSTAT.split(/\r?\n/).filter((l) => !/LISTENING/.test(l)).join('\n');
    expect(() => parseNetstatListeners(onlyEstablished)).toThrow(/no LISTENING rows/);
    const localized = NETSTAT.replace(/LISTENING/g, 'ABH\u00d6REN');
    expect(() => parseNetstatListeners(localized)).toThrow(/no LISTENING rows/);
  });
});

describe('the GPU-busy gate thresholds', () => {
  it('parseGpuUtil reads the real nvidia-smi line, several GPUs, and refuses anything unusable', () => {
    expect(parseGpuUtil(UTIL)).toEqual([4]);
    expect(parseGpuUtil('7\r\n93\r\n')).toEqual([7, 93]);
    for (const bad of ['', '\r\n', '[N/A]\r\n', '101\r\n', '-1\r\n', '4.5\r\n', 'No devices were found\r\n']) expect(() => parseGpuUtil(bad), JSON.stringify(bad)).toThrow(/nvidia-smi/);
  });
  it('the default threshold is 15 and PERF_GPU_BUSY_MAX_PCT overrides it within 0..100', () => {
    expect(DEFAULT_GPU_BUSY_MAX_PCT).toBe(15);
    expect(gpuBusyMaxPctFrom({})).toBe(15);
    expect(gpuBusyMaxPctFrom({ PERF_GPU_BUSY_MAX_PCT: '30' })).toBe(30);
    expect(gpuBusyMaxPctFrom({ PERF_GPU_BUSY_MAX_PCT: '0' })).toBe(0);
    for (const bad of ['', 'x', '-1', '101', 'Infinity', 'NaN']) expect(() => gpuBusyMaxPctFrom({ PERF_GPU_BUSY_MAX_PCT: bad }), bad).toThrow(/GPU busy threshold/);
  });
  it('exactly at the threshold is quiet, one over is busy, and the PEAK of the readings decides', () => {
    expect(gpuBusyReason([15, 15, 15], 15)).toBeNull();
    expect(gpuBusyReason([16], 15)).toMatch(/GPU 16% busy/);
    expect(gpuBusyReason([2, 3, 80], 15)).toMatch(/GPU 80% busy over 3 reading/);
    expect(gpuBusyReason([2, 3, 4], 15)).toBeNull();
    expect(gpuBusyReason([1], 0)).toMatch(/busy/);
    expect(gpuBusyReason([0], 0)).toBeNull();
  });
});

// -- the preflight in alt mode ---------------------------------------------------------------------------------------

interface AltEnv { probe?: string | { code: number; stdout: string } | 'throw'; ss?: string; netstat?: string | { code: number; stdout: string }; gpu?: Array<string | 'throw'>; health?: number | 'down' }
function altRunner(e: AltEnv = {}): { run: Runner; calls: string[] } {
  const calls: string[] = [];
  let gpuCall = 0;
  const run: Runner = async (cmd, args) => {
    calls.push(cmd === 'powershell.exe' ? `powershell.exe ${args.includes('-File') ? 'probe' : 'inline'}` : cmd);
    const asResult = (v: string | { code: number; stdout: string }): { code: number; stdout: string } => (typeof v === 'string' ? { code: 0, stdout: v } : v);
    if (cmd === 'powershell.exe') {
      if (!args.includes('-File')) throw new Error(`alt mode must not run inline PowerShell (CIM and Get-NetTCPConnection are denied): ${args.join(' ').slice(0, 60)}`);
      expect(args).toEqual([...ALT_PROBE_ARGS]);
      if (e.probe === 'throw') throw new Error('spawn powershell.exe ENOENT');
      return asResult(e.probe ?? PROBE);
    }
    if (cmd === 'ss') return { code: 0, stdout: e.ss ?? SS_QUIET };
    if (cmd === 'netstat.exe') { expect(args).toEqual(['-ano']); return asResult(e.netstat ?? NETSTAT); }
    if (cmd === 'nvidia-smi.exe') {
      expect(args).toEqual(['--query-gpu=utilization.gpu', '--format=csv,noheader,nounits']);
      const g = e.gpu ?? [UTIL];
      const v = g[Math.min(gpuCall++, g.length - 1)]!;
      if (v === 'throw') throw new Error('spawn nvidia-smi.exe ENOENT');
      return { code: 0, stdout: v };
    }
    throw new Error(`alt mode ran an unexpected command: ${cmd}`);
  };
  return { run, calls };
}
const healthOf = (n: number | 'down' = 1): HealthProbe => async () => n;
function altOpts(e: AltEnv = {}, extra: PreflightOpts & LockOpts = {}): PreflightOpts & LockOpts & { calls: string[] } {
  const { run, calls } = altRunner(e);
  return { run, health: healthOf(e.health), host: 'alt', timeoutMs: 500, idleMinSecs: 1200, gpuSampleGapMs: 0, sleep: async () => undefined, log: () => undefined, ...extra, calls };
}

describe('preflight in alt mode', () => {
  it('a quiet alt PC is ok, and records the probe and GPU readings as facts', async () => {
    const o = altOpts();
    const r = await preflight(o);
    expect(r.errors).toEqual([]);
    expect(r.reasons).toEqual([]);
    expect(r.ok).toBe(true);
    expect(r.facts).toMatchObject({ host: 'alt', idleSecs: 9635, windowsCpuPct: 12.5, freeRamGb: 22.79, gpuBusyPct: 4, busyPorts: [] });
  });

  it('skips the acclient tasklist, the console-session check and every denied cmdlet: only the probe, ss, netstat and nvidia-smi run', async () => {
    const o = altOpts();
    await preflight(o);
    expect(new Set(o.calls)).toEqual(new Set(['powershell.exe probe', 'ss', 'netstat.exe', 'nvidia-smi.exe']));
    expect(o.calls).not.toContain('tasklist.exe');
    const r = await preflight(altOpts());
    expect(r.facts.acclientProcesses).toBeNull();
    expect(r.facts.psSession).toBeNull();
    expect(r.facts.interactiveSession).toBeNull();
  });

  it('FAIL CLOSED: a null idle_input_s is an error, never a pass', async () => {
    const r = await preflight(altOpts({ probe: probeWith({ idle_input_s: null }) }));
    expect(r.ok).toBe(false);
    expect(r.errors.join('\n')).toMatch(/idle_input_s is null/);
    expect(r.facts.idleSecs).toBeNull();
  });
  it('FAIL CLOSED: an unparsable, missing, failed or absent probe is an error', async () => {
    for (const [name, probe] of [
      ['garbage', 'Access is denied\r\n'], ['truncated json', '{"idle_input_s": 9'], ['no idle key', probeWith({ idle_input_s: undefined })],
      ['a string idle', probeWith({ idle_input_s: 'lots' })], ['a negative idle', probeWith({ idle_input_s: -5 })],
      ['exit 1', { code: 1, stdout: probeWith({}) }], ['empty', ''], ['spawn failure', 'throw' as const],
    ] as const) {
      const r = await preflight(altOpts({ probe }));
      expect(r.ok, name).toBe(false);
      expect(r.errors.length, name).toBeGreaterThan(0);
      expect(r.facts.idleSecs, name).toBeNull();
    }
  });

  it('recent console input skips (a reason, not an error), at the same idle minimum as the main PC', async () => {
    const r = await preflight(altOpts({ probe: probeWith({ idle_input_s: 60 }) }));
    expect(r.ok).toBe(false);
    expect(r.errors).toEqual([]);
    expect(r.reasons.join('\n')).toMatch(/console input 60 s ago \(need 1200 s idle\)/);
    expect((await preflight(altOpts({ probe: probeWith({ idle_input_s: 1200 }) }))).ok, 'exactly at the minimum').toBe(true);
    expect((await preflight(altOpts({ probe: probeWith({ idle_input_s: 1199 }) }))).ok, 'one second under').toBe(false);
    expect((await preflight(altOpts({ probe: probeWith({ idle_input_s: 60 }) }, { idleMinSecs: 0 }))).ok, 'PERF_IDLE_MIN_SECS=0 still works').toBe(true);
  });

  it('GPU gate: at 15% is quiet, above it skips, one spiking reading among several skips', async () => {
    expect((await preflight(altOpts({ gpu: ['15\r\n'] }))).ok).toBe(true);
    const busy = await preflight(altOpts({ gpu: ['16\r\n'] }));
    expect(busy.ok).toBe(false);
    expect(busy.errors).toEqual([]);
    expect(busy.reasons.join('\n')).toMatch(/GPU 16% busy/);
    // a flickering load skips at its first return after a quiet reading (the peak of the readings taken is the fact)
    const flicker = await preflight(altOpts({ gpu: ['3\r\n', '85\r\n', '2\r\n', '90\r\n', '1\r\n', '80\r\n', '2\r\n', '88\r\n'] }));
    expect(flicker.ok).toBe(false);
    expect(flicker.facts.gpuBusyPct, 'the peak of the readings taken before it stopped at the flap').toBe(85);
    expect(flicker.reasons.join('\n')).toMatch(/GPU 85% busy over 2 reading/);
    expect((await preflight(altOpts({ gpu: ['16\r\n'] }, { gpuBusyMaxPct: 20 }))).ok, 'a raised threshold').toBe(true);
    expect((await preflight(altOpts({ gpu: ['10\r\n'] }, { gpuBusyMaxPct: 5 }))).ok, 'a lowered threshold').toBe(false);
    const o = altOpts({ gpu: ['1\r\n'] }, { gpuSamples: 4 });
    await preflight(o);
    expect(o.calls.filter((c) => c === 'nvidia-smi.exe').length, 'the sample count').toBe(4);
  });
  it('GPU gate: the lab\'s OWN just-closed page (a tail that clears in a reading or two) is not a busy GPU, but a load that never clears is', async () => {
    // measured on the alt PC 2026-12-07: world page 36-67%, then 44, 0, 0, 0 after page.close
    const tail = altOpts({ gpu: ['54\r\n', '44\r\n', '0\r\n', '0\r\n', '1\r\n'] });
    const r = await preflight(tail);
    expect(r.ok, 'a tail then three quiet readings passes').toBe(true);
    expect(r.facts.gpuBusyPct, 'the fact is the quiet window\'s peak').toBe(1);
    expect(tail.calls.filter((c) => c === 'nvidia-smi.exe').length).toBe(5);
    // busy readings are accepted only BEFORE the first quiet one: a load that comes back after a quiet reading is not our tail
    const stutter = altOpts({ gpu: ['0\r\n', '0\r\n', '60\r\n', '0\r\n', '0\r\n', '0\r\n'] });
    const st = await preflight(stutter);
    expect(st.ok).toBe(false);
    expect(st.errors).toEqual([]);
    expect(st.reasons.join('\n')).toMatch(/GPU 60% busy over 3 reading.*came back after a quiet reading: 0, 0, 60%/);
    expect(stutter.calls.filter((c) => c === 'nvidia-smi.exe').length, 'it stops reading at the flap').toBe(3);
    expect((await preflight(altOpts({ gpu: ['0\r\n', '70\r\n'] }))).ok, 'one quiet then busy').toBe(false);
    // never quiet: all GPU_MAX_READINGS readings are taken, then it skips
    const busy = altOpts({ gpu: ['70\r\n'] });
    const b = await preflight(busy);
    expect(b.ok).toBe(false);
    expect(busy.calls.filter((c) => c === 'nvidia-smi.exe').length).toBe(GPU_MAX_READINGS);
    expect(b.reasons.join('\n')).toMatch(/GPU 70% busy over 8 reading/);
    // a failing reading while waiting is still an error
    expect((await preflight(altOpts({ gpu: ['50\r\n', 'throw' as const] }))).errors.length).toBeGreaterThan(0);
  });
  it('GPU gate: a reading exactly AT the threshold is quiet (3 calls), one above is not', async () => {
    const at = altOpts({ gpu: ['15\r\n', '15\r\n', '15\r\n'] });
    const r = await preflight(at);
    expect(r.ok).toBe(true);
    expect(r.facts.gpuBusyPct).toBe(15);
    expect(at.calls.filter((c) => c === 'nvidia-smi.exe').length).toBe(3);
    expect((await preflight(altOpts({ gpu: ['15\r\n', '16\r\n', '15\r\n', '15\r\n', '15\r\n'] }))).ok, '16 after a quiet 15 is a flap').toBe(false);
  });
  it('GPU gate: the check limit sits under the overall cap, and slow nvidia-smi calls end as a REFUSAL, never the cap\'s error', async () => {
    expect(gpuCheckLimitMs({})).toBeLessThan(DEFAULT_OVERALL_TIMEOUT_MS);
    expect(gpuCheckLimitMs({})).toBe(DEFAULT_OVERALL_TIMEOUT_MS - GPU_CHECK_MARGIN_MS);
    expect(gpuCheckLimitMs({ gpuMaxSamples: 3, gpuCallTimeoutMs: 1000, gpuSampleGapMs: 0 }), 'a small check keeps its own sum').toBe(3 * 1500 + 1000);
    const slow = (delayMs: number, base: Runner): Runner => async (cmd, args, to) => {
      if (cmd === 'nvidia-smi.exe') await new Promise((r) => setTimeout(r, delayMs));
      return base(cmd, args, to);
    };
    // overall cap 8 s -> the GPU check gets 3 s; calls of 400 ms against a 1 s call limit: it stops starting calls once one could not finish
    const a = altOpts({ gpu: ['70\r\n'] }, { overallMs: 8000, gpuCallTimeoutMs: 1000 });
    const t0 = Date.now();
    const busy = await preflight({ ...a, run: slow(400, a.run!) });
    expect(Date.now() - t0, 'ended before the cap').toBeLessThan(8000);
    expect(busy.ok).toBe(false);
    expect(busy.errors, 'a refusal, not the cap error').toEqual([]);
    expect(busy.reasons.join('\n')).toMatch(/GPU 70% busy over [3-5] reading/);
    expect(a.calls.filter((c) => c === 'nvidia-smi.exe').length).toBeLessThan(GPU_MAX_READINGS);
    // only quiet readings but the time runs out before 5 of them: still a reason (never a pass without a quiet window)
    const b = altOpts({ gpu: ['0\r\n'] }, { overallMs: 8000, gpuCallTimeoutMs: 1000, gpuSamples: 5 });
    const quietOut = await preflight({ ...b, run: slow(400, b.run!) });
    expect(quietOut.ok).toBe(false);
    expect(quietOut.errors).toEqual([]);
    expect(quietOut.reasons.join('\n')).toMatch(/no 5 consecutive readings at or under 15%.*ran out of time/);
  });
  it('GPU gate FAIL CLOSED: a non-finite reading count is an error, never a pass without a reading', async () => {
    for (const extra of [{ gpuMaxSamples: NaN }, { gpuSamples: NaN }, { gpuMaxSamples: Infinity }] as const) {
      const o = altOpts({}, extra);
      const r = await preflight(o);
      expect(r.ok, JSON.stringify(extra)).toBe(false);
      expect(r.errors.join('\n'), JSON.stringify(extra)).toMatch(/GPU busy/);
      expect(r.facts.gpuBusyPct, JSON.stringify(extra)).toBeNull();
    }
  });
  it('GPU gate: PERF_GPU_BUSY_MAX_PCT is read from the environment when no option is given', async () => {
    const saved = process.env.PERF_GPU_BUSY_MAX_PCT;
    try {
      process.env.PERF_GPU_BUSY_MAX_PCT = '50';
      expect((await preflight(altOpts({ gpu: ['40\r\n'] }))).ok).toBe(true);
      process.env.PERF_GPU_BUSY_MAX_PCT = '30';
      expect((await preflight(altOpts({ gpu: ['40\r\n'] }))).ok).toBe(false);
    } finally { if (saved === undefined) delete process.env.PERF_GPU_BUSY_MAX_PCT; else process.env.PERF_GPU_BUSY_MAX_PCT = saved; }
  });
  it('FAIL CLOSED: a missing nvidia-smi, an N/A reading or a nonzero exit is an error in alt mode', async () => {
    for (const [name, gpu] of [['not installed', ['throw' as const]], ['N/A', ['[N/A]\r\n']], ['empty', ['']], ['second reading fails', [UTIL, 'throw' as const]]] as const) {
      const r = await preflight(altOpts({ gpu: [...gpu] }));
      expect(r.ok, name).toBe(false);
      expect(r.errors.length, name).toBeGreaterThan(0);
    }
    const exit1 = await preflight({ ...altOpts(), run: async (cmd, args) => (cmd === 'nvidia-smi.exe' ? { code: 9, stdout: 'NVIDIA-SMI has failed because it could not communicate with the NVIDIA driver\r\n' } : altRunner().run(cmd, args, 500)) });
    expect(exit1.ok).toBe(false);
    expect(exit1.errors.join('\n')).toMatch(/nvidia-smi\.exe exited 9/);
  });

  it('F6: nvidia-smi gets its OWN per-call timeout (a cold start), not the generic check limit shared by three serial calls', async () => {
    const seen: number[] = [];
    const slow = (delayMs: number, base: Runner): Runner => async (cmd, args, to) => {
      if (cmd === 'nvidia-smi.exe') { seen.push(to ?? -1); await new Promise((r) => setTimeout(r, delayMs)); }
      return base(cmd, args, to);
    };
    // three cold calls of 400 ms each (1.2 s in all) under a 100 ms generic limit: still a clean reading
    const a = altOpts({}, { timeoutMs: 100, gpuCallTimeoutMs: 2000 });
    const ok = await preflight({ ...a, run: slow(400, a.run!) });
    expect(ok.errors).toEqual([]);
    expect(ok.facts.gpuBusyPct).toBe(4);
    expect(seen).toEqual([2000, 2000, 2000]);
    // the default per-call limit is the exported constant, not the generic 500 ms of this fixture
    seen.length = 0;
    const d = altOpts({}, { timeoutMs: 500 });
    await preflight({ ...d, run: slow(0, d.run!) });
    expect(seen).toEqual([GPU_CALL_TIMEOUT_MS, GPU_CALL_TIMEOUT_MS, GPU_CALL_TIMEOUT_MS]);
    expect(GPU_CALL_TIMEOUT_MS).toBeGreaterThanOrEqual(10_000);
    // still fail-closed: one call that outlives its own limit is an error, not a pass and not a skip
    const b = altOpts({}, { timeoutMs: 100, gpuCallTimeoutMs: 100 });
    const hung = await preflight({ ...b, run: slow(2000, b.run!) });
    expect(hung.ok).toBe(false);
    expect(hung.errors.join('\n')).toMatch(/GPU busy.*(timed out|nvidia-smi)/i);
  });
  it('ports come from netstat.exe: a listener on 9345 or 3215 skips; unparsable or failed netstat is an error', async () => {
    const withEdge = `${NETSTAT}  TCP    127.0.0.1:9345         0.0.0.0:0              LISTENING       4242\r\n`;
    const busy = await preflight(altOpts({ netstat: withEdge }));
    expect(busy.ok).toBe(false);
    expect(busy.facts.busyPorts).toEqual([9345]);
    expect(busy.reasons.join('\n')).toMatch(/9345/);
    const both = await preflight(altOpts({ netstat: `${withEdge}  TCP    0.0.0.0:3215           0.0.0.0:0              LISTENING       4243\r\n`, ss: `${SS_QUIET}LISTEN 0 511 127.0.0.1:3215 0.0.0.0:*\n` }));
    expect(both.facts.busyPorts).toEqual([3215, 9345]);
    for (const netstat of ['Access is denied.\r\n', '', { code: 1, stdout: NETSTAT }] as const) {
      const r = await preflight(altOpts({ netstat }));
      expect(r.ok, JSON.stringify(netstat).slice(0, 40)).toBe(false);
      expect(r.errors.length).toBeGreaterThan(0);
    }
  });

  it('another bridge session still skips in alt mode, and a hung probe is a timed-out error naming the check', async () => {
    const other = await preflight(altOpts({ health: 3 }));
    expect(other.ok).toBe(false);
    expect(other.reasons.join('\n')).toMatch(/2 other bridge session/);
    const hung = await preflight({ ...altOpts(), timeoutMs: 100, run: async (cmd, args) => (cmd === 'powershell.exe' ? new Promise<never>(() => undefined) : altRunner().run(cmd, args, 100)) });
    expect(hung.ok).toBe(false);
    expect(hung.errors.join('\n')).toMatch(/alt probe idle time.*timed out/);
  });

  it('the exit-code contract holds through runLive: busy or recent input is 10, an unknown is 2, a clean box runs fn', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'altpc-live-'));
    const lo: LockOpts = { flockFile: join(dir, 'live.lock'), vitestLockDir: join(dir, 'vitest.lock'), waitSecs: 2 };
    try {
      let ran = 0;
      const fn = async (): Promise<number> => { ran++; return 0; };
      expect(await runLive(fn, { ...altOpts({ gpu: ['90\r\n'] }), ...lo })).toBe(10);
      expect(await runLive(fn, { ...altOpts({ probe: probeWith({ idle_input_s: 5 }) }), ...lo })).toBe(10);
      expect(await runLive(fn, { ...altOpts({ probe: probeWith({ idle_input_s: null }) }), ...lo })).toBe(2);
      expect(await runLive(fn, { ...altOpts({ gpu: ['throw'] }), ...lo })).toBe(2);
      expect(ran).toBe(0);
      expect(await runLive(fn, { ...altOpts(), ...lo })).toBe(0);
      expect(ran).toBe(1);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });
});

describe('the mode comes from PERF_HOST, never from detection', () => {
  const saved = process.env.PERF_HOST;
  afterEach(() => { if (saved === undefined) delete process.env.PERF_HOST; else process.env.PERF_HOST = saved; });
  it('PERF_HOST=alt selects alt checks when no option is given; unset selects the main checks', async () => {
    process.env.PERF_HOST = 'alt';
    const a = altOpts(); delete (a as { host?: unknown }).host;
    const r = await preflight(a);
    expect(r.facts.host).toBe('alt');
    expect(a.calls).toContain('netstat.exe');
    delete process.env.PERF_HOST;
    const m = mainOpts();
    delete (m as { host?: unknown }).host;
    const rm = await preflight(m);
    expect(rm.facts.host).toBeUndefined();
    expect(m.calls).toContain('tasklist.exe');
  });
  it('a mistyped PERF_HOST is an error and runs no command at all', async () => {
    process.env.PERF_HOST = 'ALT';
    const o = altOpts(); delete (o as { host?: unknown }).host;
    const r = await preflight(o);
    expect(r.ok).toBe(false);
    expect(r.errors.join('\n')).toMatch(/not a valid perf host/);
    expect(o.calls).toEqual([]);
  });
});

// -- the main PC path is unchanged -----------------------------------------------------------------------------------

const TASKLIST_NONE = 'INFO: No tasks are running which match the specified criteria.\r\n';
const WIN_PORTS = '135\r\n139\r\n443\r\n445\r\n3306\r\n5040\r\n';
function mainOpts(extra: PreflightOpts = {}): PreflightOpts & { calls: string[] } {
  const calls: string[] = [];
  const run: Runner = async (cmd, args) => {
    const ps = args[2] ?? '';
    const key = cmd === 'powershell.exe' ? (ps.includes('GetLastInputInfo') ? 'idle' : ps.includes('Get-NetTCPConnection') ? 'ports' : ps.includes('SessionId') ? 'session' : ps.includes('Win32_Processor') ? 'cpu' : `unknown-ps:${ps.slice(0, 40)}`) : cmd;
    calls.push(key);
    const out: Record<string, string> = { idle: '5000.625\r\n', ports: WIN_PORTS, session: '1\r\n1\r\n1\r\n', cpu: '19\r\n', 'tasklist.exe': TASKLIST_NONE, ss: SS_QUIET };
    if (!(key in out)) throw new Error(`the main PC path ran an unexpected command: ${key}`);
    return { code: 0, stdout: out[key]! };
  };
  return { run, health: healthOf(), timeoutMs: 500, idleMinSecs: 1200, log: () => undefined, calls, ...extra };
}
const mainRun: Runner = mainOpts().run!;
describe('the main-PC default path is unchanged', () => {
  it('with no host it runs exactly today\'s commands and none of the alt ones', async () => {
    const o = mainOpts();
    const r = await preflight(o);
    expect(r.ok).toBe(true);
    expect(new Set(o.calls)).toEqual(new Set(['idle', 'tasklist.exe', 'ss', 'ports', 'session', 'cpu']));
    expect(o.calls).not.toContain('netstat.exe');
    expect(o.calls).not.toContain('nvidia-smi.exe');
  });
  it('its recorded facts carry exactly the same keys and values as before (no alt keys leak in)', async () => {
    const r = await preflight(mainOpts());
    expect(r.facts).toEqual({ bridgeSessions: 1, otherSessions: 0, idleSecs: 5000.625, acclientProcesses: 0, busyPorts: [], psSession: 1, interactiveSession: 1, windowsCpuPct: 19 });
    expect(Object.keys(r.facts)).toEqual(['bridgeSessions', 'otherSessions', 'idleSecs', 'acclientProcesses', 'busyPorts', 'psSession', 'interactiveSession', 'windowsCpuPct']);
  });
  it('it still checks acclient.exe, the console session and a GPU it never reads: an acclient skip and a session mismatch still bite, a busy GPU does not exist for it', async () => {
    const acclient = await preflight({ ...mainOpts(), run: async (cmd, args, t) => (cmd === 'tasklist.exe' ? { code: 0, stdout: 'Image Name   PID Session Name Session# Mem Usage\r\n=== == == == ==\r\nacclient.exe  15356 Console 1 235,200 K\r\n' } : mainRun(cmd, args, t)) });
    expect(acclient.reasons.join('\n')).toMatch(/acclient\.exe is running/);
    const wrongSession = await preflight({ ...mainOpts(), run: async (cmd, args, t) => (cmd === 'powershell.exe' && (args[2] ?? '').includes('SessionId') ? { code: 0, stdout: '1\r\n1\r\n2\r\n' } : mainRun(cmd, args, t)) });
    expect(wrongSession.errors.join('\n')).toMatch(/not the active console session/);
  });
  it('a stale idle reading still skips and PERF_GPU_BUSY_MAX_PCT does nothing on the main PC', async () => {
    const recent = await preflight({ ...mainOpts(), run: async (cmd, args, t) => (cmd === 'powershell.exe' && (args[2] ?? '').includes('GetLastInputInfo') ? { code: 0, stdout: '60\r\n' } : mainRun(cmd, args, t)) });
    expect(recent.reasons.join('\n')).toMatch(/Windows input 60 s ago/);
  });
});

// -- the floor key's GPU ---------------------------------------------------------------------------------------------

const CDP = fxJson('cdp-system-info.json');
const CIM_MAIN = { gpus: ['NVIDIA GeForce RTX 4080 SUPER', 'AMD Radeon(TM) Graphics'], drivers: ['32.0.16.1088', '32.0.11024.2'], edge: 'Edg/158.0.4370.61' };
/** The floor key of a main-PC-shaped machine (host 'bench-pc', the GPUs, drivers and Edge above), computed with origin/main's machineFingerprint before the key's inputs changed. The pin it replaces held the real host name; only the invented host differs. */
const MAIN_PC_KEY = '6a5bae43c1';

describe('the GPU part of the floor key', () => {
  it('parses the real CDP devices: real GPUs and driver versions, the Microsoft Basic Render Driver dropped', () => {
    expect(parseCdpGpuInfo(CDP)).toEqual({ gpus: ['NVIDIA GeForce RTX 4080 SUPER', 'AMD Radeon(TM) Graphics'], drivers: ['32.0.16.1088', '32.0.11024.2'] });
    expect(parseCdpGpuInfo((CDP as { result: unknown }).result), 'the bare result too').toEqual(parseCdpGpuInfo(CDP));
  });
  it('a software rasteriser is not a GPU, and a reply without devices is an error', () => {
    expect(parseCdpGpuInfo({ result: { gpu: { devices: [{ deviceString: 'Google SwiftShader', driverVersion: '1.0' }, { deviceString: 'llvmpipe (LLVM 15.0.7, 256 bits)', driverVersion: '' }] } } }).gpus).toEqual([]);
    expect(() => parseCdpGpuInfo({ result: {} })).toThrow(/no gpu.devices/);
    expect(() => parseCdpGpuInfo(null)).toThrow(/no gpu.devices/);
  });
  it('parses the real nvidia-smi identity line (its driver number is not the Windows driver version)', () => {
    expect(parseNvidiaSmiIdentity(fx('nvidia-smi-identity.txt'))).toEqual({ gpus: ['NVIDIA GeForce RTX 4080 SUPER'], drivers: ['610.88'] });
    expect(() => parseNvidiaSmiIdentity('no devices\r\n')).toThrow(/unusable identity line/);
  });

  it('resolveGpus takes the first source that names a real GPU, in order, and names the winner', async () => {
    const lines: string[] = [];
    const src = (name: GpuSourceDef['name'], r: () => Promise<{ gpus: string[]; drivers: string[] } | null>): GpuSourceDef => ({ name, read: r });
    const got = await resolveGpus([src('cim', async () => ({ gpus: [], drivers: [] })), src('cdp', async () => ({ gpus: ['GPU A'], drivers: ['1'] })), src('nvidia-smi', async () => ({ gpus: ['GPU B'], drivers: ['2'] }))], (l) => lines.push(l));
    expect(got).toEqual({ gpus: ['GPU A'], drivers: ['1'], source: 'cdp' });
    expect(lines.join('\n')).toMatch(/source: cdp/);
  });
  it('FAIL LOUDLY: no source names a GPU -> NoGpuError saying what each answered, never an unknown-gpu key', async () => {
    const err = await resolveGpus([
      { name: 'cim', read: async () => ({ gpus: [], drivers: [] }) },
      { name: 'cdp', read: async () => { throw new Error('no attached browser'); } },
      { name: 'nvidia-smi', read: async () => { throw new Error('ENOENT'); } },
    ]).then(() => null, (e: Error) => e);
    expect(err).toBeInstanceOf(NoGpuError);
    expect(err!.message).toMatch(/cim: no real GPU named; cdp: no attached browser; nvidia-smi: ENOENT/);
    expect(err!.message).not.toContain('unknown-gpu');
  });

  it('MAIN PC: machineInfo through CIM gives the same key as the floors on disk (golden from origin/main\'s code), and never calls CDP or nvidia-smi', async () => {
    let touched = 0;
    const m = await machineInfo([], { host: 'bench-pc', cim: async () => ({ ...CIM_MAIN }), cdp: async () => { touched++; return CDP; }, smi: async () => { touched++; return ''; } });
    expect(m.gpuSource).toBe('cim');
    expect(touched).toBe(0);
    expect(m.gpus).toEqual(CIM_MAIN.gpus);
    // the attached browser's version string is what nights record (Edg/...), and it comes from /json/version, not from CIM's installed-file version
    expect(machineFingerprint({ host: 'bench-pc', gpus: CIM_MAIN.gpus, drivers: CIM_MAIN.drivers, edge: CIM_MAIN.edge })).toBe(MAIN_PC_KEY);
  });
  it('the CDP reading of the main PC\'s own browser names the same GPUs and drivers as CIM, so even a CDP-sourced key equals the CIM key', () => {
    const c = parseCdpGpuInfo(CDP);
    expect(machineFingerprint({ host: 'bench-pc', gpus: c.gpus, drivers: c.drivers, edge: CIM_MAIN.edge })).toBe(MAIN_PC_KEY);
  });
  it('ALT PC: CIM denied (it returns nothing) falls to the attached browser, then to nvidia-smi', async () => {
    const viaCdp = await machineInfo(['--attach', 'http://127.0.0.1:9345'], { host: 'alt', cim: async () => ({ gpus: [], drivers: [], edge: null }), browserVersion: async () => CIM_MAIN.edge, cdp: async (ep) => { expect(ep).toBe('http://127.0.0.1:9345'); return CDP; }, smi: async () => { throw new Error('should not be asked'); } });
    expect(viaCdp.gpuSource).toBe('cdp');
    expect(viaCdp.gpus).toEqual(['NVIDIA GeForce RTX 4080 SUPER', 'AMD Radeon(TM) Graphics']);
    const viaSmi = await machineInfo([], { host: 'alt', cim: async () => ({ gpus: [], drivers: [], edge: CIM_MAIN.edge }), smi: async () => fx('nvidia-smi-identity.txt') });
    expect(viaSmi.gpuSource).toBe('nvidia-smi');
    expect(viaSmi.gpus).toEqual(['NVIDIA GeForce RTX 4080 SUPER']);
    expect(viaSmi.fingerprint).not.toBe(viaCdp.fingerprint);
  });
  it('FAIL LOUDLY: nothing names a GPU -> machineInfo rejects with NoGpuError instead of returning unknown-gpu', async () => {
    const p = machineInfo([], { host: 'alt', cim: async () => ({ gpus: [], drivers: [], edge: null }), smi: async () => { throw new Error('nvidia-smi.exe exited 127'); } });
    await expect(p).rejects.toBeInstanceOf(NoGpuError);
    await expect(p).rejects.toThrow(/cim: no real GPU named; cdp: no attached browser.*nvidia-smi: nvidia-smi\.exe exited 127/);
    // a software rasteriser in every source is the same refusal
    await expect(machineInfo(['--attach', 'http://127.0.0.1:9345'], { host: 'alt', cim: async () => ({ gpus: [], drivers: [], edge: null }), cdp: async () => ({ result: { gpu: { devices: [{ deviceString: 'Google SwiftShader', driverVersion: '5' }] } } }), smi: async () => '' })).rejects.toBeInstanceOf(NoGpuError);
  });
  it('FAIL LOUDLY: a CDP or nvidia-smi GPU without a driver version is not accepted (the key would not change on a driver update)', async () => {
    const noDriver = { result: { gpu: { devices: [{ deviceString: 'NVIDIA GeForce RTX 4080 SUPER', driverVersion: '' }] } } };
    expect(parseCdpGpuInfo(noDriver)).toEqual({ gpus: ['NVIDIA GeForce RTX 4080 SUPER'], drivers: [] });
    const cim = async () => ({ gpus: [], drivers: [], edge: CIM_MAIN.edge });
    const p = machineInfo(['--attach', 'http://127.0.0.1:9345'], { host: 'alt', cim, browserVersion: async () => CIM_MAIN.edge, cdp: async () => noDriver, smi: async () => 'NVIDIA GeForce RTX 4080 SUPER, \r\n' });
    await expect(p).rejects.toBeInstanceOf(NoGpuError);
    await expect(p).rejects.toThrow(/cdp: named NVIDIA GeForce RTX 4080 SUPER without a driver version.*nvidia-smi: named/);
    // one GPU of two without a driver is also refused
    const half = { result: { gpu: { devices: [{ deviceString: 'NVIDIA GeForce RTX 4080 SUPER', driverVersion: '32.0.16.1088' }, { deviceString: 'AMD Radeon(TM) Graphics', driverVersion: '' }] } } };
    const viaSmi = await machineInfo(['--attach', 'http://127.0.0.1:9345'], { host: 'alt', cim, browserVersion: async () => CIM_MAIN.edge, cdp: async () => half, smi: async () => fx('nvidia-smi-identity.txt') });
    expect(viaSmi.gpuSource, 'falls through to the source that has a driver').toBe('nvidia-smi');
    // a CIM reading keeps the old rule: the main PC's key is not reinterpreted
    const cimOnly = await machineInfo([], { host: 'h', cim: async () => ({ gpus: ['NVIDIA GeForce RTX 4080 SUPER'], drivers: [], edge: CIM_MAIN.edge }) });
    expect(cimOnly.gpuSource).toBe('cim');
  });
  it('FAIL LOUDLY: no browser version -> NoEdgeError instead of an unknown-edge key (main PC key unchanged when it is found)', async () => {
    // CIM gave the GPU but no Edge, and nothing is attached
    await expect(machineInfo([], { host: 'h', cim: async () => ({ ...CIM_MAIN, edge: null }) })).rejects.toBeInstanceOf(NoEdgeError);
    // the GPU came from nvidia-smi and nothing gave an Edge
    const p = machineInfo([], { host: 'alt', cim: async () => ({ gpus: [], drivers: [], edge: null }), smi: async () => fx('nvidia-smi-identity.txt') });
    await expect(p).rejects.toBeInstanceOf(NoEdgeError);
    await expect(p).rejects.toThrow(/no attached browser.*no floor is written/);
    // an attached browser that gives no version is the same refusal
    await expect(machineInfo(['--attach', 'http://127.0.0.1:9345'], { host: 'alt', cim: async () => ({ ...CIM_MAIN, edge: null }), browserVersion: async () => null })).rejects.toBeInstanceOf(NoEdgeError);
    // found: the key is the golden main-PC key
    const m = await machineInfo(['--attach', 'http://127.0.0.1:9345'], { host: 'bench-pc', cim: async () => ({ ...CIM_MAIN, edge: null }), browserVersion: async () => 'Edg/158.0.4370.61' });
    expect(m.fingerprint).toBe(MAIN_PC_KEY);
  });
});

// -- the crowd LAN allowance -----------------------------------------------------------------------------------------

describe('private-LAN addresses and the allowlist env', () => {
  it('accepts only RFC 1918 dotted-quad literals', () => {
    for (const ok of ['10.0.0.1', '10.255.255.255', '172.16.0.1', '172.31.255.254', '192.168.1.50', '192.168.0.0']) expect(isPrivateLanIPv4(ok), ok).toBe(true);
    for (const bad of ['8.8.8.8', '150.171.22.17', '172.15.0.1', '172.32.0.1', '192.169.1.1', '127.0.0.1', '169.254.1.1', '100.64.0.1', '0.0.0.0', '192.168.1', '192.168.1.256', '192.168.01.2', '192.168.1.50.3', 'localhost', 'play.example.com', '::1', 'fd00::1', '192.168.1.0/24', '192.168.1.*', ' 192.168.1.50', '']) expect(isPrivateLanIPv4(bad), JSON.stringify(bad)).toBe(false);
  });
  it('parses a comma list; unset or empty is nothing allowed; any bad entry throws the whole list', () => {
    expect(parseUpstreamAllowlist(undefined)).toEqual([]);
    expect(parseUpstreamAllowlist('  ')).toEqual([]);
    expect(parseUpstreamAllowlist('192.168.1.50')).toEqual(['192.168.1.50']);
    expect(parseUpstreamAllowlist('192.168.1.50, 10.0.0.5')).toEqual(['192.168.1.50', '10.0.0.5']);
    for (const bad of ['8.8.8.8', '192.168.1.50,8.8.8.8', 'stage.example.com', '192.168.1.0/24', '192.168.1.50,', '192.168.1.50;10.0.0.5', '*']) expect(() => parseUpstreamAllowlist(bad), bad).toThrow(/not a private-LAN IPv4/);
  });
});

describe('the bridge upstream, read from the bridge process', () => {
  it('mirrors resolveBridgeConfig for pinned, env-pinned, default and multi bridges', () => {
    const cases: Array<[string[], Record<string, string>]> = [
      [['9090', '192.168.1.50', '9000'], {}], [['9090'], { BRIDGE_TARGET: '192.168.1.9:9000' }], [['9090', '10.0.0.7'], { BRIDGE_TARGET: '192.168.1.9:9000' }],
      [[], {}], [['9090'], {}], [[], { BRIDGE_TARGET: 'ace.example.com:9000' }], [[], { BRIDGE_MODE: 'multi' }], [['9090', '192.168.1.50'], { BRIDGE_MODE: 'multi' }],
    ];
    for (const [argv, env] of cases) {
      const cfg = resolveBridgeConfig(argv, env);
      const mine = upstreamFromBridgeArgs(argv, env);
      expect(mine.host, JSON.stringify([argv, env])).toBe(cfg.mode === 'multi' ? null : cfg.aceHost);
    }
    expect(() => resolveBridgeConfig([], { BRIDGE_TARGET: 'nonsense' })).toThrow();
    expect(upstreamFromBridgeArgs([], { BRIDGE_TARGET: 'nonsense' }).host, 'a bridge that would not start has no upstream').toBeNull();
  });
  it('reads the real ss line and the real tsx-wrapped command line', () => {
    expect(listenersOf(BRIDGE_SS, 9399)).toEqual([{ addr: '127.0.0.1', pid: 26178 }]);
    expect(listenersOf(BRIDGE_SS, 9090)).toEqual([]);
    expect(listenersOf('', 9399)).toEqual([]);
    expect(singleLoopbackListener(BRIDGE_SS, 9399)).toEqual({ pid: 26178 });
    expect(bridgeScriptArgs(BRIDGE_CMD)).toEqual(['9399', '192.168.1.50', '9000']);
    expect(bridgeScriptArgs(['node', 'server.js', '9399'])).toBeNull();
  });
  it('F4: only a lone loopback listener names the bridge: two pids, a wildcard bind, a hidden pid and no listener all refuse', () => {
    const row = (addr: string, pid: number | null) => `LISTEN 0      511    ${addr}:9399 0.0.0.0:* ${pid === null ? '' : `users:(("node",pid=${pid},fd=32))`}`;
    const err = (ss: string): string => { const r = singleLoopbackListener(ss, 9399); return 'error' in r ? r.error : `PID ${r.pid}`; };
    expect(err([row('0.0.0.0', 5), row('127.0.0.1', 6)].join('\n'))).toMatch(/2 different processes.*5, 6/);
    expect(err([row('127.0.0.1', 5), row('[::1]', 6)].join('\n'))).toMatch(/2 different processes/);
    expect(err(row('0.0.0.0', 5))).toMatch(/bound to 0\.0\.0\.0, not loopback/);
    expect(err(row('*', 5))).toMatch(/bound to \*, not loopback/);
    expect(err(row('192.168.1.7', 5))).toMatch(/not loopback/);
    expect(err(row('127.0.0.1', null))).toMatch(/shows no pid/);
    expect(err('')).toMatch(/no process on this machine listens/);
    expect(err([row('127.0.0.1', 5), row('[::1]', 5)].join('\n')), 'one pid on both loopback families is one process').toBe('PID 5');
    // and discovery refuses through them
    const probe = (ss: string): UpstreamProbe => ({ ss: () => ss, cmdline: () => BRIDGE_CMD, environ: () => ({}) });
    expect(discoverBridgeUpstream('ws://127.0.0.1:9399', probe([row('0.0.0.0', 5), row('127.0.0.1', 6)].join('\n')))).toMatchObject({ host: null, source: expect.stringMatching(/2 different processes/) });
    expect(discoverBridgeUpstream('ws://127.0.0.1:9399', probe(row('0.0.0.0', 5)))).toMatchObject({ host: null });
  });
  it('F4: only the repo\'s ws-tcp-bridge script counts, not another project\'s bridge.js', () => {
    expect(bridgeScriptArgs(['node', '/srv/other/bridge.js', '9399', '8.8.8.8'])).toBeNull();
    expect(bridgeScriptArgs(['node', 'bridge.js', '9399'])).toBeNull();
    expect(bridgeScriptArgs(['node', 'services/ws-tcp-bridge/src/bridge.ts', '9399'])).toEqual(['9399']);
    expect(bridgeScriptArgs(['node', '/opt/dw/services/ws-tcp-bridge/dist/bridge.js', '9399', '10.0.0.4'])).toEqual(['9399', '10.0.0.4']);
    expect(bridgeScriptArgs(['node', 'C:\\dw\\services\\ws-tcp-bridge\\src\\bridge.ts', '1'])).toEqual(['1']);
    expect(bridgeScriptArgs(['node', 'services/not-ws-tcp-bridge/bridge.js', '1'])).toBeNull();
  });
  it('F1: /proc cmdline keeps an interior empty argument (only the trailing NUL terminator is dropped), so the host is read from the same slot as resolveBridgeConfig', () => {
    expect(splitCmdline('node\0services/ws-tcp-bridge/src/bridge.ts\x00\x008.8.8.8\x00')).toEqual(['node', 'services/ws-tcp-bridge/src/bridge.ts', '', '8.8.8.8']);
    expect(splitCmdline('a\0b\0')).toEqual(['a', 'b']);
    expect(splitCmdline('')).toEqual([]);
    const cmd = splitCmdline('node\0services/ws-tcp-bridge/src/bridge.ts\x00\x008.8.8.8\x00');
    const args = bridgeScriptArgs(cmd)!;
    expect(args).toEqual(['', '8.8.8.8']);
    const env = { BRIDGE_PORT: '9399' };
    const real = resolveBridgeConfig(args, env);
    expect(real.aceHost, 'the real resolver reads the host from argv[1]').toBe('8.8.8.8');
    const mine = discoverBridgeUpstream('ws://127.0.0.1:9399', { ss: () => BRIDGE_SS, cmdline: () => cmd, environ: () => env });
    expect(mine.host).toBe(real.aceHost);
    expect(crowdUpstreamError('ws://127.0.0.1:9399', { env: { PERF_HOST: 'alt', [CROWD_ALLOW_UPSTREAM_ENV]: '192.168.1.50' }, probe: { ss: () => BRIDGE_SS, cmdline: () => cmd, environ: () => env }, log: () => undefined })).toMatch(/neither loopback nor a private-LAN/);
  });
  it('F1: the real /proc probe splits a live process the same way (an empty argument survives)', async () => {
    const child = spawn(process.execPath, ['-e', 'setTimeout(()=>{},20000)', '', '8.8.8.8'], { stdio: 'ignore' });
    try {
      const got = realUpstreamProbe.cmdline(child.pid!);
      expect(got?.slice(-3)).toEqual(['setTimeout(()=>{},20000)', '', '8.8.8.8']);
    } finally { child.kill('SIGKILL'); }
  });
  const probeFor = (over: Partial<UpstreamProbe> = {}): UpstreamProbe => ({ ss: () => BRIDGE_SS, cmdline: () => BRIDGE_CMD, environ: () => ({}), ...over });
  it('discovers the upstream from the real fixtures, and says why it cannot when it cannot', () => {
    expect(discoverBridgeUpstream('ws://127.0.0.1:9399', probeFor())).toEqual({ host: '192.168.1.50', source: 'pid 26178: argv[1] 192.168.1.50' });
    expect(discoverBridgeUpstream('ws://127.0.0.1:9399', probeFor({ ss: () => null })).host).toBeNull();
    expect(discoverBridgeUpstream('ws://127.0.0.1:9399', probeFor({ ss: () => '' })).source).toMatch(/Windows side/);
    expect(discoverBridgeUpstream('ws://127.0.0.1:9399', probeFor({ cmdline: () => ['/usr/bin/python3', 'x.py'] })).source).toMatch(/not a ws-tcp-bridge/);
    expect(discoverBridgeUpstream('ws://127.0.0.1:9399', probeFor({ cmdline: () => null })).host).toBeNull();
    expect(discoverBridgeUpstream('ws://127.0.0.1:9399', probeFor({ environ: () => null })).host).toBeNull();
    expect(discoverBridgeUpstream('not a url', probeFor()).host).toBeNull();
    expect(discoverBridgeUpstream('ws://127.0.0.1:9399', probeFor({ cmdline: () => [...BRIDGE_CMD.slice(0, 6), '9399'], environ: () => ({ BRIDGE_TARGET: '10.0.0.8:9000' }) })).host, 'BRIDGE_TARGET with no argv[1]').toBe('10.0.0.8');
  });
});

describe('judging an upstream', () => {
  const up = (host: string | null) => ({ host, source: 'test' });
  it('loopback is the alt PC\'s own ACE; a listed private-LAN literal is the allowance', () => {
    expect(judgeUpstream(up('127.0.0.1'), [])).toMatchObject({ ok: true, how: 'loopback' });
    expect(judgeUpstream(up('localhost'), [])).toMatchObject({ ok: true, how: 'loopback' });
    expect(judgeUpstream(up('192.168.1.50'), ['192.168.1.50'])).toMatchObject({ ok: true, how: 'allowlisted' });
  });
  it('REFUSES a public address, a private one that is not listed, a hostname, IPv6 and an unknown upstream', () => {
    for (const h of ['8.8.8.8', '150.171.22.17', '203.0.113.9']) expect(judgeUpstream(up(h), ['192.168.1.50']), h).toMatchObject({ ok: false });
    expect(judgeUpstream(up('192.168.1.51'), ['192.168.1.50'])).toMatchObject({ ok: false, reason: expect.stringMatching(/does not list/) });
    // F5: the allowlist is an exact match, never a prefix (192.168.1.1 does not admit 192.168.1.10 or .100)
    for (const h of ['192.168.1.10', '192.168.1.100', '192.168.1.1']) {
      const v = judgeUpstream(up(h), ['192.168.1.1']);
      expect(v.ok, h).toBe(h === '192.168.1.1');
    }
    expect(judgeUpstream(up('192.168.1.10'), ['192.168.1.1'])).toMatchObject({ ok: false, reason: expect.stringMatching(/does not list/) });
    expect(judgeUpstream(up('10.0.0.50'), ['10.0.0.5'])).toMatchObject({ ok: false });
    expect(judgeUpstream(up('192.168.1.50'), [])).toMatchObject({ ok: false });
    expect(judgeUpstream(up('ace.stage.example.com'), ['192.168.1.50'])).toMatchObject({ ok: false, reason: expect.stringMatching(/never resolved/) });
    expect(judgeUpstream(up('fd00::50'), ['192.168.1.50'])).toMatchObject({ ok: false });
    expect(judgeUpstream(up(null), ['192.168.1.50'])).toMatchObject({ ok: false, reason: expect.stringMatching(/cannot be determined/) });
  });
});

describe('the crowd gate in alt mode', () => {
  const probeFor = (host: string): UpstreamProbe => ({ ss: () => BRIDGE_SS, cmdline: () => BRIDGE_CMD.map((a) => (a === '192.168.1.50' ? host : a)), environ: () => ({}) });
  const altEnv = (allow: string | undefined): NodeJS.ProcessEnv => ({ PERF_HOST: 'alt', ...(allow === undefined ? {} : { [CROWD_ALLOW_UPSTREAM_ENV]: allow }) });
  const BRIDGE = 'ws://127.0.0.1:9399';
  it('an allowlisted LAN upstream passes and the allowance is logged on EVERY use', () => {
    const log: string[] = [];
    const o = { env: altEnv('192.168.1.50'), probe: probeFor('192.168.1.50'), log: (l: string) => log.push(l) };
    expect(crowdUpstreamError(BRIDGE, o)).toBeNull();
    expect(crowdUpstreamError(BRIDGE, o)).toBeNull();
    expect(log).toHaveLength(2);
    expect(log[0]).toMatch(/LAN allowance used: bridge ws:\/\/127\.0\.0\.1:9399 forwards to 192\.168\.1\.50 \(listed in PERF_CROWD_ALLOW_UPSTREAM; pid 26178/);
  });
  it('REFUSES: a public IP, a non-listed LAN IP, a hostname, no allowlist at all, a bad allowlist, an unreadable bridge', () => {
    const refuse = (host: string, allow: string | undefined, p?: UpstreamProbe): string => {
      const log: string[] = [];
      const e = crowdUpstreamError(BRIDGE, { env: altEnv(allow), probe: p ?? probeFor(host), log: (l) => log.push(l) });
      expect(log, 'a refusal logs no allowance').toEqual([]);
      return e ?? 'ALLOWED';
    };
    expect(refuse('8.8.8.8', '192.168.1.50')).toMatch(/neither loopback nor a private-LAN/);
    expect(refuse('192.168.1.77', '192.168.1.50')).toMatch(/does not list/);
    expect(refuse('stage.dreamweave.example', '192.168.1.50')).toMatch(/never resolved/);
    expect(refuse('192.168.1.50', undefined)).toMatch(/does not list/);
    expect(refuse('192.168.1.50', '8.8.8.8')).toMatch(/not a private-LAN IPv4/);
    expect(refuse('192.168.1.50', '192.168.1.50', { ss: () => '', cmdline: () => null, environ: () => null })).toMatch(/cannot be determined/);
    expect(crowdUpstreamError(null, { env: altEnv('192.168.1.50'), probe: probeFor('192.168.1.50') })).toMatch(/bridge URL is unknown/);
  });
  it('a loopback upstream passes with no allowlist (the alt PC\'s own ACE)', () => {
    expect(crowdUpstreamError(BRIDGE, { env: altEnv(undefined), probe: probeFor('127.0.0.1'), log: () => undefined })).toBeNull();
  });
  it('the main PC is not gated: no probe is read, whatever the upstream and the allowlist env say', () => {
    const boom: UpstreamProbe = { ss: () => { throw new Error('probe must not run on the main PC'); }, cmdline: () => null, environ: () => null };
    expect(crowdUpstreamError(BRIDGE, { env: {}, probe: boom })).toBeNull();
    expect(crowdUpstreamError(BRIDGE, { env: { [CROWD_ALLOW_UPSTREAM_ENV]: '8.8.8.8' }, probe: boom })).toBeNull();
    expect(crowdUpstreamError(BRIDGE, { env: { PERF_HOST: 'main', [CROWD_ALLOW_UPSTREAM_ENV]: '192.168.1.50' }, probe: boom })).toBeNull();
  });

  describe('through assertLocalCrowdTarget and assertLocalCrowdPage', () => {
    const saved = process.env.PERF_HOST;
    afterEach(() => { __setCrowdUpstreamOptsForTests(null); if (saved === undefined) delete process.env.PERF_HOST; else process.env.PERF_HOST = saved; });
    const pageFor = (bridge: string | null, href: string | null = null): PerfPage => ({ evaluate: async () => ({ bridge, href }), waitForTimeout: async () => undefined }) as unknown as PerfPage;
    const url = (bridge: string): string => `http://127.0.0.1:3215/?ace&bridge=${encodeURIComponent(bridge)}&account=perf&password=pw`;
    const useAlt = (allow: string | undefined, host: string): void => { __setCrowdUpstreamOptsForTests({ env: altEnv(allow), probe: probeFor(host), log: () => undefined }); };

    it('accepts a loopback bridge to an allowlisted LAN ACE, on the URL and on the page', async () => {
      useAlt('192.168.1.50', '192.168.1.50');
      expect(() => assertLocalCrowdTarget(url(BRIDGE))).not.toThrow();
      await expect(assertLocalCrowdPage(pageFor(BRIDGE))).resolves.toBeUndefined();
      await expect(assertLocalCrowdPage(pageFor(null, url(BRIDGE))), 'the page URL\'s bridge= when the page holds no connection').resolves.toBeUndefined();
    });
    it('refuses a public upstream and a non-listed LAN upstream, with CrowdTargetError and no override', async () => {
      for (const host of ['8.8.8.8', '192.168.1.77']) {
        useAlt('192.168.1.50', host);
        expect(() => assertLocalCrowdTarget(url(BRIDGE)), host).toThrow(CrowdTargetError);
        await expect(assertLocalCrowdPage(pageFor(BRIDGE)), host).rejects.toThrow(CrowdTargetError);
      }
    });
    it('a NON-loopback bridge is still refused in alt mode, even when its address is on the allowlist (the bridge must be loopback to the browser)', async () => {
      useAlt('192.168.1.50', '192.168.1.50');
      expect(() => assertLocalCrowdTarget(url('ws://192.168.1.50:9090'))).toThrow(CrowdTargetError);
      await expect(assertLocalCrowdPage(pageFor('ws://192.168.1.50:9090'))).rejects.toThrow(/points at "192\.168\.1\.50"/);
    });
    it('a stage or prod bridge is refused exactly as before', () => {
      useAlt('192.168.1.50', '192.168.1.50');
      expect(() => assertLocalCrowdTarget(url('wss://stage.example.com/ws'))).toThrow(CrowdTargetError);
    });
    it('the main PC default is untouched: a loopback bridge passes without any upstream read', async () => {
      delete process.env.PERF_HOST;
      __setCrowdUpstreamOptsForTests({ env: {}, probe: { ss: () => { throw new Error('must not probe'); }, cmdline: () => null, environ: () => null } });
      expect(() => assertLocalCrowdTarget(url(BRIDGE))).not.toThrow();
      await expect(assertLocalCrowdPage(pageFor(BRIDGE))).resolves.toBeUndefined();
      expect(() => assertLocalCrowdTarget(url('ws://192.168.1.50:9090'))).toThrow(CrowdTargetError);
    });
  });
});

describe('Chrome as a lab browser: the floor key', () => {
  /** Computed by running origin/main's machineFingerprint (tools/lib/perf-floor.ts at 626b67f2, before this change) on host 'bench-pc', CIM_MAIN's GPUs and drivers. */
  const GOLDEN_EDGE_ATTACHED = '6a5bae43c1';
  const GOLDEN_EDGE_INSTALLED = '201b100373';
  const cimInstalled = async (v: string) => ({ gpus: CIM_MAIN.gpus, drivers: CIM_MAIN.drivers, edge: v });
  it('EDGE: the default and --browser edge give exactly origin/main\'s keys, attached and from the installed version', async () => {
    const attached = await machineInfo(['--attach', 'http://127.0.0.1:9345'], { host: 'bench-pc', cim: () => cimInstalled('158.0.4370.61'), browserVersion: async () => 'Edg/158.0.4370.61' });
    expect(attached.fingerprint).toBe(GOLDEN_EDGE_ATTACHED);
    expect(attached.edge).toBe('Edg/158.0.4370.61');
    for (const argv of [[], ['--browser', 'edge']]) {
      const m = await machineInfo(argv, { host: 'bench-pc', cim: () => cimInstalled('158.0.4370.61') });
      expect(m.fingerprint, argv.join(' ')).toBe(GOLDEN_EDGE_INSTALLED);
      expect(m.edge).toBe('158.0.4370.61');
    }
  });
  it('CHROME: a Chrome key never equals an Edge key for the same host, GPU, drivers and version number, attached or installed', async () => {
    const ver = '158.0.4370.61';
    const cAtt = await machineInfo(['--browser', 'chrome', '--attach', 'http://127.0.0.1:9345'], { host: 'bench-pc', cim: () => cimInstalled(ver), browserVersion: async () => `Chrome/${ver}` });
    const cIns = await machineInfo(['--browser', 'chrome'], { host: 'bench-pc', cim: () => cimInstalled(ver) });
    expect(cAtt.edge).toBe(`Chrome/${ver}`);
    expect(cIns.edge).toBe(`Chrome/${ver}`);
    expect(cAtt.fingerprint).toBe(cIns.fingerprint);
    expect(new Set([cAtt.fingerprint, GOLDEN_EDGE_ATTACHED, GOLDEN_EDGE_INSTALLED]).size).toBe(3);
    // new headless reports HeadlessChrome: the same key as a headed Chrome
    const head = await machineInfo(['--browser', 'chrome', '--attach', 'http://127.0.0.1:9345'], { host: 'bench-pc', cim: () => cimInstalled(ver), browserVersion: async () => `HeadlessChrome/${ver}` });
    expect(head.fingerprint).toBe(cAtt.fingerprint);
  });
  it('the installed-version fallback asks for chrome.exe, not msedge.exe', async () => {
    const { MACHINE_PS, MACHINE_PS_CHROME } = await import('../tools/perf-ab.ts');
    expect(MACHINE_PS_CHROME).toMatch(/Google\\Chrome\\Application\\chrome\.exe/);
    expect(MACHINE_PS_CHROME).not.toMatch(/msedge/);
    expect(MACHINE_PS).toMatch(/msedge\.exe/);
  });
  it('a --browser flag that disagrees with the attached browser is refused, not silently picked; bad values are usage errors', async () => {
    const att = ['--attach', 'http://127.0.0.1:9345'];
    await expect(machineInfo(['--browser', 'chrome', ...att], { host: 'h', cim: () => cimInstalled('1'), browserVersion: async () => 'Edg/158.0.4370.61' })).rejects.toBeInstanceOf(BrowserMismatchError);
    await expect(machineInfo(att, { host: 'h', cim: () => cimInstalled('1'), browserVersion: async () => 'Chrome/158.0.1' })).rejects.toBeInstanceOf(BrowserMismatchError);
    await expect(machineInfo(['--browser', 'firefox'], { host: 'h', cim: () => cimInstalled('1') })).rejects.toThrow(/--browser must be edge or chrome/);
    expect(() => perfAbParseArgs(['--base', 'a', '--cand', 'b', '--browser', 'chrome'])).not.toThrow();
    expect(() => perfAbParseArgs(['--base', 'a', '--cand', 'b', '--browser', 'firefox'])).toThrow(/--browser must be edge or chrome/);
  });
});

// -- the Edge launcher -----------------------------------------------------------------------------------------------

const PROC_INFO = fxJson('cdp-process-info.json');
function edgeOpts(over: Partial<EdgeOptions> = {}): EdgeOptions {
  return { machine: 'main', port: 9345, profile: 'dw-perf', profileRoot: 'C:\\Users\\x\\AppData\\Local\\Temp', browser: 'edge', edgeExe: '/mnt/c/Program Files (x86)/Microsoft/Edge/Application/msedge.exe', window: '1280,800', waitS: 6, dryRun: false, json: false, ...over };
}
interface FakeEdge { records: Map<number, EdgeRecord>; commandLine: string; deps: EdgeDeps; launched: Array<{ exe: string; args: string[] }>; killedWin: number[]; logs: string[]; sleeps: number[]; closes: number }
/** `upAtPoll`: the CDP poll (1-based, counted after the launch) from which the port answers (default 1; Infinity = never). `busy`: something answers before any launch. */
const OWNED_PROFILE = 'C:\\Users\\x\\AppData\\Local\\Temp\\dw-perf';
const OWNED_CL = `"C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe" --headless=new --remote-debugging-port=9345 --user-data-dir=${OWNED_PROFILE} --window-size=1280,800`;
const OWNED_REC: EdgeRecord = { pid: 33444, port: 9345, profileWin: OWNED_PROFILE, launcherPid: 4242, startedAt: '2026-12-07T00:00:00Z' };
/** A fake whose port-9345 Edge this tool started (a launch record, and a command line that matches it). */
function ownedEdge(over: Partial<EdgeRecord> = {}, cl?: string): FakeEdge {
  const f = fakeEdge();
  f.records.set(9345, { ...OWNED_REC, ...over });
  if (cl !== undefined) f.commandLine = cl;
  return f;
}
function fakeEdge(o: { upAtPoll?: number; busy?: boolean; launcherExitsAfterPolls?: number; noRoot?: boolean; noExe?: boolean; pidFails?: boolean } = {}): FakeEdge {
  const f: FakeEdge = { records: new Map(), commandLine: OWNED_CL, deps: undefined as unknown as EdgeDeps, launched: [], killedWin: [], logs: [], sleeps: [], closes: 0 };
  let polls = 0, started = false;
  f.deps = {
    launch: (exe, args) => { f.launched.push({ exe, args }); started = true; return { pid: 4242, kill: () => undefined, exited: () => o.launcherExitsAfterPolls !== undefined && polls >= o.launcherExitsAfterPolls }; },
    answers: async () => {
      if (o.busy) return true;
      if (!started) return false;
      polls++;
      return polls >= (o.upAtPoll ?? 1);
    },
    browserPid: async () => { if (o.pidFails) throw new Error('boom'); return browserPidFrom(PROC_INFO); },
    commandLine: async () => f.commandLine,
    readRecord: (port) => f.records.get(port) ?? null,
    writeRecord: (rec) => { f.records.set(rec.port, rec); },
    removeRecord: (port) => { f.records.delete(port); },
    closeBrowser: async () => { f.closes++; },
    killWindowsPid: (pid) => { f.killedWin.push(pid); },
    defaultProfileRoot: () => (o.noRoot ? null : 'C:\\Users\\x\\AppData\\Local\\Temp'),
    exeExists: () => !o.noExe,
    sleep: async (ms) => { f.sleeps.push(ms); },
    log: (l) => f.logs.push(l),
  };
  return f;
}

describe('the Edge launcher', () => {
  it('builds the lab\'s flags: headless, real GPU, muted, debugging port, profile, window, pointer settings', () => {
    expect(edgeArgs({ port: 9345, window: '1280,800' }, 'C:\\T\\dw-perf')).toEqual([
      '--headless=new', '--ignore-gpu-blocklist', '--use-angle=d3d11', '--mute-audio', '--remote-debugging-port=9345', '--user-data-dir=C:\\T\\dw-perf', '--window-size=1280,800',
      '--blink-settings=primaryPointerType=4,availablePointerTypes=4,primaryHoverType=2,availableHoverTypes=2',
    ]);
    expect(edgeArgs({ port: 9345, window: '1280,800' }, 'x')).toContain('--mute-audio');
    expect(profileWinPath('C:\\Users\\x\\Temp\\', 'dw-perf')).toBe('C:\\Users\\x\\Temp\\dw-perf');
  });
  it('parses arguments; the machine is required and never guessed; the alt PC waits longer by default', () => {
    expect(() => parseEdgeArgs([])).toThrow(/--machine main\|alt is required/);
    expect(() => parseEdgeArgs(['--machine', 'both'])).toThrow(/--machine/);
    expect(parseEdgeArgs(['--machine', 'main'])).toMatchObject({ port: 9345, profile: 'dw-perf', waitS: 60, window: '1280,800', edgeExe: '/mnt/c/Program Files (x86)/Microsoft/Edge/Application/msedge.exe' });
    expect(parseEdgeArgs(['--machine', 'alt']).waitS).toBe(180);
    expect(parseEdgeArgs(['--machine', 'alt', '--wait-s', '30', '--port', '9400', '--profile', 'p1', '--json', '--dry-run'])).toMatchObject({ waitS: 30, port: 9400, profile: 'p1', json: true, dryRun: true });
    for (const bad of [['--port', '80'], ['--port', 'x'], ['--profile', '../x'], ['--profile', 'a b'], ['--window-size', '12'], ['--profile-root', '/tmp'], ['--wait-s', '0'], ['--bogus'], ['stray'], ['--port']]) {
      expect(() => parseEdgeArgs(['--machine', 'main', ...bad]), bad.join(' ')).toThrow();
    }
  });
  it('reads the browser pid from the real getProcessInfo reply and refuses a reply without one', () => {
    expect(browserPidFrom(PROC_INFO)).toBe(33444);
    expect(() => browserPidFrom({ result: { processInfo: [{ type: 'renderer', id: 5 }] } })).toThrow(/no browser process/);
    expect(() => browserPidFrom({})).toThrow(/no browser process/);
  });

  it('starts Edge, waits for CDP and returns the browser pid', async () => {
    const f = fakeEdge({ upAtPoll: 3 });
    const r = await startEdge(edgeOpts(), f.deps);
    expect(r).toMatchObject({ code: EXIT_UP, pid: 33444, launcherPid: 4242, endpoint: 'http://127.0.0.1:9345', profileWin: 'C:\\Users\\x\\AppData\\Local\\Temp\\dw-perf' });
    expect(f.launched).toHaveLength(1);
    expect(f.launched[0]!.args).toEqual(edgeArgs({ port: 9345, window: '1280,800' }, 'C:\\Users\\x\\AppData\\Local\\Temp\\dw-perf'));
    expect(f.sleeps.length, 'it polled with retries before CDP answered').toBe(2);
  });
  it('never attaches to an Edge it did not start: a port that already answers exits 10 and launches nothing', async () => {
    const f = fakeEdge({ busy: true });
    const r = await startEdge(edgeOpts(), f.deps);
    expect(r.code).toBe(EXIT_PORT_BUSY);
    expect(f.launched).toEqual([]);
  });
  it('CDP never answers: exit 3 after the wait, naming stop --port; a launcher that dies is exit 3 at once', async () => {
    const slow = fakeEdge({ upAtPoll: Infinity });
    const r = await startEdge(edgeOpts({ waitS: 6 }), slow.deps);
    expect(r.code).toBe(EXIT_NO_CDP);
    expect(r.message).toMatch(/within 6 s.*stop --port 9345/);
    const dead = fakeEdge({ upAtPoll: Infinity, launcherExitsAfterPolls: 2 });
    const d = await startEdge(edgeOpts({ waitS: 60 }), dead.deps);
    expect(d.code).toBe(EXIT_NO_CDP);
    expect(d.message).toMatch(/launcher exited/);
    expect(dead.sleeps.length, 'it did not wait out the clock').toBeLessThan(5);
  });
  it('a missing profile root, a missing Edge exe and an unreadable pid are reported, not guessed', async () => {
    expect((await startEdge(edgeOpts({ profileRoot: null }), fakeEdge({ noRoot: true }).deps)).code).toBe(EXIT_START_FAILED);
    const noExe = fakeEdge({ noExe: true });
    expect((await startEdge(edgeOpts(), noExe.deps)).code).toBe(EXIT_START_FAILED);
    expect(noExe.launched).toEqual([]);
    const nopid = await startEdge(edgeOpts(), fakeEdge({ pidFails: true }).deps);
    expect(nopid.code).toBe(EXIT_NO_CDP);
    expect(nopid.message).toMatch(/process id could not be read/);
  });
  it('--dry-run launches nothing', async () => {
    const f = fakeEdge();
    const r = await startEdge(edgeOpts({ dryRun: true }), f.deps);
    expect(r.code).toBe(EXIT_UP);
    expect(r.message).toMatch(/DRY RUN: .*--remote-debugging-port=9345/);
    expect(f.launched).toEqual([]);
  });

  it('start writes the launch record stop later proves ownership against (pid, port, profile)', async () => {
    const f = fakeEdge({ upAtPoll: 2 });
    expect((await startEdge(edgeOpts(), f.deps)).code).toBe(EXIT_UP);
    expect(f.records.get(9345)).toMatchObject({ pid: 33444, port: 9345, profileWin: OWNED_PROFILE, launcherPid: 4242 });
    const dead = fakeEdge({ upAtPoll: Infinity, launcherExitsAfterPolls: 2 });
    await startEdge(edgeOpts(), dead.deps);
    expect(dead.records.size, 'a launcher that died leaves no record').toBe(0);
  });
  it('stop: a quiet port is already stopped; an Edge it started gets Browser.close first and no kill when that works', async () => {
    const none = fakeEdge();
    none.records.set(9345, OWNED_REC);
    expect((await stopEdge(9345, 'dw-perf', none.deps)).message).toMatch(/already stopped/);
    expect(none.records.size, 'a stale record is dropped').toBe(0);
    let alive = true;
    const f = ownedEdge();
    f.deps.answers = async () => alive;
    f.deps.closeBrowser = async () => { f.closes++; alive = false; };
    const r = await stopEdge(9345, 'dw-perf', f.deps);
    expect(r.code).toBe(EXIT_UP);
    expect(f.closes).toBe(1);
    expect(f.killedWin).toEqual([]);
    expect(f.records.size).toBe(0);
  });
  it('stop: when Browser.close does not stop a verified Edge, its browser pid is ended, and a port that still answers is exit 3', async () => {
    let alive = true;
    const f = ownedEdge();
    f.deps.answers = async () => alive;
    f.deps.killWindowsPid = (pid) => { f.killedWin.push(pid); alive = false; };
    const r = await stopEdge(9345, 'dw-perf', f.deps);
    expect(r.code).toBe(EXIT_UP);
    expect(f.killedWin).toEqual([33444]);
    const stuck = ownedEdge();
    stuck.deps.answers = async () => true;
    expect((await stopEdge(9345, 'dw-perf', stuck.deps)).code).toBe(EXIT_NO_CDP);
  });
  it('--browser chrome picks the Chrome exe, stays overridable, and the Edge defaults are unchanged', () => {
    expect(parseEdgeArgs(['--machine', 'main'])).toMatchObject({ browser: 'edge', edgeExe: '/mnt/c/Program Files (x86)/Microsoft/Edge/Application/msedge.exe' });
    expect(parseEdgeArgs(['--machine', 'main', '--browser', 'edge']).edgeExe).toMatch(/msedge\.exe$/);
    expect(parseEdgeArgs(['--machine', 'main', '--browser', 'chrome'])).toMatchObject({ browser: 'chrome', edgeExe: CHROME_EXE_WSL });
    expect(CHROME_EXE_WSL).toBe('/mnt/c/Program Files/Google/Chrome/Application/chrome.exe');
    expect(parseEdgeArgs(['--machine', 'main', '--browser', 'chrome', '--edge-exe', '/x/c.exe']).edgeExe).toBe('/x/c.exe');
    expect(parseEdgeArgs(['--machine', 'main', '--browser', 'chrome', '--browser-exe', '/x/d.exe']).edgeExe).toBe('/x/d.exe');
    expect(() => parseEdgeArgs(['--machine', 'main', '--browser', 'firefox'])).toThrow(/--browser must be edge or chrome/);
    expect(() => parseEdgeArgs(['--machine', 'main', '--edge-exe', '/a', '--browser-exe', '/b'])).toThrow(/same option/);
  });
  it('CHROME start: launches chrome.exe with the same flags, records browser chrome; an Edge start records nothing new', async () => {
    const c = fakeEdge();
    const r = await startEdge(edgeOpts({ browser: 'chrome', edgeExe: CHROME_EXE_WSL }), c.deps);
    expect(r.code).toBe(EXIT_UP);
    expect(c.launched[0]!.exe).toBe(CHROME_EXE_WSL);
    expect(c.launched[0]!.args).toEqual(edgeArgs({ port: 9345, window: '1280,800' }, 'C:\\Users\\x\\AppData\\Local\\Temp\\dw-perf'));
    expect(c.records.get(9345)!.browser).toBe('chrome');
    const e = fakeEdge();
    await startEdge(edgeOpts(), e.deps);
    expect('browser' in e.records.get(9345)!).toBe(false);
  });
  it('stop PROOF follows the record: a Chrome record accepts a Chrome command line and refuses an Edge one, and the reverse', async () => {
    const CHROME_CL = OWNED_CL.replace('"C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe"', '"C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe"');
    expect(CHROME_CL).toContain('chrome.exe');
    expect(commandLineMismatch(CHROME_CL, 9345, OWNED_PROFILE, 'chrome')).toBeNull();
    expect(commandLineMismatch(OWNED_CL, 9345, OWNED_PROFILE, 'chrome')).toMatch(/starts Edge, the launch record is for Chrome/);
    expect(commandLineMismatch(CHROME_CL, 9345, OWNED_PROFILE)).toMatch(/starts Chrome, the launch record is for Edge/);
    expect(commandLineMismatch(OWNED_CL, 9345, OWNED_PROFILE)).toBeNull();
    expect(commandLineMismatch('"x\\other.exe" --remote-debugging-port=9345 --user-data-dir=' + OWNED_PROFILE, 9345, OWNED_PROFILE, 'chrome')).toMatch(/neither Chrome nor Edge/);
    const run = async (rec: Partial<EdgeRecord>, cl: string) => {
      const f = ownedEdge(rec, cl);
      f.deps.answers = async () => true;
      const r = await stopEdge(9345, 'dw-perf', f.deps);
      return { r, f };
    };
    const ok = await run({ browser: 'chrome' }, CHROME_CL);
    expect(ok.f.closes).toBe(1);
    const bad = await run({ browser: 'chrome' }, OWNED_CL);
    expect(bad.r.code).toBe(EXIT_PORT_BUSY);
    expect(bad.r.message).toMatch(/the Chrome on port 9345 is not provably the one perf-edge started.*nothing was closed or killed/);
    expect(bad.f.closes).toBe(0);
    expect(bad.f.killedWin).toEqual([]);
    const rev = await run({}, CHROME_CL);
    expect(rev.r.code).toBe(EXIT_PORT_BUSY);
    expect(rev.f.closes).toBe(0);
  });
  it('F2 stop REFUSES an Edge it cannot prove it started: nothing is closed or killed', async () => {
    const cases: Array<[string, FakeEdge, string?]> = [
      ['no launch record', fakeEdge()],
      ['a record for another port', ownedEdge({ port: 9400 })],
      ['a record for another profile', ownedEdge({ profileWin: 'C:\\T\\somebody-else' })],
      ['another browser pid than the record', ownedEdge({ pid: 11111 })],
      ['a command line on another port', ownedEdge({}, OWNED_CL.replace('9345', '9346'))],
      ['a command line with another profile', ownedEdge({}, OWNED_CL.replace('dw-perf', 'dw-owner'))],
      ['a command line with no user-data-dir', ownedEdge({}, '"msedge.exe" --remote-debugging-port=9345')],
      ['a port number that only starts like ours', ownedEdge({}, OWNED_CL.replace('9345', '93450'))],
    ];
    for (const [why, f] of cases) {
      f.deps.answers = async () => true;
      const r = await stopEdge(9345, 'dw-perf', f.deps);
      expect(r.code, why).toBe(EXIT_PORT_BUSY);
      expect(r.message, why).toMatch(/not provably the one perf-edge started.*nothing was closed or killed/);
      expect(f.closes, why).toBe(0);
      expect(f.killedWin, why).toEqual([]);
    }
    // the profile asked for must also be the recorded one
    const f = ownedEdge();
    f.deps.answers = async () => true;
    expect((await stopEdge(9345, 'dw-other', f.deps)).code).toBe(EXIT_PORT_BUSY);
    expect(f.closes).toBe(0);
    // the browser's pid or command line cannot be read: refuse, do not guess
    const blind = ownedEdge();
    blind.deps.answers = async () => true;
    blind.deps.commandLine = async () => { throw new Error('no commandLine'); };
    expect((await stopEdge(9345, 'dw-perf', blind.deps)).code).toBe(EXIT_PORT_BUSY);
    expect(blind.closes + blind.killedWin.length).toBe(0);
  });
  it('CHROME record: every write (the pid:null one too) carries browser chrome, the REAL files round-trip it, an unknown browser reads as edge, and Edge writes never carry the field', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'perf-edge-chrome-rec-'));
    try {
      const real = realEdgeDeps(dir);
      real.writeRecord({ ...OWNED_REC, browser: 'chrome' });
      expect(real.readRecord(9345)).toEqual({ ...OWNED_REC, browser: 'chrome' });
      writeFileSync(join(dir, '9348.json'), JSON.stringify({ ...OWNED_REC, port: 9348, browser: 'firefox' }));
      expect(real.readRecord(9348), 'an unknown browser reads back with no browser key (edge, the strict side)').toEqual({ ...OWNED_REC, port: 9348 });
      const writes: EdgeRecord[] = [];
      const c = fakeEdge();
      c.deps.writeRecord = (rec) => { writes.push(rec); c.records.set(rec.port, rec); };
      expect((await startEdge(edgeOpts({ browser: 'chrome', edgeExe: CHROME_EXE_WSL }), c.deps)).code).toBe(EXIT_UP);
      expect(writes.map((w) => w.pid === null)).toEqual([true, false]);
      for (const w of writes) expect(w.browser, `pid ${w.pid}`).toBe('chrome');
      const ew: EdgeRecord[] = [];
      const e = fakeEdge();
      e.deps.writeRecord = (rec) => { ew.push(rec); };
      await startEdge(edgeOpts(), e.deps);
      expect(ew.length).toBe(2);
      for (const w of ew) expect('browser' in w).toBe(false);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });
  it('--json names the browser for chrome and carries no browser key for Edge', async () => {
    const lines: string[] = [];
    expect(await edgeMain(['--machine', 'main', '--profile-root', 'C:\\T', '--browser', 'chrome', '--json'], fakeEdge().deps, (l) => lines.push(l))).toBe(EXIT_UP);
    expect(JSON.parse(lines[0]!).browser).toBe('chrome');
    const el: string[] = [];
    expect(await edgeMain(['--machine', 'main', '--profile-root', 'C:\\T', '--json'], fakeEdge().deps, (l) => el.push(l))).toBe(EXIT_UP);
    expect('browser' in JSON.parse(el[0]!)).toBe(false);
  });
  it('a slow-start CHROME (exit 3, pid null record) is stopped by a later stop through the REAL record files', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'perf-edge-chrome-slow-'));
    try {
      const real = realEdgeDeps(dir);
      const f = fakeEdge({ upAtPoll: Infinity });
      f.deps.writeRecord = real.writeRecord; f.deps.readRecord = real.readRecord; f.deps.removeRecord = real.removeRecord;
      const r = await startEdge(edgeOpts({ browser: 'chrome', edgeExe: CHROME_EXE_WSL, waitS: 2 }), f.deps);
      expect(r.code).toBe(EXIT_NO_CDP);
      expect(real.readRecord(9345)).toMatchObject({ pid: null, browser: 'chrome' });
      let alive = true;
      f.deps.answers = async () => alive;
      f.deps.closeBrowser = async () => { f.closes++; alive = false; };
      f.commandLine = OWNED_CL.replace('"C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe"', '"C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe"');
      const st = await stopEdge(9345, 'dw-perf', f.deps);
      expect(st.code).toBe(EXIT_UP);
      expect(f.closes).toBe(1);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });
  it('the REAL launch-record files round-trip a null pid (a slow start) and a numeric one, and a slow-start Edge can then be stopped', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'perf-edge-rec-'));
    try {
      const real = realEdgeDeps(dir);
      expect(real.readRecord(9345), 'no file').toBeNull();
      real.writeRecord({ ...OWNED_REC, pid: null });
      expect(real.readRecord(9345)).toEqual({ ...OWNED_REC, pid: null });
      real.writeRecord(OWNED_REC);
      expect(real.readRecord(9345)).toEqual(OWNED_REC);
      expect(readdirSync(dir), 'no temp file left behind').toEqual(['9345.json']);
      writeFileSync(join(dir, '9346.json'), '{"pid":"x","port":9346,"profileWin":"C:\\T\\dw-perf"}');
      expect(real.readRecord(9346), 'a non-number, non-null pid is not a record').toBeNull();
      writeFileSync(join(dir, '9347.json'), 'not json');
      expect(real.readRecord(9347)).toBeNull();
      real.removeRecord(9345);
      expect(real.readRecord(9345)).toBeNull();
      // the exit-3 flow: the launch wrote pid null (CDP never answered in time), the Edge came up later, and `stop` must end it
      real.writeRecord({ ...OWNED_REC, pid: null });
      let alive = true;
      const f = fakeEdge();
      f.deps.answers = async () => alive;
      f.deps.closeBrowser = async () => { f.closes++; alive = false; };
      f.deps.readRecord = real.readRecord;
      f.deps.removeRecord = real.removeRecord;
      const r = await stopEdge(9345, 'dw-perf', f.deps);
      expect(r.code).toBe(EXIT_UP);
      expect(f.closes).toBe(1);
      expect(real.readRecord(9345), 'the record is removed after a stop').toBeNull();
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });
  it('the real captured SystemInfo.getInfo command line (quoted user-data-dir) passes the ownership check for its own port and profile only', () => {
    const cl = (fxJson('cdp-system-info.json') as { result: { commandLine: string } }).result.commandLine;
    const profile = 'C:\\Users\\jdoe\\AppData\\Local\\Temp\\dw-altpc-fx';
    expect(commandLineMismatch(cl, 9382, profile)).toBeNull();
    expect(commandLineMismatch(cl, 9345, profile)).toMatch(/no --remote-debugging-port=9345/);
    expect(commandLineMismatch(cl, 9382, 'C:\\Users\\jdoe\\AppData\\Local\\Temp\\dw-perf')).toMatch(/--user-data-dir is/);
  });
  it('F2: the force-kill is for the one verified pid only: never taskkill /T', () => {
    expect(taskkillArgs(33444)).toEqual(['/PID', '33444', '/F']);
    expect(taskkillArgs(33444)).not.toContain('/T');
  });
  it('commandLineMismatch: matches port and profile exactly (quotes, case and a trailing backslash allowed)', () => {
    expect(commandLineMismatch(OWNED_CL, 9345, OWNED_PROFILE)).toBeNull();
    expect(commandLineMismatch(OWNED_CL.replace(`--user-data-dir=${OWNED_PROFILE}`, `--user-data-dir="${OWNED_PROFILE.toUpperCase()}\\"`), 9345, OWNED_PROFILE)).toBeNull();
    expect(commandLineMismatch(OWNED_CL, 9346, OWNED_PROFILE)).toMatch(/no --remote-debugging-port=9346/);
    expect(commandLineMismatch(OWNED_CL, 9345, 'C:\\other')).toMatch(/--user-data-dir is/);
  });
  it('main(): usage errors exit 64, start prints PID= (or one JSON line), stop validates its port', async () => {
    const lines: string[] = [];
    expect(await edgeMain([], fakeEdge().deps, (l) => lines.push(l))).toBe(EXIT_USAGE);
    expect(await edgeMain(['stop', '--port', '80'], fakeEdge().deps, (l) => lines.push(l))).toBe(EXIT_USAGE);
    expect(await edgeMain(['stop', 'now'], fakeEdge().deps, (l) => lines.push(l))).toBe(EXIT_USAGE);
    expect(await edgeMain(['--machine', 'alt', '--profile-root', 'C:\\T', '--wait-s', '4'], fakeEdge().deps, (l) => lines.push(l))).toBe(EXIT_UP);
    expect(lines).toEqual(['PID=33444']);
    const json: string[] = [];
    await edgeMain(['--machine', 'main', '--profile-root', 'C:\\T', '--json'], fakeEdge().deps, (l) => json.push(l));
    expect(JSON.parse(json[0]!)).toMatchObject({ pid: 33444, endpoint: 'http://127.0.0.1:9345', machine: 'main', profile: 'C:\\T\\dw-perf' });
    expect(await edgeMain(['stop', '--profile', 'bad name'], fakeEdge().deps, () => undefined)).toBe(EXIT_USAGE);
    expect(await edgeMain(['stop'], fakeEdge().deps, () => undefined), 'a quiet port with no record is already stopped').toBe(EXIT_UP);
  });
});
