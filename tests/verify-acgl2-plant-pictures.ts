/**
 * Ground cover, the plant pictures: the table of layers, and the object that draws them into a texture array over several frames.
 *
 * The shapes themselves are fragment shader code, which vitest never compiles or runs (the real compile is `tools/glsl-compile-check.ts`). What is pinned here is what the
 * renderer hands the graphics side: the storage, which layer and mip size each draw goes into and with which shape numbers, what is restored afterwards, and that no
 * object is left behind.
 */
import { describe, expect, it } from 'vitest';
import { PLANT_BAKE_PER_FRAME, PlantPictures } from '../packages/acgl2/src/grass/PlantPictures.js';
import { PLANT_LAYERS, PLANT_PICTURES, PLANT_SIZE, plantBakeSource, type PlantPicture } from '../packages/acgl2/src/shaders/plantPictures.js';
import { Executor } from '../packages/acgl2/src/draw/Executor.js';
import { GlStateCache } from '../packages/acgl2/src/gl/GlStateCache.js';
import { registerProgram } from '../packages/acgl2/src/gl/ProgramRegister.js';
import type { LinkedProgram } from '../packages/acgl2/src/gl/ProgramSet.js';
import { TEX_UNIT_ARRAY } from '../packages/acgl2/src/gl/Units.js';
import { grassHash } from '../packages/acgl2/src/shaders/grass.js';
import type { ProgramSource } from '../packages/acgl2/src/shaders/index.js';
import { ANISO_PNAME, createFakeGl, type FakeCall, type FakeGl, type FakeGlOptions, type FakeObject } from './_harness/acgl2FakeGl.ts';

const LEVELS = 8; // 128 .. 1

function link(fake: FakeGl, src: ProgramSource): LinkedProgram {
  const gl = fake.gl, h = gl.createProgram()!;
  for (const [type, text] of [[gl.VERTEX_SHADER, src.vertex], [gl.FRAGMENT_SHADER, src.fragment]] as const) {
    const s = gl.createShader(type)!;
    gl.shaderSource(s, text);
    gl.compileShader(s);
    gl.attachShader(h, s);
  }
  gl.linkProgram(h);
  return registerProgram(gl, src, h, false);
}

function rig(opts: FakeGlOptions = {}) {
  const fake = createFakeGl(opts);
  const cache = new GlStateCache(fake.gl);
  const executor = new Executor(cache, null);
  const prog = link(fake, plantBakeSource());
  const pictures = new PlantPictures({ gl: fake.gl, cache, executor });
  /** One step and the calls it made. */
  const step = () => {
    const from = fake.log.length;
    const done = pictures.step(prog);
    return { done, calls: fake.since(from) };
  };
  /** Steps until done. */
  const finish = () => {
    const steps: ReturnType<typeof step>[] = [];
    for (let i = 0; i < 100; i++) {
      steps.push(step());
      if (steps[steps.length - 1]!.done) return steps;
    }
    throw new Error('never done');
  };
  return { fake, cache, executor, prog, pictures, step, finish };
}

interface Draw { layer: number; level: number; size: number; shape: number[]; blades: number[]; seed: number; texture: unknown }

/** Each drawArrays of `calls` with the attachment, viewport and uniforms in force. */
function draws(calls: readonly FakeCall[]): Draw[] {
  const out: Draw[] = [];
  let layer = -1, level = -1, size = -1, shape: number[] = [], blades: number[] = [], seed = -1, texture: unknown = null;
  const named = (c: FakeCall) => (c.args[0] as { name: string }).name;
  for (const c of calls) {
    if (c.name === 'framebufferTextureLayer') { texture = c.args[2]; level = c.args[3] as number; layer = c.args[4] as number; }
    else if (c.name === 'viewport') size = c.args[2] === c.args[3] ? (c.args[2] as number) : -1;
    else if (c.name === 'uniform4f' && named(c) === 'u_bkK') shape = c.args.slice(1) as number[];
    else if (c.name === 'uniform4f' && named(c) === 'u_bkB') blades = c.args.slice(1) as number[];
    else if (c.name === 'uniform1ui' && named(c) === 'u_bkS') seed = c.args[1] as number;
    else if (c.name === 'drawArrays') out.push({ layer, level, size, shape, blades, seed, texture });
  }
  return out;
}

