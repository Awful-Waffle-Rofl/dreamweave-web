/**
 * Falling rain drops, wired into Acgl2: off is nothing; when the sheets give way to the drops and when they do not; failure, release, context loss; the dev switch.
 * The drops themselves (positions, GL state) are tests/verify-acgl2-rain-pass.ts.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { RainPass } from '../packages/acgl2/src/rain/RainPass.js';
import { RAIN_DEFAULTS } from '../packages/acgl2/src/rain/contract.js';
import { programSources } from '../packages/acgl2/src/shaders/index.js';
import { acgl2SearchFor, createAcgl2Handle, rainInput } from '../packages/renderer/src/dreamweave/acgl2/switch.ts';
import { programPlan } from '../packages/renderer/src/dreamweave/acgl2/programPlan.ts';
import { createGfxSettings } from '../packages/renderer/src/dreamweave/gfx/GfxSettings.js';
import { createRainDrops, rainDropsOn } from '../packages/renderer/src/dreamweave/gfx/rain.js';
import { rainRig, type RainRig } from './_harness/acgl2RainRig.ts';

const ON = { rain: RAIN_DEFAULTS };
const RETAIL = { pass0: ['base', 'backSheet', 'backOther'], pass1: ['frontSheet', 'frontOther'], drops: [], stray: [] };
const REPLACED = { pass0: ['base', 'backOther'], pass1: ['frontOther'], drops: [6000], stray: [] };
const seen = (x: ReturnType<RainRig['run']>) => ({ pass0: x.pass0, pass1: x.pass1, drops: x.drops, stray: x.stray });
/** Run frames until the program has linked and the drops draw. */
const linked = (t: RainRig) => { t.run(ON); return t.run(ON); };
const noCells = { ids: new Uint32Array(0), count: 0, has: () => false };
const cellFrame = (mode: 0 | 1 | 2, landscape: boolean) => ({ mode, frameNo: 1, landscape, drawn: noCells, rects: { ids: new Uint32Array(0), vals: new Float64Array(0), count: 0 }, openGate: noCells, pool: noCells }) as never;

afterEach(() => { vi.restoreAllMocks(); });

describe('off is nothing', () => {
  it('a frame with no `rain`, or `rain: null`, compiles no program and issues the calls of a frame without the key', () => {
    const a = rainRig(), b = rainRig();
    for (let i = 0; i < 3; i++) {
      const absent = a.run(), nul = b.run({ rain: null });
      expect(seen(absent)).toEqual(RETAIL);
      expect(nul.names).toEqual(absent.names);
      expect(b.sky.stats.draws).toEqual(a.sky.stats.draws);
    }
    for (const t of [a, b]) {
      expect(t.r.fake.shaderSources().some((s) => s.includes('u_rainWrap'))).toBe(false);
      expect(t.r.fake.count('drawArraysInstanced')).toBe(0);
      expect(t.r.a.rainStats).toBeNull();
      expect(t.r.a.rainFailure).toBeNull();
    }
    expect(a.r.fake.created('program')).toHaveLength(b.r.fake.created('program').length);
    expect(programSources({ partsPerRow: 256, surfacesPerRow: 512, multiDraw: true }).some((s) => s.name === 'rain')).toBe(false);
  });
});

