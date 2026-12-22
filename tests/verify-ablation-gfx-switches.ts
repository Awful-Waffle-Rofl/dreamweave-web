/**
 * Registry check: no perf ablation may name a `__ac.gfxDebug` switch that nothing registers. An ablation whose switch is gone throws on the
 * live page (the page answers `false` to an unknown name), so a feature deleted from the gfx pipeline must take its ablation with it.
 * The names are read out of each ablation's page-side source (apply, revert, control), and each must be accepted by `gfxDebug.set` on a real
 * install of the shipped features (GFX_FEATURES) plus the switches install.ts registers itself.
 * The same holds for the gfx-ab harness: HARNESS_DEBUG (applied to every capture, so one dead key fails them all),
 * DEBUG_DEFAULTS (what a reset restores) and the `debug` of every variant gfx-ab-lib knows. Every row of every gfx-ab expectation table
 * must name captures variantSpec accepts, and a `fx:<effect>` capture must name an effect an installed feature still implements.
 */
import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { ABLATIONS } from '../tools/lib/ablations.ts';
import { EXPECT_TABLES } from '../tools/lib/gfx-ab-expect/index.ts';
import { DEBUG_DEFAULTS, HARNESS_DEBUG, variantSpec } from '../tools/lib/gfx-ab-lib.ts';
import { GFX_DEBUG_TOOLS, GFX_FEATURES, installEnhancedGraphics, type GfxDebugTools } from '../packages/renderer/src/dreamweave/gfx/install.js';
import { NO_EFFECTS, type GfxController, type GfxState } from '../packages/renderer/src/dreamweave/gfx/contract.js';

