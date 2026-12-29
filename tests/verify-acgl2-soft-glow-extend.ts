/**
 * The soft glow program set only GROWS (`Acgl2.applySoft`): a multidraw or sway form that arrives after the set was built compiles the missing programs into it, and a form that goes away compiles
 * nothing. Login used to link the whole set twice (once before the foliage-sway programs were ready, once after).
 *
 * Every count here is of programs the fake GL was asked to LINK, told apart by the source text of their two shaders.
 */
import { describe, expect, it } from 'vitest';
import { softProgramSources, SOFT_FADE_M } from '../packages/acgl2/src/shaders/softDepth.ts';
import { programSources, swayProgramSources } from '../packages/acgl2/src/shaders/index.ts';
import { gradeTwinVivid, hasGradeTwin } from '../packages/acgl2/src/shaders/gradeInline.ts';
import { PIPE_CELL_ADD_ONE, PIPE_CELL_ALPHA_ADD, PIPE_MESH_ADD_ONE, PIPE_MESH_ALPHA_ADD, PIPE_MESH_OPAQUE } from '../packages/acgl2/src/draw/Pipelines.ts';
import { GRADE_PRESETS } from '../packages/world-geom/src/records/grade.ts';
import type { Acgl2Init, ProgramSet } from '../packages/acgl2/src/index.ts';
import { frame, rig } from './_harness/acgl2WorldRig.ts';
import type { FakeGlOptions } from './_harness/acgl2FakeGl.ts';
import { lookOfProgram } from './_harness/acgl2Looks.ts';

interface Want { soft?: boolean; sway?: boolean }
type Priv = { softSet: ProgramSet | null; shaderParams: Parameters<typeof programSources>[0] };

const ADDITIVE = [PIPE_MESH_ALPHA_ADD, PIPE_MESH_ADD_ONE, PIPE_CELL_ALPHA_ADD, PIPE_CELL_ADD_ONE];

/**
 * A real Acgl2 on the fake GL, driven one host frame at a time. `grade` runs the frame the way the host does with the inline vivid grade on: the grade poll, then `beginFrame` with its answer.
 */
function session(opts: { grade?: boolean; multi?: boolean; fake?: FakeGlOptions; init?: Omit<Acgl2Init, 'gl'> } = {}) {
  const r = rig(opts.init ?? {}, { canvasSamples: 4, extensions: ['EXT_color_buffer_float', 'KHR_parallel_shader_compile', 'WEBGL_multi_draw'], ...opts.fake });
  const a = r.a, priv = a as unknown as Priv;
  if (opts.multi) { a.setExecutorOptions({ multidraw: true }); expect(a.finishPrograms()).toBeNull(); }
  if (opts.grade) (a.post as { gradeParams: ArrayLike<number> | null }).gradeParams = GRADE_PRESETS.vivid;
  const start = r.fake.log.length;
  const step = (w: Want = {}): void => {
    const state = opts.grade ? a.gradeInlineState() : null;
    a.beginFrame({
      ...frame([0, 0, 0]), softGlow: w.soft === false ? 0 : SOFT_FADE_M, sway: w.sway === true,
      ...(state === null ? {} : { gradeInline: state === 'ready', gradeWidth: 640, gradeHeight: 400 }),
    });
  };
  const run = (n: number, w: Want = {}): void => { for (let i = 0; i < n; i++) step(w); };
  /** One `vertex\0fragment` text per program linked since log index `from`, in link order. */
  const linked = (from = start): string[] => {
    const text = new Map<unknown, string>(), shaders = new Map<unknown, unknown[]>(), out: string[] = [];
    r.fake.log.forEach((c, i) => {
      if (c.name === 'shaderSource') text.set(c.args[0], String(c.args[1]));
      else if (c.name === 'attachShader') { const l = shaders.get(c.args[0]) ?? []; l.push(c.args[1]); shaders.set(c.args[0], l); }
      else if (c.name === 'linkProgram' && i >= from) out.push((shaders.get(c.args[0]) ?? []).map((s) => text.get(s)).join('\0'));
    });
    return out;
  };
  const softLinked = (from?: number): string[] => linked(from).filter((t) => t.includes('softGlow'));
  const mark = (): number => r.fake.log.length;
  /** The program names the table binds: the additive pipelines (the soft ones), their gl_DrawID forms, and the particle and marker programs. */
  const table = () => {
    const t = a.standardPipelines()!;
    return { single: ADDITIVE.map((p) => t[p].program.name), multi: ADDITIVE.map((p) => t[p].programMulti?.name), opaque: t[PIPE_MESH_OPAQUE].program.name, particle: a.softParticle()?.name ?? null };
  };
  return { r, a, priv, step, run, linked, softLinked, mark, table };
}

