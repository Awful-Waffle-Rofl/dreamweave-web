/**
 * acgl2 hemisphere ambient tint (DreamWeave Enhanced `hemi`, docs/acgl2-dropped-enhanced.md section 4): the render ambient is tinted by the world-up component of the surface normal.
 * Each link of the path is pinned, so a link that goes missing fails here and not only in a screenshot:
 *   1. the GLSL `hemiTint` numerically against GOLDEN values worked by hand from the pre-acgl2 build's constants (look/hemi.ts:16-17 at 95ea11c5), and exactly 1 when off;
 *   2. OFF = TODAY: `vertexLightD` with the switch off equals the pre-hemi formula (golden, hand-written here), bit for bit;
 *   3. the CONSUMERS: land, mesh and the cell program call it on the ambient term (the horizon ring and particles do not);
 *   4. the Frame block carries the switch (Frame.look.x), and the real frame path (`Acgl2.beginFrame`) writes it, off for a sealed interior;
 *   5. the host's rule (effect on, not sealed) and that the frame input carries the record.
 */
import { describe, expect, it } from 'vitest';
import { FRAME_BYTES, FRAME_FLOATS, FRAME_OFFSET, packFrame } from '../packages/acgl2/src/gl/Ubo.js';
import { GLSL_BLOCKS, vertexLight } from '../packages/acgl2/src/shaders/common.js';
import { GLSL_CELL_DELAYED_LIGHT, GLSL_CELL_LIGHT } from '../packages/acgl2/src/shaders/cell.js';
import { programSources } from '../packages/acgl2/src/shaders/index.js';
import { createHemiRecord, hemiRecord } from '../packages/world-geom/src/records/hemi.js';
import { GFX_DEBUG_TOOLS, GFX_FEATURES, installEnhancedGraphics, type GfxDebugTools, type GfxSceneHost } from '../packages/renderer/src/dreamweave/gfx/install.js';
import { NO_EFFECTS, type GfxController, type GfxState } from '../packages/renderer/src/dreamweave/gfx/contract.js';
import { NULL_ENV } from '../packages/renderer/src/dreamweave/gfx/env.js';
import type { WorldCanvas } from '../packages/renderer/src/scene/WorldCanvas.ts';
import { FrameInputBuilder } from '../packages/renderer/src/dreamweave/acgl2/frameInput.ts';
import { HemiHost, installHemi } from '../packages/renderer/src/dreamweave/acgl2/hemiHost.ts';
import { cameraRecordOf } from './_harness/cameraRecordOf.ts';
import { glslFunction } from './_harness/glslEval.ts';
import { frame, rig } from './_harness/acgl2WorldRig.ts';

const programs = programSources({ partsPerRow: 256, surfacesPerRow: 512 });
const byName = (n: string) => programs.find((p) => p.name === n)!;
const norm = (s: string): string => s.replace(/\s+/g, ' ');
const HEMI_SRC = GLSL_BLOCKS.slice(GLSL_BLOCKS.indexOf('vec3 hemiTint('));
const tint = (on: number, n: number[]): number[] => glslFunction(HEMI_SRC, { names: { u_look: [on, 0, 0, 0] } })(n) as number[];
const close = (got: number[], want: number[]): void => { for (let i = 0; i < 3; i++) expect(got[i]).toBeCloseTo(want[i], 6); };

describe('hemiTint: the shipped GLSL against the pre-acgl2 constants', () => {
  it('on: facing straight up is the sky colour (1.02, 1.08, 1.28), straight down the ground colour (0.80, 0.68, 0.55)', () => {
    close(tint(1, [0, 1, 0]), [1.02, 1.08, 1.28]);
    close(tint(1, [0, -1, 0]), [0.80, 0.68, 0.55]);
  });
  it('on: a vertical wall (n.y = 0) is the midpoint, and a quarter of the way up is 3/4 of the way to the sky', () => {
    close(tint(1, [1, 0, 0]), [0.91, 0.88, 0.915]);
    close(tint(1, [0, 0.5, 0.8660254]), [0.80 + 0.75 * 0.22, 0.68 + 0.75 * 0.40, 0.55 + 0.75 * 0.73]);
  });
  it('off (Frame.look.x = 0): exactly 1 for every normal', () => {
    for (const n of [[0, 1, 0], [0, -1, 0], [1, 0, 0], [0.3, 0.6, 0.74]]) expect(tint(0, n)).toEqual([1, 1, 1]);
  });
});

