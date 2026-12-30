/**
 * One copy of each acgl2 scene program, at the highest colour look wanted (gl/ProgramSet.ts, Acgl2 "colour looks"): what is compiled at login, that lowering compiles nothing, that raising
 * switches every set in one frame, that a late set never makes a frame mix looks, what each failed copy does, context restore, and the `?onecopy=0` behaviour. Frames are drawn by the real host
 * frame (`drawAcgl2Frame`) over the real `Acgl2.beginFrame` on the fake GL; looks are read from the text the fake linked and from the Frame block's bytes (tests/_harness/acgl2Looks.ts).
 */
import { describe, expect, it } from 'vitest';
import { Acgl2, ProgramSet, type Acgl2Init } from '../packages/acgl2/src/index.js';
import { programSources, multiProgramSources, fadeProgramSources, swayProgramSources, waterProgramSources, type ProgramSource } from '../packages/acgl2/src/shaders/index.js';
import { hasGradeTwin } from '../packages/acgl2/src/shaders/gradeInline.js';
import { GRADE_PRESETS } from '../packages/world-geom/src/records/grade.js';
import { drawAcgl2Frame, type Acgl2FrameApi } from '../packages/renderer/src/dreamweave/acgl2/frame.ts';
import { initGradeLook } from '../packages/renderer/src/dreamweave/acgl2/gradeHost.ts';
import { ONE_COPY_DREAMWEAVE_DEFAULT, perfSwitchOn } from '../packages/renderer/src/dreamweave/perf/perfSwitch.ts';
import { createFakeGl, type FakeGlOptions } from './_harness/acgl2FakeGl.ts';
import { frame as worldFrame, rig } from './_harness/acgl2WorldRig.ts';
import { below, boundLooks, copiesOf, frameLook, linksByName, lookOfProgram, setsOf, tamper, type Tamper } from './_harness/acgl2Looks.ts';
import { TestCamera, TestNode } from './_harness/testNode.js';
import { recordOfCamera } from './_harness/cameraRecordOf.js';
import { noopGl } from './_harness/acgl2NoopGl.ts';
import type { WorldCanvas } from '../packages/renderer/src/scene/WorldCanvas.ts';
import { Acgl2FeedHub } from '../packages/renderer/src/dreamweave/acgl2/feed.ts';
import { installAcgl2, type Acgl2InstallDeps, type Acgl2Instance, type Acgl2SceneHost } from '../packages/renderer/src/dreamweave/acgl2/install.ts';

type Wanted = 'none' | 'grade' | 'vivid';
const EXT = ['EXT_color_buffer_float', 'KHR_parallel_shader_compile'];
const LOOK = { none: 0, grade: 1, vivid: 2 } as const;

interface Priv {
  shaderParams: never;
  fadeSet: ProgramSet | null; swaySet: ProgramSet | null; softSet: ProgramSet | null; waterProgs: ProgramSet | null;
  fadeProgramsReady(forceMulti?: boolean): boolean; swayProgramsReady(fade: boolean, forceMulti?: boolean): boolean;
  applySoft(want: boolean): void; newSet(src: ProgramSource[]): ProgramSet; setReady(s: ProgramSet): boolean; finishSet(s: ProgramSet): string | null;
  swayFailure: string | null; fadeFailure: string | null;
}

/** An Acgl2 on the fake GL with its link queries tampered, and the host frame that drives it. */
function host(init: Omit<Acgl2Init, 'gl'> = {}, fakeOpts: FakeGlOptions = {}, before?: (t: Tamper) => void) {
  let t!: Tamper;
  const r = rig(init, { canvasSamples: 4, extensions: EXT, ...fakeOpts }, (fake) => { t = tamper(fake); before?.(t); });
  const priv = r.a as unknown as Priv;
  const params = priv.shaderParams;
  const inp = worldFrame([0, 0, 0]); inp.hdrCeiling = 1.3;
  const api: Acgl2FrameApi = {
    invalidateGlState: () => {}, beginFrame: (f) => r.a.beginFrame(f), drawSky: () => 0, drawOpaque: () => {}, drawAlpha: () => {},
    gradeInlineState: () => r.a.gradeInlineState(), gradeStats: r.a.gradeStats, get gradeEpoch() { return r.a.gradeEpoch; },
  };
  const world = { getDrawingBufferSize: (v: { x: number; y: number }) => { v.x = 64; v.y = 32; return v; }, getContext: () => r.fake.gl };
  const fog = { on: false, color: new Float32Array(3), near: 0, far: 0 };
  const want = (w: Wanted): void => {
    r.a.post.grade = w !== 'none';
    const p = w === 'vivid' ? GRADE_PRESETS.vivid : null;
    (r.a.post as { gradeParams: ArrayLike<number> | null }).gradeParams = p;
    inp.gradeParams = p;
  };
  /** One host frame; returns the look its Frame block asks for, after checking no bound program is below it. */
  const draw = (): number => {
    drawAcgl2Frame({ world, background: null, acgl2: api, sky: false, input: () => inp, now: () => 0, fog: fog as never, post: r.a.post });
    expect(below(r.fake, r.a), 'a frame mixing looks').toEqual([]);
    return frameLook(r.fake, r.a);
  };
  const base = () => programSources(params);
  const links = () => r.fake.count('linkProgram');
  return { ...r, t, priv, inp, want, draw, params, base, links };
}
type Host = ReturnType<typeof host>;