/** The soft programs a form needs, as `vertex\0fragment`, from the shader builders: the plain text, or with `vivid` the one copy a vivid session holds. */
function expected(priv: Priv, multi: boolean, sway: boolean, vivid = false): string[] {
  const src = softProgramSources(programSources({ ...priv.shaderParams, multiDraw: multi }));
  if (sway) src.push(...softProgramSources(swayProgramSources(priv.shaderParams, { single: true, multi, fadeSingle: false, fadeMulti: false })));
  return src.map((s) => (vivid && hasGradeTwin(s.name) ? gradeTwinVivid(s) : s)).map((s) => `${s.vertex}\0${s.fragment}`);
}

describe('sway becoming ready after the soft glow', () => {
  it('links only the sway programs: 1 more, with no grade or the vivid one (3 with ?onecopy=0: plain, grade, vivid); the kept programs are the same GL objects', () => {
    for (const [grade, oneCopy] of [[false, true], [true, true], [true, false]]) {
      const s = session({ grade, init: { oneCopy } });
      s.run(6);
      expect(s.a.softParticle(), `grade ${grade}: bound before the sway is asked for`).not.toBeNull();
      const first = s.softLinked();
      const copies = !oneCopy;
      expect(first.length).toBe(copies ? 10 : 4); // mesh, cell, particle, marker, once each; with ?onecopy=0 also grade and vivid copies of all but the marker
      const meshBefore = s.priv.softSet!.programs.get('meshSoft')!.handle;
      const set = s.priv.softSet;
      const at = s.mark();
      s.run(6, { sway: true });
      const added = s.softLinked(at);
      expect(added.length, `grade ${grade}`).toBe(copies ? 3 : 1);
      const vivid = grade && oneCopy;
      const softSway = expected(s.priv, false, true, vivid).filter((t) => !expected(s.priv, false, false, vivid).includes(t));
      expect(softSway).toHaveLength(1);
      expect(added).toContain(softSway[0]);
      for (const t of added) expect(t.split('\0')[0], 'every added program has a sway vertex shader').toContain('swayCore');
      for (const t of first) expect(t.split('\0')[0]).not.toContain('swayCore');
      expect(s.priv.softSet).toBe(set);
      expect(s.priv.softSet!.programs.get('meshSoft')!.handle).toBe(meshBefore);
      expect(s.table().single).toEqual(['meshSwaySoft', 'meshSwaySoft', 'cellSoft', 'cellSoft']);
      expect(s.table().particle).toBe('particleSoft');
    }
  });

  it('no soft source text is linked twice over a whole login order (sway and soft glow asked from the first frame), with and without multidraw', () => {
    for (const multi of [false, true]) {
      const s = session({ grade: true, multi });
      s.run(8, { sway: true });
      const all = s.softLinked();
      expect(new Set(all).size, `multi ${multi}: a source linked twice`).toBe(all.length);
      // one copy of each, the vivid one (the marker has no graded copy)
      const held = expected(s.priv, multi, true, true);
      expect([...all].sort()).toEqual([...held].sort());
      expect(s.table().single[0]).toBe('meshSwaySoft');
    }
  });

  it('no frame mixes soft with hard-edged: while the added programs link, nothing soft is bound at all; then everything is', () => {
    const s = session();
    s.run(4);
    s.run(1, { sway: true }); // the sway programs start
    s.run(1, { sway: true }); // the sway links and binds; the soft glow gains its sway form and is added
    s.r.fake.setOptions({ completion: () => false });
    for (let i = 0; i < 3; i++) {
      s.run(1, { sway: true });
      const t = s.table();
      expect(t.single).toEqual(['meshSway', 'meshSway', 'cell', 'cell']);
      expect(t.particle).toBeNull();
    }
    s.r.fake.setOptions({ completion: () => true });
    s.run(1, { sway: true });
    expect(s.table().single).toEqual(['meshSwaySoft', 'meshSwaySoft', 'cellSoft', 'cellSoft']);
    expect(s.table().particle).toBe('particleSoft');
  });
});

