/**
 * Ground cover's draw on records made by hand, for the GL smoke (tools/lib/acgl2-smoke-cover-looks.ts): one plant of a kind per record, in the capture's own layout, drawn by `grassCover` with the
 * plant pictures. Values are the planting table's typical ones (shaders/coverPlants.ts), so each kind stands as it does in the game.
 */
import type { Acgl2 } from '../../packages/acgl2/src/index.js';
import { ProgramSet } from '../../packages/acgl2/src/gl/ProgramSet.js';
import { PlantPictures } from '../../packages/acgl2/src/grass/PlantPictures.js';
import { PLANT_PICTURE_UNIT } from '../../packages/acgl2/src/gl/Units.js';
import { GRASS_S } from '../../packages/acgl2/src/shaders/grassStyles.js';
import { grassHash, grassU01 } from '../../packages/acgl2/src/shaders/grass.js';
import { COVER_ATTRIBS, COVER_KIND, COVER_META, COVER_POINT_BYTES, coverDrawSource } from '../../packages/acgl2/src/shaders/groundCover.js';
import { plantBakeSource, PLANT_PICTURES, type PlantPicture } from '../../packages/acgl2/src/shaders/plantPictures.js';

export interface CoverSpecimen {
  name: string;
  kind: number;
  /** The picture, or null for a solid. */
  picture: PlantPicture | null;
  /** Height and width, metres (a stone or pebbles: the radius is the width). */
  h: number;
  w: number;
  col: readonly [number, number, number];
  acc: readonly [number, number, number];
}

const GREEN = [0.34, 0.44, 0.17] as const, WHITE = [1, 1, 1] as const;
export const COVER_SPECIMENS: readonly CoverSpecimen[] = [
  { name: 'tuft', kind: COVER_KIND.blades, picture: 'short', h: 0.38, w: 0.4, col: GREEN, acc: WHITE },
  { name: 'seed', kind: COVER_KIND.blades, picture: 'seed', h: 0.72, w: 0.45, col: [0.42, 0.43, 0.25], acc: WHITE },
  { name: 'dry', kind: COVER_KIND.blades, picture: 'dry', h: 0.35, w: 0.36, col: [0.5, 0.45, 0.26], acc: WHITE },
  { name: 'flower', kind: COVER_KIND.flower, picture: 'flower', h: 0.43, w: 0.42, col: GREEN, acc: [0.86, 0.85, 0.78] },
  { name: 'clover', kind: COVER_KIND.clover, picture: 'clover', h: 0.2, w: 0.5, col: [0.24, 0.4, 0.15], acc: [0.8, 0.74, 0.78] },
  { name: 'cloverHead', kind: COVER_KIND.clover, picture: 'cloverHead', h: 0.2, w: 0.5, col: [0.24, 0.4, 0.15], acc: [0.8, 0.74, 0.78] },
  { name: 'broad', kind: COVER_KIND.broad, picture: 'broad', h: 0.52, w: 0.72, col: [0.25, 0.35, 0.14], acc: WHITE },
  { name: 'fern', kind: COVER_KIND.fern, picture: 'fern', h: 0.55, w: 1.02, col: [0.25, 0.38, 0.12], acc: WHITE },
  { name: 'twig', kind: COVER_KIND.twig, picture: 'twig', h: 0.34, w: 0.5, col: [0.3, 0.25, 0.2], acc: WHITE },
  { name: 'brush', kind: COVER_KIND.brush, picture: 'brush', h: 0.26, w: 0.49, col: [0.51, 0.4, 0.28], acc: WHITE },
  { name: 'gravel', kind: COVER_KIND.gravel, picture: 'gravel', h: 0.1, w: 0.75, col: [0.44, 0.41, 0.36], acc: [0.95, 0.88, 0.77] },
  { name: 'stone', kind: COVER_KIND.stone, picture: null, h: 0.09, w: 0.14, col: [1.1, 1.05, 0.95], acc: WHITE },
  { name: 'pebbles', kind: COVER_KIND.pebbles, picture: null, h: 0.05, w: 0.07, col: [0.9, 0.9, 0.88], acc: WHITE },
];

const f32 = new Float32Array(1), u32 = new Uint32Array(f32.buffer);
/** A float as a half (the values here are small and normal). */
function half(v: number): number {
  f32[0] = v;
  const x = u32[0]!, sign = (x >>> 16) & 0x8000, e = ((x >>> 23) & 255) - 112, m = (x >>> 13) & 1023;
  return e <= 0 ? sign : sign | (e << 10) | m;
}
const half2 = (a: number, b: number): number => (half(a) | (half(b) << 16)) >>> 0;

