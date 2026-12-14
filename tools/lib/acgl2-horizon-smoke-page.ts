/**
 * Browser half of tools/acgl2-horizon-gl-smoke.ts (M6, C4-hz): the horizon ring drawn by acgl2 from the three-free horizon record, on one real WebGL2 context (SwiftShader in headless
 * Chrome). Real sectors from `buildRingSector` over synthetic hills go into the record (`setHorizonSector`), `HorizonAdopter` mirrors it into `Acgl2.horizon`, and the host frame
 * (`drawAcgl2FrameThreeOff`: three draws nothing) draws it with the CORE.18 mirror camera, a sun, ambient and fog. Cases:
 *   - lit: fog far away (factor ~0), so the lit vertex-colour result is on screen, and a real share of the frame is ring;
 *   - fogged: a fog band across the ring (RANGE fog, per fragment);
 *   - noise control: every frame rendered twice (must be identical);
 *   - positive control: the record not shown leaves the ring out (the frame differs by a large margin);
 *   - lifecycle: the record cleared and refilled (the effect off and on) draws the same frame byte for byte; a new adopter on the same ring (a restored host) too;
 *   - haze: a solid-colour probe cube bound by the host turns a fully fogged ring pixel into the haze colour (analytic: `hazeFogColour` below).
 * There is no three ring to compare with any more: three draws no ring. Writes JSON into <pre id="glsl-check-result">.
 */
import * as THREE from 'three';
import { Acgl2 } from '../../packages/acgl2/src/index.js';
import { drawAcgl2FrameThreeOff } from '../../packages/renderer/src/dreamweave/acgl2/frame.js';
import { FrameInputBuilder } from '../../packages/renderer/src/dreamweave/acgl2/frameInput.js';
import { createSkyLightsRecord, setSunDir, skyFog } from '../../packages/world-geom/src/records/skyLight.js';
import { clearHorizonRing, createHorizonRingRecord, setHorizonSector } from '@ac/world-geom/records/horizonRing.js';
import { HorizonAdopter } from '../../packages/renderer/src/dreamweave/acgl2/horizonAdopter.js';
import { buildRingSector, type RingBlockData } from '../../packages/renderer/src/dreamweave/gfx/horizon/ringGeometry.js';
import { installMirrorAwareCulling, mirrorCameraX } from '../../packages/renderer/src/scene/WorldMirror.js';
import { CameraRecord } from '../../packages/world-geom/src/records/camera.js';
import { syncCameraRecord } from './cameraRecordSync.js';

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

/**
 * Placement goldens: eight fixed pixels (buffer index (y * W + x) * 4) per case, read from the OLD three ring (`createRingMaterial` on the same sectors, camera, sun, ambient and fog) with the
 * smoke of origin/acgl2 6935fb6d, the last build that drew a three ring. A ring that is missing, mirrored or misplaced (the sign of `u_ringRel`) moves these by tens of levels; a correct one
 * stays within GOLDEN_TOL. The last two points of each case sit in the fog colour (140,158,184): the ring must not cover them either.
 */
const GOLDEN_PTS: Array<[number, number]> = [[30, 20], [80, 20], [130, 20], [30, 50], [80, 50], [130, 50], [30, 80], [110, 95]];
const GOLDEN_TOL = 3;
const GOLDEN: Record<string, number[][]> = {
  lit: [[174, 167, 146], [81, 96, 50], [58, 77, 123], [85, 83, 69], [106, 129, 118], [191, 182, 166], [140, 158, 184], [140, 158, 184]],
  fogged: [[168, 165, 153], [88, 104, 66], [69, 89, 131], [108, 113, 115], [118, 139, 142], [167, 171, 174], [140, 158, 184], [140, 158, 184]],
  mostly: [[154, 162, 168], [107, 123, 108], [97, 115, 151], [140, 158, 184], [138, 156, 179], [140, 158, 184], [140, 158, 184], [140, 158, 184]],
};
function goldenMiss(buf: Uint8Array, key: string): number[] {
  const miss: number[] = [];
  GOLDEN_PTS.forEach(([x, y], k) => {
    const i = (y * W + x) * 4;
    if ([0, 1, 2].some((c) => Math.abs(buf[i + c] - GOLDEN[key][k][c]) > GOLDEN_TOL)) miss.push(k);
  });
  return miss;
}

