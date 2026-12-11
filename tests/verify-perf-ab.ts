/**
 * perf-ab (tools/lib/perf-ab-lib.ts, perf-floor.ts, build-cache.ts, static-server.ts, perf-pixels.ts, tools/perf-ab.ts): the lean procedure against
 * injected session runners. Sessions are recorded by the REAL frame recorder (tests/_harness/perfRecorderRig.ts) and turned into series by
 * seriesOfFrames, so the data has the recorder's shape. Sizes are relative to a REAL floor built from simulated A/A sessions (assertions that
 * the floor is above 0 make a trivial-data run fail), and every comparison is perf-stats. The statistical calibration of the whole procedure is
 * tools/perf-ab.selftest.ts (run by tests/verify-perf-lab-selftests.ts).
 */
import { mkdtempSync, mkdirSync, rmSync, writeFileSync, existsSync, readdirSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it, vi } from 'vitest';
import { PNG } from 'pngjs';
import {
  AbConfig, AbDeps, DEFAULT_AA_BUDGET_MIN, DEFAULT_BUDGET_MIN, FINAL_FLOOR_MULT, INTERIM_FLOOR_MULT, REGIME_MODE, REGIME_RATIO_MAX, RunStop, START_SESSIONS, decideLook, formatReport, overallVerdict, pairOrder, pickLatestAblate, runAa, runAb,
  runWallEstimateMin, seriesOfFrames, sessionWallEstimateS,
  type ScreenDeps, type SessionRequest, type SessionRun, type SessionRunner, type SessionScenarioData,
} from '../tools/lib/perf-ab-lib.ts';
import { DEFAULT_AA_POOL, buildEnvHash, buildFloorFile, dirFloorStore, floorComplete, floorKey, floorStatus, memoryFloorStore, pixelFloorFromPairs, realGpuNames, settingsHash, uniqueTmpName, machineFingerprint, type FloorFile } from '../tools/lib/perf-floor.ts';
import { releaseDirLock, tryTakeDirLock, withDirLock } from '../tools/lib/file-lock.ts';
import { ensureBuild, resolveSha, withPriority, type Exec } from '../tools/lib/build-cache.ts';
import { resolveRequest, startStaticServer } from '../tools/lib/static-server.ts';
import { comparePngs, encodeCapture } from '../tools/lib/perf-pixels.ts';
import { makeLiveSessionRunner, sessionGameUrl, withAcBase } from '../tools/lib/perf-ab-session.ts';
import { debugToolsEnabled } from '../packages/renderer/src/utils/debugTools.ts';
import { ABLATIONS } from '../tools/lib/ablations.ts';
import { loadScenario } from '../tools/lib/perf-scenario.ts';
import { median, mulberry32, percentile } from '../tools/lib/perf-stats.ts';
import { EXIT_USAGE, buildPriority, liveOptsFor, main as perfAbMain, parseArgs, parseMachineQuery, screenChild, screenDeps, startOnFreePort, type ScreenTarget } from '../tools/perf-ab.ts';
import { ablateGameUrl, main as perfAblateMain, parseArgs as parseAblateArgs, preflightPorts, preflightPortsFlag } from '../tools/perf-ablate.ts';
import { makeRig } from './_harness/perfRecorderRig.ts';

const rig = makeRig();
const SC = [loadScenario('holtburg-town-view'), loadScenario('holtburg-away')];
const NOW = new Date('2026-12-04T12:00:00Z');
const ORIGIN = 'http://127.0.0.1:3290';
const FP = { radiusM: 60, total: 20, byWcid: { '1': 20 }, posHash: 'x' };

function gauss(rnd: () => number): number { return Math.sqrt(-2 * Math.log(Math.max(rnd(), 1e-12))) * Math.cos(2 * Math.PI * rnd()); }

/** One recorded session whose per-frame work is `centre + offset` plus small frame noise. */
function recorded(centre: number, offset: number, seed: number): ReturnType<typeof seriesOfFrames> {
  const rnd = mulberry32(seed);
  const vals = Array.from({ length: 30 }, () => centre + offset + gauss(rnd) * 0.2);
  return seriesOfFrames(rig.session(30, (i) => vals[i]));
}

/** A real A/A floor at 3 sessions per arm from 10 simulated base sessions (session sd 1 ms), by the real floor code. */
function makeFloor(name: string, ageDays = 0, n = START_SESSIONS): FloorFile {
  const rnd = mulberry32(4242);
  const sessions = Array.from({ length: 10 }, () => ({ median: median(recorded(14, gauss(rnd), 1 + Math.floor(rnd() * 1e6)).workFrames), at: NOW.toISOString(), sha: 'b' }));
  const sc = SC.find((s) => s.name === name)!;
  const f = buildFloorFile({ parts: { machine: 'm', scenario: name, settingsHash: settingsHash(sc), buildEnv: 'be', sessionsPerArm: n }, existing: null, now: NOW, newSessions: sessions, pixelPairDiffs: [], seed: 5, origin: ORIGIN, poolTarget: 10 });
  if (ageDays) { f.startedAt = new Date(NOW.getTime() - ageDays * 86_400_000).toISOString(); }
  return f;
}
const FLOORS = SC.map((s) => makeFloor(s.name));
const FLOOR_VALUE = FLOORS[0].floor!.value;

interface Fake {
  requests: SessionRequest[];
  runner: SessionRunner;
}
/** Sessions whose cand arm is shifted by `effects[i]` (ms) in scenario i; session-to-session wobble is tiny so sizes are relative to the floor. */
function fake(effects: number[], o: { wallMs?: number; fingerprint?: (req: SessionRequest, scenario: string) => typeof FP | null; populationDrift?: (req: SessionRequest, scenario: string) => string[] | undefined } = {}): Fake {
  const requests: SessionRequest[] = [];
  const runner: SessionRunner = async (req) => {
    requests.push(req);
    const scenarios: Record<string, SessionScenarioData> = {};
    req.scenarios.forEach((s) => {
      const si = SC.findIndex((x) => x.name === s.name);
      const wobble = (((req.index * 7 + (req.side === 'cand' ? 3 : 0)) % 5) - 2) * 0.03;
      const d: SessionScenarioData = { ...recorded(14, wobble + (req.side === 'cand' ? effects[si] : 0), 100 + req.index + (req.side === 'cand' ? 50 : 0)), fingerprint: o.fingerprint ? o.fingerprint(req, s.name) : FP, context: { serverObjects: 20 } };
      const during = o.populationDrift?.(req, s.name);
      if (during) d.populationDrift = during;
      if (req.profile) d.profile = { 'updateAnimations src/x.ts:1': req.side === 'cand' ? 3 : 1 };
      if (req.pixels) d.pixels = { png: Buffer.from(`${req.side}`), maskedPct: 1 };
      scenarios[s.name] = d;
    });
    return { scenarios, wallMs: o.wallMs ?? 100_000 } as SessionRun;
  };
  return { requests, runner };
}

const CFG: AbConfig = {
  base: 'basesha', cand: 'candsha', label: 't', startSessions: 3, maxSessions: 6, budgetMs: 1e12, minTargetMs: 0.5, noPixels: true, seed: 11, bootIters: 300,
  interimMult: INTERIM_FLOOR_MULT, finalMult: FINAL_FLOOR_MULT, estimateSessionMs: 100_000,
};
function deps(f: Fake, o: Partial<Omit<AbDeps, 'floors'>> & { floors?: FloorFile[] } = {}): AbDeps {
  const { floors, ...rest } = o;
  return {
    scenarios: SC, runSession: f.runner, floors: memoryFloorStore(floors ?? FLOORS), machine: 'm', buildEnv: 'be', origin: ORIGIN, settingsHash,
    comparePixels: (a, b) => (a.equals(b) ? 0 : 5), now: () => NOW, log: () => undefined, ...rest,
  };
}
const sides = (f: Fake): string => f.requests.map((r) => r.side[0]).join('');

describe('recorded data is not trivial', () => {
  it('the floor is above 0 and the recorder output carries its own keys', () => {
    expect(FLOOR_VALUE).toBeGreaterThan(0.5);
    expect(FLOORS[0].floor!.pairs).toBeGreaterThanOrEqual(20);
    const s = recorded(14, 0, 3);
    expect(s.workFrames).toHaveLength(30);
    expect(Object.keys(s.phases)).toEqual(expect.arrayContaining(['render', 'render.matrix', 'render.submit']));
    expect(Object.keys(s.phases)).not.toContain('rafIntervalMs');
  });
});

describe('a browser with no CPU profile (the Firefox lane)', () => {
  it('records `profile: "unavailable (firefox)"` on the scenario, shows it in the report, and diffs no profile', async () => {
    const f = fake([0, 0]);
    const runner: SessionRunner = async (req) => {
      const run = await f.runner(req);
      for (const d of Object.values(run.scenarios)) if (d.profile) d.profile = 'unavailable (firefox)';
      return run;
    };
    const { result } = await runAb(CFG, deps({ requests: f.requests, runner }));
    const r = result.scenarios[SC[0].name];
    expect(r.profile).toBe('unavailable (firefox)');
    expect(r.profileMovers).toBeUndefined();
    expect(formatReport(result).join('\n')).toContain('profile: unavailable (firefox)');
    // the control: an Edge run (an object profile) has movers and no `profile` note, so its result is unchanged
    const edge = await runAb(CFG, deps(fake([0, 0])));
    expect(edge.result.scenarios[SC[0].name].profile).toBeUndefined();
    expect(edge.result.scenarios[SC[0].name].profileMovers).toBeDefined();
  });
});

describe('order and the early stops', () => {
  it('runs the ABBA sequence in pairs: base,cand / cand,base / base,cand ...', async () => {
    const f = fake([FLOOR_VALUE * 1.8, FLOOR_VALUE * 1.8]); // undecided until the last look: see the extension test
    await runAb({ ...CFG, maxSessions: 6 }, deps(f));
    expect(sides(f)).toBe('bccbbccbbccb');
    expect([0, 1, 2].map((i) => pairOrder(i).join())).toEqual(['base,cand', 'cand,base', 'base,cand']);
  });

  it('stops at 3 per arm (6 sessions) when a large effect is decided, and the verdict names the direction', async () => {
    const f = fake([FLOOR_VALUE * 4, FLOOR_VALUE * 4]);
    const { result } = await runAb(CFG, deps(f));
    expect(f.requests).toHaveLength(6);
    for (const s of SC) {
      expect(result.scenarios[s.name].verdict).toBe('regressed');
      expect(result.scenarios[s.name].decidedAtSessionsPerArm).toBe(3);
    }
    expect(result.verdict).toBe('regressed');
    expect(result.budget.stoppedBy).toBe('decided');
    // faster is improved
    const g = fake([-FLOOR_VALUE * 4, -FLOOR_VALUE * 4]);
    expect((await runAb(CFG, deps(g))).result.verdict).toBe('improved');
  });

  it('stops at 3 per arm as neutral when the delta is within half the floor', async () => {
    const f = fake([0, 0]);
    const { result } = await runAb(CFG, deps(f));
    expect(f.requests).toHaveLength(6);
    expect(result.verdict).toBe('neutral');
    expect(result.scenarios[SC[0].name].decidedAtSessionsPerArm).toBe(3);
  });

  it('extends one pair at a time while undecided, and decides at the cap with the final rule', async () => {
    // a delta between the neutral stop (0.5 floor) and the interim bar (2.5 floors) stays undecided until the last look
    const f = fake([FLOOR_VALUE * 1.8, 0]);
    const seen: number[] = [];
    const { result } = await runAb(CFG, deps(f, { log: (s) => { const m = /at (\d+) sessions per arm/.exec(s); if (m) seen.push(Number(m[1])); } }));
    expect(f.requests).toHaveLength(12); // 6 per arm, not 5 or 7
    const t = result.scenarios[SC[0].name];
    expect(t.decidedAtSessionsPerArm).toBe(6);
    expect(t.verdict).toBe('regressed'); // 1.8 floors beats the final 1.5 floors
    // the other scenario decided early, so its sessions stopped: the later requests ask for one scenario only
    expect(result.scenarios[SC[1].name].decidedAtSessionsPerArm).toBe(3);
    expect(f.requests.slice(6).every((r) => r.scenarios.length === 1 && r.scenarios[0].name === SC[0].name)).toBe(true);
    expect(f.requests.slice(0, 6).every((r) => r.scenarios.length === 2)).toBe(true);
    expect(seen).toEqual([3, 6]);
  });

  it('honours --max-sessions: the cap is the last look', async () => {
    const f = fake([FLOOR_VALUE * 1.8, FLOOR_VALUE * 1.8]);
    const { result } = await runAb({ ...CFG, maxSessions: 4 }, deps(f));
    expect(f.requests).toHaveLength(8);
    expect(result.scenarios[SC[0].name].decidedAtSessionsPerArm).toBe(4);
  });

  it('refuses fewer than 3 sessions per arm and a cap below the start', async () => {
    await expect(runAb({ ...CFG, startSessions: 2 }, deps(fake([0, 0])))).rejects.toThrow(/at least 3|>= 3/);
    await expect(runAb({ ...CFG, startSessions: 4, maxSessions: 3 }, deps(fake([0, 0])))).rejects.toThrow(/at least the start/);
  });

  it('the interim bar is the calibrated multiplier: decideLook at one look is undecided for 1.8 floors, decisive at the final look', () => {
    const base = [[10], [10.1], [9.9]], mk = (e: number) => [[10 + e], [10.1 + e], [9.9 + e]];
    const floor = FLOORS[0].floor!;
    const mid = decideLook({ base, cand: mk(FLOOR_VALUE * 1.8), floor, final: false, interimMult: INTERIM_FLOOR_MULT, finalMult: FINAL_FLOOR_MULT, seed: 1, iters: 200 });
    expect(mid.decided).toBe(false);
    const fin = decideLook({ base, cand: mk(FLOOR_VALUE * 1.8), floor, final: true, interimMult: INTERIM_FLOOR_MULT, finalMult: FINAL_FLOOR_MULT, seed: 1, iters: 200 });
    expect(fin).toMatchObject({ decided: true, verdict: 'regressed' });
    // a multiplier of 1 would have decided it already: the correction is what holds it back
    expect(decideLook({ base, cand: mk(FLOOR_VALUE * 1.8), floor, final: false, interimMult: 1, finalMult: 1, seed: 1, iters: 200 }).decided).toBe(true);
  });
});

