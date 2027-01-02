/**
 * Browser half of tools/acgl2-gl-smoke.ts: runs the real @ac/acgl2 core on a real WebGL2 context (SwiftShader in headless
 * Chrome) and reports pixels. Bundled to one IIFE by esbuild; writes JSON into <pre id="glsl-check-result">.
 *
 * It exists because the vitest suite drives a FAKE context: this is the check that the self-check, the UBO and data-texture
 * reads, the texture array, the arena and the draw modes do what the fake says they do. Scenarios, in order:
 *   - opaque addressing, lighting, RETAIL's per-vertex linear fog (sampled at a quarter of the range, where smoothstep differs),
 *     screen-space fog interpolation across a triangle of varying depth, gamma-space mips, linear output
 *   - clip and alpha passes, the land program (two blocks, ambient scale fixed at 1), punch then a redraw of a nearer surface
 *   - the `cell` program: a triangle with a different baked colour per vertex under ambient and one dynamic point light, read back and compared with the
 *     JS mirror (shaders/cellLightMirror.ts, pinned to retail's equation by tests/verify-acgl2-cell-light.ts); a static light and an out-of-range light
 *     in the sets, and set -1, must add nothing, a part luminosity override must lift the colour, and a control proves the light changes pixels
 *   - state three.js leaves behind (frontFace CW, alpha-to-coverage, depthFunc NEVER, stencil, FLIP_Y / PREMULTIPLY pixel store)
 *   - coalesce and multidraw leave frames byte-identical (mesh, land, punch)
 *   - growth on a real driver: arena vertex/index buffers, a texture-array bucket and both data textures grown past their start
 */
import {
  Acgl2, BatchTable, Particles, SkyPass, particleHostOf, skyProbeProjection, SKY_PROBE_FAR, SKY_PROBE_NEAR, PIPE_CELL, PIPE_CELL_CLIP, PIPE_LAND, PIPE_MESH_ALPHA, PIPE_MESH_ALPHA_ADD, PIPE_MESH_CLIP, PIPE_MESH_OPAQUE, PIPE_PUNCH, PIPE_PUNCH_MARK, PIPE_SHADOW, runSelfCheck,
  packVertexColor, Viewport, creatureEntryInto, type ExecOptions, type ModelLib, type ObjectRec, type SurfaceRecord, type ViewportHost,
} from '../../packages/acgl2/src/index.js';
import type { ParticleEmitterInfo } from '../../packages/dat-parser/src/file-types/ParticleEmitterInfo.js';
import { ParticleEmitterSim } from '../../packages/world-geom/src/index.js';
import { gradientSphere } from '../../packages/world-geom/src/records/skyGradient.js';
import { retailDetailColor, type V4 } from '../../packages/acgl2/src/shaders/detailMirror.js';
import { cellDelayedObjectLight, cellShade, cellVertexLight, type MirrorLight, type Rgb } from '../../packages/acgl2/src/shaders/cellLightMirror.js';
import { CellBakeCache, StaticLightPool } from '../../packages/acgl2/src/world/CellBake.js';
import { ProgramSet } from '../../packages/acgl2/src/gl/ProgramSet.js';
import { particleRecordCases } from './acgl2-smoke-particle-records.js';
import { coverCaptureCases } from './acgl2-smoke-cover.js';
import { landOverlayUvJs } from '../../packages/acgl2/src/shaders/grassGround.js';
import { GrassField } from '../../packages/acgl2/src/grass/GrassField.js';
import { GrassPass } from '../../packages/acgl2/src/grass/GrassPass.js';
import { coverMixedSource, coverRuleSource } from '../../packages/acgl2/src/shaders/coverPlants.js';
import { GRASS_DEFAULTS, GRASS_DEFAULT_STYLE, grassInputForStyle, grassProgramsNeeded, grassStyleDef, type GrassBlockTerrain, type GrassTerrainSource, type GrassStyleProgram } from '../../packages/acgl2/src/grass/contract.js';
import { grassProgramSources, type ProgramSource } from '../../packages/acgl2/src/shaders/index.js';
import { preGlowGrass } from '../../tests/_harness/preGlowGrass.js';
import { buildTerrainGeometry, remapLayers } from '../../packages/acgl2/src/world/Terrain.js';
import { CELL_TEXELS_PER_ROW } from '../../packages/acgl2/src/world/Terrain.js';
import { retailBlockLod } from '../../packages/world-geom/src/LandblockMesh.js';
import { threeEnvcellTerm, toThreeLight, type V3 } from '../../tests/_harness/acgl2CellBakeMirror.js';
import { copyRenderTargetToImageData } from '../../packages/renderer/src/ui/CreatureViewCamera.js';
import { GLSL_SHADOW_SOFT, GRASS_CARD_SHADOW_PAD_M } from '../../packages/acgl2/src/shaders/shadow.js';

interface Sample { name: string; x: number; y: number; got: number[]; want: number[]; ok: boolean }
interface ScenarioResult { name: string; samples: Sample[]; ok: boolean; note?: string }

const W = 64;
const H = 64;
const TOL = 3;

const ident = (): number[] => [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1];
const translate = (x: number, y: number, z: number): number[] => { const m = ident(); m[12] = x; m[13] = y; m[14] = z; return m; };

function px(buf: Uint8Array, x: number, y: number): number[] {
  const i = (y * W + x) * 4;
  return [buf[i], buf[i + 1], buf[i + 2]];
}

/** NDC (x, y) to the pixel that contains it. */
const toPix = (nx: number, ny: number): [number, number] => [Math.min(W - 1, Math.floor((nx + 1) / 2 * W)), Math.min(H - 1, Math.floor((ny + 1) / 2 * H))];

/** Ground cover draws its plant pictures a few a `stage` and nothing until all are there: stage it until it has something to draw. Other looks: nothing to do. */
function prime(a: Acgl2, pass: GrassPass, input: ReturnType<typeof grassInputForStyle>, cam: ArrayLike<number>, src: GrassTerrainSource): void {
  if (input.style !== GRASS_DEFAULT_STYLE) return;
  a.invalidateGlState(); // the scenarios bind with raw GL between draws: as a host does before a frame
  for (let i = 0; i < 64; i++) if (pass.stage(input, cam, src) > 0) return;
}
/** The ground-cover capture with the rock and sand looks switched off. */
function grassOnly<T extends { vertex: string }>(p: T): T {
  const off = { rock: false, sand: false };
  let vertex = p.vertex;
  for (const [on, without_] of [[coverRuleSource(), coverRuleSource(off)], [coverMixedSource(), coverMixedSource(off)]] as const) {
    if (!vertex.includes(on)) throw new Error('grassOnly: the capture does not hold that text');
    vertex = vertex.replace(on, without_);
  }
  return { ...p, vertex };
}
const CAPTURE_GLOW_LINE = '  light += grassGlow(vec3(relCam.x, gy - u_g[1].z, relCam.y), nrm);\n';
/** `text` without `piece`, which it must hold exactly once. */
function without(text: string, piece: string): string {
  const parts = text.split(piece);
  if (parts.length !== 2) throw new Error(`without: ${parts.length - 1} x ${JSON.stringify(piece)}, not exactly one`);
  return parts.join('');
}
function near(a: number[], b: number[]): boolean { return a.every((v, i) => Math.abs(v - b[i]) <= TOL); }

function context(): WebGL2RenderingContext | null {
  const canvas = document.createElement('canvas');
  canvas.width = W; canvas.height = H;
  return canvas.getContext('webgl2', { antialias: false, depth: true, stencil: true, preserveDrawingBuffer: true }) as WebGL2RenderingContext | null;
}

const eq = (x: Uint8Array, y: Uint8Array): boolean => x.length === y.length && x.every((v, i) => v === y[i]);
const solid = (r: number, g: number, b: number, al: number, n = 4): Uint8Array => { const u = new Uint8Array(n * n * 4); for (let i = 0; i < n * n; i++) u.set([r, g, b, al], i * 4); return u; };
const tri = (z: number, uvScale = 1): { positions: Float32Array; normals: Float32Array; uvs: Float32Array; indices: Uint16Array; surfaceIndices: number[] } => ({
  positions: new Float32Array([-0.2, -0.2, z, 0.2, -0.2, z, 0, 0.2, z]), normals: new Float32Array([0, 0, 1, 0, 0, 1, 0, 0, 1]),
  uvs: new Float32Array([0, 0, uvScale, 0, uvScale / 2, uvScale]), indices: new Uint16Array([0, 1, 2]), surfaceIndices: [1],
});

const FRAME_DEFAULTS = { view: ident(), proj: ident(), sunDir: [0, 0, 1], sunColor: [0, 0, 0], ambient: [1, 1, 1], objectAmbientScale: 1, fog: null, outputSrgb: true, time: 0 };

/** Everything but pixels about one Acgl2 on one context, with a draw helper that reads the frame back. */
function env(gl: WebGL2RenderingContext, errors: string[], init: Partial<ConstructorParameters<typeof Acgl2>[0]> = {}) {
  const err = (label: string): void => { const e = gl.getError(); if (e !== 0) errors.push(`${label}: 0x${e.toString(16)}`); };
  const a = new Acgl2({ gl, ...init });
  err('construct');
  return {
    a, err,
    frame(over: Record<string, unknown>, origins: number[], camera: number[]): void {
      // The host's contract: forget the shadow after anything else touched the context. `update` uploads the block texture through the cache's
      // texture-unit shadow, and this smoke's raw GL calls between frames move the active unit.
      a.invalidateGlState();
      a.ubos!.update({ ...FRAME_DEFAULTS, ...over } as never, origins, origins.length / 3, camera);
    },
    /** rows: [pipeline, bucket, part, slot, firstIndex, count]. `pre` runs after the raw clear, before the host's invalidate. */
    draw(rows: number[][], pre?: () => void): Uint8Array {
      gl.bindFramebuffer(gl.FRAMEBUFFER, null);
      gl.viewport(0, 0, W, H);
      gl.clearColor(0, 0, 0, 1);
      gl.clearDepth(1);
      gl.depthMask(true);
      gl.clear(gl.COLOR_BUFFER_BIT | gl.DEPTH_BUFFER_BIT | gl.STENCIL_BUFFER_BIT);
      pre?.();
      a.invalidateGlState(); // the host's contract: forget our shadow after anything else touched the context
      a.cache.resetFrame();
      const list = new Int32Array(rows.length * 6);
      rows.forEach((r, i) => list.set(r, i * 6));
      a.drawList(list, rows.length);
      err(`drawList x${rows.length}`);
      const buf = new Uint8Array(W * H * 4);
      gl.readPixels(0, 0, W, H, gl.RGBA, gl.UNSIGNED_BYTE, buf);
      return buf;
    },
  };
}

/**
 * A creature viewport on an instance built with `family: 'viewport'` against one built with the whole family: an opaque model, an alpha one and a particle emitter on the
 * opaque one, in a lit viewport over a transparent clear. Each family gets a context of its own; the two pictures must be equal byte for byte, and not be empty.
 */
function viewportFamilyCases(errors: string[]): ScenarioResult[] {
  const HWID = 0x01000777;
  const picture = (family: 'world' | 'viewport'): { buf: Uint8Array; programs: string } | null => {
    const gl = context();
    if (!gl) return null;
    const g = env(gl, errors, { dynamicParts: 64, family });
    const a = g.a;
    a.finishPrograms();
    a.attachDats({ portal: { getFileData: () => null, hasFile: () => false }, cell: { getFileData: () => null }, region: { terrainInfo: { landSurfaces: { texMerge: null } }, skyInfo: null } } as never);
    const img = a.textures!.acquire('vf', { width: 4, height: 4 }, solid(200, 40, 40, 255))!;
    a.surfaces!.set(0, { bucket: img.bucket, layer: img.layer, alphaRef: 0, luminosity: 0, translucency: 0, uvScrollU: 0, uvScrollV: 0, flags: 0 });
    const imgA = a.textures!.acquire('vf-alpha', { width: 4, height: 4 }, solid(40, 200, 40, 128))!;
    a.surfaces!.set(7, { bucket: imgA.bucket, layer: imgA.layer, alphaRef: 0, luminosity: 0, translucency: 0, uvScrollU: 0, uvScrollV: 0, flags: 0 });
    const geo = { positions: new Float32Array([-1, -1, 0, 1, -1, 0, 0, 1, 0]), normals: new Float32Array([0, 0, -1, 0, 0, -1, 0, 0, -1]), uvs: new Float32Array([0, 0, 1, 0, 0.5, 1]), indices: new Uint16Array([0, 1, 2]), surfaceIndices: [0] };
    const b = a.arena!.add(geo, () => ({ slot: 0, list: 'opaque' })).batches[0];
    const bA = a.arena!.add(geo, () => ({ slot: 7, list: 'alpha' })).batches[0];
    const batches = new BatchTable();
    batches.push(PIPE_MESH_OPAQUE, img.bucket, 0, b.firstIndex, b.count);
    batches.push(PIPE_MESH_ALPHA, imgA.bucket, 7, bA.firstIndex, bA.count);
    const meshes = [0, 1].map((i) => ({ batchStart: i, batchEnd: i + 1, ordered: false, cx: 0, cy: 0, cz: 0, radius: 2, triangles: 1 }));
    const chains = [0, 1].map((i) => ({ gfxId: 0x01000001 + i, degrades: null, levelMesh: Int32Array.from([i]), sortX: 0, sortY: 0, sortZ: 0, boundsMesh: i, key: i, refs: 1, dead: false }));
    a.world!.store = { batches, meshes, chains } as never;
    const record = (objId: number, chain: number): ObjectRec => ({ objId, parts: [{ gfxId: objId, chain, local: Float64Array.from(ident()), index: 0, scale: null }], key: chain + 1, refs: 0 });
    const recs = new Map<number, ObjectRec>([[0x01000001, record(0x01000001, 0)], [0x01000002, record(0x01000002, 1)], [HWID, { objId: HWID, parts: [{ gfxId: HWID, chain: 0, local: Float64Array.from(ident()), index: 0, scale: null }], key: 3, refs: 0 }]]);
    const lib = { batches, meshes, chains, setupOf: () => null, objectFor: (id: number) => recs.get(id) ?? null, objectForParts: () => null, retainObject() { /* none */ }, releaseObject() { /* none */ } } as unknown as ModelLib;
    const vref: { v: Viewport | null } = { v: null };
    const particles = new Particles({ ...particleHostOf(a, lib), scopeFor: (hh: number) => (vref.v !== null && vref.v.owns(hh) ? vref.v.particleLayer() : null) }, { getFileData: () => null });
    Object.assign(a, { lib, particles }); // the hand-made models in place of dat ones; the viewport set reads both through the core
    const vp = a.viewports!.create({ rect: { x: 0, y: 0, width: W, height: H }, cullNone: true, clearColor: [0, 0, 0, 0] });
    vref.v = vp;
    vp.setCamera([0, -3, 0], 0);
    vp.setLight([0, 1, 0], 0.5);
    const owner = vp.objects.create({ setupId: 0x01000001, objScale: 1.4 });
    vp.objects.setPose(owner, creatureEntryInto(new Float64Array(16), [0, 0, 0], 0));
    const held = vp.objects.create({ setupId: 0x01000002, objScale: 0.9 });
    vp.objects.setPose(held, creatureEntryInto(new Float64Array(16), [0.4, -0.2, 0.2], 0));
    particles.start({
      emitterType: 1, particleType: 1, birthrate: 100, maxParticles: 1, initialParticles: 1, totalParticles: 0, totalSeconds: 0, lifespan: 100, lifespanRand: 0,
      offsetDir: { x: 0, y: 0, z: 0 }, minOffset: 0, maxOffset: 0, a: { x: 0, y: 0, z: 0 }, minA: 0, maxA: 0, b: { x: 0, y: 0, z: 0 }, minB: 0, maxB: 0, c: { x: 0, y: 0, z: 0 }, minC: 0, maxC: 0,
      startScale: 0.2, finalScale: 0.2, scaleRand: 0, startTrans: 0, finalTrans: 0, transRand: 0, isParentLocal: 0, hwGfxObjId: HWID, gfxObjId: 0,
    } as unknown as ParticleEmitterInfo, owner, -1, { x: -0.5, y: -0.3, z: 0.4 }, { inLandCell: false });
    particles.update(0.016);
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    a.invalidateGlState();
    a.cache.resetFrame();
    vp.render({ framebuffer: null }, 0);
    g.err(`viewport family ${family} render`);
    const buf = new Uint8Array(W * H * 4);
    gl.readPixels(0, 0, W, H, gl.RGBA, gl.UNSIGNED_BYTE, buf);
    const programs = [...a.programs!.programs.keys()].sort().join(',');
    const instances = vp.particlesIfAny?.stats.instances ?? 0;
    vp.dispose();
    a.dispose();
    return { buf, programs: `${programs}; particle instances ${instances}` };
  };
  const full = picture('world'), small = picture('viewport');
  if (!full || !small) return [{ name: 'viewport family: a WebGL2 context', samples: [], ok: false }];
  let differ = 0, covered = 0, largest = 0;
  for (let i = 0; i < full.buf.length; i += 4) {
    if (full.buf[i + 3] !== 0) covered++;
    let d = 0;
    for (let k = 0; k < 4; k++) d = Math.max(d, Math.abs(full.buf[i + k] - small.buf[i + k]));
    if (d !== 0) differ++;
    largest = Math.max(largest, d);
  }
  const at = (b: Uint8Array): string => [[32, 24], [20, 20]].map(([x, y]) => Array.from(b.slice((y * W + x) * 4, (y * W + x) * 4 + 4)).join('.')).join(' '); // for the note of a failure
  return [{ name: 'viewport family: a viewport-only instance draws the same picture as the whole family (opaque, alpha, particle)', samples: [], ok: differ === 0 && covered > 200, note: `${differ} pixels differ (largest channel difference ${largest}), ${covered} covered; full ${at(full.buf)}, viewport ${at(small.buf)}; viewport: ${small.programs}; full: ${full.programs}` }];
}

/**
 * `shSoft` and `shPlane` (shaders/shadow.ts) over a 64 x 64 synthetic map, rendered at 48 x 48 so the sample positions take many fractions of a texel.
 * A sloped receiver compared with itself (bias just over one texel's rise, which the four texels of one linear fetch can differ by) must read fully lit: a tap placed half a texel off, or a plane with a flipped or transposed term, shadows it.
 * A step edge on a flat receiver must read the tent's own cumulative share at every pixel.
 */
function softShadowCases(): ScenarioResult[] {
  const gl = context();
  if (!gl) return [{ name: 'soft shadow: a WebGL2 context', samples: [], ok: false }];
  const N = 64, OUT = 48;
  gl.canvas.width = OUT; gl.canvas.height = OUT;
  const prog = gl.createProgram()!;
  const stage = (type: number, src: string): void => { const s = gl.createShader(type)!; gl.shaderSource(s, src); gl.compileShader(s); gl.attachShader(prog, s); };
  stage(gl.VERTEX_SHADER, '#version 300 es\nout vec2 v_uv; void main() { vec2 p = vec2((gl_VertexID << 1) & 2, gl_VertexID & 2); v_uv = p; gl_Position = vec4(p * 2.0 - 1.0, 0.0, 1.0); }');
  stage(gl.FRAGMENT_SHADER, `#version 300 es
precision highp float;
precision highp int;
precision highp sampler2DShadow;
uniform sampler2DShadow u_shMap;
uniform vec4 u_q; // z0, depth per texel along x and y, bias
${GLSL_SHADOW_SOFT}in vec2 v_uv;
out vec4 o_color;
void main() {
  vec3 sh = vec3(v_uv, u_q.x + u_q.y * (v_uv.x * 64.0 - 0.5) + u_q.z * (v_uv.y * 64.0 - 0.5));
  vec3 dx = dFdx(sh);
  vec3 dy = dFdy(sh);
  vec3 c = sh;
  c.z -= u_q.w;
  o_color = vec4(shSoft(c, shPlane(dx, dy)), 0.0, 0.0, 1.0);
}`);
  gl.linkProgram(prog);
  if (!gl.getProgramParameter(prog, gl.LINK_STATUS)) return [{ name: 'soft shadow: the probe program links', samples: [], ok: false, note: String(gl.getProgramInfoLog(prog)) }];
  gl.useProgram(prog);
  const tex = gl.createTexture();
  gl.bindTexture(gl.TEXTURE_2D, tex);
  for (const [k, v] of [[gl.TEXTURE_MIN_FILTER, gl.LINEAR], [gl.TEXTURE_MAG_FILTER, gl.LINEAR], [gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE], [gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE], [gl.TEXTURE_COMPARE_MODE, gl.COMPARE_REF_TO_TEXTURE], [gl.TEXTURE_COMPARE_FUNC, gl.LEQUAL]] as const) gl.texParameteri(gl.TEXTURE_2D, k, v);
  const draw = (depth: (i: number, j: number) => number, q: [number, number, number, number], h: number): Uint8Array => {
    const d = new Float32Array(N * N);
    for (let j = 0; j < N; j++) for (let i = 0; i < N; i++) d[j * N + i] = depth(i, j);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.DEPTH_COMPONENT32F, N, N, 0, gl.DEPTH_COMPONENT, gl.FLOAT, d);
    gl.uniform2f(gl.getUniformLocation(prog, 'u_shB'), h, 1);
    gl.uniform4f(gl.getUniformLocation(prog, 'u_q'), q[0], q[1], q[2], q[3]);
    gl.viewport(0, 0, OUT, OUT);
    gl.drawArrays(gl.TRIANGLES, 0, 3);
    const out = new Uint8Array(OUT * OUT * 4);
    gl.readPixels(0, 0, OUT, OUT, gl.RGBA, gl.UNSIGNED_BYTE, out);
    return out;
  };
  const results: ScenarioResult[] = [];
  const at = (i: number): number => ((i + 0.5) * N) / OUT - 0.5; // the sample position (texels) of output pixel i
  const inner = (i: number): boolean => at(i) > 5 && at(i) < N - 6; // clear of the map's clamped border
  for (const h of [1.2, 2.39]) {
    for (const [gx, gy] of [[0.002, 0.006], [0.006, -0.002]] as const) {
      const out = draw((i, j) => 0.4 + gx * i + gy * j, [0.4, gx, gy, 1.05 * (Math.abs(gx) + Math.abs(gy))], h);
      let worst = 255;
      for (let y = 0; y < OUT; y++) for (let x = 0; x < OUT; x++) if (inner(x) && inner(y)) worst = Math.min(worst, out[(y * OUT + x) * 4]!);
      results.push({ name: `soft shadow: a receiver sloped ${gx} / ${gy} a texel does not shadow itself (half width ${h})`, samples: [], ok: worst >= 253, note: `darkest ${worst} of 255` });
    }
    const out = draw((i) => (i < 32 ? 0.2 : 0.8), [0.5, 0, 0, 0], h);
    const cdf = (t: number): number => { const a = Math.max(-1, Math.min(1, t / h)); return 0.5 + a * (1 - 0.5 * Math.abs(a)); };
    let err = 0;
    for (let y = 0; y < OUT; y++) for (let x = 0; x < OUT; x++) if (inner(x) && inner(y)) err = Math.max(err, Math.abs(out[(y * OUT + x) * 4]! - 255 * (1 - cdf(31.5 - at(x)))));
    results.push({ name: `soft shadow: a step edge reads the tent's cumulative share at every pixel (half width ${h})`, samples: [], ok: err <= 4, note: `largest error ${err.toFixed(1)} of 255` });
  }
  gl.getExtension('WEBGL_lose_context')?.loseContext();
  return results;
}

