/**
 * The visibility sweep's per-location run: the smoke gate (a location is abandoned after 5 consecutive untrusted poses), trust decided per location,
 * the share of trusted poses, and the exit code, driven through a fake page that answers each page task with a canned capture.
 */
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import {
  INDOOR_SHARE, INDOOR_YAWS, PINNED_LOCATIONS, pinnedCandidate, pinnedHeadings, planLocation, locationKind,
  CAMERA_SIG_TASK, CAPTURE, DISPOSE_TASK, installTask, DOORWAY_TASK, EXIT_ABORTED, EXIT_REFUSED, EXIT_UNTRUSTED, LOCATE_TASK, SMOKE_ABORT_POSES, parseArgs, repinCameraTask, runLocation, runSweep, setYawTask,
  type SweepDeps,
} from '../tools/visibility-sweep.ts';
import { parseTeleport, readPinsJs, type PerfPage, type PerfScenario } from '../tools/lib/perf-scenario.ts';
import { REASON, type PassInfo, type SweepCapture, type SweepRound } from '../tools/lib/visibility-sweep-lib.ts';
import { loadScenario } from '../tools/lib/perf-scenario.ts';
import { TRUSTED_SHARE, formatLocationSummary, renderSweepHtml, type SweepFile } from '../tools/lib/visibility-sweep-report.ts';

void 0;
const scenario = { name: 'fake-town', teleport: '@teleloc 0xA9B40001 [84.0 40.0 54.0] 1.0 0.0 0.0 0.0' } as unknown as PerfScenario;

const goodControls = (): SweepRound['controls'] => ({
  vc_control_offscreen: { n: 0, f: 0, c: 0 }, vc_control_fullscreen: { n: 1, f: 1, c: 1 }, vc_control_depthpass: { n: 1, f: 1, c: 1 }, vc_control_depthoccluder: { n: 1, f: 1, c: 1 },
  vc_control_depthoccluded: { n: 0, f: 1, c: 1 }, vc_control_stencilfail: { n: 0, f: 0, c: 0 }, vc_control_pp_far: { n: 1, f: 0, c: 1 }, vc_control_pp_near: { n: 1, f: 1, c: 1 },
  vc_control_face_a: { n: 1, f: 1, c: 1 }, vc_control_face_b: { n: 0, f: 0, c: 0 }, vc_control_thin: { n: 1, f: 1, c: 1 },
});

function capture(bad: boolean): SweepCapture {
  const controls = goodControls();
  if (bad) controls.vc_control_pp_far.f = 1;
  const rows: SweepRound['rows'] = [[0, 0, REASON.visible, 0, 1, 10], [1, 0, REASON.objects, 0, 1, 10]];
  const codes = new Array(10).fill(0) as number[];
  for (const r of rows) codes[r[2]]++;
  const round: SweepRound = { rows, codes, controls, pixel: null, fidelity: { real: 2, seq: 2, mismatch: 0 }, ms: 5, cpu: { meshes: 2, outsideNotSubmitted: 0 }, size: [100, 100], unresolved: 0, suspects: 0, judged: 2, samples: 4 };
  return {
    round, rounds: [round], indoorFrame: false, gpu: { status: 'unavailable', frameMs: null, medianMs: null, frames: 0 },
    shadow: [], shadowDraws: 0,
    newObjects: [{ n: 'a', p: ['a'], c: 0, ck: '', k: 'S', i: 1, s: 0, pos: [0, 0, 0] }, { n: 'b', p: ['b'], c: 0, ck: '', k: 'S', i: 1, s: 0, pos: [0, 0, 0] }],
    newMaterials: [], subsystems: ['server'], framesAfter: 2, multiPass: false, indoorView: false, glErrors: 0, errors: [], camera: null, extraMainRenders: 3,
  };
}

/** A page whose capture N answers a bad capture when `isBad(N)`; every other task gets the canned answer a healthy page would give. */
function fakePage(isBad: (n: number) => boolean, log: { captures: number[]; disposed: number; evals?: string[] }, make: (n: number, bad: boolean, indoor: boolean) => SweepCapture = (_n, bad) => capture(bad), mutateCell = false): PerfPage {
  let lastCmd = '';
  const found = Array.from({ length: 12 }, (_, i) => ({ x: i * 6, z: 0, y: 50, cell: 0xa9b40001, lx: 20 + i * 6, ly: 40, road: i % 2, slope: 0 }));
  const indoorFound = Array.from({ length: 3 }, (_, i) => ({ x: 10 + i * 8, z: 5, y: 50, cell: 0xa9b40101 + i, lx: 10 + i * 8, ly: 5, road: 0, slope: 0, indoor: 1 }));
  return {
    waitForTimeout: async () => undefined,
    evaluate: async (js: string): Promise<unknown> => {
      log.evals?.push(js);
      if (js === LOCATE_TASK) return { x: 100, z: 100, feetY: 50, offX: 0, offZ: 0, cellId: 0xa9b40001, inDungeon: false, loginComplete: true };
      if (js.startsWith('(async () => {')) return { doorway: {}, hasDoorwayRules: true };
      if (js.startsWith('(() => window.__visSweep.candidates(')) return js.includes('"kind":"indoor"') ? { tested: 6, found: indoorFound } : { tested: 100, found };
      if (js.startsWith('window.acDebug.sendChat(')) { lastCmd = (JSON.parse(js.slice('window.acDebug.sendChat('.length, -1)) as string); return true; }
      if (js === readPinsJs()) { const t = parseTeleport(lastCmd); return { position: { cellId: t.cell, x: t.x, y: t.y } }; }
      if (js === repinCameraTask() || js.startsWith('window.acDebug.setPlayerYaw(')) return true;
      if (js === CAMERA_SIG_TASK) return { lb: 'x', m: [1, 2, 3], tele: false };
      if (js.startsWith('window.__visSweep.capture(')) { const n = Number(/capture\((\d+)\)/.exec(js)![1]); log.captures.push(n); return make(n, isBad(n), /0x[0-9A-F]{4}01[0-9A-F]{2}/i.test(lastCmd)); }
      if (js.includes('window.__ac.sceneManager.renderer is missing')) return { gpu: 'fake hardware gpu', canvas: { width: 100, height: 100 }, dpr: 1, pixelRatio: 1 };
      if (js.includes('build-id.txt')) return 'fake-build';
      if (js === DOORWAY_TASK) return {};
      if (js === DISPOSE_TASK) { log.disposed++; return true; }
      throw new Error('unexpected page task: ' + js.slice(0, 80));
    },
  };
}