describe('heavy captures once per arm', () => {
  it('asks for the profile and pixels only in the first session of each arm, and never with noPixels', async () => {
    const withPx = FLOORS.map((fl) => ({ ...fl, pixelAaFloorPct: 1, pixelPairDiffs: Array(20).fill(1) }));
    const f = fake([FLOOR_VALUE * 1.8, FLOOR_VALUE * 1.8]);
    await runAb({ ...CFG, noPixels: false }, deps(f, { floors: withPx }));
    const heavy = f.requests.filter((r) => r.profile);
    expect(heavy.map((r) => `${r.side}${r.index}`).sort()).toEqual(['base0', 'cand0']);
    expect(f.requests.filter((r) => r.pixels).map((r) => `${r.side}${r.index}`).sort()).toEqual(['base0', 'cand0']);
    const g = fake([0, 0]);
    await runAb({ ...CFG, noPixels: true }, deps(g));
    expect(g.requests.some((r) => r.pixels)).toBe(false);
    expect(g.requests.filter((r) => r.profile)).toHaveLength(2);
  });

  it('pixel evidence goes through perf-stats: a changed capture is pixels-changed, a floor-less one is undecidable', async () => {
    const withPx = FLOORS.map((fl) => ({ ...fl, pixelAaFloorPct: 1, pixelPairDiffs: Array(20).fill(1) }));
    const { result } = await runAb({ ...CFG, noPixels: false }, deps(fake([0, 0]), { floors: withPx }));
    expect(result.scenarios[SC[0].name].verdict).toBe('pixels-changed'); // fake png buffers differ: comparePixels says 5 > the 1 % floor
    expect(result.scenarios[SC[0].name].pixels).toMatchObject({ diffPct: 5, aaFloorPct: 1 });
    expect(result.scenarios[SC[0].name].profileMovers![0].deltaMsPerFrame).toBeCloseTo(2, 6);
    // no pixel floor in the stored floor: reported up front, nobody logs in
    const g = fake([0, 0]);
    const { result: r2 } = await runAb({ ...CFG, noPixels: false }, deps(g));
    expect(r2.scenarios[SC[0].name].verdict).toBe('not-comparable');
    expect(r2.scenarios[SC[0].name].reason).toMatch(/no pixel floor/);
    expect(g.requests).toHaveLength(0);
    // ... and fine with --no-pixels
    expect((await runAb({ ...CFG, noPixels: true }, deps(fake([0, 0])))).result.verdict).toBe('neutral');
  });
});

describe('budget', () => {
  it('stops without extending when an estimated pair no longer fits: undecided (budget) with what was measured', async () => {
    const f = fake([FLOOR_VALUE * 1.8, FLOOR_VALUE * 1.8], { wallMs: 100_000 });
    const { result } = await runAb({ ...CFG, budgetMs: 700_000 }, deps(f));
    expect(f.requests).toHaveLength(6);
    for (const s of SC) {
      expect(result.scenarios[s.name].verdict).toBe('undecided (budget)');
      expect(result.scenarios[s.name].sessionsPerArm).toBe(3);
      expect(result.scenarios[s.name].frame).toBeDefined();
      expect(result.scenarios[s.name].reason).toMatch(/budget/);
    }
    expect(result.verdict).toBe('undecided (budget)');
    expect(result.budget.stoppedBy).toBe('budget');
  });

  it('a budget below three pairs leaves no statistic at all', async () => {
    const f = fake([0, 0], { wallMs: 100_000 });
    const { result } = await runAb({ ...CFG, budgetMs: 300_000 }, deps(f));
    expect(f.requests).toHaveLength(2);
    expect(result.scenarios[SC[0].name]).toMatchObject({ verdict: 'undecided (budget)', sessionsPerArm: 1 });
    expect(result.scenarios[SC[0].name].frame).toBeUndefined();
  });

  it('a screening ablate run is charged to the budget', async () => {
    const screen: ScreenDeps = { latest: () => null, runAblate: async () => ({ exitCode: 3, wallMs: 5 }) };
    const stopped = await runAb({ ...CFG, screen: 'objects.anim' }, deps(fake([0, 0]), { screen }));
    expect(stopped.exitCode).toBe(3);
    expect(stopped.result.interrupted?.reason).toMatch(/exited 3/);
    let ran = 0;
    const done = new Set<string>();
    const ev = { file: 'x', at: NOW.toISOString(), costMs: 2, costCi95: [1, 3] as [number, number] };
    const screen2: ScreenDeps = { latest: (sc) => (done.has(sc) ? ev : null), runAblate: async (sc) => { ran++; done.add(sc); return { exitCode: 0, wallMs: 500_000 }; } };
    const { result } = await runAb({ ...CFG, screen: 'objects.anim', budgetMs: 650_000 }, deps(fake([0, 0]), { screen: screen2 }));
    expect(ran).toBe(2); // once per scenario: nothing is cached across scenarios
    expect(result.budget.spentMs).toBeGreaterThanOrEqual(1_000_000);
  });
});

describe('floors', () => {
  it('a missing floor is not-comparable and logs nobody in', async () => {
    const f = fake([0, 0]);
    const { result, exitCode } = await runAb(CFG, deps(f, { floors: [] }));
    expect(f.requests).toHaveLength(0);
    expect(result.scenarios[SC[0].name]).toMatchObject({ verdict: 'not-comparable' });
    expect(result.scenarios[SC[0].name].reason).toMatch(/missing/);
    expect(result.verdict).toBe('not-comparable');
    expect(exitCode).toBe(3);
  });

  it('a stale floor (over 14 days) is not-comparable (floor stale), a 13-day one is fine', async () => {
    const stale = SC.map((s) => makeFloor(s.name, 20));
    const f = fake([0, 0]);
    const { result } = await runAb(CFG, deps(f, { floors: stale }));
    expect(f.requests).toHaveLength(0);
    expect(result.scenarios[SC[0].name].reason).toMatch(/floor stale/);
    const ok = SC.map((s) => makeFloor(s.name, 13));
    expect((await runAb(CFG, deps(fake([0, 0]), { floors: ok }))).result.verdict).toBe('neutral');
    expect(floorStatus(makeFloor(SC[0].name, 14.5), NOW).state).toBe('stale');
  });

  it('a floor is per scenario: one scenario without it is not-comparable while the other is measured', async () => {
    const f = fake([0, 0]);
    const { result } = await runAb(CFG, deps(f, { floors: [FLOORS[0]] }));
    expect(result.scenarios[SC[0].name].verdict).toBe('neutral');
    expect(result.scenarios[SC[1].name].verdict).toBe('not-comparable');
    expect(f.requests.every((r) => r.scenarios.length === 1)).toBe(true);
  });

  it('the key separates machine, scenario, settings and sessions per arm', () => {
    const p = { machine: 'm', scenario: 'a', settingsHash: 'h', buildEnv: 'e', sessionsPerArm: 3 };
    const keys = new Set([floorKey(p), floorKey({ ...p, machine: 'n' }), floorKey({ ...p, scenario: 'b' }), floorKey({ ...p, settingsHash: 'i' }), floorKey({ ...p, sessionsPerArm: 4 }), floorKey({ ...p, buildEnv: 'f' })]);
    expect(keys.size).toBe(6);
    const s = structuredClone(SC[0]);
    expect(settingsHash(s)).toBe(settingsHash(SC[0]));
    s.pins.degmul = 2;
    expect(settingsHash(s)).not.toBe(settingsHash(SC[0]));
    const t = structuredClone(SC[0]);
    t.notes = 'different notes'; t.source.buildId = 'other';
    expect(settingsHash(t)).toBe(settingsHash(SC[0]));
  });
});

describe('screening', () => {
  const ev = (lo: number, hi: number): ScreenDeps['latest'] => () => ({ file: 'f', at: NOW.toISOString(), costMs: (lo + hi) / 2, costCi95: [lo, hi] });
  it('skips the A/B (no logins) when the targeted cost CI upper bound is below the threshold', async () => {
    const f = fake([FLOOR_VALUE * 4, FLOOR_VALUE * 4]);
    const { result } = await runAb({ ...CFG, screen: 'objects.anim' }, deps(f, { screen: { latest: ev(0.05, 0.3), runAblate: async () => { throw new Error('must not run'); } } }));
    expect(f.requests).toHaveLength(0);
    expect(result.verdict).toBe('screened-out');
    expect(result.scenarios[SC[0].name].screen).toMatchObject({ ablation: 'objects.anim', minTargetMs: 0.5 });
  });

  it('keeps a scenario whose cost is large enough and drops the other', async () => {
    const latest: ScreenDeps['latest'] = (scenario) => (scenario === SC[0].name ? ev(1, 2)(scenario, '', 0, NOW) : ev(0, 0.2)(scenario, '', 0, NOW));
    const f = fake([FLOOR_VALUE * 4, FLOOR_VALUE * 4]);
    const { result } = await runAb({ ...CFG, screen: 'objects.anim' }, deps(f, { screen: { latest, runAblate: async () => { throw new Error('no'); } } }));
    expect(result.scenarios[SC[0].name].verdict).toBe('regressed');
    expect(result.scenarios[SC[1].name].verdict).toBe('screened-out');
    expect(f.requests.every((r) => r.scenarios.length === 1)).toBe(true);
  });

  it('runs perf-ablate with the lean 8 slices when nothing recent exists, then uses its row', async () => {
    let slices = 0, have = false;
    const screen: ScreenDeps = {
      latest: () => (have ? { file: 'new', at: NOW.toISOString(), costMs: 0.2, costCi95: [0.1, 0.3] } : null),
      runAblate: async (_s, _a, n) => { slices = n; have = true; return { exitCode: 0, wallMs: 1000 }; },
    };
    const { result } = await runAb({ ...CFG, screen: 'objects.anim' }, deps(fake([0, 0]), { screen }));
    expect(slices).toBe(8);
    expect(result.verdict).toBe('screened-out');
  });

  it('pickLatestAblate: newest within 7 days, refused rows and other scenarios ignored, cost = minus the ablate delta', () => {
    const row = (d: number, lo: number, hi: number, refused = false) => ({ refused, work: { deltaMs: d, ci95: [lo, hi] } });
    const day = 86_400_000;
    const mk = (file: string, ageDays: number, scenario: string, r: ReturnType<typeof row>) => ({ file, json: { kind: 'ablate', scenario, at: new Date(NOW.getTime() - ageDays * day).toISOString(), ablations: { 'objects.anim': r } } });
    const got = pickLatestAblate([
      mk('old', 9, 's', row(-5, -6, -4)), mk('older-in-window', 5, 's', row(-1, -1.5, -0.5)), mk('newest', 2, 's', row(-2, -2.5, -1.4)),
      mk('refused', 1, 's', row(-9, -9, -9, true)), mk('other-scenario', 0.5, 'z', row(-9, -9, -9)),
    ], 's', 'objects.anim', 7 * day, NOW);
    expect(got).toMatchObject({ file: 'newest', costMs: 2 });
    expect(got!.costCi95).toEqual([1.4, 2.5]);
    expect(pickLatestAblate([mk('old', 9, 's', row(-5, -6, -4))], 's', 'objects.anim', 7 * day, NOW)).toBeNull();
  });

  it('pickLatestAblate: an entry that ADDS work (objects.cullcasters-off) reads its positive delta as a positive cost; ordinary entries are unchanged', () => {
    const day = 86_400_000;
    const mk = (name: string, d: number, lo: number, hi: number) => ({ file: name, json: { kind: 'ablate', scenario: 's', at: new Date(NOW.getTime() - day).toISOString(), ablations: { [name]: { refused: false, work: { deltaMs: d, ci95: [lo, hi] } } } } });
    const adds = pickLatestAblate([mk('objects.cullcasters-off', 1.0, 0.6, 1.4)], 's', 'objects.cullcasters-off', 7 * day, NOW)!;
    expect(adds.costMs).toBe(1.0);
    expect(adds.costCi95).toEqual([0.6, 1.4]);
    const ordinary = pickLatestAblate([mk('objects.anim', -1.0, -1.4, -0.6)], 's', 'objects.anim', 7 * day, NOW)!;
    expect(ordinary.costMs).toBe(1.0);
    expect(ordinary.costCi95).toEqual([0.6, 1.4]);
    // The flagged catalog entries: this one, the filler skip (lights.filler.skip.off), and the perf-lab candidate rows (indoor shadow skip, creature walk, off-screen skip, lod fast, cut-out batch, particle cull and freeze), which also put work back.
    expect(ABLATIONS.filter((a) => a.addsWork).map((a) => a.name)).toEqual(['lights.filler.skip.off', 'objects.cullcasters-off', 'shadows.indoorskip.off', 'creature.walk.off', 'creature.offscreen.off', 'objects.unreached.cull.off', 'dungeoncells.flood.off', 'lod.fast.off', 'anim.lod.off', 'cutout.batch.off', 'indoor.backdrop.skipempty.off', 'indoor.backdrop.backportals.off', 'particles.cull.off', 'particles.freeze.off']);
  });

  it('--screen objects.cullcasters-off passes a scenario whose ablate delta is positive (the saving) and screens one out whose delta is about zero', async () => {
    const day = 86_400_000;
    const ev = (d: number, lo: number, hi: number) => pickLatestAblate([{ file: 'f', json: { kind: 'ablate', scenario: SC[0].name, at: new Date(NOW.getTime() - day).toISOString(), ablations: { 'objects.cullcasters-off': { refused: false, work: { deltaMs: d, ci95: [lo, hi] } } } } }], SC[0].name, 'objects.cullcasters-off', 7 * day, NOW);
    const run = async (e: ReturnType<typeof ev>) => {
      const screen = { latest: () => e, runAblate: async () => ({ exitCode: 0, wallMs: 1000 }) };
      return (await runAb({ ...CFG, screen: 'objects.cullcasters-off' }, deps(fake([FLOOR_VALUE * 4, FLOOR_VALUE * 4]), { screen }))).result.scenarios[SC[0].name];
    };
    expect((await run(ev(1.0, 0.6, 1.4))).verdict).toBe('regressed');
    expect((await run(ev(0.01, -0.1, 0.1))).verdict).toBe('screened-out');
  });
});