/** The records of `spots` (x, y, z relative to the camera) on ground of `slope` (rise per metre east and north), each the specimen `s`, its picture variant and facing picked by a per-record number. */
export function coverRecords(s: CoverSpecimen, spots: ReadonlyArray<readonly [number, number, number]>, slope: readonly [number, number] = [0, 0]): ArrayBuffer {
  const buffer = new ArrayBuffer(spots.length * COVER_POINT_BYTES), f = new Float32Array(buffer), u = new Uint32Array(buffer);
  const pic = s.picture ? PLANT_PICTURES[s.picture] : null;
  spots.forEach(([x, y, z], i) => {
    const r = i * 16, h0 = grassHash(i * 977 + 13);
    const meta = (s.kind | ((pic ? pic.count : 0) << COVER_META.headShift) | ((pic ? pic.first + 1 : 0) << COVER_META.layerShift)) >>> 0;
    f.set([x, y, z, s.h * (0.92 + 0.16 * grassU01(grassHash(h0 ^ 7)))], r);
    u.set([h0, half2(0, 0), half2(slope[0], slope[1]), half2(0.38, s.w)], r + 4);
    u.set([half2(s.col[0], s.col[1]), half2(s.col[2], s.acc[0]), half2(s.acc[1], s.acc[2]), meta], r + 8);
    f.set([1, 1, 1, 1], r + 12);
  });
  return buffer;
}

/** A spread of `n` x `n` spots `step` metres apart round the origin, each a little off its grid place. */
export function coverSpots(n: number, step: number, cz = 0): Array<[number, number, number]> {
  const out: Array<[number, number, number]> = [];
  for (let i = 0; i < n; i++) for (let j = 0; j < n; j++) {
    const h = grassHash(i * 131 + j + 5);
    out.push([(i - (n - 1) / 2 + 0.5 * (grassU01(h) - 0.5)) * step, 0, cz + (j - (n - 1) / 2 + 0.5 * (grassU01(grassHash(h)) - 0.5)) * step]);
  }
  return out;
}

export type EdgeMode = 'a2c' | 'dither';

/** The draw program (and `reference`: the same with the picture read replaced by `lookup`) over the pictures, on `a`'s context. */
export class CoverRig {
  private readonly pictures: PlantPictures;
  private readonly set: ProgramSet;
  private readonly plain: ProgramSet;
  private readonly feedback: ProgramSet;
  private readonly vao: WebGLVertexArrayObject;
  private readonly buffer: WebGLBuffer;
  readonly fail: string | null;

  constructor(private readonly gl: WebGL2RenderingContext, private readonly a: Acgl2, executor: ConstructorParameters<typeof PlantPictures>[0]['executor'], referenceFragment?: (fragment: string) => string) {
    const draw = coverDrawSource();
    this.set = new ProgramSet(gl, a.caps, [plantBakeSource(), draw]);
    this.plain = new ProgramSet(gl, a.caps, referenceFragment ? [{ ...draw, fragment: referenceFragment(draw.fragment) }] : [draw]);
    this.feedback = new ProgramSet(gl, a.caps, [{ ...draw, feedback: ['v_rel'] }]);
    this.fail = this.set.finish() ?? this.plain.finish() ?? this.feedback.finish();
    this.pictures = new PlantPictures({ gl, cache: a.cache, executor });
    if (this.fail === null) { a.invalidateGlState(); for (let i = 0; i < 64 && !this.pictures.step(this.set.programs.get('grassBake')!); i++); }
    this.vao = gl.createVertexArray()!;
    this.buffer = gl.createBuffer()!;
    gl.bindVertexArray(this.vao);
    gl.bindBuffer(gl.ARRAY_BUFFER, this.buffer);
    for (const at of COVER_ATTRIBS) {
      gl.enableVertexAttribArray(at.location);
      if (at.integer) gl.vertexAttribIPointer(at.location, 4, gl.UNSIGNED_INT, COVER_POINT_BYTES, at.offset);
      else gl.vertexAttribPointer(at.location, 4, gl.FLOAT, false, COVER_POINT_BYTES, at.offset);
      gl.vertexAttribDivisor(at.location, 1);
    }
    gl.bindVertexArray(null);
    gl.bindBuffer(gl.ARRAY_BUFFER, null);
    a.invalidateGlState();
  }