const deps = (lines: string[]): SweepDeps => ({
  goto: async () => ({ arrived: true, report: { checks: [], held: true } }),
  log: (s: string) => { lines.push(s); }, clock: () => 0,
} as unknown as SweepDeps);

const opts = (extra: string[] = []) => parseArgs(['--poses', '24', '--yaws', '4', '--no-pixel', ...extra]);

describe('the smoke gate and per-location trust', () => {
  it('sanity: the page tasks the fake answers are the ones the run issues (CAPTURE and setYawTask forms)', () => {
    expect(CAPTURE(3)).toBe('window.__visSweep.capture(3)');
    expect(setYawTask(1)).toContain('setPlayerYaw');
  });
  it('a healthy location is trusted with 100% of its poses', async () => {
    const lg = { captures: [] as number[], disposed: 0 };
    const run = await runLocation(fakePage(() => false, lg), scenario, opts(), deps([]));
    expect(run.untrusted).toEqual([]);
    // 24 poses: 15% indoors (4, in env cells), the rest (20) outdoors; the outdoor numbers are the location's own, the indoor group has its own trust
    expect(run.result).toMatchObject({ trusted: true, aborted: null, posesCaptured: 20, posesTrusted: 20, trustedShare: 1 });
    expect(run.result.indoor).toMatchObject({ trusted: true, aborted: null, posesCaptured: 4, posesTrusted: 4, trustedShare: 1, want: { poses: 4, positions: 1, yaws: 8 } });
    expect(run.result.poses.length).toBe(24);
    const inCells = new Set(run.result.poses.filter((p) => p.indoor).map((p) => p.cellId));
    expect(inCells.size, 'one indoor position holds the 4 indoor poses').toBe(1);
    expect([0xa9b40101, 0xa9b40102, 0xa9b40103]).toContain([...inCells][0]);
    expect(run.result.poses.every((p) => p.trusted)).toBe(true);
    expect(lg.disposed).toBe(1);
  });
  it('a tolerated pixel difference keeps the pose trusted and is listed in the location notes; one over the limit fails the pose', async () => {
    const mk = (n: number, bad: boolean): SweepCapture => {
      const c = capture(bad);
      // every pose: 2 px at 19/255 in both renders (speckle tier) and a positive control that changed plenty
      const px = { deterministic: 2, deterministicMax: 19, positive: { name: 'wall', diff: 500, draws: 0 }, negative: { name: 'zero set', diff: 2, draws: 0, max: 19 }, notes: [] as string[] };
      c.round.pixel = n === 3 ? { ...px, deterministic: 40 } : px;
      return c;
    };
    const lg = { captures: [] as number[], disposed: 0 };
    const run = await runLocation(fakePage(() => false, lg, mk), scenario, opts(), deps([]));
    const bad = run.result.poses.filter((p) => !p.ok);
    expect(bad.length, 'only the pose over the limit fails').toBe(1);
    expect(bad[0].problems.join(' ')).toContain('differed in 40 pixels');
    const note = run.result.notes.join(' ');
    expect(note).toContain('pixel tolerance used on 20 of 20');
    expect(note).toContain('largest delta 19/255');
  });
  it('a location reports the trusted poses and every captured pose side by side, and lists every zero-set rescue in the notes', async () => {
    const mk = (n: number, bad: boolean): SweepCapture => {
      const c = capture(bad);
      const neg = { name: 'zero set', diff: 0, draws: 0, max: 0, rescued: n % 2, rescuedNames: ['server_x'], rescuedDraws: (n % 2) * 2, bisectRenders: n % 2 ? 7 : 0, budgetSpent: false, unexplained: 0, initialDiff: n % 2 ? 40 : 0 };
      c.round.pixel = { deterministic: n === 3 ? 40 : 0, deterministicMax: n === 3 ? 200 : 0, positive: { name: 'wall', diff: 500, max: 40, draws: 0 }, negative: neg, notes: [] as string[] };
      return c;
    };
    const lg = { captures: [] as number[], disposed: 0 };
    const run = await runLocation(fakePage(() => false, lg, mk), scenario, opts(), deps([]));
    const r = run.result;
    expect(r.aggregate.posesOk, 'trusted only: the pose that failed determinism is out').toBe(19);
    expect(r.aggregateAll!.posesOk, 'all captured: it is in').toBe(20);
    const note = r.notes.join(' ');
    expect(note).toContain('zero-set rescue on');
    expect(note).toContain('bisect renders');
    const text = formatLocationSummary(r).join('\n');
    expect(text).toContain('trusted poses only: 19 poses');
    expect(text).toContain('all captured poses: 20 poses');
    expect(renderSweepHtml({ schema: 1, kind: 'visibility-sweep', at: 'x', label: 'x', buildId: 'x', renderer: 'x', options: {}, method: [], locations: [r], trusted: true, untrustedReasons: [], partial: false } as unknown as SweepFile)).toContain('Trusted poses only, and every captured pose');
  });
  it('a crop that cannot be saved is a note, not a failed pose', async () => {
    const mk = (n: number, bad: boolean): SweepCapture => {
      const c = capture(bad);
      // a malformed crop list makes the saver itself throw (not just one failed file write)
      c.round.pixel = { deterministic: 0, deterministicMax: 0, positive: { name: 'wall', diff: 500, max: 40, draws: 0 }, negative: { name: 'zero set', diff: 0, draws: 0, max: 0 }, notes: [] as string[], crops: {} as unknown as never[] };
      return c;
    };
    const lg = { captures: [] as number[], disposed: 0 };
    const run = await runLocation(fakePage(() => false, lg, mk), scenario, opts(), deps([]));
    expect(run.result.poses.every((p) => p.ok), 'every pose survives').toBe(true);
    expect(run.result.poses[0].pixel!.notes.join(' ')).toContain('crops not saved');
  });
  it('a systematic control failure aborts the location after exactly 5 poses, names the problem and still disposes the page', async () => {
    const lg = { captures: [] as number[], disposed: 0 };
    const lines: string[] = [];
    const run = await runLocation(fakePage(() => true, lg), scenario, opts(), deps(lines));
    expect(SMOKE_ABORT_POSES).toBe(5);
    expect(lg.captures).toEqual([0, 1, 2, 3, 4]);
    expect(run.result.posesCaptured).toBe(5);
    expect(run.result.poses.length, 'the indoor group is not tried after an outdoor abort').toBe(5);
    expect(run.result.indoor!.notes.join(' ')).toContain('not run');
    expect(run.result).toMatchObject({ trusted: false, posesTrusted: 0, trustedShare: 0 });
    expect(run.result.aborted).toContain('5 consecutive untrusted poses');
    expect(run.result.aborted).toContain('vc_control_pp_far stage f');
    expect(run.untrusted.join(' ')).toContain('aborted');
    expect(run.result.poses.every((p) => !p.trusted && p.problems.length > 0)).toBe(true);
    expect(lg.disposed).toBe(1);
    expect(lines.join('\n')).toContain('ABORTED');
    expect(formatLocationSummary(run.result)[0]).toContain('NOT TRUSTED (ABORTED');
  });
  it('4 bad poses in a row do not abort, and a good pose resets the run', async () => {
    const lg = { captures: [] as number[], disposed: 0 };
    const bad = new Set([0, 1, 2, 3, 5, 6, 7, 8]);
    const run = await runLocation(fakePage((n) => bad.has(n), lg), scenario, opts(), deps([]));
    expect(run.result.aborted).toBeNull();
    expect(run.result.posesCaptured).toBe(20);
    expect(run.result.posesTrusted).toBe(12);
    expect(run.result.indoor!.posesTrusted).toBe(4);
  });
  it('a few flaky poses leave the location trusted when at least 95% are fine, and they are left out of the numbers', async () => {
    const lg = { captures: [] as number[], disposed: 0 };
    const o = parseArgs(['--poses', '60', '--yaws', '8', '--no-pixel']);
    const run = await runLocation(fakePage((n) => n === 7 || n === 23, lg), scenario, o, deps([]));
    expect(run.result.posesCaptured).toBe(51);
    expect(run.result.trustedShare).toBeCloseTo(49 / 51, 6);
    expect(TRUSTED_SHARE).toBe(0.95);
    expect(run.result.trusted).toBe(true);
    expect(run.untrusted).toEqual([]);
    expect(run.result.notes.join(' ')).toContain('2 of 51 poses failed a control');
    expect(run.result.aggregate.posesOk).toBe(49);
  });
  it('more than 5% flaky poses (no 5 in a row) make the location untrusted without aborting it', async () => {
    const lg = { captures: [] as number[], disposed: 0 };
    const o = parseArgs(['--poses', '40', '--yaws', '4', '--no-pixel']);
    const run = await runLocation(fakePage((n) => n % 10 === 3, lg), scenario, o, deps([]));
    expect(run.result.aborted).toBeNull();
    expect(run.result.posesTrusted).toBe(30);
    expect(run.result.trusted).toBe(false);
    expect(run.untrusted.join(' ')).toContain('4 of 34 poses failed a control');
  });
});

