/**
 * The Node side of tools/probe-doorway-cull-ab.ts (tools/lib/doorway-cull-ab-session.ts): the page URL that lets the town scenario's pins hold, the readable pin
 * failures, the per-switch log summary, the capture length and the output path. Live 2026-12-05 the first run of AB=casters failed at the town pose with
 * `scenario town-40fps not pinned: landscapeDrawDistance, degmul, renderAdapt` (the session was opened without the scenario's URL switches), and at noon A and B
 * culled the same count while their draw calls differed.
 */
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
/** The far shadow cascade's redraw cadence (renders), as tools/lib/doorway-cull-ab-session.ts keeps it. */
const SH_FAR_EVERY = 4;
import {
  CASTER_RENDERS_BEFORE_GRAB, failedPinLines, noiseLine, pinnedSessionUrl, pixelWhy, probeOutFile, shadowHalfExercised, summarizeAbLog, judgeDefaultsSnapshot, summarizeDefaultsLog, summarizeFloodLog, summarizeShadowHalf, type AbLogEntry, type DefaultsSnapshot,
} from '../tools/lib/doorway-cull-ab-session.ts';
import { judgePins, loadScenario, type PinState } from '../tools/lib/perf-scenario.ts';

const ENV = { AC_BASE: 'http://localhost:3000/', AC_BRIDGE: 'ws://localhost:9090', AC_ACCOUNT: 'probeacct' } as NodeJS.ProcessEnv;

/** A page state that reads nothing but the URL (every other pin reads as unreadable, which fails those pins; only degmul and renderAdapt are examined). */
function stateFor(url: string): PinState {
  const q = new URL(url).searchParams;
  return {
    preset: null, chosenEffects: null, degrade: null, ldd: null, tex: null, detail: null, highResMounted: null,
    degMulPinned: q.get('degmul') === null ? null : Number(q.get('degmul')), urlRenderAdapt: q.get('renderAdapt'), urlDegmul: q.get('degmul'),
    tod: null, group: null, sky: null, boom: null, yaw: null, pitch: null, viewPitch: null, position: null, errors: [],
  };
}

describe('pinnedSessionUrl: the town scenario can only pin degmul and renderAdapt when the page was opened with them', () => {
  const town = loadScenario('town-40fps');

  it('carries the scenario\'s two URL switches, in the form judgePins reads back', () => {
    const url = pinnedSessionUrl(town, ENV, []);
    const q = new URL(url).searchParams;
    expect(q.get('degmul')).toBe(String(town.pins.degmul));
    expect(q.get('renderAdapt')).toBe(String(town.pins.renderAdapt));
    expect(q.get('account')).toBe('probeacct'); // the session's own login is untouched
    const checks = judgePins(town, stateFor(url)).checks;
    expect(checks.find((c) => c.pin === 'degmul')?.ok).toBe(true);
    expect(checks.find((c) => c.pin === 'renderAdapt')?.ok).toBe(true);
  });

  it('a URL without the switches fails exactly those two pins (what the live run saw)', () => {
    const checks = judgePins(town, stateFor('http://localhost:3000/?ace&account=probeacct')).checks;
    expect(checks.filter((c) => !c.ok).map((c) => c.pin).filter((p) => p === 'degmul' || p === 'renderAdapt').sort()).toEqual(['degmul', 'renderAdapt']);
  });

  it('keeps a --param the operator passed and the diagnostics switch', () => {
    const q = new URL(pinnedSessionUrl(town, ENV, ['--param', 'foo=1'])).searchParams;
    expect(q.get('foo')).toBe('1');
    expect(q.get('diag')).toBe('1');
    expect(q.get('degmul')).toBe(String(town.pins.degmul));
  });

  it('opens a debug=1 page without being asked (the probes read window.__ac and acDebug), and an operator\'s own debug= value is the one in the URL', () => {
    expect(new URL(pinnedSessionUrl(town, ENV, [])).searchParams.get('debug')).toBe('1');
    // This pins the URL only: the page enables the debug tools on the PRESENCE of `debug` (debugToolsEnabled uses URLSearchParams.has), so debug=0 still turns them on.
    expect(new URL(pinnedSessionUrl(town, ENV, ['--param', 'debug=0'])).searchParams.getAll('debug')).toEqual(['0']);
  });
});

