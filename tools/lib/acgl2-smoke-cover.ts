/**
 * Real-GL cases for ground cover's capture (shaders/groundCover.ts, grass/CoverCapture.ts), part of tools/lib/acgl2-smoke-page.ts: does `grassPlace` work out the same plants as the card program?
 * The card program is linked UNCHANGED with its own outputs (v_rel, v_col, v_light, v_fade) captured, and drawn as one POINT a lattice point for each of three corners of its first quad: bottom left,
 * bottom right, top left. From those come the card's root, height, width, facing, lean, colour, light and fade, and each must equal what the capture put into its record. The uniforms of the capture
 * are read back from the card program after GrassPass staged and drew it, so both see one frame. The scene is sloped grassland of three types round the camera under a sun, a lamp and (receiver) a
 * shadow map whose west half is shadowed.
 */
import { Acgl2 } from '../../packages/acgl2/src/index.js';
import { ProgramSet, type LinkedProgram } from '../../packages/acgl2/src/gl/ProgramSet.js';
import { CoverCapture } from '../../packages/acgl2/src/grass/CoverCapture.js';
import { GrassField } from '../../packages/acgl2/src/grass/GrassField.js';
import { GrassPass } from '../../packages/acgl2/src/grass/GrassPass.js';
import { GRASS_CELL_M, GRASS_CELL_OFFSET, GRASS_DEFAULTS, GRASS_WIN_CELLS, GRASS_WIN_VERTS, grassInputForStyle, type GrassBlockTerrain, type GrassTerrainSource } from '../../packages/acgl2/src/grass/contract.js';
import { COVER_POINT_BYTES, coverPlaceSource } from '../../packages/acgl2/src/shaders/groundCover.js';
import { GRASS_ROOT_SINK, grassHash, grassTerrainHeight, grassTerrainSlope, grassU01 } from '../../packages/acgl2/src/shaders/grass.js';
import { grassProgramSources } from '../../packages/acgl2/src/shaders/index.js';

interface CoverResult { name: string; samples: never[]; ok: boolean; note?: string }

/** Floats of one captured card vertex: v_rel 3, v_col 3, v_light 3, v_fade 1. */
const CARD_FLOATS = 10;
const CARD_OUTS = ['v_rel', 'v_col', 'v_light', 'v_fade'];

const half = (u: number): number => {
  const sign = u & 0x8000 ? -1 : 1, e = (u >> 10) & 31, m = u & 1023;
  return e === 0 ? sign * m * 2 ** -24 : e === 31 ? NaN : sign * (1 + m / 1024) * 2 ** (e - 15);
};
const halves = (u: number): [number, number] => [half(u & 0xffff), half(u >>> 16)];

