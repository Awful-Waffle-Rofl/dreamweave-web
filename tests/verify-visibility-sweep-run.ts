/**
 * The visibility sweep's per-location run: the smoke gate (a location is abandoned after 5 consecutive untrusted poses), trust decided per location,
 * the share of trusted poses, and the exit code, driven through a fake page that answers each page task with a canned capture.
 */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import {
  CAMERA_SIG_TASK, CAPTURE, DISPOSE_TASK, DOORWAY_TASK, EXIT_ABORTED, EXIT_UNTRUSTED, LOCATE_TASK, SMOKE_ABORT_POSES, parseArgs, repinCameraTask, runLocation, runSweep, setYawTask,
  type SweepDeps,
} from '../tools/visibility-sweep.ts';
import { parseTeleport, readPinsJs, type PerfPage, type PerfScenario } from '../tools/lib/perf-scenario.ts';
import { REASON, type SweepCapture, type SweepRound } from '../tools/lib/visibility-sweep-lib.ts';
import { TRUSTED_SHARE, formatLocationSummary } from '../tools/lib/visibility-sweep-report.ts';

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
  const codes = new Array(9).fill(0) as number[];
  for (const r of rows) codes[r[2]]++;
  return {
    round: { rows, codes, controls, pixel: null, fidelity: { real: 2, seq: 2, mismatch: 0 }, ms: 5, cpu: { meshes: 2, outsideNotSubmitted: 0 }, size: [100, 100], unresolved: 0, suspects: 0, judged: 2, samples: 4 },
    shadow: [], shadowDraws: 0,
    newObjects: [{ n: 'a', p: ['a'], c: 0, ck: '', k: 'S', i: 1, s: 0, pos: [0, 0, 0] }, { n: 'b', p: ['b'], c: 0, ck: '', k: 'S', i: 1, s: 0, pos: [0, 0, 0] }],
    newMaterials: [], subsystems: ['server'], framesAfter: 2, multiPass: false, indoorView: false, glErrors: 0, errors: [], camera: null, extraMainRenders: 3,
  };
}

/** A page whose capture N answers a bad capture when `isBad(N)`; every other task gets the canned answer a healthy page would give. */
function fakePage(isBad: (n: number) => boolean, log: { captures: number[]; disposed: number }): PerfPage {
  let lastCmd = '';
  const found = Array.from({ length: 12 }, (_, i) => ({ x: i * 6, z: 0, y: 50, cell: 0xa9b40001, lx: 20 + i * 6, ly: 40, road: i % 2, slope: 0 }));
  return {
    waitForTimeout: async () => undefined,
    evaluate: async (js: string): Promise<unknown> => {
      if (js === LOCATE_TASK) return { x: 100, z: 100, feetY: 50, offX: 0, offZ: 0, cellId: 0xa9b40001, inDungeon: false, loginComplete: true };
      if (js.startsWith('(async () => {')) return { doorway: {}, hasDoorwayRules: true };
      if (js.startsWith('(() => window.__visSweep.candidates(')) return { tested: 100, found };
      if (js.startsWith('window.acDebug.sendChat(')) { lastCmd = (JSON.parse(js.slice('window.acDebug.sendChat('.length, -1)) as string); return true; }
      if (js === readPinsJs()) { const t = parseTeleport(lastCmd); return { position: { cellId: t.cell, x: t.x, y: t.y } }; }
      if (js === repinCameraTask() || js.startsWith('window.acDebug.setPlayerYaw(')) return true;
      if (js === CAMERA_SIG_TASK) return { lb: 'x', m: [1, 2, 3], tele: false };
      if (js.startsWith('window.__visSweep.capture(')) { const n = Number(/capture\((\d+)\)/.exec(js)![1]); log.captures.push(n); return capture(isBad(n)); }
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
    expect(run.result).toMatchObject({ trusted: true, aborted: null, posesCaptured: 24, posesTrusted: 24, trustedShare: 1 });
    expect(run.result.poses.every((p) => p.trusted)).toBe(true);
    expect(lg.disposed).toBe(1);
  });
  it('a systematic control failure aborts the location after exactly 5 poses, names the problem and still disposes the page', async () => {
    const lg = { captures: [] as number[], disposed: 0 };
    const lines: string[] = [];
    const run = await runLocation(fakePage(() => true, lg), scenario, opts(), deps(lines));
    expect(SMOKE_ABORT_POSES).toBe(5);
    expect(lg.captures).toEqual([0, 1, 2, 3, 4]);
    expect(run.result.posesCaptured).toBe(5);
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
    expect(run.result.posesCaptured).toBe(24);
    expect(run.result.posesTrusted).toBe(16);
  });
  it('a few flaky poses leave the location trusted when at least 95% are fine, and they are left out of the numbers', async () => {
    const lg = { captures: [] as number[], disposed: 0 };
    const o = parseArgs(['--poses', '40', '--yaws', '4', '--no-pixel']);
    const run = await runLocation(fakePage((n) => n === 7 || n === 23, lg), scenario, o, deps([]));
    expect(run.result.posesCaptured).toBe(40);
    expect(run.result.trustedShare).toBeCloseTo(38 / 40, 6);
    expect(TRUSTED_SHARE).toBe(0.95);
    expect(run.result.trusted).toBe(true);
    expect(run.untrusted).toEqual([]);
    expect(run.result.notes.join(' ')).toContain('2 of 40 poses failed a control');
    expect(run.result.aggregate.posesOk).toBe(38);
  });
  it('more than 5% flaky poses (no 5 in a row) make the location untrusted without aborting it', async () => {
    const lg = { captures: [] as number[], disposed: 0 };
    const o = parseArgs(['--poses', '40', '--yaws', '4', '--no-pixel']);
    const run = await runLocation(fakePage((n) => n % 10 === 3, lg), scenario, o, deps([]));
    expect(run.result.aborted).toBeNull();
    expect(run.result.posesTrusted).toBe(36);
    expect(run.result.trusted).toBe(false);
    expect(run.untrusted.join(' ')).toContain('4 of 40 poses failed a control');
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