describe('a form that goes away', () => {
  it('links nothing and stays bound in the same frame; the table picks what a set without the extras would; the forms coming back link nothing', () => {
    const s = session({ grade: true, multi: true });
    s.run(8, { sway: true });
    expect(s.table().single).toEqual(['meshSwaySoft', 'meshSwaySoft', 'cellSoft', 'cellSoft']);
    expect(s.table().multi).toEqual(['meshMultiSwaySoft', 'meshMultiSwaySoft', 'cellMultiSoft', 'cellMultiSoft']);
    let at = s.mark();
    s.step({ sway: false });
    expect(s.a.softParticle(), 'still soft in the very frame the sway goes').not.toBeNull();
    expect(s.table().single).toEqual(['meshSoft', 'meshSoft', 'cellSoft', 'cellSoft']);
    expect(s.table().multi).toEqual(['meshMultiSoft', 'meshMultiSoft', 'cellMultiSoft', 'cellMultiSoft']);
    s.a.setExecutorOptions({ multidraw: false });
    s.step();
    expect(s.a.softParticle()).not.toBeNull();
    // `programMulti` keeps a soft gl_DrawID form; the Executor reads it only while multidraw is on, so the single programs are what draws
    expect(s.table().single).toEqual(['meshSoft', 'meshSoft', 'cellSoft', 'cellSoft']);
    s.run(3);
    expect(s.linked(at)).toEqual([]);
    s.a.setExecutorOptions({ multidraw: true });
    s.run(3, { sway: true });
    expect(s.linked(at), 'both forms come back from what is held').toEqual([]);
    expect(s.table().single).toEqual(['meshSwaySoft', 'meshSwaySoft', 'cellSoft', 'cellSoft']);
    expect(s.table().multi).toEqual(['meshMultiSwaySoft', 'meshMultiSwaySoft', 'cellMultiSoft', 'cellMultiSoft']);
  });

  it('a form gained while the other is off adds only what is missing: sway first, then multidraw, is one full set and no program twice', () => {
    const s = session();
    s.run(6, { sway: true });
    s.a.setExecutorOptions({ multidraw: true });
    expect(s.a.finishPrograms()).toBeNull();
    s.run(8, { sway: true });
    const all = s.softLinked();
    expect(new Set(all).size).toBe(all.length);
    expect([...all].sort()).toEqual(expected(s.priv, true, true).sort());
    expect(s.table().multi[0]).toBe('meshMultiSwaySoft');
  });
});

describe('the effect off and on again', () => {
  it('links nothing, before and after the set was extended', () => {
    const s = session({ grade: true });
    s.run(6);
    let at = s.mark();
    s.run(2, { soft: false });
    s.run(1);
    expect(s.a.softParticle()).not.toBeNull();
    expect(s.linked(at)).toEqual([]);
    s.run(6, { sway: true });
    at = s.mark();
    s.run(2, { soft: false, sway: true });
    expect(s.a.softParticle()).toBeNull();
    s.run(1, { sway: true });
    expect(s.table().single[0]).toBe('meshSwaySoft');
    expect(s.a.softParticle()).not.toBeNull();
    expect(s.linked(at)).toEqual([]);
  });
});