describe('failedPinLines: every failing pin with what was wanted and what the page held', () => {
  it('lists failing checks only, with want, got and the reason', () => {
    const lines = failedPinLines({
      held: false, state: {} as PinState,
      checks: [
        { pin: 'preset', want: 'high', got: 'high', ok: true },
        { pin: 'landscapeDrawDistance', want: 15, got: 12, ok: false },
        { pin: 'renderAdapt', want: '0', got: null, ok: false },
        { pin: 'cameraDistance', want: 9, got: 7, ok: false, reason: 'far-limit' },
      ],
    });
    expect(lines).toEqual([
      'pin landscapeDrawDistance: want 15 got 12',
      'pin renderAdapt: want "0" got null',
      'pin cameraDistance: want 9 got 7 (far-limit)',
    ]);
  });
  it('is empty for a held report', () => {
    expect(failedPinLines({ held: true, state: {} as PinState, checks: [{ pin: 'preset', want: 'high', got: 'high', ok: true }] })).toEqual([]);
  });
});

describe('summarizeAbLog: what the toggle changed, and whether the run was fit to say', () => {
  const e = (on: boolean, casters: number, extra: Partial<AbLogEntry> = {}): AbLogEntry => ({ on, culled: 400 + casters, casters, shadowsLive: true, active: 'high', shadowsEffect: true, gate: true, ...extra });

  it('takes the largest count per side and reports no problem for a clean run', () => {
    const s = summarizeAbLog([e(false, 0), e(true, 330), e(false, 0), e(true, 334)], 'high');
    expect(s.casterCulled).toEqual({ a: 0, b: 334 });
    expect(s.culledTotal).toEqual({ a: 400, b: 734 });
    expect(s.problems).toEqual([]);
    expect(s.gateOff).toBe(0);
    expect(s.switches).toBe(4);
  });

  it('flags switches answered with the shadow effect off (the old rule culls casters then: the toggle is a no-op)', () => {
    const s = summarizeAbLog([e(false, 334, { shadowsLive: false, shadowsEffect: false }), e(true, 334)], 'high');
    expect(s.problems.length).toBe(1);
    expect(s.problems[0]).toMatch(/shadow effect was off at 1 of 2 switches/);
  });

  it('flags a preset other than the row\'s (a frame-time shed)', () => {
    const s = summarizeAbLog([e(false, 0, { active: 'medium' }), e(true, 334)], 'high');
    expect(s.problems.join('|')).toMatch(/active preset was medium \(not high\) at 1 of 2 switches/);
  });

  it('counts switches answered while the shadow pass gate was off, without calling that a problem', () => {
    const s = summarizeAbLog([e(false, 0, { gate: false }), e(true, 334, { gate: false })], 'high');
    expect(s.gateOff).toBe(2);
    expect(s.problems).toEqual([]);
  });

  it('an entry from a page that answers no state fields raises nothing', () => {
    const s = summarizeAbLog([{ on: false, culled: 80 }, { on: true, culled: 414 }], 'high');
    expect(s.problems).toEqual([]);
    expect(s.casterCulled).toEqual({ a: 0, b: 0 });
    expect(s.culledTotal).toEqual({ a: 80, b: 414 });
  });
});

describe('summarizeFloodLog: AB=flood, whether the toggle changed anything and the run was fit to say', () => {
  const f = (on: boolean, floodCulled: number, extra: Partial<AbLogEntry> = {}): AbLogEntry => ({ on, culled: 100 + floodCulled, floodCulled, floodGates: on ? 6 : 0, floodFallbackGates: 0, floodRooms: on ? 9 : 0, active: 'high', ...extra });

  it('takes the largest count per side; a clean town run has the flood hide something on B and nothing on A', () => {
    const s = summarizeFloodLog([f(false, 0), f(true, 41), f(false, 0), f(true, 43)], 'high', true);
    expect(s.culled).toEqual({ a: 100, b: 143 });
    expect(s.floodCulled).toEqual({ a: 0, b: 43 });
    expect(s.floodGates).toBe(6);
    expect(s.problems).toEqual([]);
    expect(s.switches).toBe(4);
  });

  it('a toggle that hid nothing on B fails a pose that must cull (diff 0 would prove nothing), and passes one that need not', () => {
    expect(summarizeFloodLog([f(false, 0), f(true, 0)], 'high', true).problems.join('|')).toMatch(/hid nothing on side B/);
    expect(summarizeFloodLog([f(false, 0), f(true, 0)], 'high', false).problems).toEqual([]);
  });

  it('the flood leaking onto side A is a problem, and so is a run with no switch or another preset', () => {
    expect(summarizeFloodLog([f(false, 3), f(true, 41)], 'high', true).problems.join('|')).toMatch(/hid 3 meshes on side A/);
    expect(summarizeFloodLog([], 'high', true).problems.join('|')).toMatch(/no switch was logged/);
    expect(summarizeFloodLog([f(false, 0, { active: 'medium' }), f(true, 41)], 'high', true).problems.join('|')).toMatch(/active preset was medium \(not high\)/);
  });
});