describe('runSweep: the exit code of an aborted location', () => {
  it('writes the file and exits EXIT_ABORTED (5), not the untrusted code, and a later healthy location keeps its own trusted flag', async () => {
    const lg = { captures: [] as number[], disposed: 0 };
    const lines: string[] = [];
    const out = await runSweepWith(fakePage((n) => n < 5 && lg.captures.length <= 5, lg), lines);
    expect(EXIT_ABORTED).toBe(5);
    expect(EXIT_UNTRUSTED).toBe(4);
    expect(out.exitCode).toBe(5);
    expect(out.file!.trusted).toBe(false);
    expect(out.file!.locations.map((l) => [l.name, l.trusted])).toEqual([['fake-town', false], ['fake-town-2', true]]);
  });
});

const outDir = mkdtempSync(join(tmpdir(), 'vs-run-test-'));
afterAll(() => { rmSync(outDir, { recursive: true, force: true }); });

async function runSweepWith(page: PerfPage, lines: string[]) {
  const names = ['fake-town', 'fake-town-2'];
  const d = {
    ...deps(lines),
    loadScenario: (n: string) => ({ ...scenario, name: n }),
    openSession: async () => ({ page, close: async () => undefined }),
    closeOwnPages: async () => undefined,
    runLive: async (fn: () => Promise<number>) => fn(),
    now: () => new Date('2026-12-06T00:00:00Z'),
  } as unknown as SweepDeps;
  const o = { ...opts(['--out-dir', outDir]), locations: names };
  return runSweep(o, d);
}

