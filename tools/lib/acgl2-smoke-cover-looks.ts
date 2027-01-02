/**
 * Real-GL cases for ground cover's looks, part of tools/lib/acgl2-smoke-page.ts (through acgl2-smoke-cover.ts).
 *
 * First, the planting: a small scene captured through GrassPass over hand made land layers (one ground at a time, every cell the same), and the records read back. Each ground holds only its kinds, a
 * building cell holds none, snow and ice hold nothing even under a road, every picture plant carries its own picture's first layer and variant count, and nothing is taller than 0.8 m.
 *
 * Second, the draw: each kind alone (tools/lib/acgl2-cover-rig.ts), seen from above at 45 degrees at four scales with both soft edges, against the same records drawn with 16 samples a pixel from the
 * pictures' sharpest mip. Covered area and brightness: a sparse picture must not thin out or vanish at a distance.
 */
import type { Acgl2 } from '../../packages/acgl2/src/index.js';
import { ProgramSet } from '../../packages/acgl2/src/gl/ProgramSet.js';
import { BLOCK_TEX_WIDTH, CELL_BLOCKS_PER_ROW, CELL_TEXELS_PER_BLOCK } from '../../packages/acgl2/src/gl/Capabilities.js';
import { TEX_UNIT_ALPHA, TEX_UNIT_BLOCKS, TEX_UNIT_CELLS, TEX_UNIT_TERRAIN } from '../../packages/acgl2/src/gl/Units.js';
import { GrassField } from '../../packages/acgl2/src/grass/GrassField.js';
import { GrassPass } from '../../packages/acgl2/src/grass/GrassPass.js';
import { GRASS_DEFAULTS, grassInputForStyle, grassProgramsNeeded, type GrassTerrainSource } from '../../packages/acgl2/src/grass/contract.js';
import { GLSL_CARD_RESOLVE, GLSL_STYLE_HELPERS } from '../../packages/acgl2/src/shaders/grassStyles.js';
import { f, GLSL_GRASS_HASH, GRASS_ROOT_SINK, grassHash, grassHash2, grassU01 } from '../../packages/acgl2/src/shaders/grass.js';
import { GLSL_PRECISION, GLSL_VERSION } from '../../packages/acgl2/src/shaders/common.js';
import { GLSL_COVER_DRIFT, GLSL_COVER_NOISE_AT } from '../../packages/acgl2/src/shaders/coverPlants.js';
import { COVER_KIND, COVER_META, COVER_POINT_BYTES, GLSL_COVER_LOOKUP } from '../../packages/acgl2/src/shaders/groundCover.js';
import { PLANT_PICTURES, type PlantPicture } from '../../packages/acgl2/src/shaders/plantPictures.js';
import { grassProgramSources } from '../../packages/acgl2/src/shaders/index.js';
import { COVER_SPECIMENS, CoverRig, coverRecords, coverSpots, type EdgeMode } from './acgl2-cover-rig.js';

interface LookResult { name: string; samples: never[]; ok: boolean; note?: string }
type Executor = ConstructorParameters<typeof GrassPass>[0]['executor'];

const ident = [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1];
const frameBase = { view: ident, proj: ident, sunDir: [0.48, 0.64, 0.6], sunColor: [0.8, 0.7, 0.6], ambient: [0.3, 0.35, 0.4], objectAmbientScale: 1, fog: null, outputSrgb: false, time: 0, hemi: true };

const K = COVER_KIND;
/** The kinds a ground may hold, and the ones it must. */
export interface CoverGround {
  name: string; type: number; road: 'none' | 'full' | 'edge'; may: readonly number[]; must: readonly number[];
  /** The only pictures its blades may wear (marsh and mossy rock: today's tuft). */
  pictures?: readonly PlantPicture[];
  /** Rise of the ground per metre eastwards. */
  slope?: number;
  /** A blend with green: this type is every cell's base and the vertex type of every other column, grass (1) the rest and half-covering every cell. */
  blend?: boolean;
}
export const COVER_SCENE_GROUNDS: ReadonlyArray<CoverGround> = [
  { name: 'green', type: 1, road: 'none', may: [K.blades, K.flower, K.clover, K.broad, K.fern], must: [K.blades, K.flower, K.clover, K.broad, K.fern] },
  { name: 'marsh', type: 4, road: 'none', may: [K.blades], must: [K.blades], pictures: ['short'] },
  { name: 'mossy rock', type: 14, road: 'none', may: [K.blades], must: [K.blades], pictures: ['short'] },
  { name: 'road on green', type: 1, road: 'full', may: [K.gravel, K.stone], must: [K.gravel, K.stone] },
  { name: 'road on sloped green', type: 1, road: 'full', may: [K.gravel, K.stone], must: [K.gravel, K.stone], slope: 0.3 },
  { name: 'road\'s edge on green', type: 1, road: 'edge', may: [K.blades, K.flower, K.clover, K.broad, K.fern, K.gravel, K.stone], must: [K.blades, K.gravel, K.stone] },
  { name: 'bare rock', type: 13, road: 'none', may: [K.blades, K.twig, K.stone, K.pebbles], must: [K.blades, K.twig, K.stone, K.pebbles] },
  { name: 'sand', type: 10, road: 'none', may: [K.brush, K.gravel, K.stone], must: [K.brush, K.gravel, K.stone] },
  { name: 'snow under a road', type: 15, road: 'full', may: [], must: [] },
  { name: 'snow', type: 15, road: 'none', may: [], must: [] },
  { name: 'ice under a road', type: 2, road: 'full', may: [], must: [] },
];
/** Ground that gets nothing new, each blended with green. */
const BLENDS: ReadonlyArray<readonly [string, number]> = [['patchy dirt', 8], ['marsh', 4], ['mossy rock', 14], ['snow', 15]];
const PICTURES_OF: Readonly<Record<number, readonly PlantPicture[]>> = {
  [K.blades]: ['short', 'seed', 'dry'], [K.flower]: ['flower'], [K.clover]: ['clover', 'cloverHead'], [K.broad]: ['broad'], [K.fern]: ['fern'], [K.twig]: ['twig'], [K.brush]: ['brush'], [K.gravel]: ['gravel'],
};
/** Metres, the building cell's square relative to the camera (the cell north east of it). */
const HOUSE = [0, 24] as const;

