/**
 * Passive grass, host side (dreamweave/acgl2/grassHost.ts): the `?acgl2grass` knob grammar, the preset and effect gate, the numeric density, the frame input's `grass`, and the shipped installer.
 */
import { describe, expect, it } from 'vitest';
import { GRASS_DEFAULTS, GRASS_DEFAULT_STYLE, GRASS_STYLES, grassInputForStyle } from '@ac/acgl2/grass/contract.js';

/** The shipped look's input at `timeSec` (the default style's table row). */
const shipped = (timeSec: number): object => ({ ...grassInputForStyle(GRASS_DEFAULT_STYLE, { ...GRASS_DEFAULTS, timeSec }), receiveShadow: false }); // the `shadows` effect is not in these frames: the receiver is not asked for
import { createGrassRecord } from '@ac/world-geom/records/grass.js';
import { acgl2GrassFromSearch, createAcgl2Handle } from '../packages/renderer/src/dreamweave/acgl2/switch.ts';
import { GRASS_HIGH_RADIUS_M, GrassHost, grassHost, installGrass } from '../packages/renderer/src/dreamweave/acgl2/grassHost.ts';
import { FrameInputBuilder } from '../packages/renderer/src/dreamweave/acgl2/frameInput.ts';
import { GFX_FEATURES } from '../packages/renderer/src/dreamweave/gfx/install.ts';
import { NO_EFFECTS, type GfxEffects, type GfxPreset } from '../packages/renderer/src/dreamweave/gfx/contract.ts';
import { presetEffects } from '../packages/renderer/src/dreamweave/gfx/GfxSettings.ts';
import { cameraRecordOf } from './_harness/cameraRecordOf.ts';

const fx = (grass: boolean): Readonly<GfxEffects> => ({ ...NO_EFFECTS, grass });
const frameOf = (h: GrassHost, active: GfxPreset, grass: boolean): void => h.frame({ effects: fx(grass) }, active);

describe('?acgl2grass grammar', () => {
  const table: Array<[string, boolean | number | null]> = [
    ['', null], ['?other=1', null], ['?acgl2grass', null], ['?acgl2grass=', null], ['?acgl2grass=maybe', null],
    ['?acgl2grass=1', true], ['?acgl2grass=on', true], ['?acgl2grass=TRUE', true], ['?acgl2grass=yes', true], ['?acgl2grass= on ', true],
    ['?acgl2grass=0', false], ['?acgl2grass=off', false], ['?acgl2grass=false', false], ['?acgl2grass=NO', false],
    ['?acgl2grass=2', 2], ['?acgl2grass=12.5', 12.5], ['?acgl2grass=.5', 0.5], ['?acgl2grass=1e1', 10],
    ['?acgl2grass=-3', null], ['?acgl2grass=0.0', null], ['?acgl2grass=NaN', null], ['?acgl2grass=Infinity', null], ['?acgl2grass=3x', null],
    ['?a=1&acgl2grass=off&b=2', false],
  ];
  for (const [search, want] of table) {
    it(`${JSON.stringify(search)} -> ${String(want)}`, () => { expect(acgl2GrassFromSearch(search)).toBe(want); });
  }
  it('the handle reads it once at creation', () => {
    expect(createAcgl2Handle('?acgl2grass=7').knobs.grass).toBe(7);
    expect(createAcgl2Handle().knobs.grass).toBeNull();
  });
});

