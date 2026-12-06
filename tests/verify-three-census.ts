/**
 * tools/three-overhead-census.ts and tools/lib/three-counters-summary.ts: the probe's arguments, its page task, its exit codes and file, and the
 * summary math.
 *
 * The frame records fed to the math are produced by the real runtime hooks (tests/_harness/threeCountersRuntime.ts), never typed by hand, and the page
 * task is evaluated as the very source string the game page gets, against a fake window.
 */
import { describe, expect, it } from 'vitest';
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { loadRuntime } from './_harness/threeCountersRuntime.ts';
import { PER_DRAW, SCALARS, formatSummary, summarize, type CounterFrame } from '../tools/lib/three-counters-summary.ts';
import {
  DEFAULT_FRAMES, DEFAULT_OUT_DIR, EXIT_REFUSED, EXIT_USAGE, MAX_FRAMES, parseArgs, runCensus, threeCensusTask, utcStamp,
  type CensusDeps,
} from '../tools/three-overhead-census.ts';
import type { PerfScenario } from '../tools/lib/perf-scenario.ts';

// ---- frames from the real runtime

type Hooks = ReturnType<typeof loadRuntime>['rt'];
const o = (x: Record<string, unknown> = {}): never => x as never;
const m = (id: number, x: Record<string, unknown> = {}): never => ({ id, transparent: false, ...x }) as never;

/** Two frames and an idle one, scripted through the hooks; every expected number below is counted from this script. */
function scriptedFrames(): CounterFrame[] {
  const f = loadRuntime();
  const rt: Hooks = f.rt;
  // Frame 1: 4 draws (3 main over materials 1,1,2 and 1 shadow), 4 setProgram of which 1 needs a program change (version), 2 program refreshes.
  rt.__tcRender();
  rt.__tcDraw(o({}), null as never, o(), m(1));
  rt.__tcDraw(o({}), null as never, o(), m(1));
  rt.__tcDraw(o({}), null as never, o(), m(2));
  rt.__tcDraw(null as never, null as never, o(), m(3));
  rt.__tcWhy(true as never, o() as never, o() as never, o() as never, o() as never, 0 as never, null as never, null as never, false as never, false as never, false as never, false as never, false as never, 0 as never, 0 as never, { numPlanes: 0, numIntersection: 0 } as never, 0 as never);
  rt.__tcGp(0 as never); rt.__tcGp(1 as never);
  // setProgram resets the trigger bits, so each draw's refresh script starts with it, as in three.
  rt.__tcSetProgram(); rt.__tcRefresh('program' as never); rt.__tcFinal(true as never, true as never, true as never);
  rt.__tcSetProgram(); rt.__tcRefresh('program' as never); rt.__tcFinal(true as never, true as never, false as never);
  rt.__tcSetProgram(); rt.__tcRefresh('materialId' as never); rt.__tcFinal(false as never, true as never, false as never);
  rt.__tcSetProgram(); rt.__tcFinal(false as never, false as never, false as never);
  // Uploads: 3 entries in the sequence, 2 with needsUpdate !== false, 1 of them a light, 1 a pure array.
  rt.__tcSeq([{ id: 'diffuse' }, { id: 'ambientLightColor' }, { id: 'lightProbe', size: 9 }] as never, { diffuse: {}, ambientLightColor: { needsUpdate: true }, lightProbe: { needsUpdate: false } } as never, false as never);
  for (let i = 0; i < 4; i++) { rt.__tcPSet(true as never, 'modelViewMatrix' as never); rt.__tcPSet(true as never, 'normalMatrix' as never); }
  rt.__tcPSet(true as never, 'opacity' as never);
  rt.__tcPSet(false as never, 'nothing' as never);
  f.clock.t = 10;
  f.tick();
  // Frame 2: 2 draws, none shadow, 2 setProgram, no needsProgramChange, 1 refresh with a program switch.
  rt.__tcRender();
  rt.__tcDraw(o({}), null as never, o(), m(5));
  rt.__tcDraw(o({}), null as never, o(), m(6));
  rt.__tcSetProgram(); rt.__tcRefresh('program' as never); rt.__tcFinal(true as never, true as never, true as never);
  rt.__tcSetProgram(); rt.__tcFinal(false as never, false as never, false as never);
  rt.__tcSeq([{ id: 'diffuse' }, { id: 'opacity' }] as never, { diffuse: {}, opacity: {} } as never, false as never);
  rt.__tcPSet(true as never, 'modelViewMatrix' as never); rt.__tcPSet(true as never, 'modelViewMatrix' as never);
  f.clock.t = 30;
  f.tick();
  // Frame 3: nothing drew (an animation frame in which the game did not render).
  f.clock.t = 46;
  f.tick();
  return (f.g.__threeCounters as { snapshot(): CounterFrame[] }).snapshot();
}