/** One capture's records (COVER_POINT_BYTES each), camera relative. */
export interface Records { f: Float32Array; u: Uint32Array; fail: string | null }

/**
 * The small scene of the planting cases: one block of land every cell of which is the same ground, read through hand made land textures (`noisy`: every texel its own, for the walking cases). `capture` runs GrassPass over it and returns the records, camera
 * relative (the camera 20 m over the ground). The contact sheet of a review draws them too.
 */
export function coverScene(gl: WebGL2RenderingContext, a: Acgl2, executor: Executor, errors: string[], noisy = false) {
  const canvas = gl.canvas as HTMLCanvasElement;
  const err = (label: string): void => { const e = gl.getError(); if (e !== 0) errors.push(`${label}: 0x${e.toString(16)}`); };
  const BX = 100, BY = 100, eye = [BX * 192 + 96, 30, BY * 192 + 96];
  canvas.width = 64; canvas.height = 64;
  // hand made land textures (the alpha map's alpha 0.8: an opacity of 0.2, a road's soft edge) in the land program's formats: one block, every cell the same
  const texture = (unit: number, target: number, set: () => void): WebGLTexture => {
    const t = gl.createTexture()!;
    gl.activeTexture(gl.TEXTURE0 + unit); gl.bindTexture(target, t); set();
    gl.texParameteri(target, gl.TEXTURE_MAG_FILTER, gl.NEAREST);
    return t;
  };
  const nearest = (target: number): void => { gl.texParameteri(target, gl.TEXTURE_MIN_FILTER, gl.NEAREST); };
  gl.pixelStorei(gl.UNPACK_ALIGNMENT, 1);
  const blocks = texture(TEX_UNIT_BLOCKS, gl.TEXTURE_2D, () => {
    const d = new Float32Array(BLOCK_TEX_WIDTH * 4); d[3] = 8;
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA32F, BLOCK_TEX_WIDTH, 1, 0, gl.RGBA, gl.FLOAT, d); nearest(gl.TEXTURE_2D);
  });
  const cellData = new Uint32Array(CELL_BLOCKS_PER_ROW * CELL_TEXELS_PER_BLOCK * 4);
  const cells = texture(TEX_UNIT_CELLS, gl.TEXTURE_2D, () => {
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA32UI, CELL_BLOCKS_PER_ROW * CELL_TEXELS_PER_BLOCK, 1, 0, gl.RGBA_INTEGER, gl.UNSIGNED_INT, cellData); nearest(gl.TEXTURE_2D);
  });
  // deterministic noise, each texture's its own: one's size must not change the other's texels
  const noise = (start: number): (() => number) => { let seed = start; return (): number => { seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0; return seed >>> 24; }; };
  // layer 0 the soft edge's opacity, layer 1 the blend's (half); noisy: opaque or clear texel by texel
  const alpha = texture(TEX_UNIT_ALPHA, gl.TEXTURE_2D_ARRAY, () => {
    // about 1 cm a texel when noisy: a decision taken from a flickering position has to meet edges within 200 steps
    const side = noisy ? 2048 : 1, d = new Uint8Array(side * side * 2 * 4), random = noise(0x2545f491);
    for (let i = 0; i < side * side * 2; i++) d[i * 4 + 3] = i < side * side ? 204 : noisy ? (random() < 128 ? 0 : 255) : 128;
    gl.texImage3D(gl.TEXTURE_2D_ARRAY, 0, gl.RGBA8, side, side, 2, 0, gl.RGBA, gl.UNSIGNED_BYTE, d); nearest(gl.TEXTURE_2D_ARRAY);
  });
  // layer 0 the ground, layer 1 the road: light stones with a dark quarter, so the road step has a joint to find; noisy: grey noise, so that some of the eight places are nearly as dark as others
  const terr = texture(TEX_UNIT_TERRAIN, gl.TEXTURE_2D_ARRAY, () => {
    const side = noisy ? 256 : 16, d = new Uint8Array(side * side * 2 * 4), random = noise(0x6c8e9cf5);
    for (let i = 0; i < side * side * 2; i++) {
      const road = i >= side * side, dark = road && (i % side) < 4, n = 60 + (random() >> 1);
      d.set(noisy ? [n, n, n, 255] : road ? (dark ? [40, 36, 30, 255] : [170, 160, 140, 255]) : [130, 112, 92, 255], i * 4);
    }
    gl.texImage3D(gl.TEXTURE_2D_ARRAY, 0, gl.RGBA8, side, side, 2, 0, gl.RGBA, gl.UNSIGNED_BYTE, d);
    gl.generateMipmap(gl.TEXTURE_2D_ARRAY);
    gl.texParameteri(gl.TEXTURE_2D_ARRAY, gl.TEXTURE_MIN_FILTER, noisy ? gl.NEAREST_MIPMAP_NEAREST : gl.LINEAR_MIPMAP_NEAREST);
  });
  const bindLand = (): void => {
    for (const [unit, target, t] of [[TEX_UNIT_BLOCKS, gl.TEXTURE_2D, blocks], [TEX_UNIT_CELLS, gl.TEXTURE_2D, cells], [TEX_UNIT_ALPHA, gl.TEXTURE_2D_ARRAY, alpha], [TEX_UNIT_TERRAIN, gl.TEXTURE_2D_ARRAY, terr]] as const) {
      gl.activeTexture(gl.TEXTURE0 + unit); gl.bindTexture(target, t);
    }
    a.invalidateGlState();
  };

  /** The land of one ground and a GrassPass over it; `shoot` captures from a camera and reads the records back, camera relative. `mutate`: a control's change of the capture's vertex text. */
  const prepare = (g: CoverGround, house: boolean, heightM: number, radiusM: number, mutate?: (vertex: string) => string): { fail: string | null; shoot: (from: number[]) => Records; dispose: () => void } => {
    // the cells' packed layers (world-geom packCellLayers): t0 = (type and flags, overlays, overlay 3 | road layer + 1, base layer + 1), t1 = (alphas, alpha 3 | road alpha, ..)
    const full = g.road === 'full', edge = g.road === 'edge';
    for (let c = 0; c < 64; c++) {
      cellData.set([g.type | (full ? 1 << 5 : 0) | (edge ? 1 << 9 : 0), 0, g.road === 'none' ? 0 : 2 << 16, 1, 0, edge ? (noisy ? 2 : 1) << 16 : 0, 0, 0], c * 8);
      // blend: overlay 0 is grass (type 1, texture layer 0) through alpha layer 1, opacity 0.498
      if (g.blend) cellData.set([g.type | (1 << 6), 1, 0, (1 << 16) | 1, 2, 0, 0, 0], c * 8);
    }
    gl.activeTexture(gl.TEXTURE0 + TEX_UNIT_CELLS); gl.bindTexture(gl.TEXTURE_2D, cells);
    gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, 0, CELL_BLOCKS_PER_ROW * CELL_TEXELS_PER_BLOCK, 1, gl.RGBA_INTEGER, gl.UNSIGNED_INT, cellData);
    a.invalidateGlState();
    // at a road's edge every other vertex column is road, so each cell has road bits
    // without a land height table a height is its number * 2 m, and the columns are 24 m apart
    const heights = Array.from({ length: 81 }, (_, i) => 10 + (g.slope ?? 0) * 12 * Math.floor(i / 9));
    const block = { heights, terrain: Array.from({ length: 81 }, (_, i) => ((g.blend && Math.floor(i / 9) % 2 === 1 ? 1 : g.type) << 2) | (full || (edge && Math.floor(i / 9) % 2 === 0) ? 1 : 0)) };
    const src: GrassTerrainSource = { grassTerrain: () => block, grassBuildingCell: (bx, by, cx, cy) => house && bx === BX && by === BY && cx === 4 && cy === 4, grassGeneration: () => 1, grassBlockSlot: () => 0 };
    const input = grassInputForStyle(9, { ...GRASS_DEFAULTS, timeSec: 0 });
    input.radiusM = radiusM; input.density = 2; input.wind = 0; input.heightM = heightM;
    if (radiusM < 40) input.farDensity = 1; // the walking cases: no plant ends inside the radius by the far thinning
    const set = new ProgramSet(gl, a.caps, grassProgramSources(grassProgramsNeeded(input), false).map((p) => (mutate && p.name === 'grassPlace' ? { ...p, vertex: mutate(p.vertex) } : p)));
    const fail = set.finish();
    if (fail !== null) { set.dispose(); return { fail, shoot: () => ({ f: new Float32Array(0), u: new Uint32Array(0), fail }), dispose: () => {} }; }
    const pass = new GrassPass({ gl, cache: a.cache, executor, field: new GrassField(), program: (n = 'grass') => set.programs.get(n) ?? null, bindFrame: () => { a.ubos!.bind(); a.lights!.bind(); bindLand(); } });
    const shoot = (from: number[]): Records => {
      a.invalidateGlState();
      for (let i = 0; i < 64 && pass.stage(input, from, src) === 0; i++);
      (pass as unknown as { nothing: boolean }).nothing = false; // capture an all snow window too: its records must be empty by the rule, not only because nothing was run
      const points = pass.stage(input, from, src);
      gl.bindFramebuffer(gl.FRAMEBUFFER, null); gl.viewport(0, 0, 64, 64); a.invalidateGlState();
      // x and z to screen at 48 m to the edge, so the whole lattice is in view
      // noisy: the ground texture repeats 8 times a cell, so the eight places of the road step fall on different texels
      a.ubos!.update({ ...frameBase, landTexScale: noisy ? 8 : 1, proj: [1 / 48, 0, 0, 0, 0, 0, -1 / 64, 0, 0, 1 / 48, 0, 0, 0, 0, 0, 1] } as never, [0, 0, 0], 1, from);
      a.lightTable.reset(from); a.lights!.update(a.lightTable);
      pass.draw(0);
      const bytes = new ArrayBuffer(points * COVER_POINT_BYTES);
      a.cache.bindVertexArray((pass as unknown as { capture: { vao: WebGLVertexArrayObject } }).capture.vao);
      const buffer = gl.getVertexAttrib(0, gl.VERTEX_ATTRIB_ARRAY_BUFFER_BINDING) as WebGLBuffer;
      a.cache.bindVertexArray(null);
      gl.bindBuffer(gl.COPY_READ_BUFFER, buffer);
      gl.getBufferSubData(gl.COPY_READ_BUFFER, 0, new Uint8Array(bytes));
      gl.bindBuffer(gl.COPY_READ_BUFFER, null);
      a.invalidateGlState();
      err(`ground cover planting, ${g.name}`);
      return { f: new Float32Array(bytes), u: new Uint32Array(bytes), fail: null };
    };
    return { fail: null, shoot, dispose: () => { pass.dispose(); set.dispose(); a.invalidateGlState(); } };
  };
  /** The records of one ground, with or without the house, plant height knob `heightM`. `mutate`: a control's change of the capture's vertex text. */
  const capture = (g: CoverGround, house: boolean, heightM: number, mutate?: (vertex: string) => string): Records => {
    const p = prepare(g, house, heightM, 40, mutate), records = p.shoot(eye);
    p.dispose();
    return records;
  };

  const dispose = (): void => {
  for (const [unit, t] of [[TEX_UNIT_BLOCKS, blocks], [TEX_UNIT_CELLS, cells], [TEX_UNIT_ALPHA, alpha], [TEX_UNIT_TERRAIN, terr]] as const) { gl.activeTexture(gl.TEXTURE0 + unit); gl.deleteTexture(t); }
  gl.pixelStorei(gl.UNPACK_ALIGNMENT, 4);
  a.invalidateGlState();
  };
  return { capture, prepare, bindLand, dispose, eye };
}

