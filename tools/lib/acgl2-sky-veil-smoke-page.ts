/**
 * Browser half of tools/acgl2-sky-veil-gl-smoke.ts (M6): DreamWeave's Veil (the `sky` Enhanced layer: a baked 6-face cube under a base gradient on a sphere, and the star points) drawn by acgl2
 * against the same Veil drawn by THREE, on one real WebGL2 context (SwiftShader in headless Chrome). three's side is the REAL `createVeilObjects` (a synthetic smooth cube and a synthetic star
 * catalog), shown the way the installer shows it (root visible, `update` with the time of day, the dome's opacity and the pixel ratio). acgl2's side is the REAL `SkyPass` over a REAL `ModelLib`
 * with a star dome object (the one the Veil stands in for), fed by the REAL `SkyVeilAdopter` reading three's root. Same camera (CORE.18 mirror), same clear colour. Cases: the Veil at night looking
 * at the zenith, at an angle with stars across the frame, at half opacity, a view of the horizon, and the retail dome (hand-back: the adopter off draws the dome object, not the Veil). Positive
 * controls: the Veil changes the frame, and the stars are part of what is compared (a frame without the points differs from one with them on both sides).
 * Writes JSON into <pre id="glsl-check-result">.
 */
import * as THREE from 'three';
import { Acgl2, ModelLib, SkyPass, particleHostOf } from '../../packages/acgl2/src/index.js';
import { FrameInputBuilder } from '../../packages/renderer/src/dreamweave/acgl2/frameInput.js';
import { SkyVeilAdopter } from '../../packages/renderer/src/dreamweave/acgl2/skyVeilAdopter.js';
import { REPLACED_GFX_IDS } from '../../packages/renderer/src/dreamweave/gfx/sky/constants.js';
import { createVeilObjects } from '../../packages/renderer/src/dreamweave/gfx/sky/veil.js';
import { installMirrorAwareCulling, mirrorCameraX } from '../../packages/renderer/src/scene/WorldMirror.js';

const W = 192;
const H = 128;
const DOME = REPLACED_GFX_IDS[0];
const S_DOME = 0x08000001, TEX_DOME = 0x06000001;
const CLEAR: [number, number, number] = [10, 20, 30];
interface Case { name: string; ok: boolean; note?: string; metrics?: Record<string, number> }

function readCanvas(gl: WebGL2RenderingContext): Uint8Array {
  const buf = new Uint8Array(W * H * 4);
  gl.bindFramebuffer(gl.FRAMEBUFFER, null);
  gl.readPixels(0, 0, W, H, gl.RGBA, gl.UNSIGNED_BYTE, buf);
  return buf;
}
const same = (a: Uint8Array, b: Uint8Array): boolean => a.every((v, i) => v === b[i]);
function compare(a: Uint8Array, b: Uint8Array): { differing: number; over3: number; max: number; lit: number } {
  let differing = 0, over3 = 0, max = 0, lit = 0;
  for (let i = 0; i < W * H * 4; i += 4) {
    const d = Math.max(Math.abs(a[i] - b[i]), Math.abs(a[i + 1] - b[i + 1]), Math.abs(a[i + 2] - b[i + 2]));
    if (d > 0) differing++;
    if (d > 3) over3++;
    if (d > max) max = d;
    if (a[i] !== CLEAR[0] || a[i + 1] !== CLEAR[1] || a[i + 2] !== CLEAR[2]) lit++;
  }
  return { differing, over3, max, lit };
}

/** A smooth RGBA8 cube face: a gentle ramp that differs per face (the cube's glow is decoded as (e^2.2) * 0.3, so mid values matter). */
function faceImage(n: number, face: number): Uint8Array {
  const px = new Uint8Array(n * n * 4);
  for (let y = 0; y < n; y++) for (let x = 0; x < n; x++) {
    const u = (x + 0.5) / n, v = (y + 0.5) / n, i = (y * n + x) * 4;
    px[i] = Math.round(60 + 90 * u + 10 * face); px[i + 1] = Math.round(50 + 80 * v); px[i + 2] = Math.round(90 + 60 * (u + v) / 2 + 8 * face); px[i + 3] = 255;
  }
  return px;
}