describe('summarize: per-frame and per-draw math over frames the runtime produced', () => {
  const frames = scriptedFrames();
  const s = summarize(frames);

  it('the scripted frames hold what the script did (the runtime, not the math, counted them)', () => {
    expect(frames).toHaveLength(3);
    expect(frames[0]).toMatchObject({ draws: 4, drawsMain: 3, drawsShadow: 1, materials: 3, setProgram: 4, needsProgramChange: 1, getProgram: 1, getProgramEarlyOut: 1, refreshProgram: 2, refreshMaterial: 3, refreshMaterialOnly: 1, refreshLights: 1, seq: 3, uploaded: 2, uploadedLights: 1, uploadedArrays: 0, pset: 10, psetHit: 9, ms: 10 });
    expect(frames[0].why).toEqual({ materialVersion: 1 });
    expect(frames[0].psetBy).toEqual({ modelViewMatrix: 4, normalMatrix: 4 });
    expect(frames[1]).toMatchObject({ draws: 2, setProgram: 2, refreshProgram: 1, refreshMaterial: 1, seq: 2, uploaded: 2, ms: 20 });
    expect(frames[2]).toMatchObject({ renders: 0, draws: 0, ms: 16 });
  });

  it('uses only frames that drew', () => {
    expect(s.frames).toBe(3);
    expect(s.drawFrames).toBe(2);
    expect(s.frameMs).toBe(15);
  });

  it('means, minima and maxima over the used frames', () => {
    expect(s.scalars.draws).toEqual({ mean: 3, min: 2, max: 4, sum: 6 });
    expect(s.scalars.setProgram).toEqual({ mean: 3, min: 2, max: 4, sum: 6 });
    expect(s.scalars.needsProgramChange).toEqual({ mean: 0.5, min: 0, max: 1, sum: 1 });
    expect(s.scalars.refreshProgram).toEqual({ mean: 1.5, min: 1, max: 2, sum: 3 });
    expect(s.scalars.uploaded).toEqual({ mean: 2, min: 2, max: 2, sum: 4 });
    expect(s.scalars.seq).toEqual({ mean: 2.5, min: 2, max: 3, sum: 5 });
    expect(s.scalars.drawsShadow).toEqual({ mean: 0.5, min: 0, max: 1, sum: 1 });
  });

  it('per-draw ratios divide the summed counter by the summed draws, not a mean of per-frame ratios', () => {
    // refreshMaterial: 3 + 1 = 4 over 6 draws; a mean of per-frame ratios would be (3/4 + 1/2) / 2 = 0.625.
    expect(s.perDraw.refreshMaterial).toBeCloseTo(4 / 6, 10);
    expect(s.perDraw.refreshProgram).toBeCloseTo(3 / 6, 10);
    expect(s.perDraw.needsProgramChange).toBeCloseTo(1 / 6, 10);
    expect(s.perDraw.uploaded).toBeCloseTo(4 / 6, 10);
    expect(s.perDraw['psetBy.modelViewMatrix']).toBeCloseTo(6 / 6, 10);
    expect(s.perDraw['psetBy.normalMatrix']).toBeCloseTo(4 / 6, 10);
    for (const k of PER_DRAW) expect(s.perDraw[k], k).toBeTypeOf('number');
  });

  it('merges the nested maps over the union of keys, a missing key counting as 0', () => {
    expect(s.maps.why.materialVersion).toEqual({ mean: 0.5, min: 0, max: 1, sum: 1 });
    expect(s.maps.psetBy.modelViewMatrix).toEqual({ mean: 3, min: 2, max: 4, sum: 6 });
    expect(s.maps.psetBy.normalMatrix).toEqual({ mean: 2, min: 0, max: 4, sum: 4 });
    expect(s.maps.trig.program.sum).toBe(3);
    expect(s.maps.trig.materialId.sum).toBe(1);
    expect(s.maps.refreshBy.program.sum).toBe(3);
    expect(s.maps.refreshBy.materialId.sum).toBe(1);
  });

  it('shares', () => {
    expect(s.shares.lightsOfUploaded).toBeCloseTo(1 / 4, 10);
    expect(s.shares.uploadedOfSeq).toBeCloseTo(4 / 5, 10);
    expect(s.shares.shadowOfDraws).toBeCloseTo(1 / 6, 10);
    expect(s.shares.earlyOutOfGetProgram).toBe(1);
    expect(s.shares.refreshMaterialOnlyOfRefreshMaterial).toBeCloseTo(1 / 4, 10);
  });

  it('answers zeros, not NaN, for an empty or all-idle recording', () => {
    for (const e of [summarize([]), summarize([frames[2]])]) {
      expect(e.drawFrames).toBe(0);
      expect(e.frameMs).toBeNull();
      for (const k of SCALARS) expect(e.scalars[k]).toEqual({ mean: 0, min: 0, max: 0, sum: 0 });
      for (const v of [...Object.values(e.perDraw), ...Object.values(e.shares)]) expect(v).toBe(0);
    }
    expect(formatSummary(summarize([]))[1]).toMatch(/no frame drew anything/);
  });

  it('formatSummary prints the header, the busiest counters and the shares', () => {
    const text = formatSummary(s).join('\n');
    expect(text).toMatch(/2 frames? drew|3 frames recorded, 2 drew/);
    expect(text).toMatch(/draws\s+3\.0\s+2\.0\s+4\.0/);
    expect(text).toMatch(/refreshMaterial\s+2\.0\s+1\.0\s+3\.0\s+0\.667/);
    expect(text).toMatch(/modelViewMatrix\s+3\.0/);
    expect(text).toMatch(/shares: lights 25\.0%/);
  });
});