// ---------------------------------------------------------------------------------------------------------------------------------
// Indoor poses

/** An indoor frame of two passes (landscape backdrop, one cell pass) as the page answers it; `badPass` breaks the pass at that index (a draw count that does not line up). */
function indoorCapture(badPass: number | null = null, gpu = true): SweepCapture {
  const base = capture(false);
  const mk = (index: number, kind: PassInfo['kind'], draws: number, tris: number, ms: number | null): SweepRound => {
    const r: SweepRound = { ...base.round, fidelity: { real: draws, seq: draws, mismatch: index === badPass ? 2 : 0 }, hasControls: kind !== 'cell' || index === 1 };
    r.pass = { index, kind, group: kind === 'cell' ? 0 : 0, scissor: null, real: draws, draws, tris, bySub: [['terrain-base', 1, 12], ['server-object', draws - 1, tris - 12]], gpuMs: ms };
    return r;
  };
  const rounds = [mk(0, 'backdrop', 40, 400, gpu ? 6.5 : null), mk(1, 'cell', 10, 120, gpu ? 14.25 : null)];
  return { ...base, round: rounds[0], rounds, indoorFrame: true, gpu: gpu ? { status: 'ok', frameMs: 20.75, medianMs: 20.5, frames: 3 } : { status: 'unavailable', frameMs: null, medianMs: null, frames: 0 }, indoorView: true };
}

describe('indoor poses in a town location', () => {
  it('15% of the pose budget is spent in env cells: 8 yaws per indoor position, the rest outdoors', () => {
    expect(INDOOR_SHARE).toBe(0.15);
    expect(INDOOR_YAWS).toBe(8);
    expect(planLocation('town', { poses: null, yaws: 8, radius: null, step: null })).toMatchObject({ poses: 400, indoorPoses: 60, indoorPositions: 8, indoorYaws: 8, outdoorPoses: 340, outdoorPositions: 43 });
    expect(planLocation('dungeon', { poses: null, yaws: 8, radius: null, step: null })).toMatchObject({ poses: 200, indoorPoses: 0, outdoorPoses: 200, outdoorPositions: 25 });
    expect(planLocation('town', { poses: 24, yaws: 4, radius: null, step: null })).toMatchObject({ indoorPoses: 4, indoorPositions: 1, outdoorPoses: 20, outdoorPositions: 5 });
  });
  it('the indoor poses are captured from env-cell positions at 8 yaws and carry their own trust, passes, GPU time and unjudged counts', async () => {
    const lg = { captures: [] as number[], disposed: 0, evals: [] as string[] };
    const run = await runLocation(fakePage(() => false, lg, (n, bad, indoor) => (indoor ? indoorCapture(null) : capture(bad))), scenario, parseArgs(['--poses', '24', '--yaws', '4', '--no-pixel']), deps([]));
    expect(run.untrusted).toEqual([]);
    expect(lg.evals.some((e) => e.includes('"kind":"indoor"'))).toBe(true);
    const ind = run.result.poses.filter((p) => p.indoor);
    expect(ind).toHaveLength(4);
    expect(ind.every((p) => p.indoorFrame && p.passes.length === 2 && p.drawsGame === 50 && p.trisGame === 520 && p.gpu!.frameMs === 20.75)).toBe(true);
    expect(ind[0].passes.map((q) => [q.kind, q.judged])).toEqual([['backdrop', true], ['cell', true]]);
    expect(run.result.indoor).toMatchObject({ trusted: true, posesCaptured: 4, posesTrusted: 4 });
    expect(run.result.posesCaptured, 'the location\'s own numbers are the outdoor poses').toBe(20);
  });
  it('a pass that cannot be replayed is unjudged with the game\'s counts: the pose stands, the pass is out of the numbers, and nothing is dropped silently', async () => {
    const lg = { captures: [] as number[], disposed: 0 };
    const run = await runLocation(fakePage(() => false, lg, (n, bad, indoor) => (indoor ? indoorCapture(1) : capture(bad))), scenario, parseArgs(['--poses', '24', '--yaws', '4', '--no-pixel']), deps([]));
    const ind = run.result.poses.filter((p) => p.indoor);
    expect(ind.every((p) => p.trusted)).toBe(true);
    expect(ind[0].unjudged).toHaveLength(1);
    expect(ind[0].unjudged[0]).toMatchObject({ index: 1, kind: 'cell', draws: 10, tris: 120 });
    expect(ind[0].unjudged[0].reason).toContain('replay mismatch');
    expect(ind[0].passes.map((q) => q.judged)).toEqual([true, false]);
    expect(ind[0].drawsGame, 'the game\'s draws of BOTH passes are kept').toBe(50);
    expect(run.result.indoor!.aggregate.posesOk).toBe(4);
    const text = formatLocationSummary(run.result).join('\n');
    expect(text).toContain('unjudged passes: 4 (40 draws, 480 triangles');
  });
  it('an indoor failure never costs the outdoor numbers: the indoor group aborts alone after 5 bad poses', async () => {
    const lg = { captures: [] as number[], disposed: 0 };
    const run = await runLocation(fakePage(() => false, lg, (n, bad, indoor) => (indoor ? indoorCapture(0) : capture(bad))), scenario, parseArgs(['--poses', '100', '--yaws', '8', '--no-pixel']), deps([]));
    expect(run.result).toMatchObject({ trusted: false, aborted: null, posesCaptured: 85, posesTrusted: 85 });
    expect(run.result.indoor!.aborted, 'pass 0 unjudged of 40 of 50 draws: most of the frame').toContain('5 consecutive untrusted poses');
    expect(run.result.indoor!.posesCaptured).toBe(5);
    expect(run.untrusted.join(' ')).toContain('indoor aborted');
    expect(run.result.aggregate.posesOk).toBe(85);
  });
  it('no env cell in range: a note, no indoor poses, no failure of the outdoor group', async () => {
    const lg = { captures: [] as number[], disposed: 0 };
    const page = fakePage(() => false, lg);
    const orig = page.evaluate;
    const quiet: PerfPage = { ...page, evaluate: async (js: string) => (js.startsWith('(() => window.__visSweep.candidates(') && js.includes('"kind":"indoor"') ? { tested: 0, found: [] } : orig(js)) };
    const run = await runLocation(quiet, scenario, parseArgs(['--poses', '24', '--yaws', '4', '--no-pixel']), deps([]));
    expect(run.result.indoor!.notes.join(' ')).toContain('no env cell');
    expect(run.result.poses.every((p) => !p.indoor)).toBe(true);
  });
});

