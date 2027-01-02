/**
 * Sun shadows on the passive grass (shaders/shadow.ts GLSL_SHADOW_RECEIVE_GRASS, GrassInput.receiveShadow, the program arming of ShadowPass.armProgram, the host's knob).
 *
 * What is pinned here is what vitest can run: the receiver-less programs are the programs that shipped before (golden hashes taken from origin/acgl2 c421728b2's own `grassProgramSources`, so
 * "grass costs what it did" is a fact about the text and not a comparison of a function with itself), the arithmetic of the receiver GLSL run on known inputs, and what the renderer hands the
 * GL on a frame that asks, a frame with no shadow, and a frame that does not ask. The shader's own pixels (a blade under a caster is darker, byte-identical with shadows off) are run on a real GL
 * context by tools/acgl2-gl-smoke.ts (scenario "grass shadow").
 */
import { preDistanceFog } from './_harness/preDistanceFog.ts';
import { createHash } from 'node:crypto';
import { describe, expect, it, vi } from 'vitest';
import { TEX_UNIT_SHADOW } from '../packages/acgl2/src/index.js';
import { GRASS_DEFAULTS, GRASS_STYLES, grassInputForStyle, type GrassInput } from '../packages/acgl2/src/grass/contract.js';
import { GRASS_ALL_PROGRAMS, grassProgramSources } from '../packages/acgl2/src/shaders/index.js';
import { GLSL_SHADOW_RECEIVE_GRASS } from '../packages/acgl2/src/shaders/shadow.js';
import { GrassHost } from '../packages/renderer/src/dreamweave/acgl2/grassHost.ts';
import { createGrassRecord } from '../packages/world-geom/src/records/grass.js';
import { glslFunction } from './_harness/glslEval.ts';
import { preAnchorGrass } from './_harness/preAnchorGrass.ts';
import { preGroundGrass } from './_harness/preGroundGrass.ts';
import { preGrowGrass } from './_harness/preGrowGrass.ts';
import { prePatchGrass } from './_harness/prePatchGrass.ts';
import { preGlowGrass } from './_harness/preGlowGrass.ts';
import { frame, rig } from './_harness/acgl2WorldRig.ts';
import { lookOfProgram } from './_harness/acgl2Looks.ts';
import { PLANT_BAKE_PER_FRAME } from '../packages/acgl2/src/grass/PlantPictures.js';
import { PLANT_LAYERS } from '../packages/acgl2/src/shaders/plantPictures.js';

/** The frames ground cover (the default look) takes to draw its plant pictures; it draws nothing before. */
const BAKE_FRAMES = Math.ceil(PLANT_LAYERS / PLANT_BAKE_PER_FRAME);

/** The glow edits (all four vertex stages), then the cards-in-patches edits (only the card vertex carries them): undone before every other helper. */
const unpatched = (name: string, vertex: string): string => { const v = preGlowGrass(vertex); return name === 'grassCard' ? prePatchGrass(v) : v; };
const sha = (s: string): string => createHash('sha256').update(s).digest('hex').slice(0, 16);

/** `<name> <vertex hash> <fragment hash> <vertex length>` of every grass program of origin/acgl2 c421728b2 (before the receiver existed), from `grassProgramSources(GRASS_ALL_PROGRAMS)`. */
const GOLDEN_BEFORE: Readonly<Record<string, readonly [string, string]>> = {
  grass: ['47d5b75836e0afb6', '29bcd48893e14ec6'],
  grassBlade: ['0d6dc5f21541e0bc', 'c231285b7d2d0006'],
  grassCard: ['68f9f18c3565c506', 'f511c4f05c2afa5a'],
  grassShell: ['17e84e3dc7b88f73', '519b9ba339ecaa8d'],
};