describe('GrassHost gate', () => {
  it('Classic and Low get null for every knob and effect', () => {
    const h = new GrassHost({ record: createGrassRecord() });
    for (const p of ['classic', 'low'] as const) for (const g of [false, true]) for (const k of [null, true, false, 9] as const) {
      frameOf(h, p, g);
      expect(h.input(k, 1)).toBeNull();
    }
  });
  it('Medium and High with the effect off and no knob: null', () => {
    const h = new GrassHost({ record: createGrassRecord() });
    for (const p of ['medium', 'high'] as const) { frameOf(h, p, false); expect(h.input(null, 1)).toBeNull(); }
  });
  it('Medium and High: on with the effect on, or the knob on', () => {
    const h = new GrassHost({ record: createGrassRecord() });
    for (const p of ['medium', 'high'] as const) {
      frameOf(h, p, true); expect(h.input(null, 1)).not.toBeNull();
      frameOf(h, p, false); expect(h.input(true, 1)).not.toBeNull();
      frameOf(h, p, false); expect(h.input(4, 1)).not.toBeNull();
    }
  });
  it('a knob forced off beats the effect on', () => {
    const h = new GrassHost({ record: createGrassRecord() });
    frameOf(h, 'high', true);
    expect(h.input(false, 1)).toBeNull();
  });
  it('on: the defaults and the clock; a numeric knob sets the density only', () => {
    const h = new GrassHost({ record: createGrassRecord() });
    frameOf(h, 'medium', true);
    expect(GRASS_DEFAULT_STYLE).toBe(9); // ground cover: the owner's pick (procedural cards in patches) drawn the cheaper way
    expect(h.input(null, 12.5)).toEqual(shipped(12.5));
    expect(h.input(true, 13)).toEqual(shipped(13));
    expect(h.input(2.5, 14)).toEqual({ ...shipped(14), density: 2.5 });
    expect(h.input(true, 15)!.density).toBe(GRASS_STYLES[GRASS_DEFAULT_STYLE]!.density); // back from a numeric knob: the default again
  });
  it('at High the shipped look reaches 64 m (owner, 2026-12-31), at Medium its own 32; nothing else of it changes', () => {
    const h = new GrassHost({ record: createGrassRecord() });
    expect(GRASS_STYLES[GRASS_DEFAULT_STYLE]!.radiusM).toBe(32); expect(GRASS_HIGH_RADIUS_M).toBe(64);
    frameOf(h, 'high', true); expect(h.input(null, 1)).toEqual({ ...shipped(1), radiusM: 64 });
    frameOf(h, 'medium', true); expect(h.input(null, 2)).toEqual(shipped(2)); // High shed to Medium with grass kept by an override: back to the look's own
    frameOf(h, 'high', true); expect(h.input(null, 3, null, null, null, null, 20)!.radiusM).toBe(20); // the dev knob still wins
    h.endFrame(); frameOf(h, 'medium', true); expect(h.input(null, 4)!.radiusM).toBe(32);
  });
  it('the dev looks keep their own reach at High', () => {
    const h = new GrassHost({ record: createGrassRecord() });
    frameOf(h, 'high', true);
    GRASS_STYLES.forEach((d, i) => { if (i !== GRASS_DEFAULT_STYLE) expect(h.input(null, 1, i)!.radiusM, d.name).toBe(d.radiusM); });
    expect(h.input(null, 1, GRASS_DEFAULT_STYLE)!.radiusM).toBe(64);
  });
  it('the frame is spent after endFrame', () => {
    const h = new GrassHost({ record: createGrassRecord() });
    frameOf(h, 'high', true);
    h.endFrame();
    expect(h.input(true, 1)).toBeNull();
  });
  it('the effect is in the High preset only (owner ruling 2026-12-21)', () => {
    for (const p of ['classic', 'low', 'medium'] as const) expect(presetEffects(p).grass).toBe(false);
    expect(presetEffects('high').grass).toBe(true);
  });
});

describe('the frame input carries it', () => {
  const builder = (src: Partial<ConstructorParameters<typeof FrameInputBuilder>[0]>) =>
    new FrameInputBuilder({ camera: cameraRecordOf(), degMul: () => 0, degradeDistance: () => 50, landscapeTexScale: () => 2, anisotropy: () => 1, ...src });

  it('grass is null without a source, and the source gets the frame clock', () => {
    expect(builder({}).build(true).grass).toBeNull();
    const h = new GrassHost({ record: createGrassRecord() });
    frameOf(h, 'medium', true);
    const b = builder({ timeSec: () => 42, grass: (t) => h.input(null, t) });
    const g = b.build(true).grass;
    expect(g).not.toBeNull();
    expect(g!.timeSec).toBe(42);
    expect(g!.density).toBe(GRASS_STYLES[GRASS_DEFAULT_STYLE]!.density);
    h.endFrame();
    expect(b.build(true).grass).toBeNull();
  });
});

describe('installGrass', () => {
  it('is a shipped feature whose hook follows the ACTIVE preset and the effect, then clears', () => {
    expect(GFX_FEATURES).toContain(installGrass);
    const hooks: Array<{ id: string; before?: (c: never) => void; after?: () => void }> = [];
    const infos: string[] = [];
    let active: GfxPreset = 'classic';
    installGrass({ state: () => ({ active }), pipeline: { addFrameHook: (h: never) => { hooks.push(h); return () => {}; } }, debugInfo: (n: string) => { infos.push(n); return () => {}; } } as never);
    expect(hooks.map((h) => h.id)).toEqual(['grass']);
    expect(infos).toEqual(['grass']);
    const ctx = (grass: boolean) => ({ effects: fx(grass) }) as never;
    active = 'classic'; hooks[0].before!(ctx(false)); expect(grassHost.input(true, 1)).toBeNull(); hooks[0].after!();
    active = 'low'; hooks[0].before!(ctx(true)); expect(grassHost.input(true, 1)).toBeNull(); hooks[0].after!();
    active = 'high'; hooks[0].before!(ctx(true)); expect(grassHost.input(null, 1)).not.toBeNull();
    hooks[0].after!();
    expect(grassHost.input(true, 1)).toBeNull();
  });
});