describe('the pinned tent location', () => {
  const tent = loadScenario('tent-a1a4');
  it('the scenario is the owner\'s own @teleloc line, in an env cell, facing the owner\'s heading', () => {
    expect(tent.teleport).toBe('@teleloc 0xA1A40165 [83.365036 84.962059 55.700001] 0.824418 0 0 -0.565981');
    const t = parseTeleport(tent.teleport);
    expect(t.cell & 0xffff).toBe(0x165);
    expect(t.cell & 0xffff).toBeGreaterThanOrEqual(0x100);
    expect(tent.heading).toBeCloseTo(68.94, 2);
    expect(locationKind(tent)).toBe('pinned');
    expect(PINNED_LOCATIONS['tent-a1a4']).toBeDefined();
  });
  it('the pose plan is that exact position and 16 yaws round the owner\'s heading (heading first), all indoors', () => {
    const plan = planLocation('pinned', { poses: 400, yaws: 8, radius: null, step: null }, 'tent-a1a4');
    expect(plan).toMatchObject({ kind: 'pinned', poses: 16, positions: 1, indoorPoses: 16, outdoorPoses: 0 });
    const hs = pinnedHeadings(tent.heading, PINNED_LOCATIONS['tent-a1a4'].offsets);
    expect(hs).toHaveLength(16);
    expect(hs[0]).toBe(68.94);
    expect(new Set(hs).size).toBe(16);
    expect(hs.every((h) => h >= 0 && h < 360)).toBe(true);
    expect(pinnedHeadings(350, [0, 15, -15, 180])).toEqual([350, 5, 335, 170]);
    const c = pinnedCandidate(tent);
    expect(c).toMatchObject({ cell: 0xa1a40165, lx: 83.365036, ly: 84.962059, y: 55.700001, indoor: 1 });
    expect(c.x).toBeCloseTo(0xa1 * 192 + 83.365036, 6);
    expect(c.z).toBeCloseTo(0xa4 * 192 + 84.962059, 6);
  });
  it('runLocation teleports to the exact position (no candidate search), takes the 16 yaws indoors and reports them as the indoor group', async () => {
    const lg = { captures: [] as number[], disposed: 0, evals: [] as string[] };
    const sent: string[] = [];
    const page = fakePage(() => false, lg, () => indoorCapture(null));
    const wrapped: PerfPage = { ...page, evaluate: async (js: string) => { if (js.startsWith('window.acDebug.sendChat(')) sent.push(JSON.parse(js.slice('window.acDebug.sendChat('.length, -1)) as string); return page.evaluate(js); } };
    const run = await runLocation(wrapped, tent, parseArgs(['--no-pixel']), deps([]));
    expect(run.untrusted).toEqual([]);
    expect(lg.evals.some((e) => e.startsWith('(() => window.__visSweep.candidates('))).toBe(false);
    expect(sent).toHaveLength(1);
    expect(sent[0].startsWith('@teleloc 0xA1A40165 [83.37 84.96 55.7]')).toBe(true);
    expect(run.result.kind).toBe('pinned');
    expect(run.result.poses).toHaveLength(16);
    expect(run.result.poses.every((p) => p.indoor && p.cellId === 0xa1a40165)).toBe(true);
    expect(run.result.poses[0].yawDeg).toBe(68.94);
    expect(run.result.indoor).toMatchObject({ trusted: true, posesCaptured: 16, posesTrusted: 16 });
    // the location's own row is the pinned poses, not an empty outdoor group (it used to read 0/0 poses, "0 positions" and n/a buckets while the poses sat in `indoor` only)
    expect(run.result).toMatchObject({ trusted: true, posesCaptured: 16, posesTrusted: 16, trustedShare: 1, positionsUsed: 1, candidates: { tested: 1, found: 1 } });
    expect(run.result.aggregate.posesOk).toBe(16);
    expect(run.result.aggregate.drawsMean).toBeGreaterThan(0);
    expect(run.result.aggregate).toBe(run.result.indoor!.aggregate);
    const text = formatLocationSummary(run.result).join('\n');
    expect(text).toContain('16/16 poses trusted');
    expect(text).not.toContain('mean n/a');
    expect(text).not.toContain('0 positions');
    // printed once: the indoor section under the row keeps only what the row lacks (passes, ranking), not a second trust line, side-by-side block or draws summary
    const count = (needle: string): number => text.split(needle).length - 1;
    expect(count('trusted poses only:'), 'the side-by-side block').toBe(1);
    expect(count('submitted draws per pose:'), 'the draws summary').toBe(1);
    expect(count('| bucket |'), 'the bucket table').toBe(1);
    expect(text).toContain('-- indoor poses');
    expect(text).toContain('| rank | pose |');
    expect(text).toContain('backdrop passes:');
  });
  it('a pinned location with 15 of 16 poses trusted is not trusted, and its row says so (93.75%, below the 95% bar), exactly as its indoor group does', async () => {
    const lg = { captures: [] as number[], disposed: 0 };
    const page = fakePage((n) => n === 3, lg, (_n, bad) => indoorCapture(bad ? 0 : null));
    const run = await runLocation(page, tent, parseArgs(['--no-pixel']), deps([]));
    expect(run.result.posesCaptured).toBe(16);
    expect(run.result).toMatchObject({ trusted: false, posesCaptured: 16, posesTrusted: 15, trustedShare: 15 / 16 });
    expect(run.result.indoor).toMatchObject({ trusted: false, posesCaptured: 16, posesTrusted: 15, trustedShare: 15 / 16 });
    expect(run.result.posesCaptured, 'the row aliases the indoor group: the two are not additive').toBe(run.result.indoor!.posesCaptured);
    expect(run.result.aggregate.posesOk, 'trusted poses only').toBe(15);
    expect(run.untrusted).toHaveLength(1);
    expect(run.untrusted[0]).toContain('1 of 16 indoor poses failed a control');
    expect(run.untrusted[0]).toContain('93.8% of poses trusted, need 95%');
    expect(formatLocationSummary(run.result).join('\n')).toContain('NOT TRUSTED; 15/16 poses trusted');
  });
});

