/**
 * The cull rows of the perf-ablate catalog (doorway.cull.off, doorway.planes.off, backdrop.clip.off, interiors.far.off, doorway.doorclose.off), their `cull-rules` meter and the
 * report script (tools/perf-cull-report.py), run against fakes: the rows' page tasks are evaluated in a vm context whose `window` holds stub switches, the meter
 * against fake World / DoorwayCull / BackdropClip classes, the report on fixture JSON. Simulated clock only (a counter behind performance.now, a synchronous
 * requestAnimationFrame): nothing here waits for real time.
 */
import { describe, expect, it } from 'vitest';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';
import { ABLATIONS, ablationBaseParams, CULL_METER, judgeControl, fingerprintTask, type Ablation } from '../tools/lib/ablations.ts';

const ROWS = ['doorway.cull.off', 'doorway.planes.off', 'interiors.far.off', 'doorway.doorclose.off', 'backdrop.clip.off', 'doorway.query.off'] as const;
const row = (n: string): Ablation => { const a = ABLATIONS.find((x) => x.name === n); if (!a) throw new Error(n); return a; };

interface Fake { ctx: vm.Context; state: { doorway: boolean | null; planes: boolean | null; far: boolean | null; door: boolean | null; query: boolean | null; backdrop: boolean }; run: <T>(src: string) => Promise<T> }

/** A page whose switches behave like the real ones: an override (null: the page default, on) read by `on`, the rule's counter 0 while it is off. */
function fakePage(init: Partial<Fake['state']> = {}, drop: string[] = []): Fake {
  const state = { doorway: null as boolean | null, planes: null as boolean | null, far: null as boolean | null, door: null as boolean | null, query: null as boolean | null, backdrop: true, ...init };
  const on = (o: boolean | null): boolean => o ?? true;
  const pick = (k: 'doorway' | 'planes' | 'far' | 'door' | 'query') => (v?: boolean | null) => { if (v !== undefined) state[k] = v === null ? null : !!v; return { on: on(state[k]), override: state[k], gates: 12, closedGates: on(state[k]) ? 9 : 0, narrowedGates: on(state[k]) ? 3 : 0, droppedCells: on(state[k]) ? 8 : 0 }; };
  const acDebug: Record<string, unknown> = { setDoorwayCull: pick('doorway'), setDoorwayPlanes: pick('planes'), setFarInterior: pick('far'), setClosedDoorGate: pick('door'), setDoorwayQuery: pick('query') };
  for (const d of drop) delete acDebug[d];
  const world = {
    stats: { get doorwayCulled() { return on(state.doorway) ? 392 : 0; } },
    doorway: { stats: { get planesOpenings() { return on(state.doorway) && on(state.planes) ? 36 : 0; } } },
    backdrop: { get enabled() { return state.backdrop; }, get active() { return state.backdrop; }, stats: { partsCulled: 1900, blocksCulled: 250 } },
  };
  const instance: Record<string, unknown> = { world, setBackdropClip: (v: boolean) => { state.backdrop = v; } };
  if (drop.includes('setBackdropClip')) delete instance.setBackdropClip;
  const ctx: Record<string, unknown> = { performance: { now: () => 0 }, requestAnimationFrame: (cb: () => void) => cb() };
  ctx.window = ctx; ctx.acDebug = acDebug;
  ctx.__ac = { acgl2: { enabled: true, debugInstance: () => instance } };
  vm.createContext(ctx);
  return { ctx, state, run: <T>(src: string) => new Promise<T>((res) => res(vm.runInContext(src, ctx) as T)) };
}

type Key = 'doorway' | 'planes' | 'far' | 'door' | 'query';
const KEY: Record<string, Key> = { 'doorway.cull.off': 'doorway', 'doorway.planes.off': 'planes', 'interiors.far.off': 'far', 'doorway.doorclose.off': 'door', 'doorway.query.off': 'query' };