describe('the sheets and the drops', () => {
  it('while the program is still linking both sheets draw and there are no drops', () => {
    let done = true;
    const t = rainRig({ extensions: ['KHR_parallel_shader_compile'], completion: () => done });
    done = false;
    for (let i = 0; i < 4; i++) expect(seen(t.run(ON))).toEqual(RETAIL);
    done = true;
    expect(seen(t.run(ON))).toEqual(REPLACED);
  });
  it('linked: neither sheet draws in either pass, one instanced draw comes in pass 1, the other weather objects still draw', () => {
    const t = rainRig();
    const programs = t.r.fake.created('program').length;
    expect(seen(t.run(ON))).toEqual(RETAIL); // the first frame only starts the link
    expect(t.r.fake.created('program')).toHaveLength(programs + 1);
    expect(seen(t.run(ON))).toEqual(REPLACED);
    expect(t.r.a.rainStats).toEqual({ drops: 6000, draws: 1, amount: 1, replacing: true, coverRecords: 0, coverDraws: 1 });
  });
  it('the drop count follows the sheets\' opacity, and a group that does not rain draws none', () => {
    const t = rainRig();
    linked(t);
    for (const [group, drops, amount] of [[2, [3000], 0.5], [4, [4200], 0.7], [3, [], 0], [1, [], 0], [0, [6000], 1], [-1, [], 0]] as const) {
      t.input.dayGroup = group;
      const got = t.run(ON);
      expect(got.drops, `group ${group}`).toEqual(drops);
      expect(t.sky.rainAmount, `group ${group}`).toBeCloseTo(amount, 6);
      expect(got.pass0).not.toContain('backSheet');
    }
  });
  it('indoors looking out, the back sheet draws through the window and there are no drops; back outside the drops return', () => {
    const t = rainRig();
    linked(t);
    t.input.playerOutside = false;
    expect(seen(t.run(ON))).toEqual({ pass0: ['base', 'backSheet', 'backOther'], pass1: [], drops: [], stray: [] });
    expect(t.r.a.rainStats).toMatchObject({ drops: 0, draws: 0, replacing: false });
    t.input.playerOutside = true;
    expect(seen(t.run(ON))).toEqual(REPLACED);
  });
  it('weather off and a sealed view draw no drops', () => {
    const t = rainRig();
    linked(t);
    t.input.weatherEnabled = false;
    expect(seen(t.run(ON))).toEqual({ pass0: ['base'], pass1: [], drops: [], stray: [] });
    t.input.weatherEnabled = true;
    t.r.a.setCellFrame(cellFrame(2, false));
    expect(seen(t.run(ON))).toEqual({ pass0: [], pass1: [], drops: [], stray: [] });
    expect(t.r.a.rainStats).toMatchObject({ replacing: false });
    t.r.a.clearCellFrame();
    expect(seen(t.run(ON))).toEqual(REPLACED);
    t.r.a.beginFrame(t.frameWith({ ...ON, sky: undefined }));
    expect(t.r.a.rainStats).toMatchObject({ drops: 0, replacing: false });
  });
  it('a sky probe\'s draw leaves the sheets out too while the drops stand in', () => {
    const t = rainRig();
    const probe = { host: t.r.a as never, excludeWeather: false, starPixelRatio: 0 };
    t.run();
    expect(t.sky.draw(0, probe)).toBe(3);
    linked(t);
    expect(t.sky.draw(0, probe)).toBe(2);
  });
});

describe('failure', () => {
  const warned = () => vi.spyOn(console, 'warn').mockImplementation(() => {});
  const rainWarnings = (w: ReturnType<typeof warned>) => w.mock.calls.filter((c) => String(c[0]).includes('rain')).length;

  it('a link failure: one warning, the sheets for good, the world healthy', () => {
    const w = warned();
    const t = rainRig({ failLinkContaining: 'u_rainWrap' });
    for (let i = 0; i < 5; i++) expect(seen(t.run(ON))).toEqual(RETAIL);
    t.run(); t.run(ON);
    expect(seen(t.run(ON))).toEqual(RETAIL);
    expect(rainWarnings(w)).toBe(1);
    expect(t.r.a.rainFailure).not.toBeNull();
    expect(t.r.a.health.ok).toBe(true);
  });
  for (const method of ['stage', 'draw'] as const) it(`a throwing ${method}: one warning, the sheets back, the world healthy`, () => {
    const w = warned();
    const t = rainRig();
    linked(t);
    vi.spyOn(RainPass.prototype, method).mockImplementation(() => { throw new Error('boom'); });
    t.run(ON); // the frame that fails
    for (let i = 0; i < 3; i++) expect(seen(t.run(ON))).toEqual(RETAIL);
    expect(rainWarnings(w)).toBe(1);
    expect(t.r.a.rainFailure).toContain('boom');
    expect(t.r.a.health.ok).toBe(true);
    expect(t.r.a.rainStats).toBeNull();
  });
});