const result: { error?: string; renderer?: string; health?: { ok: boolean; reason?: string }; glError?: number; errors?: string[]; results?: Case[]; allOk?: boolean } = {};
try {
  const gl0 = document.createElement('canvas').getContext('webgl2');
  result.renderer = gl0 ? String((gl0.getExtension('WEBGL_debug_renderer_info') ? gl0.getParameter(0x9246) : gl0.getParameter(gl0.RENDERER))) : 'no webgl2';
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
  const lights = createSkyLightsRecord(); setSunDir(lights, 300, 500, 200); lights.sunColor.set([0.8, 0.72, 0.6]); lights.sunIntensity = 1; lights.ambientColor.set([0.3, 0.32, 0.38]); lights.ambientIntensity = 1;
  const fog = skyFog; fog.on = true; fog.color[0] = 0.55; fog.color[1] = 0.62; fog.color[2] = 0.72; fog.near = 1e6; fog.far = 2e6;
  renderer.setClearColor(new THREE.Color().setRGB(0.55, 0.62, 0.72, THREE.SRGBColorSpace), 1); // three's clear must equal the three-off clear (the fog colour) for the twin comparison outside the ring
  const camera = new THREE.PerspectiveCamera(60, W / H, 1, 6000);
  mirrorCameraX(camera);
  // Block (127, 127) is the hole's centre: the camera sits above it, looking east-north-east across the ring.
  camera.position.set(127 * 192 + 96, 400, 127 * 192 + 96);
  camera.lookAt(127 * 192 + 96 + 2000, 150, 127 * 192 + 96 + 700);
  camera.updateMatrixWorld();

  const rec = createHorizonRingRecord();
  rec.shown = true;
  let tris = 0;
  /** The four sectors the ring is made of, written to the record (the feature's own write). */
  const fillRecord = (): void => { for (const [sx, sy] of [[124, 124], [132, 124], [124, 132], [132, 132]] as Array<[number, number]>) {
    const g = buildRingSector({
      centerBlock: { x: 127, y: 127 }, innerRadiusBlocks: 2, outerRadiusM: 192 * 9, sector: { x0: sx, y0: sy, x1: sx + 8, y1: sy + 8 },
      heightsAt: (bx, by) => blockOf(bx, by), colorOf: (t) => COLOURS[t % COLOURS.length],
    });
    if (g.indices.length === 0) continue;
    setHorizonSector(rec, sx * 256 + sy, g.positions, g.normals, g.colors, g.indices);
    tris += g.indices.length / 3;
  } };
  fillRecord();
  scene.updateMatrixWorld(true);

  const core = new Acgl2({ gl });
  renderer.resetState();
  result.health = core.health;
  const fail = core.health.ok ? core.finishPrograms() : core.health.reason;
  if (fail) throw new Error(`core unusable: ${fail}`);
  const camRec = new CameraRecord();
  const syncCam = (): CameraRecord => syncCameraRecord(camRec, camera);
  syncCam();
  const builder = new FrameInputBuilder({ camera: camRec, lights, degMul: () => 0, degradeDistance: () => 50, landscapeTexScale: () => 1, anisotropy: () => 1 });
  let adopter = new HorizonAdopter(rec);
  const readFb = (): WebGLFramebuffer | null => gl.getParameter(gl.FRAMEBUFFER_BINDING) as WebGLFramebuffer | null;
  /** One acgl2 frame: the adopter, then the three-off host frame (three draws nothing). */
  const acglFrame = (adopt: boolean): void => {
    if (adopt) adopter.frame(core.horizon); else adopter.frame(null);
    drawAcgl2FrameThreeOff({
      renderer, scene, camera, acgl2: core, sky: false,
      input: (srgb) => { syncCam(); return builder.build(srgb); }, readFramebuffer: readFb, now: () => performance.now(),
    });
  };

  const results: Case[] = [];
  for (const c of [
    { key: 'lit', name: 'lit (fog far away)', near: 1e6, far: 2e6 },
    { key: 'fogged', name: 'fogged (range fog across the ring)', near: 300, far: 2600 },
    { key: 'mostly', name: 'mostly fogged (a short fog)', near: 100, far: 1200 },
  ]) {
    fog.near = c.near; fog.far = c.far;
    acglFrame(true);
    const a1 = readCanvas(gl);
    acglFrame(true);
    const a2 = readCanvas(gl);
    err(c.name);
    rec.shown = false; acglFrame(true);
    const bare = readCanvas(gl); // the same fog and camera without the ring
    rec.shown = true;
    const covered = compare(a1, bare).over3 / (W * H);
    // A real share of the frame is ring (it differs from the ring-less frame; the mostly fogged case is nearly fog colour, so only the other two must show a share), and a repeat frame is identical.
    const miss = goldenMiss(a1, c.key);
    const ok = same(a1, a2) && (covered > 0.05 || c.far < 2000) && miss.length === 0;
    results.push({ name: `acgl2 ring ${c.name}`, ok, metrics: { triangles: tris, covered: Math.round(covered * 1000) / 1000, acgl2RepeatIdentical: same(a1, a2) ? 1 : 0, goldenMisses: miss.length } });
  }

  // Positive control: the same frame with the ring not shown differs by a large margin (the checks above can see a missing or misplaced ring).
  fog.near = 300; fog.far = 2600;
  acglFrame(true);
  const withRing = readCanvas(gl);
  rec.shown = false; acglFrame(true); // the feature hides the ring (map view, a sealed interior): the adopter takes nothing
  const noRing = readCanvas(gl);
  rec.shown = true;
  const ctl = compare(withRing, noRing);
  results.push({ name: 'positive control: a frame with the ring not shown differs from the ring frame', ok: ctl.over3 > W * H * 0.2, metrics: { over3: ctl.over3 } });

  // Lifecycle: the effect off (the record cleared: the ring is absent) and on again (rebuilt: the same frame); a new adopter on the same ring (a restored host) too.
  clearHorizonRing(rec); rec.shown = true;
  acglFrame(true);
  const cleared = readCanvas(gl);
  results.push({ name: 'lifecycle: a cleared record draws no ring', ok: compare(withRing, cleared).over3 > W * H * 0.2 && compare(noRing, cleared).over3 === 0 });
  tris = 0; fillRecord();
  acglFrame(true);
  const refilled = readCanvas(gl);
  results.push({ name: 'lifecycle: the record refilled (the effect back on) draws the same frame byte for byte', ok: same(withRing, refilled) });
  adopter = new HorizonAdopter(rec);
  acglFrame(true);
  results.push({ name: 'lifecycle: a new adopter on the same ring draws the same frame', ok: same(withRing, readCanvas(gl)) });
  err('lifecycle');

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
  // `adopter.frame` runs inside acglFrame and hands the ring the plain fog colour; set the probe haze after, then draw again through the core directly.
  renderer.resetState(); core.invalidateGlState();
  syncCam();
  core.beginFrame(builder.build(true, false));
  gl.bindFramebuffer(gl.FRAMEBUFFER, null); gl.viewport(0, 0, W, H); gl.clearColor(10 / 255, 20 / 255, 30 / 255, 1); gl.clear(gl.COLOR_BUFFER_BIT | gl.DEPTH_BUFFER_BIT);
  core.drawOpaque({ framebuffer: null, width: W, height: H });
  renderer.resetState();
  const hz = readCanvas(gl);
  err('haze');
  const fogRaw = [0.55, 0.62, 0.72];
  // fogColor as the Frame carries it: the sky fog record's raw bytes (what the host builds), here the bytes the colour was set from.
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