describe('cull rows: apply / revert / control against a fake page', () => {
  for (const name of ['doorway.cull.off', 'doorway.planes.off', 'interiors.far.off', 'doorway.doorclose.off', 'doorway.query.off']) {
    const a = row(name), k = KEY[name];
    it(`${name}: apply turns the rule off, revert restores a prior true, false and null`, async () => {
      for (const prior of [true, false, null] as const) {
        const f = fakePage({ [k]: prior });
        const info = await f.run<{ wasOn: boolean; was: boolean | null }>(a.apply);
        expect(f.state[k]).toBe(false);
        expect(info.was).toBe(prior);
        const back = await f.run<{ restored: boolean }>(a.revert);
        expect(f.state[k]).toBe(prior);
        expect(back.restored).toBe(true);
      }
    });
    it(`${name}: a second apply answers already and keeps the first found state; the control reads above 0 on and 0 off`, async () => {
      const f = fakePage({ [k]: true });
      const base = await f.run<number>(a.control.observe);
      expect(base).toBeGreaterThan(0);
      await f.run(a.apply);
      const again = await f.run<{ already?: boolean }>(a.apply);
      expect(again.already).toBe(true);
      const off = await f.run<number>(a.control.observe);
      expect(off).toBe(0);
      expect(judgeControl(a.control.expect, [base, base], [off, off]).ok).toBe(true);
      await f.run(a.revert);
      expect(f.state[k]).toBe(true);
    });
    it(`${name}: a rule found off does not throw (review F2); the control reads 0 in base and refuses the row as vacuous`, async () => {
      const f = fakePage({ [k]: false });
      const info = await f.run<{ wasOn: boolean }>(a.apply);
      expect(info.wasOn).toBe(false);
      const base = await f.run<number>(a.control.observe);
      expect(base).toBe(0);
      const verdict = judgeControl(a.control.expect, [base, base], [0, 0]);
      expect(verdict.ok).toBe(false);
      expect(verdict.vacuous).toBe(true);
    });
  }

  it('doorway.planes.off opens its base arm with the planes stage ON (the stage is off by default, so the row would otherwise be vacuous); the cull row needs no param', () => {
    expect(ablationBaseParams(['doorway.planes.off'])).toEqual([['doorwayplanes', '1']]);
    expect(ablationBaseParams(['doorway.cull.off'])).toEqual([]);
    expect(ablationBaseParams(['doorway.planes.off', 'doorway.cull.off'])).toEqual([['doorwayplanes', '1']]);
  });

  it('a page without the switch throws at apply and the message names it', async () => {
    await expect(fakePage({}, ['setDoorwayCull']).run(row('doorway.cull.off').apply)).rejects.toThrow(/setDoorwayCull/);
    await expect(fakePage({}, ['setDoorwayPlanes']).run(row('doorway.planes.off').apply)).rejects.toThrow(/setDoorwayPlanes/);
    await expect(fakePage({}, ['setFarInterior']).run(row('interiors.far.off').apply)).rejects.toThrow(/setFarInterior/);
    await expect(fakePage({}, ['setClosedDoorGate']).run(row('doorway.doorclose.off').apply)).rejects.toThrow(/setClosedDoorGate/);
    await expect(fakePage({}, ['setBackdropClip']).run(row('backdrop.clip.off').apply)).rejects.toThrow(/setBackdropClip/);
  });

  it('backdrop.clip.off: apply switches the clip off and revert restores the state it FOUND (review F8), on or off', async () => {
    const a = row('backdrop.clip.off');
    for (const prior of [true, false]) {
      const f = fakePage({ backdrop: prior });
      const info = await f.run<{ was: boolean; wasOn: boolean }>(a.apply);
      expect(info.was).toBe(prior);
      expect(info.wasOn).toBe(prior);
      expect(f.state.backdrop).toBe(false);
      const back = await f.run<{ restored: boolean }>(a.revert);
      expect(f.state.backdrop).toBe(prior);
      expect(back.restored).toBe(true);
    }
    const f = fakePage({ backdrop: true });
    expect(await f.run<number>(a.control.observe)).toBeGreaterThan(0);
    await f.run(a.apply);
    expect(await f.run<number>(a.control.observe)).toBe(0);
  });

  it('all six rows add work, name the cull meter, and the fingerprint carries the three new switches', async () => {
    for (const n of ROWS) { expect(row(n).addsWork).toBe(true); expect(row(n).meter?.name).toBe('cull-rules'); }
    const f = fakePage();
    const c = f.ctx as Record<string, unknown>;
    (c.__ac as Record<string, unknown>).sceneManager = { scene: { traverse: () => {} }, renderer: {}, frameHook: null };
    const fp = await f.run<{ handles: Record<string, string> }>(fingerprintTask());
    expect(fp.handles['acDebug.doorwayCull']).toBe('null');
    expect(fp.handles['acDebug.doorwayPlanes']).toBe('null');
    expect(fp.handles['acgl2.backdropClip']).toBe('true');
    expect(fp.handles['acDebug.closedDoorGate']).toBe('null');
    await f.run(row('doorway.cull.off').apply);
    expect((await f.run<{ handles: Record<string, string> }>(fingerprintTask())).handles['acDebug.doorwayCull']).toBe('false');
    await f.run(row('doorway.doorclose.off').apply);
    expect((await f.run<{ handles: Record<string, string> }>(fingerprintTask())).handles['acDebug.closedDoorGate']).toBe('false');
  });
});

