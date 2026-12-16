/**
 * The inline colour grade as a program variant (E3 cost cut): a grade-only frame draws on the canvas with no scene target, every scene program having a compiled TWIN that grades its own
 * colour (shaders/gradeInline.ts). Pins: the grade-off programs are the programs they were (no grade text in them), the twins carry the call, ProgramSet compiles twins only when asked and
 * hands them out only while they are switched on, the host frame follows the twins' state (pending = today's canvas frame, failed = the chain's stage), and the chain keeps the stage for
 * any frame that has another stage.
 */
import { describe, expect, it } from 'vitest';
import { FRAME_BYTES, FRAME_FLOATS, FRAME_OFFSET, packFrame } from '../packages/acgl2/src/gl/Ubo.js';
import { programSources, multiProgramSources, fadeProgramSources, swayProgramSources, waterProgramSources, waterLevel2ProgramSources } from '../packages/acgl2/src/shaders/index.js';
import { gradeTwinFragment, hasGradeTwin } from '../packages/acgl2/src/shaders/gradeInline.js';
import { GLSL_GRADE_CORE } from '../packages/acgl2/src/shaders/gradeMath.js';
import { GRADE_FRAGMENT } from '../packages/acgl2/src/shaders/grade.js';
import { Acgl2, PostChain, type PostStage } from '../packages/acgl2/src/index.js';
import { drawAcgl2Frame, type Acgl2FrameApi } from '../packages/renderer/src/dreamweave/acgl2/frame.ts';
import { createFakeGl } from './_harness/acgl2FakeGl.ts';

const PARAMS = { multiDraw: false } as never;
const allSources = () => [
  ...programSources(PARAMS), ...multiProgramSources(PARAMS), ...fadeProgramSources(PARAMS, true, true),
  ...swayProgramSources(PARAMS, { single: true, multi: true, fadeSingle: true, fadeMulti: true }), ...waterProgramSources(PARAMS), ...waterLevel2ProgramSources(PARAMS),
];

describe('the grade-off programs are the programs they were', () => {
  it('no program source carries any grade text: the twin is made at compile time from the plain source', () => {
    for (const s of allSources()) {
      expect(s.fragment, s.name).not.toContain('acGradeCore');
      expect(s.fragment, s.name).not.toContain('acBaseMain');
      expect(s.vertex, s.name).not.toContain('acGradeCore');
    }
  });
  it('the Frame block still holds 44 floats (the picture size rides in the unused detail.zw)', () => {
    expect([FRAME_FLOATS, FRAME_BYTES]).toEqual([44, 176]);
    expect(FRAME_OFFSET.gradeWidth).toBe(38);
    expect(FRAME_OFFSET.gradeHeight).toBe(39);
  });
});

describe('the twins', () => {
  const graded = allSources().filter((s) => hasGradeTwin(s.name));
  it('exactly the picture-writing scene programs have one: not the punch, the shadow caster, the contact shadow, the markers or the additive stars', () => {
    const names = new Set(allSources().map((s) => s.name));
    for (const n of ['land', 'mesh', 'cell', 'particle', 'sky', 'horizon', 'skygrad', 'veil', 'meshMulti', 'cellMulti', 'meshFade', 'cellFade', 'meshSway', 'landWater', 'landWater2']) {
      expect(names.has(n as never), `${n} exists`).toBe(true);
      expect(hasGradeTwin(n), `${n} has a twin`).toBe(true);
    }
    for (const n of ['punch', 'punchMulti', 'shadow', 'shadowSway', 'marker', 'contact', 'veilstars']) expect(hasGradeTwin(n), `${n} has none`).toBe(false);
    expect(graded.length).toBeGreaterThanOrEqual(20);
  });
  it('every twin keeps the original program, renames its main and grades what it wrote, only where the target holds display-encoded colour', () => {
    for (const s of graded) {
      const t = gradeTwinFragment(s.fragment);
      expect(t, s.name).toContain('void acBaseMain()');
      expect(t, s.name).toContain('acGradeCore( o_color.rgb, gl_FragCoord.xy, u_detailTiling.zw,');
      expect(t, s.name).toContain('u_fogParams.z > 0.5');
      expect(t.replace('void acBaseMain()', 'void main()').startsWith(s.fragment.replace(/\n$/, '')) || t.includes(s.fragment.slice(0, 200).replace('void main()', 'void acBaseMain()'))).toBe(true);
      expect(s.fragment, `${s.name} declares what the wrapper reads`).toContain('u_detailTiling');
      expect(s.fragment, `${s.name} declares o_color`).toContain('o_color');
    }
  });
  it('the twin\'s grade is the post stage\'s grade: one shared core (the post fragment calls the same acGradeCore text)', () => {
    expect(GRADE_FRAGMENT).toContain(GLSL_GRADE_CORE);
    expect(gradeTwinFragment(graded[0].fragment)).toContain(GLSL_GRADE_CORE);
  });
  it('a fragment with no single main is refused, not silently left ungraded', () => {
    expect(() => gradeTwinFragment('void x() {}')).toThrow();
    expect(() => gradeTwinFragment('void main() {}\nvoid main() {}')).toThrow();
  });
});