const live = (fake: FakeGl, kind: string): FakeObject[] => fake.created(kind).filter((o) => !fake.deleted(kind).includes(o));
const lastArgs = (fake: FakeGl, name: string, where: (a: unknown[]) => boolean = () => true): unknown[] | undefined =>
  fake.log.filter((c) => c.name === name && where(c.args)).pop()?.args;

describe('the table of pictures', () => {
  const names: PlantPicture[] = ['short', 'verge', 'dry', 'seed', 'flower', 'clover', 'cloverHead', 'broad', 'fern', 'twig', 'brush', 'gravel'];

  it('has the twelve pictures of the approved look', () => {
    expect(Object.keys(PLANT_PICTURES).sort()).toEqual([...names].sort());
  });

  it('has six variants of the short tuft, by far the most common plant', () => {
    expect(PLANT_PICTURES.short.count).toBe(6);
    expect(PLANT_LAYERS).toBe(32);
  });

  it('lays the layers out from 0, contiguous, without overlap, adding up to PLANT_LAYERS <= 32', () => {
    const ranges = Object.values(PLANT_PICTURES).map((p) => [p.first, p.count] as const).sort((a, b) => a[0] - b[0]);
    let next = 0;
    for (const [first, count] of ranges) {
      expect(count).toBeGreaterThan(0);
      expect(first).toBe(next);
      next += count;
    }
    expect(next).toBe(PLANT_LAYERS);
    expect(PLANT_LAYERS).toBeLessThanOrEqual(32);
    expect(PLANT_SIZE).toBe(128);
  });

  it('is baked by the program called grassBake', () => {
    expect(plantBakeSource().name).toBe('grassBake');
  });
});