/** Fake World / DoorwayCull / BackdropClip classes: the real method names on real prototypes, a synchronous frame that calls them, a clock that moves 0.5 per read. */
function fakeMeterPage(): { run: <T>(src: string) => Promise<T>; protos: Record<string, unknown>; orig: Record<string, unknown>; calls: { cull: number; sph: number } } {
  const calls = { cull: 0, sph: 0 };
  class Doorway { active = true; stats = {}; update(): boolean { return true; } cullSphere(..._a: unknown[]): boolean { calls.sph++; return false; } cullBox(..._a: unknown[]): boolean { return false; } }
  class Backdrop { active = true; stats = { partsTested: 10, partsCulled: 6, blocksTested: 5, blocksCulled: 2 }; prepare(): boolean { return true; } }
  class World {
    stats = { partsTested: 100, partsDrawn: 60, records: 40, alphaRecords: 2, blocksDrawn: 9, doorwayTested: 30, doorwayCulled: 12 };
    doorway = new Doorway(); backdrop = new Backdrop();
    cull(): void { calls.cull++; this.doorway.update(); this.backdrop.prepare(); for (let i = 0; i < 40; i++) this.doorway.cullSphere(1, 2, true, [0, 0, 0, 1]); this.doorway.cullBox(1, 2, new Array(24).fill(0)); }
  }
  const world = new World();
  let clock = 0, game = 0;
  const ctx: Record<string, unknown> = { performance: { now: () => (clock += 0.5) }, requestAnimationFrame: (cb: () => void) => { game++; world.cull(); cb(); } };
  ctx.window = ctx;
  ctx.__ac = { acgl2: { debugInstance: () => ({ world }) }, get framePhases() { return { frames: game }; } };
  vm.createContext(ctx);
  const protos = { World: World.prototype, Doorway: Doorway.prototype, Backdrop: Backdrop.prototype };
  const orig = { cull: World.prototype.cull, update: Doorway.prototype.update, cullSphere: Doorway.prototype.cullSphere, cullBox: Doorway.prototype.cullBox, prepare: Backdrop.prototype.prepare };
  return { run: <T>(src: string) => new Promise<T>((res) => res(vm.runInContext(src, ctx) as T)), protos, orig, calls };
}