/** `g.set('name'` / `gfxDebug.set('name'` call sites, and `['name', 'someFlag']` switch pairs handed to a helper. */
function switchNames(src: string): string[] {
  const out = new Set<string>();
  for (const m of src.matchAll(/\bset\(\s*['"]([A-Za-z][A-Za-z0-9]*)['"]/g)) out.add(m[1]);
  for (const m of src.matchAll(/\[\s*\[\s*['"]([A-Za-z][A-Za-z0-9]*)['"]\s*,\s*['"][A-Za-z0-9]*Enabled['"]/g)) out.add(m[1]);
  return [...out];
}

/**
 * The same call sites with the value each one hands the switch: a literal `true` / `false` or number (a `debugValue` switch takes a finite number and refuses a boolean), `true` for the pair form
 * and for a value the source computes (`g.set('x', rec.was)`), which only a boolean switch is given.
 */
function switchCalls(src: string): { name: string; value: boolean | number }[] {
  const out = new Map<string, { name: string; value: boolean | number }>();
  for (const m of src.matchAll(/\bset\(\s*['"]([A-Za-z][A-Za-z0-9]*)['"]\s*(?:,\s*(true|false|-?\d+(?:\.\d+)?)\s*\))?/g)) {
    const lit = m[2];
    const value: boolean | number = lit === undefined || lit === 'true' ? true : lit === 'false' ? false : Number(lit);
    out.set(`${m[1]}=${String(value)}`, { name: m[1], value });
  }
  for (const n of switchNames(src)) if (![...out.values()].some((c) => c.name === n)) out.set(`${n}=true`, { name: n, value: true });
  return [...out.values()];
}

function install(): { dbg: GfxDebugTools; uninstall: () => void } {
  const state: GfxState = { chosen: 'classic', active: 'classic', effects: NO_EFFECTS, chosenEffects: NO_EFFECTS };
  const controller: GfxController = {
    get: () => state, subscribe: () => () => {}, setPreset: () => {}, setEffects: () => {}, shed: () => false, restore: () => false,
  };
  const bag: Record<string, unknown> = {};
  const inst = installEnhancedGraphics({
    sceneManager: { frameHook: null, frameShed: null },
    controller, debugBag: bag, features: GFX_FEATURES,
  });
  return { dbg: bag[GFX_DEBUG_TOOLS] as GfxDebugTools, uninstall: () => inst.uninstall() };
}

describe('ablations name only gfxDebug switches that are registered', () => {
  it('the name extractor finds the call forms the catalog uses (so an empty scan cannot pass vacuously)', () => {
    expect(switchNames(`g.set('shadowIndoorSkip', false)`)).toEqual(['shadowIndoorSkip']);
    expect(switchNames(`const sw = [['fooLights', 'fooEnabled']]`)).toEqual(['fooLights']);
    const all = ABLATIONS.flatMap((a) => switchNames(`${a.apply}\n${a.revert}\n${a.control.observe}`));
    expect(all).toContain('shadowIndoorSkip');
  });

  it('the call scan reads the value each ablation gives a switch (a numeric switch is probed with its own number)', () => {
    const byName = (n: string) => ABLATIONS.find((a) => a.name === n)!;
    const calls = (n: string) => switchCalls(`${byName(n).apply}\n${byName(n).revert}\n${byName(n).control.observe}`);
    expect(calls('shadows.fit.s2048')).toContainEqual({ name: 'shadowMapSize', value: 2048 });
    expect(calls('shadows.fit.r48')).toContainEqual({ name: 'shadowReach', value: 48 });
    expect(calls('shadows.fit.legacy')).toContainEqual({ name: 'shadowLegacyFit', value: true });
  });

  it('control: the probe still fails an unknown switch name, whatever value it is given, and a numeric switch refuses a boolean', () => {
    const { dbg, uninstall } = install();
    try {
      expect(dbg.set('noSuchSwitchForTheAblationCheck', true)).toBe(false);
      expect(dbg.set('noSuchSwitchForTheAblationCheck', 48)).toBe(false);
      expect(dbg.set('shadowReach', 48)).toBe(true);
      expect(dbg.set('shadowReach', true)).toBe(false);
    } finally { uninstall(); }
  });

  it('every switch an ablation sets is accepted by gfxDebug.set on the shipped feature set', () => {
    const { dbg, uninstall } = install();
    try {
      const unknown: string[] = [];
      for (const a of ABLATIONS) {
        for (const c of switchCalls(`${a.apply}\n${a.revert}\n${a.control.observe}`)) if (!dbg.set(c.name, c.value)) unknown.push(`${a.name}: ${c.name}`);
      }
      expect(unknown).toEqual([]);
    } finally { uninstall(); }
  });
});

describe('the gfx-ab harness names only gfxDebug switches that are registered', () => {
  /** Every variant the lib can build: its presets, `fx:<effect>` and every literal `fx:` name its variantSpec branches on. */
  function variantNames(): string[] {
    const src = readFileSync(new URL('../tools/lib/gfx-ab-lib.ts', import.meta.url), 'utf8');
    const named = [...src.matchAll(/(?<!typeof )c === '(fx:[A-Za-z-]+)'/g)].map((m) => m[1]);
    return [...new Set(['classic', 'low', 'medium', 'high', ...named, ...Object.keys(NO_EFFECTS).map((e) => `fx:${e}`)])];
  }

  it('the variant scan finds the variants (so an empty scan cannot pass vacuously)', () => {
    const names = variantNames();
    expect(names).toEqual(expect.arrayContaining(['classic', 'fx:none', 'fx:high-shed']));
    for (const n of names) { try { variantSpec(n); } catch (e) { throw new Error(`variantSpec(${n}) threw: ${String(e)}`); } }
  });

  it('HARNESS_DEBUG (applied to every variant, classic included) is registered', () => {
    const { dbg, uninstall } = install();
    try {
      const unknown = Object.keys(HARNESS_DEBUG).map((n) => `HARNESS_DEBUG.${n}`)
        .filter((k) => !dbg.set(k.split('.')[1], true));
      expect(unknown).toEqual([]);
    } finally { uninstall(); }
  });

  it('every variant\'s debug switch is registered and has a default (a reset restores it)', () => {
    const { dbg, uninstall } = install();
    try {
      const bad: string[] = [];
      for (const v of variantNames()) {
        for (const [k, val] of Object.entries(variantSpec(v).debug)) {
          if (!(k in DEBUG_DEFAULTS)) bad.push(`${v}: ${k} has no default`);
          if (!dbg.set(k, val as boolean | number)) bad.push(`${v}: ${k} is not registered`);
        }
      }
      expect(bad).toEqual([]);
    } finally { uninstall(); }
  });

  it('every DEBUG_DEFAULTS entry is registered (a reset sets it)', () => {
    const { dbg, uninstall } = install();
    try {
      expect(Object.entries(DEBUG_DEFAULTS).filter(([k, v]) => !dbg.set(k, v)).map(([k]) => k)).toEqual([]);
    } finally { uninstall(); }
  });

  /**
   * The effect flags a shipped feature still implements: shadows, lights (the acgl2 lamp / torch glow), farShading (the full-resolution far terrain normals), hemi (the ambient tint), grade (the colour grade and HDR ceiling), aniso (the full mip chain), foliage (the wind sway and the alpha-to-coverage leaf edge), sky, clouds, skydetail, haze, horizon, playerRing (the ring and pool on the ground round the player), water and waterdetail (levels 1 and 2: flow and sky tint E11; sky reflection, ripples, glints, foam and depth tint E12; waterdetail picks level 2 in waterLevelOf, so it is an effect flag of the water feature) (GFX_FEATURES: shadows,
   * sunAim, glow, farShading, hemi, grade, water, mipChain, contactShadows, detailFade, foliage, hazeColour, clouds, skydetail, sky, clearNights, horizon, haze, playerRing). The other GfxEffects keys are panel keys with no installer (docs/acgl2-dropped-enhanced.md).
   * The length pin forces a look here when a feature is added or removed.
   */
  const LIVE_EFFECTS = ['shadows', 'lights', 'farShading', 'hemi', 'grade', 'aniso', 'foliage', 'sky', 'clouds', 'skydetail', 'haze', 'horizon', 'water', 'waterdetail', 'grass', 'playerRing', 'sunGlare', 'godRays', 'vividGrade', 'softGlow', 'multiPassAlpha', 'smoothAlphaTest'];

  it('every expectation-table row names captures that resolve, and fx:<effect> captures name a live effect', () => {
    expect(GFX_FEATURES.length).toBe(25); // the distance rule added installFogOrigin; multiPassAlpha added installMultiPassAlpha; softGlow added installSoftGlow; main added installGrass (W3 grass PoC); W4 added installGodRays, W2 added installSunGlare, W3 installPlayerRing, V4 added installDetailFade, V5 installFoliage, E14 installHazeColour, V3 installContactShadows, V1 installMipChain, E5 installGrade, E11 installWater
    const bad: string[] = [];
    let rows = 0;
    const seen = new Set<unknown>();
    for (const tables of Object.values(EXPECT_TABLES)) for (const t of tables) {
      if (seen.has(t)) continue;
      seen.add(t);
      for (const r of t.rows) {
        rows++;
        for (const c of [r.a ?? 'classic', r.b]) {
          try { variantSpec(c); } catch (e) { bad.push(`${t.id}: ${c} does not resolve`); continue; }
          const m = /^fx:([A-Za-z]+)/.exec(c);
          if (m && m[1] in NO_EFFECTS && !LIVE_EFFECTS.includes(m[1])) bad.push(`${t.id}: ${c} names dropped effect ${m[1]}`);
        }
      }
    }
    expect(rows).toBeGreaterThan(20);
    expect([...new Set(bad)]).toEqual([]);
  });
});