/** The looks bound, by set, as sorted unique values. */
const looks = (h: Host): number[] => [...new Set(boundLooks(h.fake, h.a).map((r) => r.look))].sort();
const graded = (s: ProgramSource[]): ProgramSource[] => s.filter((x) => hasGradeTwin(x.name));

const warnings = <T>(fn: (warns: string[]) => T): T => {
  const warns: string[] = []; const w = console.warn; console.warn = (...m: unknown[]) => { warns.push(m.map(String).join(' ')); };
  try { return fn(warns); } finally { console.warn = w; }
};
const VIVID_OFF = 'vivid colour grade programs failed';
const GRADE_OFF = 'inline colour grade programs failed';
const count = (warns: string[], text: string): number => warns.filter((m) => m.includes(text)).length;

/** Make the fade, sway, soft and water sets and link them (frames at the current look in between, as a host would). */
function lateSets(h: Host): void {
  for (let i = 0; i < 6; i++) {
    h.priv.fadeProgramsReady();
    h.priv.swayProgramsReady(false);
    h.priv.applySoft(true);
    if (h.priv.waterProgs === null) h.priv.waterProgs = h.priv.newSet(waterProgramSources(h.params));
    else if (h.priv.setReady(h.priv.waterProgs)) h.priv.finishSet(h.priv.waterProgs);
    h.draw();
  }
}

describe('at login: one copy of each program, at the wanted look', () => {
  it.each(['none', 'grade', 'vivid'] as const)('look %s: each graded program name links exactly once, nothing is freed, and frames that want that look draw it at once', (w) => {
    const h = host({ look: w });
    h.want(w);
    for (let i = 0; i < 4; i++) expect(h.draw()).toBe(LOOK[w]);
    const by = linksByName(h.fake, h.base());
    expect(graded(h.base()).length).toBeGreaterThanOrEqual(5);
    for (const s of h.base()) expect(by.get(s.name), s.name).toEqual([hasGradeTwin(s.name) ? LOOK[w] : 0]);
    const bound = new Set(setsOf(h.a).flatMap((s) => [...s.programs.values()].map((p) => p.handle)));
    expect(h.fake.deleted('program').filter((p) => bound.has(p as never))).toEqual([]);
  });
  it('counts: one copy per name at every look, against plain + grade + vivid with ?onecopy=0 on High', () => {
    const count1 = (w: Wanted, oneCopy: boolean): number => {
      const h = host({ look: w, oneCopy });
      h.want(w);
      for (let i = 0; i < 6; i++) h.draw();
      return [...linksByName(h.fake, h.base()).values()].reduce((s, v) => s + v.length, 0);
    };
    const names = host().base().length, twins = graded(host().base()).length;
    const got = { none: count1('none', true), grade: count1('grade', true), vivid: count1('vivid', true), before: { none: count1('none', false), grade: count1('grade', false), vivid: count1('vivid', false) } };
    console.log(`[one-copy] base set: ${names} programs, ${twins} graded; links ${JSON.stringify(got)}`);
    expect([got.none, got.grade, got.vivid]).toEqual([names, names, names]);
    expect(got.before).toEqual({ none: names, grade: names + twins, vivid: names + 2 * twins });
  });
  it('a late set is built once too, at the look the others hold', () => {
    const h = host({ look: 'vivid' });
    h.want('vivid');
    lateSets(h);
    const src = [...fadeProgramSources(h.params, true, false), ...swayProgramSources(h.params, { single: true, multi: false, fadeSingle: false, fadeMulti: false }), ...waterProgramSources(h.params)];
    const by = linksByName(h.fake, src);
    for (const s of src) expect(by.get(s.name), s.name).toEqual([hasGradeTwin(s.name) ? 2 : 0]);
    expect(looks(h)).toEqual([2]);
  });
  it('the init option is what the graphics settings say: none without the grade, grade, or vivid', () => {
    expect([initGradeLook(undefined), initGradeLook(null), initGradeLook({ grade: false, vividGrade: true }), initGradeLook({ grade: true }), initGradeLook({ grade: true, vividGrade: true })])
      .toEqual(['none', 'none', 'none', 'grade', 'vivid']);
  });
  it('?onecopy=0 turns it off in the DreamWeave edition', () => {
    const i = { search: '', dreamWeave: true, urlOverrides: false, dreamWeaveDefault: ONE_COPY_DREAMWEAVE_DEFAULT };
    expect([perfSwitchOn('onecopy', i), perfSwitchOn('onecopy', { ...i, search: '?onecopy=0' }), perfSwitchOn('onecopy', { ...i, dreamWeave: false })]).toEqual([true, false, false]);
  });
});