describe('population gate per session', () => {
  it('drift in one session makes that scenario not-comparable and the other goes on', async () => {
    const drift = (req: SessionRequest, name: string): typeof FP => (name === SC[0].name && req.side === 'cand' && req.index === 1 ? { ...FP, total: 60, byWcid: { '1': 60 } } : FP);
    const f = fake([0, 0], { fingerprint: drift });
    const { result } = await runAb(CFG, deps(f));
    expect(result.scenarios[SC[0].name].verdict).toBe('not-comparable');
    expect(result.scenarios[SC[0].name].reason).toMatch(/population drift in cand session 1/);
    expect(result.scenarios[SC[1].name].verdict).toBe('neutral');
    expect(result.verdict).toBe('not-comparable'); // one scenario is unusable, so the run cannot call itself neutral
  });

  it('a population that drifted DURING the recorder window drops that scenario (not-comparable) and the other goes on; an empty drift list is no drift', async () => {
    const during = (req: SessionRequest, name: string): string[] | undefined => (name === SC[0].name && req.side === 'base' && req.index === 1 ? ['total 40 vs 22', 'wcid 31959: 14 vs 3'] : name === SC[1].name ? [] : undefined);
    const { result } = await runAb(CFG, deps(fake([0, 0], { populationDrift: during })));
    expect(result.scenarios[SC[0].name].verdict).toBe('not-comparable');
    expect(result.scenarios[SC[0].name].reason).toMatch(/population drift DURING the recorder window of base session 1: total 40 vs 22; wcid 31959: 14 vs 3/);
    expect(result.scenarios[SC[1].name].verdict).toBe('neutral');
  });

  it('an unreadable population is not-comparable, and a vanished expected wcid is drift even when small', async () => {
    const f = fake([0, 0], { fingerprint: (req, n) => (n === SC[1].name && req.side === 'base' && req.index === 0 ? null : FP) });
    expect((await runAb(CFG, deps(f))).result.scenarios[SC[1].name].reason).toMatch(/population could not be read/);
    const expectWcid = Object.keys(SC[0].population.expect?.byWcid ?? {})[0];
    if (expectWcid) {
      const g = fake([0, 0], { fingerprint: (req) => (req.side === 'cand' ? { ...FP, byWcid: { ...FP.byWcid, [expectWcid]: 0 } } : { ...FP, byWcid: { ...FP.byWcid, [expectWcid]: 2 } }) });
      expect((await runAb(CFG, deps(g))).result.scenarios[SC[0].name].verdict).toBe('not-comparable');
    }
  });
});

describe('--aa', () => {
  const aaStore = () => {
    const s = memoryFloorStore();
    const pngs = new Map<string, Buffer>();
    return Object.assign(s, { readPng: (k: string, i: number) => pngs.get(`${k}/${i}`) ?? null, writePng: (k: string, i: number, b: Buffer) => { pngs.set(`${k}/${i}`, b); }, pngs });
  };
  const aaDeps = (f: Fake, store: ReturnType<typeof aaStore>) => ({ scenarios: SC, runSession: f.runner, floors: store, machine: 'm', buildEnv: 'be', origin: ORIGIN, settingsHash, comparePixels: (a: Buffer, b: Buffer) => (a.equals(b) ? 0 : 2), now: () => NOW, log: () => undefined });
  const AA = { base: 'basesha', label: 'aa', sessionsPerArm: 3, pool: 10, budgetMs: 1e12, noPixels: true, seed: 3 };

  it('saves the pool after EVERY session: a run killed mid-way (the next session never returns) leaves the completed sessions in the floor file, and the final file is unchanged in shape', async () => {
    const store = aaStore();
    const key = floorKey({ machine: 'm', scenario: SC[0].name, settingsHash: settingsHash(SC[0]), buildEnv: 'be', sessionsPerArm: 3 });
    const inner = fake([0, 0]);
    const stored: number[] = [];
    const watching = { ...inner, runner: (req: SessionRequest) => { stored.push(store.read(key)?.sessions.length ?? 0); return inner.runner(req); } };
    const { result } = await runAa(AA, aaDeps(watching as Fake, store));
    // before session i is requested, sessions 0..i-1 are already in the store
    expect(stored).toEqual([0, 1, 2, 3, 4, 5, 6, 7, 8, 9]);
    const file = store.read(key)!;
    expect(file.sessions).toHaveLength(10);
    expect(file.sessionWalls).toHaveLength(10);
    expect(new Set(file.sessions.map((x) => x.at)).size).toBe(1);
    expect(result.floors[SC[0].name].extended).toBe(false);
    // a second run that extends reports extended from the START state
    const r2 = await runAa({ ...AA, pool: 12 }, aaDeps(fake([0, 0]), store));
    expect(r2.result.floors[SC[0].name]).toMatchObject({ sessions: 12, extended: true });
  });

  it('builds a floor from base-vs-base sessions: pool of 10, a real perf-stats floor, every session on the base sha', async () => {
    const f = fake([0, 0]);
    const store = aaStore();
    const { result, exitCode } = await runAa(AA, aaDeps(f, store));
    expect(f.requests).toHaveLength(10);
    expect(f.requests.every((r) => r.side === 'base' && r.sha === 'basesha' && !r.profile)).toBe(true);
    const file = store.read(floorKey({ machine: 'm', scenario: SC[0].name, settingsHash: settingsHash(SC[0]), buildEnv: 'be', sessionsPerArm: 3 }))!;
    expect(file.sessions).toHaveLength(10);
    expect(file.floor!.pairs).toBeGreaterThanOrEqual(20);
    expect(file.floor!.sessionsPerArm).toBe(3);
    expect(file.floor!.value).toBeGreaterThan(0);
    expect(exitCode).toBe(0);
    expect(result.floors[SC[0].name].extended).toBe(false);
  });

  it('extends a fresh floor (keeps its date and sessions) and rebuilds a stale one from scratch', async () => {
    const store = aaStore();
    await runAa(AA, aaDeps(fake([0, 0]), store));
    const key = floorKey({ machine: 'm', scenario: SC[0].name, settingsHash: settingsHash(SC[0]), buildEnv: 'be', sessionsPerArm: 3 });
    const before = store.read(key)!;
    const f2 = fake([0, 0]);
    const r2 = await runAa({ ...AA, pool: 12 }, aaDeps(f2, store));
    expect(f2.requests).toHaveLength(2);
    expect(store.read(key)!.sessions).toHaveLength(12);
    expect(store.read(key)!.startedAt).toBe(before.startedAt);
    expect(r2.result.floors[SC[0].name].extended).toBe(true);
    const old = { ...store.read(key)!, startedAt: new Date(NOW.getTime() - 30 * 86_400_000).toISOString() };
    store.write(old);
    const f3 = fake([0, 0]);
    await runAa(AA, aaDeps(f3, store));
    expect(f3.requests).toHaveLength(10);
    expect(store.read(key)!.sessions).toHaveLength(10);
    expect(store.read(key)!.startedAt).toBe(NOW.toISOString());
  });

  it('a budget cut keeps the partial pool and leaves the floor null (exit 3)', async () => {
    const store = aaStore();
    const { exitCode, result } = await runAa({ ...AA, budgetMs: 350_000 }, aaDeps(fake([0, 0], { wallMs: 100_000 }), store));
    expect(exitCode).toBe(3);
    expect(result.budget.stoppedBy).toBe('budget');
    const key = floorKey({ machine: 'm', scenario: SC[0].name, settingsHash: settingsHash(SC[0]), buildEnv: 'be', sessionsPerArm: 3 });
    expect(store.read(key)!.floor).toBeNull();
    expect(floorStatus(store.read(key)!, NOW).state).toBe('missing');
  });

  it('R1: a run cut short saves an INCOMPLETE pool (a floor value but complete=false, exit 3); runAb calls it "floor short"; the next --aa extends it to complete', async () => {
    const store = aaStore();
    const key = floorKey({ machine: 'm', scenario: SC[0].name, settingsHash: settingsHash(SC[0]), buildEnv: 'be', sessionsPerArm: 3 });
    const cut = await runAa({ ...AA, budgetMs: 850_000 }, aaDeps(fake([0, 0], { wallMs: 100_000 }), store));
    const partial = store.read(key)!;
    expect(partial.sessions.length).toBeGreaterThanOrEqual(7);
    expect(partial.sessions.length).toBeLessThan(10);
    expect(partial.floor).not.toBeNull(); // enough for a value ...
    expect(partial.complete).toBe(false); // ... but not a full pool
    expect(cut.exitCode).toBe(3);
    expect(cut.result.floors[SC[0].name].complete).toBe(false);
    expect(floorStatus(partial, NOW).state).toBe('short');
    const ab = await runAb(CFG, { ...deps(fake([0, 0])), floors: store });
    expect(ab.result.scenarios[SC[0].name].verdict).toBe('not-comparable');
    expect(ab.result.scenarios[SC[0].name].reason).toMatch(/floor short: floor pool incomplete/);
    // the night runner's --aa extends it
    const done = await runAa(AA, aaDeps(fake([0, 0]), store));
    expect(done.exitCode).toBe(0);
    expect(store.read(key)!.sessions).toHaveLength(10);
    expect(store.read(key)!.complete).toBe(true);
    expect(store.read(key)!.startedAt).toBe(partial.startedAt);
    const ab2 = await runAb(CFG, { ...deps(fake([0, 0])), floors: store });
    expect(ab2.result.scenarios[SC[0].name].reason ?? '').not.toMatch(/floor short/);
  });

  it('R1: an older floor file without the field is complete when it holds a full pool (DEFAULT_AA_POOL), short otherwise', () => {
    const full = { ...FLOORS[0], complete: undefined, sessions: Array.from({ length: 20 }, () => FLOORS[0].sessions[0]) } as FloorFile;
    expect(floorStatus(full, NOW).state).toBe('fresh');
    expect(floorComplete(full)).toBe(true);
    const small = { ...full, sessions: full.sessions.slice(0, 10) } as FloorFile;
    expect(floorComplete(small)).toBe(false);
    expect(floorStatus(small, NOW).state).toBe('short');
    expect(floorStatus({ ...small, complete: true } as FloorFile, NOW).state).toBe('fresh');
  });

  it('R1: pixel pairs are compared incrementally: a pool of 10 costs C(10,2)=45 comparisons in total, not a re-compare of the whole pool after every session', async () => {
    const store = aaStore();
    let calls = 0;
    const d = { ...aaDeps(fake([0, 0]), store), comparePixels: (a: Buffer, b: Buffer) => { calls++; return a.equals(b) ? 0 : 2; } };
    await runAa({ ...AA, noPixels: false }, d);
    expect(calls).toBe(2 * 45); // two scenarios
    const key = floorKey({ machine: 'm', scenario: SC[0].name, settingsHash: settingsHash(SC[0]), buildEnv: 'be', sessionsPerArm: 3 });
    expect(store.read(key)!.pixelPairDiffs).toHaveLength(45);
    calls = 0;
    await runAa({ ...AA, pool: 12, noPixels: false }, d);
    expect(store.read(key)!.pixelPairDiffs).toHaveLength(66);
    expect(calls).toBe(2 * (66 - 45));
  });

  it('with pixels, every A session captures and the pairwise diffs give the pixel floor', async () => {
    const store = aaStore();
    const f = fake([0, 0]);
    await runAa({ ...AA, noPixels: false }, aaDeps(f, store));
    expect(f.requests.every((r) => r.pixels)).toBe(true);
    const key = floorKey({ machine: 'm', scenario: SC[0].name, settingsHash: settingsHash(SC[0]), buildEnv: 'be', sessionsPerArm: 3 });
    const file = store.read(key)!;
    expect(file.pixelPairDiffs).toHaveLength(45);
    expect(file.pixelAaFloorPct).toBe(0); // the fake captures are identical bytes: every pair diffs 0 %
  });
});

describe('summary and helpers', () => {
  it('overallVerdict: the worst finding wins, all screened-out is screened-out', () => {
    expect(overallVerdict(['neutral', 'regressed'])).toBe('regressed');
    expect(overallVerdict(['improved', 'neutral'])).toBe('improved');
    expect(overallVerdict(['screened-out', 'screened-out'])).toBe('screened-out');
    expect(overallVerdict(['screened-out', 'neutral'])).toBe('neutral');
    expect(overallVerdict(['not-comparable', 'neutral'])).toBe('not-comparable');
  });

  it('formatReport names the verdict, the numbers and the reasons', async () => {
    const { result } = await runAb(CFG, deps(fake([FLOOR_VALUE * 4, 0])));
    const text = formatReport(result).join('\n');
    expect(text).toMatch(/regressed/);
    expect(text).toMatch(/work delta/);
    expect(text).toMatch(/floor/);
  });

  it('wall-time estimates come from the constants and the scenarios measure windows', () => {
    // 60 s login + per scenario 15 s overhead + settle + window
    const one = sessionWallEstimateS([SC[0]]);
    expect(one).toBe(60 + 15 + SC[0].measure.settleMs / 1000 + SC[0].measure.secs);
    expect(runWallEstimateMin(SC, 3)).toBeLessThan(runWallEstimateMin(SC, 6));
    expect(sessionWallEstimateS(SC, { profile: true, pixels: true })).toBeGreaterThan(sessionWallEstimateS(SC));
  });
});

describe('perf-ab arguments', () => {
  const src = { known: () => ['a', 'b', 'c'], resolve: (s: string) => (s === 'smoke' ? ['a', 'b'] : s.split(',')) };
  const p = (a: string[]) => parseArgs(a, src, () => NOW);
  it('defaults are the lean ones', () => {
    const o = p(['--base', 'x', '--cand', 'y']);
    expect(o).toMatchObject({ aa: false, scenarios: ['a', 'b'], startSessions: 3, maxSessions: 6, budgetMin: 35, minTargetMs: 0.5, screen: null, noPixels: false });
  });
  it('refuses more than 2 scenarios without --allow-wide, fewer than 3 sessions, a missing --cand, and --serve dev', () => {
    expect(() => p(['--base', 'x', '--cand', 'y', '--scenarios', 'a,b,c'])).toThrow(/at most 2 per candidate/);
    expect(p(['--base', 'x', '--cand', 'y', '--scenarios', 'a,b,c', '--allow-wide']).scenarios).toHaveLength(3);
    expect(() => p(['--base', 'x', '--cand', 'y', '--sessions', '2'])).toThrow(/>= 3/);
    expect(() => p(['--base', 'x'])).toThrow(/--cand/);
    expect(() => p(['--base', 'x', '--cand', 'y', '--serve', 'dev'])).toThrow(/not implemented/);
    expect(() => p(['--base', 'x', '--cand', 'y', '--scenarios', 'a,zzz'])).toThrow(/unknown scenario/);
    expect(() => p(['--base', 'x', '--cand', 'y', '--screen', 'nope'])).toThrow();
  });
  it('--aa: no --cand, a pool of at least 20 (the owner default), a 70 minute default budget, and the real scenario source resolves the smoke set', () => {
    expect(() => p(['--aa', '--base', 'x', '--cand', 'y'])).toThrow(/drop --cand/);
    expect(() => p(['--aa', '--base', 'x', '--pool', '8'])).toThrow(/>= 20/);
    expect(() => p(['--base', 'x', '--cand', 'y', '--pool', '24'])).toThrow(/only applies to --aa/);
    expect(p(['--aa', '--base', 'x'])).toMatchObject({ aa: true, pool: 20, budgetMin: 70 });
    expect(parseArgs(['--base', 'x', '--cand', 'y']).scenarios).toEqual(['holtburg-town-view', 'a9b4-census']);
    expect(EXIT_USAGE).toBe(64);
  });
});