describe('noiseLine', () => {
  it('shows the diff, the same-mode repeat and what is left of the diff', () => {
    expect(noiseLine({ yaw: 180, diff: 2, sameModeRepeatDiff: 2 })).toBe('yaw 180: diff 2, same-mode repeat 2, diff minus repeat 0');
    expect(noiseLine({ yaw: 210, diff: 5, sameModeRepeatDiff: 2 })).toBe('yaw 210: diff 5, same-mode repeat 2, diff minus repeat 3');
    expect(noiseLine({ yaw: 150, diff: 0, sameModeRepeatDiff: 3 })).toBe('yaw 150: diff 0, same-mode repeat 3, diff minus repeat 0');
  });
});

describe('pixelWhy: the A-vs-B diff always fails a row; the same-mode repeat fails it only where it is judged', () => {
  const px = (yaw: number, diff: number, rep: number) => ({ yaw, diff, maxD: diff ? 1 : 0, sameModeRepeatDiff: rep });
  it('AB=casters (repeat not judged): a repeat alone passes, a diff fails, a diff equal to its repeat still fails', () => {
    expect(pixelWhy([px(150, 0, 1)], false)).toEqual([]); // the live noon yaw 150 case
    expect(pixelWhy([px(150, 2, 0)], false)).toEqual(['yaw 150: diff 2 (maxD 1)']);
    expect(pixelWhy([px(180, 2, 2)], false)).toEqual(['yaw 180: diff 2 (maxD 1)']);
  });
  it('AB=cull (repeat judged): its contract is unchanged, diff 0 and repeat 0', () => {
    expect(pixelWhy([px(150, 0, 1)], true)).toEqual(['yaw 150: sameModeRepeatDiff 1 (scene not still)']);
    expect(pixelWhy([px(180, 2, 2)], true)).toEqual(['yaw 180: diff 2 (maxD 1)', 'yaw 180: sameModeRepeatDiff 2 (scene not still)']);
    expect(pixelWhy([px(150, 0, 0)], true)).toEqual([]);
  });
});

describe('shadowHalfExercised and summarizeShadowHalf: a run that never drew the shadow pass from the revealed casters proves nothing about it', () => {
  const e = (gate: boolean | null): AbLogEntry => ({ on: true, culled: 1, casters: 3, shadowsLive: true, active: 'high', shadowsEffect: true, gate });
  const sum = (log: AbLogEntry[]) => summarizeAbLog(log, 'high');
  it('true only when every switch had the gate on and B hid casters', () => {
    const on = [{ ...e(true), on: false, casters: 0 }, e(true)];
    expect(shadowHalfExercised(sum(on), on)).toBe(true);
    const mixed = [{ ...e(true), on: false, casters: 0 }, e(false)];
    expect(shadowHalfExercised(sum(mixed), mixed)).toBe(false); // gate off at one switch
    const unknown = [{ ...e(null), on: false, casters: 0 }, e(null)];
    expect(shadowHalfExercised(sum(unknown), unknown)).toBe(false); // the page does not report the gate
    const none = [{ ...e(true), on: false, casters: 0 }, { ...e(true), casters: 0 }];
    expect(shadowHalfExercised(sum(none), none)).toBe(false); // B hid no caster: nothing for the pass to reveal
    expect(shadowHalfExercised(sum([]), [])).toBe(false);
  });
  const row = (pose: string, time: number | null, x?: boolean) => ({ preset: 'high', pose, time, ...(x === undefined ? {} : { shadowHalfExercised: x }) });
  it('the run is ok when any row exercised it, and says which', () => {
    const s = summarizeShadowHalf([row('outdoor', 0.5, true), row('outdoor', 0.9533, false), row('town', 0.9533, false)]);
    expect(s).toMatchObject({ exercised: 1, total: 3, ok: true });
    expect(s.line).toBe('shadow half exercised in 1 of 3 rows (high outdoor 0.5)');
  });
  it('the run fails when no row did, and rows that never ran are not counted', () => {
    const s = summarizeShadowHalf([row('outdoor', 0.5, false), row('town', null)]);
    expect(s).toMatchObject({ exercised: 0, total: 1, ok: false });
    expect(s.line).toMatch(/0 of 1 rows: NO row did/);
    expect(summarizeShadowHalf([]).ok).toBe(false);
  });
});