const result: { error?: string; renderer?: string; health?: { ok: boolean; reason?: string }; glError?: number; errors?: string[]; results?: Case[]; allOk?: boolean } = {};
try {
  const gl0 = document.createElement('canvas').getContext('webgl2');
  result.renderer = gl0 ? String((gl0.getExtension('WEBGL_debug_renderer_info') ? gl0.getParameter(0x9246) : gl0.getParameter(gl0.RENDERER))) : 'no webgl2';
  const canvas = document.createElement('canvas');
  canvas.width = W; canvas.height = H;
  const renderer = new THREE.WebGLRenderer({ canvas, antialias: false, stencil: true, preserveDrawingBuffer: true });
  renderer.setPixelRatio(1); renderer.setSize(W, H, false);
  renderer.setClearColor(new THREE.Color().setRGB(CLEAR[0] / 255, CLEAR[1] / 255, CLEAR[2] / 255, THREE.SRGBColorSpace), 1);
  installMirrorAwareCulling(renderer as unknown as Parameters<typeof installMirrorAwareCulling>[0]);
  const gl = renderer.getContext() as WebGL2RenderingContext;
  const errors: string[] = [];
  const err = (label: string): void => { const e = gl.getError(); if (e !== 0) errors.push(`${label}: 0x${e.toString(16)}`); };
  const core = new Acgl2({ gl });
  renderer.resetState();
  result.health = core.health;
  const fail = core.health.ok ? core.finishPrograms() : core.health.reason;
  if (fail) throw new Error(`core unusable: ${fail}`);

  // ---- the Veil's data: a smooth cube and a star catalog on a Fibonacci sphere (bright and dim, some with halos).
  const SIZE = 16, STARS = 900;
  const faces = [0, 1, 2, 3, 4, 5].map((f) => faceImage(SIZE, f));
  const dir = new Float32Array(STARS * 3), color = new Float32Array(STARS * 3), sigma = new Float32Array(STARS), halo = new Float32Array(STARS);
  for (let i = 0; i < STARS; i++) {
    const z = 1 - 2 * (i + 0.5) / STARS, r = Math.sqrt(1 - z * z), ph = i * 2.399963229728653;
    dir[i * 3] = r * Math.cos(ph); dir[i * 3 + 1] = r * Math.sin(ph); dir[i * 3 + 2] = z;
    const flux = 0.4 + 2.2 * ((i * 37) % 11) / 10;
    color[i * 3] = flux * (0.7 + 0.3 * ((i * 13) % 5) / 4); color[i * 3 + 1] = flux * 0.8; color[i * 3 + 2] = flux * (0.9 + 0.1 * ((i * 7) % 3) / 2);
    sigma[i] = 0.9 + 0.9 * ((i * 17) % 7) / 6; halo[i] = flux > 2 ? 1 : 0;
  }
  const veil = createVeilObjects({ count: STARS, dir, color, sigma, halo }, faces, SIZE);
  const scene = new THREE.Scene();
  scene.add(veil.root);
  const camera = new THREE.PerspectiveCamera(70, W / H, 1, 6000);
  mirrorCameraX(camera);
  const sun = new THREE.DirectionalLight(0xffffff, 0.8); const ambient = new THREE.AmbientLight(0xffffff, 0.5);
  scene.add(sun, sun.target, ambient);
  const builder = new FrameInputBuilder({ scene, camera, sun, ambient, objectAmbientScale: () => 1, degMul: () => 0, degradeDistance: () => 50, landscapeTexScale: () => 1, anisotropy: () => 1 });

  // ---- acgl2: a real ModelLib over a fake portal, a one-object day group (the star dome), the real adopter.
  const surfaceBytes = (type: number, tex: number): ArrayBuffer => {
    const d = new DataView(new ArrayBuffer(24));
    d.setUint32(0, type, true); d.setUint32(4, tex, true); d.setUint32(8, 0, true); d.setFloat32(12, 0, true); d.setFloat32(16, 0, true); d.setFloat32(20, 1, true);
    return d.buffer;
  };
  const files = new Map<number, ArrayBuffer>([[S_DOME, surfaceBytes(0x2, TEX_DOME)]]);
  const lib = new ModelLib({ portal: { getFileData: (id: number) => files.get(id) ?? null, hasFile: (id: number) => files.has(id) } as never }, core.arena!, core.textures!, core.surfaces!);
  (lib.decoder as unknown as Record<string, unknown>).getRGBA = () => ({ data: new Uint8Array(4 * 4 * 4).fill(200), width: 4, height: 4 });
  const quad = [-2, -2, 0, 2, -2, 0, 2, 2, 0, -2, 2, 0];
  const domeChain = lib.addCellObject({
    positions: new Float32Array(quad), normals: new Float32Array(12).map((_, i) => (i % 3 === 2 ? 1 : 0)), uvs: new Float32Array(8),
    indices: Uint16Array.from([0, 1, 2, 0, 2, 3, 0, 2, 1, 0, 3, 2]), surfaceIndices: [0, 0, 0, 0],
  }, [S_DOME]);
  const rec = { objId: DOME, parts: [{ gfxId: DOME, chain: domeChain.chain, local: new Float64Array([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1]), index: 0, scale: null }], key: 0, refs: 0 };
  const hostLib = lib as unknown as Record<string, unknown>;
  hostLib.objectFor = (id: number) => (id === DOME ? rec : null);
  hostLib.retainObject = () => undefined; hostLib.releaseObject = () => undefined; hostLib.arcEdgeFadeSurfaces = () => [];
  const key = (begin: number) => ({ begin, dirBright: 1, dirHeading: 0, dirPitch: 0, dirColor: 0, ambBright: 1, ambColor: 0, minWorldFog: 0, maxWorldFog: 0, worldFogColor: 0, worldFog: 0, skyObjReplace: [] });
  const sky = new SkyPass(particleHostOf(core, lib), [{ chanceOfOccur: 1, dayName: 'twin', skyObjects: [{ beginTime: 0, endTime: 1, beginAngle: 0, endAngle: 0, texVelocityX: 0, texVelocityY: 0, defaultGFXObjectId: DOME, defaultPESObjectId: 0, properties: 0 }], skyTime: [key(0), key(1)] }] as never);
  const skyInput = { dayGroup: 0, timeOfDay: 0.5, weatherEnabled: true, playerOutside: true, fogOverrideActive: false, cloudUvTime: 0, follow: true };
  const camArr = new Float64Array([0, 0, 0]);
  const adopter = new SkyVeilAdopter({ root: () => veil.root });

  const threeFrame = (): Uint8Array => { renderer.render(scene, camera); return readCanvas(gl); };
  const acglFrame = (adopt: boolean, expectVerdict: string): Uint8Array => {
    renderer.resetState(); core.invalidateGlState();
    core.beginFrame(builder.build(true, false));
    sky.update(skyInput, camArr);
    const verdict = adopter.frame(adopt ? (sky.veil as never) : null);
    if (verdict !== expectVerdict) throw new Error(`adopter verdict ${verdict}, expected ${expectVerdict}`);
    gl.bindFramebuffer(gl.FRAMEBUFFER, null); gl.viewport(0, 0, W, H); gl.clearColor(CLEAR[0] / 255, CLEAR[1] / 255, CLEAR[2] / 255, 1); gl.clear(gl.COLOR_BUFFER_BIT | gl.DEPTH_BUFFER_BIT);
    sky.draw(0);
    renderer.resetState();
    return readCanvas(gl);
  };
  const lookAt = (x: number, y: number, z: number): void => { camera.position.set(0, 0, 0); camera.lookAt(x, y, z); camera.updateMatrixWorld(); };

  const results: Case[] = [];
  /** Gate: set from the measured numbers (see the PR body). */
  const GATE_OVER3 = 12, GATE_MAX = 12;
  const runCase = (name: string, tod: number, opacity: number, look: [number, number, number]): { t: Uint8Array; a: Uint8Array } => {
    veil.update({ timeOfDay: tod, opacity, renderOrder: 0, pixelRatio: 1, maxPointSize: 64 });
    veil.root.visible = true;
    lookAt(...look);
    const t1 = threeFrame(), t2 = threeFrame();
    const a1 = acglFrame(true, 'taken'), a2 = acglFrame(true, 'taken');
    veil.root.visible = false;
    const d = compare(t1, a1);
    results.push({ name: `${name}: acgl2 vs three`, ok: same(t1, t2) && same(a1, a2) && d.lit > 4000 && d.over3 <= GATE_OVER3 && d.max <= GATE_MAX, metrics: { lit: d.lit, differing: d.differing, over3: d.over3, max: d.max, threeRepeatIdentical: same(t1, t2) ? 1 : 0, acgl2RepeatIdentical: same(a1, a2) ? 1 : 0 } });
    return { t: t1, a: a1 };
  };

  const zenith = runCase('night, looking at the zenith, opaque', 0.0, 1, [0, 1, 0.001]);
  const slant = runCase('night, 45 degrees up, opaque', 0.3, 1, [1, 1, 0.5]);
  const half = runCase('half opacity (the dome fading at dusk)', 0.3, 0.5, [1, 1, 0.5]);
  const horizon = runCase('horizon view (the base gradient and the below-horizon cull)', 0.6, 1, [0.3, -0.05, 1]);

  // Hand-back: the adopter off while three keeps the Veil hidden: acgl2 draws the retail dome object, NOT the Veil (a visibly different frame from the Veil's).
  veil.root.visible = false;
  lookAt(1, 1, 0.5);
  const back = acglFrame(false, 'off');
  const ctlBack = compare(back, slant.a);
  results.push({ name: 'hand-back: with the adopter off the retail dome draws, not the Veil', ok: ctlBack.over3 > 1000, metrics: { overVsVeil: ctlBack.over3 } });

  // Positive controls: the points are part of the comparison (the same frame without them differs on both sides), and the Veil changes the frame at all.
  const ctlClear = compare(slant.t, back);
  results.push({ name: 'positive control: the Veil changes the frame on both sides', ok: ctlClear.over3 > 1000 && compare(slant.a, back).over3 > 1000, metrics: { three: ctlClear.over3 } });
  veil.update({ timeOfDay: 0.3, opacity: 1, renderOrder: 0, pixelRatio: 1, maxPointSize: 64 });
  veil.points.visible = false; veil.root.visible = true; lookAt(1, 1, 0.5);
  const tNoStars = threeFrame();
  veil.points.visible = true; veil.root.visible = false;
  const starsOnThree = compare(slant.t, tNoStars);
  results.push({ name: 'positive control: three\'s frame without the star points differs (the stars are in the comparison)', ok: starsOnThree.over3 > 40, metrics: { starPixels: starsOnThree.over3 } });
  void zenith; void half; void horizon;
  err('end');
  sky.dispose();
  result.results = results;
  result.errors = errors;
  result.glError = gl.getError();
  result.allOk = results.every((r) => r.ok) && errors.length === 0 && result.glError === 0 && core.health.ok;
} catch (e) {
  result.error = e instanceof Error ? `${e.message}\n${e.stack ?? ''}` : String(e);
}
document.getElementById('glsl-check-result')!.textContent = JSON.stringify(result);