describe('owner decisions 2026-12-04 (pool 20 with 2.0 / 1.0, budget 35 min)', () => {
  const smoke = parseArgs(['--base', 'x', '--cand', 'y']).scenarios.map((n) => loadScenario(n));
  it('the shipped multipliers and pool', () => {
    expect([INTERIM_FLOOR_MULT, FINAL_FLOOR_MULT, DEFAULT_AA_POOL, REGIME_RATIO_MAX]).toEqual([2.0, 1.0, 20, 2.0]);
    expect(smoke).toHaveLength(2);
  });
  it('the default candidate budget reaches the per-arm cap: the last pair may start under it', () => {
    // runAb starts a pair while spent + 2 x the slowest (heavy first) session fits: after 5 per arm that is the 5-per-arm estimate plus two heavy sessions
    const heavyS = sessionWallEstimateS(smoke, { profile: true, pixels: true });
    expect(runWallEstimateMin(smoke, 5) + (2 * heavyS) / 60).toBeLessThanOrEqual(DEFAULT_BUDGET_MIN);
    expect(runWallEstimateMin(smoke, 6)).toBeLessThanOrEqual(DEFAULT_BUDGET_MIN);
    // and 20 minutes would not have: it stops at 3 per arm
    expect(runWallEstimateMin(smoke, 4) + (2 * heavyS) / 60).toBeGreaterThan(20);
  });
  it('the default --aa budget completes a pool of DEFAULT_AA_POOL sessions at the estimate, with at least 20% slack', () => {
    expect(DEFAULT_AA_POOL * sessionWallEstimateS(smoke, { pixels: true }) / 60 * 1.2).toBeLessThanOrEqual(DEFAULT_AA_BUDGET_MIN);
  });
});

describe('build cache', () => {
  const dirs: string[] = [];
  const tmp = (): string => { const d = mkdtempSync(join(tmpdir(), 'perfab-bc-')); dirs.push(d); return d; };
  afterAll(() => { for (const d of dirs) rmSync(d, { recursive: true, force: true }); });
  const SHA = 'a'.repeat(40);

  function execFor(log: string[], opts: { failBuild?: boolean } = {}): Exec {
    return async (cmd, args, o) => {
      log.push(`${cmd} ${args.join(' ')}${o.env ? ' [' + Object.entries(o.env).map(([k, v]) => `${k}=${v}`).join(' ') + ']' : ''}`);
      if (cmd === 'git' && args[0] === 'rev-parse') return { code: 0, stdout: `${SHA}\n` };
      if (cmd === 'git' && args[0] === 'worktree' && args[1] === 'add') { mkdirSync(args[3], { recursive: true }); return { code: 0, stdout: '' }; }
      if (cmd === 'npx' && args[0] === 'vite') {
        if (opts.failBuild) return { code: 1, stdout: 'boom' };
        mkdirSync(join(o.cwd, 'dist', 'web', 'assets'), { recursive: true });
        writeFileSync(join(o.cwd, 'dist', 'web', 'index.html'), '<html></html>');
        writeFileSync(join(o.cwd, 'dist', 'web', 'assets', 'index.js.map'), '{}');
      }
      return { code: 0, stdout: '' };
    };
  }

  it('builds a sha once (worktree, npm ci, vite build with the harness env) and serves it from the cache afterwards', async () => {
    const cache = tmp();
    const log: string[] = [];
    const a = await ensureBuild('origin/main', { repoRoot: '/repo', cacheDir: cache, exec: execFor(log) });
    expect(a).toMatchObject({ sha: SHA, cached: false });
    expect(existsSync(join(a.dir, 'index.html'))).toBe(true);
    expect(existsSync(join(a.dir, 'assets', 'index.js.map'))).toBe(true);
    expect(log.filter((l) => l.startsWith('npm ci'))).toHaveLength(1);
    expect(log.some((l) => l.includes('vite build') && l.includes('VITE_ACJS_EDITION=dreamweave') && l.includes('VITE_ACJS_URL_OVERRIDES=1'))).toBe(true);
    expect(log.some((l) => l.startsWith('git worktree remove --force'))).toBe(true);
    expect(readdirSync(join(cache, '.work'))).toEqual([]);
    const log2: string[] = [];
    const b = await ensureBuild('origin/main', { repoRoot: '/repo', cacheDir: cache, exec: execFor(log2) });
    expect(b.cached).toBe(true);
    expect(log2.filter((l) => !l.startsWith('git rev-parse'))).toEqual([]);
  });

  it('F10: npm ci and vite build run under nice -n 19 (and ionice -c3 where available) when asked, git commands do not', async () => {
    // the fake build understands the plain commands: unwrap the priority prefix after logging the full line
    const unwrapped = (log: string[]): Exec => {
      const inner = execFor([]);
      return async (cmd, args, o) => {
        log.push(`${cmd} ${args.join(' ')}${o.env ? ' [' + Object.entries(o.env).map(([k, v]) => `${k}=${v}`).join(' ') + ']' : ''}`);
        let c = cmd, a = args;
        if (c === 'nice') { a = a.slice(2); c = a.shift()!; }
        if (c === 'ionice') { a = a.slice(1); c = a.shift()!; }
        return inner(c, a, o);
      };
    };
    const log: string[] = [];
    await ensureBuild('origin/main', { repoRoot: '/repo', cacheDir: tmp(), exec: unwrapped(log), lowPriority: { nice: true, ionice: true } });
    expect(log.filter((l) => l.startsWith('nice -n 19 ionice -c3 npm ci'))).toHaveLength(1);
    expect(log.some((l) => l.startsWith('nice -n 19 ionice -c3 npx vite build') && l.includes('VITE_ACJS_EDITION=dreamweave'))).toBe(true);
    expect(log.some((l) => l.startsWith('git worktree add'))).toBe(true);
    const log2: string[] = [];
    await ensureBuild('origin/main', { repoRoot: '/repo', cacheDir: tmp(), exec: unwrapped(log2), lowPriority: { nice: true, ionice: false } });
    expect(log2.some((l) => l.startsWith('nice -n 19 npm ci'))).toBe(true);
    expect(log2.some((l) => l.startsWith('nice -n 19 ionice'))).toBe(false);
    expect(withPriority('npm', ['ci'], undefined)).toEqual({ cmd: 'npm', args: ['ci'] });
    expect(buildPriority('win32')).toEqual({ nice: false, ionice: false });
    expect(buildPriority('linux', () => true)).toEqual({ nice: true, ionice: true });
    expect(buildPriority('linux', () => false)).toEqual({ nice: true, ionice: false });
  });

  it('a failed build leaves no servable directory and cleans the worktree', async () => {
    const cache = tmp();
    const log: string[] = [];
    await expect(ensureBuild('x', { repoRoot: '/repo', cacheDir: cache, exec: execFor(log, { failBuild: true }) })).rejects.toThrow(/vite build exited 1/);
    expect(existsSync(join(cache, SHA))).toBe(false);
    expect(existsSync(join(cache, `${SHA}.partial`))).toBe(false);
    expect(log.some((l) => l.startsWith('git worktree remove --force'))).toBe(true);
  });

  it('resolveSha refuses an option-shaped revision and a non-sha answer', async () => {
    await expect(resolveSha('--upload-pack=x', { repoRoot: '/r', exec: async () => ({ code: 0, stdout: SHA }) })).rejects.toThrow(/not a usable revision/);
    await expect(resolveSha('main', { repoRoot: '/r', exec: async () => ({ code: 0, stdout: 'garbage' }) })).rejects.toThrow(/not a 40-hex sha/);
  });
});

describe('static server', () => {
  it('keeps requests inside the root and falls back to index.html', () => {
    expect(resolveRequest('/srv/a', '/assets/x.js?v=1')).toBe('/srv/a/assets/x.js');
    expect(resolveRequest('/srv/a', '/../etc/passwd')).toBeNull();
    expect(resolveRequest('/srv/a', '/%2e%2e/etc/passwd')).toBeNull();
    expect(resolveRequest('/srv/a', '/a%00b')).toBeNull();
  });

  it('startOnFreePort takes the next free port when the wanted one is busy, and never attaches to the busy one', async () => {
    const root = mkdtempSync(join(tmpdir(), 'perfab-sp-'));
    try {
      writeFileSync(join(root, 'index.html'), 'X');
      const first = await startStaticServer(0, root);
      try {
        const busy = Number(new URL(first.url).port);
        const second = await startOnFreePort(busy, root);
        try {
          expect(Number(new URL(second.url).port)).toBeGreaterThan(busy);
          expect(await (await fetch(second.url)).text()).toBe('X');
        } finally { await second.close(); }
      } finally { await first.close(); }
    } finally { rmSync(root, { recursive: true, force: true }); }
  });

  it('serves the current root and swaps it between requests, never from a cache', async () => {
    const a = mkdtempSync(join(tmpdir(), 'perfab-s1-')), b = mkdtempSync(join(tmpdir(), 'perfab-s2-'));
    try {
      writeFileSync(join(a, 'index.html'), 'A'); writeFileSync(join(b, 'index.html'), 'B'); writeFileSync(join(b, 'x.js'), 'console.log(1)');
      const srv = await startStaticServer(0, a);
      try {
        const get = async (p: string) => { const r = await fetch(srv.url + p); return { status: r.status, text: await r.text(), type: r.headers.get('content-type'), cc: r.headers.get('cache-control') }; };
        expect(await get('')).toMatchObject({ status: 200, text: 'A', cc: 'no-store' });
        srv.setRoot(b);
        expect((await get('')).text).toBe('B');
        expect(await get('x.js')).toMatchObject({ text: 'console.log(1)', type: 'text/javascript; charset=utf-8' });
        expect((await get('nope/deep')).text).toBe('B');
      } finally { await srv.close(); }
    } finally { rmSync(a, { recursive: true, force: true }); rmSync(b, { recursive: true, force: true }); }
  });
});

describe('pixel capture and comparison', () => {
  const W = 40, H = 30;
  /** A GL-order RGBA capture (bottom row first) with a gradient so a diff has somewhere to show. */
  function raw(mutate?: (px: Uint8Array) => void, masks: Array<[number, number, number, number]> = []) {
    const px = new Uint8Array(W * H * 4);
    for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) { const i = (y * W + x) * 4; px[i] = x * 6; px[i + 1] = y * 8; px[i + 2] = 90; px[i + 3] = 255; }
    mutate?.(px);
    return { w: W, h: H, b64: Buffer.from(px).toString('base64'), masks };
  }
  const paint = (x0: number, y0: number, x1: number, y1: number) => (px: Uint8Array): void => { for (let y = y0; y < y1; y++) for (let x = x0; x < x1; x++) { const i = (y * W + x) * 4; px[i] = 255; px[i + 1] = 0; px[i + 2] = 255; } };

  it('identical captures differ by 0 %, a painted block by its share of the pixels', () => {
    const a = encodeCapture(raw()), b = encodeCapture(raw());
    expect(comparePngs(a.png, b.png)).toBe(0);
    const c = encodeCapture(raw(paint(10, 10, 20, 20))); // 10 x 10 of 1200
    const pct = comparePngs(a.png, c.png);
    expect(pct).toBeGreaterThan(5);
    expect(pct).toBeLessThanOrEqual((100 * 100) / (W * H) + 1e-9);
  });

  it('a masked region is left out of both the difference and the denominator', () => {
    const a = encodeCapture(raw(undefined, [[10, 10, 20, 20]]));
    const c = encodeCapture(raw(paint(10, 10, 20, 20), [[10, 10, 20, 20]]));
    expect(a.maskedPct).toBeCloseTo((100 * 100) / (W * H), 6);
    expect(comparePngs(a.png, c.png)).toBe(0); // the only change is under the mask
    const d = encodeCapture(raw(paint(0, 0, 4, 4), [[10, 10, 20, 20]]));
    expect(comparePngs(a.png, d.png)).toBeGreaterThan(0); // a change outside it still counts
    // the PNG is top-down: a GL bottom-row mask lands in the PNG's last row
    const bottom = PNG.sync.read(encodeCapture(raw(undefined, [[0, 0, W, 1]])).png);
    expect(bottom.data[((H - 1) * W) * 4 + 3]).toBe(0);
    expect(bottom.data[3]).toBe(255);
  });

  it('a size mismatch is 100 % and an all-masked pair is refused', () => {
    const small = new PNG({ width: 4, height: 4 });
    expect(comparePngs(encodeCapture(raw()).png, PNG.sync.write(small))).toBe(100);
    const all = encodeCapture(raw(undefined, [[0, 0, W, H]]));
    expect(() => comparePngs(all.png, all.png)).toThrow(/every pixel is masked/);
    expect(() => encodeCapture({ w: 2, h: 2, b64: 'AAAA', masks: [] })).toThrow(/expected 16/);
  });
});


// ---------------------------------------------------------------------------------------------------------------------
// Review round 1 (2026-12-04): F3-F12

/** A runner that throws `err` on its Nth call (1-based), delegating to `inner` otherwise. */
function throwingAt(inner: Fake, n: number, err: Error): Fake {
  let calls = 0;
  return { requests: inner.requests, runner: async (req) => { if (++calls === n) throw err; return inner.runner(req); } };
}