describe('a capture is a whole number of far-cascade periods', () => {
  it('rendersBeforeGrab plus the capture\'s own render is a multiple of SH_FAR_EVERY, so the far map of every capture has the same age', () => {
    expect((CASTER_RENDERS_BEFORE_GRAB + 1) % SH_FAR_EVERY).toBe(0);
    expect(CASTER_RENDERS_BEFORE_GRAB + 1).toBeGreaterThanOrEqual(SH_FAR_EVERY); // and at least one far render lands in each capture
  });
});

describe('probeOutFile: the probe writes outside the repo unless told otherwise', () => {
  const o = { stamp: '2026-12-05T01-27-58-314Z', tag: 'casters-2', home: '/home/u' };
  const name = 'doorway-cull-ab-2026-12-05T01-27-58-314Z-casters-2.json';
  it('defaults to ~/perf-lab/probes/', () => {
    expect(probeOutFile({ ...o, argv: [], env: {} })).toBe(join('/home/u', 'perf-lab', 'probes', name));
  });
  it('--out <dir> puts the named file in that directory; --out <x.json> is the file', () => {
    expect(probeOutFile({ ...o, argv: ['--out', '/tmp/p'], env: {} })).toBe(join('/tmp/p', name));
    expect(probeOutFile({ ...o, argv: ['--out', '/tmp/p/run.json'], env: {} })).toBe('/tmp/p/run.json');
  });
  it('PROBE_OUT is the same override; --out wins over it', () => {
    expect(probeOutFile({ ...o, argv: [], env: { PROBE_OUT: '/tmp/q' } })).toBe(join('/tmp/q', name));
    expect(probeOutFile({ ...o, argv: ['--out', '/tmp/p'], env: { PROBE_OUT: '/tmp/q' } })).toBe(join('/tmp/p', name));
  });
  it('--out with no value is refused, not silently defaulted', () => {
    expect(() => probeOutFile({ ...o, argv: ['--out'], env: {} })).toThrow(/--out needs/);
    expect(() => probeOutFile({ ...o, argv: ['--out', '--attach'], env: {} })).toThrow(/--out needs/);
  });
  it('never lands under the repo\'s verification/perf by default', () => {
    expect(probeOutFile({ ...o, argv: [], env: {} })).not.toContain('verification');
  });
});

describe('AB=defaults: the switch log must show B as the shipped defaults and A as all three off', () => {
  const R = (on: boolean, override: boolean | null, dry = false) => ({ on, override, dry });
  const B = { on: true, culled: 5, rules: { flood: R(true, null), close: R(true, null), query: R(true, null) } } as AbLogEntry;
  const A = { on: false, culled: 0, rules: { flood: R(false, false), close: R(false, false), query: R(true, true, true) } } as AbLogEntry;
  it('a clean log (defaults on B, all off on A, rule 2 dry) has no problems', () => {
    expect(summarizeDefaultsLog([B, A, B, A])).toEqual([]);
  });
  it('a B side with an override left on a rule, a rule off, or a dry rule is reported (the A/B would compare the page with itself)', () => {
    expect(summarizeDefaultsLog([{ ...B, rules: { ...B.rules!, flood: R(true, true) } }, A]).join(' ')).toMatch(/1 side-B switches were not the page defaults/);
    expect(summarizeDefaultsLog([{ ...B, rules: { ...B.rules!, close: R(false, null) } }, A]).join(' ')).toMatch(/side-B switches/);
    expect(summarizeDefaultsLog([{ ...B, rules: { ...B.rules!, query: R(true, null, true) } }, A]).join(' ')).toMatch(/side-B switches/);
  });
  it('an A side with the flood or rule 1 still on, or rule 2 neither overridden nor dry, is reported', () => {
    expect(summarizeDefaultsLog([B, { ...A, rules: { ...A.rules!, flood: R(true, null) } }]).join(' ')).toMatch(/side-A switches were not all three off/);
    expect(summarizeDefaultsLog([B, { ...A, rules: { ...A.rules!, close: R(true, false) } }]).join(' ')).toMatch(/side-A/);
    expect(summarizeDefaultsLog([B, { ...A, rules: { ...A.rules!, query: R(true, null) } }]).join(' ')).toMatch(/side-A/);
  });
  it('a log with no rules state (an older page, or the wrong mode) is a problem, not a pass', () => {
    expect(summarizeDefaultsLog([])).toHaveLength(1);
    expect(summarizeDefaultsLog([{ on: true, culled: 1 }])).toHaveLength(1);
  });
});