// ---------------------------------------------------------------------------------------------------------------------------------
// Review follow-ups: partial writes (T3) and the indoor abort exit code (T2)

describe('the result file is written after each location (T3)', () => {
  const sweepDeps = (lines: string[], page: PerfPage, gotoImpl?: SweepDeps['goto']): SweepDeps => ({
    ...deps(lines),
    ...(gotoImpl ? { goto: gotoImpl } : {}),
    loadScenario: (n: string) => ({ ...scenario, name: n }),
    openSession: async () => ({ page, close: async () => undefined }),
    closeOwnPages: async () => undefined,
    runLive: async (fn: () => Promise<number>) => fn(),
    now: () => new Date('2026-12-06T00:00:00Z'),
  } as unknown as SweepDeps);
  const files = (dir: string): string[] => readdirSync(dir).sort();
  const DONE = /"trusted":true,"untrustedReasons"/;

  it('a kill after location 1 leaves that location\'s data on disk: a parseable, partial, untrusted file the night script\'s done check does not accept', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'vs-partial-'));
    try {
      const lg = { captures: [] as number[], disposed: 0 };
      let gotos = 0;
      // the second location "never returns": the process is killed there (the throw stands for the timeout's SIGTERM; nothing after it runs)
      const goto: SweepDeps['goto'] = async () => { if (++gotos === 2) throw new Error('KILLED'); return { arrived: true, report: { checks: [], held: true } } as never; };
      const o = { ...opts(['--out-dir', dir]), locations: ['fake-town', 'fake-town-2'] };
      await expect(runSweep(o, sweepDeps([], fakePage(() => false, lg), goto))).rejects.toThrow('KILLED');
      const names = files(dir);
      expect(names.filter((n) => n.endsWith('.json'))).toHaveLength(1);
      expect(names.filter((n) => n.endsWith('.html'))).toHaveLength(1);
      expect(names.some((n) => n.endsWith('.tmp')), 'no half-written temporary file is left').toBe(false);
      const text = readFileSync(join(dir, names.find((n) => n.endsWith('.json'))!), 'utf8');
      const f = JSON.parse(text) as { partial: boolean; trusted: boolean; untrustedReasons: string[]; locations: Array<{ name: string; posesCaptured: number }> };
      expect(f.locations.map((l) => [l.name, l.posesCaptured])).toEqual([['fake-town', 20]]);
      expect(f.partial).toBe(true);
      expect(f.trusted).toBe(false);
      expect(f.untrustedReasons.join(' ')).toContain('partial: 1 of 2 locations finished');
      expect(DONE.test(text), 'the done check must not accept a partial file').toBe(false);
      expect(readFileSync(join(dir, names.find((n) => n.endsWith('.html'))!), 'utf8')).toContain('fake-town');
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });
  it('a complete run ends with ONE file per kind (the partial one is overwritten), final, with the top-level trusted flag the done check reads', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'vs-final-'));
    try {
      const lg = { captures: [] as number[], disposed: 0 };
      const lines: string[] = [];
      const o = { ...opts(['--out-dir', dir]), locations: ['fake-town', 'fake-town-2'] };
      const out = await runSweep(o, sweepDeps(lines, fakePage(() => false, lg)));
      expect(out.exitCode).toBe(0);
      const names = files(dir);
      expect(names.filter((n) => n.endsWith('.json'))).toHaveLength(1);
      expect(names.some((n) => n.endsWith('.tmp'))).toBe(false);
      const text = readFileSync(out.path!, 'utf8');
      const f = JSON.parse(text) as { partial: boolean; trusted: boolean; locations: unknown[] };
      expect(f.locations).toHaveLength(2);
      expect(f.partial).toBe(false);
      expect(f.trusted).toBe(true);
      expect(DONE.test(text)).toBe(true);
      expect(lines.filter((l) => l.includes('partial write after')).length, 'one partial write, after location 1 only').toBe(1);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });
  it('the write is atomic: the file is replaced by a rename of a temporary file', async () => {
    const { writeAtomic } = await import('../tools/visibility-sweep.ts');
    const dir = mkdtempSync(join(tmpdir(), 'vs-atomic-'));
    try {
      const p = join(dir, 'x.json');
      writeAtomic(p, 'one');
      writeAtomic(p, 'two');
      expect(readFileSync(p, 'utf8')).toBe('two');
      expect(existsSync(`${p}.tmp`)).toBe(false);
      // the order of operations is the guarantee: the bytes go to a temporary name first and the final name only ever appears by a rename
      const ops: string[] = [];
      writeAtomic(p, 'three', { write: (q, t) => { ops.push(`write ${q.endsWith('.tmp') ? 'tmp' : 'FINAL'} ${t}`); }, rename: (f, to) => { ops.push(`rename ${f.endsWith('.tmp') ? 'tmp' : 'FINAL'} -> ${to === p ? 'final' : '?'}`); } });
      expect(ops).toEqual(['write tmp three', 'rename tmp -> final']);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });
});