describe('release and restore', () => {
  it('on, off, on: the program and the vertex array are released and made again, with the sheets in between', () => {
    const t = rainRig();
    t.run(); // the sky and the world make their own objects first
    linked(t);
    const made = t.r.fake.created('program').length, vaos = t.r.fake.created('vao').length;
    const deleted = t.r.fake.deleted('program').length, deletedVaos = t.r.fake.deleted('vao').length;
    expect(seen(t.run())).toEqual(RETAIL);
    expect(t.r.fake.deleted('program')).toHaveLength(deleted + 1);
    expect(t.r.fake.deleted('vao')).toHaveLength(deletedVaos + 1);
    expect(t.r.a.rainStats).toBeNull();
    expect(seen(t.run(ON))).toEqual(RETAIL); // linking again
    expect(seen(t.run(ON))).toEqual(REPLACED);
    expect(t.r.fake.created('program')).toHaveLength(made + 1);
    expect(t.r.fake.created('vao')).toHaveLength(vaos + 1);
  });
  it('context loss and restore: the sheets until the program has linked again, and new GL objects', () => {
    const t = rainRig();
    linked(t);
    const made = t.r.fake.created('program').length;
    t.r.a.restoreContext();
    expect(t.r.a.finishPrograms()).toBeNull();
    expect(t.r.a.rainStats).toBeNull();
    const afterBase = t.r.fake.created('program').length;
    expect(afterBase).toBeGreaterThan(made);
    const first = t.run(ON);
    expect([first.pass0.includes('backSheet'), first.drops]).toEqual([true, []]);
    expect(t.r.fake.created('program')).toHaveLength(afterBase + 1);
    const from = t.r.fake.log.length;
    expect(t.run(ON).drops).toEqual([6000]);
    expect(t.r.fake.log.slice(from).filter((c) => c.name === 'createVertexArray')).toHaveLength(1);
  });
  it('context lost while the drops draw, switch off before the next frame: the sheets come back', () => {
    const t = rainRig();
    expect(seen(linked(t))).toEqual(REPLACED);
    t.r.a.restoreContext();
    expect(t.r.a.finishPrograms()).toBeNull();
    expect(seen(t.run())).toEqual(RETAIL);
  });
  it('dispose releases the drops', () => {
    const t = rainRig();
    linked(t);
    t.r.a.dispose();
    expect(t.r.a.rainStats).toBeNull();
    expect(t.sky.hideRainSheets).toBe(false);
  });
});

describe('when the drops are on', () => {
  const answers = (search: string) => { const k = createAcgl2Handle(search).knobs.rain; return [rainInput(k, false), rainInput(k, true)]; };
  it('the preset decides; ?acgl2rain=1 or 0 forces them either way; a player build ignores the address', () => {
    for (const s of ['?acgl2rain=1', '?acgl2rain=true', '?acgl2rain=ON', '?acgl2rain= yes ']) expect(answers(s), s).toEqual([RAIN_DEFAULTS, RAIN_DEFAULTS]);
    for (const s of ['?acgl2rain=0', '?acgl2rain=false', '?acgl2rain=OFF', '?acgl2rain=no']) expect(answers(s), s).toEqual([null, null]);
    for (const s of ['', '?acgl2rain', '?acgl2rain=', '?acgl2rain=2', acgl2SearchFor('?acgl2rain=1', false), acgl2SearchFor('?acgl2rain=0', false)]) expect(answers(s), s).toEqual([null, RAIN_DEFAULTS]);
  });
  it('an object forces them on and overrides the fields it names, and one object is reused', () => {
    const got = rainInput({ drops: 3000 }, false);
    expect(got).toEqual({ ...RAIN_DEFAULTS, drops: 3000 });
    expect(rainInput({ brightness: 0.5 }, true)).toBe(got);
    expect(got).toEqual({ ...RAIN_DEFAULTS, brightness: 0.5 });
    expect(rainInput({ cover: 0 }, false)?.cover).toBe(0);
    expect(rainInput({ drops: 10 }, false)?.cover).toBeUndefined(); // absent: on; a value left from the last knob must not stay
  });
  it('the program plan follows the same rule', () => {
    const plan = (rain: boolean | null, on: boolean) => programPlan({}, { grass: null, grassStyle: null, grassShadow: null, farScenery: false, rain }, false, on);
    expect([plan(true, false).rain, plan(null, true).rain]).toEqual([true, true]);
    for (const p of [plan(null, false), plan(false, true)]) expect(p).not.toHaveProperty('rain');
  });
  it('on for Low, Medium and High, never Classic, and it follows a preset change without asking the controller again', () => {
    expect((['classic', 'low', 'medium', 'high'] as const).map(rainDropsOn)).toEqual([false, true, true, true]);
    const real = createGfxSettings({ isSoftware: () => false, storage: null, url: '' });
    real.setPreset('classic', { persist: false });
    let gets = 0;
    const on = createRainDrops({ get: () => { gets++; return real.get(); }, subscribe: (fn) => real.subscribe(fn) });
    expect(on()).toBe(false);
    real.setPreset('low', { persist: false }); expect(on()).toBe(true);
    real.setPreset('classic', { persist: false }); expect(on()).toBe(false);
    expect(gets).toBe(1);
  });
});