/** `text` with the one place `at` matches replaced; a control whose text has moved fails loudly. */
function replaced(text: string, at: RegExp, by: string): string {
  if (text.match(new RegExp(at.source, 'g'))?.length !== 1) throw new Error(`the capture does not hold ${at.source} once`);
  return text.replace(at, by);
}

export function coverLookCases(gl: WebGL2RenderingContext, a: Acgl2, executor: Executor, errors: string[]): LookResult[] {
  const canvas = gl.canvas as HTMLCanvasElement;
  const err = (label: string): void => { const e = gl.getError(); if (e !== 0) errors.push(`${label}: 0x${e.toString(16)}`); };
  return [...plantingCases(), ...blendCases(), ...walkingCases(), ...slopeFollowCases(), ...driftCases(), ...drawCases()];

  function plantingCases(): LookResult[] {
    const out: LookResult[] = [];
    const scene = coverScene(gl, a, executor, errors);
    const { capture } = scene;
    const names = Object.entries(COVER_KIND);
    const kindName = (k: number): string => names.find(([, v]) => v === k)?.[0] ?? `kind ${k}`;
    for (const g of COVER_SCENE_GROUNDS) {
      const { f, u, fail } = capture(g, true, GRASS_DEFAULTS.heightM);
      const held = new Map<number, number>();
      let plants = 0, inHouse = 0, wrongPicture = 0, tallest = 0;
      for (let r = 0; r < f.length; r += 16) {
        if (!(f[r + 3]! > 0)) continue;
        plants++;
        tallest = Math.max(tallest, f[r + 3]!);
        const x = f[r]!, z = f[r + 2]!;
        if (x > HOUSE[0] && x < HOUSE[1] && z > HOUSE[0] && z < HOUSE[1]) inHouse++;
        const meta = u[r + 11]!, kind = meta & 255, head = (meta >>> COVER_META.headShift) & 255, layer1 = meta >>> COVER_META.layerShift;
        held.set(kind, (held.get(kind) ?? 0) + 1);
        const pictures = kind === K.blades && g.pictures ? g.pictures : PICTURES_OF[kind];
        if (pictures ? !pictures.some((p) => PLANT_PICTURES[p].first + 1 === layer1 && PLANT_PICTURES[p].count === head)
          : head !== 0 || layer1 !== (g.name === 'bare rock' || g.name === 'sand' ? 1 : 0)) wrongPicture++;
      }
      const note = `${fail ?? ''}${plants} plants: ${[...held].sort((p, q) => p[0] - q[0]).map(([k, n]) => `${kindName(k)} ${n}`).join(', ')}; tallest ${tallest.toFixed(3)} m`;
      out.push({ name: `ground cover planting, ${g.name}: only its own kinds${g.must.length ? ', all of them' : ', nothing at all'}`, samples: [], ok: fail === null && [...held.keys()].every((k) => g.may.includes(k)) && g.must.every((k) => (held.get(k) ?? 0) > 0) && (g.may.length > 0) === (plants > 0), note });
      out.push({ name: `ground cover planting, ${g.name}: no plant of any kind in the building cell`, samples: [], ok: fail === null && inHouse === 0, note: `${inHouse} in it` });
      out.push({ name: `ground cover planting, ${g.name}: every plant carries its own picture's first layer and variant count, a solid the ground's layer on rock and sand and none elsewhere`, samples: [], ok: fail === null && wrongPicture === 0, note: `${wrongPicture} wrong` });
      if (g.slope !== undefined) {
        // the camera stands 96 m into the block, 30 m up
        let worst = 0, off = 0;
        for (let r = 0; r < f.length; r += 16) {
          if (!(f[r + 3]! > 0)) continue;
          const d = Math.abs(f[r + 1]! - (20 + g.slope * (96 + f[r]!) - 30));
          worst = Math.max(worst, d); if (d > 1e-3) off++;
        }
        out.push({ name: `ground cover planting, ${g.name}: every record stands at the terrain's height at its own place, moved or not`, samples: [], ok: fail === null && plants > 100 && off === 0, note: `${off} of ${plants} off, worst ${worst.toFixed(4)} m` });
      }
      if (g.slope !== undefined) {
        // the control: the move not cut back, height and slope taken at the old cell's edge
        const uncut = capture(g, true, GRASS_DEFAULTS.heightM, (v) => replaced(replaced(v, /\n {4}shove = \(clamp\(fr \+ shove[^\n]*/, ''), /fr \+= shove \/ 24\.0;/, 'fr = clamp(fr + shove / 24.0, 0.0, 1.0);'));
        let off = 0;
        for (let r = 0; r < uncut.f.length; r += 16) if (uncut.f[r + 3]! > 0 && Math.abs(uncut.f[r + 1]! - (20 + g.slope * (96 + uncut.f[r]!) - 30)) > 1e-3) off++;
        out.push({ name: `ground cover planting, ${g.name}: control - with the move not cut back to the cell, records stand off the terrain`, samples: [], ok: uncut.fail === null && off > 10, note: `${uncut.fail ?? ''}${off} off` });
      }
      if (g.name === 'marsh') {
        // the control: the capture's green gate taken out
        const open = capture(g, true, GRASS_DEFAULTS.heightM, (v) => replaced(v, /\n {4}if \(!\([^\n]*\)\) return;/, ''));
        let other = 0;
        for (let r = 0; r < open.f.length; r += 16) if (open.f[r + 3]! > 0 && ((open.u[r + 11]! & 255) !== K.blades || open.u[r + 11]! >>> COVER_META.layerShift !== PLANT_PICTURES.short.first + 1)) other++;
        out.push({ name: 'ground cover planting, marsh: control - with the green gate out of the capture, marsh grows other plants and the case sees them', samples: [], ok: open.fail === null && other > 10, note: `${open.fail ?? ''}${other}` });
      }
      if (g.name === 'road\'s edge on green') {
        const stony = (held.get(K.gravel) ?? 0) + (held.get(K.stone) ?? 0), share = stony / Math.max(plants, 1);
        out.push({ name: 'ground cover planting, road\'s edge on green: gravel and stones take a share of the points, not all', samples: [], ok: share > 0.4 && share < 0.8, note: share.toFixed(3) });
      }
      if (g.name === 'green' || g.name === 'sand') {
        const control = capture(g, false, GRASS_DEFAULTS.heightM);
        let there = 0;
        for (let r = 0; r < control.f.length; r += 16) if (control.f[r + 3]! > 0 && control.f[r]! > HOUSE[0] && control.f[r]! < HOUSE[1] && control.f[r + 2]! > HOUSE[0] && control.f[r + 2]! < HOUSE[1]) there++;
        out.push({ name: `ground cover planting, ${g.name}: control - without the house that square holds plants`, samples: [], ok: there > 20, note: `${there}` });
        const tall = capture(g, true, 3);
        let max = 0;
        for (let r = 0; r < tall.f.length; r += 16) max = Math.max(max, tall.f[r + 3]!);
        out.push({ name: `ground cover planting, ${g.name}: nothing stands taller than 0.8 m, with the height knob at 3 m`, samples: [], ok: max <= 0.8 + 1e-6 && max > (g.name === 'green' ? 0.79 : 0.2), note: max.toFixed(4) });
      }
    }
    scene.dispose();
    return out;
  }

  /**
   * Green blending with ground that gets nothing new. Which ground the land draws at a point of such a cell is the point's own second number against the overlay's opacity (drawnGround), so it is
   * known here for every record: on the other ground only today's tuft, and on the grass the green plants, where the nearest corner is the other type too.
   */
  function blendCases(): LookResult[] {
    const out: LookResult[] = [];
    const scene = coverScene(gl, a, executor, errors);
    const opacity = 1 - 128 / 255, t = (opacity - 0.3) / 0.4, overlay = t * t * (3 - 2 * t);
    for (const [name, type] of BLENDS) {
      const { f, u, fail } = scene.capture({ name: `green and ${name}`, type, road: 'none', may: [], must: [], blend: true }, false, GRASS_DEFAULTS.heightM);
      let onOther = 0, wrong = 0, swaps = 0;
      for (let r = 0; r < f.length; r += 16) {
        if (!(f[r + 3]! > 0)) continue;
        const pick = grassU01(grassHash((u[r + 4]! ^ 0x2f6b1c9d) >>> 0));
        if (Math.abs(pick - overlay) < 1e-3) continue;
        const meta = u[r + 11]!, tuft = (meta & 255) === K.blades && meta >>> COVER_META.layerShift === PLANT_PICTURES.short.first + 1;
        if (pick >= overlay) { onOther++; if (!tuft) wrong++; continue; }
        // the nearest vertex column: even columns are the other type
        const col = Math.round((96 + f[r]!) / 24);
        if (!tuft && col % 2 === 0) swaps++;
      }
      out.push({ name: `ground cover planting, green and ${name}: every plant on ground drawn as ${name} is today's tuft`, samples: [], ok: fail === null && wrong === 0 && onOther > 50, note: `${fail ?? ''}${wrong} wrong of ${onOther}` });
      out.push({ name: `ground cover planting, green and ${name}: control - ground drawn as grass grows the green plants, nearest a ${name} vertex too`, samples: [], ok: fail === null && swaps > 5, note: `${swaps}` });
    }
    scene.dispose();
    return out;
  }

  /**
   * The camera walks over noisy land in steps of 0.13 m, as a running character's lattice centre does. Every plant is known by its own hash: none may move, change its kind, size or picture, or come and
   * go well inside the radius. Nothing the capture decides may turn on the last bits of the camera relative position.
   */
  function walkingCases(): LookResult[] {
    const STEPS = 200, RADIUS = 28, out: LookResult[] = [];
    const scene = coverScene(gl, a, executor, errors, true);
    const grounds: CoverGround[] = [
      { name: 'a road over noisy stones', type: 1, road: 'full', may: [], must: [] },
      { name: 'green blended with patchy dirt', type: 8, road: 'none', may: [], must: [], blend: true },
      { name: 'bare rock with a road\'s edge', type: 13, road: 'edge', may: [], must: [] },
    ];
    /** The control's capture: the cell, the fraction in it and so every decision taken from the camera relative position, as it was before. */
    const fromFrame = (v: string): string => replaced(v, /\n {2}ivec2 cc = clamp\(ivec2\(floor\(at\)\) - u_gW\.xy[^\n]*\n {2}vec2 fr = [^\n]*\n {2}vec2 sf = fract\(at\);\n/, '\n  ivec2 cc = ivec2(cf);\n  vec2 fr = cf - vec2(cc);\n  vec2 sf = fr;\n');
    const walk = (g: CoverGround, mutate?: (vertex: string) => string): { fail: string | null; moved: number; changed: number; flickered: number; plants: number; most: number; worst: number } => {
      const p = scene.prepare(g, false, GRASS_DEFAULTS.heightM, RADIUS, mutate);
      const known = new Map<number, { x: number; y: number; z: number; meta: number; size: number; tall: number }>();
      const moved = new Set<number>(), changed = new Set<number>(), flickered = new Set<number>();
      let worst = 0, most = 0;
      for (let step = 0; step < STEPS && p.fail === null; step++) {
        const eye = [scene.eye[0]! + step * 0.092, scene.eye[1]!, scene.eye[2]! + step * 0.092];
        const { f, u } = p.shoot(eye);
        const seen = new Set<number>();
        for (let r = 0; r < f.length; r += 16) {
          if (!(f[r + 3]! > 0)) continue;
          const id = u[r + 4]!, now = { x: eye[0]! + f[r]!, y: eye[1]! + f[r + 1]!, z: eye[2]! + f[r + 2]!, meta: u[r + 11]!, size: u[r + 7]!, tall: f[r + 15]! > 0.999 ? f[r + 3]! : 0 };
          seen.add(id);
          const was = known.get(id);
          if (!was) {
            known.set(id, now);
            if (step > 0 && Math.hypot(f[r]!, f[r + 2]!) < RADIUS * 0.6) flickered.add(id);
            continue;
          }
          const far = Math.hypot(now.x - was.x, now.y - was.y, now.z - was.z);
          worst = Math.max(worst, far);
          if (far > 0.01) moved.add(id);
          if (now.meta !== was.meta || now.size !== was.size || (now.tall > 0 && was.tall > 0 && Math.abs(now.tall - was.tall) > 1e-3)) changed.add(id);
        }
        for (const [id, k] of known) if (!seen.has(id) && Math.hypot(k.x - eye[0]!, k.z - eye[2]!) < RADIUS * 0.6) flickered.add(id);
        most = Math.max(most, seen.size);
      }
      p.dispose();
      return { fail: p.fail, moved: moved.size, changed: changed.size, flickered: flickered.size, plants: known.size, most, worst };
    };
    for (const g of grounds) {
      const note = (w: ReturnType<typeof walk>): string => `${w.fail ?? ''}${w.moved} moved, ${w.changed} changed, ${w.flickered} came or went, of ${w.plants} plants (${w.most} at once); worst move ${w.worst.toExponential(1)} m`;
      const now = walk(g), before = walk(g, fromFrame);
      out.push({ name: `ground cover walking, ${g.name}: no plant moves more than 1 cm, changes, or comes and goes`, samples: [], ok: now.fail === null && now.most > 500 && now.moved === 0 && now.changed === 0 && now.flickered === 0, note: note(now) });
      out.push({ name: `ground cover walking, ${g.name}: control - deciding from the camera relative position, some plants do`, samples: [], ok: before.fail === null && before.moved + before.changed + before.flickered > 0, note: note(before) });
    }
    scene.dispose();
    return out;
  }

  /** Cards on a slope: the bottom corners lie along the ground, today's tuft keeps its flat base as the card program draws it; gravel and stones lie on the ground already. */
  function slopeFollowCases(): LookResult[] {
    const rig = new CoverRig(gl as WebGL2RenderingContext, a, executor);
    if (rig.fail !== null) return [{ name: 'ground cover slope: the programs link', samples: [], ok: false, note: rig.fail }];
    const slope = [0.36, -0.2] as const, root = [3, -1.5, -4] as const, sink = GRASS_ROOT_SINK;
    const out: LookResult[] = [];
    for (const s of COVER_SPECIMENS) {
      const pos = rig.corners(coverRecords(s, [root], slope));
      /** Vertex `i`'s height over the ground plane through the root. */
      const over = (i: number): number => pos[i * 3 + 1]! / (s.name === 'gravel' ? 0.994 : 1) - root[1] - slope[0] * (pos[i * 3]! / (s.name === 'gravel' ? 0.994 : 1) - root[0]) - slope[1] * (pos[i * 3 + 2]! / (s.name === 'gravel' ? 0.994 : 1) - root[2]);
      const wide = Math.hypot(pos[3]! - pos[0]!, pos[5]! - pos[2]!);
      let ok: boolean, note: string;
      if (s.picture === null || s.name === 'gravel') {
        const want = s.name === 'gravel' ? 0.015 : -0.05;
        ok = Math.abs(over(0) - want) < 2e-3; note = `vertex 0 is ${over(0).toFixed(4)} m over the ground, want ${want}`;
      } else if (s.name === 'tuft') {
        const drop = [0, 6, 12].map((i) => Math.abs(pos[(i + 1) * 3 + 1]! - pos[i * 3 + 1]!));
        ok = wide > 0.1 && Math.max(...drop) < 1e-4; note = `the base corners differ by ${Math.max(...drop).toFixed(4)} m`;
      } else {
        const off = [0, 1, 6, 7, 12, 13].map((i) => Math.abs(over(i) + sink));
        ok = wide > 0.1 && Math.max(...off) < 2e-3; note = `the base corners are up to ${Math.max(...off).toFixed(4)} m off the ground`;
      }
      out.push({ name: `ground cover slope, ${s.name}: ${s.name === 'tuft' ? 'today\'s flat base' : 'it stands on the slope'}`, samples: [], ok, note });
    }
    rig.dispose();
    err('ground cover slope');
    return out;
  }

  /** The drift noise on the GPU, across cell 1024 (noise coordinate 0, negative to the west) and at the approved spot, against the same noise from the hash's CPU twin. */
  function driftCases(): LookResult[] {
    const N = 192, period = 17, off = [3.1, 8.7] as const;
    const set = new ProgramSet(gl, a.caps, [{
      name: 'grass',
      vertex: `${GLSL_VERSION}${GLSL_PRECISION}void main() { gl_Position = vec4(gl_VertexID == 1 ? 3.0 : -1.0, gl_VertexID == 2 ? 3.0 : -1.0, 0.0, 1.0); }\n`,
      fragment: `${GLSL_VERSION}${GLSL_PRECISION}uniform vec4 u_at;\n${GLSL_GRASS_HASH}${GLSL_STYLE_HELPERS}${GLSL_COVER_NOISE_AT}${GLSL_COVER_DRIFT}out vec4 o;
void main() {
  float v = coverDrift(coverNoiseAt(u_at.xy, vec2(u_at.z + (gl_FragCoord.x - 0.5) * 0.5, u_at.w)), ${f(period)}, vec2(${f(off[0])}, ${f(off[1])}));
  float k = floor(v * 65535.0 + 0.5);
  o = vec4(floor(k / 256.0) / 255.0, mod(k, 256.0) / 255.0, 0.0, 1.0);
}
`,
    }]);
    const fail = set.finish();
    if (fail !== null) { set.dispose(); return [{ name: 'ground cover drift: the probe links', samples: [], ok: false, note: fail }]; }
    const program = set.programs.get('grass')!;
    canvas.width = N; canvas.height = 1;
    const vao = gl.createVertexArray()!;
    const read = (at: readonly number[]): number[] => {
      a.invalidateGlState();
      gl.useProgram(program.handle); gl.uniform4f(gl.getUniformLocation(program.handle, 'u_at'), at[0]!, at[1]!, at[2]!, at[3]!);
      gl.bindFramebuffer(gl.FRAMEBUFFER, null); gl.viewport(0, 0, N, 1); gl.disable(gl.SCISSOR_TEST); gl.disable(gl.DEPTH_TEST); gl.disable(gl.BLEND); gl.disable(gl.CULL_FACE); gl.colorMask(true, true, true, true);
      gl.bindVertexArray(vao); gl.drawArrays(gl.TRIANGLES, 0, 3); gl.bindVertexArray(null);
      const px = new Uint8Array(N * 4);
      gl.readPixels(0, 0, N, 1, gl.RGBA, gl.UNSIGNED_BYTE, px);
      a.invalidateGlState();
      return Array.from({ length: N }, (_, i) => (px[i * 4]! * 256 + px[i * 4 + 1]!) / 65535);
    };
    const noise = (x: number, y: number): number => {
      const ix = Math.floor(x), iy = Math.floor(y), ux = (x - ix) ** 2 * (3 - 2 * (x - ix)), uy = (y - iy) ** 2 * (3 - 2 * (y - iy));
      const n = (i: number, j: number): number => grassU01(grassHash2(ix + i, iy + j));
      return (n(0, 0) * (1 - ux) + n(1, 0) * ux) * (1 - uy) + (n(0, 1) * (1 - ux) + n(1, 1) * ux) * uy;
    };
    const drift = (x: number, y: number): number => 0.65 * noise((0.8 * x + 0.6 * y) / period + off[0], (-0.6 * x + 0.8 * y) / period + off[1])
      + 0.35 * noise((0.28 * x - 0.96 * y) / (period * 0.41) + off[1], (0.96 * x + 0.28 * y) / (period * 0.41) + off[0]);
    const out: LookResult[] = [];
    // [window origin cell, metres into the window, where the noise is read]: 96 m across cell 1024 in x and in y below it; and cell 1328, 1432, where the approved formula read (304, 408) cells
    for (const [name, at, from] of [
      ['across cell 1024', [1022, 1500, 0, 3], [-48, 11427]],
      ['south west of cell 1024 in both', [1022, 990, 0, 3], [-48, -813]],
      ['at cell 1328, 1432 (the approved formula)', [1328, 1432, 0, 3], [304 * 24, 408 * 24 + 3]],
    ] as const) {
      const got = read(at);
      let worst = 0, jump = 0;
      got.forEach((v, i) => { worst = Math.max(worst, Math.abs(v - drift(from[0] + i * 0.5, from[1]))); if (i > 0) jump = Math.max(jump, Math.abs(v - got[i - 1]!)); });
      const spread = Math.max(...got) - Math.min(...got);
      out.push({ name: `ground cover drift ${name}: the noise of that place, with no step`, samples: [], ok: worst < 2e-3 && jump < 0.1 && spread > 0.1, note: `worst ${worst.toExponential(1)}, largest step ${jump.toFixed(3)} in half a metre, range ${spread.toFixed(3)}` });
    }
    gl.deleteVertexArray(vao); set.dispose();
    canvas.width = 64; canvas.height = 64;
    err('ground cover drift');
    return out;
  }

  /** Each kind alone against the same records with 16 samples a pixel from the sharpest mip. */
  function drawCases(): LookResult[] {
    const SIZE = 256, SUPER = 4, C45 = Math.SQRT1_2, KZ = 1 / 40;
    canvas.width = 64; canvas.height = 64;
    const rig = new CoverRig(gl as WebGL2RenderingContext, a, executor, (fragment) => {
      const ref = fragment.replace(GLSL_COVER_LOOKUP, '  vec4 pic = textureLod(u_plants, vec3(v_uv, v_layer), 0.0);\n  if (pic.a < 0.5) discard;\n  float a = 1.0, lift = 1.0;\n').replace(GLSL_CARD_RESOLVE, '');
      if (ref === fragment) throw new Error('the reference fragment did not change');
      return ref;
    });
    if (rig.fail !== null) return [{ name: 'ground cover draw per kind: the programs link', samples: [], ok: false, note: rig.fail }];
    const target = (side: number, samples: number): { fb: WebGLFramebuffer; done: () => void } => {
      const fb = gl.createFramebuffer()!, rbs: WebGLRenderbuffer[] = [];
      gl.bindFramebuffer(gl.FRAMEBUFFER, fb);
      for (const [format, at] of [[gl.RGBA8, gl.COLOR_ATTACHMENT0], [gl.DEPTH_COMPONENT24, gl.DEPTH_ATTACHMENT]] as const) {
        const rb = gl.createRenderbuffer()!; rbs.push(rb); gl.bindRenderbuffer(gl.RENDERBUFFER, rb);
        if (samples > 0) gl.renderbufferStorageMultisample(gl.RENDERBUFFER, samples, format, side, side); else gl.renderbufferStorage(gl.RENDERBUFFER, format, side, side);
        gl.framebufferRenderbuffer(gl.FRAMEBUFFER, at, gl.RENDERBUFFER, rb);
      }
      return { fb, done: () => { gl.deleteFramebuffer(fb); for (const rb of rbs) gl.deleteRenderbuffer(rb); } };
    };
    const big = target(SIZE * SUPER, 0), one = target(SIZE, 0), multi = target(SIZE, 4), resolved = target(SIZE, 0);

    /** Coverage (a covered sample takes the draw's colour, the rest the clear colour: black, then white) and the light of the covered part, in pixels of the SIZE canvas. */
    const measure = (records: ArrayBuffer, halfM: number, mode: EdgeMode, reference: boolean): { area: number; light: number } => {
      const side = reference ? SIZE * SUPER : SIZE;
      const view = [1 / halfM, 0, 0, 0, 0, C45 / halfM, -KZ * C45, 0, 0, C45 / halfM, KZ * C45, 0, 0, 0, 0, 1];
      const px = [new Uint8Array(side * side * 4), new Uint8Array(side * side * 4)];
      for (const [bg, into] of [[0, px[0]!], [1, px[1]!]] as const) {
        const fb = reference ? big.fb : mode === 'a2c' ? multi.fb : one.fb;
        gl.bindFramebuffer(gl.FRAMEBUFFER, fb); gl.viewport(0, 0, side, side); gl.disable(gl.SCISSOR_TEST); gl.colorMask(true, true, true, true);
        gl.depthMask(true); gl.clearColor(bg, bg, bg, 1); gl.clearDepth(1); gl.clear(gl.COLOR_BUFFER_BIT | gl.DEPTH_BUFFER_BIT);
        a.invalidateGlState();
        a.ubos!.update({ ...frameBase, view } as never, [0, 0, 0], 1, [0, 0, 0]);
        rig.draw(records, mode, reference);
        if (!reference && mode === 'a2c') {
          gl.bindFramebuffer(gl.READ_FRAMEBUFFER, multi.fb); gl.bindFramebuffer(gl.DRAW_FRAMEBUFFER, resolved.fb);
          gl.blitFramebuffer(0, 0, SIZE, SIZE, 0, 0, SIZE, SIZE, gl.COLOR_BUFFER_BIT, gl.NEAREST);
          gl.bindFramebuffer(gl.FRAMEBUFFER, resolved.fb);
        }
        gl.readPixels(0, 0, side, side, gl.RGBA, gl.UNSIGNED_BYTE, into);
      }
      let area = 0, light = 0;
      for (let i = 0; i < side * side * 4; i += 4) {
        const black = (px[0]![i]! + px[0]![i + 1]! + px[0]![i + 2]!) / 3, white = (px[1]![i]! + px[1]![i + 1]! + px[1]![i + 2]!) / 3;
        area += 1 - (white - black) / 255;
        light += black;
      }
      const per = reference ? SUPER * SUPER : 1;
      return { area: area / per, light: light / per };
    };

    const out: LookResult[] = [];
    for (const s of COVER_SPECIMENS.filter((k) => k.picture !== null)) {
      for (const ppm of [161, 51, 13, 6] as const) {
        const halfM = SIZE / 2 / ppm, step = Math.max(s.w * 1.15, 0.6);
        const records = coverRecords(s, coverSpots(Math.max(2, Math.floor((2 * halfM) / step)), step));
        const truth = measure(records, halfM, 'dither', true);
        for (const mode of ['a2c', 'dither'] as const) {
          const got = measure(records, halfM, mode, false);
          const area = got.area / Math.max(truth.area, 1), bright = (got.light / Math.max(got.area, 1)) / (truth.light / Math.max(truth.area, 1));
          const lo = AREA_FLOOR[s.name] ?? 0.7, hi = AREA_CEIL[s.name]!;
          out.push({
            name: `ground cover ${s.name} at ${ppm} px/m, ${mode}: covers ${lo} to ${hi} of the area of the many-sample reference, at ${BRIGHT[0]} to ${BRIGHT[1]} of its brightness`,
            samples: [], ok: truth.area > 50 && area >= lo && area <= hi && bright >= BRIGHT[0] && bright <= BRIGHT[1],
            note: `area ${area.toFixed(3)} (reference ${truth.area.toFixed(0)} px), brightness ${bright.toFixed(3)}`,
          });
        }
      }
    }
    big.done(); one.done(); multi.done(); resolved.done();
    rig.dispose();
    err('ground cover draw per kind');
    return out;
  }
}

/**
 * Lowest and highest covered area as a share of the reference's, and the same for the brightness. The floor is what matters: no picture may thin out or vanish at a distance. Above 1 is the pictures'
 * own floor on the width of a thin shape at the coarse mips (the cards never draw a blade thinner than a pixel), largest for blades far away; the ceilings are measured values with a little room.
 */
/** With the small-card corrections of a blade put on them, the sparse pictures fall under their floor (gravel 0.33 at 6 px/m, a twig 0.55, dry brush 0.72). */
const AREA_FLOOR: Readonly<Record<string, number>> = { gravel: 0.8, brush: 0.78, twig: 0.7, flower: 0.9 };
const AREA_CEIL: Readonly<Record<string, number>> = { tuft: 3.7, seed: 3, dry: 4.8, flower: 3.3, clover: 4.6, cloverHead: 3.8, broad: 1.6, fern: 1.6, twig: 2.3, brush: 2.2, gravel: 2.3 };
const BRIGHT = [0.6, 1.55] as const;
