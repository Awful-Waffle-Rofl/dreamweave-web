/**
 * Browser half of tools/acgl2-host-gl-smoke.ts: the acgl2 HOST frame (dreamweave/acgl2/frame.ts) on a real WebGL2 context
 * (SwiftShader in headless Chrome), on the world canvas the app uses (WorldCanvas: a plain webgl2 context, no three), with the real Acgl2 core constructed on the same context, and a
 * stand-in for the world model: the stand-in's opaque and alpha passes are raw GL clears into the framebuffer
 * they are handed, after which they DIRTY the GL state on purpose (cull, depth func NEVER, blend, colour mask, scissor, bound
 * framebuffer), the way a real acgl2 pass leaves it. Bundled to one IIFE by esbuild; writes JSON into <pre id="glsl-check-result">.
 *
 * The vitest suite drives a fake context: this is the check that the order and the clear do what the fake says on a real driver. Scenarios (the pixel layout is in `expectLayout`):
 *   - canvas frame: the clear to the fog colour, the stand-in's opaque pass, then its alpha pass; no GL error;
 *   - a second frame is byte-identical (the dirtied state does not leak into the next frame);
 *   - an acgl2-less frame is the clear alone (the whole frame is the fog colour).
 * (C13b: three drew the plain frames these once compared against, and the render-target scenario, so both are gone with three's draw path.)
 */
import { WorldCanvas } from '../../packages/renderer/src/scene/WorldCanvas.js';
import { Acgl2 } from '../../packages/acgl2/src/index.js';
import { drawAcgl2Frame, type Acgl2FrameApi } from '../../packages/renderer/src/dreamweave/acgl2/frame.js';
import { FrameInputBuilder } from '../../packages/renderer/src/dreamweave/acgl2/frameInput.js';
import { createSkyLightsRecord, setSunDir, skyFog } from '../../packages/world-geom/src/records/skyLight.js';
import { CameraRecord } from '../../packages/world-geom/src/records/camera.js';

const W = 64;
const H = 64;
type Rgb = [number, number, number];
interface Sample { name: string; x: number; y: number; got: number[]; want: Rgb; ok: boolean }
interface Scenario { name: string; ok: boolean; samples: Sample[]; note?: string }

const near = (a: ArrayLike<number>, b: Rgb): boolean => b.every((v, i) => Math.abs(a[i] - v) <= 3);
const px = (buf: Uint8Array | Uint8ClampedArray, x: number, y: number): number[] => { const i = (y * W + x) * 4; return [buf[i], buf[i + 1], buf[i + 2]]; };
const same = (a: Uint8Array, b: Uint8Array): boolean => a.length === b.length && a.every((v, i) => v === b[i]);

const RED: Rgb = [255, 0, 0], GREEN: Rgb = [0, 255, 0];

/** Where each pass lands (y = 0 is the bottom row). Bottom strip y < 16: alpha (green). Left half x < 32 above it: opaque (red).. Rest: the clear colour. */
const expectLayout: Array<[string, number, number, Rgb]> = [
  ['opaque pass (left half)', 10, 40, RED],
  ['opaque pass, just above the alpha strip', 10, 20, RED],
  ['alpha pass over the opaque pass (bottom left)', 10, 5, GREEN],
  ['alpha pass (bottom right)', 50, 5, GREEN],
];

function check(name: string, buf: Uint8Array | Uint8ClampedArray, layout = expectLayout): Scenario {
  const samples: Sample[] = layout.map(([n, x, y, want]) => { const got = px(buf, x, y); return { name: n, x, y, got, want, ok: near(got, want) }; });
  return { name, ok: samples.every((s) => s.ok), samples };
}

function build() {
  const canvas = document.createElement('canvas');
  canvas.width = W; canvas.height = H;
  const renderer = new WorldCanvas(canvas, false);
  renderer.setPixelRatio(1);
  renderer.setSize(W, H, false);
  const lights = createSkyLightsRecord(); setSunDir(lights, 0, 200, 0); lights.sunColor.set([1, 1, 1]); lights.sunIntensity = 1; lights.ambientColor.set([1, 1, 1]); lights.ambientIntensity = 1;
  return { renderer, lights };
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
  const { renderer } = w;
  const gl = renderer.getContext();
  const errors: string[] = [];
  const err = (label: string): void => { const e = gl.getError(); if (e !== 0) errors.push(`${label}: 0x${e.toString(16)}`); };
  const results: Scenario[] = [];

  const core = new Acgl2({ gl });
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
  // The world camera record the host reads: this page's camera is not a world camera, so the record keeps its defaults (the stand-in core never reads the matrices).
  const camRec = new CameraRecord(); camRec.update();
  const builder = new FrameInputBuilder({ camera: camRec, lights: w.lights, degMul: () => 0, degradeDistance: () => 50, landscapeTexScale: () => 1, anisotropy: () => 1 });
  const frame = (a: Acgl2FrameApi | null = stand): void => {
    drawAcgl2Frame({ world: renderer, background: null, acgl2: a, sky: false, input: (srgb) => builder.build(srgb), now: () => performance.now() });
  };

  // Distance fog on: the clear is the fog colour (what the old three-off frame cleared to).
  const fogRgb: Rgb = [51, 102, 153];
  skyFog.on = true; skyFog.color[0] = 0.2; skyFog.color[1] = 0.4; skyFog.color[2] = 0.6; skyFog.near = 10; skyFog.far = 100;
  try {
    const layout: Array<[string, number, number, Rgb]> = [
      ...expectLayout,
      ['cleared to the fog colour where acgl2 drew nothing', 50, 30, fogRgb],
    ];
    // 1. canvas frame, twice, each after the worst-case state a pass can leave.
    dirty(gl);
    frame();
    err('frame 1');
    const first = readCanvas(gl);
    results.push(check('canvas frame: clear to fog, opaque, alpha', first, layout));
    dirty(gl);
    frame();
    const second = readCanvas(gl);
    err('frame 2');
    results.push({ name: 'a second frame is byte-identical (dirtied state does not leak)', ok: same(first, second), samples: [] });
    // 2. no acgl2 to draw: the frame is the clear alone.
    dirty(gl);
    frame(null);
    const o3 = readCanvas(gl);
    err('frame no acgl2');
    let fogOnly = true;
    for (let i = 0; i < W * H; i++) if (!near([o3[i * 4], o3[i * 4 + 1], o3[i * 4 + 2]], fogRgb)) { fogOnly = false; break; }
    results.push({ name: 'with no acgl2 to draw: the whole frame is the fog clear', ok: fogOnly, samples: [] });
  } finally { skyFog.on = false; }

  result.results = results;
  result.errors = errors;
  result.glError = gl.getError();
  result.allOk = results.every((r) => r.ok) && errors.length === 0 && result.glError === 0 && core.health.ok;
} catch (e) {
  result.error = e instanceof Error ? `${e.message}\n${e.stack ?? ''}` : String(e);
}
document.getElementById('glsl-check-result')!.textContent = JSON.stringify(result);
