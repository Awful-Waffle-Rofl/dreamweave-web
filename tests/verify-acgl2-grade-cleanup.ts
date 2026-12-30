/**
 * Follow-ups to the inline grade review: the drawn-frame counters (C1: counted after the sway step, so a late set's failed twin makes that frame plain; C2: the `gradeDrawn` report is absent until a host
 * with `gradeStats` has drawn a frame, so another host does not read as zeros; C3: the real FrameInputBuilder never writes the three grade fields, frame.ts owns them).
 * This file is its own module instance: the C2 check needs `gradeDrawn` untouched by any earlier frame.
 */
import { describe, expect, it } from 'vitest';
import { installEnhancedGraphics, GFX_DEBUG_TOOLS, type GfxDebugTools, type GfxSceneHost } from '../packages/renderer/src/dreamweave/gfx/install.js';
import { NO_EFFECTS, type GfxController, type GfxState } from '../packages/renderer/src/dreamweave/gfx/contract.js';
import { NULL_ENV } from '../packages/renderer/src/dreamweave/gfx/env.js';
import { installGrade } from '../packages/renderer/src/dreamweave/acgl2/gradeHost.ts';
import { FrameInputBuilder } from '../packages/renderer/src/dreamweave/acgl2/frameInput.ts';
import { drawAcgl2Frame, type Acgl2FrameApi } from '../packages/renderer/src/dreamweave/acgl2/frame.ts';
import type { ProgramSet } from '../packages/acgl2/src/gl/ProgramSet.js';
import { cameraRecordOf } from './_harness/cameraRecordOf.ts';
import { frame as worldFrame, rig } from './_harness/acgl2WorldRig.ts';
import { lookOfProgram } from './_harness/acgl2Looks.ts';

const fogOff = { on: false, color: new Float32Array(3), near: 0, far: 0 };
const worldOf = (gl: WebGL2RenderingContext) => ({ getDrawingBufferSize: (v: { x: number; y: number }) => { v.x = 64; v.y = 32; return v; }, getContext: () => gl });
const base: Acgl2FrameApi = { invalidateGlState: () => {}, beginFrame: () => {}, drawSky: () => 0, drawOpaque: () => {}, drawAlpha: () => {} };

describe('C2: gradeDrawn is absent until a host that counts has drawn a frame', () => {
  const info = (): unknown => {
    const host = { frameHook: null, frameShed: null } as GfxSceneHost;
    const effects = { ...NO_EFFECTS, grade: true };
    const state: GfxState = { chosen: 'low', active: 'low', effects, chosenEffects: effects };
    const controller: GfxController = { get: () => state, subscribe: () => () => {}, setPreset: () => {}, setEffects: () => {}, shed: () => false, restore: () => false };
    const bag: Record<string, unknown> = {};
    const inst = installEnhancedGraphics({ sceneManager: host, controller, env: NULL_ENV, features: [installGrade], debugBag: bag });
    try { return (bag[GFX_DEBUG_TOOLS] as GfxDebugTools).info().gradeDrawn; } finally { inst.uninstall(); }
  };
  it('null at install; still null after a frame whose api has no gradeStats; the counts once an api with gradeStats has drawn a frame', () => {
    expect(info()).toBeNull();
    const r = rig({}, { canvasSamples: 4, extensions: ['EXT_color_buffer_float'] });
    const draw = (api: Acgl2FrameApi) => drawAcgl2Frame({ world: worldOf(r.fake.gl), background: null, acgl2: api, sky: false, input: () => worldFrame([0, 0, 0]), now: () => 0, fog: fogOff as never, post: r.a.post });
    draw(base);
    expect(info()).toBeNull();
    draw({ ...base, gradeStats: { graded: 3, twinsNoSize: 1, plain: 2 } });
    expect(info()).toEqual({ graded: 3, twinsNoSize: 1, plain: 2 });
  });
});

describe('C3: the real FrameInputBuilder never writes the grade fields', () => {
  it('a built input has none of them; frame.ts sets all three every frame (on, off, on) on the builder\'s one reused object, and a direct build() neither sets nor clears them', () => {
    const b = new FrameInputBuilder({ camera: cameraRecordOf(), degMul: () => 0, degradeDistance: () => 50, landscapeTexScale: () => 2, anisotropy: () => 1 });
    for (const k of ['gradeInline', 'gradeWidth', 'gradeHeight']) expect(k in b.build(true), `build() wrote ${k}`).toBe(false);
    const r = rig({}, { canvasSamples: 4, extensions: ['EXT_color_buffer_float'] });
    const seen: Array<[boolean | undefined, number | undefined, number | undefined]> = [];
    const api: Acgl2FrameApi = { ...base, beginFrame: (f) => { seen.push([f.gradeInline, f.gradeWidth, f.gradeHeight]); }, gradeInlineState: () => r.a.gradeInlineState() };
    const draw = () => drawAcgl2Frame({ world: worldOf(r.fake.gl), background: null, acgl2: api, sky: false, input: (srgb, sky) => b.build(srgb, sky), now: () => 0, fog: fogOff as never, post: r.a.post });
    r.a.post.grade = true; draw();
    r.a.post.grade = false; draw();
    r.a.post.grade = true; draw();
    expect(seen).toEqual([[true, 64, 32], [false, 0, 0], [true, 64, 32]]);
    expect(b.build(true).gradeInline).toBe(true); // a direct build() leaves the last frame's value: it never writes the field
    r.a.post.grade = false; draw();
    expect(b.build(true).gradeInline).toBe(false);
  });
});

describe('C1: a frame whose late set\'s twin fails inside beginFrame counts plain, not graded', () => {
  it('the sway set is made while the grade is inline; its twin fails to link when the links resolve; the frame in which its plain program links is drawn ungraded and counted plain', () => {
    const r = rig({}, { canvasSamples: 4, extensions: ['EXT_color_buffer_float', 'KHR_parallel_shader_compile'] });
    expect(r.a.gradeInlineState()).toBe('ready');
    const warn = console.warn; console.warn = () => {};
    try {
      const inp = worldFrame([0, 0, 0]);
      inp.gradeInline = true; inp.gradeWidth = 64; inp.gradeHeight = 32; inp.sway = true;
      r.fake.setOptions({ completion: () => false, failLinkContaining: 'acBaseMain' }); // only twins made from now on fail: the main set's linked already
      r.a.beginFrame(inp); // the sway set is made, plain and twin links running: still graded
      expect(r.a.gradeInlineState()).toBe('ready');
      expect({ ...r.a.gradeStats }).toEqual({ graded: 1, twinsNoSize: 0, plain: 0 });
      r.fake.setOptions({ completion: () => true });
      r.a.beginFrame(inp); // the links resolve inside applySway: the twin fails and the plain copy is started; the sway is not drawn yet, so the frame stays graded
      expect({ ...r.a.gradeStats }).toEqual({ graded: 2, twinsNoSize: 0, plain: 0 });
      r.a.beginFrame(inp); // the plain copy links inside applySway: the grade is now known to be at fault, and this frame draws ungraded
      expect(r.a.gradeInlineState()).toBe('failed');
      expect(lookOfProgram(r.fake, (r.a as unknown as { programs: ProgramSet }).programs.programs.get('land')!.handle)).toBe(1); // the one held copy, drawn ungraded (no picture size)
      expect({ ...r.a.gradeStats }).toEqual({ graded: 2, twinsNoSize: 0, plain: 1 });
    } finally { console.warn = warn; }
  });
});