describe('lowering compiles nothing and takes effect at once', () => {
  it('vivid -> grade -> none -> vivid: no shader, no link, nothing freed; the very next frame draws the wanted look', () => {
    const h = host({ look: 'vivid' });
    h.want('vivid');
    lateSets(h);
    const before = [h.fake.count('shaderSource'), h.links(), h.fake.deleted('program').length];
    for (const w of ['grade', 'none', 'vivid', 'none', 'grade', 'vivid'] as const) {
      h.want(w);
      expect(h.draw(), w).toBe(LOOK[w]);
      expect(looks(h), w).toEqual([2]);
    }
    expect([h.fake.count('shaderSource'), h.links(), h.fake.deleted('program').length]).toEqual(before);
  });
  it('a set made while the grade is off is built at the look the others hold, so turning it back on draws graded at once', () => {
    const h = host({ look: 'vivid' });
    h.want('none');
    lateSets(h);
    const by = linksByName(h.fake, swayProgramSources(h.params, { single: true, multi: false, fadeSingle: false, fadeMulti: false }));
    for (const [name, v] of by) expect(v, name).toEqual([hasGradeTwin(name) ? 2 : 0]);
    h.want('vivid');
    expect(h.draw()).toBe(2);
  });
});

describe('raising: the old look keeps drawing, then every set switches in one frame and the old copies are freed', () => {
  it.each([['grade', 'vivid'], ['none', 'grade'], ['none', 'vivid']] as const)('%s -> %s', (from, to) => {
    const h = host({ look: from });
    h.want(from);
    lateSets(h);
    expect(looks(h)).toEqual([LOOK[from]]);
    const old = setsOf(h.a).flatMap((s) => [...s.programs].filter(([n]) => hasGradeTwin(n)).map(([, p]) => p.handle));
    expect(setsOf(h.a).length).toBe(5);
    // Every copy of the new look links except one program of one set.
    h.t.hold = copiesOf(swayProgramSources(h.params, { single: true, multi: false, fadeSingle: false, fadeMulti: false }), [LOOK[to]]);
    h.want(to);
    for (let i = 0; i < 4; i++) {
      expect(h.draw()).toBe(LOOK[from]);
      expect(looks(h)).toEqual([LOOK[from]]);
    }
    expect(h.fake.deleted('program').filter((p) => old.includes(p as never))).toEqual([]);
    h.t.hold = null;
    expect(h.draw()).toBe(LOOK[to]); // one frame
    expect(looks(h)).toEqual([LOOK[to]]);
    for (const p of old) expect(h.fake.deleted('program')).toContain(p);
    expect(h.fake.deleted('program').filter((p) => old.includes(p as never)).length).toBe(old.length);
    const n = h.links();
    for (let i = 0; i < 3; i++) h.draw();
    expect(h.links()).toBe(n);
  });
  it('the pipeline table is rebuilt over the raised copies, and the shadow receiver re-armed', () => {
    const h = host({ look: 'grade' });
    h.want('grade'); h.draw();
    const shadow = (h.a as unknown as { shadowPass: { applied: number; enterOff(): void } }).shadowPass;
    const sets = setsOf(h.a);
    h.t.hold = copiesOf(h.base(), [2]);
    h.want('vivid'); h.draw();
    shadow.enterOff();
    h.t.hold = null;
    expect(h.a.gradeInlineState()).toBe('ready');
    expect(shadow.applied).toBe(-1);
    for (const p of h.a.standardPipelines()!) expect([...sets[0].programs.values()].map((x) => x.handle)).toContain(p.program.handle);
  });
  it('every link of a raise is started before any status is read', () => {
    const h = host({ look: 'grade' });
    h.want('grade'); lateSets(h);
    const from = h.fake.log.length;
    h.want('vivid'); h.draw();
    const log = h.fake.log.slice(from).map((c) => c.name);
    const last = log.lastIndexOf('linkProgram'), first = log.indexOf('getProgramParameter');
    expect(last).toBeGreaterThan(5);
    expect(first).toBeGreaterThan(last);
  });
  it('a set still on its first copy when the raise starts is raised too, and the switch waits for it', () => {
    const h = host({ look: 'none' });
    const sway = swayProgramSources(h.params, { single: true, multi: false, fadeSingle: false, fadeMulti: false });
    h.t.hold = copiesOf(sway, [1]);
    h.priv.swayProgramsReady(false); // made at none, linked, but never polled again by its feature
    h.want('grade');
    for (let i = 0; i < 3; i++) expect(h.draw()).toBe(0);
    h.t.hold = null;
    expect(h.draw()).toBe(1);
    expect(looks(h)).toEqual([1]);
  });
});