describe('the colour-grade copies after an extension', () => {
  it('every graded program of the set is held as its vivid copy, and that is what is bound', () => {
    const s = session({ grade: true, multi: true });
    s.run(6);
    s.run(8, { sway: true });
    const m = s.priv.softSet!.programs;
    const graded = [...m.keys()].filter((n) => hasGradeTwin(n)).sort();
    expect(graded).toEqual(['cellMultiSoft', 'cellSoft', 'meshMultiSoft', 'meshMultiSwaySoft', 'meshSoft', 'meshSwaySoft', 'particleSoft']);
    for (const n of graded) expect(lookOfProgram(s.r.fake, m.get(n)!.handle), n).toBe(2);
    expect(s.a.softParticle()!.handle).toBe(m.get('particleSoft')!.handle);
    expect(s.a.standardPipelines()![PIPE_MESH_ALPHA_ADD].program.handle).toBe(m.get('meshSwaySoft')!.handle);
    expect(s.a.gradeInlineState()).toBe('ready');
  });
});

describe('a failed link in an added program', () => {
  it('turns the whole soft glow off with the one warning, frees the kept programs too, and leaves the sway and the renderer running', () => {
    const logs: string[] = [];
    const warn = console.warn;
    console.warn = (m: unknown) => { logs.push(String(m)); };
    try {
      const s = session();
      s.run(4);
      const kept = s.priv.softSet!.programs.get('meshSoft')!.handle;
      s.run(2, { sway: true }); // the sway programs link and bind; the soft glow's added program is started
      const added = expected(s.priv, false, true).filter((t) => !expected(s.priv, false, false).includes(t));
      s.r.fake.setOptions({ failLinkContaining: added[0].split('\0')[0] }); // only the pending soft program's link is read from here
      s.run(2, { sway: true });
      expect(logs.filter((l) => l.includes('soft glow programs failed to link'))).toHaveLength(1);
      expect(logs.join('\n')).toContain('meshSwaySoft');
      expect(s.priv.softSet).toBeNull();
      expect(s.r.fake.deleted('program')).toContain(kept);
      expect(s.table().single).toEqual(['meshSway', 'meshSway', 'cell', 'cell']);
      expect(s.table().particle).toBeNull();
      expect(s.a.health.ok).toBe(true);
      const at = s.mark();
      s.run(3);
      s.run(3, { sway: true });
      expect(s.softLinked(at)).toEqual([]);
    } finally { console.warn = warn; }
  });
});

describe('context restore', () => {
  it('builds one full set again, each program once, with its copies', () => {
    const s = session({ grade: true });
    s.run(8, { sway: true });
    const before = s.softLinked().sort();
    s.a.restoreContext();
    expect(s.a.finishPrograms()).toBeNull();
    const at = s.mark();
    s.run(8, { sway: true });
    const after = s.softLinked(at).sort();
    expect(after).toEqual(before);
    expect(new Set(after).size).toBe(after.length);
    expect(s.table().single[0]).toBe('meshSwaySoft');
    expect(s.table().particle).toBe('particleSoft');
  });
});

/** Just enough of the client dats for `attachDats`: nothing in them. */
const EMPTY_DATS = { portal: { getFileData: () => null }, cell: { getFileData: () => null }, region: { terrainInfo: { landSurfaces: { texMerge: null } }, skyInfo: null } } as never;

describe('a second attachDats', () => {
  it('drops the soft set and builds one again: programs linked, the particle program bound, no deleted program left in the table', () => {
    const s = session({ init: { dynamicParts: 0 } }); // with a dynamic band a second attachDats throws in AppearanceLib
    s.a.attachDats(EMPTY_DATS);
    s.run(6);
    const old = s.priv.softSet;
    expect(old).not.toBeNull();
    s.a.attachDats(EMPTY_DATS);
    const at = s.mark();
    s.run(6);
    expect(s.priv.softSet).not.toBeNull();
    expect(s.priv.softSet).not.toBe(old);
    expect(s.softLinked(at).sort()).toEqual(expected(s.priv, false, false).sort());
    expect(s.a.softParticle()).not.toBeNull();
    const dead = new Set<unknown>(s.r.fake.deleted('program'));
    expect(dead.size).toBeGreaterThan(0);
    const bound = s.a.standardPipelines()!.filter((p) => p !== undefined).flatMap((p) => [p.program, p.programMulti, p.programFade, p.programMultiFade]).filter((p) => p !== undefined);
    expect(bound.filter((p) => dead.has(p.handle)).map((p) => p.name)).toEqual([]);
    expect(s.table().single[0]).toBe('meshSoft');
  });
});