describe('drawing the pictures', () => {
  it('makes one 128 px array with every mip size, on the array unit, and never generates mipmaps', () => {
    const r = rig();
    r.finish();
    expect(r.fake.textures).toHaveLength(1);
    const gl = r.fake.gl;
    expect(r.fake.textures[0]!.storage).toEqual([gl.TEXTURE_2D_ARRAY, LEVELS, gl.RGBA8, PLANT_SIZE, PLANT_SIZE, PLANT_LAYERS]);
    const p = r.fake.textures[0]!.params;
    expect(p[String(gl.TEXTURE_MIN_FILTER)]).toBe(gl.LINEAR_MIPMAP_LINEAR);
    expect(p[String(gl.TEXTURE_MAG_FILTER)]).toBe(gl.LINEAR);
    expect(p[String(gl.TEXTURE_WRAP_S)]).toBe(gl.CLAMP_TO_EDGE);
    expect(p[String(gl.TEXTURE_WRAP_T)]).toBe(gl.CLAMP_TO_EDGE);
    expect(r.fake.count('generateMipmap')).toBe(0);
    expect(lastArgs(r.fake, 'activeTexture')).toEqual([gl.TEXTURE0 + TEX_UNIT_ARRAY]);
  });

  it('asks for 4x anisotropic filtering where the context has it, and nothing where it has not', () => {
    const has = rig({ extensions: ['EXT_texture_filter_anisotropic'] });
    has.finish();
    expect(has.fake.textures[0]!.params[String(ANISO_PNAME)]).toBe(4);
    const none = rig();
    none.finish();
    expect(none.fake.textures[0]!.params[String(ANISO_PNAME)]).toBeUndefined();
    expect(none.fake.count('texParameterf')).toBe(0);
  });

  it('draws 4 pictures at 8 sizes a call, and hands out no texture until the last', () => {
    const r = rig();
    expect(PLANT_BAKE_PER_FRAME).toBe(4);
    const calls = Math.ceil(PLANT_LAYERS / PLANT_BAKE_PER_FRAME);
    const all: Draw[] = [];
    for (let i = 0; i < calls; i++) {
      expect(r.pictures.texture).toBeNull();
      const s = r.step();
      const d = draws(s.calls);
      expect(d).toHaveLength(Math.min(PLANT_BAKE_PER_FRAME, PLANT_LAYERS - i * PLANT_BAKE_PER_FRAME) * LEVELS);
      expect(s.done).toBe(i === calls - 1);
      all.push(...d);
    }
    expect(r.pictures.texture).toBe(r.fake.textures[0]);
    const seen = new Set(all.map((d) => `${d.layer}:${d.level}`));
    expect(seen.size).toBe(PLANT_LAYERS * LEVELS);
    expect(all).toHaveLength(PLANT_LAYERS * LEVELS);
    for (const d of all) {
      expect(d.size).toBe(PLANT_SIZE >> d.level);
      expect(d.texture).toBe(r.fake.textures[0]);
      expect(d.layer).toBeGreaterThanOrEqual(0);
      expect(d.layer).toBeLessThan(PLANT_LAYERS);
    }
  });

  it('gives every draw the shape numbers of its picture', () => {
    const r = rig();
    const all = r.finish().flatMap((s) => draws(s.calls));
    for (const def of Object.values(PLANT_PICTURES)) {
      for (let i = 0; i < def.count; i++) {
        const mine = all.filter((d) => d.layer === def.first + i);
        expect(mine).toHaveLength(LEVELS);
        for (const d of mine) {
          expect(d.shape).toEqual([def.kind, def.aspect, def.head, 0]);
          expect(d.blades).toEqual([...def.blades]);
        }
      }
    }
  });

  it('seeds every variant from its own number in the table, so a variant added to one picture re-rolls no other', () => {
    // the numbers behind the shapes on the contact sheet that was looked at; changing one changes that picture
    const looked: Record<PlantPicture, number[]> = {
      short: [1, 2, 3, 4, 105, 6], verge: [7, 8], dry: [9, 10], seed: [11, 12], flower: [13, 14, 15, 16], clover: [17], cloverHead: [18, 19],
      broad: [20, 21], fern: [22, 23], twig: [24, 25], brush: [26, 27, 28], gravel: [29, 30, 631, 32],
    };
    const r = rig();
    const all = r.finish().flatMap((s) => draws(s.calls));
    for (const [name, def] of Object.entries(PLANT_PICTURES)) {
      expect(def.seeds, name).toEqual(looked[name as PlantPicture]);
      expect(def.count, name).toBe(def.seeds.length);
      def.seeds.forEach((input, i) => expect(all.find((d) => d.layer === def.first + i)!.seed, `${name} ${i}`).toBe(grassHash(input)));
    }
  });

  it('gives no two layers seeds the shape code can step from one to the other', () => {
    // element i of a picture (a blade, a stone) is drawn from seed + i * 0x9e3779b1, so seeds a few such steps apart draw almost the same picture
    const r = rig();
    const all = r.finish().flatMap((s) => draws(s.calls));
    const seeds = Array.from({ length: PLANT_LAYERS }, (_, layer) => all.find((d) => d.layer === layer)!.seed);
    const near: string[] = [];
    for (let a = 0; a < seeds.length; a++) {
      for (let b = a + 1; b < seeds.length; b++) {
        for (let k = -40; k <= 40; k++) {
          if (((seeds[a]! + Math.imul(k, 0x9e3779b1)) >>> 0) === seeds[b]) near.push(`layers ${a} and ${b}: ${k} steps`);
        }
      }
    }
    expect(near).toEqual([]);
  });

  it('writes the coverage into alpha even while the executor is holding the alpha channel', () => {
    const r = rig();
    r.executor.holdAlpha = true;
    const s = r.step();
    const before = s.calls.slice(0, s.calls.findIndex((c) => c.name === 'drawArrays'));
    expect(before.filter((c) => c.name === 'colorMask').pop()!.args).toEqual([true, true, true, true]);
  });
});