describe('a late set never draws below the frame and never makes the others mix', () => {
  it('held while linking: the others keep the vivid look; it joins only once linked, with vivid copies', () => {
    const h = host({ look: 'vivid' });
    h.want('vivid'); h.draw();
    h.t.hold = copiesOf(swayProgramSources(h.params, { single: true, multi: false, fadeSingle: false, fadeMulti: false }), [2]);
    for (let i = 0; i < 3; i++) {
      expect(h.priv.swayProgramsReady(false)).toBe(false);
      expect(h.draw()).toBe(2);
      expect([...h.priv.swaySet!.programs.keys()].filter((n) => hasGradeTwin(n))).toEqual([]);
    }
    h.t.hold = null;
    expect(h.priv.swayProgramsReady(false)).toBe(true);
    expect(h.draw()).toBe(2);
    expect(looks(h)).toEqual([2]);
  });
  it('made during a raise: it is built at the raise\'s look and draws the old one until the switch', () => {
    const h = host({ look: 'grade' });
    h.want('grade'); h.draw();
    h.t.hold = copiesOf(h.base(), [2]);
    h.want('vivid'); h.draw();
    let guard = 0;
    while (!h.priv.fadeProgramsReady() && guard++ < 6) expect(h.draw()).toBe(1);
    expect(boundLooks(h.fake, h.a).filter((r) => r.set === 1).map((r) => r.look)).toContain(2);
    expect(h.draw()).toBe(1); // draw() checks no program is below the frame's look
    h.t.hold = null;
    expect(h.draw()).toBe(2);
    expect(looks(h)).toEqual([2]);
    const by = linksByName(h.fake, fadeProgramSources(h.params, true, false));
    for (const [name, v] of by) expect(v, name).toEqual([hasGradeTwin(name) ? 2 : 0]);
  });
});

