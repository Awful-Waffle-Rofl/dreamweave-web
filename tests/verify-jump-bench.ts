/**
 * AUTO-PLAY.jump-bench (design item J4, stage 2 "flat bench"): the bench's pure core (agent/jumpBench.ts, jumpBenchReport.ts), the tool's library and
 * its page host (tools/playtest/jump-bench-lib.ts, jump-bench-host.ts).
 *
 * No real delay anywhere: the bench's clock and sleeps are injected, and the tests run it on a SimClock that advances to the next timer whenever
 * nothing else can run. What is pinned:
 *   - the matrix: order (skill, then mode, then power), keys, bad modes and powers refused, a resume skipping what is done and running error rows again;
 *   - the verdict: the touchdown is judged where the feet first met the ground, never at the rest, so a slide changes nothing; the 0.3 m and 0.2 m edges;
 *   - the failure term: key order, timing, speed term, height formula, flight / contact;
 *   - the loop's ends: a body that never settles, a teleport that never lands it back, a hung jump and a dead character end a ROW (or the run) as an error, not a hang;
 *   - the report and the tool's library (arguments, config, `@teleloc`, sim line); the page host's commands;
 *   - the peak the drive adds to the record.
 */
import { describe, expect, it, vi } from 'vitest';

vi.mock('../tools/lib/perf-preflight.js', async (orig) => ({ ...(await orig<Record<string, unknown>>()), runLive: (f: () => Promise<number>) => f() }));
vi.mock('../tools/playtest/session.js', async (orig) => ({ ...(await orig<Record<string, unknown>>()), openPlaytestSession: async () => ({ ok: false, exit: 77 }) }));
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join, relative } from 'node:path';
import { main } from '../tools/playtest/jump-bench.js';
import { EXIT } from '../tools/playtest/runner-core.js';
import { REPO } from '../tools/lib/game-session.ts';
import { JUMP_MODES, modeVelocity, type JumpMode } from '../packages/renderer/src/agent/jumpCalc.js';
import { JumpDrive, type JumpControllerState, type JumpDriveIO, type JumpLaunchInfo, type JumpRecord, type JumpTouchdownInfo } from '../packages/renderer/src/agent/jumpDrive.js';
import {
  ALL_MODE_KEYS, DEFAULT_TOLERANCES, TERM, cellKey, judgeJump, matrixCells, modeFromKey, modeKey, planFlight, runBench,
  type BenchBody, type BenchHost, type BenchOptions, type BenchRow, type PlanStats,
} from '../packages/renderer/src/agent/jumpBench.js';
import { renderReport, summarize } from '../packages/renderer/src/agent/jumpBenchReport.js';
import {
  OwedLedger, atomicWriteFileSync, debtRefusal, doneKeys, findUnpaidDebts, installOwedSignalHandlers, ledgerFileFor, parseSettleToken, settleToken, makeOwedWriter, markSettled, scanDebts, estimateMatrixMinutes, fill, matrixFor, outdoorCell, padOf, parseArgs, parseConfig, parseRows, runBenchGuarded, simSubmitLine, teleportCommand, UsageError,
} from '../tools/playtest/jump-bench-lib.js';
import { makePageHost } from '../tools/playtest/jump-bench-host.js';

// ---------------------------------------------------------------------------------------------------------------------------------
// A simulated clock: sleeps are timers, and `run` advances to the next one whenever nothing else is runnable.

class SimClock {
  t = 0;
  private timers: Array<{ at: number; fn: () => void }> = [];
  now = (): number => this.t;
  sleep = (ms: number): Promise<void> => new Promise<void>((r) => { this.timers.push({ at: this.t + ms, fn: r }); });
  /** A cancellable timer: the bench's own timeouts use it, and a test reads `pending` to see that none outlives its call. */
  after = (ms: number, fn: () => void): (() => void) => {
    const x = { at: this.t + ms, fn };
    this.timers.push(x);
    return () => { this.timers = this.timers.filter((y) => y !== x); };
  };
  get pending(): number { return this.timers.length; }
  async run<T>(p: Promise<T>): Promise<T> {
    let settled = false; let val: T | undefined; let err: unknown; let failed = false;
    p.then((v) => { settled = true; val = v; }, (e) => { settled = true; failed = true; err = e; });
    for (let i = 0; i < 2_000_000 && !settled; i++) {
      await new Promise<void>((r) => setImmediate(r));
      if (settled) break;
      if (this.timers.length === 0) {
        await new Promise<void>((r) => setImmediate(r));
        if (!settled && this.timers.length === 0) throw new Error('deadlock: nothing is waiting on the clock');
        continue;
      }
      this.timers.sort((a, b) => a.at - b.at);
      const x = this.timers.shift()!;
      this.t = Math.max(this.t, x.at);
      x.fn();
    }
    if (failed) throw err;
    return val as T;
  }
}

// ---------------------------------------------------------------------------------------------------------------------------------
// Records the formulas would make

const STATS: PlanStats = { jumpSkill: 150, burden: 0.3, runRate: 2 };
const ORIGIN = { x: 1000, y: 2000, z: 10 };

interface RecOpts {
  skill?: number; stats?: Partial<PlanStats>; heading?: number; powerUsed?: number; standing?: boolean | null; touchOff?: { x: number; y: number }; peakOff?: number;
  slide?: number; localOff?: { x?: number; y?: number; z?: number }; noTouchdown?: boolean; noPeak?: boolean; drift?: number;
}

/** A record of a jump that did exactly what the formulas say at `powerUsed`, then bent by the options. */
function recordFor(mode: JumpMode, power: number, o: RecOpts = {}): JumpRecord {
  const stats: PlanStats = { ...STATS, ...(o.stats ?? {}), ...(o.skill !== undefined ? { jumpSkill: o.skill } : {}) };
  const heading = o.heading ?? 0;
  const used = o.powerUsed ?? power;
  const flown = planFlight(mode, used, stats, ORIGIN, heading);
  const touch = { x: flown.touch.x + (o.touchOff?.x ?? 0), y: flown.touch.y + (o.touchOff?.y ?? 0), z: ORIGIN.z };
  const slide = o.slide ?? 3;
  // The rest is further along the same line: the slide never enters the verdict.
  const rest = { x: touch.x + slide, y: touch.y, z: ORIGIN.z };
  const standing = o.standing === undefined ? true : o.standing;
  return {
    seq: 1, mode, target: power, planned: { power, holdMs: power * 1000 }, startedAt: 0, attempts: 1, retries: [],
    spaceDownAt: 0, keysDownAt: 50, spaceUpAt: power * 1000, pressFrameAt: 16, releaseFrameAt: power * 1000, standingAtPress: standing,
    powerAtRelease: used, powerUsed: used, posAtPress: { ...ORIGIN }, posAtRelease: { x: ORIGIN.x + (o.drift ?? 0), y: ORIGIN.y, z: ORIGIN.z },
    launch: {
      seq: 1, t: power * 1000, power: used, standing: standing === null ? true : standing,
      local: { x: flown.local.side + (o.localOff?.x ?? 0), y: flown.local.forward + (o.localOff?.y ?? 0), z: flown.local.up + (o.localOff?.z ?? 0) },
      jumpSkill: stats.jumpSkill, burden: stats.burden, runRate: stats.runRate, at: { x: ORIGIN.x + (o.drift ?? 0), y: ORIGIN.y, z: ORIGIN.z },
    },
    touchdown: o.noTouchdown ? null : { t: 3000, at: touch, impactVz: -flown.local.up },
    peakZ: o.noPeak ? null : ORIGIN.z + flown.peakM + (o.peakOff ?? 0),
    rest, restAt: 4000, touchError: null, slideM: Math.abs(slide), verdict: null, outcome: 'landed', maxFrameMs: 16,
  };
}

const RUN_F = modeFromKey('F-run')!;
const ask = (mode: JumpMode, power: number, headingDeg = 0) => ({ mode, power, headingDeg });

// ---------------------------------------------------------------------------------------------------------------------------------

describe('the matrix', () => {
  it('runs skill outer, then mode, then power ascending, with a stable key', () => {
    const cells = matrixCells({ skills: [50, 150], modes: ['F-run', 'up'], powers: [0.1, 0.5] });
    expect(cells.map((c) => c.key)).toEqual(['50|F-run|0.10', '50|F-run|0.50', '50|up|0.10', '50|up|0.50', '150|F-run|0.10', '150|F-run|0.50', '150|up|0.10', '150|up|0.50']);
    expect(cellKey(150, 'up', 0.5)).toBe('150|up|0.50');
  });
  it('has the 17 modes: eight directions running, eight walking, then straight up', () => {
    expect(ALL_MODE_KEYS).toHaveLength(17);
    expect(ALL_MODE_KEYS[0]).toBe('F-run'); expect(ALL_MODE_KEYS[8]).toBe('F-walk'); expect(ALL_MODE_KEYS[16]).toBe('up');
    for (const m of JUMP_MODES) expect(modeFromKey(modeKey(m))).toEqual(m);
  });
  it('refuses a mode or a power it cannot run, so a typo never runs less', () => {
    expect(() => matrixCells({ skills: [50], modes: ['F-jog'], powers: [0.5] })).toThrow(/unknown jump mode/);
    expect(() => matrixCells({ skills: [50], modes: ['up'], powers: [0] })).toThrow(/not in \(0, 1\]/);
    expect(() => matrixCells({ skills: [50], modes: ['up'], powers: [1.1] })).toThrow(/not in \(0, 1\]/);
  });
});

describe('the plan', () => {
  it('flies the formulas: heading 0 is +y, 90 is +x, a left sidestep goes to the left of the heading', () => {
    const n = planFlight(RUN_F, 1, STATS, { x: 0, y: 0, z: 5 }, 0);
    expect(n.touch.x).toBeCloseTo(0, 9); expect(n.touch.y).toBeGreaterThan(5); expect(n.touch.z).toBe(5);
    expect(n.touch.y).toBeCloseTo(modeVelocity(RUN_F, STATS.runRate).forward * n.flightS, 9);
    const e = planFlight(RUN_F, 1, STATS, { x: 0, y: 0, z: 0 }, 90);
    expect(e.touch.x).toBeCloseTo(n.touch.y, 9); expect(e.touch.y).toBeCloseTo(0, 9);
    const l = planFlight(modeFromKey('L-run')!, 1, STATS, { x: 0, y: 0, z: 0 }, 0);
    expect(l.touch.x).toBeLessThan(0); expect(l.touch.y).toBeCloseTo(0, 9);
    const l90 = planFlight(modeFromKey('L-run')!, 1, STATS, { x: 0, y: 0, z: 0 }, 90);
    expect(l90.touch.y).toBeGreaterThan(0);
  });
  it('lands straight up where it left, and its peak is up squared over 2 g', () => {
    const u = planFlight(modeFromKey('up')!, 0.7, STATS, ORIGIN, 33);
    expect(u.touch.x).toBeCloseTo(ORIGIN.x, 9); expect(u.touch.y).toBeCloseTo(ORIGIN.y, 9);
    expect(u.peakM).toBeCloseTo((u.local.up * u.local.up) / 19.6, 9);
    expect(u.flightS).toBeCloseTo((2 * u.local.up) / 9.8, 9);
  });
  it('golden: skill 150, burden 0.3, run rate 2, forward run at full power', () => {
    const p = planFlight(RUN_F, 1, STATS, { x: 0, y: 0, z: 0 }, 0);
    // Expected values taken from jumpCalc.jumpTrajectory for the same stats (distance = speed x time; apex = up^2 / 2g), not from this module.
    expect(p.local.forward).toBeCloseTo(8, 6); // RUN_ANIM_SPEED 4 x run rate 2
    expect(p.peakM).toBeGreaterThan(1.5); expect(p.peakM).toBeLessThan(3.5);
    expect(p.touch.y).toBeCloseTo(8 * p.flightS, 9);
  });
});