export function coverCaptureCases(errors: string[]): CoverResult[] {
  const results: CoverResult[] = [];
  const canvas = document.createElement('canvas');
  canvas.width = 64; canvas.height = 64;
  const gl = canvas.getContext('webgl2', { antialias: false, depth: true, stencil: true }) as WebGL2RenderingContext | null;
  if (!gl) return [{ name: 'ground cover capture: a second WebGL2 context', samples: [], ok: false }];
  const a = new Acgl2({ gl });
  const broken = a.finishPrograms(); // the shadow pass exists once the core's programs have linked
  if (broken !== null) return [{ name: 'ground cover capture: the core links', samples: [], ok: false, note: broken }];
  const inner = a as unknown as {
    executor: ConstructorParameters<typeof GrassPass>[0]['executor'];
    shadowPass: { ensureMap(n: number): boolean; mapFramebuffer: WebGLFramebuffer | null; enterWorld(): void; leave(): void; beginFrame(): void; setReceiver(r: { map: ArrayLike<number>; sun: ArrayLike<number>; strength: number; offset: number; bias: number } | null, cam: ArrayLike<number>): void };
  };
  const shp = inner.shadowPass;
  const err = (label: string): void => { const e = gl.getError(); if (e !== 0) errors.push(`${label}: 0x${e.toString(16)}`); };

  const BX = 100, BY = 100, CAMY = 30;
  const cam = [BX * 192 + 96, CAMY, BY * 192 + 96];
  // heights and types by vertex (col * 9 + row): three heights, so the cells slope; grassland, patchy grassland and (sparse) mossy rock
  const blockT: GrassBlockTerrain = {
    heights: Array.from({ length: 81 }, (_, i) => 10 + ((Math.floor(i / 9) + 2 * (i % 9)) % 3)),
    terrain: Array.from({ length: 81 }, (_, i) => (Math.floor(i / 9) % 4 === 3 ? 9 : i % 9 === 2 ? 14 : 1) << 2),
  };
  const src: GrassTerrainSource = { grassTerrain: (bx, by) => (bx === BX && by === BY ? blockT : null), grassBuildingCell: () => false, grassGeneration: () => 1 };

  // x, z to screen x, y at 10 m to the screen edge (some of the lattice is out of view), height to depth
  const proj = [0.1, 0, 0, 0, 0, 0, -1 / 64, 0, 0, 0.1, 0, 0, 0, 0, 0, 1];
  const ident = [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1];
  const frame = { view: ident, proj, sunDir: [0.48, 0.64, 0.6], sunColor: [0.8, 0.7, 0.6], ambient: [0.3, 0.35, 0.4], objectAmbientScale: 1, fog: null, outputSrgb: false, time: 0, hemi: true };
  // the shadow map of the grass shadow scenario: the sun above, the half west of the camera under a caster
  const map = new Float64Array([1 / 64, 0, 0, 0, 0, 0, -1 / 64, 0, 0, 1 / 64, 0, 0, 0.5 - cam[0]! / 64, 0.5 - cam[2]! / 64, 0.5 + CAMY / 64, 1]);
  const made = shp.ensureMap(256);
  const fillMap = (): void => {
    gl.bindFramebuffer(gl.FRAMEBUFFER, shp.mapFramebuffer); gl.viewport(0, 0, 256, 256);
    gl.disable(gl.SCISSOR_TEST); gl.depthMask(true); gl.clearDepth(1); gl.clear(gl.DEPTH_BUFFER_BIT);
    gl.enable(gl.SCISSOR_TEST); gl.scissor(0, 0, 128, 256); gl.clearDepth(0); gl.clear(gl.DEPTH_BUFFER_BIT); gl.disable(gl.SCISSOR_TEST); gl.clearDepth(1);
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
  };

  /** The record buffer, found through the vertex array that reads it, copied out. */
  const readBack = (c: CoverCapture, floats: number): Float32Array => {
    a.cache.bindVertexArray(c.vao);
    const buffer = gl.getVertexAttrib(0, gl.VERTEX_ATTRIB_ARRAY_BUFFER_BINDING) as WebGLBuffer;
    a.cache.bindVertexArray(null);
    const out = new Float32Array(floats);
    gl.bindBuffer(gl.COPY_READ_BUFFER, buffer);
    gl.getBufferSubData(gl.COPY_READ_BUFFER, 0, out);
    gl.bindBuffer(gl.COPY_READ_BUFFER, null);
    return out;
  };

  const records = new Map<boolean, Float32Array>(); // by receiver
  for (const receive of [false, true]) {
    const tag = `ground cover capture${receive ? ' with the shadow receiver' : ''}`;
    const cardSource = grassProgramSources(['grassCard'], receive)[0]!;
    const cardSet = new ProgramSet(gl, a.caps, [{ ...cardSource, feedback: CARD_OUTS }]);
    const placeSet = new ProgramSet(gl, a.caps, [coverPlaceSource(receive)]);
    const fail = cardSet.finish() ?? placeSet.finish();
    results.push({ name: `${tag}: the capture program and the card program with its outputs captured link`, samples: [], ok: fail === null && (!receive || made), note: fail ?? 'ok' });
    if (fail !== null) continue;
    const card = cardSet.programs.get('grassCard')!, place = placeSet.programs.get('grassPlace')!;
    const pipeline = (program: LinkedProgram) => ({ program, blend: null, depthTest: true, depthWrite: true, depthFunc: gl.LESS, cullBack: false, colorWrite: true, pass: 0 });
    const field = new GrassField();
    const pass = new GrassPass({ gl, cache: a.cache, executor: inner.executor, field, program: () => card, bindFrame: () => { a.ubos!.bind(); a.lights!.bind(); } });
    const input = grassInputForStyle(8, { ...GRASS_DEFAULTS, timeSec: 0 });
    input.radiusM = 14; input.wind = 0;

    if (receive) fillMap();
    a.invalidateGlState();
    a.ubos!.update(frame as never, [0, 0, 0], 1, cam);
    a.lightTable.reset(cam);
    a.lightTable.addGlow(cam[0]! + 3, 22, cam[2]! + 2, 6, 1.5, 0.6, 0.3);
    a.lights!.update(a.lightTable);
    if (receive) { shp.beginFrame(); shp.setReceiver({ map, sun: [0.48, 0.64, 0.6], strength: 1, offset: 0, bias: 0.002 }, cam); }
    const points = pass.stage(input, cam, src);
    const record = new CoverCapture({ gl, cache: a.cache });
    const corners = new CoverCapture({ gl, cache: a.cache }); // its 64 bytes a point hold the 40 of a card vertex
    record.ensure(points); corners.ensure(points);
    let rec: Float32Array = new Float32Array(0);
    const quad: Float32Array[] = [];
    if (receive) shp.enterWorld();
    try {
      gl.bindFramebuffer(gl.FRAMEBUFFER, null); gl.viewport(0, 0, 64, 64); a.invalidateGlState(); a.ubos!.bind(); a.lights!.bind();
      pass.draw(0); // the card's uniforms and window block, as a frame sets them
      const get = (name: string): Int32Array | Float32Array | null => { const l = gl.getUniformLocation(card.handle, name); return l ? (gl.getUniform(card.handle, l) as Int32Array | Float32Array) : null; };
      const ivecs = ['u_gI', 'u_gW'].map((n) => [n, get(n)] as const);
      const vecs = ['u_g[0]', 'u_g[1]', 'u_g[2]', 'u_g[3]', 'u_gS[0]', 'u_gS[1]', 'u_gS[2]', 'u_gS[3]'].map((n) => [n, get(n)] as const);
      inner.executor.applyPipeline(pipeline(place));
      for (const [n, v] of ivecs) if (v) gl.uniform4iv(gl.getUniformLocation(place.handle, n), v as Int32Array);
      for (const [n, v] of vecs) if (v) gl.uniform4fv(gl.getUniformLocation(place.handle, n), v as Float32Array);
      record.run(() => gl.drawArrays(gl.POINTS, 0, points));
      err(`${tag}: capture`);
      rec = readBack(record, (points * COVER_POINT_BYTES) / 4);
      inner.executor.applyPipeline(pipeline(card));
      for (const corner of [0, 1, 2]) {
        corners.run(() => gl.drawArraysInstanced(gl.POINTS, corner, 1, points));
        err(`${tag}: card corner ${corner}`);
        quad.push(readBack(corners, points * CARD_FLOATS));
      }
    } finally { if (receive) shp.leave(); }
    const words = new Uint32Array(rec.buffer);

    /** The worst difference of each property between record `i` and the card of lattice point `j`; null when exactly one of them is empty. */
    const differences = (i: number, j: number): Record<string, number> | null => {
      const r = i * 16, c = quad.map((q) => q.subarray(j * CARD_FLOATS, (j + 1) * CARD_FLOATS));
      const H = rec[r + 3]!;
      const cardDraws = c[0]![9]! > 0;
      if (cardDraws !== H > 0) return null;
      if (!cardDraws) return {};
      const h0 = words[r + 4]!;
      const lean = halves(words[r + 5]!), size = halves(words[r + 7]!);
      const rg = halves(words[r + 8]!), ba = halves(words[r + 9]!);
      const yaw = 6.2831853 * grassU01(grassHash((h0 ^ 0x2c1b3c6d) >>> 0));
      const ex = c[1]![0]! - c[0]![0]!, ez = c[1]![2]! - c[0]![2]!;
      const worst = (...d: number[]): number => Math.max(...d.map(Math.abs));
      return {
        root: worst((c[0]![0]! + c[1]![0]!) / 2 - rec[r]!, (c[0]![2]! + c[1]![2]!) / 2 - rec[r + 2]!, c[0]![1]! + GRASS_ROOT_SINK - rec[r + 1]!),
        height: worst(c[2]![1]! - c[0]![1]! - H),
        width: worst(Math.hypot(ex, ez) - size[1]),
        facing: worst(ex - Math.cos(yaw) * size[1], ez - Math.sin(yaw) * size[1]),
        lean: worst(c[2]![0]! - c[0]![0]! - lean[0] * H, c[2]![2]! - c[0]![2]! - lean[1] * H),
        colour: worst(c[0]![3]! - rg[0], c[0]![4]! - rg[1], c[0]![5]! - ba[0]),
        light: worst(c[0]![6]! - rec[r + 12]!, c[0]![7]! - rec[r + 13]!, c[0]![8]! - rec[r + 14]!),
        fade: worst(c[0]![9]! - Math.min(1, 2 * rec[r + 15]!)),
      };
    };
    // metres for positions (the half floats of the lean and width are good to 2^-11 of the value), linear colour and light
    const LIMIT: Record<string, number> = { root: 1e-4, height: 1e-4, width: 5e-4, facing: 1e-3, lean: 1e-3, colour: 1e-3, light: 1e-4, fade: 1e-4 };

    /** The terrain triangle under record `i`, from the window the card read: its height (camera relative) and slope per metre. */
    const terrain = (i: number): { y: number; slope: [number, number] } => {
      const wx = cam[0]! + rec[i * 16]!, wz = cam[2]! + rec[i * 16 + 2]!;
      const col = Math.floor(wx / GRASS_CELL_M) - field.originVx, row = Math.floor(wz / GRASS_CELL_M) - field.originVz;
      const v = col + row * GRASS_WIN_VERTS, h = (k: number): number => field.data[k * 4]!;
      const sw = h(v), se = h(v + 1), nw = h(v + GRASS_WIN_VERTS), ne = h(v + GRASS_WIN_VERTS + 1);
      const split = field.data[GRASS_CELL_OFFSET + (col + row * GRASS_WIN_CELLS) * 4]!;
      const fx = wx / GRASS_CELL_M - Math.floor(wx / GRASS_CELL_M), fz = wz / GRASS_CELL_M - Math.floor(wz / GRASS_CELL_M);
      const s = grassTerrainSlope(sw, nw, se, ne, split, fx, fz);
      return { y: grassTerrainHeight(sw, nw, se, ne, split, fx, fz) - CAMY, slope: [s[0] / GRASS_CELL_M, s[1] / GRASS_CELL_M] };
    };

    let drawn = 0, empty = 0, disagree = 0, shifted = 0, sloped = 0, leaning = 0, otherWords = 0, ground = 0, slopeOff = 0;
    const worst: Record<string, number> = {};
    for (let i = 0; i < points; i++) {
      const d = differences(i, i);
      if (d === null) { disagree++; continue; }
      const r = i * 16;
      if (rec[r + 3]! <= 0) { empty++; if (words.subarray(r, r + 16).some((w) => w !== 0)) otherWords++; continue; }
      drawn++;
      for (const [k, v] of Object.entries(d)) worst[k] = Math.max(worst[k] ?? 0, v);
      const slope = halves(words[r + 6]!), want = terrain(i);
      ground = Math.max(ground, Math.abs(want.y - rec[r + 1]!));
      slopeOff = Math.max(slopeOff, Math.abs(slope[0] - want.slope[0]), Math.abs(slope[1] - want.slope[1]));
      if (Math.abs(slope[0]) + Math.abs(slope[1]) > 0.02) sloped++;
      const lean = halves(words[r + 5]!);
      if (Math.hypot(lean[0], lean[1]) > 0.05) leaning++;
      // the words of the looks that are not blades: kind 0, head 0, no layer, a white accent
      const accent = [halves(words[r + 9]!)[1], ...halves(words[r + 10]!)];
      if (words[r + 11] !== 0 || accent.some((v) => v !== 1)) otherWords++;
      const next = differences(i, (i + 1) % points);
      if (next === null || Object.entries(next).some(([k, v]) => v > LIMIT[k]!)) shifted++;
    }
    const note = `${drawn} plants, ${empty} empty, of ${points}; worst ${Object.entries(worst).map(([k, v]) => `${k} ${v.toExponential(1)}`).join(', ')}`;
    results.push({ name: `${tag}: a plant in exactly the places where the card program draws one`, samples: [], ok: disagree === 0, note: `${disagree} disagree` });
    results.push({ name: `${tag}: control - plants and empty points both, on slopes and in leaning clumps`, samples: [], ok: drawn > 100 && empty > 50 && sloped > 30 && leaning > 10, note: `${drawn} plants, ${empty} empty, ${sloped} sloped, ${leaning} leaning` });
    results.push({ name: `${tag}: root, height, width, facing, lean, colour, light and fade are the card program's`, samples: [], ok: drawn > 0 && Object.entries(LIMIT).every(([k, l]) => worst[k]! <= l), note });
    results.push({ name: `${tag}: control - the comparison fails against the neighbouring point`, samples: [], ok: shifted > drawn * 0.8, note: `${shifted} of ${drawn} differ` });
    results.push({ name: `${tag}: the root height and the slope are the terrain triangle's; empty records are all zero, blades carry a white accent and no kind, head or layer`, samples: [], ok: ground < 1e-4 && slopeOff < 1e-3 && otherWords === 0, note: `height ${ground.toExponential(1)}, slope ${slopeOff.toExponential(1)}, ${otherWords} other` });
    records.set(receive, rec);
    record.dispose(); corners.dispose(); pass.dispose(); cardSet.dispose(); placeSet.dispose();
    err(`${tag}: dispose`);
  }
  const plain = records.get(false), shaded = records.get(true);
  if (plain && shaded) {
    let darker = 0, same = 0;
    for (let r = 0; r < plain.length; r += 16) {
      if (plain[r + 3]! <= 0) continue;
      if (shaded[r + 12]! < plain[r + 12]! - 0.05) darker++; else if (Math.abs(shaded[r + 12]! - plain[r + 12]!) < 1e-6) same++;
    }
    results.push({ name: 'ground cover capture with the shadow receiver: control - the plants under the caster are darker in the record and the others are not', samples: [], ok: darker > 30 && same > 30, note: `${darker} darker, ${same} unchanged` });
  }
  a.dispose();
  return results;
}