describe('the receiver-less grass programs are the ones that shipped', () => {
  it('every program, built without the receiver (the default), has the exact vertex and fragment text of origin/acgl2 before this change', () => {
    const got = grassProgramSources(GRASS_ALL_PROGRAMS);
    expect(got.map((p) => p.name)).toEqual([...GRASS_ALL_PROGRAMS]);
    // The three blade-family vertex stages read the drawn ground since the grass placement PR (shaders/grassGround.ts); the pin compares them with exactly those edits undone (tests/_harness/preGroundGrass.ts),
    // so any OTHER change to their text still fails. The shell program never got the ground read. All four vertex stages also carry the distance-rule edits (the character-centred lattice and the 9 x 9 cell window,
    // tests/_harness/preAnchorGrass.ts), undone first.
    // The card vertex first loses the cards-in-patches edits (tests/_harness/prePatchGrass.ts).
    // The fog PR's edits (tests/_harness/preDistanceFog.ts) are undone first, then the even-grass PR's (tests/_harness/preGrowGrass.ts: the new tones and the gradual appearance).
    for (const p of got) { const vertex = preGrowGrass(preDistanceFog(unpatched(p.name, p.vertex))); expect([sha(p.name === 'grassShell' ? preAnchorGrass(vertex) : preGroundGrass(preAnchorGrass(vertex))), sha(preDistanceFog(p.fragment))], p.name).toEqual(GOLDEN_BEFORE[p.name]); }
  });

  it('control: preGroundGrass is exact - one other edit to a blade-family vertex stage fails the pin, and the shell is not accepted by it', () => {
    const got = grassProgramSources(GRASS_ALL_PROGRAMS);
    for (const p of got.filter((x) => x.name !== 'grassShell')) {
      const edited = p.vertex.replace('emitNothing();', 'emitNothing(); ');
      expect(edited, p.name).not.toBe(p.vertex);
      expect(() => sha(preGroundGrass(preAnchorGrass(preGrowGrass(unpatched(p.name, edited))))), p.name).not.toThrow();
      expect(sha(preGroundGrass(preAnchorGrass(preGrowGrass(unpatched(p.name, edited))))), p.name).not.toBe(GOLDEN_BEFORE[p.name]![0]);
    }
    expect(() => preGroundGrass(preAnchorGrass(preGrowGrass(unpatched('grassShell', got.find((x) => x.name === 'grassShell')!.vertex))))).toThrow();
    // and preAnchorGrass is exact too: an edit to the anchor lines themselves is refused, not silently undone
    for (const p of got) {
      const edited = p.vertex.replace(p.name === 'grassShell' ? 'p.x + aRel.x' : 'relCam = rel + u_g[3].yz', p.name === 'grassShell' ? 'p.x + aRel.y' : 'relCam = rel + u_g[3].zy');
      expect(edited, p.name).not.toBe(p.vertex);
      expect(() => preAnchorGrass(edited), p.name).toThrow();
    }
  });

  it('with the receiver only the vertex stage changes (the fragment text is byte-identical), in all four programs, and the receiver is in the vertex text of each', () => {
    const plain = grassProgramSources(GRASS_ALL_PROGRAMS, false), recv = grassProgramSources(GRASS_ALL_PROGRAMS, true);
    expect(recv.length).toBe(4);
    recv.forEach((p, i) => {
      expect(p.fragment, p.name).toBe(plain[i].fragment);
      expect(p.vertex, p.name).not.toBe(plain[i].vertex);
      expect(p.vertex, p.name).toContain('u_shMap');
      expect(plain[i].vertex, p.name).not.toContain('u_shMap');
    });
  });
});