describe('cull-rules meter: nothing is wrapped while the slice is timed (review F1)', () => {
  it('install leaves every prototype method untouched, so the timed frames run the shipped code in both arms', async () => {
    const m = fakeMeterPage();
    await m.run(CULL_METER.install);
    const p = m.protos as { World: World_; Doorway: Doorway_; Backdrop: Backdrop_ };
    expect(p.World.cull).toBe(m.orig.cull);
    expect(p.Doorway.update).toBe(m.orig.update);
    expect(p.Doorway.cullSphere).toBe(m.orig.cullSphere);
    expect(p.Doorway.cullBox).toBe(m.orig.cullBox);
    expect(p.Backdrop.prepare).toBe(m.orig.prepare);
    expect(Object.prototype.hasOwnProperty.call(p.Doorway, 'cullSphere')).toBe(true); // class methods are own: nothing replaced them
    await m.run(CULL_METER.read);
  });

  it('read runs the untimed probe, answers per-cull numbers and leaves every prototype exactly as it found it', async () => {
    const m = fakeMeterPage();
    await m.run(CULL_METER.install);
    const r = await m.run<Record<string, number>>(CULL_METER.read);
    const p = m.protos as { World: World_; Doorway: Doorway_; Backdrop: Backdrop_ };
    expect(p.World.cull).toBe(m.orig.cull);
    expect(p.Doorway.update).toBe(m.orig.update);
    expect(p.Doorway.cullSphere).toBe(m.orig.cullSphere);
    expect(p.Doorway.cullBox).toBe(m.orig.cullBox);
    expect(p.Backdrop.prepare).toBe(m.orig.prepare);
    expect(r.cullCalls).toBe(57);
    expect(r.cullCallsPerGameFrame).toBe(1);
    expect(r.partsTested).toBe(100);
    expect(r.doorwayCulled).toBe(12);
    expect(r.records).toBe(42);
    expect(r.cullMs).toBeGreaterThan(0);
    expect(r.doorwayUpdateMs).toBeGreaterThan(0);
    expect(r.backdropPrepareMs).toBeGreaterThan(0);
    expect(r.backdropPartsCulled).toBe(6);
    expect(r.judgeSamples).toBe(96 + 3); // 96 sphere argument sets kept; the single box call per cull gives the rest within the sample frames
    expect(r.judgeSphereNsPerCall).toBeGreaterThan(0);
    expect(await m.run(CULL_METER.read)).toBe(null); // a second read finds no mark
  });

  it('install without an acgl2 world throws and names it', async () => {
    await expect(Promise.resolve().then(() => vm.runInNewContext(CULL_METER.install, { window: {}, performance: { now: () => 0 } }))).rejects.toThrow(/no acgl2 world/);
  });
});
interface World_ { cull: unknown }
interface Doorway_ { update: unknown; cullSphere: unknown; cullBox: unknown }
interface Backdrop_ { prepare: unknown }

