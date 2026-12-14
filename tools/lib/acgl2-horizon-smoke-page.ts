/**
 * Browser half of tools/acgl2-horizon-gl-smoke.ts (M6): the horizon ring drawn by acgl2 against the same ring drawn by THREE, on one real WebGL2 context
 * (SwiftShader in headless Chrome). The twin: real sectors from `buildRingSector` over synthetic hills, three's real `createRingMaterial()` (Lambert, vertex colours,
 * retail lighting, retail range fog, the colour clamp) on one side, `HorizonAdopter` -> `Acgl2.horizon` on the other, same camera (CORE.18 mirror), same sun, ambient and fog,
 * rendered into the same canvas size. Cases:
 *   - lit: fog far away (factor ~0), so the lit vertex-colour result is compared;
 *   - fogged: a fog band across the ring, so three's per-fragment RANGE fog is compared with acgl2's;
 *   - noise control: three rendered twice (must be identical) and acgl2 rendered twice (likewise);
 *   - the hand-over: the root hidden from three's main pass while acgl2 draws (drawAcgl2Frame `ported`), and the frame with acgl2 inactive equals three's own frame;
 *   - haze: a solid-colour probe cube bound by the host turns a fully fogged ring pixel into the haze colour (analytic: `hazeFogColour` below).
 * Not compared: three's Enhanced look steps (hemisphere tint, HDR ceiling, light set), which the page does not install and acgl2's terrain does not take either.
 * Writes JSON into <pre id="glsl-check-result">.
 */
import * as THREE from 'three';
import { Acgl2 } from '../../packages/acgl2/src/index.js';
import { drawAcgl2Frame } from '../../packages/renderer/src/dreamweave/acgl2/frame.js';
import { FrameInputBuilder } from '../../packages/renderer/src/dreamweave/acgl2/frameInput.js';
import { HorizonAdopter } from '../../packages/renderer/src/dreamweave/acgl2/horizonAdopter.js';
import { createRingMaterial, HORIZON_ROOT_NAME } from '../../packages/renderer/src/dreamweave/gfx/horizon/index.js';
import { buildRingSector, type RingBlockData } from '../../packages/renderer/src/dreamweave/gfx/horizon/ringGeometry.js';
import { installRetailFog } from '../../packages/renderer/src/effects/RetailFog.js';
import { installMirrorAwareCulling, mirrorCameraX } from '../../packages/renderer/src/scene/WorldMirror.js';

/**
 * The analytic haze colour the smoke page expects from acgl2's `HorizonRing.setHaze`: `mix(fog, sky, k * on)`, scaled down to at most 1.15 x the fog
 * colour's luminance (Rec. 709 weights). Copied from the dropped three-side haze step (docs/acgl2-dropped-enhanced.md section 14; its
 * `hazeFogColour`), because acgl2's ring still implements this mix.
 */
function hazeFogColour(fog: readonly number[], sky: readonly number[], k: number, on: number): [number, number, number] {
  const a = k * on;
  const m = [0, 1, 2].map((i) => fog[i] + (sky[i] - fog[i]) * a);
  const luma = (c: readonly number[]): number => c[0] * 0.2126 + c[1] * 0.7152 + c[2] * 0.0722;
  const cap = luma(fog) * 1.15;
  const lm = luma(m);
  const sc = lm > cap ? cap / lm : 1;
  return [m[0] * sc, m[1] * sc, m[2] * sc];
}

const W = 160;
const H = 120;
interface Case { name: string; ok: boolean; note?: string; metrics?: Record<string, number> }

function readCanvas(gl: WebGL2RenderingContext): Uint8Array {
  const buf = new Uint8Array(W * H * 4);
  gl.bindFramebuffer(gl.FRAMEBUFFER, null);
  gl.readPixels(0, 0, W, H, gl.RGBA, gl.UNSIGNED_BYTE, buf);
  return buf;
}
const same = (a: Uint8Array, b: Uint8Array): boolean => a.every((v, i) => v === b[i]);
function compare(a: Uint8Array, b: Uint8Array): { differing: number; over3: number; max: number; meanAbs: number; covered: number } {
  let differing = 0, over3 = 0, max = 0, sum = 0, covered = 0;
  for (let i = 0; i < W * H * 4; i += 4) {
    const d = Math.max(Math.abs(a[i] - b[i]), Math.abs(a[i + 1] - b[i + 1]), Math.abs(a[i + 2] - b[i + 2]));
    if (d > 0) differing++;
    if (d > 3) over3++;
    if (d > max) max = d;
    sum += d;
    if (a[i] !== 10 || a[i + 1] !== 20 || a[i + 2] !== 30) covered++; // not the clear colour
  }
  return { differing, over3, max, meanAbs: sum / (W * H), covered };
}