describe('a failed copy restarts its set one look lower and says so once', () => {
  const vividText = (_v: string, f: string): boolean => f.includes('acGradeSelect(');
  const gradedText = (_v: string, f: string): boolean => f.includes('void acBaseMain()');
  const swaySources = (h: Host) => swayProgramSources(h.params, { single: true, multi: false, fadeSingle: false, fadeMulti: false });

  it('vivid copy at login: grade copies, one warning, healthy, the grade inline and no vivid compile again', () => warnings((warns) => {
    const h = host({ look: 'vivid' }, {}, (t) => { t.fail = vividText; });
    h.want('vivid');
    expect(h.a.health.ok).toBe(true);
    for (let i = 0; i < 4; i++) expect(h.draw()).toBe(1);
    expect(looks(h)).toEqual([1]);
    for (const [name, v] of linksByName(h.fake, h.base())) expect(v, name).toEqual(hasGradeTwin(name) ? [2, 1] : [0]);
    expect([count(warns, VIVID_OFF), count(warns, GRADE_OFF)]).toEqual([1, 0]);
    lateSets(h);
    for (const [name, v] of linksByName(h.fake, swaySources(h))) expect(v, name).toEqual([hasGradeTwin(name) ? 1 : 0]);
  }));
  it('after a vivid failure a set that is extended later (the multidraw fade pair) is not tried at vivid again', () => warnings(() => {
    const h = host({ look: 'vivid' }, { extensions: [...EXT, 'WEBGL_multi_draw'] });
    h.want('vivid'); lateSets(h);
    const fade = fadeProgramSources(h.params, false, true);
    h.t.fail = copiesOf(swayProgramSources(h.params, { single: false, multi: true, fadeSingle: false, fadeMulti: false }), [2]); // the sway's multidraw form, built after the switch
    h.a.setExecutorOptions({ multidraw: true }); h.a.finishPrograms();
    for (let i = 0; i < 10; i++) { h.priv.swayProgramsReady(false); h.draw(); }
    expect(h.draw()).toBe(1);
    for (let i = 0; i < 6; i++) { h.priv.fadeProgramsReady(); h.draw(); }
    for (const [name, v] of linksByName(h.fake, fade)) expect(v, name).toEqual([hasGradeTwin(name) ? 1 : 0]);
  }));
  it('grade copy too: the plain programs, the grade as a post stage, both said once, healthy', () => warnings((warns) => {
    const h = host({ look: 'vivid' }, {}, (t) => { t.fail = gradedText; });
    h.want('vivid');
    expect(h.a.health.ok).toBe(true);
    expect(h.a.gradeInlineState()).toBe('failed');
    for (let i = 0; i < 3; i++) expect(h.draw()).toBe(0);
    expect(looks(h)).toEqual([0]);
    expect(h.a.post.inlineAllowed).toBe(false);
    expect([count(warns, VIVID_OFF), count(warns, GRADE_OFF)]).toEqual([1, 1]);
  }));
  it('vivid copy on a raise: the grade copies keep drawing, nothing is recompiled', () => warnings((warns) => {
    const h = host({ look: 'grade' });
    h.want('grade'); lateSets(h);
    h.t.fail = vividText;
    const n = h.links();
    h.want('vivid');
    for (let i = 0; i < 4; i++) expect(h.draw()).toBe(1);
    expect(looks(h)).toEqual([1]);
    for (const [name, v] of linksByName(h.fake, h.base())) expect(v, name).toEqual(hasGradeTwin(name) ? [1, 2] : [0]);
    const made = h.links() - n;
    for (let i = 0; i < 3; i++) h.draw();
    expect(h.links() - n).toBe(made);
    expect([count(warns, VIVID_OFF), count(warns, GRADE_OFF)]).toEqual([1, 0]);
    expect(h.a.gradeInlineState()).toBe('ready');
  }));
  it('vivid copy of one set on a raise from none: that set restarts at grade and every set switches to grade', () => warnings((warns) => {
    const h = host({ look: 'none' });
    lateSets(h);
    h.t.fail = copiesOf(swaySources(h), [2]);
    h.want('vivid');
    for (let i = 0; i < 4; i++) h.draw();
    expect(h.draw()).toBe(1);
    for (const [name, v] of linksByName(h.fake, swaySources(h))) expect(v, name).toEqual(hasGradeTwin(name) ? [0, 2, 1] : [0]);
    expect([count(warns, VIVID_OFF), count(warns, GRADE_OFF)]).toEqual([1, 0]);
  }));
  it('grade copy on a raise: the plain copies keep drawing and the post stage takes the grade', () => warnings((warns) => {
    const h = host({ look: 'none' });
    lateSets(h);
    h.t.fail = gradedText;
    h.want('grade');
    for (let i = 0; i < 3; i++) expect(h.draw()).toBe(0);
    expect(h.a.gradeInlineState()).toBe('failed');
    expect(looks(h)).toEqual([0]);
    expect(count(warns, GRADE_OFF)).toBe(1);
  }));
  it('vivid copy of a late set: it restarts at grade, the whole frame drops to the grade with it, and the others keep their copies', () => warnings((warns) => {
    const h = host({ look: 'vivid' });
    h.want('vivid'); h.draw();
    h.t.fail = copiesOf(swaySources(h), [2]);
    let guard = 0;
    while (!h.priv.swayProgramsReady(false) && guard++ < 6) h.draw();
    expect(h.priv.swayProgramsReady(false)).toBe(true);
    expect(h.draw()).toBe(1);
    expect(looks(h)).toEqual([1, 2]);
    for (const [name, v] of linksByName(h.fake, swaySources(h))) expect(v, name).toEqual(hasGradeTwin(name) ? [2, 1] : [0]);
    expect([count(warns, VIVID_OFF), count(warns, GRADE_OFF), h.priv.swayFailure]).toEqual([1, 0, null]);
  }));
  it('vivid copy of a late set during a raise from the grade: no set keeps a vivid copy beside the grade one it draws', () => warnings((warns) => {
    const h = host({ look: 'grade' });
    h.want('grade'); lateSets(h);
    const slow = copiesOf(swaySources(h), [2]);
    h.t.hold = slow; h.t.fail = slow; // the sway set's vivid links: still running while the other sets' vivid copies link, then failed
    h.want('vivid');
    for (let i = 0; i < 4; i++) expect(h.draw()).toBe(1);
    type Held = { copies: Map<string, Array<{ handle: unknown } | undefined>> };
    const vivid = () => setsOf(h.a).flatMap((s) => [...(s as unknown as Held).copies.values()].flatMap((c) => (c[2] ? [c[2].handle] : [])));
    const beside = vivid();
    expect(beside.length).toBeGreaterThan(0);
    h.t.hold = null;
    for (let i = 0; i < 4; i++) expect(h.draw()).toBe(1);
    expect(vivid()).toEqual([]);
    for (const p of beside) expect(h.fake.deleted('program')).toContain(p);
    expect(looks(h)).toEqual([1]);
    expect([count(warns, VIVID_OFF), count(warns, GRADE_OFF), h.a.gradeInlineState()]).toEqual([1, 0, 'ready']);
  }));
  it('grade copy of a late set: the set keeps its plain programs, the other sets keep drawing their copies ungraded under the post stage', () => warnings((warns) => {
    const h = host({ look: 'grade' });
    h.want('grade'); h.draw();
    h.t.fail = copiesOf(swaySources(h), [1, 2]);
    let guard = 0;
    while (!h.priv.swayProgramsReady(false) && guard++ < 6) h.draw();
    expect(h.priv.swayProgramsReady(false)).toBe(true);
    expect(h.draw()).toBe(0);
    expect(h.a.gradeInlineState()).toBe('failed');
    expect([count(warns, GRADE_OFF), h.priv.swayFailure]).toEqual([1, null]);
    for (const [name, p] of h.priv.swaySet!.programs) expect(lookOfProgram(h.fake, p.handle), name).toBe(0);
  }));
  it('plain copy of the base set: unhealthy, and the grade is not blamed', () => warnings((warns) => {
    const fake = createFakeGl({ canvasSamples: 4, extensions: EXT, failLink: true });
    const a = new Acgl2({ gl: fake.gl, look: 'vivid', selfCheck: false });
    expect(a.finishPrograms()).toContain('failed to link');
    expect(a.health.ok).toBe(false);
    expect([count(warns, VIVID_OFF), count(warns, GRADE_OFF)]).toEqual([0, 0]);
  }));
  it('plain copy of a feature set (its own source is broken at every look): that feature is off, the vivid grade stays', () => warnings((warns) => {
    const h = host({ look: 'vivid' });
    h.want('vivid'); h.draw();
    h.t.fail = copiesOf(graded(swaySources(h)), [0, 1, 2]); // the graded programs only: an ungraded one would fail the set before any look is tried
    for (let i = 0; i < 8; i++) { h.priv.swayProgramsReady(false); h.draw(); }
    expect(h.priv.swayFailure).toContain('failed to link');
    expect(h.priv.swaySet).toBeNull();
    expect(h.draw()).toBe(2);
    expect([count(warns, VIVID_OFF), count(warns, GRADE_OFF)]).toEqual([0, 0]);
  }));
  it('a source that cannot be wrapped is a failed copy, not a throw: the plain program links and the look is blamed then', () => {
    const fake = createFakeGl({ canvasSamples: 4, extensions: EXT });
    const a = new Acgl2({ gl: fake.gl });
    const caps = (a as unknown as { caps: never }).caps;
    const bad = { ...programSources({ partsPerRow: 256, surfacesPerRow: 512 }).find((x) => x.name === 'land')!, fragment: 'void main() {}\nvoid main() {}\n' };
    const failed: Array<[number, string]> = [];
    const set = new ProgramSet(fake.gl, caps, [bad], { look: 2, onLookFail: (look, why) => { failed.push([look, why]); } });
    expect(set.finish()).toBeNull();
    expect(set.get('land')).toBeDefined();
    expect(failed.map((f) => f[0])).toEqual([2, 1]);
    expect(failed[1][1]).toMatch(/land.*no single void main/);
  });
  it('linkFailure asks the plain program before it blames a graded copy (the particle records check)', () => {
    const fake = createFakeGl({ canvasSamples: 4, extensions: EXT });
    const t = tamper(fake);
    const a = new Acgl2({ gl: fake.gl });
    const caps = (a as unknown as { caps: never }).caps;
    const land = [programSources({ partsPerRow: 256, surfacesPerRow: 512 }).find((x) => x.name === 'land')!];
    t.fail = copiesOf(land, [2]);
    expect(new ProgramSet(fake.gl, caps, land, { look: 2 }).linkFailure('land')).toBeNull();
    t.fail = copiesOf(land, [0, 2]);
    expect(new ProgramSet(fake.gl, caps, land, { look: 2 }).linkFailure('land')).toContain('failed to link');
  });
});