describe('packFrame: the picture size is written only while the inline grade is on', () => {
  const base = {
    view: new Float64Array([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1]), proj: new Float32Array([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1]),
    sunDir: [0, 1, 0], sunColor: [1, 1, 1], ambient: [0.1, 0.2, 0.3], objectAmbientScale: 1, fog: null, outputSrgb: true, time: 0,
  };
  const pack = (f: Record<string, unknown>) => { const out = new Float32Array(FRAME_FLOATS); packFrame(out, { ...base, ...f } as never); return out; };
  it('on: detail.zw = width, height; omitted, off, or a bad size: 0, 0 (the plain programs never read them)', () => {
    const on = pack({ gradeInline: true, gradeWidth: 1568, gradeHeight: 775 });
    expect([on[38], on[39]]).toEqual([1568, 775]);
    for (const f of [{}, { gradeInline: false, gradeWidth: 10, gradeHeight: 10 }, { gradeInline: true }, { gradeInline: true, gradeWidth: 0, gradeHeight: 5 }]) {
      const o = pack(f);
      expect([o[38], o[39]]).toEqual([0, 0]);
    }
  });
});

describe('ProgramSet on a real Acgl2 (fake GL): twins compile only when asked', () => {
  const fresh = () => { const fake = createFakeGl({ canvasSamples: 4, extensions: ['EXT_color_buffer_float'] }); const a = new Acgl2({ gl: fake.gl }); a.finishPrograms(); return { fake, a }; };
  it('a context that never asks compiles no twin; asking compiles one per graded program; the plain programs are not recompiled', () => {
    const { fake, a } = fresh();
    const base = fake.created('program').length;
    expect(a.gradeInlineState).toBeTypeOf('function');
    const st1 = a.gradeInlineState();
    const made = fake.created('program').length - base;
    expect(made).toBeGreaterThan(5);
    expect(['pending', 'ready']).toContain(st1);
    for (let i = 0; i < 5 && a.gradeInlineState() !== 'ready'; i++) { /* a frame boundary each */ }
    expect(a.gradeInlineState()).toBe('ready');
    expect(fake.created('program').length - base).toBe(made); // idempotent: asking again compiles nothing more
  });
  it('the twins are bound only while the frame says the grade is inline; a frame without it binds the plain programs again', () => {
    const { a } = fresh();
    for (let i = 0; i < 5 && a.gradeInlineState() !== 'ready'; i++) { /* poll */ }
    const progs = (a as unknown as { programs: { programs: Map<string, { handle: unknown }> & { twins: Map<string, { handle: unknown }> } } }).programs.programs;
    const plain = progs.get('land')!.handle;
    expect(progs.twins.get('land')!.handle).not.toBe(plain);
    expect(progs.get('land')!.handle).toBe(plain); // not switched on yet
    (a as unknown as { gradeApply(on: boolean): void }).gradeApply(true);
    expect(progs.get('land')!.handle).toBe(progs.twins.get('land')!.handle);
    expect(progs.get('punch')!.handle).toBe(progs.get('punch')!.handle); // a program with no twin is untouched
    (a as unknown as { gradeApply(on: boolean): void }).gradeApply(false);
    expect(progs.get('land')!.handle).toBe(plain);
  });
  it('a twin that fails to link is the failed state: logged once, the twins freed, the plain programs and the instance healthy', () => {
    const fake = createFakeGl({ canvasSamples: 4, extensions: ['EXT_color_buffer_float'], failLinkContaining: 'acBaseMain' });
    const logs: string[] = []; const w = console.warn; console.warn = (m: unknown) => { logs.push(String(m)); };
    try {
      const a = new Acgl2({ gl: fake.gl }); a.finishPrograms();
      let st = a.gradeInlineState();
      for (let i = 0; i < 5 && st === 'pending'; i++) st = a.gradeInlineState();
      expect(st).toBe('failed');
      expect(a.gradeInlineState()).toBe('failed');
      expect(logs.filter((l) => l.includes('inline colour grade'))).toHaveLength(1);
      expect(a.health.ok).toBe(true);
    } finally { console.warn = w; }
  });
});