describe('what a step leaves behind', () => {
  it('puts back the framebuffer, viewport, program and vertex array, and leaves no picture bound, after every step', () => {
    const r = rig();
    const gl = r.fake.gl;
    const target = gl.createFramebuffer()!, vao = gl.createVertexArray()!, other = gl.createProgram()!;
    r.cache.bindDrawFramebuffer(target);
    r.cache.viewport(3, 4, 640, 480);
    r.cache.useProgram(other);
    r.cache.bindVertexArray(vao);
    const calls = Math.ceil(PLANT_LAYERS / PLANT_BAKE_PER_FRAME);
    for (let i = 0; i < calls; i++) {
      r.step();
      expect(lastArgs(r.fake, 'bindFramebuffer', (a) => a[0] === gl.DRAW_FRAMEBUFFER)![1]).toBe(target);
      expect(lastArgs(r.fake, 'viewport')).toEqual([3, 4, 640, 480]);
      expect(lastArgs(r.fake, 'useProgram')![0]).toBe(other);
      expect(lastArgs(r.fake, 'bindVertexArray')![0]).toBe(vao);
      expect(lastArgs(r.fake, 'bindTexture', (a) => a[0] === gl.TEXTURE_2D_ARRAY)![1]).toBeNull();
    }
  });

  it('puts back a framebuffer that was bound past the state cache', () => {
    const r = rig();
    const gl = r.fake.gl;
    const target = gl.createFramebuffer()!;
    gl.bindFramebuffer(gl.DRAW_FRAMEBUFFER, target);
    // the fake does not answer this query; a real context answers with what is bound
    const ask = gl.getParameter;
    gl.getParameter = (pname: number) => (pname === gl.DRAW_FRAMEBUFFER_BINDING ? target : ask(pname));
    r.cache.invalidate();
    r.step();
    expect(lastArgs(r.fake, 'bindFramebuffer', (a) => a[0] === gl.DRAW_FRAMEBUFFER)![1]).toBe(target);
  });

  it('calls no GL once every picture is drawn', () => {
    const r = rig();
    r.finish();
    const from = r.fake.log.length;
    for (let i = 0; i < 3; i++) expect(r.pictures.step(r.prog)).toBe(true);
    expect(r.pictures.texture).toBe(r.fake.textures[0]);
    expect(r.fake.log.length).toBe(from);
  });

  it('keeps only the texture when it is done', () => {
    const r = rig();
    r.finish();
    expect(live(r.fake, 'texture')).toHaveLength(1);
    expect(live(r.fake, 'framebuffer')).toHaveLength(0);
    expect(live(r.fake, 'vao')).toHaveLength(0);
  });
});

describe('a draw that throws', () => {
  it('puts back the framebuffer and viewport, and the object can be started again or disposed', () => {
    const r = rig();
    const gl = r.fake.gl;
    const target = gl.createFramebuffer()!;
    r.cache.bindDrawFramebuffer(target);
    r.cache.viewport(3, 4, 640, 480);
    const draw = gl.drawArrays;
    let calls = 0;
    gl.drawArrays = (mode: number, first: number, count: number) => {
      if (++calls === 3) throw new Error('the draw threw');
      draw(mode, first, count);
    };
    expect(() => r.pictures.step(r.prog)).toThrow('the draw threw');
    expect(lastArgs(r.fake, 'bindFramebuffer', (a) => a[0] === gl.DRAW_FRAMEBUFFER)![1]).toBe(target);
    expect(lastArgs(r.fake, 'viewport')).toEqual([3, 4, 640, 480]);
    expect(r.pictures.texture).toBeNull();

    // going on draws every picture, the one that was cut short included
    gl.drawArrays = draw;
    const all = r.finish().flatMap((s) => draws(s.calls));
    expect(new Set(all.map((d) => `${d.layer}:${d.level}`)).size).toBe(PLANT_LAYERS * LEVELS);

    r.pictures.dispose();
    for (const kind of ['texture', 'vao']) expect(live(r.fake, kind), kind).toHaveLength(0);
    expect(live(r.fake, 'framebuffer')).toEqual([target]);
  });
});