describe('the live defaults check judges a page opened with no switches', () => {
  const on = { on: true, override: null, dry: false };
  const snap = (over: Partial<DefaultsSnapshot> = {}): DefaultsSnapshot => ({
    search: '?degmul=1&renderAdapt=0&debug=1', flood: on, close: on, query: on,
    stats: { floodCulled: 30, culled: 60, deadGatesActual: 3, doorBlockedGates: 2, queryHiddenGates: 1 },
    queries: { watchdog: false, issued: 40, results: 38, suspendedDraws: 0, skippedForeign: 0 }, indoorView: false, ...over,
  });
  it('a town page with all three on, the flood hiding and the queries answering passes; a dungeon needs only the three on', () => {
    expect(judgeDefaultsSnapshot(snap(), true)).toEqual([]);
    expect(judgeDefaultsSnapshot(snap({ stats: { floodCulled: 0, culled: 0, deadGatesActual: 0, doorBlockedGates: 0, queryHiddenGates: 0 }, queries: null, indoorView: true }), false)).toEqual([]);
  });
  it('a rule that reports off, carries an override or is dry fails by name', () => {
    expect(judgeDefaultsSnapshot(snap({ flood: { on: false, override: null, dry: false } }), true).join(' ')).toMatch(/flood reports off/);
    expect(judgeDefaultsSnapshot(snap({ close: { on: true, override: true, dry: false } }), true).join(' ')).toMatch(/rule 1 \(doorclose\) has an override/);
    expect(judgeDefaultsSnapshot(snap({ query: { on: true, override: null, dry: true } }), true).join(' ')).toMatch(/rule 2 \(doorwayquery\) is in dry mode/);
  });
  it('a URL that carries a doorway switch is not the defaults, and a town page where nothing happens fails', () => {
    expect(judgeDefaultsSnapshot(snap({ search: '?doorclose=1' }), true).join(' ')).toMatch(/carries a doorway switch/);
    expect(judgeDefaultsSnapshot(snap({ search: '?x=1&doorwayquery=0' }), true).join(' ')).toMatch(/carries a doorway switch/);
    expect(judgeDefaultsSnapshot(snap({ search: '?doorwayplanes=1' }), true).join(' ')).toMatch(/carries a doorway switch/);
    expect(judgeDefaultsSnapshot(snap({ search: '?x=1&doorwayplanesdry=1' }), true).join(' ')).toMatch(/carries a doorway switch/);
    expect(judgeDefaultsSnapshot(snap({ search: '?backdropclip=0' }), true).join(' ')).toMatch(/carries a doorway switch/);
    expect(judgeDefaultsSnapshot(snap({ search: '?x=1&backdropclipdry=1' }), true).join(' ')).toMatch(/carries a doorway switch/);
    expect(judgeDefaultsSnapshot(snap({ stats: { floodCulled: 0, culled: 0, deadGatesActual: 0, doorBlockedGates: 0, queryHiddenGates: 0 } }), true).join(' ')).toMatch(/flood hid nothing/);
    expect(judgeDefaultsSnapshot(snap({ queries: { watchdog: true, issued: 0, results: 0, suspendedDraws: 0, skippedForeign: 0 } }), true).join(' ')).toMatch(/watchdog latched.*issued no query.*read no query answer/);
    expect(judgeDefaultsSnapshot(snap({ queries: null }), true).join(' ')).toMatch(/no query manager/);
    expect(judgeDefaultsSnapshot(snap({ indoorView: true }), true).join(' ')).toMatch(/indoor view is up/);
  });
});