describe('the receiver arithmetic, on known inputs', () => {
  const grab = (name: string): string => {
    const m = new RegExp(`(?:float|vec3|vec4) ${name}\\([^{]*\\{[\\s\\S]*?\\n\\}`).exec(GLSL_SHADOW_RECEIVE_GRASS.replace(/^\/\/.*$/gm, ''));
    if (!m) throw new Error(`no ${name} in the receiver GLSL`);
    return m[0];
  };
  const factor = glslFunction(grab('grassShadowFactor'));
  const sun = { u_sunColor: [0.5, 0.4, 0.3, 0], u_sunDir: [0, 1, 0, 0] };
  const light = glslFunction(grab('grassShadowLight'), { names: sun });
  const ref = (l: number[], n: number[], f: number): number[] => { const d = Math.min(1, Math.max(0, n[1])); return l.map((v, i) => Math.max(v - sun.u_sunColor[i] * d * (1 - f), 0)); };

  it('the lit fraction is mix(1, tap, strength): 1 at strength 0, the tap at strength 1, halfway between', () => {
    expect(factor(0, 0)).toBe(1);
    expect(factor(0, 1)).toBe(0);
    expect(factor(0, 0.5)).toBeCloseTo(0.5, 6);
    expect(factor(0.25, 0.5)).toBeCloseTo(0.625, 6);
    expect(factor(1, 0.7)).toBeCloseTo(1, 6);
  });

  it('a fully lit blade keeps its light, a fully shadowed one loses exactly the sun share at its own normal, a half-shadowed one half of it', () => {
    const l = [0.9, 0.8, 0.7], up = [0, 1, 0];
    expect(light(l, up, 1)).toEqual(l);
    expect(light(l, up, 0) as number[]).toEqual([0.4, 0.4, 0.4].map((v, i) => l[i] - [0.5, 0.4, 0.3][i]));
    expect(light(l, up, 0.5) as number[]).toEqual(ref(l, up, 0.5));
  });

  it('matches the land fragment rule max(light - sunShare * (1 - f), 0) over a grid of lights, normals and factors; never negative', () => {
    let n = 0;
    for (const l of [[0.2, 0.2, 0.2], [0.5, 0.9, 0.1], [1, 1, 1]]) for (const nrm of [[0, 1, 0], [0.6, 0.8, 0], [0.8, 0.6, 0], [0, -1, 0]]) for (const f of [0, 0.1, 0.5, 0.9, 1]) {
      const got = light(l, nrm, f) as number[], want = ref(l, nrm, f);
      got.forEach((v, i) => { expect(v).toBeCloseTo(want[i], 6); expect(v).toBeGreaterThanOrEqual(0); });
      n++;
    }
    expect(n).toBe(60);
  });

  it('a blade whose normal faces away from the sun (no sun share) is untouched by any factor', () => {
    expect(light([0.4, 0.4, 0.4], [0, -1, 0], 0)).toEqual([0.4, 0.4, 0.4]);
  });
});