describe('an indoor-group abort exits 5 (T2)', () => {
  it('the tent location (pinned, all indoors) aborted by the smoke gate gives EXIT_ABORTED, not the untrusted code, and the file is written', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'vs-t2-'));
    try {
      const lg = { captures: [] as number[], disposed: 0 };
      const d = {
        ...deps([]), loadScenario: (n: string) => loadScenario(n), openSession: async () => ({ page: fakePage(() => false, lg, () => indoorCapture(0)), close: async () => undefined }),
        closeOwnPages: async () => undefined, runLive: async (fn: () => Promise<number>) => fn(), now: () => new Date('2026-12-06T00:00:00Z'),
      } as unknown as SweepDeps;
      const out = await runSweep({ ...opts(['--out-dir', dir]), locations: ['tent-a1a4'] }, d);
      expect(out.file!.locations[0].indoor!.aborted).toContain('5 consecutive untrusted poses');
      expect(out.file!.locations[0].aborted, 'a pinned location has no outdoor group: its own row is the indoor group\'s, abort included').toBe(out.file!.locations[0].indoor!.aborted);
      expect(out.exitCode).toBe(EXIT_ABORTED);
      expect(out.path).not.toBeNull();
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });
});

describe('runSweep --baseline (F6)', () => {
  const sweepDeps = (lines: string[], page: PerfPage, opened: { n: number }): SweepDeps => ({
    ...deps(lines),
    loadScenario: (n: string) => ({ ...scenario, name: n }),
    openSession: async () => { opened.n++; return { page, close: async () => undefined }; },
    closeOwnPages: async () => undefined,
    runLive: async (fn: () => Promise<number>) => fn(),
    now: () => new Date('2026-12-06T00:00:00Z'),
  } as unknown as SweepDeps);
  /** An outdoor frame whose one pass drew `objects` server-object draws (the crowd), as the page answers it. */
  const crowdCapture = (objects: number): SweepCapture => {
    const base = capture(false);
    const round: SweepRound = { ...base.round, pass: { index: 0, kind: 'outdoor', group: 0, scissor: null, real: base.round.fidelity.real, draws: base.round.fidelity.real, tris: 100, bySub: [['server-object', objects, 100]], gpuMs: null } };
    return { ...base, round, rounds: [round] };
  };
  const run = (dir: string, extra: string[], objects: number, lines: string[], opened: { n: number }) => {
    const lg = { captures: [] as number[], disposed: 0 };
    const o = { ...opts(['--out-dir', dir, ...extra]), locations: ['fake-town'] };
    return runSweep(o, sweepDeps(lines, fakePage(() => false, lg, () => crowdCapture(objects)), opened));
  };

  it('a missing baseline file stops the run BEFORE any live work: EXIT_REFUSED, no session opened, nothing written', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'vs-base-missing-'));
    try {
      const lines: string[] = []; const opened = { n: 0 };
      const out = await run(dir, ['--baseline', join(dir, 'nope.json')], 10, lines, opened);
      expect(out.exitCode).toBe(EXIT_REFUSED);
      expect(opened.n, 'no browser session was opened').toBe(0);
      expect(out.file).toBeNull();
      expect(readdirSync(dir)).toEqual([]);
      expect(lines.join('\n')).toMatch(/--baseline .*nope\.json could not be read/);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });
  it('a baseline that is not a sweep file is refused the same way', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'vs-base-bad-'));
    try {
      const bad = join(dir, 'bad.json'); writeFileSync(bad, '{"locations": 3}');
      const opened = { n: 0 };
      const out = await run(dir, ['--baseline', bad], 10, [], opened);
      expect(out.exitCode).toBe(EXIT_REFUSED);
      expect(opened.n).toBe(0);
      const junk = join(dir, 'junk.json'); writeFileSync(junk, 'not json');
      expect((await run(dir, ['--baseline', junk], 10, [], opened)).exitCode).toBe(EXIT_REFUSED);
      expect(opened.n).toBe(0);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });
  it('a valid baseline whose crowd drifted adds the POPULATION MISMATCH note to the location and leaves the exit code 0; a matching one adds none', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'vs-base-drift-'));
    const baseDir = mkdtempSync(join(tmpdir(), 'vs-base-first-'));
    try {
      const first = await run(baseDir, [], 10, [], { n: 0 });
      expect(first.exitCode).toBe(0);
      expect(first.file!.locations[0].aggregate.population.serverObjectDrawsMean, 'the fake frames did carry a pass').toBe(10);

      const matchLines: string[] = [];
      const same = await run(dir, ['--baseline', first.path!], 10, matchLines, { n: 0 });
      expect(same.exitCode).toBe(0);
      expect(same.file!.locations[0].notes.filter((n) => n.includes('POPULATION MISMATCH'))).toEqual([]);
      expect(matchLines.join('\n')).toContain('population outside the backdrop pass matches');

      const driftLines: string[] = [];
      const opened = { n: 0 };
      const drift = await run(dir, ['--baseline', first.path!], 60, driftLines, opened);
      expect(opened.n, 'a readable baseline lets the sweep run').toBe(1);
      expect(drift.exitCode, 'a mismatch is a footnote, not an untrusted run').toBe(0);
      const notes = drift.file!.locations[0].notes.filter((n) => n.includes('POPULATION MISMATCH'));
      expect(notes.length).toBeGreaterThan(0);
      expect(notes[0]).toContain('server-object draws per pose outside the backdrop pass: 10.0 in the baseline, 60.0 here');
      expect(driftLines.join('\n')).toContain('POPULATION MISMATCH');
      expect(driftLines.join('\n')).not.toContain('matches');
    } finally { rmSync(dir, { recursive: true, force: true }); rmSync(baseDir, { recursive: true, force: true }); }
  });
});