// ---- arguments

describe('parseArgs', () => {
  it('defaults', () => {
    expect(parseArgs(['--scenario', 'town-40fps'])).toEqual({ scenario: 'town-40fps', frames: DEFAULT_FRAMES, outDir: DEFAULT_OUT_DIR, json: false, attended: false, params: [], label: null });
    expect(DEFAULT_FRAMES).toBe(120);
  });
  it('--param is repeatable and passed through; --frames, --out-dir, --attended, --json', () => {
    const a = parseArgs(['--scenario', 's', '--param', 'objbatch=0', '--param', 'x=1', '--frames', '60', '--out-dir', '/tmp/x', '--attended', '--json']);
    expect(a).toMatchObject({ params: ['objbatch=0', 'x=1'], frames: 60, outDir: '/tmp/x', attended: true, json: true });
  });
  it('--label is recorded, and must be a plain file-name-safe token', () => {
    expect(parseArgs(['--scenario', 's', '--label', 'night-1.on_2']).label).toBe('night-1.on_2');
    for (const bad of ['a b', 'a/b', '', 'x'.repeat(81), '$(id)']) expect(() => parseArgs(['--scenario', 's', '--label', bad]), bad).toThrow(/--label/);
  });
  it('--attach with and without an endpoint is accepted (game-session reads it)', () => {
    expect(() => parseArgs(['--scenario', 's', '--attach'])).not.toThrow();
    expect(() => parseArgs(['--scenario', 's', '--attach', 'http://127.0.0.1:9345', '--frames', '5'])).not.toThrow();
  });
  it('rejects a missing scenario, a bad frame count (0, above the ring, fractional, text), an unknown flag and a stray argument', () => {
    expect(() => parseArgs([])).toThrow(/--scenario/);
    for (const bad of ['0', String(MAX_FRAMES + 1), '1.5', 'x', '-3']) expect(() => parseArgs(['--scenario', 's', '--frames', bad]), bad).toThrow(/--frames/);
    expect(() => parseArgs(['--scenario', 's', '--frames', String(MAX_FRAMES)])).not.toThrow();
    expect(() => parseArgs(['--scenario', 's', '--nope'])).toThrow(/unknown flag/);
    expect(() => parseArgs(['--scenario', 's', 'extra'])).toThrow(/unexpected argument/);
    expect(() => parseArgs(['--scenario'])).toThrow(/needs a value/);
  });
  it('the frame ceiling is the runtime ring size', () => {
    const f = loadRuntime();
    f.rt.__tcRender();
    expect((f.g.__threeCounters as { ringSize: number }).ringSize).toBe(MAX_FRAMES);
  });
  it('utcStamp', () => { expect(utcStamp(new Date('2026-12-05T10:11:12.345Z'))).toBe('20261205T101112Z'); });
});