describe('F3: an interrupted run still reports what it measured, with the original exit code', () => {
  it('runAb: RunStop(10) at session 7 gives undecided (interrupted) from the 3 completed pairs and keeps exit 10', async () => {
    const f = throwingAt(fake([FLOOR_VALUE * 1.8, FLOOR_VALUE * 1.8]), 7, new RunStop(10, 'preflight skipped: the game is open'));
    const { result, exitCode } = await runAb(CFG, deps(f));
    expect(exitCode).toBe(10);
    expect(result.interrupted).toEqual({ reason: 'preflight skipped: the game is open', exitCode: 10 });
    expect(result.budget.stoppedBy).toBe('interrupted');
    for (const s of SC) {
      const r = result.scenarios[s.name];
      expect(r.verdict).toBe('undecided (interrupted)');
      expect(r.reason).toMatch(/interrupted: preflight skipped.*after 3 sessions per arm/);
      expect(r.sessionsPerArm).toBe(3);
      expect(r.frame).toBeDefined();
    }
    expect(result.verdict).toBe('undecided (interrupted)');
    expect(formatReport(result).join('\n')).toMatch(/INTERRUPTED \(exit 10\)/);
  });

  it('runAb: an ordinary error before any statistic gives exit 2, no frame, and the scenarios marked', async () => {
    const f = throwingAt(fake([0, 0]), 2, new Error('browser went away'));
    const { result, exitCode } = await runAb(CFG, deps(f));
    expect(exitCode).toBe(2);
    expect(result.scenarios[SC[0].name]).toMatchObject({ verdict: 'undecided (interrupted)', sessionsPerArm: 0 }); // base session 0 finished, cand session 0 threw: no complete pair
    expect(result.scenarios[SC[0].name].frame).toBeUndefined();
    expect(result.interrupted?.reason).toBe('browser went away');
  });

  it('runAb: a scenario already decided keeps its verdict when a later session is interrupted', async () => {
    // scenario 0 is decided at the first look (large effect); scenario 1 is not: the 7th session stops the run
    const f = throwingAt(fake([FLOOR_VALUE * 4, FLOOR_VALUE * 1.8]), 7, new RunStop(10, 'skip'));
    const { result } = await runAb(CFG, deps(f));
    expect(result.scenarios[SC[0].name].verdict).toBe('regressed');
    expect(result.scenarios[SC[1].name].verdict).toBe('undecided (interrupted)');
  });

  it('runAa: RunStop(10) at session 6 still writes the partial pool, with stoppedBy interrupted and exit 10', async () => {
    const store = Object.assign(memoryFloorStore(), { readPng: () => null, writePng: () => undefined });
    const f = throwingAt(fake([0, 0]), 6, new RunStop(10, 'preflight skipped'));
    const { result, exitCode } = await runAa({ base: 'basesha', label: 'aa', sessionsPerArm: 3, pool: 10, budgetMs: 1e12, noPixels: true, seed: 3 }, { scenarios: SC, runSession: f.runner, floors: store, machine: 'm', buildEnv: 'be', origin: ORIGIN, settingsHash, comparePixels: () => 0, now: () => NOW, log: () => undefined });
    expect(exitCode).toBe(10);
    expect(result.budget.stoppedBy).toBe('interrupted');
    expect(result.interrupted?.reason).toBe('preflight skipped');
    const key = floorKey({ machine: 'm', scenario: SC[0].name, settingsHash: settingsHash(SC[0]), buildEnv: 'be', sessionsPerArm: 3 });
    expect(store.read(key)!.sessions).toHaveLength(5);
    expect(store.read(key)!.floor).toBeNull();
  });
});

describe('F5: noisier than the floor pool (the regime modes)', () => {
  const floor = FLOORS[0].floor!;
  const calm = [[10], [10.1], [9.9]];
  const noisy = [[10], [13], [7]], noisyC = [[50], [53], [47]]; // a huge shift: decisive on its own, so only the regime handling can stop it
  const common = { floor, final: false, interimMult: INTERIM_FLOOR_MULT, finalMult: FINAL_FLOOR_MULT, seed: 1, iters: 200 };

  it('reject (the first build): a decided timing verdict from sessions much noisier than the pool is not-comparable (floor regime)', () => {
    const base = { ...common, regimeMode: 'reject' as const };
    const calmOut = decideLook({ ...base, base: calm, cand: calm.map(([x]) => [x + FLOOR_VALUE * 4]), impliedSpread: 0.15 });
    expect(calmOut.verdict).toBe('regressed');
    expect(calmOut.regimeRatio).not.toBeNull();
    const out = decideLook({ ...base, base: noisy, cand: noisyC, impliedSpread: FLOORS[0].impliedSpread! * 0.2 });
    expect(out).toMatchObject({ decided: true, verdict: 'not-comparable' });
    expect(out.why).toMatch(/floor regime/);
    expect(out.regimeRatio!).toBeGreaterThan(REGIME_RATIO_MAX);
    expect(decideLook({ ...base, base: noisy, cand: noisyC, impliedSpread: 3 }).verdict).toBe('regressed'); // the spread the pool really had: judged normally
    expect(decideLook({ ...base, base: noisy, cand: noisyC }).verdict).toBe('regressed'); // no stored spread: no handling
  });

  it('defer: an interim look over the limit adds a pair instead of deciding; the final look over the limit is not-comparable', () => {
    const base = { ...common, regimeMode: 'defer' as const, base: noisy, cand: noisyC, impliedSpread: FLOORS[0].impliedSpread! * 0.2 };
    const mid = decideLook(base);
    expect(mid).toMatchObject({ decided: false, verdict: null });
    expect(mid.why).toMatch(/deferred/);
    expect(decideLook({ ...base, final: true })).toMatchObject({ decided: true, verdict: 'not-comparable' });
  });

  it('scale (shipped): the floor is multiplied by max(1, armSpread / pool spread) at every look, never below the stored floor, and the stat reports it', () => {
    expect(REGIME_MODE).toBe('scale');
    const calmOut = decideLook({ ...common, base: calm, cand: calm.map(([x]) => [x + FLOOR_VALUE * 4]), impliedSpread: 3 }); // pool far noisier than this run: no scaling
    expect(calmOut.floorScale).toBe(1);
    expect(calmOut.stat.noiseFloorMs).toBeCloseTo(FLOOR_VALUE, 9);
    expect(calmOut.verdict).toBe('regressed');
    const pool = 0.4;
    const out = decideLook({ ...common, base: noisy, cand: noisy.map(([x]) => [x + FLOOR_VALUE * 1.2]), impliedSpread: pool });
    expect(out.regimeRatio!).toBeCloseTo(out.armSpread / pool, 9);
    expect(out.floorScale).toBeCloseTo(out.regimeRatio!, 9);
    expect(out.floorScale).toBeGreaterThan(2);
    expect(out.stat.noiseFloorMs).toBeCloseTo(FLOOR_VALUE * out.floorScale, 9);
    // the same shift that clears the plain floor is not decisive against the scaled one (a calm run, a pool 4x calmer still)
    const quiet = [[10], [10.2], [9.8]], shifted = quiet.map(([x]) => [x + FLOOR_VALUE * 1.5]);
    const q = { ...common, base: quiet, cand: shifted, impliedSpread: 0.05, final: true };
    expect(decideLook({ ...q, regimeMode: 'off' }).verdict).toBe('regressed');
    const scaled = decideLook(q);
    expect(scaled.floorScale).toBeGreaterThan(3);
    expect(scaled.verdict).not.toBe('regressed');
    // a dead zone leaves a modest excess alone
    expect(decideLook({ ...common, base: noisy, cand: noisy, impliedSpread: pool, regimeDead: 1e6 }).floorScale).toBe(1);
  });

  it('runAb records armSpread, the pool spread, the ratio and the floor scale next to the floor; minDetectableMs follows the scaled floor', async () => {
    const tiny = FLOORS.map((fl) => ({ ...fl, impliedSpread: 0.001 }));
    const { result } = await runAb(CFG, deps(fake([FLOOR_VALUE * 4, FLOOR_VALUE * 4]), { floors: tiny }));
    for (const sc of SC) {
      const r = result.scenarios[sc.name];
      expect(r.verdict).not.toBe('regressed'); // the floor was scaled by the huge ratio: the shift no longer clears it
      expect(r.floorScale).toBeGreaterThan(10);
      expect(r.armSpread).toBeGreaterThan(0);
      expect(r.impliedSpread).toBe(0.001);
      expect(r.minDetectableMs).toBeCloseTo(FINAL_FLOOR_MULT * FLOOR_VALUE * r.floorScale!, 6);
    }
    const rej = await runAb({ ...CFG, regimeMode: 'reject' }, deps(fake([FLOOR_VALUE * 4, FLOOR_VALUE * 4]), { floors: tiny }));
    expect(rej.result.scenarios[SC[0].name]).toMatchObject({ verdict: 'not-comparable' });
    expect(rej.result.scenarios[SC[0].name].reason).toMatch(/floor regime/);
    const ok = (await runAb(CFG, deps(fake([FLOOR_VALUE * 4, FLOOR_VALUE * 4])))).result.scenarios[SC[0].name];
    expect(ok.verdict).toBe('regressed');
    expect(ok.floorScale).toBe(1);
    expect(ok.armSpread).toBeGreaterThan(0);
    expect(ok.impliedSpread).toBe(FLOORS[0].impliedSpread);
  });
});

describe('F6: what the A/B can resolve', () => {
  it('every scenario with a floor carries minDetectableMs = the final multiplier x the floor, and a neutral report says so', async () => {
    const { result } = await runAb(CFG, deps(fake([0, 0])));
    const r = result.scenarios[SC[0].name];
    expect(r.verdict).toBe('neutral');
    expect(r.minDetectableMs).toBeCloseTo(FINAL_FLOOR_MULT * FLOOR_VALUE, 9);
    const text = formatReport(result).join('\n');
    expect(text).toContain(`neutral (cannot resolve effects under ~${(FINAL_FLOOR_MULT * FLOOR_VALUE).toFixed(3)} ms)`);
    expect(text).toMatch(/min detectable \(final-look bar\)/);
    expect(result.notes.join(' ')).toMatch(/screening ablate.*resolves much smaller/);
  });
});

describe('F7: the machine fingerprint', () => {
  const base = { host: 'h', gpus: ['NVIDIA GeForce RTX 4080 SUPER', 'AMD Radeon(TM) Graphics'], drivers: ['32.0.16.1088', '32.0.11024.2'], edge: '150.0.1.2' };
  it('is order-independent and ignores virtual, remote and Microsoft adapters', () => {
    const fp = machineFingerprint(base);
    expect(machineFingerprint({ ...base, gpus: [...base.gpus].reverse(), drivers: [...base.drivers].reverse() })).toBe(fp);
    expect(machineFingerprint({ ...base, gpus: [...base.gpus, 'Microsoft Remote Display Adapter', 'Virtual Desktop Monitor'] })).toBe(fp);
    expect(realGpuNames(['Microsoft Basic Render Driver', 'Parsec Virtual Display', 'NVIDIA GeForce RTX 4080 SUPER'])).toEqual(['NVIDIA GeForce RTX 4080 SUPER']);
  });
  it('changes with the host, a GPU, a driver version or the Edge version', () => {
    const fp = machineFingerprint(base);
    expect(new Set([fp, machineFingerprint({ ...base, host: 'h2' }), machineFingerprint({ ...base, drivers: ['32.0.16.1089', '32.0.11024.2'] }), machineFingerprint({ ...base, edge: '150.0.1.3' }), machineFingerprint({ ...base, gpus: [base.gpus[0]] })]).size).toBe(5);
  });
  it('parses the PowerShell answer: controllers with drivers, then the Edge line', () => {
    const q = parseMachineQuery('NVIDIA GeForce RTX 4080 SUPER|32.0.16.1088\r\nMicrosoft Remote Display Adapter|10.0.1\r\nAMD Radeon(TM) Graphics|32.0.11024.2\r\nEDGE=150.0.1.2\r\n');
    expect(q).toEqual({ gpus: ['NVIDIA GeForce RTX 4080 SUPER', 'AMD Radeon(TM) Graphics'], drivers: ['32.0.16.1088', '32.0.11024.2'], edge: '150.0.1.2' });
    expect(parseMachineQuery('')).toEqual({ gpus: [], drivers: [], edge: null });
  });
  it('the build environment is part of the floor key', () => {
    expect(buildEnvHash({ A: '1' })).not.toBe(buildEnvHash({ A: '2' }));
    expect(buildEnvHash({ A: '1', B: '2' })).toBe(buildEnvHash({ B: '2', A: '1' }));
  });
});

describe('F8: the pixel floor', () => {
  it('is the p99 of the A/A pair diffs, and null under 20 pairs', () => {
    const diffs = Array.from({ length: 45 }, (_, i) => (i === 44 ? 3 : i / 100));
    expect(pixelFloorFromPairs(diffs)).toBe(percentile(diffs, 99));
    expect(pixelFloorFromPairs(diffs)!).toBeGreaterThan(percentile(diffs, 95));
    expect(pixelFloorFromPairs(diffs.slice(0, 19))).toBeNull();
  });
});

describe('F9: the budget measures the whole session call', () => {
  it('charges the clock time of a session (lock wait, preflight) even when the runner reports little', async () => {
    let t = 0;
    const inner = fake([0, 0], { wallMs: 1000 });
    const runner: SessionRunner = async (req) => { t += 400_000; return inner.runner(req); };
    const { result } = await runAb({ ...CFG, budgetMs: 1_500_000, estimateSessionMs: 1000 }, deps({ requests: inner.requests, runner }, { clock: () => t }));
    expect(result.budget.stoppedBy).toBe('budget');
    expect(result.sessions).toHaveLength(2);
    expect(result.budget.spentMs).toBe(800_000);
  });

  it('charges a session that throws, and caps each lock wait at the remaining budget', async () => {
    let t = 0;
    const inner = fake([0, 0], { wallMs: 100_000 });
    const waits: number[] = [];
    const runner: SessionRunner = async (req) => { waits.push(req.lockWaitSecs); t += 250_000; if (inner.requests.length >= 3) throw new RunStop(10, 'x'); return inner.runner(req); };
    const { result } = await runAb({ ...CFG, budgetMs: 1_200_000 }, deps({ requests: inner.requests, runner }, { clock: () => t }));
    expect(result.budget.spentMs).toBe(1_000_000); // 3 sessions finished and the 4th threw, 250 s each: the throw is charged too
    expect(waits).toEqual([600, 600, 600, 450]); // min(600, the remaining budget in s)
    const g = fake([FLOOR_VALUE * 1.8, FLOOR_VALUE * 1.8], { wallMs: 100_000 });
    await runAb({ ...CFG, budgetMs: 900_000, estimateSessionMs: 100_000 }, deps(g));
    expect(g.requests.every((r) => r.lockWaitSecs <= 600 && r.lockWaitSecs >= 1)).toBe(true);
    expect(g.requests[g.requests.length - 1].lockWaitSecs).toBe(Math.floor((900_000 - 100_000 * (g.requests.length - 1)) / 1000));
  });
});

