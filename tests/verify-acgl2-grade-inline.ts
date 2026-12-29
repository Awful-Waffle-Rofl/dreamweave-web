/**
 * The inline colour grade as a program variant (E3 cost cut): a grade-only frame draws on the canvas with no scene target, every scene program having a compiled TWIN that grades its own
 * colour (shaders/gradeInline.ts). Pins: the grade-off programs are the programs they were (no grade text in them), the twins carry the call, an instance that never asks compiles no twin and
 * one that asks holds the twin in place of the plain program (a frame without the grade packs no picture size), the host frame follows the twins' state (pending = today's canvas frame, failed =
 * the chain's stage), and the chain keeps the stage for any frame that has another stage. The rules of the one held copy are in tests/verify-acgl2-one-copy.ts.
 */
import { describe, expect, it } from 'vitest';
import { FRAME_BYTES, FRAME_FLOATS, FRAME_OFFSET, packFrame } from '../packages/acgl2/src/gl/Ubo.js';
import { programSources, multiProgramSources, fadeProgramSources, swayProgramSources, waterProgramSources, waterLevel2ProgramSources, grassProgramSources } from '../packages/acgl2/src/shaders/index.js';
import { gradeTwinFragment, hasGradeTwin } from '../packages/acgl2/src/shaders/gradeInline.js';
import { GLSL_GRADE_CORE } from '../packages/acgl2/src/shaders/gradeMath.js';
import { GRADE_FRAGMENT } from '../packages/acgl2/src/shaders/grade.js';
import { GRADE_PRESETS } from '../packages/world-geom/src/records/grade.js';
import { Acgl2, PostChain, ProgramSet, type PostStage } from '../packages/acgl2/src/index.js';
import { PIPE_LAND, PIPE_MESH_OPAQUE } from '../packages/acgl2/src/draw/Pipelines.js';
import { drawAcgl2Frame, type Acgl2FrameApi } from '../packages/renderer/src/dreamweave/acgl2/frame.ts';
import { createFakeGl } from './_harness/acgl2FakeGl.ts';
import { lookOfProgram } from './_harness/acgl2Looks.ts';
import { frame as worldFrame, rig } from './_harness/acgl2WorldRig.ts';

const PARAMS = { multiDraw: false } as never;
const allSources = () => [
  ...programSources(PARAMS), ...multiProgramSources(PARAMS), ...fadeProgramSources(PARAMS, true, true),
  ...swayProgramSources(PARAMS, { single: true, multi: true, fadeSingle: true, fadeMulti: true }), ...waterProgramSources(PARAMS), ...waterLevel2ProgramSources(PARAMS), ...grassProgramSources(),
];

describe('the grade-off programs are the programs they were', () => {
  it('no program source carries any grade text: the twin is made at compile time from the plain source', () => {
    for (const s of allSources()) {
      expect(s.fragment, s.name).not.toContain('acGradeCore');
      expect(s.fragment, s.name).not.toContain('acBaseMain');
      expect(s.vertex, s.name).not.toContain('acGradeCore');
    }
  });
  it('the Frame BUFFER holds 56 floats (the picture size rides in the unused detail.zw; the distance-rule fog origin took 44..47 and W1\'s two vivid-grade vec4s moved to 48..55, which only the vivid variants declare)', () => {
    expect([FRAME_FLOATS, FRAME_BYTES]).toEqual([56, 224]);
    expect(FRAME_OFFSET.gradeWidth).toBe(38);
    expect(FRAME_OFFSET.gradeHeight).toBe(39);
  });
});