describe('context restore and dispose', () => {
  it('restore builds one copy of the highest look asked for, and frames draw it at once', () => {
    const h = host({ look: 'grade' });
    h.want('vivid');
    for (let i = 0; i < 3; i++) h.draw();
    h.want('none'); h.draw();
    const from = h.fake.log.length;
    h.a.restoreContext(); h.a.finishPrograms();
    h.want('vivid');
    expect(h.draw()).toBe(2);
    for (const [name, v] of linksByName(h.fake, h.base(), from)) expect(v, name).toEqual([hasGradeTwin(name) ? 2 : 0]);
  });
  it('a failure is forgotten by a restore: the look is tried again', () => warnings(() => {
    const h = host({ look: 'vivid' }, {}, (t) => { t.fail = (_v, f) => f.includes('acGradeSelect('); });
    h.want('vivid'); expect(h.draw()).toBe(1);
    h.t.fail = null;
    h.a.restoreContext(); h.a.finishPrograms();
    expect(h.draw()).toBe(2);
  }));
  it('dispose in the middle of a raise frees every program and shader', () => {
    const h = host({ look: 'grade' });
    h.want('grade'); lateSets(h);
    h.t.hold = () => true;
    const held = setsOf(h.a).flatMap((s) => [...s.programs.values()].map((p) => p.handle as unknown));
    const made = { program: h.fake.created('program').length, shader: h.fake.created('shader').length };
    h.want('vivid'); h.draw();
    for (const s of setsOf(h.a)) s.dispose();
    const gone = new Set<unknown>([...h.fake.deleted('program'), ...h.fake.deleted('shader')]);
    const raised = [...h.fake.created('program').slice(made.program), ...h.fake.created('shader').slice(made.shader)];
    expect(raised.length).toBeGreaterThan(10);
    expect([...raised, ...held].filter((p) => !gone.has(p))).toEqual([]);
  });
  it('multidraw switched on while vivid: the new programs are built once, at vivid', () => {
    const h = host({ look: 'vivid' }, { extensions: [...EXT, 'WEBGL_multi_draw'] });
    h.want('vivid'); h.draw();
    h.a.setExecutorOptions({ multidraw: true });
    h.a.finishPrograms();
    expect(h.draw()).toBe(2);
    for (const [name, v] of linksByName(h.fake, multiProgramSources(h.params))) expect(v, name).toEqual([hasGradeTwin(name) ? 2 : 0]);
    expect(looks(h)).toEqual([2]);
  });
});