  /** Draw the records into the bound target (cleared by the caller), with the Frame block the caller has written. `reference`: with the reference fragment. */
  draw(records: ArrayBuffer, mode: EdgeMode, reference = false): void {
    const { gl, a } = this;
    const program = (reference ? this.plain : this.set).programs.get('grassCover')!;
    a.invalidateGlState();
    a.ubos!.bind();
    gl.useProgram(program.handle);
    const sty = new Float32Array(16);
    sty[GRASS_S.alphaMode] = mode === 'a2c' ? 1 : 2;
    sty[GRASS_S.k0] = 3; // crossed quads a plant
    gl.uniform4fv(gl.getUniformLocation(program.handle, 'u_gS'), sty);
    gl.uniform4fv(gl.getUniformLocation(program.handle, 'u_g'), new Float32Array(16));
    gl.activeTexture(gl.TEXTURE0 + PLANT_PICTURE_UNIT);
    gl.bindTexture(gl.TEXTURE_2D_ARRAY, this.pictures.texture);
    gl.bindVertexArray(this.vao);
    gl.bindBuffer(gl.ARRAY_BUFFER, this.buffer);
    gl.bufferData(gl.ARRAY_BUFFER, records, gl.STREAM_DRAW);
    gl.enable(gl.DEPTH_TEST); gl.depthFunc(gl.LESS); gl.depthMask(true); gl.disable(gl.CULL_FACE); gl.disable(gl.BLEND);
    if (mode === 'a2c') gl.enable(gl.SAMPLE_ALPHA_TO_COVERAGE); else gl.disable(gl.SAMPLE_ALPHA_TO_COVERAGE);
    gl.drawArraysInstanced(gl.TRIANGLE_STRIP, 0, 18, records.byteLength / COVER_POINT_BYTES);
    gl.disable(gl.SAMPLE_ALPHA_TO_COVERAGE);
    gl.bindVertexArray(null);
    gl.bindBuffer(gl.ARRAY_BUFFER, null);
    a.invalidateGlState();
  }

  /** Where the draw puts vertices 0 to 17 of each record: `pos` (camera relative), 3 floats a vertex, record by record. No wind. */
  corners(records: ArrayBuffer): Float32Array {
    const { gl, a } = this, n = records.byteLength / COVER_POINT_BYTES, out = new Float32Array(n * 18 * 3);
    const program = this.feedback.programs.get('grassCover')!;
    a.invalidateGlState();
    a.ubos!.bind();
    gl.useProgram(program.handle);
    const sty = new Float32Array(16);
    sty[GRASS_S.k0] = 3;
    gl.uniform4fv(gl.getUniformLocation(program.handle, 'u_gS'), sty);
    gl.uniform4fv(gl.getUniformLocation(program.handle, 'u_g'), new Float32Array(16));
    gl.bindVertexArray(this.vao);
    gl.bindBuffer(gl.ARRAY_BUFFER, this.buffer);
    gl.bufferData(gl.ARRAY_BUFFER, records, gl.STREAM_DRAW);
    const into = gl.createBuffer()!, tf = gl.createTransformFeedback()!;
    gl.bindBuffer(gl.ARRAY_BUFFER, null);
    gl.bindTransformFeedback(gl.TRANSFORM_FEEDBACK, tf);
    gl.bindBufferBase(gl.TRANSFORM_FEEDBACK_BUFFER, 0, into);
    gl.bufferData(gl.TRANSFORM_FEEDBACK_BUFFER, out.byteLength, gl.STREAM_READ);
    gl.enable(gl.RASTERIZER_DISCARD);
    gl.beginTransformFeedback(gl.POINTS);
    gl.drawArraysInstanced(gl.POINTS, 0, 18, n);
    gl.endTransformFeedback();
    gl.disable(gl.RASTERIZER_DISCARD);
    gl.bindBufferBase(gl.TRANSFORM_FEEDBACK_BUFFER, 0, null);
    gl.bindTransformFeedback(gl.TRANSFORM_FEEDBACK, null);
    gl.bindBuffer(gl.COPY_READ_BUFFER, into);
    gl.getBufferSubData(gl.COPY_READ_BUFFER, 0, out);
    gl.bindBuffer(gl.COPY_READ_BUFFER, null);
    gl.deleteBuffer(into); gl.deleteTransformFeedback(tf);
    gl.bindVertexArray(null);
    a.invalidateGlState();
    return out;
  }

  dispose(): void {
    this.gl.deleteVertexArray(this.vao); this.gl.deleteBuffer(this.buffer);
    this.pictures.dispose(); this.set.dispose(); this.plain.dispose(); this.feedback.dispose();
    this.a.invalidateGlState();
  }
}
