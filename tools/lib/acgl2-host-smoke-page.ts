/**
 * Browser half of tools/acgl2-host-gl-smoke.ts: the acgl2 HOST frame (dreamweave/acgl2/frame.ts) on a real WebGL2 context
 * (SwiftShader in headless Chrome), with the real three.js renderer, the real Acgl2 core constructed on the same context, and a
 * stand-in for the world model (M1-5, not merged): the stand-in's opaque and alpha passes are raw GL clears into the framebuffer
 * they are handed, after which they DIRTY the GL state on purpose (cull, depth func NEVER, blend, colour mask, scissor, bound
 * framebuffer), the way a real acgl2 pass leaves it. Bundled to one IIFE by esbuild; writes JSON into <pre id="glsl-check-result">.
 *
 * The vitest suite drives a fake renderer: this is the check that the order, the render-target re-set and the reset calls do what
 * the fake says on a real driver. Scenarios (the pixel layout is in `expectLayout`):
 *   - canvas frame: the sky draws first, the stand-in's opaque pass lands on it, three's main pass (autoClear off) draws the
 *     player on top and NOT the ported root, the stand-in's alpha pass lands last; no GL error;
 *   - a second frame is byte-identical (the dirtied state does not leak into the next frame);
 *   - the plain three frame after the toggle is byte-identical to the one drawn before acgl2 existed (off restores three exactly);
 *   - threeOff (M6 step 5): the frame is a clear to the fog colour, the stand-in's passes and NOTHING from three (the player and the sky quad are absent, the ported root is not hidden
 *     and not drawn, `renderer.render` is never called), with no GL error; an acgl2-less frame is the clear alone; and the plain three frame afterwards is byte-identical to the first;
 *   - the same into a multisampled RGBA8 render target, read back through three: the alpha pass reaches the resolved texture.
 */
import * as THREE from 'three';
import { Acgl2 } from '../../packages/acgl2/src/index.js';
import { drawAcgl2Frame, drawAcgl2FrameThreeOff, type Acgl2FrameApi } from '../../packages/renderer/src/dreamweave/acgl2/frame.js';
import { FrameInputBuilder } from '../../packages/renderer/src/dreamweave/acgl2/frameInput.js';

const W = 64;
const H = 64;
type Rgb = [number, number, number];
interface Sample { name: string; x: number; y: number; got: number[]; want: Rgb; ok: boolean }
interface Scenario { name: string; ok: boolean; samples: Sample[]; note?: string }

const near = (a: ArrayLike<number>, b: Rgb): boolean => b.every((v, i) => Math.abs(a[i] - v) <= 3);
const px = (buf: Uint8Array | Uint8ClampedArray, x: number, y: number): number[] => { const i = (y * W + x) * 4; return [buf[i], buf[i + 1], buf[i + 2]]; };
const same = (a: Uint8Array, b: Uint8Array): boolean => a.length === b.length && a.every((v, i) => v === b[i]);

const RED: Rgb = [255, 0, 0], GREEN: Rgb = [0, 255, 0], BLUE: Rgb = [0, 0, 255], YELLOW: Rgb = [255, 255, 0], WHITE: Rgb = [255, 255, 255];

/** Where each pass lands (y = 0 is the bottom row). Bottom strip y < 16: alpha (green). Left half x < 32 above it: opaque (red). Yellow player at x 40..55, y 40..55. Rest: sky. */
const expectLayout: Array<[string, number, number, Rgb]> = [
  ['opaque pass on the sky (left half)', 10, 40, RED],
  ['opaque pass, just above the alpha strip', 10, 20, RED],
  ['alpha pass over the opaque pass (bottom left)', 10, 5, GREEN],
  ['alpha pass over the sky (bottom right)', 50, 5, GREEN],
  ['player drawn by three AFTER the opaque pass (autoClear off kept the stand-in clear)', 48, 48, YELLOW],
  ['sky pre-pass (right half, nothing else there)', 50, 30, BLUE],
  ['the ported root (white, over everything) is hidden from three\'s main pass', 25, 30, RED],
];