describe('?onecopy=0: the copies side by side, as before', () => {
  /** Each frame binds exactly the look it draws. */
  const exact = (h: Host, w: Wanted): void => {
    h.want(w); expect(h.draw(), w).toBe(LOOK[w]); expect(looks(h), w).toEqual([LOOK[w]]);
    for (const p of h.a.standardPipelines()!) if (hasGradeTwin(p.program.name)) expect(lookOfProgram(h.fake, p.program.handle), `table ${p.program.name} at ${w}`).toBe(LOOK[w]);
  };
  it('plain at start whatever the look option; grade and vivid compiled beside it on the first frame that asks; each lower look binds its own copy', () => {
    const h = host({ look: 'vivid', oneCopy: false });
    for (const [name, v] of linksByName(h.fake, h.base())) expect(v, name).toEqual([0]);
    h.want('vivid');
    for (let i = 0; i < 3; i++) h.draw();
    lateSets(h);
    for (const [name, v] of linksByName(h.fake, h.base())) expect(v, name).toEqual(hasGradeTwin(name) ? [0, 1, 2] : [0]);
    exact(h, 'vivid'); exact(h, 'none'); exact(h, 'vivid');
    const n = h.links();
    exact(h, 'grade'); // the vivid grade off frees the vivid copies
    expect(h.links()).toBe(n);
    exact(h, 'none'); exact(h, 'grade');
    h.want('vivid');
    for (let i = 0; i < 3; i++) h.draw();
    expect(h.links()).toBeGreaterThan(n);
    exact(h, 'vivid');
  });
  it('the plain grade draws while the vivid copies link, then the vivid ones', () => {
    const h = host({ oneCopy: false });
    h.t.hold = (_v, f) => f.includes('acGradeSelect(');
    h.want('vivid');
    for (let i = 0; i < 3; i++) h.draw();
    expect([h.draw(), looks(h)]).toEqual([1, [1]]);
    h.t.hold = null;
    expect([h.draw(), looks(h)]).toEqual([2, [2]]);
  });
  it('a failed vivid copy leaves the grade; a failed grade copy leaves the plain programs; restore is plain again', () => warnings((warns) => {
    const h = host({ oneCopy: false }, {}, (t) => { t.fail = (_v, f) => f.includes('acGradeSelect('); });
    h.want('vivid');
    for (let i = 0; i < 3; i++) h.draw();
    expect([h.draw(), looks(h)]).toEqual([1, [1]]);
    h.t.fail = (_v, f) => f.includes('void acBaseMain()');
    const from = h.fake.log.length;
    h.a.restoreContext(); h.a.finishPrograms();
    for (const [name, v] of linksByName(h.fake, h.base(), from)) expect(v, name).toEqual([0]);
    for (let i = 0; i < 3; i++) h.draw();
    expect([h.a.gradeInlineState(), looks(h)]).toEqual(['failed', [0]]);
    expect([count(warns, VIVID_OFF), count(warns, GRADE_OFF)]).toEqual([1, 1]); // after the restore the grade copy fails first, so the vivid one is never asked
  }));
});