// ---- the page task

describe('the page task (evaluated as the source string the page gets)', () => {
  interface FakeTc { frameNo: number; ringSize: number; snapshot(n?: number): Array<{ i: number }> }
  const run = (task: string, win: Record<string, unknown>): Promise<{ buildId: string; start: number; end: number; frames: Array<{ i: number }> }> =>
    new Function('window', 'location', 'fetch', `return ${task}`)(win, { href: 'http://127.0.0.1:3218/index.html?x=1' }, async () => ({ text: async () => ' three-counters-abc \n' })) as never;

  it('waits for the requested number of closed frames, then answers the last ones with the build id', async () => {
    const tc: FakeTc = { frameNo: 7, ringSize: 120, snapshot: (n = 120) => Array.from({ length: Math.min(n, tc.frameNo) }, (_, k) => ({ i: tc.frameNo - Math.min(n, tc.frameNo) + k + 1 })) };
    // One frame per 30 ms against a 50 ms poll: a wait that stops early (after the first frame) answers a span of 1 or 2, not 4.
    const timer = setInterval(() => { tc.frameNo++; }, 30);
    try {
      const r = await run(threeCensusTask(4), { __threeCounters: tc });
      expect(r.buildId).toBe('three-counters-abc');
      expect(r.start).toBe(7);
      expect(r.end - r.start).toBeGreaterThanOrEqual(4);
      expect(r.frames).toHaveLength(4);
      expect(r.frames.map((x) => x.i)).toEqual([r.end - 3, r.end - 2, r.end - 1, r.end]);
    } finally { clearInterval(timer); }
  });

  it('rejects with NOT_A_COUNTER_BUILD when window.__threeCounters is missing', async () => {
    await expect(run(threeCensusTask(4), {})).rejects.toThrow(/NOT_A_COUNTER_BUILD/);
  });

  it('rejects, naming the progress, when frames stop closing', async () => {
    const tc: FakeTc = { frameNo: 3, ringSize: 120, snapshot: () => [] };
    await expect(run(threeCensusTask(4, { timeoutMs: 120 }), { __threeCounters: tc })).rejects.toThrow(/only 0 of 4 frames closed in 120 ms/);
  });

  it('clamps the frame count to the ring', () => {
    expect(threeCensusTask(500)).toContain(`const FRAMES = ${MAX_FRAMES};`);
    expect(threeCensusTask(0)).toContain('const FRAMES = 1;');
  });
});

// ---- runCensus