describe('starting again', () => {
  it('after a lost context halfway: draws every picture again into new objects, uses none of the dead ones and leaks nothing', () => {
    const r = rig();
    r.step(); r.step();
    const dead = [...r.fake.created('texture'), ...r.fake.created('framebuffer'), ...r.fake.created('vao')];
    expect(dead.length).toBeGreaterThan(0);
    r.pictures.contextLost();
    expect(r.pictures.texture).toBeNull();
    const from = r.fake.log.length;
    const all = r.finish().flatMap((s) => draws(s.calls));
    expect(all).toHaveLength(PLANT_LAYERS * LEVELS);
    expect(new Set(all.map((d) => `${d.layer}:${d.level}`)).size).toBe(PLANT_LAYERS * LEVELS);
    for (const c of r.fake.since(from)) for (const a of c.args) expect(dead, `${c.name} names an object of the lost context`).not.toContain(a);
    // what the new context made: one texture, and it is the one handed out
    const after = (kind: string) => live(r.fake, kind).filter((o) => !dead.includes(o));
    expect(after('texture')).toEqual([r.pictures.texture]);
    expect(after('framebuffer')).toHaveLength(0);
    expect(after('vao')).toHaveLength(0);
  });

  it('after dispose halfway: deletes everything, then draws every picture again', () => {
    const r = rig();
    r.step(); r.step();
    r.pictures.dispose();
    expect(r.pictures.texture).toBeNull();
    for (const kind of ['texture', 'framebuffer', 'vao']) {
      expect(r.fake.created(kind).length, kind).toBeGreaterThan(0);
      expect(live(r.fake, kind), kind).toHaveLength(0);
    }
    const all = r.finish().flatMap((s) => draws(s.calls));
    expect(new Set(all.map((d) => `${d.layer}:${d.level}`)).size).toBe(PLANT_LAYERS * LEVELS);
    expect(live(r.fake, 'texture')).toEqual([r.pictures.texture]);
    expect(live(r.fake, 'framebuffer')).toHaveLength(0);
    r.pictures.dispose();
    for (const kind of ['texture', 'framebuffer', 'vao']) expect(live(r.fake, kind), kind).toHaveLength(0);
  });
});

describe('the sampler of the plant pictures', () => {
  const source = (name: string) => ({
    name,
    vertex: '#version 300 es\nvoid main() { gl_Position = vec4(0.0); }\n',
    fragment: '#version 300 es\nuniform mediump sampler2DArray u_plants;\nout vec4 o;\nvoid main() { o = texture(u_plants, vec3(0.0)); }\n',
  }) as unknown as ProgramSource;
  const asked = (fake: FakeGl) => fake.log.some((c) => c.name === 'getUniformLocation' && c.args[1] === 'u_plants');

  it('is set to the array unit for the grassCover program', () => {
    const fake = createFakeGl();
    link(fake, source('grassCover'));
    const set = fake.log.filter((c) => c.name === 'uniform1i' && (c.args[0] as { name: string }).name === 'u_plants');
    expect(set.map((c) => c.args[1])).toEqual([TEX_UNIT_ARRAY]);
  });

  it('is not looked up for any other program', () => {
    const fake = createFakeGl();
    for (const name of ['grass', 'grassCard', 'grassBake', 'mesh']) link(fake, source(name));
    expect(asked(fake)).toBe(false);
  });
});