function main(): unknown {
  const gl = context();
  if (!gl) return { error: 'no WebGL2 context' };
  const debug = gl.getExtension('WEBGL_debug_renderer_info'); // RENDERER alone says "WebKit WebGL": `--gpu` must be able to tell a real card from SwiftShader
  const out: Record<string, unknown> = { renderer: String(gl.getParameter(debug ? debug.UNMASKED_RENDERER_WEBGL : gl.RENDERER)) };
  const errors: string[] = [];
  out.errors = errors;
  const results: ScenarioResult[] = [];

  // F3: a default-flipY three texture leaves these set. The self-check and every upload below must work anyway.
  gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, true);
  gl.pixelStorei(gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL, true);
  out.rawSelfCheck = runSelfCheck(gl);
  if (gl.getError() !== 0) errors.push('raw self-check');
  const e = env(gl, errors);
  const a = e.a;
  out.health = a.health;
  out.multiDraw = a.caps.multiDraw != null;
  out.parallelCompile = a.caps.parallelShaderCompile;
  out.limits = { tex: a.caps.maxTextureSize, layers: a.caps.maxArrayTextureLayers, ubo: a.caps.maxUniformBlockSize };
  if (!a.health.ok) return out;
  const fail = a.finishPrograms();
  if (fail) { out.linkFailure = fail; return out; }
  e.err('finishPrograms');
  // V4: the four detail-fade variants of the mesh and cell programs (plain and gl_DrawID forms) compile and link on this driver; the frame path compiles them lazily, so nothing else here would.
  const fadeFail = a.linkFadeProgramsNow(a.caps.multiDraw != null);
  if (fadeFail) { out.linkFailure = `fade variants: ${fadeFail}`; return out; }
  e.err('fade variants');
  results.push({ name: 'fade variants: the detail-fade mesh and cell programs link on this driver', samples: [], ok: true, note: a.caps.multiDraw != null ? '4 programs, gl_DrawID forms included' : '2 programs, no WEBGL_multi_draw on this context' });
  // V5: the foliage-sway variants (the frame path compiles them lazily) must compile and link in this GL too: the base pair, the gl_DrawID form and the fade+sway pair.
  const swayFail = a.linkSwayProgramsNow(a.caps.multiDraw != null, true);
  if (swayFail) { out.linkFailure = `sway variants: ${swayFail}`; return out; }
  e.err('sway variants');

  // ---- content: textures, surfaces, three meshes, parts
  const colours: Array<[string, number[]]> = [['red', [200, 40, 40, 255]], ['green', [40, 200, 40, 255]], ['blue', [40, 40, 200, 255]], ['halfAlpha', [200, 200, 40, 128]], ['lowAlpha', [200, 40, 200, 100]]];
  const layers = colours.map(([name, c]) => a.textures!.acquire(name, { width: 4, height: 4 }, solid(c[0], c[1], c[2], c[3]))!);
  const checker = new Uint8Array(8 * 8 * 4);
  for (let i = 0; i < 64; i++) checker.set(((i % 8) + Math.floor(i / 8)) % 2 === 0 ? [0, 0, 0, 255] : [255, 255, 255, 255], i * 4);
  const checkerLayer = a.textures!.acquire('checker', { width: 8, height: 8 }, checker)!;
  const surf = (slot: number, img: { bucket: number; layer: number }, over: Partial<SurfaceRecord> = {}): void => {
    a.surfaces!.set(slot, { bucket: img.bucket, layer: img.layer, alphaRef: 0, luminosity: 0, translucency: 0, uvScrollU: 0, uvScrollV: 0, flags: 0, ...over });
  };
  surf(0, layers[0]); surf(1, layers[1]); surf(2, layers[2]); surf(3, layers[3]);
  surf(4, layers[4], { alphaRef: 0.5 }); // lowAlpha with a high ref (alpha 100/255 = 0.39 < 0.5: discarded in clip)
  surf(5, layers[4], { alphaRef: 0.2 }); // lowAlpha with a low ref: kept in clip
  surf(6, checkerLayer);
  const bucket4 = layers[0].bucket;
  const meshBatch = (g: ReturnType<typeof tri>) => a.arena!.add(g, () => ({ slot: 0, list: 'opaque' })).batches[0];
  const batch = meshBatch(tri(0.5));
  const mipBatch = meshBatch(tri(0.5, 64)); // uv 0..64 over ~13 px: sampled far below the 8x8 texture's last mip
  const ORIGIN = 1e7; // block origin far from the world origin: only an f64 subtraction keeps the part where it should be
  const CAM = [ORIGIN, 0, 0];
  const partX = [-0.6, 0, 0.6];
  partX.forEach((x, i) => a.parts!.set(i, translate(ORIGIN + x, 0, 0), [ORIGIN, 0, 0], 0));
  const frame = (over: Record<string, unknown> = {}): void => e.frame(over, [ORIGIN, 0, 0], CAM);
  // rows for a pipeline over the batch: (part, slot)
  const rowsOf = (pipeline: number, bucket: number, parts: Array<[number, number]>, b = batch): number[][] => parts.map(([p, s]) => [pipeline, bucket, p, s, b.firstIndex, b.count]);
  const draw = (rows: number[][], pre?: () => void): Uint8Array => e.draw(rows, pre);

  const centre = (i: number): [number, number] => toPix(partX[i], -0.1);
  const check = (name: string, buf: Uint8Array, wants: Array<{ part: number; want: number[] }>, note?: string): void => {
    const samples: Sample[] = wants.map(({ part, want }) => {
      const [x, y] = centre(part);
      const got = px(buf, x, y);
      return { name: `part${part}`, x, y, got, want, ok: near(got, want) };
    });
    results.push({ name, samples, ok: samples.every((s) => s.ok), note });
  };
  const checkAt = (name: string, buf: Uint8Array, x: number, y: number, want: number[], note?: string): void => {
    const got = px(buf, x, y);
    results.push({ name, samples: [{ name: 'px', x, y, got, want, ok: near(got, want) }], ok: near(got, want), note });
  };
  const mul = (c: number[], l: number): number[] => c.slice(0, 3).map((v) => Math.round(v * l));
  const R = colours[0][1], G = colours[1][1], B = colours[2][1];
  const rows3 = rowsOf(PIPE_MESH_OPAQUE, bucket4, [[0, 0], [1, 1], [2, 2]]);

  // ---- E3 inline: the grade as a compiled twin of every scene program, on this real driver. The twins link here (the frame path starts them lazily, so nothing else would), a frame that
  // carries a picture size draws the three parts through the twin pipeline table and each pixel equals the CPU grade (transcribed from the old three.js GLSL, look/grade.ts at 95ea11c5)
  // of the plain pixel, and a frame WITHOUT a picture size (a viewport or a sky-probe face: their own Frame block, the same bound programs) stays exactly the plain pixel.
  {
    const A = a as unknown as { gradeApply(on: boolean): void; gradeInlineState(): string };
    frame(); const plainBuf = draw(rows3); // before the grade is first asked for: the raise below frees the plain programs
    const t0 = Date.now();
    let st = A.gradeInlineState();
    while (st === 'pending' && Date.now() - t0 < 60000) st = A.gradeInlineState();
    results.push({ name: 'inline grade: every twin links on this driver (state ready)', samples: [], ok: st === 'ready', note: `state ${st} after ${Date.now() - t0} ms` });
    if (st === 'ready') {
      const gradeRef = (s0: number[], x: number, y: number): number[] => {
        const sm = (e0: number, e1: number, v: number): number => { const t = Math.min(1, Math.max(0, (v - e0) / (e1 - e0))); return t * t * (3 - 2 * t); };
        const sh1 = (v: number): number => { const k = 0.75; return v <= k ? v : k + (1 - k) * (1 - Math.exp(-(v - k) / (1 - k))); };
        const wSrc = sm(1.32, 1.6, Math.max(...s0));
        let c = s0.map((v) => Math.min(v, 6e4));
        const m = Math.max(...c);
        const hue = m <= 0.75 ? c : c.map((v) => v * (sh1(m) / m));
        c = hue.map((h, i) => h + (Math.min(c[i], 1) - h) * wSrc);
        const lum = (v: number[]): number => v[0] * 0.2126 + v[1] * 0.7152 + v[2] * 0.0722;
        const l0 = lum(c);
        c = c.map((v) => Math.max(l0 + (v - l0) * 1.15, 0));
        c = c.map((v) => Math.min(1, Math.max(0, v)));
        c = c.map((v) => v + (v * v * (3 - 2 * v) - v) * 0.22);
        const t = sm(0.15, 0.75, lum(c));
        const cool = [0.97, 0.99, 1.04], warm = [1.025, 1.01, 0.98];
        c = c.map((v, i) => v * (cool[i] + (warm[i] - cool[i]) * t));
        const qx = (x + 0.5) / W - 0.5, qy = (y + 0.5) / H - 0.5;
        c = c.map((v) => v * (1 - 0.22 * (qx * qx + qy * qy)));
        c = c.map((v) => Math.min(1, Math.max(0, v)));
        return c.map((v) => v * 255);
      };
      A.gradeApply(true);
      frame({ gradeInline: true, gradeWidth: W, gradeHeight: H }); const gradedBuf = draw(rows3);
      frame(); const noSizeBuf = draw(rows3); // twins bound, a Frame block with no picture size
      A.gradeApply(false);
      frame(); const backBuf = draw(rows3);
      check('inline grade: the twin pipeline table draws each part as the CPU grade of its plain pixel', gradedBuf, [0, 1, 2].map((part) => { const [x, y] = centre(part); return { part, want: gradeRef(px(plainBuf, x, y).map((v) => v / 255), x, y).map(Math.round) }; }));
      results.push({ name: 'inline grade: control - the grade moves a part by more than the tolerance (a draw that bound the plain programs would fail the check above)', samples: [], ok: [0, 1, 2].some((part) => { const [x, y] = centre(part); return px(gradedBuf, x, y).some((v, i) => Math.abs(v - px(plainBuf, x, y)[i]) > TOL * 2); }) });
      check('inline grade: F1 - a frame with no picture size (viewport, probe face) draws the plain pixel through the twin programs', noSizeBuf, [0, 1, 2].map((part) => { const [x, y] = centre(part); return { part, want: px(plainBuf, x, y) }; }));
      check('inline grade: after it is turned off a frame with no picture size still draws the plain pixel', backBuf, [0, 1, 2].map((part) => { const [x, y] = centre(part); return { part, want: px(plainBuf, x, y) }; }));
    }
  }

  // 0. texture scroll (A4.8): a part whose scroll flag is set samples its surface at uv + velocity * Frame time. The ramp texture's red grows with u and its green with v (8 texels,
  //    red = 256 u, green = 256 v between texel centres), the triangle's uv at part 1's centre pixel is about (0.5, 0.25), so velocity (+0.25, +0.125) at time 1 must read red +64, green +32:
  //    a flipped sign, a u/v swap or a lost time factor each reads something else, and the same time with the flag clear reads the base.
  {
    const ramp = new Uint8Array(8 * 8 * 4);
    for (let y = 0; y < 8; y++) for (let x = 0; x < 8; x++) ramp.set([x * 32 + 16, y * 32 + 16, 0, 255], (y * 8 + x) * 4);
    const rampLayer = a.textures!.acquire('ramp', { width: 8, height: 8 }, ramp)!;
    surf(20, rampLayer);
    const rampRows = rowsOf(PIPE_MESH_OPAQUE, rampLayer.bucket, [[1, 20]]);
    const [rx, ry] = centre(1);
    const sampleAt = (t: number): number[] => { frame({ time: t }); return px(draw(rampRows), rx, ry); };
    const base = sampleAt(0);
    results.push({ name: 'scroll: base - no velocity, the ramp reads near (128, 64) at part 1\'s centre pixel (uv about (0.5, 0.25))', samples: [{ name: 'px', x: rx, y: ry, got: base, want: [128, 64, 0], ok: Math.abs(base[0] - 128) <= 24 && Math.abs(base[1] - 64) <= 24 && base[2] === 0 }], ok: Math.abs(base[0] - 128) <= 24 && Math.abs(base[1] - 64) <= 24 && base[2] === 0 });
    a.parts!.setUvVelocityFast(1, 0.25, 0.125);
    const moved = sampleAt(1);
    checkAt('scroll: velocity (+0.25, +0.125) at time 1 moves the sample +u and +v (red +64, green +32)', draw(rampRows), rx, ry, [base[0] + 64, base[1] + 32, 0], `base ${base}, moved ${moved}`);
    const half = sampleAt(0.5);
    results.push({ name: 'scroll: time 0.5 moves it half as far (red +32, green +16)', samples: [{ name: 'px', x: rx, y: ry, got: half, want: [base[0] + 32, base[1] + 16, 0], ok: near(half, [base[0] + 32, base[1] + 16, 0]) }], ok: near(half, [base[0] + 32, base[1] + 16, 0]) });
    a.parts!.setUvVelocityFast(1, 0, 0);
    const cleared = sampleAt(1);
    results.push({ name: 'scroll: control - velocity cleared, the same time reads the base again', samples: [{ name: 'px', x: rx, y: ry, got: cleared, want: base, ok: near(cleared, base) }], ok: near(cleared, base) });
    frame();
  }

  // 1. opaque, full ambient, three parts with three surfaces: addressing of parts, surface records, layers; with FLIP_Y and
  //    PREMULTIPLY set on the context when the first upload ran (a flipped part texture would put every part at the wrong row)
  frame();
  const plain = draw(rows3);
  check('opaque: part x surface x layer (uploads ran with FLIP_Y and PREMULTIPLY set by the host)', plain, [{ part: 0, want: R.slice(0, 3) }, { part: 1, want: G.slice(0, 3) }, { part: 2, want: B.slice(0, 3) }]);
  checkAt('opaque: background untouched', plain, ...toPix(0.9, 0.9), [0, 0, 0]);
  {
    // control: the failure the pixel-store reset prevents is reachable here (texSubImage3D raises with FLIP_Y set; float rows flip)
    gl.getError();
    const t = gl.createTexture();
    gl.bindTexture(gl.TEXTURE_2D_ARRAY, t);
    gl.texStorage3D(gl.TEXTURE_2D_ARRAY, 1, gl.RGBA8, 2, 2, 1);
    gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, true);
    gl.texSubImage3D(gl.TEXTURE_2D_ARRAY, 0, 0, 0, 0, 2, 2, 1, gl.RGBA, gl.UNSIGNED_BYTE, new Uint8Array(16));
    const raised = gl.getError();
    gl.deleteTexture(t);
    gl.bindTexture(gl.TEXTURE_2D_ARRAY, null);
    results.push({ name: 'control: texSubImage3D with UNPACK_FLIP_Y set raises on this driver (the failure acgl2 must avoid)', samples: [], ok: raised === gl.INVALID_OPERATION, note: `getError 0x${raised.toString(16)}` });
    a.invalidateGlState();
  }

  // 1b. a part MOVED after its first upload, as the dynamic parts are every frame: the row is rewritten in place in the shadow (no view
  //     allocated) and goes out as a partial row upload, and the draw lands at the new place. Part 1 moves up by 0.5; its old place empties.
  {
    a.parts!.tex.resetFrameStats();
    a.parts!.set(1, translate(ORIGIN, 0.5, 0), [ORIGIN, 0, 0], 0);
    const moved = draw(rows3);
    checkAt('moved part: drawn at its new place (partial row upload of an in-place rewrite)', moved, ...toPix(0, 0.4), G.slice(0, 3));
    checkAt('moved part: its old place is empty', moved, ...centre(1), [0, 0, 0]);
    results.push({ name: 'moved part: the upload was one partial run, not the whole texture', samples: [], ok: a.parts!.tex.frameRuns === 1 && a.parts!.tex.frameFullUploads === 0 && a.parts!.tex.frameBytes === a.parts!.tex.width * 16, note: `runs ${a.parts!.tex.frameRuns}, bytes ${a.parts!.tex.frameBytes}` });
    a.parts!.set(1, translate(ORIGIN + partX[1], 0, 0), [ORIGIN, 0, 0], 0); // back, for the scenarios below
    draw(rows3);
  }

  // 2. lighting: ambient 0.25, no sun -> texel * 0.25 (gamma-space modulate)
  frame({ ambient: [0.25, 0.25, 0.25] });
  check('lighting: ambient 0.25', draw(rows3), [{ part: 0, want: mul(R, 0.25) }, { part: 1, want: mul(G, 0.25) }, { part: 2, want: mul(B, 0.25) }]);

  // 3. sun: normal +Z, sun toward +Z, ambient 0, sunColor 0.5 -> light 0.5; sun away -> 0
  frame({ ambient: [0, 0, 0], sunColor: [0.5, 0.5, 0.5], sunDir: [0, 0, 1] });
  check('lighting: sun along the normal', draw(rows3), [{ part: 0, want: mul(R, 0.5) }]);
  frame({ ambient: [0, 0, 0], sunColor: [0.5, 0.5, 0.5], sunDir: [0, 0, -1] });
  check('lighting: sun behind the surface', draw(rows3), [{ part: 0, want: [0, 0, 0] }]);

  // 4. object ambient scale multiplies ambient
  frame({ ambient: [0.2, 0.2, 0.2], objectAmbientScale: 2 });
  check('lighting: objectAmbientScale 2', draw(rows3), [{ part: 0, want: mul(R, 0.4) }]);

  // 5. fog, retail's linear per-vertex model over the eye DISTANCE (RANGEFOGENABLE; C4-fg): the triangle sits at z = 0.5, so each vertex's range is
  //    hypot(x, y, 0.5) and the sample is the screen-space blend of the three vertex factors (rangeFog). near 0.5 / far 1.5 puts the sample near
  //    30% of the range: linear gives it, smoothstep would give about 0.2, so this cannot pass by accident. The fog mixes into the colour after
  //    the modulate, in the same (gamma) space.
  const rangeFog = (x0: number, near: number, far: number): number => {
    const f = (x: number, y: number): number => Math.min(1, Math.max(0, (Math.hypot(x, y, 0.5) - near) / (far - near)));
    return 0.375 * f(x0 - 0.2, -0.2) + 0.375 * f(x0 + 0.2, -0.2) + 0.25 * f(x0, 0.2); // the sample (x0, -0.1) in the triangle (x0 -+ 0.2, -0.2), (x0, 0.2)
  };
  const fogMix = (c: number[], fog: number[], f: number): number[] => c.slice(0, 3).map((v, i) => Math.round(v * (1 - f) + fog[i] * 255 * f));
  frame({ fog: { color: [0, 0, 1], near: 0.5, far: 1.5 } });
  check('fog: linear in the eye distance (not smoothstep, not the view depth)', draw(rows3), [{ part: 0, want: fogMix(R, [0, 0, 1], rangeFog(partX[0], 0.5, 1.5)) }]);
  frame({ fog: { color: [0, 0, 1], near: 0.1, far: 0.5 } });
  check('fog: past far is fully fogged', draw(rows3), [{ part: 0, want: [0, 0, 255] }]);
  frame({ fog: { color: [0, 0, 1], near: 2, far: 3 } });
  check('fog: nearer than near is unfogged', draw(rows3), [{ part: 0, want: R.slice(0, 3) }]);
  frame({ fog: { color: [0, 0, 1], near: 0.5, far: 1.5 } });
  check('fog: an additive surface is not fogged (flags bit 0)', (() => { surf(7, layers[0], { flags: 1 }); return draw(rowsOf(PIPE_MESH_OPAQUE, bucket4, [[0, 7]])); })(), [{ part: 0, want: R.slice(0, 3) }]);

  // 5b. screen-space interpolation of the vertex fog: a triangle whose vertices sit at view depth 1, 3, 1 (eye distance w * hypot(sx, sy, 1); proj: clip.w = z,
  //     clip.z = 0). D3D interpolates the per-vertex factor linearly in SCREEN space; a plain GLSL varying would be perspective
  //     correct and give a visibly different factor at the same pixel.
  {
    const persp = [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 0, 1, 0, 0, 0, 0]; // clip = (x, y, 0, z)
    const sx = [-0.8, 0.8, 0], sy = [-0.8, -0.8, 0.8], w = [1, 3, 1];
    const fogMesh = meshBatch({
      positions: new Float32Array([sx[0] * w[0], sy[0] * w[0], w[0], sx[1] * w[1], sy[1] * w[1], w[1], sx[2] * w[2], sy[2] * w[2], w[2]]),
      normals: new Float32Array([0, 0, 1, 0, 0, 1, 0, 0, 1]), uvs: new Float32Array([0, 0, 1, 0, 0.5, 1]), indices: new Uint16Array([0, 1, 2]), surfaceIndices: [1],
    });
    a.parts!.set(10, ident(), [0, 0, 0], 0);
    e.frame({ proj: persp, fog: { color: [0, 0, 1], near: 0, far: 8 } }, [0, 0, 0], [0, 0, 0]);
    const buf = draw(rowsOf(PIPE_MESH_OPAQUE, bucket4, [[10, 0]], fogMesh));
    const [X, Y] = [W / 2, 8]; // pixel column 32, row 8: just inside the bottom edge (y = -0.8 is row 6.4)
    const nx = (X + 0.5) / W * 2 - 1, ny = (Y + 0.5) / H * 2 - 1;
    // screen-space barycentrics of (nx, ny) in the triangle (sx, sy)
    const d = (sy[1] - sy[2]) * (sx[0] - sx[2]) + (sx[2] - sx[1]) * (sy[0] - sy[2]);
    const l0 = ((sy[1] - sy[2]) * (nx - sx[2]) + (sx[2] - sx[1]) * (ny - sy[2])) / d;
    const l1 = ((sy[2] - sy[0]) * (nx - sx[2]) + (sx[0] - sx[2]) * (ny - sy[2])) / d;
    const l2 = 1 - l0 - l1;
    const rg = w.map((wi, i) => wi * Math.hypot(sx[i]!, sy[i]!, 1)); // the eye distance of each vertex (position = (sx w, sy w, w))
    const affine = (l0 * rg[0]! + l1 * rg[1]! + l2 * rg[2]!) / 8; // linear in range per vertex: f = range / 8
    const persCorrect = (l0 / w[0]! * rg[0]! + l1 / w[1]! * rg[1]! + l2 / w[2]! * rg[2]!) / (l0 / w[0]! + l1 / w[1]! + l2 / w[2]!) / 8;
    checkAt('fog: per-vertex factor interpolates linearly in SCREEN space', buf, X, Y, fogMix(R, [0, 0, 1], affine),
      `affine f=${affine.toFixed(3)} (a perspective-correct varying would give ${persCorrect.toFixed(3)})`);
    // 5c. the distance rule: the same triangle with Frame.fogOrigin on (w = 1): the factor is measured PER PIXEL from the origin (the character minus the camera), from the pixel's own
    //     perspective-correct position, not blended from the vertices. The origin is off the eye, so this cannot equal the per-vertex answer above.
    const o = [0.5, -0.25, 0.75];
    e.frame({ proj: persp, fog: { color: [0, 0, 1], near: 0, far: 8 }, fogOrigin: [o[0], o[1], o[2], 1] }, [0, 0, 0], [0, 0, 0]);
    const buf2 = draw(rowsOf(PIPE_MESH_OPAQUE, bucket4, [[10, 0]], fogMesh));
    const pc = [l0 / w[0]!, l1 / w[1]!, l2 / w[2]!]; const pcSum = pc[0]! + pc[1]! + pc[2]!;
    const pos = [0, 1, 2].map((k) => (pc[0]! * [sx[0]! * w[0]!, sy[0]! * w[0]!, w[0]!][k]! + pc[1]! * [sx[1]! * w[1]!, sy[1]! * w[1]!, w[1]!][k]! + pc[2]! * [sx[2]! * w[2]!, sy[2]! * w[2]!, w[2]!][k]!) / pcSum);
    const perPixel = Math.min(1, Math.hypot(pos[0]! - o[0]!, pos[1]! - o[1]!, pos[2]! - o[2]!) / 8);
    checkAt('fog (distance rule): Frame.fogOrigin w = 1 fogs per PIXEL from the origin', buf2, X, Y, fogMix(R, [0, 0, 1], perPixel),
      `per pixel f=${perPixel.toFixed(3)}, the per-vertex answer for the same pixel is ${affine.toFixed(3)}`);
    results.push({ name: 'fog (distance rule): the per-pixel and per-vertex answers differ at this pixel (the check can tell them apart)', samples: [], ok: Math.abs(perPixel - affine) > 0.02, note: `|${perPixel.toFixed(3)} - ${affine.toFixed(3)}| > 0.02` });
    e.frame({ proj: persp, fog: { color: [0, 0, 1], near: 0, far: 8 }, fogOrigin: [o[0], o[1], o[2], 0] }, [0, 0, 0], [0, 0, 0]);
    checkAt('fog (distance rule): w = 0 is retail\'s per-vertex fog again (Classic, Map View), whatever xyz holds', draw(rowsOf(PIPE_MESH_OPAQUE, bucket4, [[10, 0]], fogMesh)), X, Y, fogMix(R, [0, 0, 1], affine), `affine f=${affine.toFixed(3)}`);
  }

  // 6. output not sRGB: out = acSRGBToLinear(texel) once at the end (the renderer's linear target)
  frame({ outputSrgb: false });
  const lin = (c: number): number => { const s = c / 255; return Math.round((s <= 0.04045 ? s / 12.92 : Math.pow((s + 0.055) / 1.055, 2.4)) * 255); };
  check('output: linear target decodes once at the end', draw(rows3), [{ part: 0, want: R.slice(0, 3).map(lin) }]);

  // 6a. E5, the HDR light ceiling (Frame.look.y, FrameInput.hdrCeiling): a LIT surface may reach the ceiling before retail's clamp, a LUMINOUS one keeps 1.0. Real pixels from a float
  //     (RGBA16F) target, which an 8-bit canvas could not show: the red texel (200/255) under a lit sum of 1.2 reads 0.941 at ceiling 1.3 and 0.784 at ceiling 1.
  {
    const fext = gl.getExtension('EXT_color_buffer_float');
    if (!fext) results.push({ name: 'hdr ceiling: no EXT_color_buffer_float on this driver, the float checks are skipped', samples: [], ok: true, note: 'skipped' });
    else {
      const fTex = gl.createTexture()!; gl.bindTexture(gl.TEXTURE_2D, fTex); gl.texStorage2D(gl.TEXTURE_2D, 1, gl.RGBA16F, W, H);
      const fDepth = gl.createRenderbuffer()!; gl.bindRenderbuffer(gl.RENDERBUFFER, fDepth); gl.renderbufferStorage(gl.RENDERBUFFER, gl.DEPTH24_STENCIL8, W, H);
      const fFb = gl.createFramebuffer()!; gl.bindFramebuffer(gl.FRAMEBUFFER, fFb);
      gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, fTex, 0);
      gl.framebufferRenderbuffer(gl.FRAMEBUFFER, gl.DEPTH_STENCIL_ATTACHMENT, gl.RENDERBUFFER, fDepth);
      const complete = gl.checkFramebufferStatus(gl.FRAMEBUFFER) === gl.FRAMEBUFFER_COMPLETE;
      results.push({ name: 'hdr ceiling: the RGBA16F framebuffer is complete', samples: [], ok: complete });
      surf(60, layers[0]); surf(61, layers[0], { luminosity: 0.5 });
      const readF = (slot: number): number[] => {
        gl.bindFramebuffer(gl.FRAMEBUFFER, fFb); gl.viewport(0, 0, W, H);
        gl.clearColor(0, 0, 0, 1); gl.clearDepth(1); gl.depthMask(true); gl.clear(gl.COLOR_BUFFER_BIT | gl.DEPTH_BUFFER_BIT | gl.STENCIL_BUFFER_BIT);
        a.invalidateGlState(); a.cache.resetFrame();
        const list = new Int32Array(6); list.set(rowsOf(PIPE_MESH_OPAQUE, bucket4, [[0, slot]])[0]);
        a.drawList(list, 1);
        const [x, y] = centre(0);
        const f = new Float32Array(4);
        gl.bindFramebuffer(gl.FRAMEBUFFER, fFb);
        gl.readPixels(x, y, 1, 1, gl.RGBA, gl.FLOAT, f);
        return [f[0], f[1], f[2]];
      };
      const red = 200 / 255;
      const closeTo = (got: number[], want: number[]): boolean => got.every((v, i) => Math.abs(v - want[i]) < 0.01);
      const litSum = (amb: number, sun: number, ceil: number | undefined): void => frame({ ambient: [amb, amb, amb], sunColor: [sun, sun, sun], sunDir: [0, 0, 1], ...(ceil === undefined ? {} : { hdrCeiling: ceil }) });
      const sample = (name: string, got: number[], want: number[]): void => { results.push({ name, samples: [{ name: 'px', x: 0, y: 0, got, want, ok: closeTo(got, want) }], ok: complete && closeTo(got, want), note: `got ${got.map((v) => v.toFixed(3))} want ${want.map((v) => v.toFixed(3))}` }); };
      litSum(0.8, 0.4, 1.3); sample('hdr ceiling 1.3: a lit sum of 1.2 reaches the target whole (texel 0.784 x 1.2)', readF(60), [red * 1.2, 0.157 * 1.2, 0.157 * 1.2]);
      litSum(0.8, 0.4, undefined); sample('hdr ceiling omitted (1): the same sum is retail-clamped at 1.0 (control: the 1.3 reading above is the ceiling, not the texture)', readF(60), [red, 0.157, 0.157]);
      litSum(1.0, 0.7, 1.3); sample('hdr ceiling 1.3: a lit sum of 1.7 stops at the ceiling (texel x 1.3)', readF(60), [red * 1.3, 0.157 * 1.3, 0.157 * 1.3]);
      litSum(0.8, 0.4, 1.3); sample('hdr ceiling 1.3: a LUMINOUS surface (luminosity 0.5) keeps retail\'s 1.0 clamp', readF(61), [red, 0.157, 0.157]);
    }
  }

  // 6b. gamma-space mips: a black/white checker sampled far below its 8x8 size reads the top mip. Averaged in gamma space that
  //     is 128; averaged in linear light (the three-style path) it would be 188.
  frame();
  checkAt('texture: mips are averaged in gamma space (checker -> 128, not 188)', draw(rowsOf(PIPE_MESH_OPAQUE, checkerLayer.bucket, [[1, 6]], mipBatch)), ...centre(1), [128, 128, 128]);

  // 6c. the sampler option rows on a texture whose every mip level is a different colour (red 16, green 8, blue 4, yellow 2, magenta 1), drawn at about
  //     1.15 texels per pixel (lod ~0.2): Texture Filtering's mip filter and Sharp bias (Frame.mipBias), Environment Texture Detail's base level.
  {
    const level = (n: number, c: number[]): Uint8Array => { const o = new Uint8Array(n * n * 4); for (let i = 0; i < n * n; i++) o.set(c, i * 4); return o; };
    const lc = [[200, 40, 40, 255], [40, 200, 40, 255], [40, 40, 200, 255], [200, 200, 40, 255], [200, 40, 200, 255]];
    const lay = a.textures!.acquire('levels', { width: 16, height: 16 }, [16, 8, 4, 2, 1].map((n, i) => level(n, lc[i])))!;
    surf(7, lay);
    const lodRows = rowsOf(PIPE_MESH_OPAQUE, lay.bucket, [[0, 7]], meshBatch(tri(0.5, 0.93)));
    const sample = (name: string, mip: 'linear' | 'nearest' | 'none', shift: number, bias: number, want: number[]): void => {
      a.textures!.setMipFilter(mip); a.textures!.setBaseShift(shift);
      frame({ mipBias: bias });
      check(name, draw(lodRows), [{ part: 0, want: want.slice(0, 3) }], `mip ${mip}, base shift ${shift}, bias ${bias}`);
    };
    sample('sampler: nearest mips at lod ~0.2 read level 0', 'nearest', 0, 0, lc[0]);
    sample('sampler: mipBias +1 moves the level (lod ~1.2 reads level 1)', 'nearest', 0, 1, lc[1]);
    sample('sampler: mipBias -1.4 (Sharp) cannot go below level 0', 'nearest', 0, -1.4, lc[0]);
    sample('sampler: base shift 1 shows level 1 as the top level', 'nearest', 1, 0, lc[1]);
    sample('sampler: base shift 2 is floored at the retail minimum size (8 px): a 16 px texture stays at level 1', 'nearest', 2, 0, lc[1]);
    sample('sampler: retail builds 4 mip levels (ImgTex::CreateD3DTexture): lod ~4.2 reads level 3 (2 px), not the stored level 4 (1 px)', 'nearest', 0, 4, lc[3]);
    sample('sampler: no mip chain (the 1999 sampler) reads the base level alone: level 0', 'none', 0, 0, lc[0]);
    sample('sampler: no mip chain with base shift 1 reads level 1', 'none', 1, 0, lc[1]);
    a.textures!.setMipFilter('linear'); a.textures!.setBaseShift(0); frame({ mipBias: 0 });
    const tri3 = draw(lodRows);
    const [tx, ty] = centre(0);
    const t = px(tri3, tx, ty);
    results.push({ name: 'sampler: trilinear at lod ~0.2 blends level 0 and level 1 (control: the nearest checks above read pure levels)', samples: [{ name: 'px', x: tx, y: ty, got: t, want: [0, 0, 0], ok: t[1] > 60 && t[0] < 195 && t[0] > 100 }], ok: t[1] > 60 && t[0] < 195 && t[0] > 100 });
    frame();
  }

  // 6c. detail textures (A4.6): the `mesh` program's building detail, the `cell` program's environment detail. A marked part (PART_DETAIL_BUILDING) multiplies
  //     the second texture sample over its colour (retail's DESTCOLOR / INVSRCALPHA second draw); an unmarked part, a frame with tiling 0, and the alpha pass draw plain.
  {
    const DET: V4 = [200, 100, 50, 90];
    const detImg = { width: 8, height: 8, data: solid(DET[0], DET[1], DET[2], DET[3], 8) };
    a.detail!.set('building', { gid: 0x5001787, tiling: 3 }, detImg);
    a.detail!.set('environment', { gid: 0x5001787, tiling: 3 }, detImg);
    a.parts!.setBuildingDetail(1);
    const lit = 0.5;
    const d01: V4 = [DET[0] / 255, DET[1] / 255, DET[2] / 255, DET[3] / 255];
    const want = (c: number[], fog: number, fogColor: V3, alphaRef: number, pass: number): number[] =>
      retailDetailColor([c[0] / 255, c[1] / 255, c[2] / 255], [lit, lit, lit], 0, fog, fogColor, d01, alphaRef, pass).map((v) => Math.round(v * 255));
    const frameD = (over: Record<string, unknown> = {}): void => frame({ ambient: [lit, lit, lit], detailBuilding: 3, detailEnvironment: 3, ...over });
    frameD();
    const dBuf = draw(rows3);
    const plainWant = (c: number[]): number[] => mul(c, lit);
    const dWant = want(G, 0, [0, 0, 0], 0, 0);
    check('detail: a marked building part takes the detail sample (part 1), unmarked parts 0 and 2 draw plain', dBuf, [{ part: 0, want: plainWant(R) }, { part: 1, want: dWant }, { part: 2, want: plainWant(B) }]);
    results.push({ name: 'detail: control - the detail changes the pixel by more than the tolerance (a draw that ignored the sampler would fail the check above)', samples: [], ok: Math.max(...dWant.map((v, i) => Math.abs(v - plainWant(G)[i]))) > TOL * 3, note: `${dWant} vs ${plainWant(G)}` });
    frameD({ detailBuilding: 0 });
    check('detail: tiling 0 in the Frame block (option off) draws plain', draw(rows3), [{ part: 1, want: plainWant(G) }]);
    frameD({ fog: { color: [0, 0, 1], near: 0.5, far: 1.5 } });
    check('detail: fog fogs the detail colour too (retail fogs the second draw)', draw(rows3), [{ part: 1, want: want(G, rangeFog(partX[1], 0.5, 1.5), [0, 0, 1], 0, 0) }]);
    frameD({ outputSrgb: false });
    check('detail: linear target decodes the detailed colour once at the end', draw(rows3), [{ part: 1, want: want(G, 0, [0, 0, 0], 0, 0).map(lin) }]);
    // clip pass: the base draw keeps the pixel (texel alpha 100/255 >= ref), the detail draw keeps its alpha test with the DETAIL alpha (90/255 = 0.353)
    surf(8, layers[4], { alphaRef: 0.37 }); // base alpha 0.392 passes, detail alpha 0.353 fails: no detail
    surf(9, layers[4], { alphaRef: 0.3 }); // both pass: detailed
    frameD();
    const lowA = colours[4][1];
    check('detail: clip pass, detail alpha below the reference draws the base only', draw(rowsOf(PIPE_MESH_CLIP, bucket4, [[1, 8]])), [{ part: 1, want: plainWant(lowA) }]);
    check('detail: clip pass, detail alpha at or above the reference takes the detail', draw(rowsOf(PIPE_MESH_CLIP, bucket4, [[1, 9]])), [{ part: 1, want: want(lowA, 0, [0, 0, 0], 0.3, 1) }]);
    // alpha pass: never detailed (the base blend over black = texel * alpha * light here)
    const alphaOn = draw(rowsOf(PIPE_MESH_ALPHA, bucket4, [[1, 3]]));
    frameD({ detailBuilding: 0 });
    const alphaOff = draw(rowsOf(PIPE_MESH_ALPHA, bucket4, [[1, 3]]));
    results.push({ name: 'detail: the alpha pass is never detailed (marked part, option on == option off)', samples: [], ok: eq(alphaOn, alphaOff) });
    // tiling: a texture whose left half differs from its right half; the sample at u = 0.305 is the left half at tiling 1 and the right half at tiling 2
    const stripe = new Uint8Array(8 * 8 * 4);
    for (let i = 0; i < 64; i++) stripe.set(i % 8 < 4 ? [250, 0, 0, 200] : [0, 0, 250, 200], i * 4);
    a.detail!.set('building', { gid: 0x5001788, tiling: 1 }, { width: 8, height: 8, data: stripe });
    const stripeX = toPix(-0.078, 0)[0]; // u = (x + 0.2) / 0.4 = 0.305 on the part at NDC 0
    const redish = (pxv: number[]): boolean => pxv[0] > pxv[2];
    frameD({ detailBuilding: 1 });
    const t1 = px(draw(rows3), stripeX, toPix(0, -0.1)[1]);
    frameD({ detailBuilding: 2 });
    const t2 = px(draw(rows3), stripeX, toPix(0, -0.1)[1]);
    // src.rgb = detail * 0.5: left half (250,0,0) lifts red, right half (0,0,250) lifts blue; the green base (40,200,40) * 0.5 is the common part
    results.push({ name: 'detail: the tiling in the Frame block scales the detail UV (u 0.305 reads the left stripe at tiling 1, the right at tiling 2)', samples: [], ok: redish(t1) && !redish(t2), note: `tiling 1 ${t1}, tiling 2 ${t2}` });
    a.detail!.set('building', { gid: 0x5001787, tiling: 3 }, detImg);
    // cell program: the cell's own structure (light set below the object range) takes the ENVIRONMENT detail, a stab (set 255 and up) does not
    const flat = packVertexColor(60, 30, 90, 255);
    const cellFlat = a.arena!.add({ ...tri(0.5), colors: [flat, flat, flat] }, () => ({ slot: 0, list: 'opaque' })).batches[0];
    a.parts!.set(30, translate(ORIGIN + partX[0], 0, 0), [ORIGIN, 0, 0], 0); a.parts!.setLighting(30, { lightSet: -1, luminosity: -1 });
    a.parts!.set(31, translate(ORIGIN + partX[1], 0, 0), [ORIGIN, 0, 0], 0); a.parts!.setLighting(31, { lightSet: 255, luminosity: -1 });
    a.lightTable.reset(CAM); a.lights!.update(a.lightTable);
    const cellRows = [30, 31].map((part) => [PIPE_CELL, bucket4, part, 0, cellFlat.firstIndex, cellFlat.count]);
    const cellLight = [60 / 255 + 0.5, 30 / 255 + 0.5, 90 / 255 + 0.5].map((v) => Math.min(1, v));
    frame({ ambient: [lit, lit, lit], detailEnvironment: 3 });
    const cBuf = draw(cellRows);
    const cWant = retailDetailColor([R[0] / 255, R[1] / 255, R[2] / 255], cellLight as unknown as V3, 0, 0, [0, 0, 0], d01, 0, 0).map((v) => Math.round(v * 255));
    const cPlain = [R[0], R[1], R[2]].map((v, i) => Math.round(v * cellLight[i]));
    const objLight = lit; // an object in a cell: no baked colour, ambient times the object scale (1)
    checkAt('detail: a cell structure part takes the environment detail', cBuf, ...centre(0), cWant);
    checkAt('detail: a stab (object light channel) in a cell takes none', cBuf, ...centre(1), mul(R, objLight));
    frame({ ambient: [lit, lit, lit], detailEnvironment: 0 });
    checkAt('detail: environment tiling 0 draws the cell structure plain', draw(cellRows), ...centre(0), cPlain);
    frame({ ambient: [lit, lit, lit], detailEnvironment: 0, detailBuilding: 3 });
    checkAt('detail: building tiling does not reach the cell program (environment is its own slot)', draw(cellRows), ...centre(0), cPlain);
  }

  // 7. clip pass: alpha test against the record's reference, uniform-driven
  frame();
  check('clip: alpha 100/255 < ref 0.5 is discarded', draw(rowsOf(PIPE_MESH_CLIP, bucket4, [[0, 4]])), [{ part: 0, want: [0, 0, 0] }]);
  check('clip: alpha 100/255 >= ref 0.2 is kept (ONE / INV_SRC_ALPHA)', draw(rowsOf(PIPE_MESH_CLIP, bucket4, [[0, 5]])), [{ part: 0, want: colours[4][1].slice(0, 3) }]);

  // 8. alpha pass: SRC_ALPHA / INV_SRC_ALPHA over black
  check('alpha: blends by texel alpha', draw(rowsOf(PIPE_MESH_ALPHA, bucket4, [[0, 3]])), [{ part: 0, want: colours[3][1].slice(0, 3).map((v) => Math.round(v * 128 / 255)) }]);

  // 8b. M6 sun shadow, on the real GL: the depth-only caster program into a depth-texture framebuffer, then a ground triangle drawn by the mesh program with the
  //     receiver on. Light and camera look down +z (map = rel * 0.5 + 0.5, so the light matrix is the identity); an occluder triangle at z 0.2 is drawn into the map only,
  //     the ground at z 0.5 is drawn in colour only. The ground pixel behind the occluder loses the sun share of its light, one beside it keeps it, and with the receiver
  //     off the two are equal (the control: a draw that ignored the map would fail the first check, one that always darkened would fail the second).
  {
    const sh = a.programs!.programs.get('shadow')!;
    // acgl2's OWN near-cascade map (draw/ShadowPass.ts ensureMap: a DEPTH_COMPONENT24 texture and its depth-only framebuffer), the objects the host's frame draws its casters into.
    const shp = (a as unknown as { shadowPass: { ensureMap(n: number): boolean; mapFramebuffer: WebGLFramebuffer | null; mapSize: number } }).shadowPass;
    const made = shp.ensureMap(256);
    const dfb = shp.mapFramebuffer!;
    gl.bindFramebuffer(gl.FRAMEBUFFER, dfb);
    const complete = made && shp.mapSize === 256 && gl.checkFramebufferStatus(gl.FRAMEBUFFER) === gl.FRAMEBUFFER_COMPLETE;
    const bigGround = meshBatch({ positions: new Float32Array([-3, -3, 0.5, 3, -3, 0.5, 0, 3, 0.5]), normals: new Float32Array([0, 0, 1, 0, 0, 1, 0, 0, 1]), uvs: new Float32Array([0, 0, 1, 0, 0.5, 1]), indices: new Uint16Array([0, 1, 2]), surfaceIndices: [1] });
    const occluder = meshBatch(tri(0.2));
    a.parts!.set(40, translate(ORIGIN, 0, 0), [ORIGIN, 0, 0], 0);
    a.parts!.set(41, translate(ORIGIN, 0, 0), [ORIGIN, 0, 0], 0);
    const SUNF = { sunDir: [0, 0, 1], sunColor: [0.5, 0.5, 0.5], ambient: [0.3, 0.3, 0.3] };
    frame(SUNF);
    a.invalidateGlState(); a.cache.resetFrame();
    gl.bindFramebuffer(gl.FRAMEBUFFER, dfb); gl.viewport(0, 0, 256, 256); gl.clearDepth(1); gl.depthMask(true); gl.clear(gl.DEPTH_BUFFER_BIT);
    gl.useProgram(sh.handle);
    gl.uniformMatrix4fv(gl.getUniformLocation(sh.handle, 'u_lightVP'), false, new Float32Array([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1]));
    a.invalidateGlState();
    const casterList = new Int32Array([PIPE_SHADOW, -1, 41, 0, occluder.firstIndex, occluder.count]);
    a.drawList(casterList, 1);
    e.err('shadow: caster draw');
    const map = new Float64Array([0.5, 0, 0, 0, 0, 0.5, 0, 0, 0, 0, 0.5, 0, 0.5, 0.5, 0.5, 1]);
    const drawGround = (on: boolean): Uint8Array => {
      gl.bindFramebuffer(gl.FRAMEBUFFER, null); gl.viewport(0, 0, W, H); gl.clearColor(0, 0, 0, 1); gl.clearDepth(1); gl.depthMask(true);
      gl.clear(gl.COLOR_BUFFER_BIT | gl.DEPTH_BUFFER_BIT | gl.STENCIL_BUFFER_BIT);
      a.invalidateGlState(); a.cache.resetFrame();
      a.setShadowReceiver(on ? { map, sun: [0, 0, 1], strength: 1, offset: 0, bias: 0.002 } : null); // no texture: the receiver samples the pass's own map
      a.drawList(new Int32Array([PIPE_MESH_OPAQUE, bucket4, 40, 0, bigGround.firstIndex, bigGround.count]), 1, undefined, true);
      e.err(`shadow: ground draw (receiver ${on ? 'on' : 'off'})`);
      const b = new Uint8Array(W * H * 4);
      gl.readPixels(0, 0, W, H, gl.RGBA, gl.UNSIGNED_BYTE, b);
      return b;
    };
    const [sx, sy] = toPix(0, -0.1), [lx, ly] = toPix(0.8, -0.5);
    const onBuf = drawGround(true), offBuf = drawGround(false);
    const inShadow = px(onBuf, sx, sy), litBeside = px(onBuf, lx, ly), offBehind = px(offBuf, sx, sy), offBeside = px(offBuf, lx, ly);
    const darker = inShadow[0] < litBeside[0] - TOL * 3;
    results.push({ name: 'shadow: acgl2 allocates its own map (a depth texture and a complete depth-only framebuffer)', samples: [], ok: complete });
    results.push({ name: 'shadow: a ground pixel behind the occluder is darker than one beside it (receiver on)', samples: [{ name: 'px', x: sx, y: sy, got: inShadow, want: litBeside, ok: darker }], ok: darker, note: `shadowed ${inShadow} lit ${litBeside}` });
    results.push({ name: 'shadow: the pixel beside the occluder is the receiver-off pixel (only the shadowed one changes)', samples: [], ok: near(litBeside, offBeside), note: `${litBeside} vs ${offBeside}` });
    results.push({ name: 'shadow: control - with the receiver off the pixel behind the occluder is as lit as the one beside it', samples: [], ok: near(offBehind, offBeside), note: `${offBehind} vs ${offBeside}` });
  }

  // 8b1. The soft shadow filter on the real GL: the shipped shSoft and shPlane in a program of their own, over synthetic depth maps.
  results.push(...softShadowCases());

  // 8b1b. The front door doll's instance (`Acgl2Init.family` 'viewport'): the same viewport picture as the whole family draws.
  results.push(...viewportFamilyCases(errors));

  // 8b2. Sun shadows on the passive grass, on the real GL: the grass program built WITH the vertex-stage receiver (one shadow-map tap at each blade's root) against the same program built without it.
  //      A flat grassland block, a side-on orthographic view of a 2 m x 2 m patch (cam 0.5 m above the ground, 1600 blades), the sun overhead. The shadow map is filled without any caster draw: cleared to
  //      depth 1 (everything lit) and its WEST half (x < the camera) scissor-cleared to depth 0 (a caster above everything there). Frames: R0 the receiver-less program (the parent's source), then the
  //      receiver program with the shadow off (must equal R0 byte for byte), with the map fully lit (must equal R0), and with the west half shadowed (the east half must still equal R0; the west half's
  //      blades darker), plus the control that a shadowed map with the receiver OFF changes nothing.
  {
    const BX = 100, BY = 100, CAMY = 20.5;
    const cam = [BX * 192 + 96, CAMY, BY * 192 + 96];
    const blockT: GrassBlockTerrain = { heights: new Array(81).fill(10), terrain: new Array(81).fill(1 << 2) }; // raw 10 * 2 m = 20 m, terrain type 1 (Grassland), no road bits
    const src: GrassTerrainSource = { grassTerrain: (bx, by) => (bx === BX && by === BY ? blockT : null), grassBuildingCell: () => false, grassGeneration: () => 1 };
    const shp = (a as unknown as { shadowPass: { ensureMap(n: number): boolean; mapFramebuffer: WebGLFramebuffer | null; enterWorld(): void; leave(): void; beginFrame(): void; setReceiver(r: { map: ArrayLike<number>; sun: ArrayLike<number>; strength: number; offset: number; bias: number } | null, cam: ArrayLike<number>): void } }).shadowPass;
    const inner = a as unknown as { executor: ConstructorParameters<typeof GrassPass>[0]['executor'] };
    const build = (receive: boolean, progs: GrassStyleProgram[]): { set: ProgramSet; pass: GrassPass; fail: string | null } => {
      const set = new ProgramSet(gl, a.caps, grassProgramSources(progs, receive));
      const fail = set.finish(); // blocks on the link
      const pass = new GrassPass({ gl, cache: a.cache, executor: inner.executor, field: new GrassField(), program: (n = 'grass') => set.programs.get(n) ?? null, bindFrame: () => { a.ubos!.bind(); a.lights!.bind(); } });
      return { set, pass, fail };
    };
    const made = shp.ensureMap(256);
    const dfb = shp.mapFramebuffer!;
    const fillMap = (westShadowed: boolean): void => {
      gl.bindFramebuffer(gl.FRAMEBUFFER, dfb); gl.viewport(0, 0, 256, 256);
      gl.disable(gl.SCISSOR_TEST); gl.depthMask(true); gl.clearDepth(1); gl.clear(gl.DEPTH_BUFFER_BIT);
      if (westShadowed) { gl.enable(gl.SCISSOR_TEST); gl.scissor(0, 0, 128, 256); gl.clearDepth(0); gl.clear(gl.DEPTH_BUFFER_BIT); gl.disable(gl.SCISSOR_TEST); }
    };
    // world -> map [0,1]^3: x' = x / 64 + 0.5, y' = z / 64 + 0.5 (world z is north), depth = 0.5 - (y - camY) / 64 (the sun above: larger depth is farther from it); f64, column-major
    const map = new Float64Array([1 / 64, 0, 0, 0, 0, 0, -1 / 64, 0, 0, 1 / 64, 0, 0, 0.5 - cam[0] / 64, 0.5 - cam[2] / 64, 0.5 + CAMY / 64, 1]);
    // shells are a layer of the ground itself (their height is a few cm): looked at from above (x east to screen x, z north to screen y, height to depth), the other looks side-on
    const TOP_DOWN = [0.5, 0, 0, 0, 0, 0, -0.25, 0, 0, 0.5, 0, 0, 0, 0, 0, 1]; // half scale: a 4 m window, 16 px a metre, so a shell's 1 m ground quads are 16 px wide
    const scene = { view: ident(), proj: ident(), sunDir: [0.3, 0.9, 0.3], sunColor: [0.8, 0.8, 0.8], ambient: [0.4, 0.4, 0.4], objectAmbientScale: 1, fog: null, outputSrgb: false, time: 0, hemi: false };
    const render = (p: { set: ProgramSet; pass: GrassPass }, receiver: boolean, shadowed: boolean | null, input: ReturnType<typeof grassInputForStyle>, isRecv: boolean): Uint8Array => {
      if (shadowed !== null) fillMap(shadowed);
      gl.bindFramebuffer(gl.FRAMEBUFFER, null); gl.viewport(0, 0, W, H); gl.clearColor(0, 0, 0, 1); gl.clearDepth(1); gl.depthMask(true);
      gl.clear(gl.COLOR_BUFFER_BIT | gl.DEPTH_BUFFER_BIT | gl.STENCIL_BUFFER_BIT);
      a.invalidateGlState(); a.cache.resetFrame();
      e.frame({ ...scene, view: input.style === 6 ? TOP_DOWN : ident() }, [0, 0, 0], cam); // the camera POSITION is the real one: the receiver adds it back to camera-relative positions (ShadowPass.setReceiver)
      shp.beginFrame();
      shp.setReceiver(receiver ? { map, sun: [0.3, 0.9, 0.3], strength: 1, offset: 0, bias: 0.002 } : null, cam); // the pass's own entry: the core's setShadowReceiver reads the camera of a beginFrame this smoke never runs
      p.pass.stage(input, cam, src);
      const spans = isRecv;
      if (spans) shp.enterWorld();
      try { p.pass.draw(0); } finally { if (spans) shp.leave(); }
      e.err(`grass shadow: draw (${isRecv ? 'receiver program' : 'plain program'}, receiver ${receiver ? 'on' : 'off'}, map ${shadowed === null ? 'kept' : shadowed ? 'west shadowed' : 'lit'})`);
      const b = new Uint8Array(W * H * 4);
      gl.readPixels(0, 0, W, H, gl.RGBA, gl.UNSIGNED_BYTE, b);
      return b;
    };
    const lum = (b: Uint8Array, x0: number, x1: number): { n: number; mean: number } => {
      let n = 0, sum = 0;
      for (let y = 0; y < H; y++) for (let x = x0; x < x1; x++) { const i = (y * W + x) * 4; const l = b[i] + b[i + 1] + b[i + 2]; if (l > 0) { n++; sum += l; } }
      return { n, mean: n ? sum / n : 0 };
    };
    const sameCols = (x: Uint8Array, y: Uint8Array, x0: number, x1: number): boolean => { for (let r = 0; r < H; r++) for (let c = x0; c < x1; c++) for (let k = 0; k < 4; k++) if (x[(r * W + c) * 4 + k] !== y[(r * W + c) * 4 + k]) return false; return true; };
    // every look the dev switch offers that draws through a different program: blades (0), thin blades (1), cards (5, 8), shells (6) and ground cover (the shipped look)
    for (const style of [0, 1, 5, 6, 8, GRASS_DEFAULT_STYLE]) {
      const input = grassInputForStyle(style, { ...GRASS_DEFAULTS, timeSec: 0 });
      input.density = 400; input.radiusM = 3; input.wind = 0; input.fadeFraction = 0.1; input.fadeBandM = 0.3; input.farDensity = 1;
      const progs = grassProgramsNeeded(input);
      const plain = build(false, progs), recv = build(true, progs);
      const tag = `style ${style} (${progs.join('+')})`;
      // a shell's shadow is taken at the corners of its ground quads and interpolated across each, so the unshadowed side starts one quad's width past the edge of the shadow; a blade's, at its own root
      // A card averages taps out to half its width plus GRASS_CARD_SHADOW_PAD_M from its root, and its pixels reach half its width plus its clump's lean (at most 0.16 m here) past the root: the unshadowed
      // side starts past all of that and half a map texel (the texel is 0.25 m here), at 32 px a metre.
      const cardW = grassStyleDef(style).cardWidthM;
      const eastFrom = progs.includes('grassShell') ? 32 + Math.ceil(grassStyleDef(style).shellGridM * 16) + 2
        : progs.includes('grassCard') || progs.includes('grassCover') ? 32 + Math.ceil((cardW / 2 + GRASS_CARD_SHADOW_PAD_M + 0.125 + cardW / 2 + 0.16) * 32) : 40;
      const linked = made && plain.fail === null && recv.fail === null;
      results.push({ name: `grass shadow ${tag}: both grass programs (without and with the vertex-stage receiver) link on this driver, and the map exists`, samples: [], ok: linked, note: `plain ${plain.fail ?? 'ok'}, receiver ${recv.fail ?? 'ok'}` });
      if (linked) {
        prime(a, plain.pass, input, cam, src); prime(a, recv.pass, input, cam, src);
        const r0 = render(plain, false, true, input, false); // the receiver-less program: what the grass was before (the map contents are irrelevant to it)
        const covered = lum(r0, 0, W);
        const offF = render(recv, false, true, input, true); // receiver program, shadow OFF this frame (the map west half IS shadowed: nothing may read it)
        const litF = render(recv, true, false, input, true);
        const shF = render(recv, true, true, input, true);
        const west0 = lum(r0, 0, 25), westS = lum(shF, 0, 25), east0 = lum(r0, eastFrom, W), eastS = lum(shF, eastFrom, W);
        results.push({ name: `grass shadow ${tag}: control - the scene draws blades (a frame of nothing would pass every identity check below)`, samples: [], ok: covered.n > 200 && west0.n > 50 && east0.n > 50, note: `${covered.n} blade pixels, ${west0.n} west, ${east0.n} east` });
        results.push({ name: `grass shadow ${tag}: shadows off - the receiver program is byte-identical to the receiver-less one, though the map holds a shadow`, samples: [], ok: eq(offF, r0) });
        results.push({ name: `grass shadow ${tag}: shadows on, nothing shadowed - the receiver program is byte-identical to the receiver-less one (a lit blade keeps its colour)`, samples: [], ok: eq(litF, r0) });
        results.push({ name: `grass shadow ${tag}: the unshadowed (east) half of a half-shadowed map is byte-identical to the receiver-less frame`, samples: [], ok: sameCols(shF, r0, eastFrom, W) && east0.n === eastS.n });
        const dark = westS.mean < west0.mean * 0.85 && westS.n === west0.n;
        results.push({ name: `grass shadow ${tag}: a blade under a caster is darker than the same blade unshadowed`, samples: [], ok: dark, note: `west blades mean ${west0.mean.toFixed(1)} -> ${westS.mean.toFixed(1)} (${westS.n} px)` });
      }
      plain.pass.dispose(); recv.pass.dispose(); plain.set.dispose(); recv.set.dispose();
    }
  }

  // 8b2b. Grass distance rule (P9), on the real GL: the grass lattice, its draw radius and its edge fade are measured from the CHARACTER (`stage`'s anchor), not the camera, while every blade stays at its world place.
  //       The same flat grassland block and 2 m x 2 m patch as 8b2 (identity view: camera-relative x, z in metres are the clip coordinates), radius 3 m, no thinning, the fade starting at 2.7 m. Frames: C0 no anchor
  //       (the camera is the centre: the patch is full of blades); C1 the character 0.4 m from the camera (the patch is still inside its radius: the SAME blades at the same world places, so the frame must be byte-identical
  //       to C0 - a build that drew them at the centre-relative place, forgetting the offset, shifts them); C2 the camera ON the character (byte-identical to C0); C3 the character 6 m east (the patch is 5 to 7 m from it,
  //       outside its radius: nothing may draw - a camera-radial radius would draw the whole patch); C4 the character 2.5 m east (blades only where within 3 m of it: none in the patch's western fifth, blades in its eastern half).
  {
    const BX = 100, BY = 100, CAMY = 20.5;
    const cam = [BX * 192 + 96, CAMY, BY * 192 + 96];
    const blockT: GrassBlockTerrain = { heights: new Array(81).fill(10), terrain: new Array(81).fill(1 << 2) };
    const src: GrassTerrainSource = { grassTerrain: (bx, by) => (bx === BX && by === BY ? blockT : null), grassBuildingCell: () => false, grassGeneration: () => 1 };
    const inner = a as unknown as { executor: ConstructorParameters<typeof GrassPass>[0]['executor'] };
    const TOP_DOWN = [0.5, 0, 0, 0, 0, 0, -0.25, 0, 0, 0.5, 0, 0, 0, 0, 0, 1];
    const scene = { view: ident(), proj: ident(), sunDir: [0.3, 0.9, 0.3], sunColor: [0.8, 0.8, 0.8], ambient: [0.4, 0.4, 0.4], objectAmbientScale: 1, fog: null, outputSrgb: false, time: 0, hemi: false };
    for (const style of [0, 1, 5, 6, 8, GRASS_DEFAULT_STYLE]) {
      const input = grassInputForStyle(style, { ...GRASS_DEFAULTS, timeSec: 0 });
      input.density = 400; input.radiusM = 3; input.wind = 0; input.fadeFraction = 0.1; input.fadeBandM = 0.3; input.farDensity = 1;
      const progs = grassProgramsNeeded(input);
      const set = new ProgramSet(gl, a.caps, grassProgramSources(progs, false));
      const fail = set.finish();
      const pass = new GrassPass({ gl, cache: a.cache, executor: inner.executor, field: new GrassField(), program: (n = 'grass') => set.programs.get(n) ?? null, bindFrame: () => { a.ubos!.bind(); a.lights!.bind(); } });
      const tag = `style ${style} (${progs.join('+')})`;
      results.push({ name: `grass distance ${tag}: the grass programs link on this driver`, samples: [], ok: fail === null, note: fail ?? 'ok' });
      if (fail === null) {
        const render = (dx: number, dz: number | null): Uint8Array => {
          gl.bindFramebuffer(gl.FRAMEBUFFER, null); gl.viewport(0, 0, W, H); gl.clearColor(0, 0, 0, 1); gl.clearDepth(1); gl.depthMask(true);
          gl.clear(gl.COLOR_BUFFER_BIT | gl.DEPTH_BUFFER_BIT | gl.STENCIL_BUFFER_BIT);
          a.invalidateGlState(); a.cache.resetFrame();
          e.frame({ ...scene, view: input.style === 6 ? TOP_DOWN : ident() }, [0, 0, 0], cam);
          pass.stage(input, Float64Array.from(cam), src, dz === null ? undefined : Float64Array.from([cam[0] + dx, cam[1] - 0.5, cam[2] + dz]));
          pass.draw(0);
          e.err(`grass distance ${tag}: draw (character offset ${dz === null ? 'none' : `${dx}, ${dz}`})`);
          const b = new Uint8Array(W * H * 4);
          gl.readPixels(0, 0, W, H, gl.RGBA, gl.UNSIGNED_BYTE, b);
          return b;
        };
        prime(a, pass, input, Float64Array.from(cam), src);
        const count = (b: Uint8Array, x0: number, x1: number): number => { let n = 0; for (let y = 0; y < H; y++) for (let x = x0; x < x1; x++) { const i = (y * W + x) * 4; if (b[i] + b[i + 1] + b[i + 2] > 0) n++; } return n; };
        const c0 = render(0, null), c1 = render(0.4, 0.1), c2 = render(0, 0), c3 = render(6, 0), c4 = render(2.5, 0);
        const n0 = count(c0, 0, W);
        results.push({ name: `grass distance ${tag}: control - with no anchor the scene draws blades (a frame of nothing would pass the identity checks)`, samples: [], ok: n0 > 200, note: `${n0} blade pixels` });
        // The rise band reaches the shader: with a band far wider than the radius every blade is barely out of the ground, so the same scene draws a small share of the pixels (the shell has no rise).
        if (style !== 6) {
          input.fadeBandM = 30; const low = count(render(0, null), 0, W); input.fadeBandM = 0.3;
          results.push({ name: `grass distance ${tag}: a 30 m rise band over a 3 m radius leaves every blade barely risen (the band reaches the program)`, samples: [], ok: low < n0 * 0.35, note: `${low} against ${n0} pixels` });
        }
        results.push({ name: `grass distance ${tag}: the camera on the character is byte-identical to no anchor`, samples: [], ok: eq(c2, c0) });
        // (a shell's upper layers fade by their own distance from the centre, which a 0.4 m shift does change: the shell is checked by the other frames only)
        if (style !== 6) results.push({ name: `grass distance ${tag}: a character 0.4 m from the camera draws the same blades at the same world places (byte-identical to no anchor)`, samples: [], ok: eq(c1, c0), note: `${count(c1, 0, W)} blade pixels vs ${n0}` });
        results.push({ name: `grass distance ${tag}: a character 6 m east (the patch is outside its radius) draws nothing in the patch`, samples: [], ok: count(c3, 0, W) === 0, note: `${count(c3, 0, W)} blade pixels` });
        // 2.5 m east: the patch's x in [-1, 1] m is 1.5 to 3.5 m from the character, so blades stop at x = -0.5 (distance 3): the west fifth of the window (screen columns 0..12 side-on; 0..W/4 top-down) is bare, the east half is not
        const west = count(c4, 0, Math.floor(W * 0.2)), east = count(c4, W / 2, W);
        results.push({ name: `grass distance ${tag}: a character 2.5 m east draws blades only within its radius: the western fifth of the patch is bare and the eastern half is not`, samples: [], ok: west === 0 && east > 50, note: `west ${west}, east ${east}` });
      }
      pass.dispose(); set.dispose();
    }
  }

  // 8b2c. The lamp, torch and weapon light on the grass (shaders/grass.ts GLSL_GRASS_GLOW), on the real GL: the shipped grass programs against the same programs with the glow edits undone (preGlowGrass:
  //       the grass before). The flat grassland block and the patch of 8b2, no sun shadow, one warm lamp 0.5 m above the ground at the patch's west edge, beside the front row (under the identity view it hides the blades behind; the shells are seen from above), with a 1 m range, so it reaches the west side only.
  //       Frames: before (its program has no Lights block), after with no glow light (byte-identical), after with the lamp: the west blades brighter and redder, the east side byte-identical.
  {
    const BX = 100, BY = 100, CAMY = 20.5;
    const cam = [BX * 192 + 96, CAMY, BY * 192 + 96];
    const blockT: GrassBlockTerrain = { heights: new Array(81).fill(10), terrain: new Array(81).fill(1 << 2) };
    const src: GrassTerrainSource = { grassTerrain: (bx, by) => (bx === BX && by === BY ? blockT : null), grassBuildingCell: () => false, grassGeneration: () => 1 };
    const inner = a as unknown as { executor: ConstructorParameters<typeof GrassPass>[0]['executor'] };
    const TOP_DOWN = [0.5, 0, 0, 0, 0, 0, -0.25, 0, 0, 0.5, 0, 0, 0, 0, 0, 1]; // shells, as in 8b2
    const scene = { view: ident(), proj: ident(), sunDir: [0.3, 0.9, 0.3], sunColor: [0.1, 0.1, 0.1], ambient: [0.2, 0.2, 0.2], objectAmbientScale: 1, fog: null, outputSrgb: true, time: 0, hemi: false }; // display values: a night scene in linear 8 bit is 1 or 2 steps above black
    for (const style of [0, 1, 5, 6, 8, GRASS_DEFAULT_STYLE]) {
      const input = grassInputForStyle(style, { ...GRASS_DEFAULTS, timeSec: 0 });
      input.density = 400; input.radiusM = 3; input.wind = 0; input.fadeFraction = 0.1; input.fadeBandM = 0.3; input.farDensity = 1;
      const progs = grassProgramsNeeded(input);
      const tag = `style ${style} (${progs.join('+')})`;
      const build = (before: boolean): { set: ProgramSet; pass: GrassPass; fail: string | null } => {
        // ground cover's lamp light is in its capture: "before" is that program without the one line; its draw and picture programs have no glow to undo
        const unlit = (p: ProgramSource): ProgramSource => (p.name === 'grassCover' || p.name === 'grassBake' ? p : { ...p, vertex: p.name === 'grassPlace' ? without(p.vertex, CAPTURE_GLOW_LINE) : preGlowGrass(p.vertex) });
        const set = new ProgramSet(gl, a.caps, grassProgramSources(progs, false).map((p) => (before ? unlit(p) : p)));
        const fail = set.finish();
        const pass = new GrassPass({ gl, cache: a.cache, executor: inner.executor, field: new GrassField(), program: (n = 'grass') => set.programs.get(n) ?? null, bindFrame: () => { a.ubos!.bind(); a.lights!.bind(); } });
        return { set, pass, fail };
      };
      const render = (p: { pass: GrassPass }, lamp: boolean): Uint8Array => {
        gl.bindFramebuffer(gl.FRAMEBUFFER, null); gl.viewport(0, 0, W, H); gl.clearColor(0, 0, 0, 1); gl.clearDepth(1); gl.depthMask(true);
        gl.clear(gl.COLOR_BUFFER_BIT | gl.DEPTH_BUFFER_BIT | gl.STENCIL_BUFFER_BIT);
        a.invalidateGlState(); a.cache.resetFrame();
        e.frame({ ...scene, view: style === 6 ? TOP_DOWN : ident() }, [0, 0, 0], cam);
        a.lightTable.reset(cam);
        if (lamp) a.lightTable.addGlow(cam[0] - 1, 20.5, cam[2] - 1, 3, 1.5, 0.5, 1);
        a.lights!.update(a.lightTable);
        p.pass.stage(input, cam, src, [cam[0] + 1.5, cam[1], cam[2]]); // the character 1.5 m east of the camera: a root taken from the lattice centre and not from the camera would light the wrong side
        p.pass.draw(0);
        e.err(`grass glow ${tag}: draw (lamp ${lamp ? 'on' : 'off'})`);
        const b = new Uint8Array(W * H * 4);
        gl.readPixels(0, 0, W, H, gl.RGBA, gl.UNSIGNED_BYTE, b);
        return b;
      };
      // Mean red and blue of the blade pixels in a column range.
      const mean = (b: Uint8Array, x0: number, x1: number): { n: number; r: number; b: number } => {
        let n = 0, rr = 0, bb = 0;
        for (let y = 0; y < H; y++) for (let x = x0; x < x1; x++) { const i = (y * W + x) * 4; if (b[i] + b[i + 1] + b[i + 2] > 0) { n++; rr += b[i]; bb += b[i + 2]; } }
        return { n, r: n ? rr / n : 0, b: n ? bb / n : 0 };
      };
      const eastEqual = (x: Uint8Array, y: Uint8Array, x0: number): boolean => { for (let r = 0; r < H; r++) for (let c = x0; c < W; c++) for (let k = 0; k < 4; k++) if (x[(r * W + c) * 4 + k] !== y[(r * W + c) * 4 + k]) return false; return true; };
      const before = build(true), after = build(false);
      const linked = before.fail === null && after.fail === null;
      results.push({ name: `grass glow ${tag}: the grass programs link on this driver, before and after`, samples: [], ok: linked, note: `before ${before.fail ?? 'ok'}, after ${after.fail ?? 'ok'}` });
      if (linked) {
        prime(a, before.pass, input, cam, src); prime(a, after.pass, input, cam, src);
        // The lamp reaches roots up to 0.87 m east of itself, i.e. x < -0.13 m. East of that by a tuft's width and lean (a shell: by one ground quad) no pixel belongs to a lit instance.
        const eastFrom = progs.includes('grassShell') ? 32 + Math.ceil(grassStyleDef(style).shellGridM * 16) + 2 : 32 + Math.ceil((grassStyleDef(style).cardWidthM / 2 + 0.2) * 32);
        const b0 = render(before, true), off = render(after, false), on = render(after, true);
        const w0 = mean(b0, 0, 25), w1 = mean(on, 0, 25), e0 = mean(b0, eastFrom, W);
        results.push({ name: `grass glow ${tag}: control - blades on both sides of the scene`, samples: [], ok: w0.n > 30 && e0.n > 30, note: `${w0.n} west, ${e0.n} east (from column ${eastFrom})` });
        results.push({ name: `grass glow ${tag}: no glow light - byte-identical to the grass before`, samples: [], ok: eq(off, b0) });
        results.push({ name: `grass glow ${tag}: the lamp brightens the blades in its range, red most (its colour)`, samples: [], ok: w1.n === w0.n && w1.r > w0.r * 1.15 && w1.r / w0.r > w1.b / Math.max(w0.b, 0.001), note: `west mean red ${w0.r.toFixed(1)} -> ${w1.r.toFixed(1)}, blue ${w0.b.toFixed(1)} -> ${w1.b.toFixed(1)}` });
        results.push({ name: `grass glow ${tag}: past the lamp's range the blades are byte-identical to the grass before`, samples: [], ok: eastEqual(on, b0, eastFrom) });
      }
      before.pass.dispose(); after.pass.dispose(); before.set.dispose(); after.set.dispose();
    }
    a.lightTable.reset(CAM); a.lights!.update(a.lightTable);
  }

  // 8b3. Grass placement over the DRAWN ground, on the real GL (shaders/grassGround.ts): the grass programs read the land's own per-cell layer texture (RGBA32UI), alpha-map array and block-offset texture.
  //      One block of flat land seen obliquely from the south: vertex columns 0..3 are Grassland, 4..8 BarrenRock, so cells 0..2 are grass, cells 4..7 are rock, and cell 3 (screen x 16..48 of 64) is a BLEND
  //      cell (corners grass, rock, rock, grass) whose overlay is a rock layer laid over the grass base by the alpha map. The planner is the land's own (`buildTerrainGeometry` over a synthetic
  //      TexMerge), the words are remapped to array layers as the World does, and the alpha map is made constant: opacity 1 (the cell is DRAWN as rock), 0 (drawn as grass), 0.5. The old placement
  //      (the bilinear vertex densities: `grassBlockSlot` absent) grows blades across the whole blend cell whatever the alpha map says: the control that the scene can show the fault.
  {
    const BX = 100, BY = 100, CAMY = 20.5, SCALE = 1 / 24;
    const cam = [BX * 192 + 84, CAMY, BY * 192 + 96];
    const type = (c: number): number => (c <= 3 ? 1 : 13); // 13 SedimentaryRock: a bare type
    const heights = new Array<number>(81).fill(10), terrain = new Array<number>(81);
    for (let c = 0; c < 9; c++) for (let r = 0; r < 9; r++) terrain[c * 9 + r] = type(c) << 2;
    const blockT: GrassBlockTerrain = { heights, terrain };
    const idOfBlock = ((BX << 24) | (BY << 16) | 0xffff) >>> 0;
    const texMerge = {
      baseTexSize: 4,
      terrainDesc: [{ terrainType: 1, terrainTex: { texGID: 0x05000001 } }, { terrainType: 13, terrainTex: { texGID: 0x05000002 } }],
      cornerTerrainMaps: [{ tCode: 8, texGID: 0x05000010 }], sideTerrainMaps: [{ tCode: 9, texGID: 0x05000011 }], roadMaps: [],
    } as never;
    const built = buildTerrainGeometry({ landblockId: idOfBlock, heights, terrain }, retailBlockLod(0, 0), texMerge);
    remapLayers(built.words, 64, new Map([[0x05000001, 1], [0x05000002, 2]]), new Map([[0x05000010, 1], [0x05000011, 2]]));
    const blendCell = 3 * 8 + 4; // col 3, row 4: the cell under the camera
    const header = built.words[blendCell * 8];
    const hasOverlay = ((header >>> 6) & 7) !== 0;
    const baseOf = (c: number): number => built.words[(c * 8 + 4) * 8] & 31;
    results.push({ name: 'grass placement: control - the land\'s planner gives the blend cell a rock overlay over a grass base, and the plain cells their own type', samples: [], ok: hasOverlay && baseOf(3) === 1 && baseOf(1) === 1 && baseOf(5) === 13, note: `header 0x${header.toString(16)}, base types ${baseOf(1)} ${baseOf(3)} ${baseOf(5)}` });
    // textures: the alpha-map array (2 layers of 4 x 4, alpha constant per frame), the cell-layer texture (slot 0), and the block-offset texture through the Frame update (side 8 in w)
    const alphaTex = gl.createTexture()!;
    a.cache.unpackDefaults();
    a.cache.bindTextureArray(4, alphaTex);
    gl.texStorage3D(gl.TEXTURE_2D_ARRAY, 1, gl.RGBA8, 4, 4, 2);
    gl.texParameteri(gl.TEXTURE_2D_ARRAY, gl.TEXTURE_MIN_FILTER, gl.LINEAR); gl.texParameteri(gl.TEXTURE_2D_ARRAY, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D_ARRAY, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE); gl.texParameteri(gl.TEXTURE_2D_ARRAY, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    const setAlpha = (alpha: number): void => { // the alpha channel the land reads as 1 - opacity
      const img = new Uint8Array(4 * 4 * 2 * 4).fill(255);
      for (let i = 0; i < 4 * 4 * 2; i++) img[i * 4 + 3] = alpha;
      a.cache.unpackDefaults(); a.cache.bindTextureArray(4, alphaTex); gl.activeTexture(gl.TEXTURE0 + 4);
      gl.texSubImage3D(gl.TEXTURE_2D_ARRAY, 0, 0, 0, 0, 4, 4, 2, gl.RGBA, gl.UNSIGNED_BYTE, img);
    };
    const cellsTex = gl.createTexture()!;
    a.cache.unpackDefaults();
    a.cache.bindTexture2D(5, cellsTex); gl.activeTexture(gl.TEXTURE0 + 5);
    gl.texStorage2D(gl.TEXTURE_2D, 1, gl.RGBA32UI, CELL_TEXELS_PER_ROW, 1);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST); gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST);
    const row = new Uint32Array(CELL_TEXELS_PER_ROW * 4); row.set(built.words);
    gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, 0, CELL_TEXELS_PER_ROW, 1, gl.RGBA_INTEGER, gl.UNSIGNED_INT, row);
    e.err('grass placement: textures');
    const withLand: GrassTerrainSource = { grassTerrain: (bx, by) => (bx === BX && by === BY ? blockT : null), grassBuildingCell: () => false, grassGeneration: () => 1, grassBlockSlot: (bx, by) => (bx === BX && by === BY ? 0 : -1) };
    const oldWay: GrassTerrainSource = { grassTerrain: withLand.grassTerrain, grassBuildingCell: () => false, grassGeneration: () => 1 };
    // 45 degrees from the south, orthographic: x east to screen x; screen y = SCALE * (z cos + y sin); depth k * (z sin - y cos) (a crossed card is vertical, so a straight-down view would not show it)
    const C45 = Math.SQRT1_2, K = 1 / 40;
    const VIEW = [SCALE, 0, 0, 0, 0, SCALE * C45, -K * C45, 0, 0, SCALE * C45, K * C45, 0, 0, 0, 0, 1];
    const scene = { view: VIEW, proj: ident(), sunDir: [0.3, 0.9, 0.3], sunColor: [0.8, 0.8, 0.8], ambient: [0.4, 0.4, 0.4], objectAmbientScale: 1, fog: null, outputSrgb: false, time: 0, hemi: false };
    const inner = a as unknown as { executor: ConstructorParameters<typeof GrassPass>[0]['executor'] };
    const regions = (b: Uint8Array): { west: number; blend: number; east: number } => {
      const out = { west: 0, blend: 0, east: 0 };
      for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) { const i = (y * W + x) * 4; if (b[i] + b[i + 1] + b[i + 2] > 0) { if (x < 16) out.west++; else if (x < 48) out.blend++; else out.east++; } }
      return out;
    };
    for (const style of [0, 5, 8, GRASS_DEFAULT_STYLE]) {
      const input = grassInputForStyle(style, { ...GRASS_DEFAULTS, timeSec: 0 });
      input.density = 3; input.radiusM = 40; input.wind = 0; input.fadeFraction = 0.05; input.fadeBandM = 2; input.farDensity = 1;
      if (style === 0) { input.widthM = 0.5; input.heightM = 0.6; } // fat blades: at 0.75 m a pixel a 6 cm blade would hardly cover one
      const progs = grassProgramsNeeded(input);
      // ground cover also puts stones and dry tufts on bare rock: this scenario asks where the GRASS stands, so that look is switched off by its own one value (the planting cases of acgl2-smoke-cover-looks.ts cover it on)
      const sources = grassProgramSources(progs, false).map((p) => (p.name === 'grassPlace' ? grassOnly(p) : p));
      const set = new ProgramSet(gl, a.caps, sources);
      const fail = set.finish();
      const tag = `style ${style} (${progs.join('+')})`;
      results.push({ name: `grass placement ${tag}: the grass programs that read the land's textures link on this driver`, samples: [], ok: fail === null, note: fail ?? 'ok' });
      if (fail !== null) { set.dispose(); continue; }
      const draw = (src: GrassTerrainSource, alpha: number): { west: number; blend: number; east: number } => {
        setAlpha(alpha);
        const field = new GrassField();
        const pass = new GrassPass({
          gl, cache: a.cache, executor: inner.executor, field, program: (n = 'grass') => set.programs.get(n) ?? null,
          bindFrame: () => { a.ubos!.bind(); a.lights!.bind(); a.cache.bindTextureArray(4, alphaTex); a.cache.bindTexture2D(5, cellsTex); },
        });
        prime(a, pass, input, cam, src);
        gl.bindFramebuffer(gl.FRAMEBUFFER, null); gl.viewport(0, 0, W, H); gl.clearColor(0, 0, 0, 1); gl.clearDepth(1); gl.depthMask(true);
        gl.clear(gl.COLOR_BUFFER_BIT | gl.DEPTH_BUFFER_BIT | gl.STENCIL_BUFFER_BIT);
        a.invalidateGlState(); a.cache.resetFrame();
        a.ubos!.update({ ...FRAME_DEFAULTS, ...scene } as never, [BX * 192, 0, BY * 192], 1, cam, [8]);
        pass.stage(input, cam, src);
        pass.draw(0);
        e.err(`grass placement ${tag}: draw`);
        const b = new Uint8Array(W * H * 4);
        gl.readPixels(0, 0, W, H, gl.RGBA, gl.UNSIGNED_BYTE, b);
        pass.dispose();
        return regions(b);
      };
      const drawnRock = draw(withLand, 0);     // alpha 0 = opacity 1: the blend cell is DRAWN as rock
      const drawnGrass = draw(withLand, 255);  // alpha 255 = opacity 0: the overlay is invisible, the blend cell is DRAWN as grass
      const half = draw(withLand, 128);        // opacity about 0.5
      const old = draw(oldWay, 0);             // no slot: the old bilinear vertex density, whatever the alpha map says
      const note = `rock-drawn ${JSON.stringify(drawnRock)} grass-drawn ${JSON.stringify(drawnGrass)} half ${JSON.stringify(half)} old ${JSON.stringify(old)}`;
      results.push({ name: `grass placement ${tag}: control - blades grow on the plain grass cells and the scene is not empty`, samples: [], ok: drawnRock.west > 40 && drawnGrass.west > 40, note });
      results.push({ name: `grass placement ${tag}: no blade over the plain rock cells`, samples: [], ok: drawnRock.east === 0 && drawnGrass.east === 0, note });
      results.push({ name: `grass placement ${tag}: no blade over a blend cell the land DRAWS as rock (alpha map opacity 1)`, samples: [], ok: drawnRock.blend === 0, note });
      results.push({ name: `grass placement ${tag}: the same cell drawn as grass (opacity 0) grows blades, at least a third of the plain cells' density per pixel width`, samples: [], ok: drawnGrass.blend > (drawnGrass.west * 32) / 16 / 3, note });
      results.push({ name: `grass placement ${tag}: a half-covered blend cell is thinned: between none and the drawn-as-grass count`, samples: [], ok: half.blend < drawnGrass.blend * 0.5 && half.blend >= 0, note });
      results.push({ name: `grass placement ${tag}: positive control - the old placement (no slot) grows blades over the cell the land draws as rock`, samples: [], ok: old.blend > 20 && old.blend > drawnRock.blend, note });
      set.dispose();
    }
  }

  // 8b4. Grass placement against the land's OWN cell decode, a non-constant alpha map and every rotation (shaders/land.ts GLSL_LAND_LAYER_DECODE is shared by the land fragment and the grass).
  //      One flat block of rock (plain cells: base type 13, no overlay). Test cells carry hand-written layer words that DISAGREE with the vertices (three grass corners, one rock: the old bilinear placement grows
  //      blades over the whole cell), so only the words and the alpha map decide where blades grow: a rock base with a grass overlay in slot 0, 1 or 2 laid by a horizontal RAMP alpha map at rotations 0..3
  //      (opacity 1 - u: grass on the side the rotation maps to low u), and a grass base with a road layer (slot 0) whose ramp leaves grass on the far side. The grass side is predicted on the CPU from the
  //      same tables (landOverlayUvJs: LAND_UV / SW_C / SE_C / NW_C) and the ramp; the blades must be on that half and few on the opposite one. Control: the same cell with its rotation field changed by two
  //      puts the blades on the OTHER half, so a wrong rotation, slot or table entry cannot pass.
  {
    const BX = 100, BY = 100, CAMY = 20.5, SCALE = 1 / 24;
    const heights = new Array<number>(81).fill(10), terrain = new Array<number>(81).fill(13 << 2);
    const cells = [
      { name: 'overlay slot 0 rot 0', cx: 1, cy: 1, kind: 'overlay', slot: 0, rot: 0, axis: 0 },
      { name: 'overlay slot 1 rot 1 (v ramp)', cx: 4, cy: 1, kind: 'overlay', slot: 1, rot: 1, axis: 1 },
      { name: 'overlay slot 2 rot 2 (v ramp)', cx: 1, cy: 4, kind: 'overlay', slot: 2, rot: 2, axis: 1 },
      { name: 'overlay slot 0 rot 3', cx: 4, cy: 4, kind: 'overlay', slot: 0, rot: 3, axis: 0 },
      { name: 'road layer slot 0 rot 0', cx: 6, cy: 6, kind: 'road', slot: 0, rot: 0, axis: 0 },
      { name: 'overlay slot 0 rot 1 (v ramp)', cx: 1, cy: 6, kind: 'overlay', slot: 0, rot: 1, axis: 1 },
      { name: 'overlay slot 1 rot 3 (v ramp)', cx: 6, cy: 1, kind: 'overlay', slot: 1, rot: 3, axis: 1 },
    ] as const;
    for (const c of cells) { // three grass corners and one more (rock, or a second grass type for the road cell): not plain, and the old placement sees mostly grass
      terrain[c.cx * 9 + c.cy] = 1 << 2; terrain[(c.cx + 1) * 9 + c.cy] = 1 << 2; terrain[c.cx * 9 + c.cy + 1] = 1 << 2;
      terrain[(c.cx + 1) * 9 + c.cy + 1] = (c.kind === 'road' ? 3 : 13) << 2;
    }
    const blockT: GrassBlockTerrain = { heights, terrain };
    const wordsFor = (flip: number): Uint32Array => {
      const row = new Uint32Array(CELL_TEXELS_PER_ROW * 4);
      for (let i = 0; i < 64; i++) row[i * 8] = 13; // every cell: base type 13, nothing else
      for (const c of cells) {
        const o = (c.cx * 8 + c.cy) * 8;
        const rot = (c.rot + flip) & 3;
        if (c.kind === 'overlay') {
          row[o] = 13 | (1 << (6 + c.slot)) | (rot << (12 + 2 * c.slot));
          row[o + 1 + (c.slot === 2 ? 1 : 0)] |= c.slot === 1 ? 2 << 16 : 2;   // overlay texture layer 2 (slot 0: t0.y low, 1: t0.y high, 2: t0.z low)
          row[o + 3] = 1 | ((c.slot === 0 ? 1 : c.slot === 1 ? 1 << 5 : 1 << 10) << 16); // base layer 1; overlay terrain type 1 (grass) in the slot's 5 bits
          row[o + 4 + (c.slot === 2 ? 1 : 0)] |= (c.axis + 1) << (c.slot === 1 ? 16 : 0);     // alpha-map layer + 1: layer 0 is the u ramp, layer 1 the v ramp: slot 0: t1.x low, 1: t1.x high, 2: t1.y low
        } else {
          row[o] = 1 | (1 << 9) | (rot << 18);       // grass base, road slot 0 used, its rotation
          row[o + 2] = 3 << 16;                       // road texture layer 3 (t0.z high half)
          row[o + 3] = 1;                             // base layer 1
          row[o + 5] = (c.axis + 1) << 16;            // road alpha-map layer + 1 (t1.y high half): the ramp
        }
      }
      return row;
    };
    const alphaTex = gl.createTexture()!;
    a.cache.unpackDefaults();
    a.cache.bindTextureArray(4, alphaTex);
    gl.texStorage3D(gl.TEXTURE_2D_ARRAY, 1, gl.RGBA8, 16, 16, 2);
    gl.texParameteri(gl.TEXTURE_2D_ARRAY, gl.TEXTURE_MIN_FILTER, gl.LINEAR); gl.texParameteri(gl.TEXTURE_2D_ARRAY, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D_ARRAY, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE); gl.texParameteri(gl.TEXTURE_2D_ARRAY, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    const ramp = (u: number): number => Math.round(255 * u);          // the alpha channel the land reads as 1 - opacity: alpha = u, so opacity = 1 - u
    {
      const img = new Uint8Array(16 * 16 * 2 * 4).fill(255);
      for (let l = 0; l < 2; l++) for (let y = 0; y < 16; y++) for (let x = 0; x < 16; x++) img[((l * 16 + y) * 16 + x) * 4 + 3] = ramp(((l === 0 ? x : y) + 0.5) / 16); // layer 0: alpha = u (varies with x), layer 1: alpha = v (varies with y)
      a.cache.unpackDefaults(); a.cache.bindTextureArray(4, alphaTex); gl.activeTexture(gl.TEXTURE0 + 4);
      gl.texSubImage3D(gl.TEXTURE_2D_ARRAY, 0, 0, 0, 0, 16, 16, 2, gl.RGBA, gl.UNSIGNED_BYTE, img);
    }
    const cellsTex = gl.createTexture()!;
    a.cache.unpackDefaults();
    a.cache.bindTexture2D(5, cellsTex); gl.activeTexture(gl.TEXTURE0 + 5);
    gl.texStorage2D(gl.TEXTURE_2D, 1, gl.RGBA32UI, CELL_TEXELS_PER_ROW, 1);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST); gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST);
    const upload = (flip: number): void => { a.cache.unpackDefaults(); a.cache.bindTexture2D(5, cellsTex); gl.activeTexture(gl.TEXTURE0 + 5); gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, 0, CELL_TEXELS_PER_ROW, 1, gl.RGBA_INTEGER, gl.UNSIGNED_INT, wordsFor(flip)); };
    e.err('grass placement ramp: textures');
    const src: GrassTerrainSource = { grassTerrain: (bx, by) => (bx === BX && by === BY ? blockT : null), grassBuildingCell: () => false, grassGeneration: () => 1, grassBlockSlot: (bx, by) => (bx === BX && by === BY ? 0 : -1) };
    const oldWay: GrassTerrainSource = { grassTerrain: src.grassTerrain, grassBuildingCell: () => false, grassGeneration: () => 1 };
    const C45 = Math.SQRT1_2, K = 1 / 40;
    const VIEW = [SCALE, 0, 0, 0, 0, SCALE * C45, -K * C45, 0, 0, SCALE * C45, K * C45, 0, 0, 0, 0, 1];
    const scene = { view: VIEW, proj: ident(), sunDir: [0.3, 0.9, 0.3], sunColor: [0.8, 0.8, 0.8], ambient: [0.4, 0.4, 0.4], objectAmbientScale: 1, fog: null, outputSrgb: false, time: 0, hemi: false };
    const inner = a as unknown as { executor: ConstructorParameters<typeof GrassPass>[0]['executor'] };
    // The CPU opacity of the layer at a cell-fraction probe: the ramp's alpha at the rotated map coordinate (alpha = u), opacity = 1 - u; the grass COVER is the overlay's opacity (rock base, grass overlay)
    // or one minus the road's opacity (grass base).
    const coverAt = (kind: string, rot: number, axis: number, abx: number, aby: number): number => { const op = 1 - landOverlayUvJs(rot, abx, aby)[axis]!; return kind === 'road' ? 1 - op : op; };
    const probes = { west: [0.25, 0.5], east: [0.75, 0.5], south: [0.5, 0.25], north: [0.5, 0.75] } as const;
    type Half = keyof typeof probes;
    const halfOf = (b: Uint8Array): Record<Half, number> => { // blade pixels per half of the centre cell (x 16..48, y about H / 2 +- 11), a 2 pixel band about each midline left out
      const out: Record<Half, number> = { west: 0, east: 0, south: 0, north: 0 };
      const cy = H / 2, hh = 11;
      for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) {
        const i = (y * W + x) * 4;
        if (b[i] + b[i + 1] + b[i + 2] === 0 || x < 16 || x >= 48 || y < cy - hh || y >= cy + hh) continue;
        if (x < 30) out.west++; else if (x >= 34) out.east++;
        if (y < cy - 2) out.south++; else if (y >= cy + 2) out.north++;
      }
      return out;
    };
    for (const style of [0, 5, 8, GRASS_DEFAULT_STYLE]) {
      const input = grassInputForStyle(style, { ...GRASS_DEFAULTS, timeSec: 0 });
      input.density = 3; input.radiusM = 40; input.wind = 0; input.fadeFraction = 0.05; input.fadeBandM = 2; input.farDensity = 1;
      if (style === 0) { input.widthM = 0.5; input.heightM = 0.6; }
      const progs = grassProgramsNeeded(input);
      const set = new ProgramSet(gl, a.caps, grassProgramSources(progs, false));
      const fail = set.finish();
      const tag = `style ${style} (${progs.join('+')})`;
      if (fail !== null) { results.push({ name: `grass placement ramp ${tag}: programs link`, samples: [], ok: false, note: fail }); set.dispose(); continue; }
      const drawCell = (c: { cx: number; cy: number }, terr: GrassTerrainSource, flip: number): Record<Half, number> => {
        upload(flip);
        const cam = [BX * 192 + (c.cx + 0.5) * 24, CAMY, BY * 192 + (c.cy + 0.5) * 24];
        const field = new GrassField();
        const pass = new GrassPass({
          gl, cache: a.cache, executor: inner.executor, field, program: (n = 'grass') => set.programs.get(n) ?? null,
          bindFrame: () => { a.ubos!.bind(); a.lights!.bind(); a.cache.bindTextureArray(4, alphaTex); a.cache.bindTexture2D(5, cellsTex); },
        });
        prime(a, pass, input, cam, terr);
        gl.bindFramebuffer(gl.FRAMEBUFFER, null); gl.viewport(0, 0, W, H); gl.clearColor(0, 0, 0, 1); gl.clearDepth(1); gl.depthMask(true);
        gl.clear(gl.COLOR_BUFFER_BIT | gl.DEPTH_BUFFER_BIT | gl.STENCIL_BUFFER_BIT);
        a.invalidateGlState(); a.cache.resetFrame();
        a.ubos!.update({ ...FRAME_DEFAULTS, ...scene } as never, [BX * 192, 0, BY * 192], 1, cam, [8]);
        pass.stage(input, cam, terr);
        pass.draw(0);
        e.err(`grass placement ramp ${tag}: draw`);
        const b = new Uint8Array(W * H * 4);
        gl.readPixels(0, 0, W, H, gl.RGBA, gl.UNSIGNED_BYTE, b);
        pass.dispose();
        return halfOf(b);
      };
      for (const c of cells) {
        const cover = (Object.keys(probes) as Half[]).map((h) => [h, coverAt(c.kind, c.rot, c.axis, probes[h][0], probes[h][1])] as const);
        const want = cover.reduce((p, q) => (q[1] > p[1] ? q : p))[0], far = cover.reduce((p, q) => (q[1] < p[1] ? q : p))[0];
        const got = drawCell(c, src, 0);
        const flipped = drawCell(c, src, 2); // the rotation field changed by two: the opposite half
        const old = drawCell(c, oldWay, 0);
        const note = `want ${want} (far ${far}) got ${JSON.stringify(got)} flipped ${JSON.stringify(flipped)} old ${JSON.stringify(old)}`;
        results.push({ name: `grass placement ramp ${tag} ${c.name}: blades on the half the CPU opacity says (${want}), few on the opposite (${far})`, samples: [], ok: got[want] > 40 && got[want] > 2 * got[far], note });
        results.push({ name: `grass placement ramp ${tag} ${c.name}: control - rotation field + 2 moves the blades to the ${far} half`, samples: [], ok: flipped[far] > 40 && flipped[far] > 2 * flipped[want], note });
        results.push({ name: `grass placement ramp ${tag} ${c.name}: positive control - the old placement grows blades on both halves`, samples: [], ok: old[want] > 25 && old[far] > 25, note });
      }
      set.dispose();
    }
  }

  // 8c. M6 wide parts: a Sky Rift decor disc is a faded ADDITIVE part (alpha x (1 - part translucency), SRC_ALPHA / ONE, no depth write) thousands of times larger than any
  //     grid part. Drawn here through the alpha list's own pipeline over a mid-grey clear, at a scale that covers the whole view: the added colour is texel x light x (1 - t), the
  //     background is kept (an alpha blend would scale it by t instead, which the control row below tells apart).
  {
    const GREY = 102;
    const grey = (): void => { gl.clearColor(GREY / 255, GREY / 255, GREY / 255, 1); gl.clear(gl.COLOR_BUFFER_BIT); };
    const huge = translate(ORIGIN + partX[0], 0, 0); huge[0] = 4000; huge[5] = 4000; // x and y only: z stays inside the clip volume
    frame();
    surf(12, layers[0], { flags: 1 }); // the additive surface: red texel, fog skipped
    const addRows = (pipe: number): number[][] => rowsOf(pipe, bucket4, [[0, 12]]);
    const add = (t: number): number[] => [Math.round(GREY + R[0] * (1 - t)), Math.round(GREY + R[1] * (1 - t)), Math.round(GREY + R[2] * (1 - t))];
    const blend = (t: number): number[] => [Math.round(GREY * t + R[0] * (1 - t)), Math.round(GREY * t + R[1] * (1 - t)), Math.round(GREY * t + R[2] * (1 - t))];
    a.parts!.set(0, huge, [ORIGIN, 0, 0], 0);
    try {
      for (const t of [0.9, 0.97]) {
        a.parts!.setLighting(0, { translucency: t, luminosity: -1 });
        const got = draw(addRows(PIPE_MESH_ALPHA_ADD), grey);
        check(`wide part: a huge additive part at translucency ${t} adds texel x (1 - t) to the background over the whole view`, got, [{ part: 0, want: add(t) }, { part: 2, want: add(t) }]);
        checkAt(`wide part: ... and a pixel at the view corner region is covered too (t ${t})`, got, ...toPix(0.9, -0.1), add(t));
      }
      a.parts!.setLighting(0, { translucency: 0.9, luminosity: -1 });
      const plainBlend = draw(addRows(PIPE_MESH_ALPHA), grey);
      check('wide part: control - the same part through the plain alpha pipeline scales the background instead (so the additive result above is not a plain blend)', plainBlend, [{ part: 0, want: blend(0.9) }]);
      results.push({ name: 'wide part: control - additive and plain blend differ by more than the tolerance', samples: [], ok: Math.abs(add(0.9)[0] - blend(0.9)[0]) > TOL * 3 });
    } finally {
      a.parts!.setLighting(0, { translucency: 0, luminosity: -1 });
      a.parts!.set(0, translate(ORIGIN + partX[0], 0, 0), [ORIGIN, 0, 0], 0);
    }
  }

  // 8b. part fade (A4.0): the part row's texel 3 (z translucency, w luminosity), hand-derived from retail (world/PartFade.ts). Ambient 0.25 on the red surface (200, 40, 40),
  //     alpha pass over black: colour = texel * 0.25, alpha = texelAlpha (1) * (1 - surface translucency) * (1 - part translucency); the blend is SRC_ALPHA / INV_SRC_ALPHA.
  {
    frame({ ambient: [0.25, 0.25, 0.25] });
    const part = (t: number, lum: number): void => a.parts!.setLighting(0, { translucency: t, luminosity: lum });
    const fadeRows = (slot: number): number[][] => rowsOf(PIPE_MESH_ALPHA, bucket4, [[0, slot]]);
    const lit = (c: number[], light: number, alpha: number): number[] => c.slice(0, 3).map((v) => Math.round(v * light * alpha));
    for (const t of [0, 0.5, 1]) {
      part(t, -1);
      check(`part fade: alpha pass at part translucency ${t} = texel x 0.25 x (1 - ${t}) over black`, draw(fadeRows(0)), [{ part: 0, want: lit(R, 0.25, 1 - t) }]);
      check(`part fade: the next part (translucency 0) is unaffected at ${t}`, draw(rowsOf(PIPE_MESH_ALPHA, bucket4, [[0, 0], [1, 1]])), [{ part: 1, want: lit(G, 0.25, 1) }]);
    }
    surf(10, layers[0], { translucency: 0.5 });
    part(0.5, -1);
    check('part fade: surface translucency 0.5 and part translucency 0.5 multiply (alpha 0.25)', draw(fadeRows(10)), [{ part: 0, want: lit(R, 0.25, 0.25) }]);
    part(0, -1);
    check('part fade: control - surface translucency 0.5 alone (alpha 0.5), so the product above is not the surface factor alone', draw(fadeRows(10)), [{ part: 0, want: lit(R, 0.25, 0.5) }]);
    // luminosity: retail's emissive is `surface > 0 ? surface : part`, summed into the light before the clamp
    surf(11, layers[0], { luminosity: 0.25 });
    const opaqueRow = (slot: number): number[][] => rowsOf(PIPE_MESH_OPAQUE, bucket4, [[0, slot]]);
    part(0, -1);
    check('part luminosity: none (-1) = the lit colour (light 0.25)', draw(opaqueRow(0)), [{ part: 0, want: lit(R, 0.25, 1) }]);
    part(0, 0.5);
    check('part luminosity: 0.5 on a plain surface lifts the light to 0.75', draw(opaqueRow(0)), [{ part: 0, want: lit(R, 0.75, 1) }]);
    part(0, 1);
    check('part luminosity: 1 clamps the light at 1 (the texel itself)', draw(opaqueRow(0)), [{ part: 0, want: R.slice(0, 3) }]);
    part(0, 0.5);
    check('part luminosity: a luminous SURFACE (0.25) wins over the part (0.5): light 0.25 + 0.25, not 0.25 + 0.5 (RenderMeshSubset @ 0059ca10)', draw(opaqueRow(11)), [{ part: 0, want: lit(R, 0.5, 1) }]);
    part(0, 0);
    check('part luminosity: part 0 does not cancel a luminous surface (0.25 + 0.25)', draw(opaqueRow(11)), [{ part: 0, want: lit(R, 0.5, 1) }]);
    part(0, -1);
    check('part luminosity: a luminous surface alone (0.25 + 0.25)', draw(opaqueRow(11)), [{ part: 0, want: lit(R, 0.5, 1) }]);
    part(0, -1);
    // part diffuse (A4.7): CMaterial::SetDiffuseSimple @ 00539750 writes only the material Diffuse; the material Ambient stays (1, 1, 1) (CMaterial ctor @ 00539770) and the world ambient
    // is the render-state ambient (UpdateLightsInternal @ 0059aed0 -> SetFFAmbientColor32), so the diffuse scales the SUN term only. Expected values are hand-derived:
    // ambient-only frame, dq 166: unchanged 0.25; sun-only frame (ambient 0, sun 0.5 on a +Z normal), dq 166: 0.5 x (1 - 166/255); both: 0.25 + 0.5 x factor; emissive added after.
    const diffuse = (dq: number, lum: number): void => a.parts!.setFadeFast(0, 0, lum, dq);
    const dFactor = 1 - 166 / 255;
    diffuse(166, -1);
    check('part diffuse: dq 166 on an ambient-only frame leaves the lit colour unchanged (the diffuse does not scale the ambient)', draw(opaqueRow(0)), [{ part: 0, want: lit(R, 0.25, 1) }]);
    frame({ ambient: [0, 0, 0], sunColor: [0.5, 0.5, 0.5], sunDir: [0, 0, 1] });
    diffuse(0, -1);
    check('part diffuse: control - the sun-only frame at dq 0 is the sun term 0.5', draw(opaqueRow(0)), [{ part: 0, want: lit(R, 0.5, 1) }]);
    diffuse(166, -1);
    check('part diffuse: dq 166 scales the sun term by 1 - 166/255', draw(opaqueRow(0)), [{ part: 0, want: lit(R, 0.5 * dFactor, 1) }]);
    diffuse(255, -1);
    check('part diffuse: dq 255 (diffuse 0) takes the sun term away entirely', draw(opaqueRow(0)), [{ part: 0, want: [0, 0, 0] }]);
    frame({ ambient: [0.25, 0.25, 0.25], sunColor: [0.5, 0.5, 0.5], sunDir: [0, 0, 1] });
    diffuse(166, -1);
    check('part diffuse: ambient 0.25 + sun 0.5 at dq 166 = 0.25 + 0.5 x factor', draw(opaqueRow(0)), [{ part: 0, want: lit(R, 0.25 + 0.5 * dFactor, 1) }]);
    diffuse(166, 0.25);
    check('part diffuse: the part luminosity is added AFTER the diffuse product', draw(opaqueRow(0)), [{ part: 0, want: lit(R, 0.25 + 0.5 * dFactor + 0.25, 1) }]);
    diffuse(166, -1);
    check('part diffuse: the next part (dq 0) is unaffected', draw(rowsOf(PIPE_MESH_OPAQUE, bucket4, [[0, 0], [1, 1]])), [{ part: 1, want: lit(G, 0.75, 1) }]);
    diffuse(0, -1);
    frame(); // the scenarios below expect the default frame (ambient 1)
  }

  // 9. punch (retail DrawPortalPolyInternal @ 0059bc90): colour untouched, depth ERASED to the far plane inside the polygon (DEPTHTEST_ALWAYS, z 0.99999899): a surface behind
  //    the punched pixels' earlier depth draws there, and a surface behind the punch's own plane draws too. The erase is held to the pixels the MARK pass stamped (the doorway polygon at its
  //    real depth, LESS against what is drawn so far): a doorway the terrain hides is marked nowhere, so it erases nothing (the owner's depth bug 2026-12-14: doors, steps and crates over the hill).
  const punchPair = (parts: Array<[number, number]>, b = batch): number[][] => [...rowsOf(PIPE_PUNCH_MARK, -1, parts, b), ...rowsOf(PIPE_PUNCH, -1, parts, b)];
  const punchOnly = punchPair([[0, 0]]);
  check('punch: writes no colour', draw(punchOnly), [{ part: 0, want: [0, 0, 0] }]);
  check('punch then a LESS redraw of a nearer surface: the surface draws (the punch no longer blocks what is in front of the far plane)', draw([...punchOnly, ...rowsOf(PIPE_MESH_OPAQUE, bucket4, [[0, 0]])]), [{ part: 0, want: R.slice(0, 3) }]);
  {
    const nearB = meshBatch(tri(0.3)), farB = meshBatch(tri(0.7)); // ident view / proj: NDC z is the vertex z; the punch polygon is the default batch at 0.5
    const terrain = rowsOf(PIPE_MESH_OPAQUE, bucket4, [[0, 1], [1, 1]], nearB); // green stand-ins for the terrain at parts 0 and 1, in FRONT of the doorway
    const interior = rowsOf(PIPE_MESH_OPAQUE, bucket4, [[0, 0], [1, 0]], farB); // red surfaces BEHIND the terrain (the interior of a building)
    check('control, no punch: the terrain hides the farther interior', draw([...terrain, ...interior]), [{ part: 0, want: G.slice(0, 3) }, { part: 1, want: G.slice(0, 3) }]);
    check('a doorway BEHIND the terrain erases nothing: the interior stays hidden at part 0 where the punch is, and at part 1 (the owner depth bug: before the mark pass part 0 showed the interior through the hill)', draw([...terrain, ...punchOnly, ...interior]), [{ part: 0, want: G.slice(0, 3) }, { part: 1, want: G.slice(0, 3) }]);
    check('the erase alone (no mark pass) erases nothing: the stencil it tests is unset', draw([...terrain, ...rowsOf(PIPE_PUNCH, -1, [[0, 0]]), ...interior]), [{ part: 0, want: G.slice(0, 3) }, { part: 1, want: G.slice(0, 3) }]);
    // a doorway COPLANAR with the terrain (a sunken building's portal at the pit rim: both at 0.5, the same polygon through two programs): the mark is LEQUAL, so it still stamps and the erase still opens it
    const coplanar = rowsOf(PIPE_MESH_OPAQUE, bucket4, [[0, 1], [1, 1]]); // terrain stand-ins at the default 0.5, exactly the punch polygon's depth
    check('a doorway coplanar with the terrain still punches: the interior shows at part 0 and stays hidden at part 1', draw([...coplanar, ...punchOnly, ...interior]), [{ part: 0, want: R.slice(0, 3) }, { part: 1, want: G.slice(0, 3) }]);
    // the doorway in FRONT of the terrain (doorway 0.5, terrain 0.8, interior 0.9 behind the terrain): the erase happens at part 0 only
    const wall = rowsOf(PIPE_MESH_OPAQUE, bucket4, [[0, 1], [1, 1]], meshBatch(tri(0.8)));
    const deepInterior = rowsOf(PIPE_MESH_OPAQUE, bucket4, [[0, 0], [1, 0]], meshBatch(tri(0.9)));
    check('control, no punch: the terrain at 0.8 hides the interior at 0.9', draw([...wall, ...deepInterior]), [{ part: 0, want: G.slice(0, 3) }, { part: 1, want: G.slice(0, 3) }]);
    check('a doorway in FRONT of the terrain erases it: the interior shows through at part 0 and stays hidden at part 1', draw([...wall, ...punchOnly, ...deepInterior]), [{ part: 0, want: R.slice(0, 3) }, { part: 1, want: G.slice(0, 3) }]);
  }

  // 10. land: block-local vertices + Blocks.offset; ambient scale fixed at 1 (objectAmbientScale ignored); blocks 1 and 2 only
  {
    const landBatch = meshBatch(tri(0.5));
    const origins = [ORIGIN, 0, 0, ORIGIN - 0.6, 0, 0, ORIGIN + 0.6, 0, 0];
    e.frame({ ambient: [0.25, 0.25, 0.25], objectAmbientScale: 2 }, origins, CAM);
    const landRows = [[PIPE_LAND, bucket4, 1, 0, landBatch.firstIndex, landBatch.count], [PIPE_LAND, bucket4, 2, 1, landBatch.firstIndex, landBatch.count]];
    check('land: block offset and surface slot per draw; ambient scale 1 (not 2)', draw(landRows), [{ part: 0, want: mul(R, 0.25) }, { part: 2, want: mul(G, 0.25) }]);
    // coalesce: blocks 1 and 2 on one surface share firstIndex/count -> one instanced draw, block = u_draw.x + gl_InstanceID
    const same = [[PIPE_LAND, bucket4, 1, 0, landBatch.firstIndex, landBatch.count], [PIPE_LAND, bucket4, 2, 0, landBatch.firstIndex, landBatch.count]];
    a.setExecutorOptions({ coalesce: false, multidraw: false });
    const lp = draw(same);
    a.setExecutorOptions({ coalesce: true });
    const before = a.cache.stats.draws;
    const lc = draw(same);
    check('land: coalesced run puts block 2 where block 2 is (gl_InstanceID)', lc, [{ part: 0, want: mul(R, 0.25) }, { part: 2, want: mul(R, 0.25) }]);
    results.push({ name: 'land: coalesced frame is byte-identical to the plain loop', samples: [], ok: eq(lp, lc), note: `draws ${before} -> ${a.cache.stats.draws}` });
    a.setExecutorOptions({ coalesce: false });
  }

  // 10a. the glow lights (the lamp / torch light, gl/Lights.ts "Glow lights"): the `land` and `mesh` fragment programs add, per fragment, col * ((N.L + 0.35) / 1.35) * (1 - d / range)^2 to the vertex
  //      light (ambient 0.25 here) before retail's colour path. One lamp 1 m above the surface point of part 0 (range 10, colour 0.2): the expected pixel is worked by hand below, the same
  //      for the terrain triangle (land) and the object triangle (mesh), at part 0 (the lamp straight above: d 1, N.L 1) and part 2 (1.2 m to the side: d 1.562, N.L 0.640). With no lamp (head z 0) the
  //      frame is the plain ambient one: the term costs nothing and changes nothing.
  {
    const glowWant = (c: number[], lampDx: number): number[] => {
      const dx = lampDx, dz = 1, d = Math.hypot(dx, dz), range = 10, w = 1 - d / range, nl = Math.min(1, Math.max(0, (dz / d + 0.35) / 1.35));
      return mul(c, 0.25 + 0.2 * nl * w * w);
    };
    const lamp = (on: boolean): void => {
      a.lightTable.reset(CAM);
      if (on) a.lightTable.addGlow(ORIGIN + partX[0], -0.1, 1.5, 0.2, 0.2, 0.2, 10);
      a.lights!.update(a.lightTable);
    };
    const landBatch2 = batch; // the same triangle at z 0.5
    const landRows2 = [[PIPE_LAND, bucket4, 1, 0, landBatch2.firstIndex, landBatch2.count], [PIPE_LAND, bucket4, 2, 1, landBatch2.firstIndex, landBatch2.count]];
    e.frame({ ambient: [0.25, 0.25, 0.25], objectAmbientScale: 2 }, [ORIGIN, 0, 0, ORIGIN - 0.6, 0, 0, ORIGIN + 0.6, 0, 0], CAM);
    lamp(true);
    check('glow, land: a lamp 1 m above part 0 lights it by (N.L + 0.35) / 1.35 * (1 - d / range)^2, and part 2 (1.2 m aside) less', draw(landRows2), [{ part: 0, want: glowWant(R, 0) }, { part: 2, want: glowWant(G, 1.2) }]);
    lamp(false);
    check('glow, land: no glow lights (head z 0): the plain ambient frame', draw(landRows2), [{ part: 0, want: mul(R, 0.25) }, { part: 2, want: mul(G, 0.25) }]);
    frame({ ambient: [0.25, 0.25, 0.25] });
    lamp(true);
    check('glow, mesh: the same lamp lights the object triangles the same way', draw(rows3), [{ part: 0, want: glowWant(R, 0) }, { part: 2, want: glowWant(B, 1.2) }]);
    lamp(false);
    check('glow, mesh: no glow lights (head z 0): the plain ambient frame', draw(rows3), [{ part: 0, want: mul(R, 0.25) }, { part: 2, want: mul(B, 0.25) }]);
  }

  // 10b. the `cell` program (A2.0): baked vertex colour + ambient + the part's dynamic lights, per vertex, Gouraud-interpolated, then * texel.
  //      The Lights block is filled to its LIMITS here (all 256 lights, a set at the last index 191, a set whose live entries sit in lanes 4-7 of
  //      its second ivec4 and refer to light indices 254 and 255), so a wrong `set * 2 + (k >> 2)` / `k & 3` index or stride fails on a real driver.
  const AMB = [0.1, 0.1, 0.1];
  const sx = [-0.2, 0.2, 0], sy = [-0.2, -0.2, 0.2]; // the triangle's own x/y (tri(): z = 0.5, normal +Z); a part shifts it by its partX
  const bakedBytes = [[40, 0, 0, 255], [0, 80, 0, 255], [0, 0, 120, 255]];
  const cellMesh = a.arena!.add({ ...tri(0.5), colors: bakedBytes.map(([r, g, b, al]) => packVertexColor(r, g, b, al)) }, () => ({ slot: 0, list: 'opaque' })).batches[0];
  const mirrorLights: MirrorLight[] = [];
  const HIGH_SET = 191; // MAX_LIGHT_SETS - 1
  const lx = ORIGIN - 0.55, ly = 0.05, lz = 1.5;
  const L = { l0: 0, l1: 1, l2: 2, real4: 254, real7: 255 };
  /** Fill the Lights block: returns the three set indices (A, B and the high one). Called again before every cell draw group, since the empty-block check resets it. */
  const fillCellLights = (): { setA: number; setB: number; setHigh: number } => {
    a.lightTable.reset(CAM);
    mirrorLights.length = 0;
    const add = (x: number, y: number, z: number, c: Rgb, intensity: number, falloff: number, isStatic: boolean): number => {
      mirrorLights.push({ pos: [x - ORIGIN, y, z], col: [c[0] * intensity, c[1] * intensity, c[2] * intensity], range: falloff * 1.5, isStatic });
      return a.lightTable.addLight(x, y, z, c[0], c[1], c[2], intensity, falloff, isStatic);
    };
    // 0: dynamic and in reach; 1: STATIC at the same place (huge: would saturate); 2: dynamic but out of range
    add(lx, ly, lz, [1, 0.8, 0.6], 0.5, 2, false);
    add(lx, ly, lz, [1, 1, 1], 50, 2, true);
    add(lx, ly, 40, [1, 1, 1], 1, 2, false);
    // 3..253 alternate two kinds of dummy that must add nothing: static in reach (huge) and dynamic out of range
    for (let i = 3; i < 254; i++) add(lx, ly, i % 2 === 1 ? lz : 40, [1, 1, 1], i % 2 === 1 ? 50 : 1, 2, i % 2 === 1);
    // 254 and 255: the two live lights the high set reaches (the last light index, MAX_LIGHTS - 1, is 255)
    add(lx - 0.1, ly, lz, [0.2, 0.9, 0.3], 0.4, 2, false);
    add(lx + 0.1, ly + 0.05, lz - 0.2, [0.9, 0.1, 0.5], 0.3, 2, false);
    const setA = a.lightTable.addSet([L.l0, L.l2], 2); // dynamic in reach + dynamic out of range
    const setB = a.lightTable.addSet([L.l1], 1); // the static light only: already burned in, the cell program skips it
    for (let i = 2; i < HIGH_SET; i++) a.lightTable.addSet([], 0); // empty sets pad the table so the next set is the last one
    // lanes 0-3 hold dummies (static, out of range, static, out of range), lane 4 a live light (254), lanes 5 and 6 dummies again, lane 7 a live light (255)
    const setHigh = a.lightTable.addSet([3, 4, 5, 6, L.real4, 7, 8, L.real7], 8);
    a.lights!.update(a.lightTable);
    return { setA, setB, setHigh };
  };
  const sets = fillCellLights();
  results.push({ name: 'cell: the Lights block is full (256 lights, a set at index 191) and nothing was dropped', samples: [], ok: a.lightTable.lightCount === 256 && sets.setHigh === HIGH_SET && a.lightTable.stats.droppedLights === 0 && a.lightTable.stats.droppedSets === 0 });
  // parts 20-22 at the three part positions: set A, no set, set B; part 23 at the middle position carries a luminosity override of 0.3; part 24 uses the high set
  const cellParts: Array<{ part: number; at: number; set: number; lum: number; set0?: number[] }> = [
    { part: 20, at: 0, set: sets.setA, lum: -1, set0: [L.l0, L.l2] }, { part: 21, at: 1, set: -1, lum: -1 }, { part: 22, at: 2, set: sets.setB, lum: -1, set0: [L.l1] },
    { part: 23, at: 1, set: sets.setA, lum: 0.3, set0: [L.l0, L.l2] }, { part: 24, at: 1, set: sets.setHigh, lum: -1, set0: [3, 4, 5, 6, L.real4, 7, 8, L.real7] },
    // OBJECTS in a cell (A2.5): light channel 256 + set. Part 25 sees set B (the STATIC light, which an object reads), part 26 sees set A; both ignore the baked colour.
    { part: 25, at: 0, set: 256 + sets.setB, lum: -1, set0: [L.l1] }, { part: 26, at: 2, set: 256 + sets.setA, lum: -1, set0: [L.l0, L.l2] },
  ];
  for (const c of cellParts) { a.parts!.set(c.part, translate(ORIGIN + partX[c.at], 0, 0), [ORIGIN, 0, 0], 0); a.parts!.setLighting(c.part, { lightSet: c.set, luminosity: c.lum }); }
  const R3 = colours[0][1].slice(0, 3);
  const expectCell = (c: { at: number; set0?: number[]; lum: number }, lightsOn = true, bakedF: number[][] = bakedBytes.map((b) => b.slice(0, 3).map((v) => v / 255)), object?: { scale: number }, ambientScale = 1, diffuse = 1): number[] => {
    // per-vertex light with the vertex in CAMERA-RELATIVE space (x shifted by the part's position)
    const set = c.set0 && lightsOn ? c.set0 : null;
    const vl = [0, 1, 2].map((k) => cellVertexLight([sx[k] + partX[c.at], sy[k], 0.5], [0, 0, 1], bakedF[k], AMB, mirrorLights, set, object, ambientScale, diffuse));
    const [X, Y] = toPix(partX[c.at], -0.1);
    const nx = (X + 0.5) / W * 2 - 1, ny = (Y + 0.5) / H * 2 - 1;
    const px0 = sx.map((v) => v + partX[c.at]);
    const d = (sy[1] - sy[2]) * (px0[0] - px0[2]) + (px0[2] - px0[1]) * (sy[0] - sy[2]);
    const l0b = ((sy[1] - sy[2]) * (nx - px0[2]) + (px0[2] - px0[1]) * (ny - sy[2])) / d;
    const l1b = ((sy[2] - sy[0]) * (nx - px0[2]) + (px0[0] - px0[2]) * (ny - sy[2])) / d;
    const bc = [l0b, l1b, 1 - l0b - l1b];
    const light: Rgb = [0, 1, 2].map((ch) => bc[0] * vl[0][ch] + bc[1] * vl[1][ch] + bc[2] * vl[2][ch]) as Rgb;
    return cellShade(R3, light, c.lum >= 0 ? c.lum : 0).map((v) => Math.round(v));
  };
  const rowsFor = (cs: typeof cellParts): number[][] => cs.map((c) => [PIPE_CELL, bucket4, c.part, 0, cellMesh.firstIndex, cellMesh.count]);
  // three.js (or anything else) may have left another buffer on the Lights binding point: the draw path must bind its own, not rely on update()'s bind
  const hostile = (): void => { gl.bindBufferBase(gl.UNIFORM_BUFFER, 1, null); };
  {
    frame({ ambient: AMB });
    a.lights!.update(a.lightTable);
    const buf = draw(rowsFor(cellParts.slice(0, 3)), hostile);
    const want0 = expectCell(cellParts[0]), want1 = expectCell(cellParts[1]), want2 = expectCell(cellParts[2]);
    const noLight0 = expectCell(cellParts[0], false);
    check('cell: baked colour + ambient + one dynamic light, Gouraud, times the texel (mirror of the retail hardware term)', buf, [{ part: 0, want: want0 }, { part: 1, want: want1 }, { part: 2, want: want2 }],
      `part0 ${want0} vs lit-less ${noLight0}`);
    {
      // A4.7: the part diffuse scales the point-light term only (the baked colour and the ambient stay), dq 166 = diffuse 1 - 166/255 (not an object part: it has baked colour)
      const dF = 1 - 166 / 255;
      a.parts!.setFadeFast(cellParts[0].part, 0, -1, 166);
      const bufD = draw(rowsFor([cellParts[0]]), hostile);
      const wantD = expectCell(cellParts[0], true, undefined, undefined, 1, dF);
      check('cell: part diffuse dq 166 scales the dynamic light term, not the baked colour or the ambient (cellLight dif)', bufD, [{ part: 0, want: wantD }], `want ${wantD} vs undiffused ${want0}`);
      results.push({ name: 'cell: part diffuse control - the diffused pixel differs from the undiffused one by more than the tolerance', samples: [], ok: Math.max(...wantD.map((v, i) => Math.abs(v - want0[i]))) > 6 });
      a.parts!.setFadeFast(cellParts[0].part, 0, -1, 0);
    }
    results.push({ name: 'cell: control - the light changes the pixel by more than the tolerance (a draw that ignored the Lights block would fail the check above)', samples: [], ok: Math.max(...want0.map((v, i) => Math.abs(v - noLight0[i]))) > TOL * 3, note: `${want0} vs ${noLight0}` });
    const bufLum = draw(rowsFor([cellParts[3]]));
    check('cell: part luminosity override 0.3 (w >= 0) replaces the surface luminosity and lifts the colour', bufLum, [{ part: 1, want: expectCell(cellParts[3]) }]);
    // the high set: index 191, live lights in lanes 4 and 7 (the second ivec4 of the set) at light indices 254 and 255, dummies everywhere else
    const wantHigh = expectCell(cellParts[4]);
    const noHigh = expectCell(cellParts[4], false);
    check('cell: set 191, lanes 4 and 7, light indices 254 and 255 (std140 set stride and lane indexing at the limits of the block)', draw(rowsFor([cellParts[4]]), hostile), [{ part: 1, want: wantHigh }], `${wantHigh} vs lit-less ${noHigh}`);
    results.push({ name: 'cell: control - the high set\'s two live lights change the pixel by more than the tolerance', samples: [], ok: Math.max(...wantHigh.map((v, i) => Math.abs(v - noHigh[i]))) > TOL * 3, note: `${wantHigh} vs ${noHigh}` });
    {
      // an object in a cell: no baked colour, ambient 0.1 * the object scale 0.5, the set's lights static or not
      frame({ ambient: AMB, objectAmbientScale: 0.5 });
      const o = { scale: 0.5 };
      const objRows = [[PIPE_CELL, bucket4, 25, 0, cellMesh.firstIndex, cellMesh.count], [PIPE_CELL, bucket4, 26, 0, cellMesh.firstIndex, cellMesh.count]];
      const want25 = expectCell(cellParts[5], true, undefined, o), want26 = expectCell(cellParts[6], true, undefined, o);
      const bakedWouldBe = expectCell(cellParts[5]);
      const noLight25 = expectCell(cellParts[5], false, undefined, o);
      check('cell: an OBJECT in a cell (light channel 256 + set) ignores the baked colour, scales the ambient and reads the STATIC light of its set', draw(objRows), [{ part: 0, want: want25 }, { part: 2, want: want26 }], `${want25} vs cell-mesh reading ${bakedWouldBe}`);
      results.push({ name: 'cell: control - the object\'s static light moves the pixel by more than the tolerance, and an object differs from the same part read as cell geometry', samples: [], ok: Math.max(...want25.map((v, i) => Math.abs(v - noLight25[i]))) > TOL * 3 && Math.max(...want25.map((v, i) => Math.abs(v - bakedWouldBe[i]))) > TOL * 3, note: `${want25} vs ${noLight25} / ${bakedWouldBe}` });
      frame({ ambient: AMB });
    }
    {
      // an OBJECT's CLIP batch in a cell (u_pass 1) is retail's delayed list, drawn after DrawCells restored the sun: ambient + sun * N.L, its light set unread.
      // Part 25 reads set B (a static light of intensity 50) in the opaque pass, so the opaque draw of the same part saturates: the control.
      const SUN: Rgb = [0.4, 0.3, 0.2];
      frame({ ambient: AMB, sunColor: SUN, sunDir: [0, 0, 1] });
      const lowA = colours[4][1].slice(0, 3);
      const dl = cellDelayedObjectLight([0, 0, 1], AMB, 1, SUN, [0, 0, 1]);
      const wantClip = cellShade(lowA, dl).map((v) => Math.round(v));
      const opaqueRead = draw([[PIPE_CELL, bucket4, 25, 5, cellMesh.firstIndex, cellMesh.count]]);
      check('cell: an OBJECT\'s clip batch (u_pass 1) takes ambient + sun (retail FlushAlphaList under useSunlightSet(1)), not its light set', draw([[PIPE_CELL_CLIP, bucket4, 25, 5, cellMesh.firstIndex, cellMesh.count]]), [{ part: 0, want: wantClip }]);
      const opaqueGot = px(opaqueRead, ...centre(0));
      results.push({ name: 'cell: control - the same object in the opaque pass reads its set (the static light saturates it), so the clip pixel differs by more than the tolerance', samples: [], ok: Math.max(...wantClip.map((v, i) => Math.abs(v - opaqueGot[i]))) > TOL * 3, note: `${wantClip} vs opaque ${opaqueGot}` });
      frame({ ambient: AMB });
    }
    {
      // CELL GEOMETRY takes Frame.ambient.rgb * Frame.ambient.w as well (retail: one render ambient for walls and objects, SmartBox::SetWorldAmbientLight @ 004530a0)
      frame({ ambient: AMB, objectAmbientScale: 2 });
      const wantScaled = expectCell(cellParts[1], true, undefined, undefined, 2), wantBare = expectCell(cellParts[1]);
      check('cell: GEOMETRY takes the ambient times Frame.ambient.w (objectAmbientScale 2)', draw(rowsFor([cellParts[1]])), [{ part: 1, want: wantScaled }], `${wantScaled} vs unscaled ${wantBare}`);
      results.push({ name: 'cell: control - the ambient scale moves a wall pixel by more than the tolerance (a program that ignored Frame.ambient.w for geometry would fail the check above)', samples: [], ok: Math.max(...wantScaled.map((v, i) => Math.abs(v - wantBare[i]))) > TOL * 3, note: `${wantScaled} vs ${wantBare}` });
      frame({ ambient: AMB });
    }
    // an empty Lights table (count 0): lit parts fall back to baked + ambient
    a.lightTable.reset(CAM);
    a.lights!.update(a.lightTable);
    check('cell: an empty Lights block (count 0) leaves baked colour + ambient even for a part whose set index is 0', draw(rowsFor(cellParts.slice(0, 1))), [{ part: 0, want: noLight0 }]);
    // 10c. a BAKED cell (A2.3): the colour stream is bakeCellColors' output over a static light pool, not hand-picked bytes. The expected pixel is computed from
    //      the three.js env-cell mirror (tests/_harness/acgl2CellBakeMirror.ts) per vertex, then through the cell program's own mirror (ambient, Gouraud, texel).
    //      Then the pool grows by one light, the cache rebakes, MeshArena.updateColors re-sends the colours and the pixel moves to the two-light expectation.
    {
      const tg = tri(0.5);
      const pool = new StaticLightPool();
      const cache = new CellBakeCache(pool);
      // falloff 0.5: the static range 0.65 m (x 1.3) ends just past the triangle, so the linear window is steep at its vertices and a wrong range factor moves the pixel
      const lightA = { pos: [0.1, 0.0, 0.9] as V3, rgb: [1, 0.6, 0.3] as V3, intensity: 3, falloff: 0.5 };
      const lightB = { pos: [-0.1, 0.0, 0.7] as V3, rgb: [0.4, 0.5, 1] as V3, intensity: 1.2, falloff: 4 };
      const addLight = (l: typeof lightA): void => { pool.add(l.pos[0], l.pos[1], l.pos[2], l.rgb[0], l.rgb[1], l.rgb[2], l.intensity, l.falloff); };
      addLight(lightA);
      const baked = cache.bake(1, { positions: tg.positions, normals: tg.normals });
      const bakedMesh = a.arena!.add({ ...tg, colors: baked.colors }, () => ({ slot: 0, list: 'opaque' }), { recolorable: true });
      const mirrorBaked = (ls: Array<typeof lightA>): number[][] => [0, 1, 2].map((k) => threeEnvcellTerm(
        ls.map((l) => toThreeLight(l.pos, l.rgb, l.intensity, l.falloff)), [tg.positions[k * 3], tg.positions[k * 3 + 1], tg.positions[k * 3 + 2]], [0, 0, 1], [0, 0, 0]));
      const bakedRows = [[PIPE_CELL, bucket4, 21, 0, bakedMesh.batches[0].firstIndex, bakedMesh.batches[0].count]];
      const part21 = cellParts[1]; // light set -1: only the baked colour and the ambient
      const want1 = expectCell(part21, false, mirrorBaked([lightA]));
      const none = expectCell(part21, false, [[0, 0, 0], [0, 0, 0], [0, 0, 0]]);
      check('cell: a pixel of a cell baked by bakeCellColors (one static light) equals the three.js env-cell term through the cell program', draw(bakedRows), [{ part: 1, want: want1 }], `${want1} vs unbaked ${none}`);
      results.push({ name: 'cell: control - the bake changes the pixel by more than the tolerance (an all-zero bake would fail the check above)', samples: [], ok: Math.max(...want1.map((v, i) => Math.abs(v - none[i]))) > TOL * 3, note: `${want1} vs ${none}` });
      addLight(lightB);
      cache.update((_k, r) => { a.arena!.updateColors(bakedMesh.id, r.colors); });
      const want2 = expectCell(part21, false, mirrorBaked([lightA, lightB]));
      check('cell: after the pooled count changes, the rebake reaches the GPU (MeshArena.updateColors) and the pixel is the two-light one', draw(bakedRows), [{ part: 1, want: want2 }], `${want2} vs one light ${want1}`);
      results.push({ name: 'cell: control - the second light moves the pixel by more than the tolerance', samples: [], ok: Math.max(...want2.map((v, i) => Math.abs(v - want1[i]))) > TOL * 3, note: `${want2} vs ${want1}` });
    }
    fillCellLights(); // for the modes comparison below
  }

  // 11. state three.js leaves behind: mirrored winding, alpha-to-coverage, a hostile depth func, the stencil test
  frame();
  const poisoned = draw(rows3, () => {
    gl.frontFace(gl.CW); gl.enable(gl.SAMPLE_ALPHA_TO_COVERAGE); gl.depthFunc(gl.NEVER); gl.enable(gl.STENCIL_TEST); gl.stencilFunc(gl.NEVER, 0, 0xff);
  });
  check('three-left state (frontFace CW, A2C on, depthFunc NEVER, stencil NEVER): pixels still right', poisoned, [{ part: 0, want: R.slice(0, 3) }, { part: 1, want: G.slice(0, 3) }, { part: 2, want: B.slice(0, 3) }]);
  results.push({
    name: 'three-left state: the pipeline set frontFace CCW, depthFunc LESS, A2C off, stencil off', samples: [],
    ok: gl.getParameter(gl.FRONT_FACE) === gl.CCW && gl.getParameter(gl.DEPTH_FUNC) === gl.LESS && !gl.isEnabled(gl.SAMPLE_ALPHA_TO_COVERAGE) && !gl.isEnabled(gl.STENCIL_TEST),
    note: `FRONT_FACE ${String(gl.getParameter(gl.FRONT_FACE))} DEPTH_FUNC ${String(gl.getParameter(gl.DEPTH_FUNC))}`,
  });
  gl.stencilFunc(gl.ALWAYS, 0, 0xff);

  // 12. the opt-in modes must not change a pixel (mesh, and punch + redraw)
  const modes: Record<string, Partial<ExecOptions>> = { plain: { coalesce: false, multidraw: false }, coalesce: { coalesce: true, multidraw: false }, multidraw: { coalesce: false, multidraw: true } };
  const sameSurface = rowsOf(PIPE_MESH_OPAQUE, bucket4, [[0, 0], [1, 0], [2, 0]]);
  const punchRedraw = [...punchPair([[0, 0], [1, 0], [2, 0]]), ...rowsOf(PIPE_MESH_OPAQUE, bucket4, [[0, 0], [1, 0], [2, 0]])];
  const frames: Record<string, Uint8Array> = {};
  const pframes: Record<string, Uint8Array> = {};
  const cframes: Record<string, Uint8Array> = {};
  const sums: Record<string, unknown> = {};
  frame();
  for (const [name, o] of Object.entries(modes)) {
    a.setExecutorOptions(o);
    const f = a.finishPrograms();
    if (f) { out.linkFailure = f; return out; }
    frames[name] = draw(sameSurface);
    sums[name] = { draws: a.stats.draws, glCalls: a.stats.glCalls };
    check(`mode ${name}: three parts, one surface`, frames[name], [{ part: 0, want: R.slice(0, 3) }, { part: 1, want: R.slice(0, 3) }, { part: 2, want: R.slice(0, 3) }]);
    pframes[name] = draw(punchRedraw);
    check(`mode ${name}: punch then redraw`, pframes[name], [{ part: 0, want: R.slice(0, 3) }, { part: 2, want: R.slice(0, 3) }]);
    // the cell program: parts 20, 21, 22 are consecutive with three different texel-3 metas (set A, none, set B), so coalesce makes ONE instanced run
    // (part = u_draw.x + gl_InstanceID) and multidraw one gl_DrawID run; each part must still read its own meta and the pixels must not change
    frame({ ambient: AMB });
    cframes[name] = draw(rowsFor(cellParts.slice(0, 3)), hostile);
    check(`mode ${name}: cell program, three parts with three light sets`, cframes[name], [{ part: 0, want: expectCell(cellParts[0]) }, { part: 1, want: expectCell(cellParts[1]) }, { part: 2, want: expectCell(cellParts[2]) }], `draws ${a.stats.draws}`);
    if (name === 'coalesce') results.push({ name: 'mode coalesce: the three cell parts really went out as one instanced draw', samples: [], ok: a.stats.draws === 1, note: `draws ${a.stats.draws}` });
    frame();
  }
  const ext = a.caps.multiDraw ? 'extension present' : 'extension absent: ran the fallback loop';
  results.push({ name: 'modes: coalesce frame is byte-identical to plain', samples: [], ok: eq(frames.plain, frames.coalesce) && eq(pframes.plain, pframes.coalesce) && eq(cframes.plain, cframes.coalesce) });
  results.push({ name: 'modes: multidraw frame is byte-identical to plain', samples: [], ok: eq(frames.plain, frames.multidraw) && eq(pframes.plain, pframes.multidraw) && eq(cframes.plain, cframes.multidraw), note: ext });
  out.modeStats = sums;
  e.err('end of main scenarios');
  a.dispose();

  // ---- growth on a real driver (F5): arena vertex/index buffers, a texture-array bucket, both data textures
  const gctx = context();
  if (!gctx) { results.push({ name: 'growth: second context', samples: [], ok: false, note: 'no second WebGL2 context' }); }
  else {
    const g = env(gctx, errors, { arena: { initialVertices: 8, initialIndices: 24 }, textures: { startLayers: 1 } });
    const ga = g.a;
    const gfail = ga.finishPrograms();
    if (gfail) { out.linkFailure = gfail; return out; }
    const N = 12;
    const cols: number[][] = Array.from({ length: N }, (_, i) => [30 + (i * 17) % 200, 220 - (i * 23) % 180, 60 + (i * 41) % 190, 255]);
    const images: Array<{ bucket: number; layer: number }> = [];
    const meshes: Array<{ firstIndex: number; count: number }> = [];
    const addOne = (i: number): void => {
      images.push(ga.textures!.acquire(`g${i}`, { width: 4, height: 4 }, solid(cols[i][0], cols[i][1], cols[i][2], 255))!);
      meshes.push(ga.arena!.add(tri(0.5), () => ({ slot: 0, list: 'opaque' })).batches[0]);
      const part = i === N - 1 ? 5000 : i; // the last one lives past the part texture's initial 4096 parts
      const slot = i === N - 1 ? 8300 : i; // and past the surface texture's initial 8192 slots
      const cx = -0.75 + 0.5 * (i % 4), cy = -0.6 + 0.6 * Math.floor(i / 4);
      ga.parts!.set(part, translate(cx, cy, 0), [0, 0, 0], 0);
      ga.surfaces!.set(slot, { bucket: images[i].bucket, layer: images[i].layer, alphaRef: 0, luminosity: 0, translucency: 0, uvScrollU: 0, uvScrollV: 0, flags: 0 });
    };
    const gRows = (n: number): number[][] => Array.from({ length: n }, (_, i) => [PIPE_MESH_OPAQUE, images[i].bucket, i === N - 1 ? 5000 : i, i === N - 1 ? 8300 : i, meshes[i].firstIndex, meshes[i].count]);
    const cell = (i: number): [number, number] => toPix(-0.75 + 0.5 * (i % 4), -0.6 + 0.6 * Math.floor(i / 4) - 0.1);
    g.frame({}, [0, 0, 0], [0, 0, 0]);
    addOne(0); addOne(1);
    const before = g.draw(gRows(2));
    const capsBefore = { v: ga.arena!.vertexCapacity, i: ga.arena!.indexCapacity, layers: ga.textures!.layerCapacity(images[0].bucket), partRows: ga.parts!.tex.rowCount, surfRows: ga.surfaces!.tex.rowCount };
    for (let i = 2; i < N; i++) addOne(i);
    const after = g.draw(gRows(N));
    const capsAfter = { v: ga.arena!.vertexCapacity, i: ga.arena!.indexCapacity, layers: ga.textures!.layerCapacity(images[0].bucket), partRows: ga.parts!.tex.rowCount, surfRows: ga.surfaces!.tex.rowCount };
    const samples: Sample[] = [];
    for (let i = 0; i < N; i++) { const [x, y] = cell(i); const got = px(after, x, y); samples.push({ name: `mesh${i}`, x, y, got, want: cols[i].slice(0, 3), ok: near(got, cols[i].slice(0, 3)) }); }
    const grew = capsAfter.v > capsBefore.v && capsAfter.i > capsBefore.i && capsAfter.layers > capsBefore.layers && capsAfter.partRows > capsBefore.partRows && capsAfter.surfRows > capsBefore.surfRows;
    results.push({ name: 'growth: arena buffers, texture-array layers and both data textures grown past their start; every mesh still draws its own image', samples, ok: grew && samples.every((s) => s.ok), note: `before ${JSON.stringify(capsBefore)} after ${JSON.stringify(capsAfter)}` });
    // the first two meshes' pixels are unchanged by the growth (the GPU-side copy and the layer re-upload kept their contents)
    const same = [0, 1].every((i) => { const [x, y] = cell(i); return near(px(before, x, y), px(after, x, y)); });
    results.push({ name: 'growth: meshes drawn before the growth look the same after it', samples: [], ok: same });
    g.err('growth scenario');
    ga.dispose();
  }


  // ---- second viewport (A4.8): a lit triangle in a rect of the canvas, over a main frame the viewport must not touch outside its rect
  {
    const g = env(gl, errors, { dynamicParts: 64 });
    const ga = g.a;
    ga.finishPrograms();
    g.err('viewport finishPrograms');
    const img = ga.textures!.acquire('vp', { width: 4, height: 4 }, solid(200, 40, 40, 255))!;
    ga.surfaces!.set(0, { bucket: img.bucket, layer: img.layer, alphaRef: 0, luminosity: 0, translucency: 0, uvScrollU: 0, uvScrollV: 0, flags: 0 });
    // a triangle of 2 m in the XY plane of the part, its normal toward -Z (toward the camera, which looks along +Z)
    const geo = { positions: new Float32Array([-1, -1, 0, 1, -1, 0, 0, 1, 0]), normals: new Float32Array([0, 0, -1, 0, 0, -1, 0, 0, -1]), uvs: new Float32Array([0, 0, 1, 0, 0.5, 1]), indices: new Uint16Array([0, 1, 2]), surfaceIndices: [0] };
    const b = ga.arena!.add(geo, () => ({ slot: 0, list: 'opaque' })).batches[0];
    // a second model for the offscreen scenario: the same triangle through the ALPHA pipeline, texel alpha 128 (surface row 7)
    const imgA = ga.textures!.acquire('vp-alpha', { width: 4, height: 4 }, solid(200, 40, 40, 128))!;
    ga.surfaces!.set(7, { bucket: imgA.bucket, layer: imgA.layer, alphaRef: 0, luminosity: 0, translucency: 0, uvScrollU: 0, uvScrollV: 0, flags: 0 });
    const bA = ga.arena!.add(geo, () => ({ slot: 7, list: 'alpha' })).batches[0];
    // and a third through the CLIP pipeline (an alpha-tested cutout, texel alpha 160 kept by ref 0.2): its colour must read back straight, not brightened by 255 / 160
    const imgC = ga.textures!.acquire('vp-cutout', { width: 4, height: 4 }, solid(200, 40, 40, 160))!;
    ga.surfaces!.set(8, { bucket: imgC.bucket, layer: imgC.layer, alphaRef: 0.2, luminosity: 0, translucency: 0, uvScrollU: 0, uvScrollV: 0, flags: 0 });
    const bC = ga.arena!.add(geo, () => ({ slot: 8, list: 'clip' })).batches[0];
    const batches = new BatchTable();
    batches.push(PIPE_MESH_OPAQUE, img.bucket, 0, b.firstIndex, b.count);
    batches.push(PIPE_MESH_ALPHA, imgA.bucket, 7, bA.firstIndex, bA.count);
    batches.push(PIPE_MESH_CLIP, imgC.bucket, 8, bC.firstIndex, bC.count);
    const meshes = [{ batchStart: 0, batchEnd: 1, ordered: false, cx: 0, cy: 0, cz: 0, radius: 2, triangles: 1 }, { batchStart: 1, batchEnd: 2, ordered: false, cx: 0, cy: 0, cz: 0, radius: 2, triangles: 1 }, { batchStart: 2, batchEnd: 3, ordered: false, cx: 0, cy: 0, cz: 0, radius: 2, triangles: 1 }];
    const chains = [{ gfxId: 0x01000001, degrades: null, levelMesh: Int32Array.from([0]), sortX: 0, sortY: 0, sortZ: 0, boundsMesh: 0, key: 0, refs: 1, dead: false },
      { gfxId: 0x01000002, degrades: null, levelMesh: Int32Array.from([1]), sortX: 0, sortY: 0, sortZ: 0, boundsMesh: 1, key: 1, refs: 1, dead: false },
      { gfxId: 0x01000003, degrades: null, levelMesh: Int32Array.from([2]), sortX: 0, sortY: 0, sortZ: 0, boundsMesh: 2, key: 2, refs: 1, dead: false }];
    ga.world!.store = { batches, meshes, chains } as never;
    const rec: ObjectRec = { objId: 0x01000001, parts: [{ gfxId: 0x01000001, chain: 0, local: Float64Array.from(ident()), index: 0, scale: null }], key: 1, refs: 0 };
    const recA: ObjectRec = { objId: 0x01000002, parts: [{ gfxId: 0x01000002, chain: 1, local: Float64Array.from(ident()), index: 0, scale: null }], key: 2, refs: 0 };
    const recC: ObjectRec = { objId: 0x01000003, parts: [{ gfxId: 0x01000003, chain: 2, local: Float64Array.from(ident()), index: 0, scale: null }], key: 3, refs: 0 };
    const lib = { batches, meshes, chains, setupOf: () => null, objectFor: (id: number) => (id === 0x01000002 ? recA : id === 0x01000003 ? recC : rec), objectForParts: () => null } as unknown as ModelLib;
    // a fourth model for the flat-grey sRGB pin: the same triangle through the opaque pipeline, texel (160, 160, 160) (surface row 9)
    const imgG = ga.textures!.acquire('vp-grey', { width: 4, height: 4 }, solid(160, 160, 160, 255))!;
    ga.surfaces!.set(9, { bucket: imgG.bucket, layer: imgG.layer, alphaRef: 0, luminosity: 0, translucency: 0, uvScrollU: 0, uvScrollV: 0, flags: 0 });
    const bG = ga.arena!.add(geo, () => ({ slot: 9, list: 'opaque' })).batches[0];
    batches.push(PIPE_MESH_OPAQUE, imgG.bucket, 9, bG.firstIndex, bG.count);
    meshes.push({ batchStart: 3, batchEnd: 4, ordered: false, cx: 0, cy: 0, cz: 0, radius: 2, triangles: 1 });
    chains.push({ gfxId: 0x01000004, degrades: null, levelMesh: Int32Array.from([3]), sortX: 0, sortY: 0, sortZ: 0, boundsMesh: 3, key: 3, refs: 1, dead: false });
    const recG: ObjectRec = { objId: 0x01000004, parts: [{ gfxId: 0x01000004, chain: 3, local: Float64Array.from(ident()), index: 0, scale: null }], key: 4, refs: 0 };
    const objectForBase = lib.objectFor.bind(lib);
    (lib as unknown as { objectFor: (id: number, building: boolean) => ObjectRec | null }).objectFor = (id: number, building: boolean): ObjectRec | null => (id === 0x01000004 ? recG : objectForBase(id, building));
    const host: ViewportHost = {
      gl, cache: ga.cache, executor: ga.executor, world: ga.world!, dyn: ga.world!.dyn!, lib,
      arena: ga.arena!, textures: ga.textures!, parts: ga.parts!, surfaces: ga.surfaces!, detail: ga.detail, lights: ga.lights,
      get vao() { return ga.arena!.vertexArray; }, standardPipelines: () => ga.standardPipelines(),
      markerProgram: () => ga.programs?.programs.get('marker') ?? null,
      shadowOff: () => ga.shadowOff(), shadowLeave: () => ga.shadowLeave(),
    };
    const MAIN: number[] = [10, 20, 30];
    const run = (scale: number, clearColor: [number, number, number, number] | null): Uint8Array => {
      const vp = new Viewport(host, { rect: { x: 16, y: 16, width: 32, height: 32 }, cullNone: true, clearColor });
      vp.setCamera([0, -3, 0], 0);
      vp.setLight([0, 1, 0], 0.5); // travels along +y AC: lights the faces that face the camera
      const h = vp.objects.create({ setupId: 0x01000001, objScale: scale });
      vp.objects.setPose(h, creatureEntryInto(new Float64Array(16), [0, 0, 0], 0));
      gl.bindFramebuffer(gl.FRAMEBUFFER, null);
      gl.viewport(0, 0, W, H);
      gl.clearColor(MAIN[0] / 255, MAIN[1] / 255, MAIN[2] / 255, 1);
      gl.depthMask(true);
      gl.clear(gl.COLOR_BUFFER_BIT | gl.DEPTH_BUFFER_BIT | gl.STENCIL_BUFFER_BIT);
      ga.invalidateGlState(); // the host's contract
      ga.cache.resetFrame();
      vp.render({ framebuffer: null }, 0);
      g.err('viewport render');
      const buf = new Uint8Array(W * H * 4);
      gl.readPixels(0, 0, W, H, gl.RGBA, gl.UNSIGNED_BYTE, buf);
      vp.dispose();
      return buf;
    };
    const sample = (name: string, buf: Uint8Array, x: number, y: number, want: number[]): Sample => ({ name, x, y, got: px(buf, x, y), want, ok: near(px(buf, x, y), want) });
    // texel (200, 40, 40) x (ambient 0.3 + light 0.5 x dot(n, toLight) 1) = x 0.8
    const LIT = [160, 32, 32];
    // 1. an object far larger than the rect: the rect is filled with the lit texel, everything outside is the main frame's
    const big = run(30, null);
    const s1 = [sample('rect centre', big, 32, 32, LIT), sample('rect corner (inside)', big, 17, 17, LIT), sample('rect corner (inside)', big, 46, 46, LIT),
      sample('left of the rect', big, 15, 32, MAIN), sample('below the rect', big, 32, 15, MAIN), sample('above the rect', big, 32, 48, MAIN), sample('far corner', big, 60, 60, MAIN)];
    results.push({ name: 'viewport: a huge object fills its rect and nothing outside it (scissor and frustum agree)', samples: s1, ok: s1.every((s) => s.ok) });
    // 2. a small object with no clear colour: the rect keeps what was there (retail draws over the UI), the object is lit
    const small = run(0.3, null);
    const s2 = [sample('object', small, 32, 32, LIT), sample('rect, off the object (kept)', small, 20, 32, MAIN), sample('outside the rect', small, 8, 32, MAIN)];
    results.push({ name: 'viewport: a small object over a kept background (no colour clear)', samples: s2, ok: s2.every((s) => s.ok) });
    // 3. with a clear colour the rect is cleared first
    const cleared = run(0.3, [0, 0, 0, 1]);
    const s3 = [sample('object', cleared, 32, 32, LIT), sample('rect, off the object (cleared)', cleared, 20, 32, [0, 0, 0]), sample('outside the rect', cleared, 8, 32, MAIN)];
    results.push({ name: 'viewport: a clear colour clears the rect only', samples: s3, ok: s3.every((s) => s.ok) });

    // 4. particles in the viewport (A4.8b): an emitter on a viewport object draws in the viewport's render, lit by ITS light and seen by ITS camera, and not in the
    //    world's pass; a world emitter of the same manager draws in the world's pass and not in the viewport's.
    {
      const HWID = 0x01000777;
      const recP: ObjectRec = { objId: HWID, parts: [{ gfxId: HWID, chain: 0, local: Float64Array.from(ident()), index: 0, scale: null }], key: 2, refs: 0 };
      const plibV = { batches, meshes, chains, objectFor: (id: number) => (id === HWID ? recP : null), retainObject() { /* none */ }, releaseObject() { /* none */ } } as unknown as ModelLib;
      const vref: { v: Viewport | null } = { v: null };
      const mainP = new Particles({ ...particleHostOf(ga, plibV), scopeFor: (hh: number) => (vref.v !== null && vref.v.owns(hh) ? vref.v.particleLayer() : null) }, { getFileData: () => null });
      const pinfo = (): ParticleEmitterInfo => ({
        emitterType: 1, particleType: 1, birthrate: 100, maxParticles: 1, initialParticles: 1, totalParticles: 0, totalSeconds: 0, lifespan: 100, lifespanRand: 0,
        offsetDir: { x: 0, y: 0, z: 0 }, minOffset: 0, maxOffset: 0, a: { x: 0, y: 0, z: 0 }, minA: 0, maxA: 0, b: { x: 0, y: 0, z: 0 }, minB: 0, maxB: 0, c: { x: 0, y: 0, z: 0 }, minC: 0, maxC: 0,
        startScale: 0.3, finalScale: 0.3, scaleRand: 0, startTrans: 0, finalTrans: 0, transRand: 0, isParentLocal: 0, hwGfxObjId: HWID, gfxObjId: 0,
      }) as unknown as ParticleEmitterInfo;
      const vpP = new Viewport({ ...host, particles: mainP }, { rect: { x: 16, y: 16, width: 32, height: 32 }, cullNone: true });
      vref.v = vpP;
      vpP.setCamera([0, -3, 0], 0);
      vpP.setLight([0, 1, 0], 0.5);
      const owner = vpP.objects.create({ setupId: 0x01000001, objScale: 0.01 });
      vpP.objects.setPose(owner, creatureEntryInto(new Float64Array(16), [0, 0, 0], 0));
      mainP.start(pinfo(), owner, -1, { x: 0, y: 0, z: 0 }, { inLandCell: false }); // a viewport object: the viewport's layer
      mainP.start(pinfo(), { matrix: translate(0.3, 0, 0) }, -1, { x: 0, y: 0, z: 0 }, { inLandCell: true }); // a world emitter 0.3 m to the side
      mainP.update(0.016);
      const clearMain = (): void => {
        gl.bindFramebuffer(gl.FRAMEBUFFER, null);
        gl.viewport(0, 0, W, H);
        gl.clearColor(MAIN[0] / 255, MAIN[1] / 255, MAIN[2] / 255, 1);
        gl.depthMask(true);
        gl.clear(gl.COLOR_BUFFER_BIT | gl.DEPTH_BUFFER_BIT | gl.STENCIL_BUFFER_BIT);
        ga.invalidateGlState();
        ga.cache.resetFrame();
      };
      const readAll = (): Uint8Array => { const buf = new Uint8Array(W * H * 4); gl.readPixels(0, 0, W, H, gl.RGBA, gl.UNSIGNED_BYTE, buf); return buf; };
      const sidePx = toPix(0.3, -0.1);
      // the viewport render: the viewport emitter's lit particle at the rect centre; the world emitter's place (inside the rect) stays the kept background
      clearMain();
      vpP.render({ framebuffer: null }, 0);
      g.err('viewport particles render');
      const vb = readAll();
      const sv = [sample('viewport emitter: lit particle at the rect centre', vb, 32, 32, LIT), sample('world emitter is not drawn in the viewport', vb, sidePx[0], sidePx[1], MAIN),
        sample('outside the rect', vb, 8, 32, MAIN)];
      results.push({ name: 'viewport particles: an emitter on a viewport object draws in the viewport, lit by its light; a world emitter does not', samples: sv, ok: sv.every((q) => q.ok), note: `layer instances ${vpP.particlesIfAny?.stats.instances}` });
      // the world pass: the world emitter draws (the unlit surface colour under the default frame); the viewport emitter's place stays the background
      clearMain();
      g.frame({}, [0, 0, 0], [0, 0, 0]);
      mainP.beginFrame({ cameraPos: [0, 0, 0], degMul: 0 });
      const wDraws = mainP.draw(0) + mainP.draw(1); // the geometry's winding under the identity frame is not what this checks: the draw is counted, the pixel is not read
      g.err('viewport particles world pass');
      const wb = readAll();
      const sw = [sample('the viewport emitter is not drawn in the world pass', wb, 32, 32, MAIN)];
      results.push({ name: 'viewport particles: the world pass lays out and draws only the world emitter, never the viewport emitter', samples: sw, ok: sw.every((q) => q.ok) && wDraws === 1 && mainP.instanceCount === 1, note: `world draws ${wDraws}, instances ${mainP.instanceCount}` });
      vpP.dispose();
      mainP.dispose();
    }

    // 5. an offscreen target (A4.8c.1): the picture lands in the framebuffer the core made, not on the canvas, top row first, display-encoded, alpha = coverage.
    {
      const OW = 48, OH = 32;
      const vp = new Viewport(host, { rect: { x: 0, y: 0, width: 8, height: 8 }, cullNone: true }); // the rect is ignored for an image target
      vp.setCamera([0, -3, 0], 0);
      vp.setLight([0, 1, 0], 0.5);
      // the object is above the middle and to the right (AC x east, z up): the camera sees AC +x on the right, so it lands in the upper right of the picture
      const h = vp.objects.create({ setupId: 0x01000001, objScale: 0.3 });
      vp.objects.setPose(h, creatureEntryInto(new Float64Array(16), [0.9, 0, 0.6], 0));
      const off = vp.offscreen(OW, OH);
      const into = new Uint8Array(OW * OH * 4); // one caller buffer, reused for every read below
      const at = (buf: Uint8Array, x: number, y: number): number[] => { const i = (y * OW + x) * 4; return [buf[i], buf[i + 1], buf[i + 2], buf[i + 3]]; };
      const near4 = (a: number[], b: number[]): boolean => a.every((v, i) => Math.abs(v - b[i]) <= TOL);
      const s4 = (name: string, buf: Uint8Array, x: number, y: number, want: number[]): Sample => ({ name, x, y, got: at(buf, x, y), want, ok: near4(at(buf, x, y), want) });
      const frameOnce = (): void => {
        // the canvas holds MAIN: an offscreen render must leave it alone
        gl.bindFramebuffer(gl.FRAMEBUFFER, null);
        gl.viewport(0, 0, W, H);
        gl.clearColor(MAIN[0] / 255, MAIN[1] / 255, MAIN[2] / 255, 1);
        gl.depthMask(true);
        gl.clear(gl.COLOR_BUFFER_BIT | gl.DEPTH_BUFFER_BIT | gl.STENCIL_BUFFER_BIT);
        ga.invalidateGlState();
        ga.cache.resetFrame();
        vp.render(off.target, 0);
        g.err('viewport offscreen render');
      };
      frameOnce();
      const ok1 = off.read(into);
      g.err('viewport offscreen read');
      // the colour the host's three.js path puts in the ImageData for the same lit face: the target there holds LINEAR bytes, `copyRenderTargetToImageData` encodes them
      const linearByte = (c: number): number => { const v = c / 255; return Math.round((v <= 0.04045 ? v / 12.92 : Math.pow((v + 0.055) / 1.055, 2.4)) * 255); };
      const lin = new Uint8Array(4 * 4); // a 4 x 1 strip is enough for the function: the one lit pixel, and a transparent one
      lin.set([linearByte(LIT[0]), linearByte(LIT[1]), linearByte(LIT[2]), 255], 0);
      const threePath = new Uint8ClampedArray(4 * 4);
      copyRenderTargetToImageData(lin, 4, 1, threePath);
      const three = [threePath[0], threePath[1], threePath[2], threePath[3]];
      const mirror = at(into, OW - 1 - 36, 8); // where a left-right flip would put the object
      const flipped = at(into, 36, OH - 1 - 8); // where a top-bottom flip would put it
      const sm = [s4('figure (upper right): lit texel, alpha 255', into, 36, 8, [...LIT, 255]), s4('figure vs the three.js path (linear target, CPU encode): same colour within tolerance', into, 36, 8, three),
        s4('surround, top left: transparent', into, 2, 2, [0, 0, 0, 0]), s4('surround, bottom right: transparent', into, OW - 3, OH - 3, [0, 0, 0, 0]),
        { name: 'no left-right flip: the mirrored place is empty', x: OW - 1 - 36, y: 8, got: mirror, want: [0, 0, 0, 0], ok: near4(mirror, [0, 0, 0, 0]) },
        { name: 'no top-bottom flip: the vertically mirrored place is empty', x: 36, y: OH - 1 - 8, got: flipped, want: [0, 0, 0, 0], ok: near4(flipped, [0, 0, 0, 0]) }];
      // the canvas was not drawn to
      gl.bindFramebuffer(gl.FRAMEBUFFER, null);
      const canvasBuf = new Uint8Array(W * H * 4); gl.readPixels(0, 0, W, H, gl.RGBA, gl.UNSIGNED_BYTE, canvasBuf);
      sm.push({ name: 'the canvas under the offscreen render is untouched', x: 32, y: 32, got: px(canvasBuf, 32, 32), want: MAIN, ok: near(px(canvasBuf, 32, 32), MAIN) });
      // a second frame with the object moved to the left: the first frame's pixels are gone (the colour is cleared each frame) and the same buffer reads again
      vp.objects.setPose(h, creatureEntryInto(new Float64Array(16), [-0.9, 0, 0.6], 0));
      frameOnce();
      const ok2 = off.read(into);
      sm.push(s4('second frame: the old place is cleared back to transparent', into, 36, 8, [0, 0, 0, 0]), s4('second frame: the object is at its new place', into, OW - 1 - 36, 8, [...LIT, 255]));
      results.push({ name: 'viewport offscreen: figure alpha 255 and lit colour, surround alpha 0, upright, canvas untouched, cleared each frame, same colour as the three.js path', samples: sm, ok: ok1 && ok2 && sm.every((q) => q.ok), note: `three path ${three}` });
      vp.dispose();

      // a translucent surface (texel alpha 128) over the transparent clear: alpha is COVERAGE (about 128), not alpha squared (about 64); GL's colour there is premultiplied by it (80, 16, 16) and `read` un-premultiplies it, so the bytes are the straight lit colour at alpha 128
      const vpA = new Viewport(host, { rect: { x: 0, y: 0, width: 8, height: 8 }, cullNone: true });
      vpA.setCamera([0, -3, 0], 0);
      vpA.setLight([0, 1, 0], 0.5);
      const hA = vpA.objects.create({ setupId: 0x01000002, objScale: 0.6 });
      vpA.objects.setPose(hA, creatureEntryInto(new Float64Array(16), [0, 0, 0], 0));
      const offA = vpA.offscreen(OW, OH);
      ga.invalidateGlState(); ga.cache.resetFrame();
      vpA.render(offA.target, 0);
      g.err('viewport offscreen alpha render');
      const okA = offA.read(into);
      const sa = [s4('translucent figure: alpha is coverage (128), colour straight (the lit colour, un-premultiplied by read)', into, 24, 16, [LIT[0], LIT[1], LIT[2], 128])];
      results.push({ name: 'viewport offscreen: an alpha-blended surface over the transparent clear keeps alpha = coverage', samples: sa, ok: okA && sa.every((q) => q.ok), note: `got ${at(into, 24, 16)}` });
      vpA.dispose();

      // an alpha-tested cutout (texel alpha 160, kept by the ref) at the same place: GL's colour is the straight lit colour with alpha 160 (the clip blend premultiplies it
      // in an image target), and `read` un-premultiplies, so the bytes are the straight lit colour; the old (ONE, ONE_MINUS_SRC_ALPHA) mapping read back 255 / 160 too bright
      const vpC = new Viewport(host, { rect: { x: 0, y: 0, width: 8, height: 8 }, cullNone: true });
      vpC.setCamera([0, -3, 0], 0);
      vpC.setLight([0, 1, 0], 0.5);
      const hC = vpC.objects.create({ setupId: 0x01000003, objScale: 0.6 });
      vpC.objects.setPose(hC, creatureEntryInto(new Float64Array(16), [0, 0, 0], 0));
      const offC = vpC.offscreen(OW, OH);
      ga.invalidateGlState(); ga.cache.resetFrame();
      vpC.render(offC.target, 0);
      g.err('viewport offscreen cutout render');
      const okC = offC.read(into);
      const sc = [s4('cutout figure: alpha is the texel alpha (160), colour straight (the lit colour, not brightened by 255 / 160)', into, 24, 16, [LIT[0], LIT[1], LIT[2], 160])];
      results.push({ name: 'viewport offscreen: an alpha-tested (clip) surface keeps its straight colour at its fractional alpha', samples: sc, ok: okC && sc.every((q) => q.ok), note: `got ${at(into, 24, 16)}` });
      vpC.dispose();

      // MSAA (the front door doll's antialiased edges): the same opaque triangle, turned so its edges are slanted, at a size that fills the picture. With multisampling the resolve
      // gives the edge pixels a coverage alpha BETWEEN 0 and 255 whose straight colour is still the lit colour; a single-sample target has only 0 and 255. The device's own
      // sample count is `samples` (0 = no multisampling: the check then only reports it).
      const BW = 96, BH = 96;
      const vpM = new Viewport(host, { rect: { x: 0, y: 0, width: 8, height: 8 }, cullNone: true });
      vpM.setCamera([0, -3, 0], 0);
      vpM.setLight([0, 1, 0], 0.5);
      const hM = vpM.objects.create({ setupId: 0x01000001, objScale: 0.9 });
      vpM.objects.setPose(hM, creatureEntryInto(new Float64Array(16), [0, 0, 0], 0));
      const offM = vpM.offscreen(BW, BH);
      ga.invalidateGlState(); ga.cache.resetFrame();
      vpM.render(offM.target, 0);
      g.err('viewport offscreen msaa render');
      const bufM = new Uint8Array(BW * BH * 4);
      const okM = offM.read(bufM);
      g.err('viewport offscreen msaa read');
      let partial = 0, wrongColour = 0, full = 0, empty = 0;
      for (let i = 0; i < BW * BH * 4; i += 4) {
        const a = bufM[i + 3];
        if (a === 255) { full++; continue; }
        if (a === 0) { empty++; continue; }
        partial++;
        if (a >= 64 && (Math.abs(bufM[i] - LIT[0]) > 6 || Math.abs(bufM[i + 1] - LIT[1]) > 6 || Math.abs(bufM[i + 2] - LIT[2]) > 6)) wrongColour++;
      }
      const samplesN = (offM as unknown as { samples?: number }).samples ?? 0;
      const msaaOk = okM && full > 100 && empty > 100 && (samplesN === 0 || (partial >= 40 && wrongColour === 0));
      results.push({ name: 'viewport offscreen: MSAA gives the silhouette edge pixels an intermediate alpha with the straight lit colour (device samples ' + samplesN + ')', samples: [], ok: msaaOk,
        note: `samples ${samplesN}; full ${full}, empty ${empty}, partial-alpha ${partial}, partial pixels with a wrong colour ${wrongColour}` });
      vpM.dispose();

      // The front door doll's DIRECT draw (preview/stage.ts, creatureViews `presentCanvas`): the viewport renders as an image target into the DEFAULT framebuffer of a
      // premultipliedAlpha + antialias canvas of its own, and a 2D canvas takes it with drawImage. Same scene as the offscreen read() above (the straight reference). Checked on
      // the 2D canvas's pixels: (1) over a transparent page the straight colour and the coverage alpha match the offscreen read at every pixel (alpha within 3, colour within
      // 6 where alpha >= 64), and (2) over a WHITE page the composite equals the straight reference composited by hand (no dark fringe: within 6). With antialias granted the
      // edge pixels are partial (the stage uses this path only for a context that reads back antialias true).
      {
        const c2 = document.createElement('canvas');
        c2.width = BW; c2.height = BH;
        const gl2 = c2.getContext('webgl2', { alpha: true, antialias: true, depth: true, premultipliedAlpha: true, stencil: true }) as WebGL2RenderingContext | null;
        if (!gl2) {
          results.push({ name: 'viewport default framebuffer: an image target drawn into a premultiplied antialiased canvas and taken with drawImage', samples: [], ok: false, note: 'no second WebGL2 context' });
        } else {
          const granted = gl2.getContextAttributes()?.antialias === true;
          const g2 = env(gl2, errors, { dynamicParts: 64 });
          const a2 = g2.a;
          a2.finishPrograms();
          const im2 = a2.textures!.acquire('vp-direct', { width: 4, height: 4 }, solid(200, 40, 40, 255))!;
          a2.surfaces!.set(0, { bucket: im2.bucket, layer: im2.layer, alphaRef: 0, luminosity: 0, translucency: 0, uvScrollU: 0, uvScrollV: 0, flags: 0 });
          const b2 = a2.arena!.add(geo, () => ({ slot: 0, list: 'opaque' })).batches[0];
          const batches2 = new BatchTable();
          batches2.push(PIPE_MESH_OPAQUE, im2.bucket, 0, b2.firstIndex, b2.count);
          const meshes2 = [{ batchStart: 0, batchEnd: 1, ordered: false, cx: 0, cy: 0, cz: 0, radius: 2, triangles: 1 }];
          const chains2 = [{ gfxId: 0x01000001, degrades: null, levelMesh: Int32Array.from([0]), sortX: 0, sortY: 0, sortZ: 0, boundsMesh: 0, key: 1, refs: 1, dead: false }];
          a2.world!.store = { batches: batches2, meshes: meshes2, chains: chains2 } as never;
          const rec2: ObjectRec = { objId: 0x01000001, parts: [{ gfxId: 0x01000001, chain: 0, local: Float64Array.from(ident()), index: 0, scale: null }], key: 1, refs: 0 };
          const lib2 = { batches: batches2, meshes: meshes2, chains: chains2, setupOf: () => null, objectFor: () => rec2, objectForParts: () => null } as unknown as ModelLib;
          const host2: ViewportHost = {
            gl: gl2, cache: a2.cache, executor: a2.executor, world: a2.world!, dyn: a2.world!.dyn!, lib: lib2,
            arena: a2.arena!, textures: a2.textures!, parts: a2.parts!, surfaces: a2.surfaces!, detail: a2.detail, lights: a2.lights,
            get vao() { return a2.arena!.vertexArray; }, standardPipelines: () => a2.standardPipelines(),
            markerProgram: () => a2.programs?.programs.get('marker') ?? null,
            shadowOff: () => a2.shadowOff(), shadowLeave: () => a2.shadowLeave(),
          };
          const vpD = new Viewport(host2, { rect: { x: 0, y: 0, width: 8, height: 8 }, cullNone: true });
          vpD.setCamera([0, -3, 0], 0);
          vpD.setLight([0, 1, 0], 0.5);
          const hD = vpD.objects.create({ setupId: 0x01000001, objScale: 0.9 });
          vpD.objects.setPose(hD, creatureEntryInto(new Float64Array(16), [0, 0, 0], 0));
          const offD = vpD.offscreen(BW, BH);
          a2.invalidateGlState(); a2.cache.resetFrame();
          vpD.render(offD.target, 0);
          const ref = new Uint8Array(BW * BH * 4);
          const okRef = offD.read(ref);
          g2.err('direct: offscreen reference');
          a2.invalidateGlState(); a2.cache.resetFrame();
          vpD.render({ framebuffer: null, image: true, width: BW, height: BH }, 0);
          g2.err('direct: default framebuffer render');
          const page = document.createElement('canvas');
          page.width = BW; page.height = BH;
          const c2d = page.getContext('2d', { willReadFrequently: true })!;
          c2d.clearRect(0, 0, BW, BH);
          c2d.drawImage(c2, 0, 0);
          const onClear = c2d.getImageData(0, 0, BW, BH).data;
          c2d.fillStyle = '#fff'; c2d.fillRect(0, 0, BW, BH);
          c2d.drawImage(c2, 0, 0); // same task: the drawing buffer is still the frame just rendered
          const onWhite = c2d.getImageData(0, 0, BW, BH).data;
          let partial = 0, alphaBad = 0, colourBad = 0, whiteBad = 0, full = 0;
          for (let i = 0; i < BW * BH * 4; i += 4) {
            const ra = ref[i + 3], a = onClear[i + 3];
            if (ra === 255) full++; else if (ra > 0) partial++;
            if (Math.abs(a - ra) > 3) alphaBad++;
            if (ra >= 64 && (Math.abs(onClear[i] - ref[i]) > 6 || Math.abs(onClear[i + 1] - ref[i + 1]) > 6 || Math.abs(onClear[i + 2] - ref[i + 2]) > 6)) colourBad++;
            for (let c = 0; c < 3; c++) {
              const want = ref[i + c] * ra / 255 + 255 * (1 - ra / 255);
              if (Math.abs(onWhite[i + c] - want) > 6) { whiteBad++; break; }
            }
          }
          const ok = okRef && full > 100 && alphaBad === 0 && colourBad === 0 && whiteBad === 0 && (!granted || partial >= 40);
          vpD.dispose();
          results.push({ name: 'viewport default framebuffer: an image target in a premultiplied antialiased canvas, taken with drawImage, equals the offscreen read over a clear and over white (context antialias ' + granted + ')',
            samples: [], ok, note: `full ${full}, partial-alpha ${partial}, alpha off by >3: ${alphaBad}, colour off by >6: ${colourBad}, over-white pixels off by >6: ${whiteBad}` });
        }
      }

      // a flat grey: texel (160, 160, 160) x lighting 0.8 = display byte 128 in R, G and B. The target is plain RGBA8 holding the gamma-space product as it is (acgl2's colour is
      // retail's display-space product); a decode-then-encode (the old CPU path applied to a display target) would read ~55 or ~188, and an extra shader encode ~188.
      const vpG = new Viewport(host, { rect: { x: 0, y: 0, width: 8, height: 8 }, cullNone: true });
      vpG.setCamera([0, -3, 0], 0);
      vpG.setLight([0, 1, 0], 0.5);
      const hG = vpG.objects.create({ setupId: 0x01000004, objScale: 0.6 });
      vpG.objects.setPose(hG, creatureEntryInto(new Float64Array(16), [0, 0, 0], 0));
      const offG = vpG.offscreen(OW, OH);
      ga.invalidateGlState(); ga.cache.resetFrame();
      vpG.render(offG.target, 0);
      g.err('viewport offscreen grey render');
      const okG = offG.read(into);
      const sg = [s4('flat grey figure: R, G and B are the lit grey (128) as the target holds it, alpha 255', into, 24, 16, [128, 128, 128, 255])];
      results.push({ name: 'viewport offscreen: a flat grey reads back as the same grey bytes (single sRGB encode, none on the CPU)', samples: sg, ok: okG && sg.every((q) => q.ok), note: `got ${at(into, 24, 16)}` });
      vpG.dispose();
    }

    // 5. a scene viewport (C11): a free look-at camera and the viewport's own marker pass, drawn into an offscreen image like the Dungeon 3D View does. The camera is in the
    //    renderer's frame at -Z looking toward +Z (the frame a scene built for a right-handed camera maps to by negating z), so +x lands on the screen's right and +y on its top.
    {
      const SW = 64, SH = 64;
      const CLEAR_PX = [40, 60, 80];
      const sv = new Viewport(host, { rect: { x: 0, y: 0, width: 8, height: 8 }, cullNone: true, clearColor: [CLEAR_PX[0] / 255, CLEAR_PX[1] / 255, CLEAR_PX[2] / 255, 1] });
      const mk = sv.markers;
      mk.defineMesh(1, [-1, -1, 0, 1, -1, 0, 1, 1, 0, -1, 1, 0], [0, 1, 2, 0, 2, 3]);
      const off = sv.offscreen(SW, SH);
      const into = new Uint8Array(SW * SH * 4);
      const at = (x: number, y: number): number[] => { const i = (y * SW + x) * 4; return [into[i], into[i + 1], into[i + 2], into[i + 3]]; };
      const samp = (name: string, x: number, y: number, want: number[]): Sample => ({ name, x, y, got: at(x, y), want, ok: at(x, y).every((v, i) => Math.abs(v - want[i]) <= TOL) });
      type Q = { x?: number; y?: number; z?: number; s?: number; r?: number; g?: number; b?: number; a?: number; shade?: number; blend?: number; depth?: number; order?: number };
      const draw = (eyeZ: number, quads: Q[]): void => {
        sv.setLookAt([0, 0, eyeZ], [0, 0, 0], 45, 0.5, 100);
        mk.begin();
        for (const q of quads) {
          const it = mk.next();
          it.mesh = 1; it.x = q.x ?? 0; it.y = q.y ?? 0; it.z = q.z ?? 0; it.sx = it.sy = it.sz = q.s ?? 2;
          it.r = q.r ?? 1; it.g = q.g ?? 1; it.b = q.b ?? 1; it.a = q.a ?? 1;
          it.shade = q.shade ?? 0; it.blend = q.blend ?? 0; it.depth = q.depth ?? 0; it.order = q.order ?? 0;
        }
        ga.invalidateGlState(); ga.cache.resetFrame();
        sv.render(off.target, 0);
        g.err('scene viewport render');
        off.read(into);
      };
      const LITSHADE = 3;
      // the light toward the camera (renderer -Z): it travels along +y AC. A face turned to the camera is lit fully: tint 1 x 1 / pi = 0.3183 linear = 153 encoded.
      sv.setLight([0, 1, 0], 1); sv.setAmbient(0);
      mk.setHemisphere([0, 0, 0], [0, 0, 0]);
      draw(-10, [{ shade: LITSHADE }]);
      const sA = [samp('lit quad, sun only, facing the camera: 1 / pi encoded', 32, 32, [153, 153, 153, 255]), samp('clear colour outside the quad', 4, 4, [...CLEAR_PX, 255])];
      results.push({ name: 'scene viewport: a lit face toward the sun is tint x sun / pi (encoded), the rect is cleared to the clear colour', samples: sA, ok: sA.every((q) => q.ok) });
      // seen from behind, the flat normal turns to the viewer, which now faces away from the sun: black (control: not the clear colour)
      draw(10, [{ shade: LITSHADE }]);
      const sB = [samp('the same quad from behind: unlit by the sun, not the clear colour', 32, 32, [0, 0, 0, 255])];
      results.push({ name: 'scene viewport: the lit face turns to the viewer (both sides lit by what they face)', samples: sB, ok: sB.every((q) => q.ok) });
      // hemisphere only: a vertical face takes half sky and half ground (n.y = 0): sky (pi, 0, 0), ground (0, pi, 0) -> (0.5, 0.5, 0) linear
      sv.setLight([0, 1, 0], 0);
      mk.setHemisphere([Math.PI, 0, 0], [0, Math.PI, 0]);
      draw(-10, [{ shade: LITSHADE }]);
      const sC = [samp('vertical face: the mean of sky and ground (0.5, 0.5, 0) linear = 188, 188, 0', 32, 32, [188, 188, 0, 255])];
      results.push({ name: 'scene viewport: the hemisphere light weights sky and ground by the normal\'s y', samples: sC, ok: sC.every((q) => q.ok) });
      // orientation: +x on the right, +y on the top (no mirror image of the scene)
      draw(-10, [{ x: 3, s: 1, r: 1, g: 0, b: 0 }, { y: 3, s: 1, r: 0, g: 0, b: 1 }]);
      const sD = [samp('+x quad (red) on the right', 55, 32, [255, 0, 0, 255]), samp('nothing on the left', 9, 32, [...CLEAR_PX, 255]), samp('+y quad (blue) on the top', 32, 9, [0, 0, 255, 255]), samp('nothing at the bottom', 32, 55, [...CLEAR_PX, 255])];
      results.push({ name: 'scene viewport: the camera is not a mirror image (+x right, +y up, as the AC camera sees them)', samples: sD, ok: sD.every((q) => q.ok) });
      // depth: a blended green quad BEHIND an opaque red one is hidden by it; with the depth test off it draws over
      const front = { z: -3, s: 3, r: 1, g: 0, b: 0, blend: 2 };
      draw(-10, [front, { z: 0, s: 3, r: 0, g: 1, b: 0, order: 1 }]);
      const hidden = at(32, 32);
      draw(-10, [front, { z: 0, s: 3, r: 0, g: 1, b: 0, order: 1, depth: 2 }]);
      const over = at(32, 32);
      const sE = [{ name: 'behind the opaque quad: hidden (red)', x: 32, y: 32, got: hidden, want: [255, 0, 0, 255], ok: near(hidden.slice(0, 3), [255, 0, 0]) },
        { name: 'depth test off: over it (green)', x: 32, y: 32, got: over, want: [0, 255, 0, 255], ok: near(over.slice(0, 3), [0, 255, 0]) }];
      results.push({ name: 'scene viewport: a marker with the depth test off draws over a nearer opaque one (control: with it on it is hidden)', samples: sE, ok: sE.every((q) => q.ok) });
      // a blended item over the clear colour: 50% white over (40, 60, 80) in encoded space
      draw(-10, [{ s: 3, a: 0.5 }]);
      const sF = [samp('half-transparent white over the clear colour (encoded blend)', 32, 32, [Math.round((255 + 40) / 2), Math.round((255 + 60) / 2), Math.round((255 + 80) / 2), 255])];
      results.push({ name: 'scene viewport: a blended item mixes with what is behind it and the image stays opaque', samples: sF, ok: sF.every((q) => q.ok) });
      // the Dungeon 3D View's own setup at its own scale: a floor soup 20 m across seen from 48 m up-and-back, the view's hemisphere and sun, a floor at alpha 0.96 that writes depth
      // and a ghost floor below it, the camera at the orbit's default pitch. The floor must read as the formula says, not black.
      mk.defineMesh(2, [-10, 0, -10, 10, 0, -10, 10, 0, 10, -10, 0, -10, 10, 0, 10, -10, 0, 10], [0, 1, 2, 3, 4, 5]);
      mk.defineMesh(3, [-10, -6, -10, 10, -6, -10, 10, -6, 10, -10, -6, -10, 10, -6, 10, -10, -6, 10], [0, 1, 2, 3, 4, 5]);
      mk.setHemisphere([1.6, 1.4206, 1.1568], [0.0256, 0.0165, 0.0097]);
      sv.setLight([30, -20, -80], 1.2);
      sv.setAmbient(0);
      sv.setLookAt([0, 34, -34], [0, 0, 0], 45, 0.5, 600);
      mk.begin();
      for (const spec of [{ mesh: 2, a: 0.96, depth: 1, order: 0 }, { mesh: 3, a: 0.16, depth: 0, order: 1 }]) {
        const it = mk.next();
        it.mesh = spec.mesh; it.r = 0.1878; it.g = 0.2789; it.b = 0.3916; it.a = spec.a; it.shade = LITSHADE; it.depth = spec.depth; it.order = spec.order;
      }
      ga.invalidateGlState(); ga.cache.resetFrame();
      sv.render(off.target, 0);
      g.err('scene viewport dungeon-scale render');
      off.read(into);
      const sunN = Math.hypot(-30, 80, 20), nl = 80 / sunN; // the toward-sun direction in the renderer frame is (-30, 80, 20) / |.|; the floor normal is +y
      const enc = (lin: number): number => Math.round((lin <= 0.0031308 ? lin * 12.92 : 1.055 * Math.pow(lin, 1 / 2.4) - 0.055) * 255);
      const floorWant = [0.1878 * (1.6 + 1.2 * nl) / Math.PI, 0.2789 * (1.4206 + 1.2 * nl) / Math.PI, 0.3916 * (1.1568 + 1.2 * nl) / Math.PI].map(enc);
      const sG = [samp('the lit floor at the orbit scale (formula: tint x (sky + sun n.L) / pi, alpha 0.96 over the clear colour; the ghost floor below is behind it)', 32, 32, [...floorWant.map((v, i) => Math.round(v * 0.96 + CLEAR_PX[i] * 0.04)), 255])];
      results.push({ name: 'scene viewport: a dungeon-scale lit floor (the view\'s hemisphere, sun, alpha and depth write) reads as the formula says, not black', samples: sG, ok: sG.every((q) => q.ok), note: `want ${floorWant}` });
      sv.dispose();
    }
    ga.dispose();
  }

  // ---- particle records on the card: the record path of the particle vertex shader against the attribute path and an f64 reference (acgl2-smoke-particle-records.ts)
  const rctx = context();
  if (!rctx) { results.push({ name: 'particle records: a WebGL2 context', samples: [], ok: false }); }
  else {
    const re = env(rctx, errors);
    results.push(...particleRecordCases(rctx, re.a, W));
    re.a.dispose();
  }

  // ---- particles (A4.4): the real instanced draw on a real driver. One Still particle of a one-triangle mesh; the pixel proves the instance attributes (position,
  //      scale, opacity) reach the vertex stage, the divisor-1 pointers read the right instance, and a fading particle goes through the blended pipeline.
  const pctx = context();
  if (!pctx) { results.push({ name: 'particles: third context', samples: [], ok: false, note: 'no WebGL2 context' }); }
  else {
    const pe = env(pctx, errors);
    const pa = pe.a;
    const pfail = pa.finishPrograms();
    if (pfail) { out.linkFailure = pfail; return out; }
    const red = pa.textures!.acquire('p-red', { width: 4, height: 4 }, solid(200, 40, 40, 255))!;
    pa.surfaces!.set(0, { bucket: red.bucket, layer: red.layer, alphaRef: 0, luminosity: 0, translucency: 0, uvScrollU: 0, uvScrollV: 0, flags: 0 });
    const pbatch = pa.arena!.add(tri(0.5), () => ({ slot: 0, list: 'opaque' })).batches[0];
    const pBatches = new BatchTable();
    pBatches.push(PIPE_MESH_OPAQUE, red.bucket, 0, pbatch.firstIndex, pbatch.count);
    const HWID = 0x01000777;
    const plib = {
      batches: pBatches,
      meshes: [{ batchStart: 0, batchEnd: 1, ordered: false, cx: 0, cy: 0, cz: 0.5, radius: 1, triangles: 1 }],
      chains: [{ gfxId: HWID, degrades: null, levelMesh: Int32Array.of(0), sortX: 0, sortY: 0, sortZ: 0, boundsMesh: 0, key: 0, refs: 0, dead: false }],
      objectFor: () => ({ objId: HWID, parts: [{ gfxId: HWID, chain: 0, local: new Float64Array(16), index: 0, scale: null }], key: 0, refs: 0 }),
      retainObject() { /* none */ }, releaseObject() { /* none */ },
    } as unknown as ModelLib;
    const phost = particleHostOf(pa, plib);
    const emitter = (over: Record<string, unknown>): ParticleEmitterInfo => ({
      emitterType: 1, particleType: 1, birthrate: 100, maxParticles: 1, initialParticles: 1, totalParticles: 0, totalSeconds: 0, lifespan: 100, lifespanRand: 0,
      offsetDir: { x: 0, y: 0, z: 0 }, minOffset: 0, maxOffset: 0, a: { x: 0, y: 0, z: 0 }, minA: 0, maxA: 0, b: { x: 0, y: 0, z: 0 }, minB: 0, maxB: 0, c: { x: 0, y: 0, z: 0 }, minC: 0, maxC: 0,
      startScale: 1, finalScale: 1, scaleRand: 0, startTrans: 0, finalTrans: 0, transRand: 0, isParentLocal: 0, hwGfxObjId: HWID, gfxObjId: 0, ...over,
    }) as unknown as ParticleEmitterInfo;
    const WORLD = 1000; // the particle's world position: far from the origin, so the camera-relative f64 subtraction is exercised (f32 spacing here is 6e-5)
    let lastDraws = -1;
    const pdraw = (parts: Particles, pass: 0 | 1): Uint8Array => {
      pctx.bindFramebuffer(pctx.FRAMEBUFFER, null);
      pctx.viewport(0, 0, W, H);
      pctx.clearColor(0, 0, 0, 1); pctx.clearDepth(1); pctx.depthMask(true);
      pctx.clear(pctx.COLOR_BUFFER_BIT | pctx.DEPTH_BUFFER_BIT | pctx.STENCIL_BUFFER_BIT);
      pa.invalidateGlState();
      pa.cache.resetFrame();
      pe.frame({}, [0, 0, 0], [WORLD, 0, 0]);
      parts.beginFrame({ cameraPos: [WORLD, 0, 0], degMul: 0 });
      lastDraws = parts.draw(pass);
      pe.err(`particles draw pass ${pass}`);
      const buf = new Uint8Array(W * H * 4);
      pctx.readPixels(0, 0, W, H, pctx.RGBA, pctx.UNSIGNED_BYTE, buf);
      return buf;
    };
    const centreP = toPix(0, -0.1), farP = toPix(0.2, -0.28);
    const r3 = colours[0][1].slice(0, 3);
    const none = new Particles(phost, { getFileData: () => null });
    checkAt('particles: control - no emitter draws nothing', pdraw(none, 0), centreP[0], centreP[1], [0, 0, 0]);
    const one = new Particles(phost, { getFileData: () => null });
    one.start(emitter({}), { matrix: translate(WORLD, 0, 0) }, -1, { x: 0, y: 0, z: 0 }, { inLandCell: true });
    const b1 = pdraw(one, 0);
    checkAt('particles: an opaque particle of scale 1 draws the surface colour at its place', b1, centreP[0], centreP[1], r3, `draws ${lastDraws}, instances ${one.instanceCount}`);
    checkAt('particles: ... and not outside its own triangle (scale 1 stops at y = -0.2)', b1, farP[0], farP[1], [0, 0, 0]);
    const big = new Particles(phost, { getFileData: () => null });
    big.start(emitter({ startScale: 1.6, finalScale: 1.6 }), { matrix: translate(WORLD, 0, 0) }, -1, { x: 0, y: 0, z: 0 }, { inLandCell: true });
    checkAt('particles: the instance scale reaches the vertex stage (scale 1.6 covers the pixel scale 1 did not)', pdraw(big, 0), farP[0], farP[1], r3);
    const moved = new Particles(phost, { getFileData: () => null });
    moved.start(emitter({}), { matrix: translate(WORLD + 0.6, 0, 0) }, -1, { x: 0, y: 0, z: 0 }, { inLandCell: true });
    const bm = pdraw(moved, 0);
    const mp = toPix(0.6, -0.1);
    checkAt('particles: a particle 0.6 m from the camera in x draws at x = 0.6 (camera-relative position, f64 difference)', bm, mp[0], mp[1], r3);
    checkAt('particles: ... and leaves the centre empty', bm, centreP[0], centreP[1], [0, 0, 0]);
    // An ADOPTED emitter (A4.4c: the three.js ParticleSystem's own simulation, drawn by acgl2) lays out and draws byte-identically to the emitter acgl2 started itself from the
    // same state, and says nothing when its owner says it is not drawn.
    const adoptSim = new ParticleEmitterSim(emitter({}), () => 0.5, { x: 0, y: 0, z: 0 });
    adoptSim.setFrameQuat(0, 0, 0, 1); adoptSim.setFrameOrigin(WORLD, 0, 0); adoptSim.frameValid = true; adoptSim.burst(); adoptSim.updateOutputs();
    const adopted = new Particles(phost, { getFileData: () => null });
    const adoptedH = adopted.adopt(emitter({}), adoptSim, true);
    adopted.setAdoptedDrawn(adoptedH, true, true);
    const ba = pdraw(adopted, 0);
    checkAt('particles: an adopted emitter draws the surface colour at its place', ba, centreP[0], centreP[1], r3, `draws ${lastDraws}, instances ${adopted.instanceCount}`);
    results.push({ name: 'particles: an adopted emitter\'s frame is byte-identical to the emitter acgl2 started itself from the same state', samples: [], ok: ba.length === b1.length && ba.every((v, i) => v === b1[i]) });
    adopted.setAdoptedDrawn(adoptedH, false, true);
    checkAt('particles: an adopted emitter its owner says is not drawn draws nothing', pdraw(adopted, 0), centreP[0], centreP[1], [0, 0, 0]);
    // The world layer's instance buffer grows (A4.4c review F1): a one-instance layer holding one emitter, then a second emitter arrives, and the GPU buffer is re-allocated at the upload.
    const grow = new Particles(phost, { getFileData: () => null }, 1);
    grow.start(emitter({}), { matrix: translate(WORLD, 0, 0) }, -1, { x: 0, y: 0, z: 0 }, { inLandCell: true });
    const g1 = pdraw(grow, 0);
    checkAt('particles: a one-instance buffer draws its one particle', g1, centreP[0], centreP[1], r3);
    grow.start(emitter({}), { matrix: translate(WORLD + 0.6, 0, 0) }, -1, { x: 0, y: 0, z: 0 }, { inLandCell: true });
    const g2 = pdraw(grow, 0);
    checkAt('particles: a second emitter grows the buffer (and its GPU copy) and both draw: the first', g2, centreP[0], centreP[1], r3, `grown ${grow.stats.grown}, dropped ${grow.stats.dropped}, instances ${grow.instanceCount}`);
    checkAt('particles: ... and the second', g2, mp[0], mp[1], r3);
    const fade = new Particles(phost, { getFileData: () => null });
    fade.start(emitter({ startTrans: 0.5, finalTrans: 0.5 }), { matrix: translate(WORLD, 0, 0) }, -1, { x: 0, y: 0, z: 0 }, { inLandCell: true });
    results.push({ name: 'particles: a fading emitter has no opaque-pass record (its batches go to the blended pipeline)', samples: [], ok: (() => { pdraw(fade, 0); return fade.recordCount(0) === 0 && fade.recordCount(1) === 1; })() });
    checkAt('particles: a fading particle blends: opacity 0.5 over black is half the surface colour', pdraw(fade, 1), centreP[0], centreP[1], mul(r3, 0.5));
    results.push({ name: 'particles: the second pass of a plain emitter draws nothing (its batches are opaque)', samples: [], ok: (() => { const q = pdraw(one, 1); const g = px(q, centreP[0], centreP[1]); return near(g, [0, 0, 0]); })() });
    // The sky layer (A4.5b, rain and snow carriers): an emitter 2.4 m away with size 4 on a layer scaled by 1/4 draws as the 0.6 m, size 1 particle above: the position and the
    // size are both scaled about the viewer on a real driver, through the blended depth-off pipeline (the opaque batch blends: opacity 1 over black is the surface colour).
    const skyHost = new Particles(phost, { getFileData: () => null });
    const skyLayer = skyHost.createSkyLayer(0.25, 64);
    skyLayer.start(emitter({ startScale: 4, finalScale: 4 }), { matrix: translate(WORLD + 2.4, 0, 0) }, -1, { x: 0, y: 0, z: 0 }, { inLandCell: false });
    const bs = pdraw(skyLayer, 0);
    results.push({ name: 'sky particles: a weather emitter draws through the sky layer (an opaque batch blended, depth off)', samples: [], ok: lastDraws === 1, note: `draws ${lastDraws}, instances ${skyLayer.instanceCount}` });
    checkAt('sky particles: position and size are scaled by the view scale (2.4 m / size 4 lands where 0.6 m / size 1 does)', bs, mp[0], mp[1], r3);
    checkAt('sky particles: ... and the centre stays empty (an unscaled size 4 would cover it)', bs, centreP[0], centreP[1], [0, 0, 0]);
    pe.err('particles scenario');
    for (const q of [none, one, big, moved, fade, skyHost]) q.dispose();
    pa.dispose();
  }

  // ---- sky (A4.5): the real sky program on a real driver. A base-sky triangle (opaque, luminosity 1, no depth) draws the texel colour at a pixel that a depth-tested
  //      opaque draw would have failed against a nearer surface: the pixel proves the pass drew, lit the surface by its Emissive, and ignored depth. The control group
  //      draws nothing, and a sky with the weather gate off draws nothing of its after-sky object.
  const WORLD0 = 1000;
  const H2 = H;
  const sctx = context();
  if (!sctx) { results.push({ name: 'sky: fourth context', samples: [], ok: false, note: 'no WebGL2 context' }); }
  else {
    const se = env(sctx, errors);
    const sa = se.a;
    const sfail = sa.finishPrograms();
    if (sfail) { out.linkFailure = sfail; return out; }
    const sred = sa.textures!.acquire('s-red', { width: 4, height: 4 }, solid(200, 40, 40, 255))!;
    sa.surfaces!.set(0, { bucket: sred.bucket, layer: sred.layer, alphaRef: 0, luminosity: 0, translucency: 0, uvScrollU: 0, uvScrollV: 0, flags: 0 });
    const big = { positions: new Float32Array([-8, -8, 0.5, 8, -8, 0.5, 0, 8, 0.5]), normals: new Float32Array([0, 0, 1, 0, 0, 1, 0, 0, 1]), uvs: new Float32Array([0, 0, 1, 0, 0.5, 1]), indices: new Uint16Array([0, 1, 2]), surfaceIndices: [1] };
    const sb = sa.arena!.add(big, () => ({ slot: 0, list: 'opaque' })).batches[0];
    const sBatches = new BatchTable();
    sBatches.push(PIPE_MESH_OPAQUE, sred.bucket, 0, sb.firstIndex, sb.count);
    const SKYGFX = 0x01000b00;
    const slib = {
      batches: sBatches,
      meshes: [{ batchStart: 0, batchEnd: 1, ordered: false, cx: 0, cy: 0, cz: 0.5, radius: 20, triangles: 1 }],
      chains: [{ gfxId: SKYGFX, degrades: null, levelMesh: Int32Array.of(0), sortX: 0, sortY: 0, sortZ: 0, boundsMesh: 0, key: 0, refs: 0, dead: false }],
      objectFor: () => ({ objId: SKYGFX, parts: [{ gfxId: SKYGFX, chain: 0, local: new Float64Array([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1]), index: 0, scale: null }], key: 0, refs: 0 }),
      retainObject() { /* none */ }, releaseObject() { /* none */ },
    } as unknown as ModelLib;
    const skyObj = (gfx: number, properties: number) => ({ beginTime: 0, endTime: 0, beginAngle: 0, endAngle: 0, texVelocityX: 0, texVelocityY: 0, defaultGFXObjectId: gfx, defaultPESObjectId: 0, properties });
    const skyKey = { begin: 0, dirBright: 1, dirHeading: 0, dirPitch: 0, dirColor: 0, ambBright: 1, ambColor: 0, minWorldFog: 0, maxWorldFog: 0, worldFogColor: 0, worldFog: 0, skyObjReplace: [{ objectIndex: 0, gfxObjId: 0, rotate: 0, transparent: -1, luminosity: 100, maxBright: 0 }, { objectIndex: 1, gfxObjId: 0, rotate: 0, transparent: -1, luminosity: 100, maxBright: 0 }] };
    const groups = [{ chanceOfOccur: 1, dayName: 'smoke', skyObjects: [skyObj(SKYGFX, 0), skyObj(SKYGFX, 0xD)], skyTime: [skyKey] }, { chanceOfOccur: 1, dayName: 'empty', skyObjects: [], skyTime: [skyKey] }] as never;
    const sky = new SkyPass(particleHostOf(sa, slib), groups);
    const sin = { dayGroup: 0, timeOfDay: 0.1, weatherEnabled: true, playerOutside: true, fogOverrideActive: false, cloudUvTime: 0, follow: true };
    const scam = new Float64Array([WORLD0, 0, 0]);
    const sdraw = (input: typeof sin, pass: 0 | 1, nearer: boolean): Uint8Array => {
      sctx.bindFramebuffer(sctx.FRAMEBUFFER, null);
      sctx.viewport(0, 0, W, H);
      sctx.clearColor(0, 0, 0, 1); sctx.clearDepth(nearer ? 0 : 1); sctx.depthMask(true); // depth cleared to 0 = nearest: a depth-tested draw fails everywhere
      sctx.clear(sctx.COLOR_BUFFER_BIT | sctx.DEPTH_BUFFER_BIT | sctx.STENCIL_BUFFER_BIT);
      sa.invalidateGlState();
      sa.cache.resetFrame();
      se.frame({}, [0, 0, 0], [WORLD0, 0, 0]);
      sky.update(input, scam);
      const n = sky.draw(pass);
      se.err(`sky draw pass ${pass} (${n})`);
      const buf = new Uint8Array(W * H * 4);
      sctx.readPixels(0, 0, W, H, sctx.RGBA, sctx.UNSIGNED_BYTE, buf);
      return buf;
    };
    const anyLike = (buf: Uint8Array, want: number[]): number => { let n = 0; for (let i = 0; i < W * H; i++) if (near([buf[i * 4], buf[i * 4 + 1], buf[i * 4 + 2]], want)) n++; return n; };
    const sred3 = colours[0][1].slice(0, 3);
    const p0 = sdraw(sin, 0, false);
    results.push({ name: 'sky: pass 0 draws the base sky at its texel colour (Emissive 1 lights it fully)', samples: [], ok: anyLike(p0, sred3) > 0, note: `${anyLike(p0, sred3)} px` });
    const p0deep = sdraw(sin, 0, true);
    results.push({ name: 'sky: the depth buffer is ignored (depth cleared to the nearest value, the pass still draws)', samples: [], ok: anyLike(p0deep, sred3) > 0, note: `${anyLike(p0deep, sred3)} px` });
    const p1 = sdraw(sin, 1, false);
    let lit1 = 0; for (let i = 0; i < W * H; i++) if (p1[i * 4] + p1[i * 4 + 1] + p1[i * 4 + 2] > 0) lit1++;
    results.push({ name: 'sky: pass 1 draws the after-sky (weather) object', samples: [], ok: anyLike(p1, sred3) > 0, note: `nonblack ${lit1}, stats ${JSON.stringify(sky.stats)}, centre ${px(p1, W >> 1, H >> 1)}` });
    const p1off = sdraw({ ...sin, weatherEnabled: false }, 1, false);
    results.push({ name: 'sky: control - weather off draws nothing in pass 1', samples: [], ok: anyLike(p1off, sred3) === 0 });
    const pin = sdraw({ ...sin, playerOutside: false }, 1, false);
    results.push({ name: 'sky: control - a player indoors draws nothing in pass 1', samples: [], ok: anyLike(pin, sred3) === 0 });
    const pe0 = sdraw({ ...sin, dayGroup: 1 }, 0, false);
    results.push({ name: 'sky: control - an empty day group draws nothing', samples: [], ok: anyLike(pe0, sred3) === 0 });
    // The DreamWeave additive-quad edge fade (u_skyUv.w, BUG.moon-halo-square), on a real driver: a square arc quad whose UVs span 0..1 draws the plain colour over its whole
    // square, and with the fade flag only inside the window (full inside 0.7 of the inscribed radius, black at the circle and in the corners).
    {
      const H = 3; // half the quad, model units; x 1/4 scale = 0.75 in clip
      const quad = { positions: new Float32Array([-4.52 - H, -H, 0.5, -4.52 + H, -H, 0.5, -4.52 + H, H, 0.5, -4.52 - H, H, 0.5]), normals: new Float32Array([0, 0, 1, 0, 0, 1, 0, 0, 1, 0, 0, 1]), uvs: new Float32Array([0, 0, 1, 0, 1, 1, 0, 1]), indices: new Uint16Array([0, 1, 2, 0, 2, 3]), surfaceIndices: [1, 1] };
      const qb = sa.arena!.add(quad, () => ({ slot: 0, list: 'opaque' })).batches;
      const qBatches = new BatchTable();
      for (const b of qb) qBatches.push(PIPE_MESH_OPAQUE, sred.bucket, 0, b.firstIndex, b.count);
      let fadeOn = false;
      const QG = 0x01000b01;
      const qlib = {
        batches: qBatches, arcEdgeFadeSurfaces: () => (fadeOn ? [0x08000001] : []), slotSurface: () => ({ surfaceId: 0x08000001 }),
        meshes: [{ batchStart: 0, batchEnd: qBatches.n, ordered: false, cx: 0, cy: 0, cz: 0.5, radius: 20, triangles: 2 }],
        chains: [{ gfxId: QG, degrades: null, levelMesh: Int32Array.of(0), sortX: 0, sortY: 0, sortZ: 0, boundsMesh: 0, key: 0, refs: 0, dead: false }],
        objectFor: () => ({ objId: QG, parts: [{ gfxId: QG, chain: 0, local: new Float64Array([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1]), index: 0, scale: null }], key: 0, refs: 0 }),
        retainObject() { /* none */ }, releaseObject() { /* none */ },
      } as unknown as ModelLib;
      const arcGroup = [{ chanceOfOccur: 1, dayName: 'halo', skyObjects: [{ ...skyObj(QG, 0), beginAngle: 0, endAngle: 180, beginTime: 0, endTime: 1 }], skyTime: [skyKey] }] as never;
      const qdraw = (fade: boolean): Uint8Array => {
        fadeOn = fade;
        const qs = new SkyPass(particleHostOf(sa, qlib), arcGroup);
        sctx.bindFramebuffer(sctx.FRAMEBUFFER, null);
        sctx.viewport(0, 0, W, H2);
        sctx.clearColor(0, 0, 0, 1); sctx.clearDepth(1); sctx.depthMask(true);
        sctx.clear(sctx.COLOR_BUFFER_BIT | sctx.DEPTH_BUFFER_BIT | sctx.STENCIL_BUFFER_BIT);
        sa.invalidateGlState(); sa.cache.resetFrame();
        se.frame({}, [0, 0, 0], [WORLD0, 0, 0]);
        qs.update({ ...sin, dayGroup: 0, timeOfDay: 0.5 }, scam);
        qs.draw(0);
        se.err('sky halo draw');
        const buf = new Uint8Array(W * H2 * 4);
        sctx.readPixels(0, 0, W, H2, sctx.RGBA, sctx.UNSIGNED_BYTE, buf);
        qs.dispose();
        return buf;
      };
      const countIn = (buf: Uint8Array, pred: (r: number, g: number, b: number) => boolean): number => { let n = 0; for (let i = 0; i < W * H2; i++) if (pred(buf[i * 4], buf[i * 4 + 1], buf[i * 4 + 2])) n++; return n; };
      const full = (r: number, g: number, b: number): boolean => near([r, g, b], sred3);
      const lit = (r: number, g: number, b: number): boolean => r + g + b > 6;
      const plain = qdraw(false);
      const faded = qdraw(true);
      const plainFull = countIn(plain, full), fadedFull = countIn(faded, full);
      results.push({ name: 'sky: an additive arc quad draws its whole square without the edge fade', samples: [], ok: plainFull > 200, note: `${plainFull} px` });
      results.push({ name: 'sky: with the edge fade only the inner window is at full colour (the corners and the rim are black)', samples: [], ok: fadedFull > 20 && fadedFull < plainFull * 0.7, note: `plain ${plainFull} px, faded ${fadedFull} px` });
      results.push({ name: 'sky: ... the fade is a ramp (some pixels sit between black and full), and the lit area shrinks', samples: [], ok: countIn(faded, (r, g, b) => lit(r, g, b) && !full(r, g, b)) > 5 && countIn(faded, lit) < countIn(plain, lit), note: `faded lit ${countIn(faded, lit)} vs ${countIn(plain, lit)}` });
    }

    // ---- vivid grade x additive sky quad (PR #849 and its generalisation), on a real driver with the VIVID inline twins bound: a BLACK quad of opaque alpha drawn through the sky's additive blend must
    //      add nothing, even when its surface does NOT carry the additive bit (the sky blends every arc object additively: the draw's own blend, `u_gradeAdd`, is what keeps black black). Every vivid twin
    //      of every program set (mesh, fade, sway, cell, particle, sky) links on this driver on the way, which proves the generated `g_acAdd` text compiles. Control: the same black quad in the ALPHA
    //      blend (not an arc object) IS lifted by the grade's shadow lift, so the vivid twin is demonstrably the one drawing.
    {
      const vctx = context();
      if (!vctx) { results.push({ name: 'vivid sky: fifth context', samples: [], ok: false, note: 'no WebGL2 context' }); }
      else {
        const ve = env(vctx, errors);
        const va = ve.a;
        const vfail = va.finishPrograms();
        if (vfail) { out.linkFailure = vfail; return out; }
        (va.post as { gradeParams: ArrayLike<number> | null }).gradeParams = Float32Array.of(1.06, 1.38, 0.34, 1.6, 0.025, 0.2); // the Vivid preset
        const VA = va as unknown as { gradeInlineState(): string; gradeApply(on: boolean): void; vividActive: boolean; vividFailure: string | null; vividLinkMs: number };
        const black = va.textures!.acquire('v-black', { width: 4, height: 4 }, solid(0, 0, 0, 255))!;
        va.surfaces!.set(1, { bucket: black.bucket, layer: black.layer, alphaRef: 0, luminosity: 0, translucency: 0, uvScrollU: 0, uvScrollV: 0, flags: 0 }); // flags 0: the surface is NOT additive
        const VH = 3;
        const quad = { positions: new Float32Array([-4.52 - VH, -VH, 0.5, -4.52 + VH, -VH, 0.5, -4.52 + VH, VH, 0.5, -4.52 - VH, VH, 0.5]), normals: new Float32Array([0, 0, 1, 0, 0, 1, 0, 0, 1, 0, 0, 1]), uvs: new Float32Array([0, 0, 1, 0, 1, 1, 0, 1]), indices: new Uint16Array([0, 1, 2, 0, 2, 3]), surfaceIndices: [1, 1] };
        const vb = va.arena!.add(quad, () => ({ slot: 1, list: 'opaque' })).batches;
        const vBatches = new BatchTable();
        for (const b of vb) vBatches.push(PIPE_MESH_OPAQUE, black.bucket, 1, b.firstIndex, b.count);
        const VG = 0x01000b02;
        const vlib = {
          batches: vBatches, arcEdgeFadeSurfaces: () => [], slotSurface: () => ({ surfaceId: 0x08000002 }),
          meshes: [{ batchStart: 0, batchEnd: vBatches.n, ordered: false, cx: 0, cy: 0, cz: 0.5, radius: 20, triangles: 2 }],
          chains: [{ gfxId: VG, degrades: null, levelMesh: Int32Array.of(0), sortX: 0, sortY: 0, sortZ: 0, boundsMesh: 0, key: 0, refs: 0, dead: false }],
          objectFor: () => ({ objId: VG, parts: [{ gfxId: VG, chain: 0, local: new Float64Array([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1]), index: 0, scale: null }], key: 0, refs: 0 }),
          retainObject() { /* none */ }, releaseObject() { /* none */ },
        } as unknown as ModelLib;
        const vKey = { begin: 0, dirBright: 1, dirHeading: 0, dirPitch: 0, dirColor: 0, ambBright: 1, ambColor: 0, minWorldFog: 0, maxWorldFog: 0, worldFogColor: 0, worldFog: 0, skyObjReplace: [] };
        const vObj = (arc: boolean) => ({ beginTime: 0, endTime: arc ? 1 : 0, beginAngle: 0, endAngle: arc ? 180 : 0, texVelocityX: 0, texVelocityY: 0, defaultGFXObjectId: VG, defaultPESObjectId: 0, properties: 0 });
        const vin = { dayGroup: 0, timeOfDay: 0.5, weatherEnabled: true, playerOutside: true, fogOverrideActive: false, cloudUvTime: 0, follow: true };
        const vcam = new Float64Array([WORLD0, 0, 0]);
        // ---- sky add coverage (the moon box, third fix): an ADDITIVE surface's texture is colour only (Moon B's halo: R8G8B8, opaque black corners), and the shipped sky program derives its
        //      coverage from that colour (skyOutAlpha), so a black opaque additive arc quad over a target cleared to grey at alpha 0.5 leaves EVERY pixel as cleared, colour and alpha: the path
        //      an alpha-0 clip-map corner takes (Moon A). The rule follows the draw's blend (u_skyBlendAdd), so the same quad on a surface WITHOUT the additive bit, drawn as an arc (additively),
        //      leaves it too. Controls: that quad as a non-arc object (the alpha blend) covers (the alpha moves), and a lit additive quad draws (the draw happened).
        const cdraw = (flags: number, tex: { bucket: number; layer: number }, arc = true): Uint8Array => {
          va.surfaces!.set(1, { bucket: tex.bucket, layer: tex.layer, alphaRef: 0, luminosity: 0, translucency: 0, uvScrollU: 0, uvScrollV: 0, flags });
          for (let i = 0; i < vBatches.n; i++) vBatches.bucket[i] = tex.bucket;
          const group = [{ chanceOfOccur: 1, dayName: 'cover', skyObjects: [vObj(arc)], skyTime: [vKey] }] as never;
          const vs = new SkyPass(particleHostOf(va, vlib), group);
          vctx.bindFramebuffer(vctx.FRAMEBUFFER, null);
          vctx.viewport(0, 0, W, H);
          vctx.clearColor(0.2, 0.2, 0.2, 0.5); vctx.clearDepth(1); vctx.depthMask(true);
          vctx.clear(vctx.COLOR_BUFFER_BIT | vctx.DEPTH_BUFFER_BIT | vctx.STENCIL_BUFFER_BIT);
          va.invalidateGlState(); va.cache.resetFrame();
          ve.frame({ gradeInline: true, gradeWidth: W, gradeHeight: H, gradeParams: Float32Array.of(1.06, 1.38, 0.34, 1.6, 0.025, 0.2) }, [0, 0, 0], [WORLD0, 0, 0]);
          vs.update(vin, vcam);
          vs.draw(0);
          ve.err('sky add coverage draw');
          const buf = new Uint8Array(W * H * 4);
          vctx.readPixels(0, 0, W, H, vctx.RGBA, vctx.UNSIGNED_BYTE, buf);
          vs.dispose();
          return buf;
        };
        const cleared = (() => { vctx.bindFramebuffer(vctx.FRAMEBUFFER, null); vctx.clearColor(0.2, 0.2, 0.2, 0.5); vctx.clear(vctx.COLOR_BUFFER_BIT); const b = new Uint8Array(4); vctx.readPixels(0, 0, 1, 1, vctx.RGBA, vctx.UNSIGNED_BYTE, b); return b; })();
        const moved = (buf: Uint8Array, ch: 'rgb' | 'a'): number => { let n = 0; for (let i = 0; i < W * H; i++) { const k = i * 4; if (ch === 'a' ? buf[k + 3] !== cleared[3] : (buf[k] !== cleared[0] || buf[k + 1] !== cleared[1] || buf[k + 2] !== cleared[2])) n++; } return n; };
        const addBlackPlain = cdraw(1, black); // before anything asks for the grade, so this is the plain sky program
        va.surfaces!.set(1, { bucket: black.bucket, layer: black.layer, alphaRef: 0, luminosity: 0, translucency: 0, uvScrollU: 0, uvScrollV: 0, flags: 0 });
        const t0 = Date.now();
        while ((VA.gradeInlineState() === 'pending' || !VA.vividActive) && VA.vividFailure === null && Date.now() - t0 < 120000) { /* poll: the twins link in the background */ }
        results.push({ name: 'vivid inline: every vivid twin (mesh, fade, sway, cell, particle, sky) links on this driver and binds', samples: [], ok: VA.vividActive && VA.vividFailure === null, note: `vividActive ${VA.vividActive}, failure ${VA.vividFailure}, vividLinkMs ${Math.round(VA.vividLinkMs)} after ${Date.now() - t0} ms` });
        if (VA.vividActive) {
          VA.gradeApply(true);
          const vdraw = (arc: boolean): Uint8Array => {
            const group = [{ chanceOfOccur: 1, dayName: 'vivid', skyObjects: [vObj(arc)], skyTime: [vKey] }] as never;
            const vs = new SkyPass(particleHostOf(va, vlib), group);
            vctx.bindFramebuffer(vctx.FRAMEBUFFER, null);
            vctx.viewport(0, 0, W, H);
            vctx.clearColor(0, 0, 0, 1); vctx.clearDepth(1); vctx.depthMask(true);
            vctx.clear(vctx.COLOR_BUFFER_BIT | vctx.DEPTH_BUFFER_BIT | vctx.STENCIL_BUFFER_BIT);
            va.invalidateGlState(); va.cache.resetFrame();
            ve.frame({ gradeInline: true, gradeWidth: W, gradeHeight: H, gradeParams: Float32Array.of(1.06, 1.38, 0.34, 1.6, 0.025, 0.2) }, [0, 0, 0], [WORLD0, 0, 0]);
            vs.update(vin, vcam);
            vs.draw(0);
            ve.err('vivid sky draw');
            const buf = new Uint8Array(W * H * 4);
            vctx.readPixels(0, 0, W, H, vctx.RGBA, vctx.UNSIGNED_BYTE, buf);
            vs.dispose();
            return buf;
          };
          const litPx = (buf: Uint8Array): number => { let n = 0; for (let i = 0; i < W * H; i++) if (buf[i * 4] + buf[i * 4 + 1] + buf[i * 4 + 2] > 0) n++; return n; };
          const arcBuf = vdraw(true), alphaBuf = vdraw(false);
          VA.gradeApply(false);
          results.push({ name: 'vivid sky: a black opaque-alpha arc quad on a NON-additive surface adds nothing through the additive blend (the draw\'s blend keeps black black)', samples: [], ok: litPx(arcBuf) === 0, note: `${litPx(arcBuf)} lit px` });
          results.push({ name: 'vivid sky: control - the same black quad in the alpha blend is lifted by the vivid shadow lift (the vivid twin is the one drawing)', samples: [], ok: litPx(alphaBuf) > 100, note: `${litPx(alphaBuf)} lit px` });
          const lit = va.textures!.acquire('v-lit', { width: 4, height: 4 }, solid(128, 128, 128, 255))!;
          VA.gradeApply(true);
          const addBlack = cdraw(1, black), plainBlack = cdraw(0, black), alphaBlack = cdraw(0, black, false), addLit = cdraw(1, lit);
          VA.gradeApply(false);
          results.push({ name: 'sky add coverage: a black opaque quad on an ADDITIVE surface leaves the target exactly as cleared, colour and alpha (vivid twin)', samples: [], ok: moved(addBlack, 'rgb') === 0 && moved(addBlack, 'a') === 0, note: `rgb ${moved(addBlack, 'rgb')} px, alpha ${moved(addBlack, 'a')} px moved; cleared ${Array.from(cleared)}` });
          results.push({ name: 'sky add coverage: ... and through the plain sky program', samples: [], ok: moved(addBlackPlain, 'rgb') === 0 && moved(addBlackPlain, 'a') === 0, note: `rgb ${moved(addBlackPlain, 'rgb')} px, alpha ${moved(addBlackPlain, 'a')} px moved` });
          results.push({ name: 'sky add coverage: the same quad on a surface WITHOUT the additive bit, drawn as an arc (additively), leaves the target as cleared too (the rule follows the blend)', samples: [], ok: moved(plainBlack, 'rgb') === 0 && moved(plainBlack, 'a') === 0, note: `rgb ${moved(plainBlack, 'rgb')} px, alpha ${moved(plainBlack, 'a')} px moved` });
          results.push({ name: 'sky add coverage: control - that quad as a non-arc object (the alpha blend) covers (the target alpha moves)', samples: [], ok: moved(alphaBlack, 'a') > 200, note: `alpha ${moved(alphaBlack, 'a')} px moved` });
          results.push({ name: 'sky add coverage: control - a lit additive quad draws (the quad is on screen)', samples: [], ok: moved(addLit, 'rgb') > 200, note: `rgb ${moved(addLit, 'rgb')} px moved` });
        }
      }
    }

    // ---- sky probe (F2): real pixels of a cube face against the sky drawn the normal way in the same direction. The core's own sky (a directional gradient, so no two directions
    //      look alike, plus the red sky object) is drawn by the host's frame path (`beginFrame`, `drawSky(t, 0)`) with the host's mirrored view looking along a direction d; a page-local
    //      viewer then samples the probe's cube with the world direction of every pixel of that view, which is how a consumer (haze, water) reads it. The two images must agree.
    //      Controls: a viewer that mirrors the direction must NOT agree (so the comparison can fail), and one drawn frame steps exactly one face (never six).
    {
      const PS = 64; // the probe's face size = the viewport: one cube texel per viewer pixel at the axis views
      (sa as unknown as { sky: SkyPass }).sky = sky;
      sa.world!.store = slib as never;
      const g = sa.skyGradient!;
      const sph = gradientSphere();
      g.setGeometry(sph.positions, sph.indices);
      g.active = true;
      // centre = camera = the origin; offset 300 makes the colour depend on every axis and on its sign (h = normalize(v + 300).y), so a flipped or swapped face shows
      g.setState(0, 0, 0, 1.0, 0.25, 0.05, 300, 0.05, 0.25, 1.0, 1);
      const probe = sa.createSkyProbe({ size: PS, periodS: 100000 });
      if (!probe) results.push({ name: 'sky probe: created', samples: [], ok: false, note: 'createSkyProbe returned null' });
      else {
        const skyIn = { dayGroup: 0, timeOfDay: 0.1, weatherEnabled: true, playerOutside: true, fogOverrideActive: false, cloudUvTime: 0, follow: true };
        const target = { framebuffer: null, width: W, height: H };
        const proj = new Float32Array(16);
        proj.set(skyProbeProjection(SKY_PROBE_NEAR, SKY_PROBE_FAR, new Float64Array(16)));
        let frameNo = 0;
        /** The host's mirrored view for looking along `f` with the world up: the cube face convention's rows (s, u, -f) with the eye x reflected (the AC mirror). Column-major. */
        const hostView = (f: number[], up: number[]): Float64Array => {
          const n = Math.hypot(f[0], f[1], f[2]); const fx = f[0] / n, fy = f[1] / n, fz = f[2] / n;
          let sx = fy * up[2] - fz * up[1], sy = fz * up[0] - fx * up[2], sz = fx * up[1] - fy * up[0];
          const sn = Math.hypot(sx, sy, sz); sx /= sn; sy /= sn; sz /= sn;
          const ux = sy * fz - sz * fy, uy = sz * fx - sx * fz, uz = sx * fy - sy * fx;
          const v = new Float64Array(16);
          v[0] = -sx; v[4] = -sy; v[8] = -sz;   // row 0: the mirrored right
          v[1] = ux; v[5] = uy; v[9] = uz;      // row 1: up
          v[2] = -fx; v[6] = -fy; v[10] = -fz;  // row 2: -forward
          v[15] = 1;
          return v;
        };
        const mainFrame = (view: Float64Array): Uint8Array => {
          sctx.bindFramebuffer(sctx.FRAMEBUFFER, null);
          sctx.viewport(0, 0, W, H);
          sctx.clearColor(0, 0, 0, 1); sctx.clearDepth(1); sctx.depthMask(true);
          sctx.clear(sctx.COLOR_BUFFER_BIT | sctx.DEPTH_BUFFER_BIT | sctx.STENCIL_BUFFER_BIT);
          sa.invalidateGlState();
          sa.beginFrame({
            view, proj, cameraPos: new Float64Array([0, 0, 0]),
            env: { sunDir: new Float32Array([0, 1, 0]), sunColor: new Float32Array([0, 0, 0]), ambient: new Float32Array([1, 1, 1]), objectAmbientScale: 1, fog: null },
            degMul: 0, outputSrgb: true, frameNo: ++frameNo, sky: skyIn,
          } as never);
          sa.drawSky(target, 0);
          se.err('sky probe: main frame');
          const buf = new Uint8Array(W * H * 4);
          sctx.bindFramebuffer(sctx.FRAMEBUFFER, null);
          sctx.readPixels(0, 0, W, H, sctx.RGBA, sctx.UNSIGNED_BYTE, buf);
          return buf;
        };
        // the viewer: a full-screen triangle; each pixel's world direction under `view` (eye = R d, so d = sum of eye_i * row_i) samples the cube
        const vs = `#version 300 es\nout vec2 v_ndc;\nvoid main(){ vec2 p = vec2((gl_VertexID << 1) & 2, gl_VertexID & 2); v_ndc = p * 2.0 - 1.0; gl_Position = vec4(v_ndc, 0.0, 1.0); }`;
        const fs = `#version 300 es\nprecision highp float;\nin vec2 v_ndc;\nuniform samplerCube u_cube;\nuniform vec3 u_r0;\nuniform vec3 u_r1;\nuniform vec3 u_r2;\nuniform float u_mirror;\nout vec4 o;\nvoid main(){ vec3 d = v_ndc.x * u_r0 + v_ndc.y * u_r1 - u_r2; d.x *= u_mirror; o = vec4(texture(u_cube, d).rgb, 1.0); }`;
        const mk = (t: number, src: string): WebGLShader => { const sh = sctx.createShader(t)!; sctx.shaderSource(sh, src); sctx.compileShader(sh); return sh; };
        const vprog = sctx.createProgram()!;
        sctx.attachShader(vprog, mk(sctx.VERTEX_SHADER, vs)); sctx.attachShader(vprog, mk(sctx.FRAGMENT_SHADER, fs)); sctx.linkProgram(vprog);
        const linked = sctx.getProgramParameter(vprog, sctx.LINK_STATUS) === true;
        const vvao = sctx.createVertexArray()!;
        const viewer = (view: Float64Array, mirror: number): Uint8Array => {
          sctx.bindFramebuffer(sctx.FRAMEBUFFER, null);
          sctx.viewport(0, 0, W, H);
          sctx.disable(sctx.DEPTH_TEST); sctx.disable(sctx.CULL_FACE); sctx.disable(sctx.BLEND); sctx.disable(sctx.SCISSOR_TEST);
          sctx.colorMask(true, true, true, true);
          sctx.clearColor(0, 0, 0, 1); sctx.clear(sctx.COLOR_BUFFER_BIT);
          sctx.useProgram(vprog);
          sctx.activeTexture(sctx.TEXTURE0);
          sctx.bindTexture(sctx.TEXTURE_CUBE_MAP, probe.texture);
          sctx.uniform1i(sctx.getUniformLocation(vprog, 'u_cube'), 0);
          sctx.uniform3f(sctx.getUniformLocation(vprog, 'u_r0'), view[0], view[4], view[8]);
          sctx.uniform3f(sctx.getUniformLocation(vprog, 'u_r1'), view[1], view[5], view[9]);
          sctx.uniform3f(sctx.getUniformLocation(vprog, 'u_r2'), view[2], view[6], view[10]);
          sctx.uniform1f(sctx.getUniformLocation(vprog, 'u_mirror'), mirror);
          sctx.bindVertexArray(vvao);
          sctx.drawArrays(sctx.TRIANGLES, 0, 3);
          se.err('sky probe: viewer');
          sctx.bindVertexArray(null);
          const buf = new Uint8Array(W * H * 4);
          sctx.readPixels(0, 0, W, H, sctx.RGBA, sctx.UNSIGNED_BYTE, buf);
          return buf;
        };
        const diff = (x: Uint8Array, y: Uint8Array): { mean: number; within: number } => {
          let sum = 0, ok = 0;
          for (let i = 0; i < W * H; i++) { let d = 0; for (let c = 0; c < 3; c++) d = Math.max(d, Math.abs(x[i * 4 + c] - y[i * 4 + c])); sum += d; if (d <= 12) ok++; }
          return { mean: sum / (W * H), within: ok / (W * H) };
        };
        const spread = (x: Uint8Array): number => { let lo = 255, hi = 0; for (let i = 0; i < W * H; i++) { const v = x[i * 4] + x[i * 4 + 1] + x[i * 4 + 2]; if (v < lo) lo = v; if (v > hi) hi = v; } return (hi - lo) / 3; };
        const reds = (x: Uint8Array): number => { let n = 0; for (let i = 0; i < W * H; i++) if (near([x[i * 4], x[i * 4 + 1], x[i * 4 + 2]], sred3)) n++; return n; };

        // fill the cube: six frames, one face each (the view the frames look along does not matter: a face is drawn from the camera position, not the main view)
        const v0 = hostView([0, 0, -1], [0, 1, 0]);
        const faceCount: number[] = [];
        for (let k = 0; k < 6; k++) { mainFrame(v0); faceCount.push(probe.state.faces); }
        results.push({ name: 'sky probe: one face per frame - six frames fill the cube, never more than one face a frame', samples: [], ok: faceCount.join() === '1,2,3,4,5,6' && probe.ready, note: `faces after each frame ${faceCount.join(',')}, ready ${probe.ready}` });
        mainFrame(v0);
        results.push({ name: 'sky probe: a seventh frame inside the period draws no face', samples: [], ok: probe.state.faces === 6, note: `faces ${probe.state.faces}` });
        results.push({ name: 'sky probe: the viewer program links', samples: [], ok: linked });

        const AX: Array<[string, number[], number[]]> = [
          ['+X', [1, 0, 0], [0, 1, 0]], ['-X', [-1, 0, 0], [0, 1, 0]], ['+Y', [0, 1, 0], [0, 0, -1]], ['-Y', [0, -1, 0], [0, 0, 1]], ['+Z', [0, 0, 1], [0, 1, 0]], ['-Z', [0, 0, -1], [0, 1, 0]],
          ['oblique yaw 30 pitch 20', [Math.sin(0.52) * Math.cos(0.35), Math.sin(0.35), -Math.cos(0.52) * Math.cos(0.35)], [0, 1, 0]],
          ['oblique yaw -125 pitch -40', [Math.sin(-2.18) * Math.cos(-0.7), Math.sin(-0.7), -Math.cos(-2.18) * Math.cos(-0.7)], [0, 1, 0]],
        ];
        let redSeen = 0, minSpread = 1e9;
        for (const [name, f, up] of AX) {
          const view = hostView(f, up);
          const facesBefore = probe.state.faces;
          const main = mainFrame(view);
          const idle = probe.state.faces === facesBefore;
          const cube = viewer(view, 1);
          const wrong = viewer(view, -1);
          const d = diff(main, cube), dw = diff(main, wrong);
          redSeen += reds(main);
          minSpread = Math.min(minSpread, spread(main));
          const axis = !name.startsWith('oblique');
          // axis views: one texel per pixel at the texel centres (a few levels of rounding); oblique: a resampled cube, so a looser mean and a share of pixels within 12 levels
          const okAgree = axis ? d.mean <= 3 && d.within >= 0.99 : d.mean <= 8 && d.within >= 0.9;
          results.push({ name: `sky probe: looking ${name}, the cube sampled by direction matches the sky drawn the normal way (gradient + sky object)`, samples: [], ok: okAgree && idle, note: `mean |d| ${d.mean.toFixed(2)}, within 12: ${(d.within * 100).toFixed(1)}%, idle ${idle}` });
          results.push({ name: `sky probe: control - looking ${name}, a viewer that mirrors the direction disagrees (the comparison can fail)`, samples: [], ok: dw.mean > d.mean * 4 + 4, note: `mirrored mean |d| ${dw.mean.toFixed(2)} vs ${d.mean.toFixed(2)}` });
        }
        results.push({ name: 'sky probe: the images compared are not flat (the gradient varies across every view)', samples: [], ok: minSpread > 20, note: `smallest per-view colour spread ${minSpread.toFixed(1)}` });
        results.push({ name: 'sky probe: the red sky object is in the compared images (the SkyPass draws in a face, not only the gradient)', samples: [], ok: redSeen > 50, note: `${redSeen} red px across the views` });
        se.err('sky probe scenario');
        sctx.deleteProgram(vprog); sctx.deleteVertexArray(vvao);
        probe.dispose();
      }
    }
    se.err('sky scenario');
    sky.dispose();
    sa.dispose();
  }

  // ---- ground cover: the capture works out the card program's own plants (acgl2-smoke-cover.ts, a context of its own)
  results.push(...coverCaptureCases(errors));

  out.glError = errors.length;
  out.results = results;
  out.allOk = results.every((r) => r.ok) && errors.length === 0 && a.health.ok;
  return out;
}

let result: unknown;
try { result = main(); } catch (e) { result = { error: e instanceof Error ? `${e.message}\n${e.stack ?? ''}` : String(e) }; }
document.getElementById('glsl-check-result')!.textContent = JSON.stringify(result);