describe('runCensus: exit codes, file and cleanup order', () => {
  const opts = (outDir: string) => ({ scenario: 'town-40fps', frames: 4, outDir, json: false, attended: false, params: ['objbatch=0'], label: 'night-x' });
  const RENDERER = { gpu: 'ANGLE (fake hardware)', canvas: { width: 10, height: 10 }, dpr: 1, pixelRatio: 1 };

  async function fixture(over: { goto?: CensusDeps['goto']; runLive?: CensusDeps['runLive']; task?: (js: string) => Promise<unknown>; loadScenario?: CensusDeps['loadScenario'] } = {}) {
    const dir = mkdtempSync(join(tmpdir(), 'threecensus-'));
    const frames = scriptedFrames();
    const recording = { buildId: 'three-counters-test', start: 0, end: 3, frames };
    const order: string[] = []; const logs: string[] = [];
    let lived = 0;
    const deps: CensusDeps = {
      openSession: async () => ({
        page: { evaluate: async (js: string) => (js.includes('UNMASKED') ? RENDERER : over.task ? over.task(js) : recording), waitForTimeout: async () => undefined },
        close: async () => { order.push('close'); },
      }),
      closeOwnPages: async () => { order.push('closeOwnPages'); },
      loadScenario: over.loadScenario ?? ((name) => ({ name, pins: {} }) as unknown as PerfScenario),
      goto: over.goto ?? (async () => ({ arrived: true, report: { held: true, checks: [] } }) as never),
      runLive: over.runLive ?? (async (fn) => { lived++; return fn({} as never); }),
      now: () => new Date('2026-12-05T10:11:12.345Z'), log: (x) => { logs.push(x); },
    };
    return { dir, deps, order, logs, lived: () => lived };
  }

  it('success: exit 0, one JSON file with the summary and the raw records, close before closeOwnPages', async () => {
    const f = await fixture();
    try {
      const out = await runCensus(opts(f.dir), f.deps);
      expect(out.exitCode).toBe(0);
      expect(readdirSync(f.dir)).toEqual(['three-census-20261205T101112Z.json']);
      const file = JSON.parse(readFileSync(out.path!, 'utf8'));
      expect(file).toMatchObject({ schema: 1, kind: 'three-census', scenario: 'town-40fps', params: ['objbatch=0'], label: 'night-x', frames: 4, buildId: 'three-counters-test' });
      expect(file.records).toHaveLength(3);
      expect(file.summary.drawFrames).toBe(2);
      expect(file.summary.scalars.draws.sum).toBe(6);
      expect(file.notes.length).toBeGreaterThan(3);
      expect(f.order).toEqual(['close', 'closeOwnPages']);
    } finally { rmSync(f.dir, { recursive: true, force: true }); }
  });

  it('a page that is not a counter build exits 3 with no file and says how to fix it', async () => {
    const f = await fixture({ task: async () => { throw new Error('NOT_A_COUNTER_BUILD: window.__threeCounters is missing'); } });
    try {
      const out = await runCensus(opts(f.dir), f.deps);
      expect(out).toEqual({ file: null, path: null, exitCode: EXIT_REFUSED });
      expect(f.logs.join('\n')).toMatch(/not a counter build.*ACJS_THREE_COUNTERS=1/);
      expect(readdirSync(f.dir)).toEqual([]);
      expect(f.order).toEqual(['close', 'closeOwnPages']);
    } finally { rmSync(f.dir, { recursive: true, force: true }); }
  });

  it('a recording in which no frame drew exits 3 with no file', async () => {
    const f = await fixture({ task: async () => ({ buildId: 'x', start: 0, end: 2, frames: scriptedFrames().slice(2) }) });
    try {
      const out = await runCensus(opts(f.dir), f.deps);
      expect(out.exitCode).toBe(EXIT_REFUSED);
      expect(out.file).toBeNull();
      expect(readdirSync(f.dir)).toEqual([]);
    } finally { rmSync(f.dir, { recursive: true, force: true }); }
  });

  it('a teleport that never lands, and a pin that does not hold, exit 3 with no file and still clean up in order', async () => {
    for (const goto of [async () => ({ arrived: false, report: null }), async () => ({ arrived: true, report: { held: false, checks: [{ pin: 'x', want: 1, got: 2, ok: false }] } })] as unknown as CensusDeps['goto'][]) {
      const f = await fixture({ goto });
      try {
        const out = await runCensus(opts(f.dir), f.deps);
        expect(out.exitCode).toBe(EXIT_REFUSED);
        expect(out.file).toBeNull();
        expect(readdirSync(f.dir)).toEqual([]);
        expect(f.order).toEqual(['close', 'closeOwnPages']);
      } finally { rmSync(f.dir, { recursive: true, force: true }); }
    }
  });

  it('any other page failure rejects, writes no file, and still closes the session then the pages', async () => {
    const f = await fixture({ task: async () => { throw new Error('page gone'); } });
    try {
      await expect(runCensus(opts(f.dir), f.deps)).rejects.toThrow('page gone');
      expect(readdirSync(f.dir)).toEqual([]);
      expect(f.order).toEqual(['close', 'closeOwnPages']);
    } finally { rmSync(f.dir, { recursive: true, force: true }); }
  });

  it('a preflight skip (10) or error (2) from runLive yields that code, no file, and never opens a session', async () => {
    for (const code of [10, 2]) {
      const f = await fixture({ runLive: async () => code });
      try {
        const out = await runCensus(opts(f.dir), f.deps);
        expect(out).toEqual({ file: null, path: null, exitCode: code });
        expect(f.order).toEqual([]);
        expect(existsSync(join(f.dir, 'three-census-20261205T101112Z.json'))).toBe(false);
      } finally { rmSync(f.dir, { recursive: true, force: true }); }
    }
  });

  it('an unknown scenario exits 64 before the lock is taken', async () => {
    const f = await fixture({ loadScenario: () => { throw new Error('no such scenario'); } });
    try {
      const out = await runCensus(opts(f.dir), f.deps);
      expect(out.exitCode).toBe(EXIT_USAGE);
      expect(f.lived()).toBe(0);
    } finally { rmSync(f.dir, { recursive: true, force: true }); }
  });
});