describe('perf-cull-report.py: refused rows, null meter readings, sign and the neutral rule', () => {
  const py = spawnSync('python3', ['-I', '-c', 'import sys; print(sys.version_info[0])'], { encoding: 'utf8' });
  const havePython = py.status === 0 && py.stdout.trim() === '3';
  const script = resolve(fileURLToPath(new URL('.', import.meta.url)), '..', 'tools', 'perf-cull-report.py');

  const frame = (work: number, gpu: number) => ({ cost: { render: work, 'render.acgl2': work / 2, gpuMs: gpu, rafIntervalMs: 16.7 }, context: { acgl2Draws: 1000, acgl2GlCalls: 2000 } });
  const slice = (kind: string, cycle: number, ablation: string | null, work: number, gpu: number, meter: unknown) => ({
    step: { cycle, kind, ...(ablation ? { ablation } : {}) }, frames: [frame(work, gpu), frame(work, gpu), frame(work, gpu)], meters: { 'cull-rules': meter },
  });

  function fixture(): string {
    const dir = mkdtempSync(join(tmpdir(), 'cullrep-'));
    mkdirSync(dir, { recursive: true });
    const recs: unknown[] = [];
    // The FIRST row is refused (no phases key at all), as a vacuous first row is in a real run.
    recs.push(slice('base', 0, null, 3, 5, null), slice('ablation', 0, 'refused.row', 2, 4, null));
    for (let c = 0; c < 8; c++) {
      const j = c % 2 === 0 ? 0.05 : -0.05;
      recs.push(slice('base', c + 1, null, 3 + j, 5, c === 2 ? null : { cullMs: 1.0 }), slice('ablation', c + 1, 'good.row', 3 + j - 0.5, 5, { cullMs: 0.6 }));
      recs.push(slice('base', c + 1, null, 3 + j, 5, { cullMs: 1.0 }), slice('ablation', c + 1, 'neutral.row', 3 + j + (c % 2 === 0 ? 0.3 : -0.3), 5, { cullMs: 1.0 }));
    }
    const ablations = {
      'refused.row': { refused: true, reason: 'control failed: vacuous', control: { ok: false, reason: 'vacuous: the base quantity was 0', quantity: 'q' } },
      'good.row': { refused: false, control: { ok: true, reason: 'ok', quantity: 'q' }, phases: { render: {} } },
      'neutral.row': { refused: false, control: { ok: true, reason: 'ok', quantity: 'q' }, phases: { render: {} } },
    };
    writeFileSync(join(dir, 'ablate.json'), JSON.stringify({ label: 'fx', scenario: 's', renderer: { gpu: 'fake' }, ablations }));
    writeFileSync(join(dir, 'records.json'), JSON.stringify(recs));
    return dir;
  }

  it.skipIf(!havePython)('prints REFUSED for a refused first row without numbers, keeps the OFF-minus-ON sign, and reads a zero-mean delta as neutral', () => {
    const dir = fixture();
    try {
      const out = join(dir, 'out.json');
      const r = spawnSync('python3', ['-I', script, dir, '--json', out], { encoding: 'utf8' });
      expect(r.status, r.stderr).toBe(0);
      expect(r.stdout).toMatch(/-- refused\.row .*\n\s+REFUSED \(control failed: vacuous\)/);
      const j = JSON.parse(readFileSync(out, 'utf8'))[0].rows;
      expect(j['refused.row'].refused).toBe(true);
      expect(Object.keys(j['refused.row'].metrics)).toHaveLength(0);
      const cpu = j['good.row'].metrics.cpu;
      expect(cpu.offMinusOn).toBeCloseTo(-0.5, 6); // OFF minus ON: the ablated arm is 0.5 ms faster, so the delta is negative
      expect(cpu.significant).toBe(true);
      expect(j['neutral.row'].metrics.cpu.offMinusOn).toBeCloseTo(0, 6);
      expect(j['neutral.row'].metrics.cpu.significant).toBe(false);
      // a null meter reading in one pair is dropped from both arms, not misaligned and not a crash
      expect(j['good.row'].meter.cullMs.on).toBeCloseTo(1.0, 6);
      expect(j['good.row'].meter.cullMs.off).toBeCloseTo(0.6, 6);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  it.skipIf(!havePython)('the t quantile never narrows an interval: tq(22) >= 2.074 (review F6), 1.96 beyond df 60', () => {
    const code = `import importlib.util,sys\nspec=importlib.util.spec_from_file_location('r', ${JSON.stringify(script)})\nm=importlib.util.module_from_spec(spec)\nspec.loader.exec_module(m)\nprint(m.tq(22), m.tq(45), m.tq(15), m.tq(100))`;
    const r = spawnSync('python3', ['-I', '-c', code], { encoding: 'utf8' });
    expect(r.status, r.stderr).toBe(0);
    const [a, b, c, d] = r.stdout.trim().split(/\s+/).map(Number);
    expect(a).toBeGreaterThanOrEqual(2.074);
    expect(b).toBeGreaterThanOrEqual(2.014);
    expect(c).toBeCloseTo(2.131, 3);
    expect(d).toBe(1.96);
  });
});