/** Synthetic hills: a block's heights and terrain words from its coordinates only (deterministic). */
function blockOf(bx: number, by: number): RingBlockData {
  const heights = new Uint8Array(81), terrain = new Uint16Array(81);
  for (let gx = 0; gx < 9; gx++) for (let gy = 0; gy < 9; gy++) {
    heights[gx * 9 + gy] = 40 + ((bx * 7 + by * 13 + gx * 5 + gy * 11 + gx * gy) % 60);
    terrain[gx * 9 + gy] = (((bx + by + (gx >> 2)) % 5) + 1) << 2;
  }
  return { heights, terrain };
}
const COLOURS: Array<[number, number, number]> = [[0.05, 0.3, 0.05], [0.4, 0.3, 0.15], [0.55, 0.55, 0.5], [0.02, 0.1, 0.4], [0.3, 0.45, 0.1], [0.6, 0.5, 0.3]];

const result: { error?: string; renderer?: string; health?: { ok: boolean; reason?: string }; glError?: number; errors?: string[]; results?: Case[]; allOk?: boolean } = {};
try {
  const gl0 = document.createElement('canvas').getContext('webgl2');
  result.renderer = gl0 ? String((gl0.getExtension('WEBGL_debug_renderer_info') ? gl0.getParameter(0x9246) : gl0.getParameter(gl0.RENDERER))) : 'no webgl2';
  installRetailFog();
  const canvas = document.createElement('canvas');
  canvas.width = W; canvas.height = H;
  const renderer = new THREE.WebGLRenderer({ canvas, antialias: false, stencil: true, preserveDrawingBuffer: true });
  renderer.setPixelRatio(1); renderer.setSize(W, H, false);
  renderer.setClearColor(new THREE.Color().setRGB(10 / 255, 20 / 255, 30 / 255, THREE.SRGBColorSpace), 1);
  installMirrorAwareCulling(renderer as unknown as Parameters<typeof installMirrorAwareCulling>[0]);
  const gl = renderer.getContext() as WebGL2RenderingContext;
  const errors: string[] = [];
  const err = (label: string): void => { const e = gl.getError(); if (e !== 0) errors.push(`${label}: 0x${e.toString(16)}`); };

  const scene = new THREE.Scene();
  const sun = new THREE.DirectionalLight(0xffffff, 1); sun.color.setRGB(0.8, 0.72, 0.6); sun.position.set(300, 500, 200); scene.add(sun);
  const ambient = new THREE.AmbientLight(0xffffff, 1); ambient.color.setRGB(0.3, 0.32, 0.38); scene.add(ambient);
  const fog = new THREE.Fog(0x000000, 1e6, 2e6); fog.color.setRGB(0.55, 0.62, 0.72, THREE.SRGBColorSpace); scene.fog = fog;
  const camera = new THREE.PerspectiveCamera(60, W / H, 1, 6000);
  mirrorCameraX(camera);
  // Block (127, 127) is the hole's centre: the camera sits above it, looking east-north-east across the ring.
  camera.position.set(127 * 192 + 96, 400, 127 * 192 + 96);
  camera.lookAt(127 * 192 + 96 + 2000, 150, 127 * 192 + 96 + 700);
  camera.updateMatrixWorld();

  const root = new THREE.Object3D(); root.name = HORIZON_ROOT_NAME; root.matrixAutoUpdate = false; root.visible = true; scene.add(root);
  const mat = createRingMaterial();
  let tris = 0;
  for (const [sx, sy] of [[124, 124], [132, 124], [124, 132], [132, 132]] as Array<[number, number]>) {
    const g = buildRingSector({
      centerBlock: { x: 127, y: 127 }, innerRadiusBlocks: 2, outerRadiusM: 192 * 9, sector: { x0: sx, y0: sy, x1: sx + 8, y1: sy + 8 },
      heightsAt: (bx, by) => blockOf(bx, by), colorOf: (t) => COLOURS[t % COLOURS.length],
    });
    if (g.indices.length === 0) continue;
    const geo = new THREE.BufferGeometry();
    geo.setAttribute('position', new THREE.BufferAttribute(g.positions, 3)); geo.setAttribute('normal', new THREE.BufferAttribute(g.normals, 3));
    geo.setAttribute('color', new THREE.BufferAttribute(g.colors, 3)); geo.setIndex(new THREE.BufferAttribute(g.indices, 1));
    geo.computeBoundingSphere();
    const m = new THREE.Mesh(geo, mat); m.matrixAutoUpdate = false; m.frustumCulled = false; root.add(m);
    tris += g.indices.length / 3;
  }
  scene.updateMatrixWorld(true);

  const core = new Acgl2({ gl });
  renderer.resetState();
  result.health = core.health;
  const fail = core.health.ok ? core.finishPrograms() : core.health.reason;
  if (fail) throw new Error(`core unusable: ${fail}`);
  const builder = new FrameInputBuilder({ scene, camera, sun, ambient, objectAmbientScale: () => 1, degMul: () => 0, degradeDistance: () => 50, landscapeTexScale: () => 1, anisotropy: () => 1 });
  const adopter = new HorizonAdopter({ root: () => root, glTexture: () => null });
  const emptyScene = new THREE.Scene();
  const readFb = (): WebGLFramebuffer | null => gl.getParameter(gl.FRAMEBUFFER_BINDING) as WebGLFramebuffer | null;
  /** One acgl2 frame: the adopter, then the host frame with the ring root left out of three's main pass. */
  const acglFrame = (adopt: boolean): void => {
    const hide = adopt ? adopter.frame(core.horizon) : (adopter.frame(null), null);
    drawAcgl2Frame({
      renderer, scene, camera, acgl2: core, sky: [], ported: hide ? [hide] : [],
      input: (srgb) => builder.build(srgb), readFramebuffer: readFb, emptyScene, now: () => performance.now(),
    });
  };
  const threeFrame = (): Uint8Array => { renderer.render(scene, camera); return readCanvas(gl); };

  const results: Case[] = [];
  for (const c of [
    { name: 'lit (fog far away)', near: 1e6, far: 2e6 },
    { name: 'fogged (range fog across the ring)', near: 300, far: 2600 },
    { name: 'mostly fogged (a short fog)', near: 100, far: 1200 },
  ]) {
    fog.near = c.near; fog.far = c.far;
    const t1 = threeFrame(), t2 = threeFrame();
    acglFrame(true);
    const a1 = readCanvas(gl);
    acglFrame(true);
    const a2 = readCanvas(gl);
    err(c.name);
    const d = compare(t1, a1);
    const covered = d.covered / (W * H);
    // The match: nearly every pixel within 3 levels (Lambert / encode precision, edge rasterisation), and a real share of the frame is ring.
    const ok = same(t1, t2) && same(a1, a2) && covered > 0.2 && d.over3 / (W * H) < 0.01 && d.max <= 12;
    results.push({ name: `twin ${c.name}: acgl2 ring vs three ring`, ok, metrics: { triangles: tris, covered: Math.round(covered * 1000) / 1000, differing: d.differing, over3: d.over3, max: d.max, meanAbs: Math.round(d.meanAbs * 1000) / 1000, threeRepeatIdentical: same(t1, t2) ? 1 : 0, acgl2RepeatIdentical: same(a1, a2) ? 1 : 0 } });
  }

  // Positive control: the same frame with no ring at all differs from the twin by a large margin (the comparison above can see a missing or misplaced ring).
  fog.near = 300; fog.far = 2600;
  acglFrame(true);
  const withRing = readCanvas(gl);
  root.visible = false; acglFrame(true); // the root is hidden: the adopter takes nothing, three draws nothing
  const noRing = readCanvas(gl);
  root.visible = true;
  const ctl = compare(withRing, noRing);
  results.push({ name: 'positive control: a frame with the ring removed differs from the twin frame', ok: ctl.over3 > W * H * 0.2, metrics: { over3: ctl.over3 } });

  // The ring is drawn by exactly one of the two: with acgl2 adopting, three's main pass skips the root; with acgl2 not drawing it, three's own frame is restored byte for byte.
  fog.near = 300; fog.far = 2600;
  const plainBefore = threeFrame();
  acglFrame(true);
  const withAcgl = readCanvas(gl);
  acglFrame(false);
  const handBack = readCanvas(gl); // acgl2 frame, ring left to three
  const plainAfter = threeFrame();
  results.push({ name: 'a plain three frame after acgl2 drew the ring is byte-identical to the one before', ok: same(plainBefore, plainAfter) });
  results.push({ name: 'the ring left to three inside an acgl2 frame equals three\'s own frame (hand-back is total)', ok: compare(plainBefore, handBack).over3 === 0, metrics: { over3: compare(plainBefore, handBack).over3 } });
  results.push({ name: 'the ring is drawn once: the acgl2 frame is not brighter than three\'s (no double draw)', ok: compare(plainBefore, withAcgl).meanAbs < 1.5, metrics: { meanAbs: compare(plainBefore, withAcgl).meanAbs } });

  // Haze: a solid probe cube (the host's sky probe), a fog short enough that the far ring is fully fogged.
  const cube = gl.createTexture()!;
  gl.bindTexture(gl.TEXTURE_CUBE_MAP, cube);
  const sky: [number, number, number] = [200, 90, 40];
  for (let f = 0; f < 6; f++) gl.texImage2D(gl.TEXTURE_CUBE_MAP_POSITIVE_X + f, 0, gl.RGBA8, 1, 1, 0, gl.RGBA, gl.UNSIGNED_BYTE, new Uint8Array([sky[0], sky[1], sky[2], 255]));
  gl.texParameteri(gl.TEXTURE_CUBE_MAP, gl.TEXTURE_MIN_FILTER, gl.LINEAR); gl.texParameteri(gl.TEXTURE_CUBE_MAP, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
  gl.bindTexture(gl.TEXTURE_CUBE_MAP, null);
  fog.near = 50; fog.far = 400;
  acglFrame(true);
  core.horizon!.setHaze(cube, 0.6, false);
  // `adopter.frame` runs inside acglFrame and sets the haze from three's (inactive) uniforms; set it after, then draw again through the core directly.
  renderer.resetState(); core.invalidateGlState();
  core.beginFrame(builder.build(true, false));
  gl.bindFramebuffer(gl.FRAMEBUFFER, null); gl.viewport(0, 0, W, H); gl.clearColor(10 / 255, 20 / 255, 30 / 255, 1); gl.clear(gl.COLOR_BUFFER_BIT | gl.DEPTH_BUFFER_BIT);
  core.drawOpaque({ framebuffer: null, width: W, height: H });
  renderer.resetState();
  const hz = readCanvas(gl);
  err('haze');
  const fogRaw = [0.55, 0.62, 0.72];
  // fogColor as the Frame carries it: scene.fog read back through sRGB (what the host builds), here the bytes the colour was set from.
  const want = hazeFogColour(fogRaw, sky.map((v) => v / 255), 0.6, 1).map((v) => Math.round(v * 255));
  // The pixel nearest the top of the covered area is far enough to be fully fogged (fog far 400 m, the ring starts 576 m out).
  let best: number[] | null = null;
  for (let y = H - 1; y >= 0 && !best; y--) for (let x = 0; x < W && !best; x++) { const i = (y * W + x) * 4; if (hz[i] !== 10 || hz[i + 1] !== 20 || hz[i + 2] !== 30) best = [hz[i], hz[i + 1], hz[i + 2]]; }
  const fogged = best !== null && best.every((v, i) => Math.abs(v - want[i]) <= 3);
  results.push({ name: 'haze: a fully fogged ring pixel takes mix(fog, probe cube, k) through the luma cap (hazeFogColour above)', ok: fogged, note: `got ${best} want ${want}` });

  result.results = results;
  result.errors = errors;
  result.glError = gl.getError();
  result.allOk = results.every((r) => r.ok) && errors.length === 0 && result.glError === 0 && core.health.ok;
} catch (e) {
  result.error = e instanceof Error ? `${e.message}\n${e.stack ?? ''}` : String(e);
}
document.getElementById('glsl-check-result')!.textContent = JSON.stringify(result);
