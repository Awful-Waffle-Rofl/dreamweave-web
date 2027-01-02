/**
 * Real-GL cases for ground cover's capture (shaders/groundCover.ts, grass/CoverCapture.ts), part of tools/lib/acgl2-smoke-page.ts: does `grassPlace` work out the same plants as the card program?
 * The card program is linked UNCHANGED with its own outputs (v_rel, v_col, v_light, v_fade) captured, and drawn as one POINT a lattice point for each of three corners of its first quad: bottom left,
 * bottom right, top left. From those come the card's root, height, width, facing, lean, colour, light and fade, and each must equal what the capture put into its record. The uniforms of the capture
 * are read back from the card program after GrassPass staged and drew it, so both see one frame. The scene is sloped grassland of three types round the camera under a sun, a lamp and (receiver) a
 * shadow map whose west half is shadowed.
 *
 * Last, the draw: the same ground seen from above at 45 degrees through GrassPass, look 8 and look 9 in one pose, at four scales, with the soft edges both ways: alpha-to-coverage on a 4 sample
 * target (what a multisampled game target gets) and the dither. Look 9 takes its blades from pictures, so no pixel is compared one to one: both must cover about the same area at about the same
 * brightness (a thinner blade is also a dimmer one: its pixels are partly covered), and mostly the same 16 pixel tiles (the same plants in the same places).
 */
import { Acgl2 } from '../../packages/acgl2/src/index.js';
import { ProgramSet, type LinkedProgram } from '../../packages/acgl2/src/gl/ProgramSet.js';
import { CoverCapture } from '../../packages/acgl2/src/grass/CoverCapture.js';
import { GrassField } from '../../packages/acgl2/src/grass/GrassField.js';
import { GrassPass } from '../../packages/acgl2/src/grass/GrassPass.js';
import { GRASS_CELL_M, GRASS_CELL_OFFSET, GRASS_DEFAULTS, GRASS_WIN_CELLS, GRASS_WIN_VERTS, grassInputForStyle, grassProgramsNeeded, type GrassBlockTerrain, type GrassTerrainSource } from '../../packages/acgl2/src/grass/contract.js';
import { COVER_POINT_BYTES, coverPlaceSource } from '../../packages/acgl2/src/shaders/groundCover.js';
import { GRASS_ROOT_SINK, grassHash, grassTerrainHeight, grassTerrainSlope, grassU01 } from '../../packages/acgl2/src/shaders/grass.js';
import { grassProgramSources } from '../../packages/acgl2/src/shaders/index.js';
import { PLANT_PICTURES } from '../../packages/acgl2/src/shaders/plantPictures.js';
import { COVER_META, COVER_KIND } from '../../packages/acgl2/src/shaders/groundCover.js';
import { coverLookCases } from './acgl2-smoke-cover-looks.js';

interface CoverResult { name: string; samples: never[]; ok: boolean; note?: string }

/** Look 9 against look 8: the covered area as a share of look 8's (lowest, highest), how far the mean brightness of the covered pixels may differ, and the share of covered tiles the two must have
 * in common (lower close up, where a few plants fill the view and their blades' own shapes show). Measured values are in the scenario notes. */