describe('what the renderer hands the GL', () => {
  const TARGET = { framebuffer: null, width: 64, height: 64 } as never;
  const MAP = new Float64Array([0.01, 0, 0, 0, 0, 0.01, 0, 0, 0, 0, 0.01, 0, 0, 0, 0, 1]);
  type Loc = { name?: string; program?: unknown } | null;
  const locOf = (c: { args: unknown[] }): Loc => c.args[0] as Loc;
  const grass = (patch: Partial<GrassInput> = {}): GrassInput => ({ ...GRASS_DEFAULTS, timeSec: 1, ...patch });
  type Rg = ReturnType<typeof rig>;
  const handleOf = (r: Rg, name = 'grass'): unknown => (r.a as unknown as { grassProgs: { programs: Map<string, { handle: unknown }> } }).grassProgs.programs.get(name)!.handle;

  /** Frames until the grass has linked and drew; returns the rig. */
  function ready(g: GrassInput, withReceiver = true): Rg {
    const r = rig();
    r.w.grassTerrain = () => ({ heights: new Array<number>(81).fill(1), terrain: new Array<number>(81).fill(1 << 2) }); // the rig has no block loaded, where ground cover draws nothing
    for (let i = 0; i < 4 + BAKE_FRAMES; i++) one(r, g, withReceiver);
    expect(r.a.grassStats?.instances ?? 0).toBeGreaterThan(0);
    return r;
  }
  /** One frame; the GL calls of its drawOpaque. */
  function one(r: Rg, g: GrassInput | null, withReceiver: boolean): ReturnType<Rg['fake']['since']> {
    r.a.beginFrame({ ...frame([30, 5, 20]), grass: g });
    if (withReceiver) r.a.setShadowReceiver({ map: MAP, sun: [0, 1, 0], strength: 0.7, offset: 0.1, bias: 0.002 });
    const from = r.fake.log.length;
    r.a.drawOpaque(TARGET); r.a.drawAlpha(TARGET);
    return r.fake.since(from);
  }
  const grassDrawAt = (log: ReturnType<Rg['fake']['since']>): number => log.findIndex((c) => c.name === 'drawArraysInstanced');
  const shAWrites = (log: ReturnType<Rg['fake']['since']>, handle: unknown, before: number): number[][] =>
    log.slice(0, before).filter((c) => c.name === 'uniform4fv' && locOf(c)?.name === 'u_shA' && locOf(c)?.program === handle).map((c) => Array.from(c.args[1] as ArrayLike<number>));

  it('a shadows-on frame: the grass program gets the receiver state (on, strength, offset, bias, map, sun) before its draw, with the compare sampler bound over the draw and released after', () => {
    const r = ready(grass({ receiveShadow: true }));
    const log = one(r, grass({ receiveShadow: true }), true);
    const at = grassDrawAt(log);
    expect(at).toBeGreaterThan(0);
    const h = handleOf(r);
    const w = shAWrites(log, h, at);
    expect(w.length).toBeGreaterThan(0);
    const last = w[w.length - 1];
    expect(last[0]).toBe(1); expect(last[1]).toBeCloseTo(0.7, 5); expect(last[2]).toBeCloseTo(0.1, 5); expect(last[3]).toBeCloseTo(0.002, 5);
    expect(log.slice(0, at).some((c) => c.name === 'uniformMatrix4fv' && locOf(c)?.name === 'u_shMat' && locOf(c)?.program === h)).toBe(true);
    expect(log.slice(0, at).some((c) => c.name === 'uniform3fv' && locOf(c)?.name === 'u_shSun' && locOf(c)?.program === h)).toBe(true);
    const bound = log.slice(0, at).filter((c) => c.name === 'bindSampler' && c.args[0] === TEX_UNIT_SHADOW);
    expect(bound.length).toBeGreaterThan(0);
    expect(bound[bound.length - 1].args[1]).not.toBeNull(); // the compare sampler is on the unit when the grass draws
    const after = log.slice(at + 1).filter((c) => c.name === 'bindSampler' && c.args[0] === TEX_UNIT_SHADOW);
    expect(after.length).toBeGreaterThan(0);
    expect(after[after.length - 1].args[1]).toBeNull(); // and released behind it
  });

  it('a frame with grass that receives but the shadow pass has no receiver this frame (shadows off, indoors): the grass program gets the OFF state (u_shA.x = 0) and no map or sun', () => {
    const r = ready(grass({ receiveShadow: true }), false);
    one(r, grass({ receiveShadow: true }), false);
    const h = handleOf(r);
    // a program already armed OFF in this epoch is not written again, so look at every write since the rig began: at least one (the arming), all of them off, no map or sun ever
    const all = r.fake.log;
    const w = shAWrites(all, h, all.length);
    expect(w.length).toBeGreaterThan(0);
    for (const v of w) expect(v[0]).toBe(0);
    expect(all.some((c) => (c.name === 'uniformMatrix4fv' && locOf(c)?.name === 'u_shMat' && locOf(c)?.program === h) || (c.name === 'uniform3fv' && locOf(c)?.name === 'u_shSun' && locOf(c)?.program === h))).toBe(false);
  });

  it('after a shadows-on frame, a shadows-off frame writes the off state again (the on state does not stick)', () => {
    const r = ready(grass({ receiveShadow: true }));
    const log = one(r, grass({ receiveShadow: true }), false);
    const w = shAWrites(log, handleOf(r), grassDrawAt(log));
    expect(w.length).toBeGreaterThan(0);
    expect(w[w.length - 1][0]).toBe(0);
  });

  it('a frame that does not ask: the grass programs are the receiver-less text, nothing of the receiver is written to them, and the shadow unit sees exactly the sampler calls a frame without grass makes', () => {
    const r = ready(grass(), true);
    const h = handleOf(r);
    const srcs = r.fake.shaderSources().filter((t) => t.includes('g_vtx'));
    expect(srcs.length).toBeGreaterThan(0);
    expect(srcs.some((t) => t.includes('u_shMap'))).toBe(false);
    const log = one(r, grass(), true);
    expect(log.some((c) => locOf(c)?.program === h && ['u_shA', 'u_shMat', 'u_shSun'].includes(locOf(c)?.name ?? ''))).toBe(false);
    // the baseline: a fresh rig that never had grass, same receiver
    const never = rig();
    for (let i = 0; i < 4; i++) one(never, null, true);
    const base = one(never, null, true);
    const samplerCalls = (l: ReturnType<Rg['fake']['since']>): number => l.filter((c) => c.name === 'bindSampler').length;
    expect(samplerCalls(log)).toBe(samplerCalls(base));
  });

  const nextOf = (r: Rg): unknown => (r.a as unknown as { grassNext: unknown }).grassNext;
  const recvOf = (r: Rg): boolean => (r.a as unknown as { grassRecv: boolean }).grassRecv;
  const count = (r: Rg, name: string): number => r.fake.log.filter((c) => c.name === name).length;

  it('changing the ask compiles a replacement while the old programs keep drawing: no frame without grass, and the receiver reaches the new programs on the frame they swap in', () => {
    const r = ready(grass());
    const old = handleOf(r);
    expect(r.fake.shaderSources().some((t) => t.includes('g_vtx') && t.includes('u_shMap'))).toBe(false);
    expect(recvOf(r)).toBe(false);
    const g = grass({ receiveShadow: true });
    let swappedAt = -1;
    for (let i = 0; i < 12 && swappedAt < 0; i++) {
      const deleted = count(r, 'deleteProgram');
      const log = one(r, g, true);
      expect(grassDrawAt(log), `frame ${i} after the flip still draws grass`).toBeGreaterThanOrEqual(0);
      if (handleOf(r) !== old) {
        expect(count(r, 'deleteProgram'), 'the old set is disposed on the swap frame').toBeGreaterThan(deleted);
        swappedAt = i;
        const w = shAWrites(log, handleOf(r), grassDrawAt(log));
        expect(w.length, 'the swap frame arms the new programs').toBeGreaterThan(0);
        expect(w[w.length - 1][0]).toBe(1);
      } else {
        expect(recvOf(r), 'the old set is still the receiver-less one').toBe(false);
        expect(count(r, 'deleteProgram'), 'the old set is kept until the swap').toBe(deleted);
        expect(shAWrites(log, old, log.length), 'nothing of the receiver is written to the old set').toHaveLength(0);
      }
    }
    expect(swappedAt, 'the replacement swapped in').toBeGreaterThan(0);
    expect(nextOf(r)).toBeNull();
    expect(recvOf(r)).toBe(true);
    expect(r.fake.shaderSources().some((t) => t.includes('g_vtx') && t.includes('u_shMap'))).toBe(true);
    const log = one(r, g, true);
    expect(grassDrawAt(log)).toBeGreaterThanOrEqual(0);
  });

  it('the ask flipping back before the replacement is ready drops the replacement and keeps the live set; nothing swaps afterwards', () => {
    const r = ready(grass());
    const old = handleOf(r);
    const on = grass({ receiveShadow: true });
    expect(grassDrawAt(one(r, on, true))).toBeGreaterThanOrEqual(0);
    expect(nextOf(r), 'the replacement is compiling').not.toBeNull();
    const deletedBefore = count(r, 'deleteProgram');
    const log = one(r, grass(), true);
    expect(nextOf(r), 'dropped at once').toBeNull();
    expect(count(r, 'deleteProgram'), 'its programs were deleted').toBeGreaterThan(deletedBefore);
    expect(grassDrawAt(log)).toBeGreaterThanOrEqual(0);
    for (let i = 0; i < 8; i++) { expect(grassDrawAt(one(r, grass(), true))).toBeGreaterThanOrEqual(0); expect(handleOf(r)).toBe(old); }
    expect(recvOf(r)).toBe(false);
  });

  it('the replacement set is a grade slot: when the inline grade asks while it compiles, it is raised too (the swap does not drop the grade)', () => {
    const r = ready(grass());
    one(r, grass({ receiveShadow: true }), true);
    const next = nextOf(r) as { holds: number; programs: Map<string, { handle: unknown }> } | null;
    expect(next, 'the replacement is compiling').not.toBeNull();
    expect(next!.holds).toBe(0);
    r.a.gradeInlineState();
    expect(next!.holds).toBe(1);
    expect([...next!.programs.values()].map((p) => lookOfProgram(r.fake, p.handle))).toEqual([1]);
  });

  it('a look switch to a program the set lacks keeps the live set, the pass and the field while the replacement links (that look draws nothing until then), then swaps and draws', () => {
    const a = grassInputForStyle(0, { ...GRASS_DEFAULTS, timeSec: 1 });
    const b = grassInputForStyle(1, { ...GRASS_DEFAULTS, timeSec: 1 });
    const r = ready(a);
    const held = r.a as unknown as { grassPass: unknown; grassField: unknown; grassProgs: unknown };
    const pass = held.grassPass, field = held.grassField, set = held.grassProgs, old = handleOf(r);
    let swapped = false;
    for (let i = 0; i < 12 && !swapped; i++) {
      const log = one(r, b, true);
      swapped = held.grassProgs !== set;
      if (!swapped) {
        expect(nextOf(r), `frame ${i}: the replacement is compiling`).not.toBeNull();
        expect(handleOf(r)).toBe(old);
        expect(grassDrawAt(log), `frame ${i}: the new look has no program yet`).toBe(-1);
      }
      expect(held.grassPass, `frame ${i}`).toBe(pass);
      expect(held.grassField, `frame ${i}`).toBe(field);
    }
    expect(swapped).toBe(true);
    expect(nextOf(r)).toBeNull();
    expect(grassDrawAt(one(r, b, true))).toBeGreaterThanOrEqual(0);
  });

  it('every look the dev switch offers gets the receiver (each program the styles draw with is linked with it)', () => {
    for (let s = 0; s < GRASS_STYLES.length; s++) {
      const g = grassInputForStyle(s, { ...GRASS_DEFAULTS, timeSec: 1 });
      g.receiveShadow = true;
      const r = ready(g);
      for (const look of (r.a as unknown as { grassProgramNames: string[] }).grassProgramNames) {
        const name = look === 'grassCover' ? 'grassPlace' : look; // ground cover's receiver is in its capture; the draw reads the light from the record
        const log = one(r, g, true);
        const w = shAWrites(log, handleOf(r, name), log.length);
        expect(w.length, `style ${s} ${name}`).toBeGreaterThan(0);
        expect(w[w.length - 1][0], `style ${s} ${name}`).toBe(1);
      }
    }
  });
});