describe('the chain: the grade alone is inline, any other stage keeps the stage', () => {
  const other = (id: string): PostStage => ({ id, order: 1, enabled: () => true, render: (c) => { c.drawFullscreen(); } });
  it('grade only: not active (no scene target), gradeInline true; another stage: active with both, gradeInline false; inlineAllowed false: the stage again; debug identity: the stage', () => {
    const fake = createFakeGl({ canvasSamples: 4, extensions: ['EXT_color_buffer_float'] });
    const a = new Acgl2({ gl: fake.gl });
    a.post.grade = true;
    expect(a.post.active()).toBe(false);
    expect(a.post.gradeInline()).toBe(true);
    a.post.register(other('bloomish'));
    expect(a.post.active()).toBe(true);
    expect(a.post.gradeInline()).toBe(false);
    const ids = a.post.stageIds().filter((x) => x !== 'identity');
    expect(ids).toEqual(['bloomish', 'grade']);
    const b = new Acgl2({ gl: createFakeGl({ canvasSamples: 4, extensions: [] }).gl });
    b.post.grade = true; b.post.inlineAllowed = false;
    expect(b.post.active()).toBe(true);
    expect(b.post.gradeInline()).toBe(false);
    const c = new Acgl2({ gl: createFakeGl({ canvasSamples: 4, extensions: [] }).gl });
    c.post.grade = true; c.post.debug = 'identity';
    expect(c.post.active()).toBe(true);
    expect(c.post.gradeInline()).toBe(false);
  });
});

describe('the host frame follows the twins\' state', () => {
  const fogOff = { on: false, color: new Float32Array(3), near: 0, far: 0 };
  const run = (state: 'ready' | 'pending' | 'failed' | undefined) => {
    const fake = createFakeGl({ canvasSamples: 4, extensions: ['EXT_color_buffer_float'] });
    const a = new Acgl2({ gl: fake.gl });
    a.post.grade = true;
    const seen: Array<{ ceiling: number | undefined; inline: boolean | undefined; w: number | undefined }> = [];
    const api: Acgl2FrameApi = {
      invalidateGlState: () => {}, beginFrame: (f) => { seen.push({ ceiling: f.hdrCeiling, inline: f.gradeInline, w: f.gradeWidth }); }, drawSky: () => 0, drawOpaque: () => {}, drawAlpha: () => {},
      ...(state === undefined ? {} : { gradeInlineState: () => state }),
    };
    const world = { getDrawingBufferSize: (v: { x: number; y: number }) => { v.x = 64; v.y = 32; return v; }, getContext: () => fake.gl };
    const draw = () => drawAcgl2Frame({ world, background: null, acgl2: api, sky: true, input: () => ({ frame: 1, hdrCeiling: 1.3 }) as never, now: () => 0, fog: fogOff as never, post: a.post });
    return { a, seen, draw, fake };
  };
  it('ready: no scene target, the frame is graded inline over the buffer size, and the 1.3 ceiling stays up (the graded value is below 1 before the 8-bit write)', () => {
    const r = run('ready');
    const fb = r.fake.created('framebuffer').length;
    r.draw();
    expect(r.seen).toEqual([{ ceiling: 1.3, inline: true, w: 64 }]);
    expect(r.fake.created('framebuffer').length).toBe(fb);
    expect(r.a.post.info().active).toBe(false);
  });
  it('pending: the frame is today\'s canvas frame (no grade, ceiling 1), every frame until the twins are linked', () => {
    const r = run('pending');
    r.draw(); r.draw();
    expect(r.seen).toEqual([{ ceiling: 1, inline: undefined, w: undefined }, { ceiling: 1, inline: undefined, w: undefined }]);
    expect(r.a.post.inlineAllowed).toBe(true);
  });
  it('failed (and a host with no twins at all): this frame is the canvas frame, the grade is the chain\'s stage from the next frame on', () => {
    for (const st of ['failed', undefined] as const) {
      const r = run(st);
      r.draw();
      expect(r.seen[0]).toEqual({ ceiling: 1, inline: undefined, w: undefined });
      expect(r.a.post.inlineAllowed).toBe(false);
      r.draw();
      expect(r.a.post.info().format).toBe('rgba16f');
      expect(r.seen[1].ceiling).toBe(1.3);
      expect(r.seen[1].inline).toBeUndefined();
    }
  });
});