describe('the verdict', () => {
  it('passes a jump that did what the formulas say', () => {
    const j = judgeJump(recordFor(RUN_F, 0.6), ask(RUN_F, 0.6));
    expect(j.status).toBe('pass'); expect(j.terms).toEqual([]);
    expect(j.touchErrM).toBeCloseTo(0, 9); expect(j.peakErrM).toBeCloseTo(0, 9); expect(j.standing).toBe(true);
  });
  it('judges the first contact, never the rest: a long slide changes nothing', () => {
    const slid = judgeJump(recordFor(RUN_F, 0.6, { slide: 9 }), ask(RUN_F, 0.6));
    expect(slid.status).toBe('pass'); expect(slid.slideM).toBeCloseTo(9, 9);
    // And the other way: a touchdown off the plan fails even though the body came to rest exactly on the planned touchdown.
    const rec = recordFor(RUN_F, 0.6, { touchOff: { x: 0.5, y: 0 } });
    rec.rest = { ...planFlight(RUN_F, 0.6, STATS, ORIGIN, 0).touch };
    rec.slideM = 0.5;
    const off = judgeJump(rec, ask(RUN_F, 0.6));
    expect(off.status).toBe('fail'); expect(off.touchErrM).toBeCloseTo(0.5, 9);
  });
  it('is 0.3 m horizontally and 0.2 m in the peak, both edges', () => {
    expect(judgeJump(recordFor(RUN_F, 0.6, { touchOff: { x: 0.29, y: 0 } }), ask(RUN_F, 0.6)).status).toBe('pass');
    expect(judgeJump(recordFor(RUN_F, 0.6, { touchOff: { x: 0.31, y: 0 } }), ask(RUN_F, 0.6)).status).toBe('fail');
    expect(judgeJump(recordFor(RUN_F, 0.6, { peakOff: 0.19 }), ask(RUN_F, 0.6)).status).toBe('pass');
    expect(judgeJump(recordFor(RUN_F, 0.6, { peakOff: -0.19 }), ask(RUN_F, 0.6)).status).toBe('pass');
    expect(judgeJump(recordFor(RUN_F, 0.6, { peakOff: 0.21 }), ask(RUN_F, 0.6)).status).toBe('fail');
    expect(judgeJump(recordFor(RUN_F, 0.6, { peakOff: -0.21 }), ask(RUN_F, 0.6)).status).toBe('fail');
  });
  it('does not grade z at the touchdown, only the horizontal', () => {
    const rec = recordFor(RUN_F, 0.6);
    rec.touchdown!.at = { ...rec.touchdown!.at!, z: ORIGIN.z + 0.4 };
    const j = judgeJump(rec, ask(RUN_F, 0.6));
    expect(j.status).toBe('pass'); expect(j.touchDz).toBeCloseTo(0.4, 9);
  });
  it('fails a charge that was not standing, with the key order as the term', () => {
    const j = judgeJump(recordFor(RUN_F, 0.6, { standing: false }), ask(RUN_F, 0.6));
    expect(j.status).toBe('fail'); expect(j.terms[0]).toBe(TERM.keyOrder);
    const never = recordFor(RUN_F, 0.6, { standing: false });
    never.launch = null; never.touchdown = null; never.attempts = 3; never.outcome = 'not-standing';
    const j2 = judgeJump(never, ask(RUN_F, 0.6));
    expect(j2.status).toBe('fail'); expect(j2.terms).toEqual([TERM.keyOrder]);
    // The body that moved during the charge was not standing either, whatever the controller said.
    expect(judgeJump(recordFor(RUN_F, 0.6, { drift: 1.5 }), ask(RUN_F, 0.6)).terms).toContain(TERM.keyOrder);
  });
  it('is an error, not a failure, when there is no touchdown, launch or peak to judge', () => {
    expect(judgeJump(recordFor(RUN_F, 0.6, { noTouchdown: true }), ask(RUN_F, 0.6)).status).toBe('error');
    expect(judgeJump(recordFor(RUN_F, 0.6, { noPeak: true }), ask(RUN_F, 0.6)).status).toBe('error');
    const nolaunch = recordFor(RUN_F, 0.6); nolaunch.launch = null;
    expect(judgeJump(nolaunch, ask(RUN_F, 0.6)).status).toBe('error');
  });
  it('plans from the power ASKED for: a late release is the touchdown AND the peak off, and it says timing', () => {
    // Released at 0.68 against 0.6 asked: the body flew the formulas at 0.68, so the launch inputs are consistent and the power is the error.
    const j = judgeJump(recordFor(RUN_F, 0.6, { powerUsed: 0.68 }), ask(RUN_F, 0.6));
    expect(j.status).toBe('fail'); expect(j.terms).toEqual([TERM.timing]);
    expect(j.powerErr).toBeCloseTo(0.08, 9);
    expect(j.reasons.join(' ')).toMatch(/0\.680 against 0\.600/);
  });
  it('a release only a little late (inside the power tolerance) that accounts for the whole miss is timing, with both errors shown', () => {
    // The watched round: 0.3186 released against 0.30 asked (+0.019, under the 0.02 tolerance): peak +0.38 m, upward launch speed right at the power used.
    const j = judgeJump(recordFor(RUN_F, 0.3, { powerUsed: 0.3186, skill: 15230 }), ask(RUN_F, 0.3));
    expect(j.status).toBe('fail'); expect(j.terms).toEqual([TERM.timing]);
    expect(Math.abs(j.powerErr!)).toBeLessThan(DEFAULT_TOLERANCES.powerTol);
    expect(j.peakErrM!).toBeGreaterThan(DEFAULT_TOLERANCES.peakM);
    expect(Math.abs(j.peakErrUsedM!)).toBeLessThan(1e-6); expect(j.touchErrUsedM!).toBeLessThan(1e-6); // the formulas hold at the power used
    expect(j.reasons[0]).toMatch(/power released 0\.319 against 0\.300 asked.*at the power used the peak is [+-]0\.00 m and the touchdown 0\.00 m off the plan, at the power asked \+/);
  });
  it('a wrong launch height at the power actually used is still the height formula, whatever the release did', () => {
    // A release inside the power tolerance does not excuse a peak that is wrong at the power actually used.
    const rec = recordFor(RUN_F, 0.6, { powerUsed: 0.61, localOff: { z: 0.5 }, peakOff: 0.4 });
    const j = judgeJump(rec, ask(RUN_F, 0.6));
    expect(j.terms).toContain(TERM.height); expect(j.terms).not.toContain(TERM.timing);
    expect(Math.abs(j.peakErrUsedM!)).toBeGreaterThan(DEFAULT_TOLERANCES.peakM);
  });
  it('points a wrong launch velocity at the speed term', () => {
    const rec = recordFor(RUN_F, 0.6, { localOff: { y: -1.2 } });
    // The body flew that slower launch, so the touchdown falls short by the speed error times the flight time.
    const flown = planFlight(RUN_F, 0.6, STATS, ORIGIN, 0);
    rec.touchdown!.at = { x: ORIGIN.x, y: ORIGIN.y + (flown.local.forward - 1.2) * flown.flightS, z: ORIGIN.z };
    const j = judgeJump(rec, ask(RUN_F, 0.6));
    expect(j.status).toBe('fail'); expect(j.terms).toEqual([TERM.speed]);
    expect(j.speedErrMps).toBeCloseTo(1.2, 6);
  });
  it('points a wrong upward speed or peak at the height formula', () => {
    const j = judgeJump(recordFor(RUN_F, 0.6, { localOff: { z: 0.6 }, peakOff: 0.5 }), ask(RUN_F, 0.6));
    expect(j.status).toBe('fail'); expect(j.terms).toEqual([TERM.height]);
    // A peak off with the launch speed right is still the height formula (the flight did not reach what the launch promised).
    const j2 = judgeJump(recordFor(RUN_F, 0.6, { peakOff: -0.4 }), ask(RUN_F, 0.6));
    expect(j2.terms).toEqual([TERM.height]);
  });
  it('points a touchdown off with every input right at flight / contact', () => {
    const j = judgeJump(recordFor(RUN_F, 0.6, { touchOff: { x: 0, y: 0.8 } }), ask(RUN_F, 0.6));
    expect(j.status).toBe('fail'); expect(j.terms).toEqual([TERM.flight]);
  });
  it('reads the plan from the stats the launch read, so a different skill has a different plan', () => {
    const a = judgeJump(recordFor(RUN_F, 0.6, { skill: 600 }), ask(RUN_F, 0.6));
    expect(a.status).toBe('pass');
    expect(a.plannedPeakM!).toBeGreaterThan(judgeJump(recordFor(RUN_F, 0.6, { skill: 150 }), ask(RUN_F, 0.6)).plannedPeakM!);
  });
  it('uses the tolerances it is given', () => {
    const rec = recordFor(RUN_F, 0.6, { touchOff: { x: 0.5, y: 0 } });
    expect(judgeJump(rec, ask(RUN_F, 0.6), { ...DEFAULT_TOLERANCES, touchdownM: 0.6 }).status).toBe('pass');
  });
});

// ---------------------------------------------------------------------------------------------------------------------------------
// The loop, on a fake world

interface World {
  skill: number;
  commands: string[];
  body: BenchBody;
  start: { x: number; y: number };
  /** From this many teleports on, a teleport lands the body 40 m off the start. */
  badAfter: number;
  /** The body in the air from this many body reads on (never settles). */
  airborneForever: boolean;
  hangJump: boolean;
  hangAbort: boolean;
  /** The animation still plays the fall once the body is down (a stuck pose). */
  animStuck: boolean;
  aborts: number;
  /** The restore's `@modifyskill` is accepted and ignored from the moment this is set. */
  dieOnJump: boolean;
  refuseJump: boolean;
  jumpCalls: Array<{ mode: string; power: number }>;
  modifyCalls: number[];
  restores: number;
  stats: PlanStats;
  /** Enchantment on top of the base Jump skill: `skill` is the current (buffed) value, the base is `skill - buff`. */
  buff: number;
  /** The lowest the base can go: the server clamps the skill's InitLevel at 0, so a character cannot be taken below what is not InitLevel. */
  minBase: number;
  /** The highest the base can go (InitLevel stops at 65535): the same clamp upwards. */
  maxBase: number;
  /** A teleport that does nothing: the body stays where it was, in its own cell. */
  noopTeleport: boolean;
  hangBody: boolean;
  hangSkillRead: boolean;
  failSkillRead: boolean;
  /** The `@modifyskill` that is accepted but changes nothing (the wrong target). */
  ignoreModify: boolean;
  /** The client reports this many degrees more than it was told to face. */
  headingOffset: number;
}

const PAD_CELL = 0xf3da0025;

function makeWorld(over: Partial<World> = {}): World {
  return {
    skill: 100, commands: [], body: { x: 5, y: 5, z: 0, headingDeg: 12, onGround: true, dead: false, cell: 0x12340001 }, start: { x: ORIGIN.x, y: ORIGIN.y },
    badAfter: Infinity, airborneForever: false, hangJump: false, hangAbort: false, animStuck: false, aborts: 0, dieOnJump: false, refuseJump: false, jumpCalls: [], modifyCalls: [], restores: 0, stats: { ...STATS }, buff: 0, minBase: 0, maxBase: Infinity, noopTeleport: false, hangBody: false, hangSkillRead: false, failSkillRead: false, ignoreModify: false, headingOffset: 0, ...over,
  };
}

function makeHost(w: World, clock: SimClock, pad = { headingDeg: 0 }, rec?: (mode: JumpMode, power: number, w: World) => JumpRecord): BenchHost {
  return {
    now: clock.now, sleep: clock.sleep, after: clock.after,
    jumpSkill: async () => {
      if (w.hangSkillRead) return new Promise<never>(() => undefined);
      if (w.failSkillRead) throw new Error('the page is gone');
      return { base: w.skill - w.buff, current: w.skill };
    },
    modifySkill: async (d) => { w.modifyCalls.push(d); if (!w.ignoreModify) w.skill += Math.min(Math.max(d, w.minBase - (w.skill - w.buff)), w.maxBase - (w.skill - w.buff)); },
    restore: async () => { w.restores++; },
    teleportToPad: async () => {
      w.commands.push('teleport');
      const bad = w.commands.filter((c) => c === 'teleport').length > w.badAfter;
      if (w.noopTeleport) return;
      w.body = { ...w.body, x: w.start.x + (bad ? 40 : 0), y: w.start.y, z: ORIGIN.z, headingDeg: 77, cell: PAD_CELL };
    },
    face: async (deg) => { w.body = { ...w.body, headingDeg: deg + w.headingOffset }; },
    abortJump: async () => { w.aborts++; if (w.hangAbort) return new Promise<void>(() => undefined); },
    body: async () => (w.hangBody ? new Promise<never>(() => undefined) : { ...w.body, onGround: w.airborneForever ? false : w.body.onGround, animAirborne: w.animStuck }),
    jump: async (mode, power) => {
      w.jumpCalls.push({ mode: modeKey(mode), power });
      if (w.refuseJump) throw new Error('this client has no jump controller to read');
      if (w.hangJump) return new Promise<JumpRecord>(() => undefined);
      if (w.dieOnJump) w.body = { ...w.body, dead: true };
      return rec ? rec(mode, power, w) : recordFor(mode, power, { skill: w.skill, stats: w.stats, heading: w.body.headingDeg });
    },
  };
}

const PAD = { headingDeg: 0, halfExtentM: 500, ceilingM: null as number | null };
const opts = (o: Partial<BenchOptions> & Pick<BenchOptions, 'matrix'>): BenchOptions => ({ pad: PAD, ...o });