const AREA_RATIO = [0.9, 1.1] as const, BRIGHT_TOL = 0.1, TILES_MIN = 0.85, TILES_MIN_CLOSE = 0.75;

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
    const uniforms: { ivecs: ReadonlyArray<readonly [string, Int32Array | Float32Array | null]>; vecs: ReadonlyArray<readonly [string, Int32Array | Float32Array | null]> } = { ivecs: [], vecs: [] };
    const quad: Float32Array[] = [];
    if (receive) shp.enterWorld();
    try {
      gl.bindFramebuffer(gl.FRAMEBUFFER, null); gl.viewport(0, 0, 64, 64); a.invalidateGlState(); a.ubos!.bind(); a.lights!.bind();
      pass.draw(0); // the card's uniforms and window block, as a frame sets them
      const get = (name: string): Int32Array | Float32Array | null => { const l = gl.getUniformLocation(card.handle, name); return l ? (gl.getUniform(card.handle, l) as Int32Array | Float32Array) : null; };
      const ivecs = ['u_gI', 'u_gW'].map((n) => [n, get(n)] as const);
      const vecs = ['u_g[0]', 'u_g[1]', 'u_g[2]', 'u_g[3]', 'u_gS[0]', 'u_gS[1]', 'u_gS[2]', 'u_gS[3]'].map((n) => [n, get(n)] as const);
      uniforms.ivecs = ivecs; uniforms.vecs = vecs;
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
    const styleHeight = (gl.getUniform(card.handle, gl.getUniformLocation(card.handle, 'u_g[2]')!) as Float32Array)[0]!; // GRASS_U.height, as the card program got it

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
      const ex = c[1]![0]! - c[0]![0]!, ez = c[1]![2]! - c[0]![2]!, wide = Math.hypot(ex, ez), tall = c[2]![1]! - c[0]![1]!;
      const worst = (...d: number[]): number => Math.max(...d.map(Math.abs));
      return {
        root: worst((c[0]![0]! + c[1]![0]!) / 2 - rec[r]!, (c[0]![2]! + c[1]![2]!) / 2 - rec[r + 2]!, c[0]![1]! + GRASS_ROOT_SINK - rec[r + 1]!),
        height: worst(c[2]![1]! - c[0]![1]! - H),
        width: worst(Math.hypot(ex, ez) - size[1]),
        style: worst(size[0] - styleHeight),
        // the direction of the card, and its lean at the card's own height: both hold for a plant of another size too
        facing: worst(ex / wide - Math.cos(yaw), ez / wide - Math.sin(yaw)),
        lean: worst(c[2]![0]! - c[0]![0]! - lean[0] * tall, c[2]![2]! - c[0]![2]! - lean[1] * tall),
        colour: worst(c[0]![3]! - rg[0], c[0]![4]! - rg[1], c[0]![5]! - ba[0]),
        light: worst(c[0]![6]! - rec[r + 12]!, c[0]![7]! - rec[r + 13]!, c[0]![8]! - rec[r + 14]!),
        fade: worst(c[0]![9]! - Math.min(1, 2 * rec[r + 15]!)),
      };
    };
    // metres for positions (the half floats of the lean and width are good to 2^-11 of the value), linear colour and light
    const LIMIT: Record<string, number> = { root: 1e-4, height: 1e-4, width: 5e-4, style: 5e-4, facing: 1e-3, lean: 1e-3, colour: 1e-3, light: 1e-4, fade: 1e-4 };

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

    let swapped = 0, drawn = 0, empty = 0, disagree = 0, shifted = 0, sloped = 0, leaning = 0, otherWords = 0, ground = 0, slopeOff = 0, nearGrow = 0;
    const worst: Record<string, number> = {};
    for (let i = 0; i < points; i++) {
      const d = differences(i, i);
      if (d === null) { disagree++; continue; }
      const r = i * 16;
      if (rec[r + 3]! <= 0) { empty++; if (words.subarray(r, r + 16).some((w) => w !== 0)) otherWords++; continue; }
      drawn++;
      if (Math.hypot(rec[r]!, rec[r + 2]!) < input.radiusM / 2) nearGrow = Math.max(nearGrow, rec[r + 15]!); // no anchor: the lattice centre is the camera
      // green ground swaps some tufts for other green plants: those stand where the card program's do, at their own size and colour
      const tuft = (words[r + 11]! & 255) === COVER_KIND.blades && words[r + 11]! >>> COVER_META.layerShift === PLANT_PICTURES.short.first + 1;
      if (!tuft) swapped++;
      const stony = (words[r + 11]! & 255) >= COVER_KIND.gravel;
      for (const [k, v] of Object.entries(d)) if (tuft || k === 'root' || k === 'fade' || (!stony && (k === 'facing' || k === 'lean' || k === 'style'))) worst[k] = Math.max(worst[k] ?? 0, v); // the shadow footprint, and so the light, goes with the width
      const slope = halves(words[r + 6]!), want = terrain(i);
      ground = Math.max(ground, Math.abs(want.y - rec[r + 1]!));
      slopeOff = Math.max(slopeOff, Math.abs(slope[0] - want.slope[0]), Math.abs(slope[1] - want.slope[1]));
      if (Math.abs(slope[0]) + Math.abs(slope[1]) > 0.02) sloped++;
      const lean = halves(words[r + 5]!);
      if (Math.hypot(lean[0], lean[1]) > 0.05) leaning++;
      // today's tuft: kind blades, the short picture's variant count and first layer, a white accent
      const accent = [halves(words[r + 9]!)[1], ...halves(words[r + 10]!)];
      const meta = (COVER_KIND.blades | (PLANT_PICTURES.short.count << COVER_META.headShift) | ((PLANT_PICTURES.short.first + 1) << COVER_META.layerShift)) >>> 0;
      if (tuft && (words[r + 11] !== meta || accent.some((v) => v !== 1))) otherWords++;
      if (!tuft) continue;
      const next = differences(i, (i + 1) % points);
      if (next === null || Object.entries(next).some(([k, v]) => v > LIMIT[k]!)) shifted++;
    }
    // the counts of this green scene (grass and patchy grass, one column of mossy rock): look 9 plants as many as look 8 draws. The control thins the capture's green plants by a tenth.
    const cardPlants = Array.from({ length: points }, (_, i) => quad[0]![i * CARD_FLOATS + 9]!).filter((fade) => fade > 0).length;
    if (!receive) { // the control, once: with the receiver the program would need the shadow map bound
    const thinned = { ...coverPlaceSource(receive), name: 'grassPlace' as const };
    const own = 'rule == 1.0 ? keep : dens';
    if (!thinned.vertex.includes(own)) throw new Error('the capture does not hold the density of a green plant');
    thinned.vertex = thinned.vertex.replace(own, 'rule == 1.0 ? keep * 0.9 : dens');
    const thinSet = new ProgramSet(gl, a.caps, [thinned]);
    let fewer = 0;
    if (thinSet.finish() === null) {
      const program = thinSet.programs.get('grassPlace')!;
      a.invalidateGlState(); a.ubos!.bind(); a.lights!.bind();
      inner.executor.applyPipeline(pipeline(program));
      for (const [n, v] of uniforms.ivecs) if (v) gl.uniform4iv(gl.getUniformLocation(program.handle, n), v as Int32Array);
      for (const [n, v] of uniforms.vecs) if (v) gl.uniform4fv(gl.getUniformLocation(program.handle, n), v as Float32Array);
      record.run(() => gl.drawArrays(gl.POINTS, 0, points));
      const got = readBack(record, (points * COVER_POINT_BYTES) / 4);
      for (let r = 0; r < got.length; r += 16) if (got[r + 3]! > 0) fewer++;
    }
    thinSet.dispose();
    results.push({ name: `${tag}: as many plants on green as the card program, within 3 percent`, samples: [], ok: cardPlants > 100 && Math.abs(drawn / cardPlants - 1) < 0.03, note: `${drawn} against ${cardPlants}` });
    results.push({ name: `${tag}: control - with the green density a tenth lower the counts are more than 3 percent apart`, samples: [], ok: fewer > 0 && Math.abs(fewer / cardPlants - 1) > 0.03, note: `${fewer} against ${cardPlants}` });
    }
    const note = `${drawn} plants, ${empty} empty, of ${points}; worst ${Object.entries(worst).map(([k, v]) => `${k} ${v.toExponential(1)}`).join(', ')}`;
    results.push({ name: `${tag}: a plant in exactly the places where the card program draws one`, samples: [], ok: disagree === 0, note: `${disagree} disagree` });
    results.push({ name: `${tag}: control - plants and empty points both, on slopes and in leaning clumps`, samples: [], ok: drawn > 100 && empty > 50 && sloped > 30 && leaning > 10 && swapped > 0 && drawn - swapped > 100, note: `${drawn} plants (${swapped} swapped for another kind), ${empty} empty, ${sloped} sloped, ${leaning} leaning` });
    results.push({ name: `${tag}: root, height, width, style height, facing, lean, colour, light and fade are the card program's`, samples: [], ok: drawn > 0 && Object.entries(LIMIT).every(([k, l]) => worst[k]! <= l), note });
    results.push({ name: `${tag}: a plant near the centre stores a full grow (above 0.99; the card's fade saturates at 0.5 and cannot tell)`, samples: [], ok: nearGrow > 0.99, note: `${nearGrow.toFixed(4)}` });
    results.push({ name: `${tag}: control - the comparison fails against the neighbouring point`, samples: [], ok: shifted > (drawn - swapped) * 0.8, note: `${shifted} of ${drawn - swapped} differ` });
    results.push({ name: `${tag}: the root height and the slope are the terrain triangle's; empty records are all zero, today\'s tufts carry a white accent and the short picture`, samples: [], ok: ground < 1e-4 && slopeOff < 1e-3 && otherWords === 0, note: `height ${ground.toExponential(1)}, slope ${slopeOff.toExponential(1)}, ${otherWords} other` });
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
  results.push(...drawnAreaCases());
  results.push(...coverLookCases(gl, a, inner.executor, errors));
  a.dispose();
  return results;

  /**
   * Look 9 against look 8 in one pose, through GrassPass: the covered area and tiles. With green ground's swaps for other green plants taken out of the capture, so that the two draw the same
   * plants, today's tufts (the swaps change the silhouette by design; the planting cases of acgl2-smoke-cover-looks.ts cover them).
   */
  function drawnAreaCases(): CoverResult[] {
    const tuftsOnly = <T extends { name: string; vertex: string }>(p: T): T => {
      if (p.name !== 'grassPlace') return p;
      const swap = /\n {4}if \(!\([^\n]*\)\) return;\n/g;
      if (p.vertex.match(swap)?.length !== 1) throw new Error('tuftsOnly: the capture does not hold the green swaps gate once');
      return { ...p, vertex: p.vertex.replace(swap, '\n    return;\n') };
    };
    const SIZE = 256, TILE = 16, C45 = Math.SQRT1_2, K = 1 / 40;
    canvas.width = SIZE; canvas.height = SIZE;
    const eye = [BX * 192 + 96, 24, BY * 192 + 96];
    // a 4 sample target and the single sample one it resolves into
    const renderbuffer = (samples: number, format: number, attachment: number, fb: WebGLFramebuffer): void => {
      const rb = gl!.createRenderbuffer(); gl!.bindRenderbuffer(gl!.RENDERBUFFER, rb);
      if (samples > 0) gl!.renderbufferStorageMultisample(gl!.RENDERBUFFER, samples, format, SIZE, SIZE); else gl!.renderbufferStorage(gl!.RENDERBUFFER, format, SIZE, SIZE);
      gl!.bindFramebuffer(gl!.FRAMEBUFFER, fb); gl!.framebufferRenderbuffer(gl!.FRAMEBUFFER, attachment, gl!.RENDERBUFFER, rb);
    };
    const multi = gl!.createFramebuffer()!, resolved = gl!.createFramebuffer()!;
    renderbuffer(4, gl!.RGBA8, gl!.COLOR_ATTACHMENT0, multi); renderbuffer(4, gl!.DEPTH_COMPONENT24, gl!.DEPTH_ATTACHMENT, multi);
    renderbuffer(0, gl!.RGBA8, gl!.COLOR_ATTACHMENT0, resolved);
    const complete = (fb: WebGLFramebuffer): boolean => { gl!.bindFramebuffer(gl!.FRAMEBUFFER, fb); return gl!.checkFramebufferStatus(gl!.FRAMEBUFFER) === gl!.FRAMEBUFFER_COMPLETE; };
    const msaa = complete(multi) && complete(resolved);

    interface Look { covered: Uint8Array; n: number; bright: number; edge: string; fail: string | null }
    // x east to screen x, z north and height to screen y (seen from above at 45 degrees), `halfM` metres to the screen edge
    const drawLook = (style: number, halfM: number, samples: number): Look => {
      const view = [1 / halfM, 0, 0, 0, 0, C45 / halfM, -K * C45, 0, 0, C45 / halfM, K * C45, 0, 0, 0, 0, 1];
      const input = grassInputForStyle(style, { ...GRASS_DEFAULTS, timeSec: 0 });
      input.radiusM = 16; input.density = 2; input.wind = 0;
      const set = new ProgramSet(gl!, a.caps, grassProgramSources(grassProgramsNeeded(input), false).map(tuftsOnly));
      const fail = set.finish();
      const covered = new Uint8Array(SIZE * SIZE);
      if (fail !== null) { set.dispose(); return { covered, n: 0, bright: 0, edge: 'none', fail }; }
      const pass = new GrassPass({ gl: gl!, cache: a.cache, executor: inner.executor, field: new GrassField(), program: (n = 'grass') => set.programs.get(n) ?? null, bindFrame: () => { a.ubos!.bind(); a.lights!.bind(); } });
      a.invalidateGlState(); // the scenarios above bind with raw GL: as a host does before a frame
      for (let i = 0; i < 64 && pass.stage(input, eye, src) === 0; i++); // ground cover draws its pictures first
      const target = samples > 1 ? multi : null;
      gl!.bindFramebuffer(gl!.FRAMEBUFFER, target); gl!.viewport(0, 0, SIZE, SIZE); gl!.disable(gl!.SCISSOR_TEST); gl!.colorMask(true, true, true, true);
      gl!.depthMask(true); gl!.clearColor(0, 0, 0, 1); gl!.clearDepth(1); gl!.clear(gl!.COLOR_BUFFER_BIT | gl!.DEPTH_BUFFER_BIT);
      a.invalidateGlState(); a.cache.resetFrame();
      a.ubos!.update({ ...frame, view, proj: ident } as never, [0, 0, 0], 1, eye);
      a.lightTable.reset(eye); a.lights!.update(a.lightTable);
      pass.draw(samples);
      const edge = pass.stats.edge;
      if (target !== null) {
        gl!.bindFramebuffer(gl!.READ_FRAMEBUFFER, multi); gl!.bindFramebuffer(gl!.DRAW_FRAMEBUFFER, resolved);
        gl!.blitFramebuffer(0, 0, SIZE, SIZE, 0, 0, SIZE, SIZE, gl!.COLOR_BUFFER_BIT, gl!.NEAREST);
        gl!.bindFramebuffer(gl!.FRAMEBUFFER, resolved);
      }
      const px = new Uint8Array(SIZE * SIZE * 4);
      gl!.readPixels(0, 0, SIZE, SIZE, gl!.RGBA, gl!.UNSIGNED_BYTE, px);
      gl!.bindFramebuffer(gl!.FRAMEBUFFER, null);
      let n = 0, sum = 0;
      for (let i = 0; i < covered.length; i++) { const l = px[i * 4]! + px[i * 4 + 1]! + px[i * 4 + 2]!; if (l > 0) { covered[i] = 1; n++; sum += l / 3; } }
      pass.dispose(); set.dispose();
      a.invalidateGlState();
      err(`ground cover draw, look ${style}, ${samples} samples, ${halfM} m`);
      return { covered, n, bright: sum / Math.max(n, 1), edge, fail: null };
    };
    const tiles = (c: Uint8Array): boolean[] => {
      const side = SIZE / TILE, out = new Array<boolean>(side * side).fill(false);
      for (let y = 0; y < SIZE; y++) for (let x = 0; x < SIZE; x++) if (c[y * SIZE + x]) out[Math.floor(y / TILE) * side + Math.floor(x / TILE)] = true;
      return out;
    };
    const out: CoverResult[] = [{ name: 'ground cover draw: a 4 sample target for the alpha-to-coverage runs', samples: [], ok: msaa, note: `MAX_SAMPLES ${gl!.getParameter(gl!.MAX_SAMPLES) as number}` }];
    // pixels a metre on the 256 pixel canvas: a 0.4 m card is about 64, 20, 5 and 3 pixels wide
    for (const [ppm, halfM] of [[161, 0.8], [51, 2.5], [13, 10], [6, 20]] as const) {
      for (const [mode, samples] of [['a2c', 4], ['dither', 0]] as const) {
        if (samples > 1 && !msaa) continue;
        const eight = drawLook(8, halfM, samples), nine = drawLook(9, halfM, samples);
        const t8 = tiles(eight.covered), t9 = tiles(nine.covered);
        const both = t8.filter((v, i) => v && t9[i]).length, either = t8.filter((v, i) => v || t9[i]).length;
        const ratio = nine.n / Math.max(eight.n, 1), light = nine.bright / Math.max(eight.bright, 1), shared = both / Math.max(either, 1);
        const note = `area ${ratio.toFixed(3)} (${eight.n} -> ${nine.n} px), brightness ${light.toFixed(3)} (${eight.bright.toFixed(1)} -> ${nine.bright.toFixed(1)}), tiles ${shared.toFixed(3)} (${both} of ${either}), edge ${eight.edge}/${nine.edge}`;
        const at = `ground cover draw at ${ppm} px/m, ${mode}`;
        out.push(
          { name: `${at}: looks 8 and 9 link and draw plants with that edge (pixels differ from the frame without grass)`, samples: [], ok: eight.fail === null && nine.fail === null && eight.n > 2000 && nine.n > 2000 && eight.edge === mode && nine.edge === mode, note: `${eight.fail ?? ''} ${nine.fail ?? ''} ${note}` },
          { name: `${at}: look 9 covers ${AREA_RATIO[0]} to ${AREA_RATIO[1]} of the area look 8 covers`, samples: [], ok: ratio >= AREA_RATIO[0] && ratio <= AREA_RATIO[1], note },
          { name: `${at}: look 9's covered pixels are within 10 percent of look 8's brightness`, samples: [], ok: Math.abs(light - 1) <= BRIGHT_TOL, note },
          { name: `${at}: look 9 grows where look 8 grows (the tiles they cover)`, samples: [], ok: shared >= (ppm > 100 ? TILES_MIN_CLOSE : TILES_MIN), note },
        );
      }
    }
    return out;
  }
}