function check(name: string, buf: Uint8Array | Uint8ClampedArray, layout = expectLayout): Scenario {
  const samples: Sample[] = layout.map(([n, x, y, want]) => { const got = px(buf, x, y); return { name: n, x, y, got, want, ok: near(got, want) }; });
  let whites = 0;
  for (let i = 0; i < W * H; i++) if (buf[i * 4] > 250 && buf[i * 4 + 1] > 250 && buf[i * 4 + 2] > 250) whites++;
  const noWhite = whites === 0;
  return { name, ok: samples.every((s) => s.ok) && noWhite, samples, note: noWhite ? undefined : `${whites} white pixels: the ported root drew` };
}

function build() {
  const canvas = document.createElement('canvas');
  canvas.width = W; canvas.height = H;
  const renderer = new THREE.WebGLRenderer({ canvas, antialias: false, stencil: true, preserveDrawingBuffer: true });
  renderer.setPixelRatio(1);
  renderer.setSize(W, H, false);
  renderer.setClearColor(0x000000, 1);
  const scene = new THREE.Scene();
  const camera = new THREE.OrthographicCamera(-1, 1, 1, -1, 0.1, 100);
  camera.position.set(0, 0, 5);
  camera.updateMatrixWorld();
  const quad = (name: string, color: number, x0: number, y0: number, x1: number, y1: number, z: number, order: number, depthWrite = true): THREE.Mesh => {
    const g = new THREE.PlaneGeometry(x1 - x0, y1 - y0);
    const m = new THREE.Mesh(g, new THREE.MeshBasicMaterial({ color, depthWrite, depthTest: false, side: THREE.DoubleSide }));
    m.position.set((x0 + x1) / 2, (y0 + y1) / 2, z);
    m.renderOrder = order;
    m.name = name;
    scene.add(m);
    return m;
  };
  const sky = quad('sky', 0x0000ff, -1, -1, 1, 1, -50, -1000, false);
  const ported = quad('terrain', 0xffffff, -1, -1, 1, 1, -10, -10);
  // The player: NDC x 0.25..0.75, y 0.25..0.75 = pixels 40..55 on both axes.
  const player = quad('player', 0xffff00, 0.25, 0.25, 0.75, 0.75, -5, 0);
  const sun = new THREE.DirectionalLight(0xffffff, 1); sun.position.set(0, 200, 0); scene.add(sun);
  const ambient = new THREE.AmbientLight(0xffffff, 1); scene.add(ambient);
  return { renderer, scene, camera, sky, ported, player, sun, ambient };
}

function readCanvas(gl: WebGL2RenderingContext): Uint8Array {
  const buf = new Uint8Array(W * H * 4);
  gl.bindFramebuffer(gl.FRAMEBUFFER, null);
  gl.readPixels(0, 0, W, H, gl.RGBA, gl.UNSIGNED_BYTE, buf);
  return buf;
}

/** Leave the GL in the worst shape a pass could: nothing a host that resets three and re-sets the target should ever see. */
function dirty(gl: WebGL2RenderingContext): void {
  gl.enable(gl.CULL_FACE); gl.cullFace(gl.FRONT); gl.frontFace(gl.CW);
  gl.enable(gl.DEPTH_TEST); gl.depthFunc(gl.NEVER); gl.depthMask(false);
  gl.enable(gl.BLEND); gl.blendFunc(gl.ZERO, gl.ZERO);
  gl.enable(gl.STENCIL_TEST); gl.stencilFunc(gl.NEVER, 0, 0xff);
  gl.colorMask(false, false, false, false);
  gl.enable(gl.SCISSOR_TEST); gl.scissor(0, 0, 1, 1);
  gl.useProgram(null);
}