describe('a receiver set that fails to link never costs the grass', () => {
  const TARGET = { framebuffer: null, width: 64, height: 64 } as never;
  const MAP = new Float64Array([0.01, 0, 0, 0, 0, 0.01, 0, 0, 0, 0, 0.01, 0, 0, 0, 0, 1]);
  const BAD = { failLinkContaining: 'grassShadowCoord' }; // only the receiver text carries this: the receiver-less programs link
  const grass = (patch: Partial<GrassInput> = {}): GrassInput => ({ ...GRASS_DEFAULTS, timeSec: 1, ...patch });
  type Rg = ReturnType<typeof rig>;
  const priv = (r: Rg) => r.a as unknown as { grassNext: unknown; grassRecvBroken: boolean; grassProgState: string; grassRecv: boolean; grassReceiver: boolean };
  /** One frame; the GL calls of its drawOpaque. */
  function one(r: Rg, g: GrassInput | null): ReturnType<Rg['fake']['since']> {
    r.a.beginFrame({ ...frame([30, 5, 20]), grass: g });
    r.a.setShadowReceiver({ map: MAP, sun: [0, 1, 0], strength: 0.7, offset: 0.1, bias: 0.002 });
    const from = r.fake.log.length;
    r.a.drawOpaque(TARGET); r.a.drawAlpha(TARGET);
    return r.fake.since(from);
  }
  const draws = (log: ReturnType<Rg['fake']['since']>): number => log.filter((c) => c.name === 'drawArraysInstanced').length;
  const recvSources = (r: Rg): number => r.fake.shaderSources().filter((t) => t.includes('grassShadowCoord')).length;
  const warned = (): { spy: ReturnType<typeof vi.spyOn>; calls: () => number } => { const spy = vi.spyOn(console, 'warn').mockImplementation(() => undefined); return { spy, calls: () => spy.mock.calls.filter((c) => String(c[0]).includes('grass shadow receiver')).length }; };

  it('the FIRST compile asks for the receiver and its link fails: the grass is compiled again without it, draws, reports no receiver and no failure, warns once, and does not try the receiver again', () => {
    const w = warned();
    try {
      const r = rig({}, BAD);
      const g = grass({ receiveShadow: true });
      let drawn = -1;
      for (let i = 0; i < 12 && drawn < 0; i++) if (draws(one(r, g)) > 0) drawn = i;
      expect(drawn, 'the grass draws').toBeGreaterThanOrEqual(0);
      expect(priv(r).grassReceiver).toBe(false);
      expect(r.a.grassProgramFailure).toBeNull();
      expect(priv(r).grassRecvBroken).toBe(true);
      expect(w.calls()).toBe(1);
      const tried = recvSources(r);
      for (let i = 0; i < 10; i++) expect(draws(one(r, g))).toBeGreaterThan(0);
      expect(recvSources(r), 'no further receiver attempt').toBe(tried);
      expect(w.calls()).toBe(1);
    } finally { w.spy.mockRestore(); }
  });

  it('a REPLACEMENT with the receiver that fails to link: the live receiver-less set keeps drawing on every frame, the replacement is dropped and deleted, and the flag never reads true', () => {
    const w = warned();
    try {
      const r = rig({}, BAD);
      for (let i = 0; i < 5; i++) one(r, grass());
      expect(priv(r).grassProgState).toBe('ready');
      const g = grass({ receiveShadow: true });
      const deleted = r.fake.log.filter((c) => c.name === 'deleteProgram').length;
      for (let i = 0; i < 10; i++) { expect(draws(one(r, g)), `frame ${i}`).toBeGreaterThan(0); expect(priv(r).grassReceiver).toBe(false); }
      expect(priv(r).grassNext).toBeNull();
      expect(priv(r).grassRecvBroken).toBe(true);
      expect(r.a.grassProgramFailure).toBeNull();
      expect(r.fake.log.filter((c) => c.name === 'deleteProgram').length, 'the failed replacement was deleted').toBeGreaterThan(deleted);
      expect(w.calls()).toBe(1);
      const tried = recvSources(r);
      for (let i = 0; i < 6; i++) one(r, grass());
      for (let i = 0; i < 6; i++) one(r, g);
      expect(recvSources(r), 'flipping the ask again never retries the receiver').toBe(tried);
    } finally { w.spy.mockRestore(); }
  });

  it('a receiver-less failure is still the grass failing for good (the fallback is for the receiver text only)', () => {
    const w = warned();
    try {
      const r = rig({}, { failLinkContaining: 'g_vtx' }); // every grass program fails
      for (let i = 0; i < 8; i++) one(r, grass());
      expect(r.a.grassProgramFailure).not.toBeNull();
      expect(priv(r).grassProgState).toBe('failed');
      expect(w.calls()).toBe(0);
    } finally { w.spy.mockRestore(); }
  });

  it('release while the receiver replacement is pending clears it and the broken flag; the next ask tries the receiver again', () => {
    const w = warned();
    try {
      const r = rig({}, BAD);
      const g = grass({ receiveShadow: true });
      for (let i = 0; i < 12; i++) one(r, g);
      expect(priv(r).grassRecvBroken).toBe(true);
      one(r, null); // frames stop asking: released
      expect(priv(r).grassRecvBroken).toBe(false);
      expect(priv(r).grassProgState).toBe('none');
      const tried = recvSources(r);
      for (let i = 0; i < 12; i++) one(r, g);
      expect(recvSources(r), 'a fresh ask compiles the receiver again').toBeGreaterThan(tried);
      // and a pending replacement released before it resolves
      const ok = rig();
      for (let i = 0; i < 5; i++) one(ok, grass());
      one(ok, g);
      expect(priv(ok).grassNext, 'pending').not.toBeNull();
      one(ok, null);
      expect(priv(ok).grassNext).toBeNull();
      expect(priv(ok).grassProgState).toBe('none');
    } finally { w.spy.mockRestore(); }
  });

  it('a context loss while the replacement is pending (or after a fallback) clears it and the broken flag; the grass comes back and tries the receiver', () => {
    const w = warned();
    try {
      const ok = rig();
      for (let i = 0; i < 5; i++) one(ok, grass());
      one(ok, grass({ receiveShadow: true }));
      expect(priv(ok).grassNext).not.toBeNull();
      ok.a.restoreContext(); expect(ok.a.finishPrograms()).toBeNull(); // every GL object is gone: the pending replacement with it
      expect(priv(ok).grassNext).toBeNull();
      const g = grass({ receiveShadow: true });
      let drawn = false;
      for (let i = 0; i < 12 && !drawn; i++) drawn = draws(one(ok, g)) > 0;
      expect(drawn).toBe(true);
      expect(priv(ok).grassReceiver).toBe(true);

      const bad = rig({}, BAD);
      for (let i = 0; i < 12; i++) one(bad, g);
      expect(priv(bad).grassRecvBroken).toBe(true);
      bad.a.restoreContext(); expect(bad.a.finishPrograms()).toBeNull();
      expect(priv(bad).grassRecvBroken).toBe(false);
      const tried = recvSources(bad);
      for (let i = 0; i < 12; i++) one(bad, g);
      expect(recvSources(bad), 'after a restore the receiver is tried again').toBeGreaterThan(tried);
    } finally { w.spy.mockRestore(); }
  });
});