describe('F10 / F11: locks and floor files', () => {
  const dirs: string[] = [];
  const tmp = (): string => { const d = mkdtempSync(join(tmpdir(), 'perfab-lk-')); dirs.push(d); return d; };
  afterAll(() => { for (const d of dirs) rmSync(d, { recursive: true, force: true }); });
  const SHA = 'b'.repeat(40);

  it('two concurrent builds of one sha build once and do not clobber each other', async () => {
    const cache = tmp();
    const log: string[] = [];
    let building = 0, maxBuilding = 0;
    const exec: Exec = async (cmd, args, o) => {
      log.push(`${cmd} ${args[0]}`);
      if (cmd === 'git' && args[0] === 'rev-parse') return { code: 0, stdout: `${SHA}\n` };
      if (cmd === 'git' && args[0] === 'worktree' && args[1] === 'add') { mkdirSync(args[3], { recursive: true }); return { code: 0, stdout: '' }; }
      if (cmd === 'npx' && args[0] === 'vite') {
        building++; maxBuilding = Math.max(maxBuilding, building);
        await new Promise((r) => setTimeout(r, 60));
        mkdirSync(join(o.cwd, 'dist', 'web'), { recursive: true });
        writeFileSync(join(o.cwd, 'dist', 'web', 'index.html'), '<html></html>');
        building--;
      }
      return { code: 0, stdout: '' };
    };
    const [a, b] = await Promise.all([ensureBuild('rev', { repoRoot: '/r', cacheDir: cache, exec }), ensureBuild('rev', { repoRoot: '/r', cacheDir: cache, exec })]);
    expect(maxBuilding).toBe(1);
    expect(log.filter((l) => l === 'npx vite')).toHaveLength(1);
    expect([a.cached, b.cached].sort()).toEqual([false, true]);
    expect(existsSync(join(a.dir, 'index.html'))).toBe(true);
    expect(existsSync(join(cache, '.locks', `${SHA}.lock`))).toBe(false);
  });

  it('withDirLock serialises callers, reclaims a lock whose owner died, and times out on a live one', async () => {
    const lock = join(tmp(), 'x.lock');
    const order: string[] = [];
    await Promise.all([1, 2].map((n) => withDirLock(lock, async () => { order.push(`in${n}`); await new Promise((r) => setTimeout(r, 40)); order.push(`out${n}`); }, { pollMs: 5 })));
    expect(order.join()).toMatch(/^in(\d),out\1,in(\d),out\2$/);
    mkdirSync(lock);
    writeFileSync(join(lock, 'owner.json'), JSON.stringify({ pid: 2 ** 22 + 12345, holder: 'dead' }));
    expect(tryTakeDirLock(lock)).toBe(true); // dead owner: reclaimed
    expect(tryTakeDirLock(lock)).toBe(false); // ours, alive
    await expect(withDirLock(lock, async () => 1, { waitMs: 60, pollMs: 10 })).rejects.toThrow(/could not take the lock/);
    releaseDirLock(lock);
    expect(existsSync(lock)).toBe(false);
  });

  it('floor writes use unique temp names: many concurrent writes leave one valid file and no temp files', async () => {
    const dir = tmp();
    const store = dirFloorStore(dir);
    const f = FLOORS[0];
    await Promise.all(Array.from({ length: 25 }, () => Promise.resolve().then(() => store.write(f))));
    expect(store.read(f.key)!.key).toBe(f.key);
    expect(readdirSync(dir).filter((n) => n.endsWith('.tmp'))).toEqual([]);
  });

  it('temp names are unique per write and carry the pid (another process cannot pick the same one)', () => {
    const a = uniqueTmpName('/x/f.json'), b = uniqueTmpName('/x/f.json');
    expect(a).not.toBe(b);
    expect(a).toContain(`.${process.pid}.`);
    expect(a.endsWith('.tmp')).toBe(true);
  });

  it('an unreadable floor file is not-comparable (floor unreadable) in a candidate run, and --aa rebuilds it', async () => {
    const dir = tmp();
    const store = dirFloorStore(dir);
    const key = FLOORS[0].key;
    writeFileSync(join(dir, `${key}.json`), '{ truncated');
    const g = fake([0, 0]);
    const { result } = await runAb(CFG, deps(g, { floors: [] }));
    expect(result.scenarios[SC[0].name].reason).toMatch(/no floor|missing|stale/i); // control: a missing floor has its own reason
    const unreadable = await runAb(CFG, { ...deps(g), floors: store });
    expect(unreadable.result.scenarios[SC[0].name]).toMatchObject({ verdict: 'not-comparable' });
    expect(unreadable.result.scenarios[SC[0].name].reason).toMatch(/floor unreadable/);
    expect(unreadable.result.scenarios[SC[1].name].reason).not.toMatch(/floor unreadable/); // the other scenario's floor was simply never written
  });

  it('--aa takes the floor lock around each floor read-modify-write (the write happens while it is held)', async () => {
    const mem = memoryFloorStore();
    const held = new Set<string>();
    const writesWhileHeld: boolean[] = [];
    const store = Object.assign(mem, {
      readPng: () => null, writePng: () => undefined,
      write: (f: FloorFile) => { writesWhileHeld.push(held.has(f.key)); mem.files.set(f.key, f); },
      lock: async <T,>(k: string, fn: () => Promise<T>): Promise<T> => { held.add(k); try { return await fn(); } finally { held.delete(k); } },
    });
    await runAa({ base: 'basesha', label: 'aa', sessionsPerArm: 3, pool: 10, budgetMs: 1e12, noPixels: true, seed: 3 }, { scenarios: SC, runSession: fake([0, 0]).runner, floors: store, machine: 'm', buildEnv: 'be', origin: ORIGIN, settingsHash, comparePixels: () => 0, now: () => NOW, log: () => undefined });
    expect(writesWhileHeld.length).toBeGreaterThanOrEqual(2);
    expect(writesWhileHeld.every(Boolean)).toBe(true);
  });

  it('concurrent --aa runs on one floor lose no update: the read-modify-write runs under the floor lock', async () => {
    const dir = tmp();
    const base = dirFloorStore(dir);
    const pngs = new Map<string, Buffer>();
    const store = Object.assign(base, { readPng: (k: string, i: number) => pngs.get(`${k}/${i}`) ?? null, writePng: (k: string, i: number, b: Buffer) => { pngs.set(`${k}/${i}`, b); } });
    const run = (): Promise<unknown> => runAa({ base: 'basesha', label: 'aa', sessionsPerArm: 3, pool: 10, budgetMs: 1e12, noPixels: true, seed: 3 }, { scenarios: SC, runSession: fake([0, 0]).runner, floors: store, machine: 'm', buildEnv: 'be', origin: ORIGIN, settingsHash, comparePixels: () => 0, now: () => NOW, log: () => undefined });
    await Promise.all([run(), run()]);
    const key = floorKey({ machine: 'm', scenario: SC[0].name, settingsHash: settingsHash(SC[0]), buildEnv: 'be', sessionsPerArm: 3 });
    expect(store.read(key)!.sessions).toHaveLength(20);
    expect(existsSync(join(dir, '.locks', `${key}.lock`))).toBe(false);
  });
});