describe('off = today: the vertex light with the switch off is the pre-hemi formula', () => {
  // The pre-hemi `vertexLightD`: clamp(ambient * scale + sun * clamp(N.L, 0, 1) * diffuse, 0, 1). Hand-written, not read from the shipped text.
  const golden = (n: number[], dif: number, amb: number[], scale: number, sun: number[], sd: number[]): number[] => {
    const nl = Math.min(1, Math.max(0, n[0] * sd[0] + n[1] * sd[1] + n[2] * sd[2]));
    return [0, 1, 2].map((k) => Math.min(1, Math.max(0, amb[k] * scale + sun[k] * nl * dif)));
  };
  const src = vertexLight('u_ambient.w');
  const fn = src.slice(0, src.indexOf('vec3 vertexLight(vec3 n)'));
  const cases = [
    { n: [0, 1, 0], dif: 1, amb: [0.2, 0.25, 0.3], scale: 1, sun: [0.5, 0.4, 0.3], sd: [0, 1, 0] },
    { n: [0, -1, 0], dif: 0.6, amb: [0.1, 0.2, 0.3], scale: 0.5, sun: [0.7, 0.6, 0.5], sd: [0.6, 0.8, 0] },
    { n: [0.6, 0, 0.8], dif: 1, amb: [0.4, 0.4, 0.4], scale: 1.5, sun: [0.2, 0.2, 0.2], sd: [0.6, 0, 0.8] },
  ];
  const run = (c: typeof cases[number], on: number): number[] => {
    const hemi = glslFunction(HEMI_SRC, { names: { u_look: [on, 0, 0, 0] } });
    return glslFunction(fn, { names: { u_ambient: [...c.amb, c.scale], u_sunColor: [...c.sun, 0], u_sunDir: [...c.sd, 0] }, fns: { hemiTint: (n) => hemi(n) } })(c.n, c.dif) as number[];
  };
  it('off: equals the golden formula to the last bit', () => {
    for (const c of cases) expect(run(c, 0)).toEqual(golden(c.n, c.dif, c.amb, c.scale, c.sun, c.sd));
  });
  it('control: on, a facing-up surface differs from the golden (a tint that never reached the sum would pass the test above)', () => {
    const c = cases[0];
    const on = run(c, 1), off = golden(c.n, c.dif, c.amb, c.scale, c.sun, c.sd);
    expect(on[2]).toBeGreaterThan(off[2] + 0.01); // blue up: ambient 0.3 * 1.28
    expect(run(cases[1], 1)[0]).not.toBe(run(cases[1], 0)[0]);
  });
  it('on: the tint multiplies the AMBIENT term only, not the sun term (a dark-sun surface isolates it)', () => {
    const c = { n: [0, 1, 0], dif: 1, amb: [0.2, 0.2, 0.2], scale: 1, sun: [0, 0, 0], sd: [0, 1, 0] };
    close(run(c, 1), [0.2 * 1.02, 0.2 * 1.08, 0.2 * 1.28]);
  });
});

describe('consumers: which programs call hemiTint', () => {
  it('land and mesh light their ambient through it; the horizon ring and particles do not (the old step never tinted them)', () => {
    for (const name of ['land', 'mesh']) expect(norm(byName(name).vertex), name).toMatch(/u_ambient\.rgb \* [^;]* \* hemiTint\(n\) \+ u_sunColor/);
    for (const name of ['horizon', 'particle']) expect(norm(byName(name).vertex), name).not.toMatch(/hemiTint\(n\) \+ u_sunColor/);
  });
  it('the cell program tints the ambient of its light sum and of an object\'s delayed light', () => {
    expect(norm(GLSL_CELL_LIGHT)).toContain('vec3 sum = (obj ? vec3(0.0) : baked) + cellAmbient() * hemiTint(n);');
    expect(norm(GLSL_CELL_DELAYED_LIGHT)).toContain('clamp(cellAmbient() * hemiTint(n) + u_sunColor');
  });
  it('the cell program, evaluated numerically: the delayed object light tints its ambient and leaves the sun term', () => {
    const hemi = glslFunction(HEMI_SRC, { names: { u_look: [1, 0, 0, 0] } });
    const f = glslFunction(GLSL_CELL_DELAYED_LIGHT, { names: { u_sunColor: [0, 0, 0, 0], u_sunDir: [0, 1, 0, 0] }, fns: { cellAmbient: () => [0.2, 0.2, 0.2], hemiTint: (n) => hemi(n) } });
    close(f([0, -1, 0], 1) as number[], [0.2 * 0.80, 0.2 * 0.68, 0.2 * 0.55]);
  });
});