describe('--doorway dry puts every doorway rule dry, the planes stage included (review 312b F1)', () => {
  // runs the real page task against a fake window; the task throws after the dry calls (no real sweep page), which is all this needs
  const run = async (doorway: 'keep' | 'dry'): Promise<string[]> => {
    const calls: string[] = [];
    const rec = (n: string) => (...a: unknown[]) => { calls.push(`${n}(${a.map(String).join(',')})`); return { ok: true }; };
    const acDebug: Record<string, unknown> = {};
    for (const n of ['setDoorwayFlood', 'setDoorClose', 'setDoorwayQuery', 'setDoorwayPlanes', 'setBackdropClip', 'setDoorwayQuerySuspend']) acDebug[n] = rec(n);
    const win = { acDebug, __ac: { sceneManager: { renderer: {}, scene: {} } }, __visSweep: undefined as unknown };
    const fn = new Function('window', 'requestAnimationFrame', `return ${installTask({ naive: false, pixel: false, doorway })}`);
    try { await fn(win, (cb: () => void) => cb()); } catch { /* the sweep page itself is not built here */ }
    return calls;
  };
  it('dry sets the planes stage dry next to flood, rule 1 and rule 2; keep touches none of them', async () => {
    const dry = await run('dry');
    expect(dry).toContain('setDoorwayPlanes(true,true)');
    expect(dry).toContain('setDoorwayFlood(true,true)');
    expect(dry).toContain('setDoorClose(true,true)');
    expect(dry).toContain('setDoorwayQuery(true,true)');
    expect(dry, 'the backdrop clip is on by default, so a false-cull sweep must make it dry too').toContain('setBackdropClip(true,true)');
    const keep = await run('keep');
    expect(keep.filter((c) => c.startsWith('setDoorwayPlanes') || c.startsWith('setBackdropClip'))).toEqual([]);
  });
  it('dispose puts the planes override back to the page switch (null), like the other rules', () => {
    const calls: string[] = [];
    const acDebug: Record<string, unknown> = {};
    for (const n of ['setDoorwayFlood', 'setDoorClose', 'setDoorwayQuery', 'setDoorwayPlanes', 'setBackdropClip', 'setDoorwayQuerySuspend']) acDebug[n] = (...a: unknown[]) => { calls.push(`${n}(${a.map(String).join(',')})`); };
    new Function('window', `return ${DISPOSE_TASK}`)({ acDebug });
    expect(calls).toContain('setDoorwayPlanes(null)');
    expect(calls).toContain('setBackdropClip(null)');
  });
  it('the help text names the planes stage', () => {
    expect(readFileSync(join(__dirname, '../tools/visibility-sweep.ts'), 'utf8')).toMatch(/dry: flood, rule 1, rule 2, the planes stage and the indoor backdrop clip only tag/);
  });
});