describe('F12: the population gate applies to A/A sessions', () => {
  it('drops and flags a session whose world differs from the pool first, and the pool carries the first fingerprint', async () => {
    const store = Object.assign(memoryFloorStore(), { readPng: () => null, writePng: () => undefined });
    const drift = { ...FP, total: 40, byWcid: { '1': 40 } };
    const f = fake([0, 0], { fingerprint: (req, name) => (req.index === 3 && name === SC[0].name ? drift : FP) });
    const { result } = await runAa({ base: 'basesha', label: 'aa', sessionsPerArm: 3, pool: 10, budgetMs: 1e12, noPixels: true, seed: 3 }, { scenarios: SC, runSession: f.runner, floors: store, machine: 'm', buildEnv: 'be', origin: ORIGIN, settingsHash, comparePixels: () => 0, now: () => NOW, log: () => undefined });
    const a = result.floors[SC[0].name], b = result.floors[SC[1].name];
    expect(a.sessions).toBe(9);
    expect(a.dropped).toHaveLength(1);
    expect(a.dropped[0]).toMatchObject({ index: 3 });
    expect(a.dropped[0].reason).toMatch(/not comparable to the pool's first session/);
    expect(b.sessions).toBe(10);
    const key = floorKey({ machine: 'm', scenario: SC[0].name, settingsHash: settingsHash(SC[0]), buildEnv: 'be', sessionsPerArm: 3 });
    expect(store.read(key)!.refFingerprint).toEqual(FP);
  });

  it('drops and flags an A/A session whose population drifted DURING its recorder window', async () => {
    const store = Object.assign(memoryFloorStore(), { readPng: () => null, writePng: () => undefined });
    const f = fake([0, 0], { populationDrift: (req, name) => (req.index === 3 && name === SC[0].name ? ['total 40 vs 22'] : undefined) });
    const { result } = await runAa({ base: 'basesha', label: 'aa', sessionsPerArm: 3, pool: 10, budgetMs: 1e12, noPixels: true, seed: 3 }, { scenarios: SC, runSession: f.runner, floors: store, machine: 'm', buildEnv: 'be', origin: ORIGIN, settingsHash, comparePixels: () => 0, now: () => NOW, log: () => undefined });
    const a = result.floors[SC[0].name];
    expect(a.dropped).toHaveLength(1);
    expect(a.dropped[0]).toMatchObject({ index: 3 });
    expect(a.dropped[0].reason).toMatch(/population drifted during the recorder window: total 40 vs 22/);
  });
});

describe('F2: the preflight ignores the ports this run owns', () => {
  it('drops the attached Edge debugging port, the game server port and the run\'s own static server from the busy-port list', () => {
    // defaults: Vite 3215, Edge 9345 and the lab Firefox's BiDi port 9346 are busy-checked
    expect(liveOptsFor([], null, {}).ports).toEqual([3215, 9345, 9346]);
    // an attached Edge on 9345 is the run's own, not a stranger
    expect(liveOptsFor(['--attach', 'http://localhost:9345'], null, {}).ports).toEqual([3215, 9346]);
    // AC_BASE on the Vite port is the game server this run needs
    expect(liveOptsFor([], null, { AC_BASE: 'http://localhost:3215/' }).ports).toEqual([9345, 9346]);
    // the static server this tool started, on a default port
    expect(liveOptsFor([], 'http://127.0.0.1:3215/', {}).ports).toEqual([9345, 9346]);
    // a static server elsewhere changes nothing
    expect(liveOptsFor([], 'http://127.0.0.1:3290/', {}).ports).toEqual([3215, 9345, 9346]);
  });
});

describe('N1: the live runner restores AC_BASE, so every session excludes the same ports', () => {
  const STACK = 'http://localhost:3215/';
  const SERVER = 'http://127.0.0.1:3290/';
  const run = (): SessionRun => ({ scenarios: {}, wallMs: 1 });

  it('two sessions get the same busy-port list (the static port is excluded, the stack port is not) and AC_BASE is the static server only inside a session', async () => {
    const saved = process.env.AC_BASE;
    process.env.AC_BASE = STACK; // the owner's Vite stack, started before the tool
    try {
      const ports: number[][] = [];
      const insideBase: (string | undefined)[] = [];
      const runner = makeLiveSessionRunner({
        buildDirOf: () => '/b', setServerRoot: () => undefined, serverUrl: () => SERVER, log: () => undefined,
        live: () => liveOptsFor([], SERVER),
        runLive: async (fn, opts) => { ports.push([...(opts?.ports ?? [])]); return fn({} as never); },
        body: async () => { insideBase.push(process.env.AC_BASE); return run(); },
      });
      const req = { side: 'base', sha: 'x', index: 0, scenarios: [], profile: false, pixels: false, lockWaitSecs: 5 } as SessionRequest;
      await runner(req);
      expect(process.env.AC_BASE).toBe(STACK);
      await runner({ ...req, index: 1 });
      expect(process.env.AC_BASE).toBe(STACK);
      // Vite 3215 is the stack the run needs (its own, excluded); Edge 9345 and the lab Firefox 9346 are a stranger's if listening
      expect(ports).toEqual([[9345, 9346], [9345, 9346]]);
      expect(insideBase).toEqual([SERVER, SERVER]);
    } finally { if (saved === undefined) delete process.env.AC_BASE; else process.env.AC_BASE = saved; }
  });

  it('withAcBase restores an unset variable and a set one, also when the function throws', async () => {
    const saved = process.env.AC_BASE;
    try {
      delete process.env.AC_BASE;
      await expect(withAcBase('http://a/', async () => { expect(process.env.AC_BASE).toBe('http://a/'); throw new Error('x'); })).rejects.toThrow('x');
      expect('AC_BASE' in process.env).toBe(false);
      process.env.AC_BASE = 'http://orig/';
      await withAcBase('http://a/', async () => undefined);
      expect(process.env.AC_BASE).toBe('http://orig/');
    } finally { if (saved === undefined) delete process.env.AC_BASE; else process.env.AC_BASE = saved; }
  });

  it('the session URL carries debug=1: a production-shaped build installs window.__ac only then (the 2026-12-04 night never entered the world without it)', async () => {
    const env = { AC_BASE: 'http://127.0.0.1:3290/', AC_BRIDGE: 'ws://127.0.0.1:9090' } as NodeJS.ProcessEnv;
    const url = new URL(await sessionGameUrl(SC[0], env, []));
    expect(url.origin).toBe('http://127.0.0.1:3290');
    expect(url.searchParams.get('debug')).toBe('1');
    // The consumer: the page's own gate, as the static server's build (VITE_ACJS_URL_OVERRIDES=1, not DEV) evaluates it. The failing shape is the URL without `debug`.
    expect(debugToolsEnabled(false, url.search, true)).toBe(true);
    const without = new URL(url); without.searchParams.delete('debug');
    expect(debugToolsEnabled(false, without.search, true)).toBe(false);
    // The rest of the URL is unchanged: login, perf-ab cache-buster, diagnostics, the first scenario's pins.
    expect(url.searchParams.get('account')).toBeTruthy();
    expect(url.searchParams.get('cb')).toBe('perf-ab');
    expect(url.searchParams.get('diag')).toBe('1');
    expect(url.searchParams.get('degmul')).toBe(String(SC[0].pins.degmul));
    expect(url.searchParams.get('renderAdapt')).toBe(String(SC[0].pins.renderAdapt));
    expect(url.searchParams.get('bridge')).toBe('ws://127.0.0.1:9090');
    expect(url.searchParams.getAll('debug')).toHaveLength(1);
  });

  it('the session URL is the pre-debug URL (built by hand from the old inline code at a8c05bc9~1) with `debug=1` after diag and before the pins', async () => {
    const env = { AC_BASE: 'http://127.0.0.1:3290/', AC_BRIDGE: 'ws://127.0.0.1:9090', AC_ACCOUNT: 'perfacct', AC_PASSWORD: 'perfpw' } as NodeJS.ProcessEnv;
    const { degmul, renderAdapt } = SC[0].pins;
    const old = `http://127.0.0.1:3290/?ace&bridge=ws://127.0.0.1:9090&account=perfacct&password=perfpw&cb=perf-ab&diag=1&degmul=${degmul}&renderAdapt=${renderAdapt}`;
    const url = await sessionGameUrl(SC[0], env, []);
    expect(url).toBe(old.replace('&diag=1&', '&diag=1&debug=1&'));
    // The old URL is the new one with debug removed: nothing else moved or dropped (password and param order included).
    expect(url.replace('&debug=1', '')).toBe(old);
  });

  it('a --param after the tool params still wins (debug included), and diag=0 stays honoured', async () => {
    const env = { AC_BASE: 'http://127.0.0.1:3290/', AC_BRIDGE: 'ws://127.0.0.1:9090' } as NodeJS.ProcessEnv;
    const url = new URL(await sessionGameUrl(SC[0], env, ['--param', 'diag=0', '--param', 'debug=0']));
    expect(url.searchParams.get('diag')).toBe('0');
    expect(url.searchParams.getAll('debug')).toEqual(['0']);
    // The REAL effect: the page's own gate tests key presence, so `debug=0` still installs the globals. `--param debug=0` rewrites the URL text only.
    expect(debugToolsEnabled(false, url.search, true)).toBe(true);
  });

  it('a body that throws is rethrown, and a preflight skip is a RunStop with the skip code', async () => {
    const mk = (code: number | null, err?: Error) => makeLiveSessionRunner({
      buildDirOf: () => '/b', setServerRoot: () => undefined, serverUrl: () => SERVER, log: () => undefined,
      runLive: async (fn) => (code === null ? fn({} as never) : code),
      body: async () => { if (err) throw err; return run(); },
    });
    const req = { side: 'base', sha: 'x', index: 0, scenarios: [], profile: false, pixels: false, lockWaitSecs: 5 } as SessionRequest;
    await expect(mk(null, new Error('boom'))(req)).rejects.toThrow('boom');
    await expect(mk(10)(req)).rejects.toMatchObject({ exitCode: 10 });
  });
});

describe('N4: the screening child loads the same served build and URL as the sessions (the 2026-12-04 night died on net::ERR_CONNECTION_REFUSED at localhost:3000)', () => {
  const STATIC = 'http://127.0.0.1:3290/';
  // The caller's environment as the night launcher has it: bridge and account set, NO AC_BASE (perf-ab sets it only around a session).
  const CALLER = { AC_BRIDGE: 'ws://127.0.0.1:9090', AC_ACCOUNT: 'perfacct', AC_PASSWORD: 'perfpw' } as NodeJS.ProcessEnv;
  const child = (pass: string[] = []) => screenChild('town-40fps', 'objects.anim', 4, 'screen-x', '/r', pass, STATIC, [9345], CALLER);

  it('the URL the child receives is the static server, with debug=1, and matches the session URL apart from the cache-buster tag', async () => {
    const c = child();
    const url = new URL(await ablateGameUrl(SC[0].pins, c.env, c.args));
    expect(url.origin).toBe('http://127.0.0.1:3290');
    expect(url.searchParams.get('debug')).toBe('1');
    expect(url.searchParams.get('diag')).toBe('1');
    expect(url.searchParams.get('cb')).toBe('perf-ablate');
    const sess = new URL(await sessionGameUrl(SC[0], { ...CALLER, AC_BASE: STATIC } as NodeJS.ProcessEnv, []));
    sess.searchParams.set('cb', 'perf-ablate');
    expect([...url.searchParams].sort()).toEqual([...sess.searchParams].sort());
    expect(url.pathname).toBe(sess.pathname);
  });

  it('control: the child env WITHOUT the screen wiring loads the dev-server default (the failure), and the env carries AC_BASE only through the child', async () => {
    const failing = new URL(await ablateGameUrl(SC[0].pins, CALLER, []));
    expect(failing.origin).toBe('http://localhost:3000');
    expect(child().env.AC_BASE).toBe(STATIC);
    expect(CALLER.AC_BASE).toBeUndefined(); // the caller's own environment is not touched
  });

  it('the pass-through args (--attach, --param) survive, and the child targets perf-ablate with the scenario, ablation, slices, label and runs dir', () => {
    const c = child(['--attach', 'http://127.0.0.1:9345', '--param', 'foo=1']);
    expect(c.args.slice(2)).toEqual(['--scenario', 'town-40fps', '--ablate', 'objects.anim', '--slices', '4', '--label', 'screen-x', '--runs-dir', '/r', '--preflight-ports', '9345', '--attach', 'http://127.0.0.1:9345', '--param', 'foo=1']);
    expect(c.args[1]).toMatch(/tools\/perf-ablate\.ts$/);
  });

  it('a doorway row opens the page with its own rule AND every rule it is not measuring explicitly off (the rules are on by default), and a --param of the caller for that key wins', async () => {
    const urlFor = async (ablate: string, extra: string[] = []) => new URL(await ablateGameUrl(SC[0].pins, CALLER, ['--scenario', 'town-40fps', '--ablate', ablate, ...extra]));
    const sw = (u: URL) => ({ flood: u.searchParams.getAll('doorwayflood'), query: u.searchParams.getAll('doorwayquery'), close: u.searchParams.getAll('doorclose') });
    // the flood row: flood and both rules off (rule 1 turns on with the flood, rule 2 hides rooms of its own)
    expect(sw(await urlFor('doorway.flood'))).toEqual({ flood: ['0'], query: ['0'], close: ['0'] });
    // the rule rows: the flood stays at its default (on), the other rule is off, and so is the row's own
    expect(sw(await urlFor('doorway.query'))).toEqual({ flood: [], query: ['0'], close: ['0'] });
    expect(sw(await urlFor('doorway.doorclose'))).toEqual({ flood: [], query: ['0'], close: ['0'] });
    expect(sw(await urlFor('doorway.query,doorway.doorclose'))).toEqual({ flood: [], query: ['0'], close: ['0'] });
    expect(sw(await urlFor('objects.anim'))).toEqual({ flood: [], query: [], close: [] });
    expect(sw(await urlFor('doorway.flood', ['--param', 'doorwayflood=1'])).flood).toEqual(['1']);
    expect(sw(await urlFor('doorway.query', ['--param', 'doorclose=1'])).close).toEqual(['1']);
  });

  it('the consumer: the page gate (a production-shaped build) enables the globals for the child URL', async () => {
    const c = child();
    expect(debugToolsEnabled(false, new URL(await ablateGameUrl(SC[0].pins, c.env, c.args)).search, true)).toBe(true);
  });
});

describe('N5: the screening wiring (build, serve, spawn) and its budget', () => {
  const STATIC = 'http://127.0.0.1:3290/';
  const dirs: string[] = [];
  afterAll(() => { for (const d of dirs) rmSync(d, { recursive: true, force: true }); });
  const mkRuns = (): string => { const d = mkdtempSync(join(tmpdir(), 'screen-runs-')); dirs.push(d); return d; };
  /** What perf-ablate leaves for `latest`: one ablate.json per scenario, `cost` ms per frame (perf-ablate's deltaMs is minus that). */
  const writeAblate = (runsDir: string, scenario: string, cost: number, ablation = 'objects.anim'): void => {
    mkdirSync(join(runsDir, `screen-${scenario}`), { recursive: true });
    writeFileSync(join(runsDir, `screen-${scenario}`, 'ablate.json'), JSON.stringify({ kind: 'ablate', scenario, at: NOW.toISOString(), ablations: { [ablation]: { refused: false, work: { deltaMs: -cost, ci95: [-cost - 0.1, -cost + 0.1] } } } }));
  };
  /** A screen target made of fakes that record, in order, what ran. */
  function target(runsDir: string, events: string[], o: Partial<ScreenTarget> & { spawnWritesCost?: number } = {}): ScreenTarget {
    return {
      ensureBuild: async () => { events.push('ensureBuild'); },
      setRoot: () => { events.push('setRoot'); },
      serverUrl: () => STATIC,
      ports: () => [9345],
      env: { AC_BRIDGE: 'ws://127.0.0.1:9090' } as NodeJS.ProcessEnv,
      spawnChild: async (args, env) => {
        events.push(`spawn AC_BASE=${env.AC_BASE} ${args.includes('--preflight-ports') ? `ports=${args[args.indexOf('--preflight-ports') + 1]}` : 'no-ports'}`);
        writeAblate(runsDir, args[args.indexOf('--scenario') + 1], o.spawnWritesCost ?? 0.1);
        return 0;
      },
      ...o,
    };
  }
  const run = async (runsDir: string, t: ScreenTarget, extra: NonNullable<Parameters<typeof deps>[1]> = {}) => runAb({ ...CFG, screen: 'objects.anim' }, deps(fake([0, 0]), { screen: screenDeps({ runsDir }, [], () => undefined, t), ...extra }));

  it('F1: the build is not charged to the budget: prepare runs before the clock, so spent is the ablate runs only', async () => {
    let t = 0;
    const events: string[] = [];
    const runs = mkRuns();
    const tg = target(runs, events, {
      ensureBuild: async () => { t += 600_000; events.push('ensureBuild'); }, // a cold 10 minute build
      spawnChild: async (args) => { t += 60_000; writeAblate(runs, args[args.indexOf('--scenario') + 1], 0.1); return 0; },
    });
    const { result } = await run(runs, tg, { clock: () => t });
    expect(result.verdict).toBe('screened-out');
    // two scenarios, one minute each (the child's wall); the builds (10 min each call, the second is a cache hit in real life) are not in it.
    expect(result.budget.spentMs).toBe(2 * 60_000);
    expect(events).toEqual(['ensureBuild', 'setRoot', 'ensureBuild', 'setRoot']);
  });

  it('F2: ensure-build, then setRoot, then the spawn with AC_BASE = the static server and the sessions\' preflight ports; the screened-out row is read from what the child wrote', async () => {
    const events: string[] = [];
    const runs = mkRuns();
    const { result } = await run(runs, target(runs, events));
    expect(events.slice(0, 3)).toEqual(['ensureBuild', 'setRoot', `spawn AC_BASE=${STATIC} ports=9345`]);
    expect(result.scenarios[SC[0].name].screen).toMatchObject({ ablation: 'objects.anim' });
    expect(result.scenarios[SC[0].name].verdict).toBe('screened-out');
  });

  it('F2: a fresh cached screen result builds, serves and spawns nothing', async () => {
    const events: string[] = [];
    const runs = mkRuns();
    for (const s of SC) writeAblate(runs, s.name, 0.1);
    const { result } = await run(runs, target(runs, events));
    expect(events).toEqual([]);
    expect(result.verdict).toBe('screened-out');
    // and only the scenario that is missing builds: one cached, one not
    const runs2 = mkRuns(); writeAblate(runs2, SC[0].name, 0.1);
    const ev2: string[] = [];
    await run(runs2, target(runs2, ev2));
    expect(ev2).toEqual(['ensureBuild', 'setRoot', `spawn AC_BASE=${STATIC} ports=9345`]);
  });

  it('F2: a child that fails stops the run with its exit code, after the build and serve', async () => {
    const events: string[] = [];
    const runs = mkRuns();
    const { exitCode, result } = await run(runs, target(runs, events, { spawnChild: async () => { events.push('spawn'); return 1; } }));
    expect(exitCode).toBe(1);
    expect(result.interrupted?.reason).toMatch(/exited 1/);
    expect(events).toEqual(['ensureBuild', 'setRoot', 'spawn']);
  });

  it('F7: a row the screening run writes is stamped when that run ENDS, minutes after runAb took its clock: it must still count (2026-12-04 and 12-05 nights: "left no usable row")', async () => {
    // The real shape of ~/perf-lab/runs/screen-town-noon-objects.hidden-20261205T214509Z/ablate.json (schema, label, options, ablations.<name> with work/phases/...),
    // written by a child that ran 4 minutes after runAb read its clock.
    let wall = NOW.getTime();
    const runs = mkRuns();
    const events: string[] = [];
    const tg = target(runs, events, {
      spawnChild: async (args) => {
        wall += 4 * 60_000;
        const scenario = args[args.indexOf('--scenario') + 1];
        const label = args[args.indexOf('--label') + 1];
        mkdirSync(join(runs, label), { recursive: true });
        writeFileSync(join(runs, label, 'ablate.json'), JSON.stringify({
          schema: 1, kind: 'ablate', label, scenario, at: new Date(wall).toISOString(),
          options: { ablate: ['objects.hidden'], slices: 8, sliceMs: 4000, settleMs: 400, seed: 20261204, settlePopulation: false },
          primaryMetric: 'work', baseWorkMs: 12.65,
          ablations: { 'objects.hidden': { refused: false, slices: 8, work: { deltaMs: -2.899999976158142, ci95: [-3.25, -2.699999986588955], floorMs: 0.15, lowPower: false, verdict: 'improved' }, attribution: 'costly' } },
        }));
        return 0;
      },
    });
    const { exitCode, result } = await runAb({ ...CFG, screen: 'objects.hidden' }, deps(fake([0, 0]), { screen: screenDeps({ runsDir: runs }, [], () => undefined, tg), now: () => new Date(wall) }));
    expect(exitCode).toBe(0);
    expect(result.interrupted ?? null).toBeNull();
    const sc = result.scenarios[SC[0].name].screen!;
    expect(sc.ablation).toBe('objects.hidden');
    expect(sc.costMs).toBeCloseTo(2.9, 6);
    expect(sc.costCi95[0]).toBeCloseTo(2.7, 6);
    expect(sc.costCi95[1]).toBeCloseTo(3.25, 6);
    expect(result.scenarios[SC[0].name].verdict).not.toBe('screened-out'); // 2.9 ms is above the 0.5 ms threshold: the A/B runs
    // control: judged against the clock runAb read at its start (the old behaviour), the same row is refused as more than 60 s in the future
    const row = JSON.parse(readFileSync(join(runs, readdirSync(runs).find((d) => d.startsWith('screen-'))!, 'ablate.json'), 'utf8'));
    expect(pickLatestAblate([{ file: 'f', json: row }], row.scenario, 'objects.hidden', 7 * 86_400_000, NOW)).toBeNull();
    expect(pickLatestAblate([{ file: 'f', json: row }], row.scenario, 'objects.hidden', 7 * 86_400_000, new Date(wall))).not.toBeNull();
  });

  it('F6: with AC_URL set the child ignores the static server, so nothing is built or served (the spawn still runs)', async () => {
    const events: string[] = [];
    const runs = mkRuns();
    await run(runs, target(runs, events, { env: { AC_URL: 'http://localhost:3000/?ace' } as NodeJS.ProcessEnv }));
    expect(events[0]).toMatch(/^spawn /);
    expect(events.filter((e) => e === 'ensureBuild' || e === 'setRoot')).toEqual([]);
  });

  it('F3: the child keeps the caller\'s AC_BASE port exemption: the sessions\' list is passed explicitly, and without it the child would flag the caller\'s own stack', () => {
    const caller = { AC_BASE: 'http://localhost:3215/' } as NodeJS.ProcessEnv; // a pre-started stack on a default-listed port
    const ports = liveOptsFor([], STATIC, caller).ports;
    expect(ports).toEqual([9345, 9346]);
    const c = screenChild('town-40fps', 'objects.anim', 4, 'screen-x', '/r', [], STATIC, ports, caller);
    expect(preflightPorts(c.args.slice(2), c.env)).toEqual([9345, 9346]);
    // control: the failure is reachable (the child's AC_BASE is the static server, so 3215 looks foreign) when the list is not passed
    const noList = c.args.filter((_, i, a) => a[i] !== '--preflight-ports' && a[i - 1] !== '--preflight-ports');
    expect(preflightPorts(noList.slice(2), c.env)).toEqual([3215, 9345, 9346]);
    // an attach exemption survives the same way (only the lab Firefox's port is left to check), and "none" is an empty list
    const attached = { AC_BASE: 'http://localhost:3215/', AC_ATTACH: 'http://127.0.0.1:9345' } as NodeJS.ProcessEnv;
    expect(screenChild('s', 'a', 4, 'l', '/r', [], STATIC, liveOptsFor([], STATIC, attached).ports, attached).args).toContain('9346');
    expect(screenChild('s', 'a', 4, 'l', '/r', [], STATIC, [], attached).args).toContain('none');
  });

  it('--preflight-ports: parsed, validated, and accepted by perf-ablate\'s argument parser', () => {
    expect(preflightPortsFlag(['--x'])).toBeNull();
    expect(preflightPortsFlag(['--preflight-ports', '3215,9345'])).toEqual([3215, 9345]);
    expect(preflightPortsFlag(['--preflight-ports', 'none'])).toEqual([]);
    for (const bad of ['', 'a', '0', '70000', '3215,', '3215;9345']) expect(() => preflightPortsFlag(['--preflight-ports', bad]), bad).toThrow(/--preflight-ports/);
    expect(() => preflightPortsFlag(['--preflight-ports'])).toThrow(/needs a value/);
    expect(parseAblateArgs(['--scenario', 'holtburg-town-view', '--ablate', 'hud.hidden', '--preflight-ports', '9345']).scenario).toBe('holtburg-town-view');
    expect(() => parseAblateArgs(['--scenario', 'holtburg-town-view', '--ablate', 'hud.hidden', '--preflight-ports', 'x'])).toThrow(/--preflight-ports/);
  });

  it('F4: a bad PERF_IDLE_MIN_SECS stops perf-ab and perf-ablate at start, naming the variable, before any lock or login', async () => {
    const saved = process.env.PERF_IDLE_MIN_SECS;
    const lines: string[] = [];
    const spy = vi.spyOn(console, 'error').mockImplementation((...a: unknown[]) => { lines.push(a.join(' ')); });
    try {
      process.env.PERF_IDLE_MIN_SECS = 'soon';
      expect(await perfAbMain(['--base', 'x', '--cand', 'y'])).toBe(EXIT_USAGE);
      expect(await perfAblateMain(['--scenario', 'holtburg-town-view', '--ablate', 'hud.hidden'])).toBe(EXIT_USAGE);
    } finally { spy.mockRestore(); if (saved === undefined) delete process.env.PERF_IDLE_MIN_SECS; else process.env.PERF_IDLE_MIN_SECS = saved; }
    expect(lines.filter((l) => /PERF_IDLE_MIN_SECS="soon" is not a valid idle minimum/.test(l))).toHaveLength(2);
  });
});

describe('N2: the page origin', () => {
  it('a floor measured from another (or an unrecorded) origin is not-comparable (origin changed), and nobody logs in', async () => {
    const other = FLOORS.map((fl) => ({ ...fl, origin: 'http://127.0.0.1:3291' }));
    const g = fake([0, 0]);
    const { result } = await runAb(CFG, deps(g, { floors: other }));
    for (const sc of SC) {
      expect(result.scenarios[sc.name].verdict).toBe('not-comparable');
      expect(result.scenarios[sc.name].reason).toMatch(/origin changed.*3291.*3290/);
    }
    expect(g.requests).toHaveLength(0);
    const unknown = FLOORS.map((fl) => ({ ...fl, origin: null }));
    expect((await runAb(CFG, deps(fake([0, 0]), { floors: unknown }))).result.scenarios[SC[0].name].reason).toMatch(/origin changed.*unrecorded/);
  });

  it('result.json carries the origin and each scenario\'s floor origin; a matching floor measures normally', async () => {
    const { result } = await runAb(CFG, deps(fake([0, 0])));
    expect(result.origin).toBe(ORIGIN);
    expect(result.scenarios[SC[0].name].floor!.origin).toBe(ORIGIN);
    expect(result.verdict).toBe('neutral');
  });

  it('--aa stores the origin, and a fresh floor from another origin is rebuilt from scratch rather than extended', async () => {
    const store = Object.assign(memoryFloorStore(), { readPng: () => null, writePng: () => undefined });
    const mk = (origin: string, f: Fake) => runAa({ base: 'basesha', label: 'aa', sessionsPerArm: 3, pool: 10, budgetMs: 1e12, noPixels: true, seed: 3 }, { scenarios: SC, runSession: f.runner, floors: store, machine: 'm', buildEnv: 'be', origin, settingsHash, comparePixels: () => 0, now: () => NOW, log: () => undefined });
    const a = await mk('http://127.0.0.1:3290', fake([0, 0]));
    expect(a.result.origin).toBe('http://127.0.0.1:3290');
    const key = floorKey({ machine: 'm', scenario: SC[0].name, settingsHash: settingsHash(SC[0]), buildEnv: 'be', sessionsPerArm: 3 });
    expect(store.read(key)!.origin).toBe('http://127.0.0.1:3290');
    const f2 = fake([0, 0]);
    const b = await mk('http://127.0.0.1:3291', f2);
    expect(f2.requests).toHaveLength(10); // a full new pool, not 0 or 2 extra sessions
    expect(b.result.floors[SC[0].name].extended).toBe(false);
    expect(store.read(key)!.origin).toBe('http://127.0.0.1:3291');
    expect(store.read(key)!.sessions).toHaveLength(10);
  });
});

describe('F1b: the measured A/A session wall feeds the budget estimate', () => {
  it('--aa stores the MEDIAN body wall (run.wallMs) of its sessions, dropped ones included, and extends it over the whole pool', async () => {
    const store = Object.assign(memoryFloorStore(), { readPng: () => null, writePng: () => undefined });
    const mk = (pool: number, f: Fake) => runAa({ base: 'basesha', label: 'aa', sessionsPerArm: 3, pool, budgetMs: 1e12, noPixels: true, seed: 3 }, { scenarios: SC, runSession: f.runner, floors: store, machine: 'm', buildEnv: 'be', origin: ORIGIN, settingsHash, comparePixels: () => 0, now: () => NOW, log: () => undefined });
    await mk(10, fake([0, 0], { wallMs: 100_000 }));
    const key = floorKey({ machine: 'm', scenario: SC[0].name, settingsHash: settingsHash(SC[0]), buildEnv: 'be', sessionsPerArm: 3 });
    expect(store.read(key)).toMatchObject({ sessionWallMs: 100_000, wallSessions: 10 });
    await mk(12, fake([0, 0], { wallMs: 220_000 }));
    expect(store.read(key)!.wallSessions).toBe(12);
    expect(store.read(key)!.sessionWallMs).toBe(100_000); // median of ten 100 s and two 220 s
    await mk(24, fake([0, 0], { wallMs: 220_000 }));
    expect(store.read(key)!.sessionWallMs).toBe(220_000); // now 14 of 22 are 220 s
  });

  it('N4: the stored wall is the session body, not the lock wait and preflight the budget is charged with', async () => {
    const store = Object.assign(memoryFloorStore(), { readPng: () => null, writePng: () => undefined });
    let t = 0;
    const inner = fake([0, 0], { wallMs: 100_000 });
    const runner: SessionRunner = async (req) => { t += 700_000; return inner.runner(req); }; // 600 s of lock wait + preflight around a 100 s body
    const { result } = await runAa({ base: 'basesha', label: 'aa', sessionsPerArm: 3, pool: 10, budgetMs: 1e12, noPixels: true, seed: 3 }, { scenarios: SC, runSession: runner, floors: store, machine: 'm', buildEnv: 'be', origin: ORIGIN, settingsHash, comparePixels: () => 0, now: () => NOW, log: () => undefined, clock: () => t });
    const key = floorKey({ machine: 'm', scenario: SC[0].name, settingsHash: settingsHash(SC[0]), buildEnv: 'be', sessionsPerArm: 3 });
    expect(store.read(key)!.sessionWallMs).toBe(100_000);
    expect(result.budget.spentMs).toBe(7_000_000); // the budget still charges the whole call: 10 x 700 s
    expect(result.sessions[0].wallMs).toBe(700_000);
  });

  it('runAb takes its first session-time estimate from the floor files when the config gives none, and the config still wins', async () => {
    const slow = FLOORS.map((fl) => ({ ...fl, sessionWallMs: 100_000, wallSessions: 10 }));
    const fast = FLOORS.map((fl) => ({ ...fl, sessionWallMs: 10_000, wallSessions: 10 }));
    const noEst = { ...CFG, estimateSessionMs: undefined, budgetMs: 150_000 };
    // 2 x 100 s does not fit a 150 s budget: nothing runs
    const a = fake([0, 0], { wallMs: 1000 });
    const ra = await runAb(noEst, deps(a, { floors: slow }));
    expect(a.requests).toHaveLength(0);
    expect(ra.result.budget.stoppedBy).toBe('budget');
    // 2 x 10 s fits: sessions run (wall 1 s each, so the whole 3-per-arm look fits too)
    const b = fake([0, 0], { wallMs: 1000 });
    await runAb(noEst, deps(b, { floors: fast }));
    expect(b.requests.length).toBeGreaterThanOrEqual(6);
    // an explicit estimate overrides what the floors say
    const c = fake([0, 0], { wallMs: 1000 });
    await runAb({ ...noEst, estimateSessionMs: 1000 }, deps(c, { floors: slow }));
    expect(c.requests.length).toBeGreaterThanOrEqual(6);
  });
});

describe('N3 / F10: prepare (the builds) runs after the screening, before the first session, and only for what is still live', () => {
  const ev = { file: 'x', at: NOW.toISOString(), costMs: 2, costCi95: [1, 3] as [number, number] };
  it('beforeSessions runs after the screening child and before the first session, once', async () => {
    const order: string[] = [];
    const inner = fake([0, 0]);
    const runner: SessionRunner = async (req) => { order.push('session'); return inner.runner(req); };
    const done = new Set<string>();
    const screen: ScreenDeps = { latest: (sc) => (done.has(sc) ? ev : null), runAblate: async (sc) => { order.push('ablate'); done.add(sc); return { exitCode: 0, wallMs: 5 }; } };
    await runAb({ ...CFG, screen: 'objects.anim' }, deps({ requests: inner.requests, runner }, { screen, beforeSessions: async () => { order.push('prepare'); } }));
    expect(order.filter((x) => x === 'prepare')).toHaveLength(1);
    expect(order.lastIndexOf('ablate')).toBeLessThan(order.indexOf('prepare'));
    expect(order.indexOf('prepare')).toBeLessThan(order.indexOf('session'));
  });

  it('a run whose every scenario is screened out makes zero beforeSessions calls (and logs nobody in)', async () => {
    let prepares = 0;
    const g = fake([0, 0]);
    const small = { ...ev, costMs: 0.01, costCi95: [0, 0.1] as [number, number] };
    const { result } = await runAb({ ...CFG, screen: 'objects.anim' }, deps(g, { screen: { latest: () => small, runAblate: async () => ({ exitCode: 0, wallMs: 1 }) }, beforeSessions: async () => { prepares++; } }));
    expect(result.verdict).toBe('screened-out');
    expect(prepares).toBe(0);
    expect(g.requests).toHaveLength(0);
  });

  it('no scenario with a usable floor: zero beforeSessions calls too', async () => {
    let prepares = 0;
    await runAb(CFG, deps(fake([0, 0]), { floors: [], beforeSessions: async () => { prepares++; } }));
    expect(prepares).toBe(0);
  });
});