describe('the Frame block carries the switch', () => {
  const base = {
    view: new Float64Array([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1]), proj: new Float32Array([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1]),
    sunDir: [0, 1, 0], sunColor: [1, 1, 1], ambient: [0.1, 0.2, 0.3], objectAmbientScale: 1, fog: null, outputSrgb: true, time: 0,
  };
  it('look.x is float 40; on writes 1; omitted and false write the same block as before the feature existed (0)', () => {
    expect(FRAME_OFFSET.hemi).toBe(40);
    const a = new Float32Array(FRAME_FLOATS), b = new Float32Array(FRAME_FLOATS), c = new Float32Array(FRAME_FLOATS);
    packFrame(a, base); packFrame(b, { ...base, hemi: false }); packFrame(c, { ...base, hemi: true });
    expect([...a]).toEqual([...b]);
    expect(a[40]).toBe(0);
    expect(c[40]).toBe(1);
    expect([...c].filter((v, i) => v !== a[i]).length).toBe(1); // nothing else moved
  });
  const floats = (r: ReturnType<typeof rig>): Float32Array => { const b = r.fake.bufferBytes(r.a.ubos!.frameBuffer)!; return new Float32Array(b.buffer, b.byteOffset, FRAME_BYTES / 4); };
  it('Acgl2.beginFrame: FrameInput.hemi reaches the uploaded block; omitted is off', () => {
    const r = rig();
    r.a.beginFrame({ ...frame([0, 0, 0]), hemi: true });
    expect(floats(r)[FRAME_OFFSET.hemi]).toBe(1);
    r.a.beginFrame(frame([0, 0, 0]));
    expect(floats(r)[FRAME_OFFSET.hemi]).toBe(0);
  });
  it('a sealed interior (cell frame mode 2) is off whatever the frame says; mode 0 and 1 (the sky is in view) keep it', () => {
    for (const [mode, want] of [[2, 0], [0, 1], [1, 1]] as const) {
      const r = rig();
      r.a.world!.setCellDraw(mode, mode !== 2, [], 0);
      r.a.beginFrame({ ...frame([0, 0, 0]), hemi: true });
      expect(floats(r)[FRAME_OFFSET.hemi], `cell mode ${mode}`).toBe(want);
    }
  });
});

describe('the host: the switch rule and the frame input', () => {
  const ctx = (hemi: boolean, sealed: boolean) => ({ effects: { hemi }, env: { sealedInterior: () => sealed } }) as never;
  it('HemiHost is on when the hemi effect is in force and the viewer is not sealed in, off otherwise, and clears after the frame', () => {
    const record = createHemiRecord();
    const h = new HemiHost({ record });
    h.frame(ctx(true, false)); expect(record.on).toBe(true);
    h.frame(ctx(false, false)); expect(record.on).toBe(false); // the effect off
    h.frame(ctx(true, true)); expect(record.on).toBe(false); // a dungeon
    h.frame(ctx(true, false)); h.endFrame(); expect(record.on).toBe(false);
  });
  it('the frame input carries the record as FrameInput.hemi', () => {
    const record = createHemiRecord();
    const b = new FrameInputBuilder({ camera: cameraRecordOf(), hemi: record, degMul: () => 0, degradeDistance: () => 50, landscapeTexScale: () => 2, anisotropy: () => 1 });
    record.on = true; expect(b.build(true).hemi).toBe(true);
    record.on = false; expect(b.build(true).hemi).toBe(false);
  });
});

describe('the real install: installEnhancedGraphics with the shipped features', () => {
  /** Install on a stub controller, run ONE frame through the scene host's frame hook (the pipeline), and read the record inside the draw and after it. */
  const frameWith = (hemi: boolean, sealed: boolean): { during: boolean; input: boolean | undefined; after: boolean; info: unknown } => {
    const host = { frameHook: null, frameShed: null } as GfxSceneHost;
    const effects = { ...NO_EFFECTS, hemi };
    const state: GfxState = { chosen: 'low', active: 'low', effects, chosenEffects: effects };
    const controller: GfxController = { get: () => state, subscribe: () => () => {}, setPreset: () => {}, setEffects: () => {}, shed: () => false, restore: () => false };
    const bag: Record<string, unknown> = {};
    const inst = installEnhancedGraphics({ sceneManager: host, controller, env: { ...NULL_ENV, sealedInterior: () => sealed }, features: [installHemi], debugBag: bag });
    try {
      const builder = new FrameInputBuilder({ camera: cameraRecordOf(), degMul: () => 0, degradeDistance: () => 50, landscapeTexScale: () => 2, anisotropy: () => 1 }); // the SHARED records
      let during = false, input: boolean | undefined;
      expect(host.frameHook, 'a non-classic state attaches the frame hook').not.toBeNull();
      host.frameHook!({} as WorldCanvas, () => { during = hemiRecord.on; input = builder.build(true).hemi; });
      return { during, input, after: hemiRecord.on, info: (bag[GFX_DEBUG_TOOLS] as GfxDebugTools).info().hemi };
    } finally { inst.uninstall(); hemiRecord.on = false; }
  };
  it('GFX_FEATURES contains installHemi (identity, not just the length)', () => { expect(GFX_FEATURES).toContain(installHemi); });
  it('effects.hemi on, outdoors: the record is on during the draw, FrameInput.hemi carries it, and the frame clears it', () => {
    expect(frameWith(true, false)).toEqual({ during: true, input: true, after: false, info: { on: false } });
  });
  it('effects.hemi off, or a sealed interior: off during the draw', () => {
    expect(frameWith(false, false).during).toBe(false);
    expect(frameWith(false, false).input).toBe(false);
    expect(frameWith(true, true).during).toBe(false);
    expect(frameWith(true, true).input).toBe(false);
  });
});