describe('the twins', () => {
  const graded = allSources().filter((s) => hasGradeTwin(s.name));
  it('exactly the picture-writing scene programs have one: not the punch, the shadow caster, the contact shadow, the markers or the additive stars', () => {
    const names = new Set(allSources().map((s) => s.name));
    for (const n of ['land', 'mesh', 'cell', 'particle', 'sky', 'horizon', 'skygrad', 'veil', 'meshMulti', 'cellMulti', 'meshFade', 'cellFade', 'meshSway', 'landWater', 'landWater2', 'grass']) {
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
      // The exact transform: the original source with only its main renamed, then the shared core and the wrapper main (graded only where the Frame block carries a picture size).
      expect(t, s.name).toBe(`${s.fragment.replace('void main()', 'void acBaseMain()')}\n${GLSL_GRADE_CORE}void main() {\n  acBaseMain();\n  if ( u_fogParams.z > 0.5 && u_detailTiling.z >= 1.0 ) o_color.rgb = acGradeCore( o_color.rgb, gl_FragCoord.xy, u_detailTiling.zw, 1.0, 1.15 );\n}\n`);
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
  it('the one held copy: the twin takes the plain program\'s place (which is freed), and stays bound whether or not a frame is graded', () => {
    const { fake, a } = fresh();
    const set = (a as unknown as { programs: ProgramSet }).programs;
    const plain = set.programs.get('land')!.handle, punch = set.programs.get('punch')!.handle;
    for (let i = 0; i < 5 && a.gradeInlineState() !== 'ready'; i++) { /* poll */ }
    const twin = set.programs.get('land')!.handle;
    expect([lookOfProgram(fake, plain), lookOfProgram(fake, twin)]).toEqual([0, 1]);
    expect(fake.deleted('program')).toContain(plain);
    for (const on of [true, false, true]) { (a as unknown as { gradeApply(on: boolean): void }).gradeApply(on); expect(set.programs.get('land')!.handle).toBe(twin); }
    expect(set.programs.get('punch')!.handle).toBe(punch); // a program with no twin is untouched
  });
  it('a twin that fails to link is the failed state: logged once, the plain programs kept and the instance healthy', () => {
    const fake = createFakeGl({ canvasSamples: 4, extensions: ['EXT_color_buffer_float'], failLinkContaining: 'acBaseMain' });
    const logs: string[] = []; const w = console.warn; console.warn = (m: unknown) => { logs.push(String(m)); };
    try {
      const a = new Acgl2({ gl: fake.gl }); a.finishPrograms();
      let st = a.gradeInlineState();
      for (let i = 0; i < 5 && st === 'pending'; i++) st = a.gradeInlineState();
      expect(st).toBe('failed');
      expect(a.gradeInlineState()).toBe('failed');
      expect(logs.filter((l) => l.includes('inline colour grade')).length).toBe(1);
      expect(a.health.ok).toBe(true);
      const set = (a as unknown as { programs: ProgramSet }).programs;
      expect(lookOfProgram(fake, set.programs.get('land')!.handle)).toBe(0);
    } finally { console.warn = w; }
  });
});

describe('the pipeline table and the shadow receiver follow a raise (the table holds program handles, the shadow pass wrote its receiver uniforms to them)', () => {
  const fresh = () => {
    const fake = createFakeGl({ canvasSamples: 4, extensions: ['EXT_color_buffer_float'] });
    const a = new Acgl2({ gl: fake.gl }); a.finishPrograms();
    const priv = a as unknown as { programs: ProgramSet; gradeApply(on: boolean): void; shadowPass: { applied: number; enterOff(): void } | null };
    const raise = (): void => { for (let i = 0; i < 5 && a.gradeInlineState() !== 'ready'; i++) { /* poll */ } };
    return { fake, a, priv, raise };
  };
  it('standardPipelines() hands out the plain program before the raise and the twin after it', () => {
    const { a, priv, raise } = fresh();
    const plain = priv.programs.programs.get('land')!.handle;
    expect(a.standardPipelines()![PIPE_LAND].program.handle).toBe(plain);
    raise();
    const twin = priv.programs.programs.get('land')!.handle;
    expect(twin).not.toBe(plain);
    expect(a.standardPipelines()![PIPE_LAND].program.handle).toBe(twin);
    expect(a.standardPipelines()![PIPE_MESH_OPAQUE].program.handle).toBe(priv.programs.programs.get('mesh')!.handle);
  });
  it('F3: a raise re-arms the shadow receiver; a frame turning the grade on or off binds nothing new and re-arms nothing', () => {
    const { priv, raise } = fresh();
    priv.shadowPass!.enterOff();
    expect(priv.shadowPass!.applied).toBe(0);
    raise();
    expect(priv.shadowPass!.applied).toBe(-1);
    priv.shadowPass!.enterOff();
    priv.gradeApply(true); priv.gradeApply(false); raise();
    expect(priv.shadowPass!.applied).toBe(0);
  });
});

describe('F2: a program set built after the grade went inline joins it', () => {
  const live = () => {
    const fake = createFakeGl({ canvasSamples: 4, extensions: ['EXT_color_buffer_float'] });
    const a = new Acgl2({ gl: fake.gl }); a.finishPrograms();
    for (let i = 0; i < 5 && a.gradeInlineState() !== 'ready'; i++) { /* poll */ }
    const priv = a as unknown as {
      programs: ProgramSet; fadeSet: ProgramSet | null; swaySet: ProgramSet | null; gradeApply(on: boolean): void;
      swayProgramsReady(fade: boolean, forceMulti?: boolean): boolean; fadeProgramsReady(forceMulti?: boolean): boolean; applySway(on: boolean): void;
    };
    priv.gradeApply(true);
    return { fake, a, priv };
  };
  it('a sway set made while the grade is inline is built as twins, and the table holds them; the frame stays ready throughout', () => {
    const { fake, a, priv } = live();
    let guard = 0;
    while (!priv.swayProgramsReady(false) && guard++ < 10) expect(a.gradeInlineState()).toBe('ready');
    expect(priv.swaySet).not.toBeNull();
    const twin = priv.swaySet!.programs.get('meshSway')!;
    expect(lookOfProgram(fake, twin.handle)).toBe(1);
    priv.applySway(true);
    expect(a.standardPipelines()![PIPE_MESH_OPAQUE].program.handle).toBe(twin.handle);
    expect(a.gradeInlineState()).toBe('ready');
  });
  it('a fade set made while the grade is inline is built as twins', () => {
    const { fake, a, priv } = live();
    let guard = 0;
    while (!priv.fadeProgramsReady() && guard++ < 10) expect(a.gradeInlineState()).toBe('ready');
    const p = priv.fadeSet!.programs.get('meshFade')!;
    expect(lookOfProgram(fake, p.handle)).toBe(1);
    expect(a.standardPipelines()![PIPE_MESH_OPAQUE].programFade!.handle).toBe(p.handle);
  });
  it('a feature set whose links are still running does not drop the whole frame out of the grade, and turns on once its twins have linked', () => {
    const fake = createFakeGl({ canvasSamples: 4, extensions: ['EXT_color_buffer_float', 'KHR_parallel_shader_compile'] });
    const a = new Acgl2({ gl: fake.gl }); a.finishPrograms();
    for (let i = 0; i < 5 && a.gradeInlineState() !== 'ready'; i++) { /* poll */ }
    expect(a.gradeInlineState()).toBe('ready');
    const priv = a as unknown as { swaySet: ProgramSet | null; gradeApply(on: boolean): void; swayProgramsReady(fade: boolean): boolean };
    priv.gradeApply(true);
    fake.setOptions({ completion: () => false });
    priv.swayProgramsReady(false); // creates the set
    expect(a.gradeInlineState()).toBe('ready'); // still graded while the sway programs link
    expect(priv.swayProgramsReady(false)).toBe(false);
    fake.setOptions({ completion: () => true });
    let guard = 0;
    while (!priv.swayProgramsReady(false) && guard++ < 5) { /* frame boundaries */ }
    expect(lookOfProgram(fake, priv.swaySet!.programs.get('meshSway')!.handle)).toBe(1);
    expect(a.gradeInlineState()).toBe('ready');
  });
});

describe('F4: disposing frees the twins that were still linking, and freed twins are not rebuilt', () => {
  const caps = (a: Acgl2): never => (a as unknown as { caps: never }).caps;
  it('dispose mid-raise deletes every program and shader it made', () => {
    const fake = createFakeGl({ canvasSamples: 4, extensions: ['EXT_color_buffer_float'] });
    const a = new Acgl2({ gl: fake.gl });
    const set = (a as unknown as { programs: ProgramSet }).programs;
    set.raiseTo(2); // twins started, none resolved
    set.dispose();
    const made = fake.created('program').length, gone = fake.deleted('program').length;
    expect(gone).toBe(made);
    expect(fake.deleted('shader').length).toBe(fake.created('shader').length);
  });
  it('after the raises are dropped (the grade is off) a later compile of the set\'s plain look starts no raise', () => {
    const fake = createFakeGl({ canvasSamples: 4, extensions: ['EXT_color_buffer_float'] });
    const a = new Acgl2({ gl: fake.gl });
    const set = new ProgramSet(fake.gl, caps(a), programSources(PARAMS).filter((x) => x.name === 'land'), { look: 1, keepCopies: true });
    set.finish();
    set.dropFrom(1);
    const before = fake.created('program').length;
    set.compile(multiProgramSources(PARAMS).filter((x) => hasGradeTwin(x.name)));
    expect(fake.created('program').length - before).toBe(multiProgramSources(PARAMS).filter((x) => hasGradeTwin(x.name)).length); // the plain ones only
  });
});

describe('F6: a source that cannot be wrapped is a failed copy, not a throw out of the frame', () => {
  it('two mains in a graded program: raising does not throw, the set reports the failure, the plain program is unharmed', () => {
    const fake = createFakeGl({ canvasSamples: 4, extensions: ['EXT_color_buffer_float'] });
    const a = new Acgl2({ gl: fake.gl });
    const caps = (a as unknown as { caps: never }).caps;
    const bad = { ...programSources(PARAMS).find((x) => x.name === 'land')!, fragment: 'void main() {}\nvoid main() {}\n' };
    const failed: string[] = [];
    const set = new ProgramSet(fake.gl, caps, [bad], { onLookFail: (_look, why) => { failed.push(why); } });
    expect(set.finish()).toBeNull();
    const plain = set.programs.get('land')!;
    expect(() => set.raiseTo(1)).not.toThrow();
    expect(failed.join()).toMatch(/land.*no single void main/);
    expect(set.programs.get('land')).toBe(plain);
  });
});

describe('F5: the failure latch and the unhealthy case', () => {
  it('an unhealthy instance reports pending (a transient state never latches the chain\'s stage); a link failure stays failed until a context restore bumps the epoch', () => {
    const fake = createFakeGl({ canvasSamples: 4, extensions: ['EXT_color_buffer_float'] });
    const a = new Acgl2({ gl: fake.gl }); a.finishPrograms();
    const priv = a as unknown as { healthState: { ok: boolean; reason?: string } };
    const was = priv.healthState;
    priv.healthState = { ok: false, reason: 'test' };
    expect(a.gradeInlineState()).toBe('pending');
    priv.healthState = was;
    expect(a.gradeEpoch).toBe(0);
  });
  it('the host re-arms the inline grade when the instance\'s epoch moves (a context restore), and not otherwise', () => {
    const fogOff = { on: false, color: new Float32Array(3), near: 0, far: 0 };
    const fake = createFakeGl({ canvasSamples: 4, extensions: ['EXT_color_buffer_float'] });
    const a = new Acgl2({ gl: fake.gl });
    a.post.grade = true;
    let state: 'ready' | 'pending' | 'failed' = 'failed'; let epoch = 0;
    const api: Acgl2FrameApi = {
      invalidateGlState: () => {}, beginFrame: () => {}, drawSky: () => 0, drawOpaque: () => {}, drawAlpha: () => {},
      gradeInlineState: () => state, get gradeEpoch() { return epoch; },
    };
    const world = { getDrawingBufferSize: (v: { x: number; y: number }) => { v.x = 64; v.y = 32; return v; }, getContext: () => fake.gl };
    const draw = () => drawAcgl2Frame({ world, background: null, acgl2: api, sky: true, input: () => ({ frame: 1, hdrCeiling: 1.3 }) as never, now: () => 0, fog: fogOff as never, post: a.post });
    draw();
    expect(a.post.inlineAllowed).toBe(false);
    draw(); // same epoch: stays the chain's stage
    expect(a.post.inlineAllowed).toBe(false);
    epoch = 1; state = 'ready';
    draw(); // restored: the inline grade is tried again, and the twins are ready
    expect(a.post.inlineAllowed).toBe(true);
    expect(a.post.gradeInline()).toBe(true);
  });
  it('restoreContext moves the epoch and clears the failure', () => {
    const fake = createFakeGl({ canvasSamples: 4, extensions: ['EXT_color_buffer_float'], failLinkContaining: 'acBaseMain' });
    const logs: string[] = []; const w = console.warn; console.warn = (m: unknown) => { logs.push(String(m)); };
    try {
      const a = new Acgl2({ gl: fake.gl }); a.finishPrograms();
      let st = a.gradeInlineState();
      for (let i = 0; i < 5 && st === 'pending'; i++) st = a.gradeInlineState();
      expect(st).toBe('failed');
      expect(a.gradeInlineState()).toBe('failed');
      const e = a.gradeEpoch;
      a.restoreContext();
      expect(a.gradeEpoch).toBe(e + 1);
      expect(a.gradeInlineState()).not.toBe('failed'); // the failure is cleared (the new programs have not finished: pending)
    } finally { console.warn = w; }
  });
});

describe('a grade-off frame compiles nothing and never asks the twins', () => {
  it('through drawAcgl2Frame with the grade off: the program count is unchanged and gradeInlineState is never called', () => {
    const fogOff = { on: false, color: new Float32Array(3), near: 0, far: 0 };
    const fake = createFakeGl({ canvasSamples: 4, extensions: ['EXT_color_buffer_float'] });
    const a = new Acgl2({ gl: fake.gl }); a.finishPrograms();
    a.post.grade = false;
    let asked = 0;
    const api: Acgl2FrameApi = { invalidateGlState: () => {}, beginFrame: () => {}, drawSky: () => 0, drawOpaque: () => {}, drawAlpha: () => {}, gradeInlineState: () => { asked++; return 'ready'; } };
    const world = { getDrawingBufferSize: (v: { x: number; y: number }) => { v.x = 64; v.y = 32; return v; }, getContext: () => fake.gl };
    for (let i = 0; i < 3; i++) drawAcgl2Frame({ world, background: null, acgl2: api, sky: true, input: () => ({ frame: 1, hdrCeiling: 1 }) as never, now: () => 0, fog: fogOff as never, post: a.post });
    expect(asked).toBe(0); // (this fake api never reaches Acgl2, so it says nothing about compiling: the test below does)
  });
  it('on the real instance: a grade-off bind every frame compiles nothing and builds no twin', () => {
    const fake = createFakeGl({ canvasSamples: 4, extensions: ['EXT_color_buffer_float'] });
    const a = new Acgl2({ gl: fake.gl }); a.finishPrograms();
    const priv = a as unknown as { gradeApply(on: boolean): void; programs: ProgramSet };
    const programs = fake.created('program').length;
    for (let i = 0; i < 20; i++) priv.gradeApply(false);
    expect(fake.created('program').length).toBe(programs);
    expect(lookOfProgram(fake, priv.programs.programs.get('land')!.handle)).toBe(0);
  });
  it('a twin that failed to link leaves the plain programs bound, and the next beginFrame binds them', () => {
    const fake = createFakeGl({ canvasSamples: 4, extensions: ['EXT_color_buffer_float'], failLinkContaining: 'acBaseMain' });
    const w = console.warn; console.warn = () => {};
    try {
      const a = new Acgl2({ gl: fake.gl }); a.finishPrograms();
      let st = a.gradeInlineState();
      for (let i = 0; i < 5 && st === 'pending'; i++) st = a.gradeInlineState();
      expect(st).toBe('failed');
      const set = (a as unknown as { programs: ProgramSet }).programs;
      expect(lookOfProgram(fake, set.programs.get('land')!.handle)).toBe(0);
      expect(a.standardPipelines()![PIPE_LAND].program.handle).toBe(set.programs.get('land')!.handle); // the table holds the plain programs, none of the freed twins
    } finally { console.warn = w; }
  });
});

describe('the per-frame bind allocates nothing', () => {
  it('gradeApply walks a fixed eight-slot list (the soft glow set is the eighth): the list is the same object, never resized, every frame (a length reset and refill reallocates its store each frame)', () => {
    const fake = createFakeGl({ canvasSamples: 4, extensions: ['EXT_color_buffer_float'] });
    const a = new Acgl2({ gl: fake.gl }); a.finishPrograms();
    const priv = a as unknown as { gradeScratch: Array<ProgramSet | null>; gradeApply(on: boolean): void; programs: ProgramSet };
    const list = priv.gradeScratch;
    for (let i = 0; i < 20; i++) { priv.gradeApply(i % 2 === 0); expect(priv.gradeScratch).toBe(list); expect(list.length).toBe(8); }
    expect(list[0]).toBe(priv.programs);
    expect(list.slice(1)).toEqual([null, null, null, null, null, null, null]);
  });
});

describe('N1: a feature set still linking when the grade first asks is raised then', () => {
  it('the sway set made before the first gradeInlineState call is raised by it, and holds its twins when its links finish', () => {
    const fake = createFakeGl({ canvasSamples: 4, extensions: ['EXT_color_buffer_float', 'KHR_parallel_shader_compile'] });
    const a = new Acgl2({ gl: fake.gl }); a.finishPrograms();
    const priv = a as unknown as { swaySet: ProgramSet | null; swayProgramsReady(fade: boolean): boolean };
    fake.setOptions({ completion: () => false });
    priv.swayProgramsReady(false); // the set is made while the grade has never asked: plain
    const before = fake.created('program').length;
    expect(a.gradeInlineState()).toBe('pending'); // the grade asks: the main set's twins start, and so do the compiling sway set's
    expect(fake.created('program').length).toBeGreaterThan(before);
    fake.setOptions({ completion: () => true });
    let guard = 0;
    while (!priv.swayProgramsReady(false) && guard++ < 5) { /* frame boundaries */ }
    expect(a.gradeInlineState()).toBe('ready');
    expect(lookOfProgram(fake, priv.swaySet!.programs.get('meshSway')!.handle)).toBe(1);
  });
});

describe('N2: freeing a copy never leaves one current', () => {
  it('a plain program that is the context\'s current one is unbound before the switch frees it', () => {
    const fake = createFakeGl({ canvasSamples: 4, extensions: ['EXT_color_buffer_float'] });
    const a = new Acgl2({ gl: fake.gl }); a.finishPrograms();
    const set = (a as unknown as { programs: ProgramSet }).programs;
    const plain = set.programs.get('land')!;
    fake.gl.useProgram(plain.handle);
    expect(fake.gl.getParameter(fake.gl.CURRENT_PROGRAM)).toBe(plain.handle);
    for (let i = 0; i < 5 && a.gradeInlineState() !== 'ready'; i++) { /* poll */ }
    expect(fake.deleted('program')).toContain(plain.handle);
    expect(fake.gl.getParameter(fake.gl.CURRENT_PROGRAM)).toBeNull();
  });
});

describe('the reused input object: on -> off -> on (the host builds ONE FrameInput and reuses it every frame)', () => {
  const fogOff = { on: false, color: new Float32Array(3), near: 0, far: 0 };
  const setup = () => {
    const r = rig({}, { canvasSamples: 4, extensions: ['EXT_color_buffer_float'] });
    for (let i = 0; i < 5 && r.a.gradeInlineState() !== 'ready'; i++) { /* poll */ }
    expect(r.a.gradeInlineState()).toBe('ready');
    const inp = worldFrame([0, 0, 0]); inp.hdrCeiling = 1.3;
    const api: Acgl2FrameApi = {
      invalidateGlState: () => {}, beginFrame: (f) => r.a.beginFrame(f), drawSky: () => 0, drawOpaque: () => {}, drawAlpha: () => {},
      gradeInlineState: () => r.a.gradeInlineState(), gradeStats: r.a.gradeStats, get gradeEpoch() { return r.a.gradeEpoch; },
    };
    const world = { getDrawingBufferSize: (v: { x: number; y: number }) => { v.x = 64; v.y = 32; return v; }, getContext: () => r.fake.gl };
    const draw = () => drawAcgl2Frame({ world, background: null, acgl2: api, sky: false, input: () => inp, now: () => 0, fog: fogOff as never, post: r.a.post });
    const packed = (): number[] => { const b = r.fake.bufferBytes(r.a.ubos!.frameBuffer)!; const f = new Float32Array(b.buffer, b.byteOffset, FRAME_FLOATS); return [f[FRAME_OFFSET.gradeWidth], f[FRAME_OFFSET.gradeHeight]]; };
    const bound = (): number => lookOfProgram(r.fake, (r.a as unknown as { programs: ProgramSet }).programs.programs.get('land')!.handle);
    return { r, inp, draw, packed, bound };
  };
  it('an off frame after an inline frame packs size 0 (the held twin then draws ungraded), and the next on frame grades again; the counters read what was bound and packed', () => {
    const { r, inp, draw, packed, bound } = setup();
    r.a.post.grade = true; draw();
    expect([inp.gradeInline, inp.gradeWidth, inp.gradeHeight, bound(), packed()]).toEqual([true, 64, 32, 1, [64, 32]]);
    expect({ ...r.a.gradeStats }).toEqual({ graded: 1, twinsNoSize: 0, plain: 0 });
    r.a.post.grade = false; draw(); draw();
    expect([inp.gradeInline, inp.gradeWidth, inp.gradeHeight, bound(), packed()]).toEqual([false, 0, 0, 1, [0, 0]]);
    expect({ ...r.a.gradeStats }).toEqual({ graded: 1, twinsNoSize: 0, plain: 2 });
    r.a.post.grade = true; draw();
    expect([inp.gradeInline, bound(), packed()]).toEqual([true, 1, [64, 32]]);
    expect({ ...r.a.gradeStats }).toEqual({ graded: 2, twinsNoSize: 0, plain: 2 });
  });
  it('the counter reads what was packed, not the intent: twins bound with no size count as twinsNoSize, and a stale flag shows as graded frames while the host decided none', () => {
    const { r, inp } = setup();
    inp.gradeInline = true; inp.gradeWidth = 0; inp.gradeHeight = 0;
    r.a.beginFrame(inp);
    expect({ ...r.a.gradeStats }).toEqual({ graded: 0, twinsNoSize: 1, plain: 0 });
    inp.gradeWidth = 64; inp.gradeHeight = 32;
    r.a.beginFrame(inp); // what frame.ts used to leave behind on every later frame
    expect({ ...r.a.gradeStats }).toEqual({ graded: 1, twinsNoSize: 1, plain: 0 });
  });
});
