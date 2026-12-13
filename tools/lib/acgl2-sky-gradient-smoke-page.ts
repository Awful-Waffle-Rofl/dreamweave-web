/**
 * Browser half of tools/acgl2-sky-gradient-gl-smoke.ts (M6): the sky gradient sphere drawn by acgl2 against the same sphere drawn by THREE, on one real WebGL2 context
 * (SwiftShader in headless Chrome). The twin: three's real `SkyboxRenderer` gradient mesh (its own SphereGeometry and ShaderMaterial, placed on the camera by
 * `updateSkyObjectPositions`) rendered by three on one side, `SkyGradientAdopter` -> `Acgl2.skyGradient` -> `drawSky(t, 0)` on the other, same camera (CORE.18 mirror), same
 * clear colour, rendered into the same canvas size. Cases: four views (level, up, down, a far-from-origin camera so the world-position term is large), different colours and
 * exponent; the noise control (each side rendered twice, must be identical); a positive control (the gradient hidden differs by a wide margin); the hand-back (the mesh left to
 * three inside an acgl2 frame equals three's own frame) and the no-double-draw check. Writes JSON into <pre id="glsl-check-result">.
 */
import * as THREE from 'three';
import { Acgl2 } from '../../packages/acgl2/src/index.js';
import { FrameInputBuilder } from '../../packages/renderer/src/dreamweave/acgl2/frameInput.js';
import { SkyGradientAdopter } from '../../packages/renderer/src/dreamweave/acgl2/skyGradientAdopter.js';
import { SkyboxRenderer } from '../../packages/renderer/src/effects/SkyboxRenderer.js';
import { installMirrorAwareCulling, mirrorCameraX } from '../../packages/renderer/src/scene/WorldMirror.js';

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

  const skybox = new SkyboxRenderer(null, null);
  const mesh = skybox.skyObject;
  const mat = mesh.material as THREE.ShaderMaterial;
  const U = mat.uniforms as { topColor: { value: THREE.Color }; bottomColor: { value: THREE.Color }; offset: { value: number }; exponent: { value: number } };
  const scene = new THREE.Scene();
  scene.add(mesh);
  const sun = new THREE.DirectionalLight(0xffffff, 1); const ambient = new THREE.AmbientLight(0xffffff, 1);
  const camera = new THREE.PerspectiveCamera(70, W / H, 1, 6000);
  mirrorCameraX(camera);

  const core = new Acgl2({ gl });
  renderer.resetState();
  result.health = core.health;
  const fail = core.health.ok ? core.finishPrograms() : core.health.reason;
  if (fail) throw new Error(`core unusable: ${fail}`);
  const builder = new FrameInputBuilder({ scene, camera, sun, ambient, objectAmbientScale: () => 1, degMul: () => 0, degradeDistance: () => 50, landscapeTexScale: () => 1, anisotropy: () => 1 });
  const adopter = new SkyGradientAdopter({ mesh: () => mesh });
  const place = (x: number, y: number, z: number, lx: number, ly: number, lz: number): void => {
    camera.position.set(x, y, z); camera.lookAt(lx, ly, lz); camera.updateMatrixWorld();
    skybox.updateSkyObjectPositions(camera.position); // the sphere sits on the camera, as the host's loop places it
    mesh.updateMatrixWorld(true);
  };
  const threeFrame = (): Uint8Array => { renderer.render(scene, camera); return readCanvas(gl); };
  /** One acgl2 frame as the host runs it with the takeover: the clear (three's pre-pass would have done it), then drawSky pass 0 with the gradient adopted (or not). */
  const acglFrame = (adopt: boolean): Uint8Array => {
    const kept = mesh.visible;
    const taken = adopt ? adopter.frame(core.skyGradient) : (adopter.frame(null), null);
    renderer.resetState(); core.invalidateGlState();
    core.beginFrame(builder.build(true, false));
    gl.bindFramebuffer(gl.FRAMEBUFFER, null); gl.viewport(0, 0, W, H); gl.clearColor(10 / 255, 20 / 255, 30 / 255, 1); gl.clear(gl.COLOR_BUFFER_BIT | gl.DEPTH_BUFFER_BIT);
    core.drawSky({ framebuffer: null, width: W, height: H }, 0);
    renderer.resetState();
    if (!taken) { mesh.visible = kept; renderer.autoClear = false; renderer.render(scene, camera); renderer.autoClear = true; } // three's own pre-pass draw of what acgl2 left
    return readCanvas(gl);
  };

  const results: Case[] = [];
  const views: Array<{ name: string; cam: [number, number, number, number, number, number]; top: [number, number, number]; bottom: [number, number, number]; off: number; exp: number }> = [
    { name: 'level view, default colours', cam: [100, 50, 100, 600, 50, 400], top: [0.1, 0.35, 0.6], bottom: [0.55, 0.62, 0.72], off: 10, exp: 2.5 },
    { name: 'looking up, saturated colours', cam: [100, 50, 100, 150, 600, 130], top: [0.9, 0.2, 0.1], bottom: [0.1, 0.8, 0.3], off: 10, exp: 2.5 },
    { name: 'looking down at the horizon band', cam: [100, 80, 100, 600, -40, 400], top: [0.2, 0.2, 0.9], bottom: [0.8, 0.7, 0.1], off: 10, exp: 1.2 },
    { name: 'a camera far from the origin (large world-position term), another offset', cam: [24300, 120, 24800, 24900, 220, 25100], top: [0.3, 0.5, 0.95], bottom: [0.6, 0.6, 0.65], off: 300, exp: 0.7 },
  ];
  for (const v of views) {
    U.topColor.value.setRGB(...v.top); U.bottomColor.value.setRGB(...v.bottom); U.offset.value = v.off; U.exponent.value = v.exp;
    place(...v.cam);
    const t1 = threeFrame(), t2 = threeFrame();
    const a1 = acglFrame(true), a2 = acglFrame(true);
    err(v.name);
    const d = compare(t1, a1);
    const covered = d.covered / (W * H);
    // The match: the sphere fills the frame; nearly every pixel within 3 levels (float and edge rasterisation), the two noise controls byte identical.
    const ok = same(t1, t2) && same(a1, a2) && covered > 0.9 && d.over3 / (W * H) < 0.005 && d.max <= 6;
    results.push({ name: `twin ${v.name}: acgl2 gradient vs three gradient`, ok, metrics: { covered: Math.round(covered * 1000) / 1000, differing: d.differing, over3: d.over3, max: d.max, meanAbs: Math.round(d.meanAbs * 1000) / 1000, threeRepeatIdentical: same(t1, t2) ? 1 : 0, acgl2RepeatIdentical: same(a1, a2) ? 1 : 0 } });
  }

  // Positive control: no gradient at all (the mesh hidden for both sides) differs from the twin frame by a wide margin.
  U.topColor.value.setRGB(0.1, 0.35, 0.6); U.bottomColor.value.setRGB(0.55, 0.62, 0.72); U.offset.value = 10; U.exponent.value = 2.5;
  place(100, 50, 100, 600, 50, 400);
  const withG = acglFrame(true);
  mesh.visible = false;
  const without = acglFrame(true);
  mesh.visible = true;
  const ctl = compare(withG, without);
  results.push({ name: 'positive control: a frame with the gradient hidden differs from the twin frame', ok: ctl.over3 > W * H * 0.5, metrics: { over3: ctl.over3 } });

  // The gradient is drawn by exactly one of the two: three's own frame is restored byte for byte after an acgl2 frame, and the hand-back inside an acgl2 frame equals three's frame.
  const plainBefore = threeFrame();
  acglFrame(true);
  const handBack = acglFrame(false);
  const plainAfter = threeFrame();
  results.push({ name: 'a plain three frame after acgl2 drew the gradient is byte-identical to the one before', ok: same(plainBefore, plainAfter) });
  results.push({ name: 'the gradient left to three inside an acgl2 frame equals three\'s own frame (hand-back is total)', ok: compare(plainBefore, handBack).over3 === 0, metrics: { over3: compare(plainBefore, handBack).over3 } });

  result.results = results;
  result.errors = errors;
  result.glError = gl.getError();
  result.allOk = results.every((r) => r.ok) && errors.length === 0 && result.glError === 0 && core.health.ok;
} catch (e) {
  result.error = e instanceof Error ? `${e.message}\n${e.stack ?? ''}` : String(e);
}
document.getElementById('glsl-check-result')!.textContent = JSON.stringify(result);