/** A raw-GL clear of the scissor rect (x, y, w, h) into the framebuffer the host handed over. */
function stampRect(gl: WebGL2RenderingContext, t: { framebuffer: WebGLFramebuffer | null; width: number; height: number }, rect: [number, number, number, number], rgb: Rgb): void {
  gl.bindFramebuffer(gl.FRAMEBUFFER, t.framebuffer);
  gl.viewport(0, 0, t.width, t.height);
  gl.colorMask(true, true, true, true);
  gl.disable(gl.STENCIL_TEST);
  gl.enable(gl.SCISSOR_TEST);
  gl.scissor(rect[0], rect[1], rect[2], rect[3]);
  gl.clearColor(rgb[0] / 255, rgb[1] / 255, rgb[2] / 255, 1);
  gl.clear(gl.COLOR_BUFFER_BIT);
  dirty(gl);
}

const result: { error?: string; renderer?: string; health?: { ok: boolean; reason?: string }; glError?: number; errors?: string[]; results?: Scenario[]; allOk?: boolean } = {};
try {
  const gl0 = document.createElement('canvas').getContext('webgl2');
  result.renderer = gl0 ? String((gl0.getExtension('WEBGL_debug_renderer_info') ? gl0.getParameter(0x9246) : gl0.getParameter(gl0.RENDERER))) : 'no webgl2';
  const w = build();
  const { renderer, scene, camera } = w;
  const gl = renderer.getContext() as WebGL2RenderingContext;
  const errors: string[] = [];
  const err = (label: string): void => { const e = gl.getError(); if (e !== 0) errors.push(`${label}: 0x${e.toString(16)}`); };
  const results: Scenario[] = [];

  // A plain three frame before acgl2 exists: what "off" must reproduce exactly.
  renderer.render(scene, camera);
  const plainBefore = readCanvas(gl);
  err('plain before');

  const core = new Acgl2({ gl });
  renderer.resetState(); // the host contract: the constructor issued raw GL
  err('construct');
  result.health = core.health;
  const fail = core.health.ok ? core.finishPrograms() : core.health.reason;
  if (fail) throw new Error(`core unusable: ${fail}`);

  // The world-model stand-in. It owns real GL state, like the real passes will.
  const stand: Acgl2FrameApi = {
    beginFrame: () => {},
    invalidateGlState: () => core.invalidateGlState(),
    drawOpaque: (t) => stampRect(gl, t, [0, 16, 32, 48], RED),
    drawAlpha: (t) => stampRect(gl, t, [0, 0, 64, 16], GREEN),
  };
  const builder = new FrameInputBuilder({ scene, camera, sun: w.sun, ambient: w.ambient, objectAmbientScale: () => 1, degMul: () => 0, degradeDistance: () => 50, landscapeTexScale: () => 1, anisotropy: () => 1 });
  const emptyScene = new THREE.Scene();
  const frame = (): void => {
    drawAcgl2Frame({
      renderer, scene, camera, acgl2: stand, sky: [w.sky], ported: [w.ported],
      input: (srgb) => builder.build(srgb), readFramebuffer: () => gl.getParameter(gl.FRAMEBUFFER_BINDING) as WebGLFramebuffer | null,
      emptyScene, now: () => performance.now(),
    });
  };

  // 1. canvas frame, twice.
  frame();
  err('frame 1');
  const first = readCanvas(gl);
  results.push(check('canvas frame: sky, opaque, three main pass, alpha', first));
  frame();
  const second = readCanvas(gl);
  err('frame 2');
  results.push({ name: 'a second frame is byte-identical (dirtied state does not leak)', ok: same(first, second), samples: [] });

  // 2. off: the plain three frame equals the one from before acgl2 existed, and nothing of the stand-in survives.
  renderer.render(scene, camera);
  const plainAfter = readCanvas(gl);
  err('plain after');
  results.push({ name: 'the plain three frame after acgl2 ran is byte-identical to the one before it existed', ok: same(plainBefore, plainAfter), samples: [] });

  // 2b. threeOff: acgl2 draws the frame alone on this real context. Dirty GL state from the frames above must not shrink or mask the clear.
  {
    const fogRgb: Rgb = [51, 102, 153];
    scene.fog = new THREE.Fog(new THREE.Color().setRGB(0.2, 0.4, 0.6, THREE.SRGBColorSpace), 10, 100);
    let renderCalls = 0;
    const realRender = renderer.render.bind(renderer);
    renderer.render = ((...a: Parameters<typeof renderer.render>) => { renderCalls++; return realRender(...a); }) as typeof renderer.render;
    const off = (a: Acgl2FrameApi | null): void => {
      drawAcgl2FrameThreeOff({
        renderer, scene, camera, acgl2: a, sky: false, input: (srgb) => builder.build(srgb),
        readFramebuffer: () => gl.getParameter(gl.FRAMEBUFFER_BINDING) as WebGLFramebuffer | null, now: () => performance.now(),
      });
    };
    try {
      dirty(gl);
      off(stand);
      const o1 = readCanvas(gl);
      err('threeoff 1');
      const layout: Array<[string, number, number, Rgb]> = [
        ['threeOff: the opaque pass lands on the clear (left half)', 10, 40, RED],
        ['threeOff: the alpha pass lands last (bottom strip)', 50, 5, GREEN],
        ['threeOff: cleared to the fog colour where acgl2 drew nothing', 50, 30, fogRgb],
        ['threeOff: three drew no player', 48, 48, fogRgb],
      ];
      results.push(check('threeOff frame: clear to fog, opaque, alpha; no player, no sky quad, no ported root', o1, layout));
      dirty(gl);
      off(stand);
      results.push({ name: 'threeOff: a second frame is byte-identical', ok: same(o1, readCanvas(gl)), samples: [] });
      dirty(gl);
      off(null);
      const o3 = readCanvas(gl);
      err('threeoff 3');
      let fogOnly = true;
      for (let i = 0; i < W * H; i++) if (!near([o3[i * 4], o3[i * 4 + 1], o3[i * 4 + 2]], fogRgb)) { fogOnly = false; break; }
      results.push({ name: 'threeOff with no acgl2 to draw: the whole frame is the fog clear', ok: fogOnly, samples: [] });
      results.push({ name: 'threeOff: renderer.render was never called, and nothing was hidden', ok: renderCalls === 0 && w.ported.visible && w.sky.visible && w.player.visible, samples: [], note: `render calls ${renderCalls}` });
    } finally { renderer.render = realRender; scene.fog = null; }
    renderer.render(scene, camera);
    err('plain after threeoff');
    results.push({ name: 'the plain three frame after threeOff frames is byte-identical to the one before acgl2 existed', ok: same(plainBefore, readCanvas(gl)), samples: [] });
  }

  // 3. a multisampled RGBA8 scene target (the Enhanced path), read back through three (the resolved texture).
  const rt = new THREE.WebGLRenderTarget(W, H, { samples: 4, type: THREE.UnsignedByteType, depthBuffer: true, stencilBuffer: true });
  renderer.setRenderTarget(rt);
  renderer.clear(true, true, true);
  frame();
  const rtBuf = new Uint8Array(W * H * 4);
  renderer.readRenderTargetPixels(rt, 0, 0, W, H, rtBuf);
  renderer.setRenderTarget(null);
  err('render target');
  results.push(check('multisampled RGBA8 target: the alpha pass reaches the resolved texture', rtBuf));
  const rt2 = new THREE.WebGLRenderTarget(W, H, { samples: 0, type: THREE.UnsignedByteType, depthBuffer: true, stencilBuffer: true });
  renderer.setRenderTarget(rt2);
  renderer.clear(true, true, true);
  frame();
  const rt2Buf = new Uint8Array(W * H * 4);
  renderer.readRenderTargetPixels(rt2, 0, 0, W, H, rt2Buf);
  renderer.setRenderTarget(null);
  err('render target 2');
  results.push(check('plain RGBA8 target', rt2Buf));
  results.push({ name: 'the multisampled target and the plain one agree', ok: same(rtBuf, rt2Buf), samples: [] });

  result.results = results;
  result.errors = errors;
  result.glError = gl.getError();
  result.allOk = results.every((r) => r.ok) && errors.length === 0 && result.glError === 0 && core.health.ok;
} catch (e) {
  result.error = e instanceof Error ? `${e.message}\n${e.stack ?? ''}` : String(e);
}
document.getElementById('glsl-check-result')!.textContent = JSON.stringify(result);