describe('the host asks', () => {
  const host = (shadows: boolean): GrassHost => {
    const rec = createGrassRecord();
    const h = new GrassHost({ record: rec });
    h.frame({ effects: { grass: true, shadows } } as never, 'high');
    return h;
  };
  it('follows the shadows effect (High), and the knob forces either way', () => {
    expect(host(true).input(null, 1)?.receiveShadow).toBe(true);
    expect(host(false).input(null, 1)?.receiveShadow).toBe(false);
    expect(host(false).input(null, 1, null, true)?.receiveShadow).toBe(true);
    expect(host(true).input(null, 1, null, false)?.receiveShadow).toBe(false);
  });
  it('a frame that is over asks for nothing (the record is reset)', () => {
    const rec = createGrassRecord();
    const h = new GrassHost({ record: rec });
    h.frame({ effects: { grass: true, shadows: true } } as never, 'high');
    h.endFrame();
    expect(rec.shadows).toBe(false);
    expect(h.input(true, 1)).toBeNull(); // the frame is spent: not even a forcing knob draws grass in it
  });
  it('Medium grass (the shadows effect is not in any Medium frame) does not ask', () => {
    const rec = createGrassRecord();
    const h = new GrassHost({ record: rec });
    h.frame({ effects: { grass: true, shadows: false } } as never, 'medium');
    expect(h.input(null, 1)?.receiveShadow).toBe(false);
  });
});