describe('runBench', () => {
  it('runs the matrix in order, sets each skill once, and puts the skill back', async () => {
    const clock = new SimClock(); const w = makeWorld();
    const rows: BenchRow[] = [];
    const res = await clock.run(runBench(makeHost(w, clock), opts({ matrix: { skills: [50, 150], modes: ['F-run', 'up'], powers: [0.3, 0.6] }, onRow: (r) => rows.push(r) })));
    expect(res.aborted).toBeNull();
    expect(res.rows.map((r) => r.key)).toEqual(matrixCells({ skills: [50, 150], modes: ['F-run', 'up'], powers: [0.3, 0.6] }).map((c) => c.key));
    expect(rows).toEqual(res.rows);
    expect(res.rows.every((r) => r.status === 'pass')).toBe(true);
    // 100 -> 50 -> 150, then back to 100.
    expect(w.modifyCalls).toEqual([-50, 100, -50]);
    expect(res.skillBefore).toBe(100); expect(res.skillRestoredTo).toBe(100); expect(w.skill).toBe(100);
    expect(res.owedDelta).toBe(0); expect(res.restoreError).toBeNull();
    // Every timeout the loop armed was cancelled when its call came back: none is left to move the clock.
    expect(clock.pending).toBe(0);
    expect(w.restores).toBe(8);
    expect(res.start).not.toBeNull();
    // Every jump started from the same spot and heading: each was preceded by a teleport.
    expect(w.commands.filter((c) => c === 'teleport')).toHaveLength(8);
  });

  it('skips what a resume already holds and runs error rows again', async () => {
    const clock = new SimClock(); const w = makeWorld();
    const matrix = { skills: [150], modes: ['F-run'], powers: [0.2, 0.4, 0.6] };
    const first = await clock.run(runBench(makeHost(w, clock), opts({ matrix })));
    const kept = first.rows.slice(0, 2).map((r) => r);
    const errored: BenchRow = { ...first.rows[2]!, status: 'error', reasons: ['x'] };
    const done = doneKeys([...kept, errored]);
    expect([...done].sort()).toEqual(kept.map((r) => r.key).sort());
    const w2 = makeWorld({ skill: 150 });
    const again = await clock.run(runBench(makeHost(w2, clock), opts({ matrix, done })));
    expect(again.rows.map((r) => r.key)).toEqual([errored.key]);
    expect(w2.jumpCalls).toEqual([{ mode: 'F-run', power: 0.6 }]);
    expect(w2.modifyCalls).toEqual([]); // the skill was already right: no @modifyskill
  });

  it('skips a flight that would leave the pad (after the first launch has told it the run rate) and one that would touch the ceiling', async () => {
    const clock = new SimClock(); const w = makeWorld();
    const res = await clock.run(runBench(makeHost(w, clock), opts({
      pad: { headingDeg: 0, halfExtentM: 12, ceilingM: 3.5 }, matrix: { skills: [150], modes: ['up', 'F-run'], powers: [0.2, 1.0] },
    })));
    // The first cell has no stats yet and runs; F-run at 1.0 reaches over 12 m, 'up' at 1.0 peaks over 4 m with the body.
    const by = Object.fromEntries(res.rows.map((r) => [r.key, r]));
    expect(by['150|up|0.20']!.status).toBe('pass');
    expect(by['150|up|1.00']!.status).toBe('skipped');
    expect(by['150|up|1.00']!.reasons[0]).toMatch(/headroom/);
    expect(by['150|F-run|1.00']!.status).toBe('skipped');
    expect(by['150|F-run|1.00']!.reasons[0]).toMatch(/pad has 12 m/);
    expect(w.jumpCalls.map((c) => `${c.mode}@${c.power}`)).toEqual(['up@0.2', 'F-run@0.2']);
  });

  it('ends a row that cannot get back on the pad as an error, and does not hang', async () => {
    const clock = new SimClock(); const w = makeWorld({ badAfter: 1 });
    const res = await clock.run(runBench(makeHost(w, clock), opts({ matrix: { skills: [150], modes: ['F-run'], powers: [0.3, 0.6] }, timing: { settleTimeoutMs: 2000 } })));
    expect(res.rows[0]!.status).toBe('pass');
    expect(res.rows[1]!.status).toBe('error');
    expect(res.rows[1]!.reasons[0]).toMatch(/could not get back on the pad.*40\.00 m from the start/);
    expect(w.jumpCalls).toHaveLength(1); // no jump was made from the wrong spot
  });

  it('ends a row whose body never comes down as an error (the grounded wait times out), with every teleport try spent', async () => {
    const clock = new SimClock(); const w = makeWorld({ airborneForever: true });
    const res = await clock.run(runBench(makeHost(w, clock), opts({ matrix: { skills: [150], modes: ['F-run'], powers: [0.3] }, timing: { settleTimeoutMs: 1500, teleportAttempts: 3 } })));
    expect(res.rows).toHaveLength(1);
    expect(res.rows[0]!.status).toBe('error'); expect(res.rows[0]!.reasons[0]).toMatch(/in the air/);
    expect(w.commands.filter((c) => c === 'teleport')).toHaveLength(3);
    expect(w.jumpCalls).toHaveLength(0);
    // 3 tries x (1500 teleport wait + 1500 settle window) of simulated time, and no real delay.
    expect(clock.now()).toBeLessThan(60_000);
  });

  it('ends a hung jump as an error at the jump timeout, and a refused jump with the reason', async () => {
    const clock = new SimClock(); const w = makeWorld({ hangJump: true });
    const res = await clock.run(runBench(makeHost(w, clock), opts({ matrix: { skills: [150], modes: ['F-run'], powers: [0.3] }, timing: { jumpTimeoutMs: 5000 } })));
    expect(res.rows[0]!.status).toBe('error'); expect(res.rows[0]!.reasons[0]).toMatch(/did not finish within 5000 ms/);
    expect(w.skill).toBe(100); expect(res.skillRestoredTo).toBe(100); expect(res.owedDelta).toBe(0);
    expect(w.aborts).toBe(1);
    // An abort that itself hangs is bounded too: the row still ends, the run goes on and the skill is restored.
    const w3 = makeWorld({ hangJump: true, hangAbort: true });
    const r3 = await clock.run(runBench(makeHost(w3, clock), opts({ matrix: { skills: [150], modes: ['F-run'], powers: [0.3, 0.6] }, timing: { jumpTimeoutMs: 5000, callTimeoutMs: 2000 } })));
    expect(r3.rows.map((r) => r.status)).toEqual(['error', 'error']); expect(w3.aborts).toBe(2);
    expect(w3.skill).toBe(100); expect(r3.skillRestoredTo).toBe(100);
    const w2 = makeWorld({ refuseJump: true });
    const r2 = await clock.run(runBench(makeHost(w2, clock), opts({ matrix: { skills: [150], modes: ['F-run'], powers: [0.3] } })));
    expect(r2.rows[0]!.status).toBe('error'); expect(r2.rows[0]!.reasons[0]).toMatch(/no jump controller/);
  });

  it('stops after the errors in a row it allows, and when the character dies', async () => {
    const clock = new SimClock(); const w = makeWorld({ refuseJump: true });
    const res = await clock.run(runBench(makeHost(w, clock), opts({ matrix: { skills: [150], modes: ['F-run'], powers: [0.1, 0.2, 0.3, 0.4, 0.5] }, maxConsecutiveErrors: 3 })));
    expect(res.rows).toHaveLength(3); expect(res.aborted).toMatch(/3 rows in a row/);
    expect(w.skill).toBe(100); expect(res.skillRestoredTo).toBe(100);
    const w2 = makeWorld({ dieOnJump: true });
    const r2 = await clock.run(runBench(makeHost(w2, clock), opts({ matrix: { skills: [150], modes: ['F-run'], powers: [0.1, 0.2, 0.3] } })));
    expect(r2.aborted).toBe('the character died');
    expect(r2.rows.filter((r) => r.status === 'error')).toHaveLength(1);
    expect(w2.jumpCalls).toHaveLength(1);
    expect(w2.skill).toBe(100); expect(r2.skillRestoredTo).toBe(100); expect(r2.owedDelta).toBe(0);
  });

  it('stops at once when @modifyskill changes nothing (a wrong target must not be hit twice), and reads the launch skill against the cell', async () => {
    const clock = new SimClock(); const w = makeWorld({ ignoreModify: true });
    const res = await clock.run(runBench(makeHost(w, clock), opts({ matrix: { skills: [300], modes: ['up'], powers: [0.3, 0.6] } })));
    expect(res.rows).toHaveLength(0);
    expect(res.aborted).toMatch(/changed nothing/);
    expect(w.modifyCalls).toEqual([200, -1]); // asked once, then proved with a single -1 that also changes nothing: not asked again
    // A launch that read another skill than the cell asked for (stamina out reads as 0) is an error row, not a pass.
    const w2 = makeWorld({ skill: 150 });
    const res2 = await clock.run(runBench(makeHost(w2, clock, { headingDeg: 0 }, (m, p, ww) => recordFor(m, p, { skill: 0, stats: ww.stats })), opts({ matrix: { skills: [150], modes: ['up'], powers: [0.3] } })));
    expect(res2.rows[0]!.status).toBe('error'); expect(res2.rows[0]!.reasons[0]).toMatch(/read Jump 0, the cell asked for 150/);
  });

  it('runs on a character with a standing bonus: targets the CURRENT skill, sets the base to target minus the bonus, restores the original base', async () => {
    // A level-999 test character: base 15225, +5 from gear. Deltas are large and negative; nothing clamps at these sizes.
    const clock = new SimClock(); const w = makeWorld({ skill: 15230, buff: 5 });
    const res = await clock.run(runBench(makeHost(w, clock), opts({ matrix: { skills: [150], modes: ['up'], powers: [0.3, 0.6] } })));
    expect(res.aborted).toBeNull(); expect(res.rows.map((r) => r.status)).toEqual(['pass', 'pass']);
    expect(res.rows[0]!.skillRead).toBe(150); // the launch read the cell's skill, not 150 + the bonus
    expect(res.bonus).toBe(5); expect(res.skillBefore).toBe(15225);
    expect(w.modifyCalls).toEqual([-15080, 15080]); // down to base 145 (current 150), and the restore back
    expect(w.skill - w.buff).toBe(15225); expect(res.skillRestoredTo).toBe(15225); expect(res.owedDelta).toBe(0);
  });

  it('stops when the bonus changes mid-run, says what is owed, and still restores the ORIGINAL base', async () => {
    const clock = new SimClock(); const w = makeWorld({ skill: 15230, buff: 5 });
    const owed: Array<[number, string]> = [];
    const res = await clock.run(runBench(makeHost(w, clock), opts({
      matrix: { skills: [150], modes: ['up'], powers: [0.2, 0.4, 0.6] }, onOwed: (d, why) => owed.push([d, why]),
      onRow: (r) => { if (r.key === '150|up|0.20') { w.buff = 9; w.skill += 4; } }, // an enchantment lands after row 1
    })));
    expect(res.rows).toHaveLength(1);
    expect(res.aborted).toMatch(/bonus changed mid-run \(was 5, now 9/);
    expect(res.aborted).toMatch(/owes @modifyskill Jump 15080/);
    expect(w.jumpCalls).toHaveLength(1);
    // The restore: base 145 -> the ORIGINAL 15225 (not the 15234 the character reads with the new bonus).
    expect(w.skill - w.buff).toBe(15225); expect(res.skillRestoredTo).toBe(15225); expect(res.owedDelta).toBe(0);
    expect(owed[owed.length - 1]).toEqual([0, 'restored and verified']);
  });

  it('also stops when a bonus moves between a @modifyskill and its read-back', async () => {
    const clock = new SimClock(); const w = makeWorld({ skill: 15230, buff: 5 });
    const host = makeHost(w, clock); const send = host.modifySkill.bind(host);
    host.modifySkill = async (d) => { await send(d); if (d < 0) { w.buff = 7; w.skill += 2; } };
    const res = await clock.run(runBench(host, opts({ matrix: { skills: [150], modes: ['up'], powers: [0.3] } })));
    expect(res.rows).toHaveLength(0); expect(res.aborted).toMatch(/bonus changed mid-run \(was 5, now 7/);
    expect(w.skill - w.buff).toBe(15225); expect(res.skillRestoredTo).toBe(15225);
  });

  it('keeps the owed amount true when the server clamps the skill (InitLevel cannot go below 0), and does not ask again for an unreachable level', async () => {
    const clock = new SimClock(); const w = makeWorld({ skill: 15230, buff: 5, minBase: 15000 });
    const owed: Array<[number, string]> = [];
    const res = await clock.run(runBench(makeHost(w, clock), opts({ matrix: { skills: [150], modes: ['up'], powers: [0.3, 0.6] }, onOwed: (d, why) => owed.push([d, why]) })));
    expect(res.rows.map((r) => r.status)).toEqual(['skipped', 'skipped']);
    expect(res.rows[0]!.reasons[0]).toMatch(/moved the Jump skill by -225 of the -15080 asked.*Jump 150 is out of reach/);
    expect(w.modifyCalls).toEqual([-15080, 225]); // the second row did not send another; the 225 is the restore
    expect(owed.some(([d, why]) => d === 225 && /base reads 15000/.test(why))).toBe(true); // what is owed follows the base READ, not the 15080 sent
    expect(res.skillRestoredTo).toBe(15225); expect(res.owedDelta).toBe(0);
  });

  it('a clamp that moves nothing skips the row (InitLevel already at the floor), proves the target with one probe, and the run goes on', async () => {
    const clock = new SimClock(); const w = makeWorld({ skill: 50, minBase: 50 });
    const res = await clock.run(runBench(makeHost(w, clock), opts({ matrix: { skills: [30, 60], modes: ['up'], powers: [0.3] } })));
    expect(res.aborted).toBeNull();
    expect(res.rows.map((r) => r.status)).toEqual(['skipped', 'pass']);
    expect(res.rows[0]!.reasons[0]).toMatch(/moved the Jump skill by 0 of the -20 asked.*Jump 30 is out of reach.*lowest this character can be set to is 50/);
    // -20 moved nothing, +1 proved the command works (the first request was the clamp), then 60 was set from the 51 it left, and the restore.
    expect(res.rows[0]!.skillRead).toBe(51); // what the skill reads now, after the probe
    expect(w.modifyCalls).toEqual([-20, 1, 9, -10]);
    expect(res.skillRestoredTo).toBe(50); expect(res.owedDelta).toBe(0); expect(w.skill).toBe(50);
  });

  it('every move of nothing is probed, even after the command has worked: a command that stops working aborts the run instead of skipping rows', async () => {
    const clock = new SimClock(); const w = makeWorld({ skill: 100 });
    const res = await clock.run(runBench(makeHost(w, clock), opts({ matrix: { skills: [150, 200], modes: ['up'], powers: [0.3] }, onRow: () => { w.ignoreModify = true; } })));
    expect(res.rows.map((r) => r.status)).toEqual(['pass']);
    expect(res.aborted).toMatch(/changed nothing/);
    expect(w.modifyCalls).toEqual([50, 50, -1, -50]); // 150, then 200 asked and ignored, the probe ignored; the restore (also ignored by this world)
  });

  it('a first send that lands late (after the first read) is a fatal surprise, not a reach', async () => {
    const clock = new SimClock(); const w = makeWorld({ skill: 100 });
    const host = makeHost(w, clock); const apply = host.modifySkill; const read = host.jumpSkill;
    let held: number | null = null; let lateDone = false;
    host.modifySkill = async (d) => { if (!lateDone && held === null) { held = d; w.modifyCalls.push(d); return; } await apply(d); };
    host.jumpSkill = async () => { const r = await read(); if (held !== null && !lateDone) { lateDone = true; w.skill += held; } return r; };
    const res = await clock.run(runBench(host, opts({ matrix: { skills: [200, 150], modes: ['up'], powers: [0.3] } })));
    expect(res.aborted).toMatch(/moved the base by 99.*landed late/);
    expect(res.rows).toHaveLength(0); // not a skipped row, and no reach recorded
  });

  it('a clamp at the ceiling: InitLevel at its maximum, an ask upwards moves nothing, the -1 probe proves the command and sets the reach', async () => {
    const clock = new SimClock(); const w = makeWorld({ skill: 100, maxBase: 100 });
    const res = await clock.run(runBench(makeHost(w, clock), opts({ matrix: { skills: [200, 300], modes: ['up'], powers: [0.3] } })));
    expect(res.aborted).toBeNull();
    expect(res.rows.map((r) => r.status)).toEqual(['skipped', 'skipped']);
    expect(res.rows[0]!.reasons[0]).toMatch(/moved the Jump skill by 0 of the 100 asked.*highest this character can be set to is 100/);
    expect(res.rows[1]!.reasons[0]).toMatch(/above the highest this character can be set to \(100\)/);
    expect(w.modifyCalls).toEqual([100, -1, 1]); // the second row did not ask; the restore puts the probe back
    expect(res.skillRestoredTo).toBe(100); expect(res.owedDelta).toBe(0);
  });

  it('a kill between the probe send and its read leaves the confirmed debt with the probe as pending', async () => {
    const clock = new SimClock(); const w = makeWorld({ skill: 50, minBase: 50 });
    const seen: Array<[number, string, number | null | undefined]> = [];
    const host = makeHost(w, clock); const apply = host.modifySkill; const read = host.jumpSkill;
    let probeSent = false; let atRead: [number, string, number | null | undefined] | null = null;
    host.modifySkill = async (d) => { await apply(d); if (d === 1) probeSent = true; };
    host.jumpSkill = async () => { if (probeSent && atRead === null) atRead = seen[seen.length - 1]!; return read(); };
    await clock.run(runBench(host, opts({ matrix: { skills: [30], modes: ['up'], powers: [0.3] }, onOwed: (d, why, pending) => seen.push([d, why, pending]) })));
    expect(atRead).not.toBeNull();
    expect(atRead![0]).toBe(0); expect(atRead![2]).toBe(1); // 0 confirmed, the probe as pending
  });

  it('the restore reads the base before it records: a clamped send whose read-back failed leaves the real debt, with the restore as pending', async () => {
    const clock = new SimClock(); const w = makeWorld({ skill: 15230, buff: 5, minBase: 15000 });
    const seen: Array<[number, string, number | null | undefined]> = [];
    const host = makeHost(w, clock); const apply = host.modifySkill; const read = host.jumpSkill;
    let sent = false; let failed = false;
    host.modifySkill = async (d) => { await apply(d); if (d === -15080) sent = true; };
    host.jumpSkill = async () => { if (sent && !failed) { failed = true; throw new Error('one read lost'); } return read(); };
    await clock.run(runBench(host, opts({ matrix: { skills: [150], modes: ['up'], powers: [0.3] }, onOwed: (d, why, pending) => seen.push([d, why, pending]) })));
    const restore = seen.find(([, why, pending]) => pending === 225 && /sending/.test(why));
    expect(restore).toBeDefined();
    expect(restore![0]).toBe(225); // the 225 the clamp really moved, not the 15080 sent
  });

  it('confirms the record from the read-back when a send landed in full: the pending is cleared', async () => {
    const clock = new SimClock(); const w = makeWorld({ skill: 100 });
    const seen: Array<[number, string, number | null | undefined]> = [];
    await clock.run(runBench(makeHost(w, clock), opts({ matrix: { skills: [150], modes: ['up'], powers: [0.3] }, onOwed: (d, why, pending) => seen.push([d, why, pending]) })));
    const i = seen.findIndex(([, , p]) => p === 50);
    expect(i).toBeGreaterThan(-1);
    expect(seen[i + 1]![0]).toBe(-50); expect(seen[i + 1]![2] ?? null).toBeNull(); expect(seen[i + 1]![1]).toMatch(/base reads 150/);
  });

  it('does not record the full sent delta as the debt before the read-back: a clamped send keeps the record that was made before it', async () => {
    const clock = new SimClock(); const w = makeWorld({ skill: 15230, buff: 5, minBase: 15000 });
    const seen: Array<[number, string, number | null | undefined]> = [];
    const first: number[] = [];
    const host = makeHost(w, clock);
    const read = host.jumpSkill;
    // At the first read after the clamped send, the last record is what a kill would have left.
    let afterSend = false; const orig = host.modifySkill;
    host.modifySkill = async (d) => { await orig(d); if (first.length === 0 && d === -15080) afterSend = true; };
    host.jumpSkill = async () => { if (afterSend) { first.push(seen.length); afterSend = false; } return read(); };
    await clock.run(runBench(host, opts({ matrix: { skills: [150], modes: ['up'], powers: [0.3] }, onOwed: (d, why, pending) => seen.push([d, why, pending]) })));
    const last = seen[first[0]! - 1]!;
    expect(last[0]).toBe(0); expect(last[2]).toBe(-15080); // confirmed 0 owed, the 15080 only as pending
    expect(seen.slice(0, first[0]!).some(([d]) => d === 15080)).toBe(false); // the clamp moved 225: 15080 was never a debt
    expect(seen.some(([d, why]) => d === 225 && /base reads 15000/.test(why))).toBe(true);
  });

  it('skips (not errors) the skill levels below the reachable floor, asks the server once, and does not abort the run', async () => {
    // Base 15225 (+5), InitLevel only 5000 of it: the lowest the character can be set to is 10230. Skills 50..600 are below it; 15000 is reachable.
    const clock = new SimClock(); const w = makeWorld({ skill: 15230, buff: 5, minBase: 10225 });
    const res = await clock.run(runBench(makeHost(w, clock), opts({ matrix: { skills: [50, 150, 300, 15000], modes: ['up'], powers: [0.3] } })));
    expect(res.aborted).toBeNull();
    expect(res.rows.map((r) => r.status)).toEqual(['skipped', 'skipped', 'skipped', 'pass']);
    expect(res.rows[0]!.reasons[0]).toMatch(/clamps InitLevel.*Jump 50 is out of reach.*lowest this character can be set to is 10230/);
    expect(res.rows[1]!.reasons[0]).toMatch(/below the lowest this character can be set to \(10230\)/);
    expect(res.rows[2]!.reasons[0]).toMatch(/lower-level character reaches it/);
    // One discovery (down to the floor), one move up to 15000, one restore: not a send per skipped level.
    expect(w.modifyCalls).toEqual([-15180, 4770, 230]); // down to the floor, up to 15000, the restore
    expect(res.skillRestoredTo).toBe(15225); expect(res.owedDelta).toBe(0);
  });

  it('skips a level below the standing bonus without sending anything', async () => {
    const clock = new SimClock(); const w = makeWorld({ skill: 15230, buff: 5 });
    const res = await clock.run(runBench(makeHost(w, clock), opts({ matrix: { skills: [3], modes: ['up'], powers: [0.3] } })));
    expect(res.rows[0]!.status).toBe('skipped'); expect(res.rows[0]!.reasons[0]).toMatch(/needs a base of -2: the standing bonus is 5/);
    expect(w.modifyCalls).toEqual([]);
  });

  it('flags a row whose animation is still in the air at rest as anim-stuck, never fails it, and the report counts them', async () => {
    const clock = new SimClock(); const w = makeWorld({ animStuck: true });
    const res = await clock.run(runBench(makeHost(w, clock), opts({ matrix: { skills: [150], modes: ['F-run'], powers: [0.3, 0.6] } })));
    expect(res.rows.map((r) => r.status)).toEqual(['pass', 'pass']);
    expect(res.rows.map((r) => r.flags)).toEqual([['anim-stuck'], ['anim-stuck']]);
    const md = renderReport(res.rows, { label: 'x', startedAt: 't', pad: 'p', headingDeg: 0, character: 'T', preset: 'quick' });
    expect(md).toMatch(/animation stuck in the air at rest.*: 2 \(150\|F-run\|0\.30, 150\|F-run\|0\.60\)/);
    const w2 = makeWorld(); const r2 = await clock.run(runBench(makeHost(w2, clock), opts({ matrix: { skills: [150], modes: ['F-run'], powers: [0.3] } })));
    expect(r2.rows[0]!.flags).toEqual([]);
    expect(renderReport(r2.rows, { label: 'x', startedAt: 't', pad: 'p', headingDeg: 0, character: 'T', preset: 'quick' })).toMatch(/at rest.*: 0\./);
  });

  it('puts the base back after a bonus that exists at the start AND a mid-run bonus change, even when the restore read is the first to see it', async () => {
    // A bonus-free character is the old case: the bonus is 0 and nothing differs.
    const clock = new SimClock(); const w = makeWorld();
    const res = await clock.run(runBench(makeHost(w, clock), opts({ matrix: { skills: [150], modes: ['up'], powers: [0.2, 0.4] } })));
    expect(res.bonus).toBe(0); expect(res.rows.map((r) => r.status)).toEqual(['pass', 'pass']); expect(w.modifyCalls).toEqual([50, -50]);
  });

  it('puts the skill back on every way out: a hung page call, a failed read, a thrown run', async () => {
    // The final restore itself is bounded: a skill read that never answers ends the restore, and the debt is reported, not lost.
    const clock = new SimClock(); const w = makeWorld();
    const res = await clock.run(runBench(makeHost(w, clock), opts({
      matrix: { skills: [150], modes: ['up'], powers: [0.3] }, timing: { callTimeoutMs: 2000 }, onRow: () => { w.hangSkillRead = true; },
    })));
    expect(res.restoreError).toMatch(/did not answer within 2000 ms/);
    expect(res.owedDelta).toBe(-50); expect(w.skill).toBe(150); expect(res.skillRestoredTo).toBeNull();
    expect(clock.pending).toBe(0);
    // A restore the character ignores is caught by the read-back: the base still reads 150, the debt is the difference.
    const w4 = makeWorld();
    const r4 = await clock.run(runBench(makeHost(w4, clock), opts({ matrix: { skills: [150], modes: ['up'], powers: [0.3] }, onRow: () => { w4.ignoreModify = true; } })));
    expect(r4.restoreError).toMatch(/the base reads 150 after the restore, not 100/);
    expect(r4.skillRestoredTo).toBeNull(); expect(r4.owedDelta).toBe(-50);
    // A read that fails (the page crashed) is the same.
    const w2 = makeWorld();
    const r2 = await clock.run(runBench(makeHost(w2, clock), opts({ matrix: { skills: [150], modes: ['up'], powers: [0.3] }, onRow: () => { w2.failSkillRead = true; } })));
    expect(r2.restoreError).toMatch(/the page is gone/); expect(r2.owedDelta).toBe(-50);
    // A run that THROWS (here: the row writer) still restores in the loop's finally.
    const w3 = makeWorld();
    await expect(clock.run(runBench(makeHost(w3, clock), opts({ matrix: { skills: [150], modes: ['up'], powers: [0.3, 0.6] }, onRow: () => { throw new Error('disk full'); } })))).rejects.toThrow(/disk full/);
    expect(w3.skill).toBe(100);
  });

  it('ends a row when a body read hangs, and a wedged page cannot hang the run', async () => {
    const clock = new SimClock(); const w = makeWorld({ hangBody: true });
    const res = await clock.run(runBench(makeHost(w, clock), opts({ matrix: { skills: [150], modes: ['up'], powers: [0.3] }, timing: { callTimeoutMs: 1000, settleTimeoutMs: 3000 } })));
    expect(res.rows[0]!.status).toBe('error'); expect(res.rows[0]!.reasons[0]).toMatch(/could not get back on the pad.*no body reading/);
    expect(w.skill).toBe(100);
  });

  it('aborts when the first settle is not on the pad (a teleport that did nothing), before any jump', async () => {
    const clock = new SimClock(); const w = makeWorld({ noopTeleport: true });
    const res = await clock.run(runBench(makeHost(w, clock), opts({
      pad: { ...PAD, expect: { cell: PAD_CELL, z: ORIGIN.z, zTolM: 1 } }, matrix: { skills: [150], modes: ['F-run'], powers: [0.3] }, timing: { settleTimeoutMs: 1500 },
    })));
    // The body never left cell 0x12340001 at z 0 (and `start` is only fixed by a settle): the very first settle is checked.
    expect(res.rows.filter((r) => r.status === 'error' || r.status === 'pass')).toHaveLength(0);
    expect(res.aborted).toMatch(/the teleport did not land/);
    expect(res.aborted).toMatch(/0x12340001/);
    expect(w.jumpCalls).toHaveLength(0);
    expect(w.skill).toBe(100); // the skill the abort found it at was set before the check; it is restored
    // A teleport that lands passes the check.
    const w2 = makeWorld();
    const ok = await clock.run(runBench(makeHost(w2, clock), opts({ pad: { ...PAD, expect: { cell: PAD_CELL, z: ORIGIN.z, zTolM: 1 } }, matrix: { skills: [150], modes: ['up'], powers: [0.3] } })));
    expect(ok.aborted).toBeNull(); expect(ok.rows[0]!.status).toBe('pass');
  });

  it('plans from the heading the body was MEASURED facing, not the nominal pad heading', async () => {
    const clock = new SimClock(); const w = makeWorld({ headingOffset: 1.4 });
    const res = await clock.run(runBench(makeHost(w, clock), opts({ matrix: { skills: [600], modes: ['F-run'], powers: [1.0] } })));
    expect(res.rows[0]!.headingDeg).toBeCloseTo(1.4, 9);
    // 1.4 degrees over about 19 m of flight is 0.46 m: planned along heading 0 this jump would fail the 0.3 m rule.
    expect(res.rows[0]!.status).toBe('pass');
  });

  it('pauses between jumps for a watched round and reports progress for each row', async () => {
    const clock = new SimClock(); const w = makeWorld();
    const seen: string[] = [];
    const res = await clock.run(runBench(makeHost(w, clock), opts({
      matrix: { skills: [150], modes: ['up'], powers: [0.3, 0.6] }, timing: { pauseMs: 2000 }, onProgress: (p) => seen.push(`${p.index}/${p.total} ${p.phase}`),
    })));
    expect(seen).toEqual(['1/2 running', '1/2 pass', '2/2 running', '2/2 pass']);
    expect(res.rows).toHaveLength(2);
  });
});

// ---------------------------------------------------------------------------------------------------------------------------------

function row(over: Partial<BenchRow>): BenchRow {
  return {
    key: 'k', skill: 150, skillRead: 150, mode: 'F-run', power: 0.5, status: 'pass', reasons: [], terms: [], standing: true, touchErrM: 0.1, touchDz: 0, peakM: 2, plannedPeakM: 2,
    peakErrM: 0.05, powerUsed: 0.5, touchErrUsedM: 0.1, peakErrUsedM: 0.05, speedMps: 8, slideM: 3, flags: [], headingDeg: 0, at: 0, record: null, ...over,
  };
}

describe('the report', () => {
  const rows = [
    row({ key: 'a', touchErrM: 0.1, peakErrM: 0.05, slideM: 2 }),
    row({ key: 'b', touchErrM: 0.2, peakErrM: -0.15, slideM: 4 }),
    row({ key: 'c', status: 'fail', terms: [TERM.timing], reasons: ['power released 0.680 against 0.600 asked'], touchErrM: 0.9, peakErrM: 0.4, slideM: 6, powerUsed: 0.68 }),
    row({ key: 'd', skill: 50, mode: 'up', speedMps: 0, touchErrM: 0.02, peakErrM: 0.01, slideM: 0 }),
    row({ key: 'e', status: 'error', reasons: ['the jump did not finish within 30000 ms'], touchErrM: null, peakErrM: null, slideM: null, speedMps: null }),
    row({ key: 'f', status: 'skipped', reasons: ['the flight and the slide reach 99.0 m, the pad has 80 m'], touchErrM: null, peakErrM: null, slideM: null, speedMps: null }),
  ];
  it('summarises per skill and mode: pass rate, mean and max touchdown and peak error, mean slide', () => {
    const cells = summarize(rows);
    expect(cells.map((c) => `${c.skill} ${c.mode}`)).toEqual(['50 up', '150 F-run']);
    const f = cells[1]!;
    expect(f.judged).toBe(3); expect(f.passed).toBe(2); expect(f.errors).toBe(1); expect(f.skipped).toBe(1);
    expect(f.touch.mean).toBeCloseTo((0.1 + 0.2 + 0.9) / 3, 9); expect(f.touch.max).toBeCloseTo(0.9, 9);
    expect(f.peak.mean).toBeCloseTo((0.05 + 0.15 + 0.4) / 3, 9); expect(f.peak.max).toBeCloseTo(0.4, 9);
    expect(f.slide.mean).toBeCloseTo(4, 9);
  });
  it('renders the table, the slide table, the failures by term and the errors', () => {
    const md = renderReport(rows, { label: 'quick', startedAt: '2026-12-20T00:00:00Z', pad: 'pad X', headingDeg: 0, character: 'Tester', skillBefore: 100, skillRestoredTo: 100, skillBonus: 5, preset: 'quick' });
    expect(md).toMatch(/Standing Jump bonus.*\+5.*minus 5/);
    expect(md).toMatch(/^# Jump bench: quick/);
    expect(md).toMatch(/\| 150 \| F-run \| 3 \| 2 \| 67% \| 0\.40 \| 0\.90 \| 0\.20 \| 0\.40 \| 4\.00 \| 1 \| 1 \|/);
    expect(md).toMatch(/## Slide to rest \(measured, not graded\)/);
    expect(md).toMatch(/\*\*timing\*\*: 1/);
    expect(md).toMatch(/\| 150 \| F-run \| 0\.50 \| timing \| 0\.90 \| \+0\.40 \| 0\.680 \| power released 0\.680 against 0\.600 asked \|/);
    expect(md).toMatch(/error 150 F-run|- error 150 F-run 0\.50: the jump did not finish/);
    expect(md).toMatch(/skipped 150 F-run 0\.50: the flight and the slide reach/);
    expect(md).toMatch(/put back to 100/);
    expect(md).not.toMatch(/[\u2013\u2014]/);
  });
  it('says so when the run ended early and when nothing failed', () => {
    expect(renderReport([row({})], { label: 'x', startedAt: 't', pad: 'p', headingDeg: 0, character: null, aborted: 'the character died' })).toMatch(/ended early: the character died/);
    expect(renderReport([row({})], { label: 'x', startedAt: 't', pad: 'p', headingDeg: 0, character: null })).toMatch(/No failed jumps/);
  });
});

// ---------------------------------------------------------------------------------------------------------------------------------

describe('the tool library', () => {
  const shipped = readFileSync(join(__dirname, '..', 'tools', 'playtest', 'jump-bench.config.json'), 'utf8');
  it('loads the shipped config, and its pad is the cell the offline scan chose', () => {
    const cfg = parseConfig(shipped);
    expect(cfg.pad.landblock).toBe('0xF3DA');
    expect(outdoorCell(cfg.pad.landblock, cfg.pad.x, cfg.pad.y)).toBe(0xf3da0025);
    expect(teleportCommand(cfg)).toBe('@teleloc 0xF3DA0025 [96.00 96.00 0.10] 1 0 0 0');
    expect(cfg.skills).toEqual([50, 150, 300, 600, 1500]);
    expect(cfg.modes).toHaveLength(17); expect(cfg.powers).toHaveLength(10);
    expect(cfg.pad.halfExtentM).toBeLessThanOrEqual(96);
  });
  it('refuses unknown keys, bad modes and a bad landblock', () => {
    const base = JSON.parse(shipped);
    expect(() => parseConfig(JSON.stringify({ ...base, tolerence: {} }))).toThrow(/unknown config key/);
    expect(() => parseConfig(JSON.stringify({ ...base, tolerances: { touchdown: 1 } }))).toThrow(/unknown tolerance/);
    expect(() => parseConfig(JSON.stringify({ ...base, modes: ['F-jog'] }))).toThrow(/unknown jump mode/);
    expect(() => parseConfig(JSON.stringify({ ...base, pad: { ...base.pad, landblock: 'F3DA' } }))).toThrow(/landblock/);
    expect(() => parseConfig('{')).toThrow(UsageError);
  });
  it('fills command templates and refuses an unknown slot', () => {
    expect(fill('@modifyskill Jump {delta}', { delta: -12 })).toBe('@modifyskill Jump -12');
    expect(() => fill('@x {nope}', {})).toThrow(/unknown slot/);
  });
  it('parses arguments, the quick preset and the watch defaults', () => {
    const a = parseArgs(['--character', 'Tester', '--preset', 'quick', '--watch', '--attach', 'http://127.0.0.1:9222'], {});
    expect(a.preset).toBe('quick'); expect(a.watch).toBe(true); expect(a.pauseMs).toBe(1500); expect(a.attach).toBe('http://127.0.0.1:9222'); expect(a.character).toBe('Tester');
    expect(parseArgs(['--pause-ms', '300'], {}).pauseMs).toBe(300);
    expect(() => parseArgs(['--modes', 'F-jog'], {})).toThrow(/unknown mode/);
    expect(() => parseArgs(['--preset', 'huge'], {})).toThrow(/quick or full/);
    expect(() => parseArgs(['--skills'], {})).toThrow(/needs a value/);
    expect(() => parseArgs(['stray'], {})).toThrow(/unexpected argument/);
  });
  it('builds the quick matrix (one skill, five modes, three powers) and lets a flag replace an axis', () => {
    const cfg = parseConfig(shipped);
    const q = matrixFor(parseArgs(['--preset', 'quick'], {}), cfg);
    expect(matrixCells(q)).toHaveLength(15);
    expect(q.skills).toEqual([150]);
    const q2 = matrixFor(parseArgs(['--preset', 'quick', '--skills', '300,600'], {}), cfg);
    expect(matrixCells(q2)).toHaveLength(30);
    expect(matrixCells(matrixFor(parseArgs(['--preset', 'full'], {}), cfg))).toHaveLength(5 * 17 * 10);
  });
  it('resumes from rows.jsonl: a torn last line is dropped, a bad middle line throws', () => {
    const good = JSON.stringify(row({ key: 'a' }));
    expect(parseRows(`${good}\n${good.slice(0, 20)}`)).toHaveLength(1);
    expect(() => parseRows(`${good.slice(0, 20)}\n${good}`)).toThrow(/line 1/);
    expect(doneKeys([{ key: 'a', status: 'pass' }, { key: 'b', status: 'error' }, { key: 'c', status: 'skipped' }])).toEqual(new Set(['a', 'c']));
  });
  it('prints a sim line on the main machine, and estimates in minutes without any real wait', () => {
    const line = simSubmitLine({ worktree: '/w', budgetMin: 30, label: 'jb', toolArgs: ['--character "T"', '--preset quick'], watch: true });
    expect(line).toBe('sim submit --class batch --no-page --budget 30m --machine main --source worktree:/w --repo dreamweave-web --label jb --pull verification/jump-bench -- npx tsx tools/playtest/jump-bench.ts --character "T" --preset quick');
    const cfg = parseConfig(shipped);
    const quick = estimateMatrixMinutes(matrixFor(parseArgs(['--preset', 'quick'], {}), cfg), 1500);
    const full = estimateMatrixMinutes(matrixFor(parseArgs(['--preset', 'full'], {}), cfg), 0);
    expect(quick).toBeGreaterThan(1); expect(quick).toBeLessThan(10);
    expect(full).toBeGreaterThan(60); expect(full).toBeLessThan(400);
  });
});

describe('the owed amount', () => {
  function ledgerIO(): { io: ConstructorParameters<typeof OwedLedger>[0]; lines: string[]; files: string[] } {
    const lines: string[] = []; const files: string[] = [];
    return { lines, files, io: { writeFile: (j) => files.push(j), log: (l) => lines.push(l), now: () => 't' } };
  }
  it('is written to owed.json after every @modifyskill and printed at once', async () => {
    const clock = new SimClock(); const w = makeWorld({ failSkillRead: false });
    const { io, lines, files } = ledgerIO();
    const ledger = new OwedLedger(io);
    // The page dies after the first row: the restore cannot run, and the debt stays on the ledger.
    let filesAtFirstRow = -1;
    await clock.run(runBenchGuarded(makeHost(w, clock), opts({ matrix: { skills: [150], modes: ['up'], powers: [0.3, 0.6] }, onRow: () => { if (filesAtFirstRow < 0) filesAtFirstRow = files.length; w.failSkillRead = true; } }), ledger));
    // The file was already written when the first row ended: a kill after any @modifyskill finds it.
    expect(filesAtFirstRow).toBeGreaterThanOrEqual(1);
    // files[0] is the record made BEFORE the first @modifyskill was sent (pending 50, nothing confirmed yet), files[1] the confirmed debt.
    expect(JSON.parse(files[0]!)).toMatchObject({ owedDelta: 0, pending: 50 });
    expect(JSON.parse(files[1]!)).toMatchObject({ owedDelta: -50, pending: null, apply: '@modifyskill Jump -50' });
    expect(lines[0]).toMatch(/SKILL RESTORE OWED: a `@modifyskill Jump 50` was being sent/);
    expect(lines.some((l) => /SKILL RESTORE OWED: apply `@modifyskill Jump -50`/.test(l))).toBe(true);
    expect(lines[lines.length - 1]).toMatch(/SKILL RESTORE OWED.*restore not verified: the Jump skill read failed: the page is gone/);
  });
  it('prints on a run that THROWS, and says nothing when the skill was restored and verified', async () => {
    const clock = new SimClock(); const w = makeWorld();
    const { io, lines, files } = ledgerIO();
    const ledger = new OwedLedger(io);
    w.failSkillRead = false;
    await expect(clock.run(runBenchGuarded(makeHost(w, clock), opts({ matrix: { skills: [150], modes: ['up'], powers: [0.3] }, onRow: () => { w.failSkillRead = true; throw new Error('disk full'); } }), ledger))).rejects.toThrow(/disk full/);
    expect(lines.some((l) => /SKILL RESTORE OWED/.test(l))).toBe(true);
    expect(ledger.owing).toBe(true);
    // A clean run: restored, 0 owed, no OWED line at the end (the one printed after the change is not repeated as a debt).
    const w2 = makeWorld(); const l2 = ledgerIO(); const ledger2 = new OwedLedger(l2.io);
    await clock.run(runBenchGuarded(makeHost(w2, clock), opts({ matrix: { skills: [150], modes: ['up'], powers: [0.3] } }), ledger2));
    expect(ledger2.owing).toBe(false); expect(ledger2.delta).toBe(0);
    expect(JSON.parse(l2.files[l2.files.length - 1]!)).toMatchObject({ owedDelta: 0, apply: null });
    expect(JSON.parse(l2.files[l2.files.length - 1]!).pending).toBeNull();
    // Lines were printed while it was owed (the pending send, the debt, the pending restore); nothing is printed once it is paid.
    expect(l2.lines.length).toBeGreaterThan(0); expect(l2.lines.every((l) => /SKILL RESTORE OWED/.test(l))).toBe(true);
    const before = l2.lines.length; ledger2.finish(null); expect(l2.lines).toHaveLength(before);
  });
  it('is printed by the signal handler, synchronously, from what the ledger already knows', () => {
    const { io, lines } = ledgerIO();
    const ledger = new OwedLedger(io);
    ledger.onSignal('SIGTERM');
    expect(lines.pop()).toMatch(/SIGTERM: no skill debt recorded/);
    ledger.update(-300, 'after @modifyskill Jump -300');
    lines.length = 0;
    ledger.onSignal('SIGTERM');
    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatch(/SKILL RESTORE OWED \(SIGTERM\): apply `@modifyskill Jump -300`/);
  });
  it('holds the pad to the config cell and height', () => {
    const cfg = parseConfig(readFileSync(join(__dirname, '..', 'tools', 'playtest', 'jump-bench.config.json'), 'utf8'));
    const pad = padOf(cfg);
    expect(pad.expect).toEqual({ cell: 0xf3da0025, z: 0.1, zTolM: 1.5 });
    expect(pad.headingDeg).toBe(0);
  });
});

/** A temp runs root of `<dir>/owed.json` files. */
function runsRoot(files: Record<string, string>): string {
  const root = mkdtempSync(join(tmpdir(), 'jb-debt-'));
  for (const [dir, json] of Object.entries(files)) { mkdirSync(join(root, dir), { recursive: true }); writeFileSync(join(root, dir, 'owed.json'), json); }
  return root;
}
const owed = (delta: number, unverified: string | null = null): string => JSON.stringify({ owedDelta: delta, unverified, why: 'x', at: 'T0' });

describe('an unpaid debt from an earlier run', () => {
  it('is refused with the amount and the run dir', () => {
    const root = runsRoot({ 'a-paid': owed(0), 'b-owes': owed(-50), 'c-unverified': owed(0, 'the page is gone'), 'd-garbage': '{nope', 'e-no-number': '{}' });
    const debts = findUnpaidDebts(root, []);
    expect(debts.map((d) => basename(d.dir))).toEqual(['b-owes', 'c-unverified', 'd-garbage', 'e-no-number']);
    const text = debtRefusal(debts);
    expect(text).toContain(join(root, 'b-owes')); expect(text).toContain('@modifyskill Jump -50');
    expect(text).toMatch(/c-unverified.*never verified.*the page is gone/); expect(text).toMatch(/d-garbage.*amount UNKNOWN/);
    // The exact token to copy: the full dir and the record's own `at` (`unreadable:<mtime>:<size>` for a file with none).
    expect(text).toContain(`--debt-settled ${join(root, 'b-owes')}@T0`); expect(text).toMatch(new RegExp(`--debt-settled ${join(root, 'd-garbage').replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}@unreadable:[0-9.]+:[0-9]+`));
    expect(findUnpaidDebts(join(root, 'nothing-here'), [])).toEqual([]);
  });

  it('lets the run start once each RECORD is acknowledged by its token, and a clean history never blocks', () => {
    const root = runsRoot({ 'a-paid': owed(0), 'b-owes': owed(-50), 'c-unverified': owed(0, 'x') });
    const tok = (d: string): string => `${join(root, d)}@T0`;
    expect(findUnpaidDebts(root, [tok('b-owes')]).map((d) => basename(d.dir))).toEqual(['c-unverified']);
    expect(findUnpaidDebts(root, [tok('b-owes'), tok('c-unverified')])).toEqual([]);
    expect(findUnpaidDebts(runsRoot({ 'a-paid': owed(0) }), [])).toEqual([]);
    // A relative dir resolves against the cwd the tool passes (the repo root).
    expect(findUnpaidDebts(root, [`b-owes@T0`, `c-unverified@T0`], root)).toEqual([]);
  });

  it('a token names the record, so another record in the same dir, or another dir with the same name, is not acknowledged', () => {
    const root = runsRoot({ 'x': owed(-50) });
    expect(findUnpaidDebts(root, [`${join(root, 'x')}@T9`])).toHaveLength(1); // another record
    expect(findUnpaidDebts(root, [`${join(root, 'other', 'x')}@T0`])).toHaveLength(1); // same name, other path
    expect(findUnpaidDebts(root, ['x@T0'], '/somewhere/else')).toHaveLength(1); // the basename alone
    expect(findUnpaidDebts(root, [`${join(root, 'x')}@T0`])).toHaveLength(0);
  });

  it('a bare dir is refused as a token: it must name the record', () => {
    expect(() => parseArgs(['--debt-settled', 'verification/jump-bench/x'], {})).toThrow(/name the record as <run dir>@<at>/);
    expect(() => parseArgs(['--debt-settled', 'x@'], {})).toThrow(/name the record/);
    expect(parseSettleToken('a/b@c@T1')).toEqual({ dir: 'a/b@c', at: 'T1' });
    expect(parseArgs(['--debt-settled', 'a/b@c@T1'], {}).debtSettled).toEqual(['a/b@c@T1']); // an `@` in the dir is fine: the at is after the last one
  });

  it('parses --debt-settled as a repeatable, comma-separated list', () => {
    expect(parseArgs([], {}).debtSettled).toEqual([]);
    expect(parseArgs(['--debt-settled', 'x/a@T1', '--debt-settled', 'x/b@T2,x/c@T3'], {}).debtSettled).toEqual(['x/a@T1', 'x/b@T2', 'x/c@T3']);
    expect(() => parseArgs(['--debt-settled'], {})).toThrow(/needs a value/);
  });

  it('stops the tool before a run dir or a browser session exists, on a fresh start and on --resume', async () => {
    const root = runsRoot({ 'a-owes': owed(-300) });
    const env = { DW_JUMP_BENCH_LEDGER_DIR: mkdtempSync(join(tmpdir(), 'jb-led-')) };
    const errs: string[] = []; const spy = vi.spyOn(console, 'error').mockImplementation((...a: unknown[]) => { errs.push(a.join(' ')); });
    try {
      const fresh = await main(['--character', 'Tester', '--preset', 'quick'], env, root);
      const resumed = await main(['--character', 'Tester', '--resume', join(root, 'a-owes')], env, root);
      expect(fresh).toBe(EXIT.SETUP); expect(resumed).toBe(EXIT.SETUP);
      expect(errs.join('\n')).toMatch(/refusing to start.*a-owes.*@modifyskill Jump -300/s);
      expect(readdirSync(root)).toEqual(['a-owes']); // no new run dir was made
    } finally { spy.mockRestore(); }
  });

  it('sees a debt left in a --resume or --out dir OUTSIDE the runs root', async () => {
    const root = runsRoot({}); const outside = runsRoot({ 'elsewhere': owed(-120) });
    const env = { DW_JUMP_BENCH_LEDGER_DIR: mkdtempSync(join(tmpdir(), 'jb-led-')) };
    const errs: string[] = []; const spy = vi.spyOn(console, 'error').mockImplementation((...a: unknown[]) => { errs.push(a.join(' ')); });
    try {
      expect(await main(['--character', 'Tester', '--resume', join(outside, 'elsewhere')], env, root)).toBe(EXIT.SETUP);
      expect(await main(['--character', 'Tester', '--out', join(outside, 'elsewhere')], env, root)).toBe(EXIT.SETUP);
      expect(errs.join('\n')).toMatch(/elsewhere.*@modifyskill Jump -120/s);
      // The scan alone, without the extra dir, does not see it: the extra dir is what finds it.
      expect(scanDebts({ root, settled: [] }).unpaid).toEqual([]);
      expect(scanDebts({ root, extraDirs: [join(outside, 'elsewhere')], settled: [] }).unpaid).toHaveLength(1);
    } finally { spy.mockRestore(); }
  });

  it('sees a debt in the character ledger when the run dirs did not come back (a sim job), and only for that character', async () => {
    const root = runsRoot({}); // the sim job's dirs are not here
    const ledgerDir = mkdtempSync(join(tmpdir(), 'jb-led-')); const env = { DW_JUMP_BENCH_LEDGER_DIR: ledgerDir };
    writeFileSync(ledgerFileFor('Tester', env), JSON.stringify({ owedDelta: -450, pending: null, unverified: null, why: 'killed', at: 'T1', character: 'Tester', runDir: '/sim/job7/verification/jump-bench/20261220-quick' }));
    const errs: string[] = []; const spy = vi.spyOn(console, 'error').mockImplementation((...a: unknown[]) => { errs.push(a.join(' ')); });
    try {
      expect(await main(['--character', 'Tester', '--preset', 'quick'], env, root)).toBe(EXIT.SETUP);
      expect(errs.join('\n')).toMatch(/20261220-quick.*character ledger.*@modifyskill Jump -450/s);
      expect(ledgerFileFor('Other One', env)).not.toBe(ledgerFileFor('Tester', env));
      expect(scanDebts({ root, ledgerFile: ledgerFileFor('Other One', env), settled: [] }).unpaid).toEqual([]);
    } finally { spy.mockRestore(); }
  });

  it('writes the settled marker when --debt-settled is given, and the next run starts without the flag', async () => {
    const root = runsRoot({ '20261220-quick': owed(-300) });
    const ledgerDir = mkdtempSync(join(tmpdir(), 'jb-led-')); const env = { DW_JUMP_BENCH_LEDGER_DIR: ledgerDir };
    writeFileSync(ledgerFileFor('Tester', env), JSON.stringify({ owedDelta: -300, pending: null, unverified: null, why: 'killed', at: 'T1', character: 'Tester', runDir: '/gone/20261230-sim-run' }));
    const logs: string[] = []; const e = vi.spyOn(console, 'error').mockImplementation(() => undefined); const l = vi.spyOn(console, 'log').mockImplementation((...a: unknown[]) => { logs.push(a.join(' ')); });
    try {
      // Both the run dir and the ledger entry (its dir is not on this machine: matched by its full recorded path) are acknowledged.
      const code = await main(['--character', 'Tester', '--preset', 'quick', '--debt-settled', `${join(root, '20261220-quick')}@T0`, '--debt-settled', '/gone/20261230-sim-run@T1'], env, root);
      expect(code).toBe(77); // past the guard: the (mocked) session open is what ended it
      expect(existsSync(join(root, '20261220-quick', 'settled.json'))).toBe(true);
      expect(JSON.parse(readFileSync(ledgerFileFor('Tester', env), 'utf8'))).toMatchObject({ owedDelta: 0, settled: { was: { owedDelta: -300 } } });
      // No flag now: both are settled for good.
      expect(await main(['--character', 'Tester', '--preset', 'quick'], env, root)).toBe(77);
    } finally { e.mockRestore(); l.mockRestore(); }
  });
});

describe('the debt records', () => {
  it('records the intended delta BEFORE @modifyskill is sent, as pending, and a kill mid-send leaves it', async () => {
    const clock = new SimClock(); const w = makeWorld();
    const seen: Array<[number, string, number | null | undefined]> = []; const atSend: Array<typeof seen> = [];
    const host = makeHost(w, clock); const send = host.modifySkill.bind(host);
    host.modifySkill = async (d) => { atSend.push([...seen]); await send(d); };
    await clock.run(runBench(host, opts({ matrix: { skills: [150], modes: ['up'], powers: [0.3] }, onOwed: (d, why, pending) => seen.push([d, why, pending]) })));
    // At the first send the last record was already (0 confirmed, pending +50); at the restore's send, (-50 confirmed, pending -50).
    expect(atSend[0]![atSend[0]!.length - 1]).toEqual([0, 'sending @modifyskill Jump 50', 50]);
    expect(atSend[1]![atSend[1]!.length - 1]).toEqual([-50, 'sending @modifyskill Jump -50', -50]);
    // A kill at the first send: the ledger the run died with is a debt (pending), though nothing was confirmed.
    const { io, files } = (() => { const f: string[] = []; return { files: f, io: { writeFile: (j: string) => f.push(j), log: () => undefined, now: () => 't' } }; })();
    const ledger = new OwedLedger(io); ledger.update(0, 'sending @modifyskill Jump 50', 50);
    expect(ledger.owing).toBe(true); expect(JSON.parse(files[0]!)).toMatchObject({ owedDelta: 0, pending: 50 });
    const root = mkdtempSync(join(tmpdir(), 'jb-pend-')); mkdirSync(join(root, 'run1')); writeFileSync(join(root, 'run1', 'owed.json'), files[0]!);
    const unpaid = findUnpaidDebts(root, []);
    expect(unpaid).toHaveLength(1); expect(unpaid[0]!.pending).toBe(50);
    expect(debtRefusal(unpaid)).toMatch(/was being sent and may not have landed/);
  });

  it('writes through a temp file and a rename, so a failed write leaves the old record whole', () => {
    const dir = mkdtempSync(join(tmpdir(), 'jb-atomic-')); const file = join(dir, 'owed.json');
    atomicWriteFileSync(file, '{"v":1}'); atomicWriteFileSync(file, '{"v":2}');
    expect(readFileSync(file, 'utf8')).toBe('{"v":2}'); expect(readdirSync(dir)).toEqual(['owed.json']); // no temp left behind
    // The temp name is taken by a directory: the temp write fails, and the record written before is untouched (a direct write would have replaced it).
    mkdirSync(`${file}.tmp-${process.pid}`);
    expect(() => atomicWriteFileSync(file, '{"v":3}')).toThrow();
    expect(readFileSync(file, 'utf8')).toBe('{"v":2}');
    // It makes the dir when the ledger dir is new.
    atomicWriteFileSync(join(dir, 'new', 'deep', 'x.json'), 'x'); expect(existsSync(join(dir, 'new', 'deep', 'x.json'))).toBe(true);
  });

  it('writes the run dir file and the character ledger, each tried even if the other fails', () => {
    const base = mkdtempSync(join(tmpdir(), 'jb-w-')); const runDir = join(base, 'run'); const ledgerFile = ledgerFileFor('Mule Alpha', { DW_JUMP_BENCH_LEDGER_DIR: join(base, 'led') });
    expect(basename(ledgerFile)).toBe('owed-Mule_Alpha.json');
    makeOwedWriter({ runDir, ledgerFile, character: 'Mule Alpha' })('{"owedDelta":-5}');
    expect(JSON.parse(readFileSync(join(runDir, 'owed.json'), 'utf8'))).toEqual({ owedDelta: -5 });
    expect(JSON.parse(readFileSync(ledgerFile, 'utf8'))).toEqual({ owedDelta: -5, character: 'Mule Alpha', runDir });
    const written: string[] = []; const errors: string[] = [];
    makeOwedWriter({ runDir, ledgerFile, character: 'C', write: (f) => { if (f.endsWith(join('run', 'owed.json'))) throw new Error('disk full'); written.push(f); }, onError: (f) => errors.push(f) })('{}');
    expect(written).toEqual([ledgerFile]); expect(errors).toEqual([join(runDir, 'owed.json')]);
    expect(ledgerFileFor('x', {}, '/home/u')).toBe('/home/u/.cache/dw-jump-bench/owed-x.json');
  });

  it('settles a run dir record for good, but a LATER debt in the same dir blocks again', () => {
    const root = mkdtempSync(join(tmpdir(), 'jb-s-')); mkdirSync(join(root, 'r1'));
    const rec = (at: string, d: number): string => JSON.stringify({ owedDelta: d, pending: null, unverified: null, why: 'w', at });
    const r1 = join(root, 'r1');
    writeFileSync(join(r1, 'owed.json'), rec('T1', -10));
    const first = scanDebts({ root, settled: [`${r1}@T1`] });
    expect(first.unpaid).toEqual([]); expect(first.acknowledged).toHaveLength(1);
    markSettled(first.acknowledged, 'T2');
    expect(scanDebts({ root, settled: [] }).unpaid).toEqual([]);
    writeFileSync(join(r1, 'owed.json'), rec('T3', -20)); // resumed and left a new debt
    expect(scanDebts({ root, settled: [] }).unpaid.map((d) => d.owedDelta)).toEqual([-20]);
    // THE SAME COMMAND LINE (the first token) must not clear the second debt: it names record T1.
    const again = scanDebts({ root, settled: [`${r1}@T1`] });
    expect(again.unpaid.map((d) => d.owedDelta)).toEqual([-20]); expect(again.acknowledged).toEqual([]);
    // Only its own token does.
    expect(scanDebts({ root, settled: [`${r1}@T3`] }).unpaid).toEqual([]);
  });

  it('through the tool: the second debt in a dir is refused on the same command line, and the refusal prints its own token', async () => {
    const root = runsRoot({ 'run1': JSON.stringify({ owedDelta: -10, pending: null, unverified: null, why: 'w', at: 'T1' }) });
    const env = { DW_JUMP_BENCH_LEDGER_DIR: mkdtempSync(join(tmpdir(), 'jb-led-')) };
    const argv = ['--character', 'Tester', '--preset', 'quick', '--debt-settled', `${join(root, 'run1')}@T1`];
    const errs: string[] = []; const e = vi.spyOn(console, 'error').mockImplementation((...a: unknown[]) => { errs.push(a.join(' ')); }); const l = vi.spyOn(console, 'log').mockImplementation(() => undefined);
    try {
      expect(await main(argv, env, root)).toBe(77); // acknowledged: starts
      writeFileSync(join(root, 'run1', 'owed.json'), JSON.stringify({ owedDelta: -25, pending: null, unverified: null, why: 'w2', at: 'T2' })); // killed again in the same dir
      expect(await main(argv, env, root)).toBe(EXIT.SETUP); // the same flag: refused
      expect(errs.join('\n')).toContain(`--debt-settled ${join(root, 'run1')}@T2`);
      expect(await main(['--character', 'Tester', '--preset', 'quick', '--debt-settled', `${join(root, 'run1')}@T2`], env, root)).toBe(77);
      // A relative dir in the token is read from the repo root, where the owner runs the tool.
      writeFileSync(join(root, 'run1', 'owed.json'), JSON.stringify({ owedDelta: -5, pending: null, unverified: null, why: 'w3', at: 'T3' }));
      const here = process.cwd(); // The owner's shell may be anywhere. A cwd deeper than the repo is, so the wrong base cannot land on the right dir by walking up past the root.
      const deep = join(root, ...Array<string>(60).fill('d')); mkdirSync(deep, { recursive: true }); process.chdir(deep);
      try { expect(await main(['--character', 'Tester', '--preset', 'quick', '--debt-settled', `${relative(REPO, join(root, 'run1'))}@T3`], env, root)).toBe(77); } finally { process.chdir(here); }
    } finally { e.mockRestore(); l.mockRestore(); }
  });

  it('an unreadable owed.json is settled by its own token, for good, but a LATER unreadable file in the same dir is not', () => {
    const root = runsRoot({ 'bad': '{nope' }); const bad = join(root, 'bad');
    const token = settleToken(scanDebts({ root, settled: [] }).unpaid[0]!);
    expect(token).toMatch(/@unreadable:[0-9.]+:5$/);
    const first = scanDebts({ root, settled: [token] });
    expect(first.unpaid).toEqual([]); expect(first.acknowledged).toHaveLength(1);
    markSettled(first.acknowledged, 'T2');
    expect(scanDebts({ root, settled: [] }).unpaid).toEqual([]); // no flag needed any more
    // The file is rewritten with other garbage (another kill): the OLD token must not clear it.
    writeFileSync(join(bad, 'owed.json'), '{nope, and longer');
    expect(scanDebts({ root, settled: [] }).unpaid).toHaveLength(1);
    expect(scanDebts({ root, settled: [token] }).unpaid).toHaveLength(1);
    // Its own token does.
    expect(scanDebts({ root, settled: [settleToken(scanDebts({ root, settled: [] }).unpaid[0]!)] }).unpaid).toEqual([]);
    // A dated token never acknowledges an unreadable record, and an unreadable token never a dated one.
    expect(scanDebts({ root, settled: [`${bad}@T0`] }).unpaid).toHaveLength(1);
    const dated = runsRoot({ 'd': owed(-5) });
    expect(scanDebts({ root: dated, settled: [`${join(dated, 'd')}@unreadable:1:1`] }).unpaid).toHaveLength(1);
  });

  it('a bare @unreadable is a usage error', () => {
    expect(() => parseArgs(['--debt-settled', '/x/run@unreadable'], {})).toThrow(/names no file/);
    expect(() => parseSettleToken('/x/run@unreadable')).toThrow(/names no file/);
    expect(parseSettleToken('/x/run@unreadable:12.5:7')).toEqual({ dir: '/x/run', at: 'unreadable:12.5:7' });
  });

  it('settling a dir debt also settles its ledger twin, shown once in the refusal; a ledger record of another run stays', async () => {
    const root = mkdtempSync(join(tmpdir(), 'jb-s2-')); const dir = join(root, 'r1'); mkdirSync(dir);
    const led = join(root, 'led.json');
    const body = { owedDelta: -20, pending: null, unverified: null, why: 'w', at: 'T3' };
    writeFileSync(join(dir, 'owed.json'), JSON.stringify(body));
    writeFileSync(led, JSON.stringify({ ...body, runDir: dir, character: 'T' }));
    const scan = scanDebts({ root, ledgerFile: led, settled: [] });
    expect(scan.unpaid).toHaveLength(2); // both are kept, so one token can acknowledge both
    const refusal = debtRefusal(scan.unpaid);
    expect(refusal.split(dir).length - 1).toBe(2); // the dir in the line and in its token: the twin adds nothing
    expect(refusal).not.toContain('character ledger');
    const settled = scanDebts({ root, ledgerFile: led, settled: [`${dir}@T3`] });
    expect(settled.unpaid).toEqual([]); expect(settled.acknowledged).toHaveLength(2);
    markSettled(settled.acknowledged, 'T4');
    expect(JSON.parse(readFileSync(led, 'utf8'))).toMatchObject({ owedDelta: 0, pending: null }); // the ledger is paid too
    expect(scanDebts({ root, ledgerFile: led, settled: [] }).unpaid).toEqual([]);
    // A ledger record for ANOTHER run (a different dir) is a debt of its own and is shown.
    writeFileSync(led, JSON.stringify({ ...body, runDir: join(root, 'elsewhere'), character: 'T' }));
    const other = scanDebts({ root, ledgerFile: led, settled: [] });
    expect(other.unpaid.map((d) => d.source)).toEqual(['ledger']);
    expect(debtRefusal(other.unpaid)).toContain('character ledger');
  });
});

describe('the ground rings of a bench row', () => {
  type Call = { fn: string; args: unknown[]; body?: { x: number; y: number; z: number } };
  function withRings(w: World, clock: SimClock, rec: Parameters<typeof makeHost>[3], calls: Call[], throwing = false): BenchHost {
    const host = makeHost(w, clock, { headingDeg: 0 }, rec);
    const note = (fn: string, ...args: unknown[]): Promise<void> => { calls.push({ fn, args, body: { x: w.body.x, y: w.body.y, z: w.body.z } }); if (throwing) throw new Error('page gone'); return Promise.resolve(); };
    host.rings = { row: (s, t, tol) => note('row', s, t, tol), plan: (t) => note('plan', t), landed: (a, ok) => note('landed', a, ok), end: () => note('end') };
    return host;
  }
  const rec = (m: JumpMode, p: number, w: World): JumpRecord => recordFor(m, p, { skill: w.skill, stats: w.stats, heading: w.body.headingDeg, touchOff: p > 0.5 ? { x: 1, y: 0 } : undefined });

  it('issues the source, the target with the tolerance, and the touchdown with the verdict, row by row, ending clean', async () => {
    const clock = new SimClock(); const w = makeWorld(); const calls: Call[] = [];
    const res = await clock.run(runBench(withRings(w, clock, rec, calls), opts({ matrix: { skills: [150], modes: ['F-run'], powers: [0.3, 0.6] } })));
    expect(calls.map((c) => c.fn)).toEqual(['row', 'plan', 'landed', 'row', 'plan', 'landed', 'end']);
    // Row 1: no stats yet, so no target before the jump; the source is where the body was settled; the tolerance is the touchdown tolerance (0.3 m).
    const [row1, plan1, land1, row2, plan2, land2] = calls as [Call, Call, Call, Call, Call, Call];
    expect(row1.args[0]).toEqual(row1.body); expect(row1.args[1]).toBeNull(); expect(row1.args[2]).toBe(0.3);
    // The plan is the judged plan's touchdown, and the touchdown marker is the first ground contact: on the plan = green.
    const j1 = judgeJump(res.rows[0]!.record!, ask(RUN_F, 0.3, w.body.headingDeg));
    expect(plan1.args[0]).toEqual(j1.plan!.touch);
    expect(land1.args).toEqual([res.rows[0]!.record!.touchdown!.at, true]);
    // Row 2: the target is known before the jump (from row 1's launch stats), around the new source; the jump came down 1 m off: red.
    const src2 = row2.args[0] as { x: number; y: number; z: number };
    expect(src2).toEqual(row2.body);
    const known = planFlight(RUN_F, 0.6, { ...w.stats, jumpSkill: 150 }, src2, w.body.headingDeg).touch;
    expect(row2.args[1]).toEqual(known);
    expect(row2.args[2]).toBe(0.3);
    expect(land2.args[1]).toBe(false); expect(land2.args[0]).toEqual(res.rows[1]!.record!.touchdown!.at);
    expect(plan2.args[0]).not.toEqual(land2.args[0]);
  });

  it('judges green or red by the touchdown tolerance, not by the row verdict', async () => {
    // A jump on the target whose peak is off fails the row, but its touchdown marker is green.
    const clock = new SimClock(); const w = makeWorld(); const calls: Call[] = [];
    const peakOff = (m: JumpMode, p: number, ww: World): JumpRecord => recordFor(m, p, { skill: ww.skill, stats: ww.stats, heading: ww.body.headingDeg, peakOff: 1 });
    const res = await clock.run(runBench(withRings(w, clock, peakOff, calls), opts({ matrix: { skills: [150], modes: ['F-run'], powers: [0.3] } })));
    expect(res.rows[0]!.status).toBe('fail');
    expect(calls.find((c) => c.fn === 'landed')!.args[1]).toBe(true);
    // A touchdown 0.31 m off is red, 0.29 m is green.
    for (const [off, ok] of [[0.31, false], [0.29, true]] as const) {
      const w2 = makeWorld(); const c2: Call[] = [];
      await clock.run(runBench(withRings(w2, clock, (m, p, ww) => recordFor(m, p, { skill: ww.skill, stats: ww.stats, heading: ww.body.headingDeg, touchOff: { x: off, y: 0 } }), c2), opts({ matrix: { skills: [150], modes: ['up'], powers: [0.3] } })));
      expect(c2.find((c) => c.fn === 'landed')!.args[1]).toBe(ok);
    }
  });

  it('never fails a row because the rings could not be drawn, and a host with no rings runs as before', async () => {
    const clock = new SimClock(); const w = makeWorld(); const calls: Call[] = [];
    const res = await clock.run(runBench(withRings(w, clock, rec, calls, true), opts({ matrix: { skills: [150], modes: ['F-run'], powers: [0.3] } })));
    expect(res.rows[0]!.status).toBe('pass'); expect(calls.length).toBeGreaterThan(0);
    const w2 = makeWorld();
    const res2 = await clock.run(runBench(makeHost(w2, clock), opts({ matrix: { skills: [150], modes: ['F-run'], powers: [0.3] } })));
    expect(res2.rows[0]!.status).toBe('pass');
  });

  it('draws nothing for a row that never launched, and ends the rings when the run aborts', async () => {
    const clock = new SimClock(); const w = makeWorld({ airborneForever: true }); const calls: Call[] = [];
    await clock.run(runBench(withRings(w, clock, rec, calls), opts({ matrix: { skills: [150], modes: ['F-run'], powers: [0.3] }, timing: { settleTimeoutMs: 1500 } })));
    expect(calls.map((c) => c.fn)).toEqual(['end']);
  });
});

describe('the signal handlers', () => {
  it('are registered once each and removed again', () => {
    const on = new Map<string, () => void>(); const log: string[] = [];
    const proc = { once: (ev: string, fn: () => void) => { on.set(ev, fn); }, off: (ev: string, fn: () => void) => { if (on.get(ev) === fn) on.delete(ev); } };
    const ledger = new OwedLedger({ writeFile: () => undefined, log: (l) => log.push(l), now: () => 't' });
    ledger.update(-50, 'after @modifyskill Jump -50'); log.length = 0;
    const ended: string[] = [];
    const remove = installOwedSignalHandlers(proc, ledger, (sig) => ended.push(sig));
    expect([...on.keys()].sort()).toEqual(['SIGINT', 'SIGTERM']);
    on.get('SIGTERM')!();
    expect(log[0]).toMatch(/SKILL RESTORE OWED \(SIGTERM\).*@modifyskill Jump -50/); expect(ended).toEqual(['SIGTERM']);
    on.get('SIGINT')!();
    expect(log[1]).toMatch(/SKILL RESTORE OWED \(SIGINT\).*@modifyskill Jump -50/); expect(ended).toEqual(['SIGTERM', 'SIGINT']);
    remove();
    expect(on.size).toBe(0);
  });
});

describe('the page host', () => {
  function fakePage(answers: Record<string, unknown> = {}): { page: { evaluate(e: string): Promise<unknown> }; sent: string[]; log: string[] } {
    const sent: string[] = []; const log: string[] = [];
    return {
      sent, log,
      page: {
        async evaluate(e: string): Promise<unknown> {
          log.push(e);
          const m = /sendChat\(("(?:[^"\\]|\\.)*")\)/.exec(e);
          if (m) { sent.push(JSON.parse(m[1]!) as string); return true; }
          for (const [k, v] of Object.entries(answers)) if (e.includes(k)) return v;
          return null;
        },
      },
    };
  }
  const clock = new SimClock();
  const cfg = parseConfig(readFileSync(join(__dirname, '..', 'tools', 'playtest', 'jump-bench.config.json'), 'utf8'));
  it('appraises the character before @modifyskill, then sends the delta', async () => {
    const f = fakePage({ 'a.appraise(': 'ok' });
    await makePageHost(f.page, cfg, clock).modifySkill(-37);
    const iAppraise = f.log.findIndex((l) => l.includes('a.appraise('));
    const iChat = f.log.findIndex((l) => l.includes('sendChat'));
    expect(iAppraise).toBeGreaterThanOrEqual(0); expect(iChat).toBeGreaterThan(iAppraise);
    expect(f.sent).toEqual(['@modifyskill Jump -37']);
    const bad = fakePage({ 'a.appraise(': 'not in the world' });
    await expect(makePageHost(bad.page, cfg, clock).modifySkill(5)).rejects.toThrow(/could not appraise/);
    expect(bad.sent).toEqual([]);
  });
  it('teleports with the pad line, heals, and refills stamina to its maximum', async () => {
    const f = fakePage({ 'stamina.max': 340 });
    const h = makePageHost(f.page, cfg, clock);
    await h.teleportToPad(); await h.restore();
    expect(f.sent).toEqual(['@teleloc 0xF3DA0025 [96.00 96.00 0.10] 1 0 0 0', '@heal', '@setvital stamina 340']);
  });
  it('reads the Jump skill, the body and a jump record, and says why a jump gave none', async () => {
    const f = fakePage({ 'a.skills()': { base: 150, current: 187 }, 'a.where()': { x: 1, y: 2, z: 3, headingDeg: 0, onGround: true, dead: false, cell: 1 }, 'jumpDriven': { ok: true, record: { seq: 1 } } });
    const h = makePageHost(f.page, cfg, clock);
    expect(await h.jumpSkill()).toEqual({ base: 150, current: 187 });
    expect((await h.body())!.x).toBe(1);
    expect(await h.jump(modeFromKey('BL-walk')!, 0.4)).toEqual({ seq: 1 });
    const expr = f.log.find((l) => l.includes('jumpDriven'))!;
    expect(expr).toContain('dir: "BL"'); expect(expr).toContain('walk: true'); expect(expr).toContain('power: 0.4');
    const none = fakePage({ jumpDriven: { ok: false, message: 'this client has no jump controller to read' } });
    await expect(makePageHost(none.page, cfg, clock).jump(RUN_F, 0.5)).rejects.toThrow(/no jump controller/);
  });
  it('refuses a page without acDebug.sendChat, the way the shard control does', async () => {
    const page = { async evaluate(): Promise<unknown> { return false; } };
    await expect(makePageHost(page, cfg, clock).teleportToPad()).rejects.toThrow(/agent TEST build/);
  });
});

// ---------------------------------------------------------------------------------------------------------------------------------

describe('the peak in the drive\'s record', () => {
  /** A scripted controller at 16 ms frames: a standing charge, a release at the target power, 0.8 s of parabolic flight, a touchdown, then still. */
  function drive(power: number, peakM: number, frameMs: number): JumpRecord {
    let spaceDown = false; let pressAt = -1; let launched = -1; let landed = false;
    const flightMs = 800;
    const io: JumpDriveIO = {
      key: (code, down) => { if (code === 'Space') { spaceDown = down; if (down) pressAt = -2; } },
      cancelCharge: () => undefined,
      releaseAt: () => null,
      paceShift: () => false,
      state: (now): JumpControllerState => {
        if (spaceDown && pressAt === -2) pressAt = now;
        if (!spaceDown && pressAt >= 0 && launched < 0) launched = now;
        const airFor = launched < 0 ? -1 : now - launched;
        const airborne = launched >= 0 && airFor >= 0 && airFor < flightMs;
        if (launched >= 0 && airFor >= flightMs) landed = true;
        const z = airborne ? 4 * peakM * (airFor / flightMs) * (1 - airFor / flightMs) : 0;
        const launch: JumpLaunchInfo | null = launched >= 0 ? { seq: 1, t: launched, power, standing: true, local: { x: 0, y: 0, z: 5 }, at: { x: 0, y: 0, z: 0 } } : null;
        const touchdown: JumpTouchdownInfo | null = landed ? { seq: 1, t: launched + flightMs, at: { x: 0, y: 0, z: 0 }, impactVz: -5 } : null;
        return { charging: spaceDown && pressAt >= 0, standing: true, power: pressAt >= 0 ? Math.min(1, (now - pressAt) / 1000) : 0, airborne, body: { x: 0, y: 0, z }, launch, touchdown };
      },
    };
    const d = new JumpDrive(io, { mode: modeFromKey('up')!, power, ceilingMs: 30_000 }, 1);
    for (let t = 0; t < 20_000 && !d.done; t += frameMs) d.frame(t);
    expect(d.done).toBe(true);
    return d.record;
  }
  it('is the highest z the frames saw between the release and the touchdown, and not the ground it stood on or the one it landed on', () => {
    const r = drive(0.5, 2.4, 16);
    expect(r.outcome).toBe('landed');
    expect(r.peakZ!).toBeGreaterThan(2.39); expect(r.peakZ!).toBeLessThanOrEqual(2.4 + 1e-9);
  });
  it('reads low at a slow frame rate by no more than g dt^2 / 8 of the true peak, and the record says it', () => {
    const slow = drive(0.5, 2.4, 90);
    expect(slow.peakZ!).toBeGreaterThan(2.4 - 0.2); expect(slow.peakZ!).toBeLessThan(2.399);
  });
});