describe('the login wiring: installAcgl2 builds the core on the look the player wants', () => {
  /** The options installAcgl2 hands the core factory, recorded from a real install that is switched on. */
  async function initOf(deps: Partial<Acgl2InstallDeps>): Promise<Acgl2Init> {
    const scene = new TestNode();
    const gl = noopGl();
    const renderer = {
      autoClear: true, info: { autoReset: true, reset() {} }, render() {},
      getDrawingBufferSize: (t: { x: number; y: number }) => { t.x = 100; t.y = 50; return t; }, getContext: () => gl, domElement: new EventTarget(),
    };
    const host: Acgl2SceneHost = { cameraRecord: recordOfCamera(new TestCamera()), renderer: renderer as unknown as WorldCanvas, worldDrawHook: null };
    scene.add(new TestNode());
    const core = {
      health: { ok: true }, programsReady: () => true, finishPrograms: () => null, profile: false,
      dispose() {}, invalidateGlState() {}, attachDats: () => null, loadBlock: () => true, setFocus() {}, unloadBlock() {}, setObjectsLoaded() {}, restoreContext() {},
    } as unknown as Acgl2Instance;
    const inits: Acgl2Init[] = [];
    const inst = installAcgl2({
      host, search: '', debugBag: () => ({}), hub: new Acgl2FeedHub(),
      roots: { skyPresent: () => false },
      sources: { degMul: () => 0, degradeDistance: () => 50, landscapeTexScale: () => 2, anisotropy: () => 1 },
      dats: () => ({ cell: { getFileData: () => null }, portal: { getFileData: () => null, hasFile: () => false }, region: {} }) as never,
      outdoors: () => true,
      load: () => Promise.resolve((init: Acgl2Init) => { inits.push(init); return core; }),
      log: () => {},
      ...deps,
    });
    inst.setEnabled(true);
    await new Promise<void>((r) => setTimeout(r, 0));
    expect(inits.length).toBe(1);
    return inits[0];
  }

  it('the vivid effects start the core on the vivid look, the grade on the grade look, Classic on none', async () => {
    expect((await initOf({ gfxEffects: () => ({ grade: true, vividGrade: true }) })).look).toBe('vivid');
    expect((await initOf({ gfxEffects: () => ({ grade: true, vividGrade: false }) })).look).toBe('grade');
    expect((await initOf({ gfxEffects: () => ({ grade: false, vividGrade: false }) })).look).toBe('none');
    expect((await initOf({})).look).toBe('none');
  });

  it('the ?onecopy switch reaches the core: what the host answers, on and off', async () => {
    expect((await initOf({ oneCopyOn: () => true })).oneCopy).toBe(true); // both answers: this test process is not the DreamWeave edition, whose default is on
    expect((await initOf({ oneCopyOn: () => false })).oneCopy).toBe(false);
  });
});
