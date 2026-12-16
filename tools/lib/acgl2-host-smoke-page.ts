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
 *   - an acgl2-less frame is the clear alone (the whole frame is the fog colour);
 *   - the post chain (F1), on an ANTIALIASED canvas: the identity-stage frame is the canvas frame (same pixels, the MSAA edge included), the markers drawn after the composite stay behind
 *     the world (the scene depth is carried over), an invert stage processes the world but not the overlay hook, and an HDR stage keeps values above 1 between two stages.
 * (C13b: three drew the plain frames these once compared against, and the render-target scenario, so both are gone with three's draw path.)
 */
import { WorldCanvas } from '../../packages/renderer/src/scene/WorldCanvas.js';
import { Acgl2, PostChain, compilePostProgram, createBloomStage, createGradeStage, type PostStage } from '../../packages/acgl2/src/index.js';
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

const RED: Rgb = [255, 0, 0], GREEN: Rgb = [0, 255, 0], BLUE: Rgb = [0, 0, 255];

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


  // ---- F1: the post chain (the stand-in draws a diagonal edge, so partial coverage is in the picture on a canvas with MSAA) ---------------------------------------------------
  const runPostChain = (aa: boolean): void => {
    const PW = 64;
    const aaCanvas = document.createElement('canvas'); aaCanvas.width = PW; aaCanvas.height = PW;
    const aaWorld = new WorldCanvas(aaCanvas, aa);
    aaWorld.setPixelRatio(1); aaWorld.setSize(PW, PW, false);
    const g2 = aaWorld.getContext();
    const e2 = (label: string): void => { const e = g2.getError(); if (e !== 0) errors.push(`${label}: 0x${e.toString(16)}`); };
    const chain = new PostChain(g2, { log: (m) => { postLogs.push(m); } });
    const postLogs: string[] = [];
    const canvasSamples = (() => { g2.bindFramebuffer(g2.FRAMEBUFFER, null); return g2.getParameter(g2.SAMPLES) as number; })();
    // a tiny raw-GL drawer: a flat-coloured triangle or quad at a constant NDC z
    const vs = g2.createShader(g2.VERTEX_SHADER)!; g2.shaderSource(vs, '#version 300 es\nin vec2 a; uniform float u_z; void main() { gl_Position = vec4(a, u_z, 1.0); }'); g2.compileShader(vs);
    const fs = g2.createShader(g2.FRAGMENT_SHADER)!; g2.shaderSource(fs, '#version 300 es\nprecision highp float; uniform vec4 u_c; out vec4 o; void main() { o = u_c; }'); g2.compileShader(fs);
    const prog = g2.createProgram()!; g2.attachShader(prog, vs); g2.attachShader(prog, fs); g2.bindAttribLocation(prog, 0, 'a'); g2.linkProgram(prog);
    if (!g2.getProgramParameter(prog, g2.LINK_STATUS)) throw new Error('smoke drawer failed to link');
    const uz = g2.getUniformLocation(prog, 'u_z'), uc = g2.getUniformLocation(prog, 'u_c');
    const vbo = g2.createBuffer()!;
    const vao = g2.createVertexArray()!;
    const shape = (fb: WebGLFramebuffer | null, verts: number[], z: number, rgb: Rgb, depthTest: boolean, depthWrite: boolean): void => {
      g2.bindFramebuffer(g2.FRAMEBUFFER, fb); g2.viewport(0, 0, PW, PW);
      g2.disable(g2.SCISSOR_TEST); g2.disable(g2.BLEND); g2.disable(g2.CULL_FACE); g2.disable(g2.STENCIL_TEST);
      g2.colorMask(true, true, true, true);
      if (depthTest) { g2.enable(g2.DEPTH_TEST); g2.depthFunc(g2.LESS); } else g2.disable(g2.DEPTH_TEST);
      g2.depthMask(depthWrite);
      g2.useProgram(prog);
      g2.uniform1f(uz, z); g2.uniform4f(uc, rgb[0] / 255, rgb[1] / 255, rgb[2] / 255, 1);
      g2.bindVertexArray(vao); g2.bindBuffer(g2.ARRAY_BUFFER, vbo);
      g2.bufferData(g2.ARRAY_BUFFER, new Float32Array(verts), g2.STREAM_DRAW);
      g2.enableVertexAttribArray(0); g2.vertexAttribPointer(0, 2, g2.FLOAT, false, 0, 0);
      g2.drawArrays(g2.TRIANGLES, 0, verts.length / 2);
      g2.bindVertexArray(null);
    };
    const quad = (x0: number, y0: number, x1: number, y1: number): number[] => [x0, y0, x1, y0, x0, y1, x0, y1, x1, y0, x1, y1];
    let markersOn = true;
    let patches: Array<{ x0: number; y0: number; x1: number; y1: number; rgb: number[]; noDepth?: boolean }> | null = null;
    // the stand-in world: opaque = a red lower-left triangle at depth 0.5 (window); the markers = blue behind it (0.7) on the right half, green in front of it (0.3) along the top
    const drawMarks = (t: { framebuffer: WebGLFramebuffer | null }): void => {
      shape(t.framebuffer, quad(0, -1, 1, 1), 0.4, BLUE, true, false);
      shape(t.framebuffer, quad(-1, 0.6, 1, 1), -0.4, GREEN, true, false);
      dirty(g2);
    };
    const standIn: Acgl2FrameApi = {
      beginFrame: () => {},
      invalidateGlState: () => {},
      drawOpaque: (t) => {
        if (patches) for (const p of patches) shape(t.framebuffer, quad(p.x0, p.y0, p.x1, p.y1), 0, p.rgb.map((v) => v * 255) as Rgb, true, p.noDepth !== true); // E3: flat patches at float values (a float scene target keeps them above 1)
        else shape(t.framebuffer, [-1, -1, 1, -1, -1, 1], 0, RED, true, true);
        dirty(g2);
      },
      drawAlpha: (t, defer) => { if (markersOn && defer !== true) drawMarks(t); },
      drawMarkers: (t) => { if (markersOn) drawMarks(t); },
      markersActive: () => markersOn,
    };
    const readAa = (): Uint8Array => { const b = new Uint8Array(PW * PW * 4); g2.bindFramebuffer(g2.FRAMEBUFFER, null); g2.readPixels(0, 0, PW, PW, g2.RGBA, g2.UNSIGNED_BYTE, b); return b; };
    const pxAa = (b: Uint8Array, x: number, y: number): number[] => { const i = (y * PW + x) * 4; return [b[i], b[i + 1], b[i + 2], b[i + 3]]; };
    const camRecA = new CameraRecord(); camRecA.update();
    const builderA = new FrameInputBuilder({ camera: camRecA, lights: w.lights, degMul: () => 0, degradeDistance: () => 50, landscapeTexScale: () => 1, anisotropy: () => 1 });
    const frameAa = (extra: { overlay?: Parameters<typeof drawAcgl2Frame>[0]['overlay']; post?: boolean } = {}): void => {
      drawAcgl2Frame({ world: aaWorld, background: null, acgl2: standIn, sky: false, input: (srgb) => builderA.build(srgb), now: () => performance.now(), post: extra.post === false ? null : chain, overlay: extra.overlay });
    };
    skyFog.on = true; skyFog.color[0] = 0.75; skyFog.color[1] = 0.75; skyFog.color[2] = 0.75; skyFog.near = 10; skyFog.far = 100;
    try {
      // 1. the canvas frame (no stage enabled) and the target-only / identity-stage frames: the same picture. (chain.debug 'none' = the chain is not used at all)
      //    First with no markers (the world alone: must be byte-identical, MSAA edge included), then with the markers.
      const frames = (): { direct: Uint8Array; viaTarget: Uint8Array; viaIdentity: Uint8Array } => {
        chain.debug = 'none';
        frameAa(); const direct = readAa(); e2('direct frame');
        chain.debug = 'target';
        frameAa(); const viaTarget = readAa(); e2('target frame');
        chain.debug = 'identity';
        frameAa(); const viaIdentity = readAa(); e2('identity frame');
        chain.debug = 'none';
        return { direct, viaTarget, viaIdentity };
      };
      const diffPx = (a: Uint8Array, b: Uint8Array): { count: number; max: number; pixels: Array<[number, number]> } => {
        let count = 0, max = 0; const pixels: Array<[number, number]> = [];
        for (let i = 0; i < a.length; i += 4) {
          let d = 0; for (let k = 0; k < 4; k++) d = Math.max(d, Math.abs(a[i + k] - b[i + k]));
          if (d > 0) { count++; if (d > max) max = d; const p = i >> 2; pixels.push([p % PW, (p / PW) | 0]); }
        }
        return { count, max, pixels };
      };
      const tag = aa ? 'MSAA canvas' : 'single-sample canvas';
      markersOn = false;
      const bare = frames();
      let edge = 0; for (let y = 0; y < PW; y++) for (let x = 0; x < PW; x++) { const p = pxAa(bare.direct, x, y); if (p[0] > 8 && p[0] < 247 && p[1] === p[2] && p[1] < 247 && p[1] > 8) edge++; }
      const bT = diffPx(bare.direct, bare.viaTarget), bI = diffPx(bare.direct, bare.viaIdentity);
      results.push({ name: `[${tag}] no markers: the chain's target-only frame equals the canvas frame, byte for byte (canvas samples ${canvasSamples}, scene samples ${chain.info().samples}, ${bT.count} differing pixels, max ${bT.max})`, ok: bT.count === 0, samples: [], note: `partial-coverage edge pixels in the picture: ${edge}` });
      results.push({ name: `[${tag}] no markers: the identity-stage frame equals the canvas frame, byte for byte (${bI.count} differing pixels, max ${bI.max})`, ok: bI.count === 0, samples: [] });
      results.push({ name: `[${tag}] the scene target has the canvas's own sample count`, ok: chain.info().samples === canvasSamples && (aa ? canvasSamples > 0 && edge > 0 : canvasSamples === 0), samples: [], note: `canvas ${canvasSamples}, target ${chain.info().samples}` });
      markersOn = true;
      const { direct, viaTarget, viaIdentity } = frames();
      const mT = diffPx(direct, viaTarget), mI = diffPx(direct, viaIdentity);
      // With markers the one known difference: a marker drawn AFTER the composite is depth-tested against the RESOLVED scene depth (one value per pixel), where the canvas frame tested it per sample, so the
      // pixels where a marker meets the world's silhouette edge (the diagonal x + y = 64: under the blue quad, and the one pixel where the green quad's own edge crosses it) can differ. Nowhere else, and never on a single-sample canvas.
      const nearEdge = (px: Array<[number, number]>): boolean => px.every(([x, y]) => Math.abs(x + y - (PW - 1)) <= 2);
      results.push({ name: `[${tag}] with markers: the target-only and identity frames differ from the canvas frame only where a marker meets the world's silhouette edge (${mT.count} / ${mI.count} pixels, max ${mT.max} / ${mI.max}; ${aa ? 'per-sample vs resolved depth' : 'single-sample: must be 0'}; first pixels ${JSON.stringify(mT.pixels.slice(0, 6))} ... last ${JSON.stringify(mT.pixels.slice(-3))})`, ok: aa ? mT.count <= PW && mI.count <= PW && nearEdge(mT.pixels) && nearEdge(mI.pixels) : mT.count === 0 && mI.count === 0, samples: [], note: `target pixels ${JSON.stringify(mT.pixels.slice(0, 40))}` });
      if (!aa) return;
      // 2. markers after the composite stay behind the world: blue (0.7) hidden by the triangle (0.5), visible where nothing is; green (0.3) in front of it
      const markLayout: Array<[string, number, number, Rgb]> = [
        ['the triangle (red), nothing in front', 8, 8, RED],
        ['a blue marker behind the triangle is hidden by it', 40, 5, RED],
        ['a blue marker over empty ground is drawn', 50, 40, BLUE],
        ['a green marker in front of the triangle is drawn over it', 3, 54, GREEN],
        ['a green marker over empty ground is drawn', 40, 60, GREEN],
      ];
      const chk = (name: string, buf: Uint8Array, layout: Array<[string, number, number, Rgb]>): Scenario => { const samples: Sample[] = layout.map(([n, x, y, want]) => { const got = pxAa(buf, x, y).slice(0, 3); return { name: n, x, y, got, want, ok: near(got, want) }; }); return { name, ok: samples.every((q) => q.ok), samples }; };
      results.push(chk('markers, canvas frame (deferred never: drawn inside drawAlpha)', direct, markLayout));
      results.push(chk('markers drawn after the composite are depth-tested against the world (scene depth carried onto the canvas)', viaIdentity, markLayout));
      // 3. an invert stage processes the world, not the overlay hook (a magenta corner drawn after the composite) and not the markers
      let invertOn = false;
      let invProg: WebGLProgram | null = null, invLoc: WebGLUniformLocation | null = null;
      const invert: PostStage = {
        id: 'invert', enabled: () => invertOn,
        render(c) {
          if (!invProg) { invProg = compilePostProgram(c.gl, '#version 300 es\nprecision highp float;\nuniform sampler2D u_color;\nout vec4 o;\nvoid main() { vec4 t = texelFetch(u_color, ivec2(gl_FragCoord.xy), 0); o = vec4(vec3(1.0) - t.rgb, t.a); }'); invLoc = c.gl.getUniformLocation(invProg, 'u_color'); }
          c.gl.useProgram(invProg); c.gl.bindTexture(c.gl.TEXTURE_2D, c.color); c.gl.uniform1i(invLoc, 0); c.drawFullscreen();
        },
      };
      chain.register(invert);
      invertOn = true;
      markersOn = false;
      frameAa({ overlay: () => { g2.bindFramebuffer(g2.FRAMEBUFFER, null); g2.viewport(0, 0, PW, PW); g2.enable(g2.SCISSOR_TEST); g2.scissor(56, 56, 8, 8); g2.clearColor(1, 0, 1, 1); g2.clear(g2.COLOR_BUFFER_BIT); g2.disable(g2.SCISSOR_TEST); } });
      const inv = readAa(); e2('invert frame');
      markersOn = true;
      results.push(chk('an invert stage: the world is inverted (red -> cyan, fog 0.75 -> 0.25), the overlay corner drawn after the composite is untouched magenta', inv, [
        ['the triangle, inverted', 8, 8, [0, 255, 255]],
        ['the fog clear, inverted', 25, 48, [64, 64, 64]],
        ['the overlay corner (magenta), not inverted', 60, 60, [255, 0, 255]],
      ]));
      // the same frame with the markers on: markers are NOT inverted either (blue stays blue, over the inverted fog)
      frameAa();
      const invM = readAa();
      results.push(chk('an invert stage: the markers drawn after the composite are not inverted', invM, [
        ['a blue marker over empty ground', 50, 40, BLUE],
        ['a green marker along the top', 40, 60, GREEN],
        ['the triangle, inverted, with the blue marker behind it still hidden', 40, 5, [0, 255, 255]],
      ]));
      invertOn = false;
      // 4. HDR: two stages (x2 then x0.5) on a 0.75 clear: 1.5 survives between them in RGBA16F, clamps to 1 in RGBA8
      let hdrOn = false, hdrWanted = true;
      const mk = (id: string, order: number, k: number): { stage: PostStage; prog: WebGLProgram | null } => {
        let p: WebGLProgram | null = null, l: WebGLUniformLocation | null = null;
        return { prog: null, stage: {
          id, order, hdr: hdrWanted, enabled: () => hdrOn,
          render(c) {
            if (!p) { p = compilePostProgram(c.gl, `#version 300 es\nprecision highp float;\nuniform sampler2D u_color;\nout vec4 o;\nvoid main() { vec4 t = texelFetch(u_color, ivec2(gl_FragCoord.xy), 0); o = vec4(t.rgb * ${k.toFixed(2)}, t.a); }`); l = c.gl.getUniformLocation(p, 'u_color'); }
            c.gl.useProgram(p); c.gl.bindTexture(c.gl.TEXTURE_2D, c.color); c.gl.uniform1i(l, 0); c.drawFullscreen();
          },
        } };
      };
      const up = chain.register(mk('x2', 1, 2).stage), down = chain.register(mk('half', 2, 0.5).stage);
      hdrOn = true; markersOn = false;
      frameAa(); const hdr = readAa(); e2('hdr frame');
      const fmt = chain.info().format;
      const hasFloat = !!g2.getExtension('EXT_color_buffer_float');
      results.push(chk(`HDR: x2 then x0.5 over the 0.75 fog keeps 1.5 between them (scene format ${fmt})`, hdr, [['the fog clear, round trip through float', 25, 48, [191, 191, 191]]]));
      results.push({ name: 'the HDR stages made the scene target RGBA16F on a context with EXT_color_buffer_float', ok: hasFloat ? fmt === 'rgba16f' : fmt === 'rgba8', samples: [], note: `float ext ${hasFloat}` });
      up(); down();
      // the same two stages that did not ask for HDR clamp at 1 between them: the control that makes the check above mean something
      hdrWanted = false;
      const up2 = chain.register(mk('x2b', 1, 2).stage), down2 = chain.register(mk('halfb', 2, 0.5).stage);
      frameAa(); const ldr = readAa(); e2('ldr frame');
      results.push(chk(`control: without the HDR ask the same two stages clamp between them (scene format ${chain.info().format})`, ldr, [['the fog clear, clamped at 1 then halved', 25, 48, [127, 127, 127]]]));
      up2(); down2(); hdrOn = false; markersOn = true;
      // The CPU transcription of the old composite's grade (`s0` = the scene the light-source restore reads, `c0` = the colour being graded: the same value unless a stage ran before the grade).
      const old = (c0: number[], px: number, py: number, s0: number[] = c0): number[] => {
        const sm = (e0: number, e1: number, x: number): number => { const t = Math.min(1, Math.max(0, (x - e0) / (e1 - e0))); return t * t * (3 - 2 * t); };
        const sh1 = (x: number): number => { const k = 0.75; return x <= k ? x : k + (1 - k) * (1 - Math.exp(-(x - k) / (1 - k))); };
        const wSrc = sm(1.32, 1.6, Math.max(...s0));
        let c = c0.map((v) => v * 1.0);
        c = c.map((v) => Math.min(v, 6e4));
        const m = Math.max(...c);
        const hue = m <= 0.75 ? c : c.map((v) => v * (sh1(m) / m));
        c = hue.map((h, i) => h + (Math.min(c[i], 1) - h) * wSrc);
        const lum = (v: number[]): number => v[0] * 0.2126 + v[1] * 0.7152 + v[2] * 0.0722;
        const l0 = lum(c);
        c = c.map((v) => Math.max(l0 + (v - l0) * 1.15, 0));
        c = c.map((v) => Math.min(1, Math.max(0, v)));
        c = c.map((v) => v + (v * v * (3 - 2 * v) - v) * 0.22);
        const lw = lum(c);
        const t = sm(0.15, 0.75, lw);
        const cool = [0.97, 0.99, 1.04], warm = [1.025, 1.01, 0.98];
        c = c.map((v, i) => v * (cool[i] + (warm[i] - cool[i]) * t));
        const qx = (px + 0.5) / PW - 0.5, qy = (py + 0.5) / PW - 0.5;
        c = c.map((v) => v * (1 - 0.22 * (qx * qx + qy * qy)));
        c = c.map((v) => Math.min(1, Math.max(0, v)));
        if (wSrc > 0) c = c.map((v, i) => v + (Math.min(s0[i], 1) - v) * wSrc);
        return c.map((v) => v * 255);
      };
      // 6. E3, the colour grade stage on a real driver: flat patches at float values (RGBA16F keeps the ones above 1) through the BUILT-IN grade stage, compared with a CPU reference
      //    transcribed from the OLD three.js GLSL (look/grade.ts:17-40 and GfxPipeline.ts:172-200 at 95ea11c5), not from the new shader. Four patches over the 0.75 fog clear.
      {
        const grade = createGradeStage(() => true);
        const removeGrade = chain.register(grade);
        // NDC quads on a 64 px canvas: pixel centres (8, 8), (24, 8), (40, 8), (56, 8) in 8x8-pixel patches along the bottom row
        const cols = [[0.5, 0.5, 0.5], [1.3, 1.25, 1.1], [2.0, 1.8, 0.5], [0.8, 0.3, 0.2]];
        patches = cols.map((rgb, i) => ({ x0: -1 + i * 0.5, y0: -1, x1: -0.5 + i * 0.5, y1: -0.75, rgb }));
        markersOn = false;
        frameAa(); const g = readAa(); e2('grade frame');
        const fmtG = chain.info().format;
        const names = ['a mid grey (0.5, 0.5, 0.5)', 'a sunlit stone highlight (1.3, 1.25, 1.1): the shoulder rolls it off', 'a light source (2.0, 1.8, 0.5): restored to Classic\'s clipped colour', 'a saturated colour (0.8, 0.3, 0.2)'];
        const layoutG: Array<[string, number, number, Rgb]> = cols.map((rgb, i) => { const x = 4 + i * 16, y = 4; return [names[i], x, y, old(rgb, x, y).map((v) => Math.round(v)) as Rgb]; });
        results.push(chk(`the grade stage matches the old composite stage on a real driver (scene format ${fmtG})`, g, layoutG));
        // controls: the grade really changed the picture (the same patches through no stage would be the raw colours), and the light source is exactly the clipped scene colour
        const rawStone = [1.3, 1.25, 1.1].map((v) => Math.round(Math.min(1, v) * 255));
        const gotStone = pxAa(g, 20, 4).slice(0, 3);
        results.push({ name: 'control: the graded highlight differs from the plain clamp by more than the tolerance', ok: Math.max(...gotStone.map((v, i) => Math.abs(v - rawStone[i]))) > 6, samples: [], note: `graded ${gotStone} vs clamped ${rawStone}` });
        const gotSrc = pxAa(g, 36, 4).slice(0, 3);
        results.push({ name: 'a light source pixel (2.0, 1.8, 0.5) shows the exact clipped colour (255, 255, 128), vignette and all untouched', ok: Math.abs(gotSrc[0] - 255) <= 1 && Math.abs(gotSrc[1] - 255) <= 1 && Math.abs(gotSrc[2] - 128) <= 3, samples: [], note: `got ${gotSrc}` });
        results.push({ name: 'the grade asked for an RGBA16F target on a context with EXT_color_buffer_float', ok: hasFloat ? fmtG === 'rgba16f' : fmtG === 'rgba8', samples: [], note: `float ext ${hasFloat}, format ${fmtG}` });
        // the overlay is not graded (drawn after the composite)
        frameAa({ overlay: () => { g2.bindFramebuffer(g2.FRAMEBUFFER, null); g2.viewport(0, 0, PW, PW); g2.enable(g2.SCISSOR_TEST); g2.scissor(56, 56, 8, 8); g2.clearColor(1, 1, 1, 1); g2.clear(g2.COLOR_BUFFER_BIT); g2.disable(g2.SCISSOR_TEST); } });
        const ov = readAa();
        results.push(chk('the overlay drawn after the composite is untouched by the grade (a white corner stays 255)', ov, [['the overlay corner (white)', 60, 60, [255, 255, 255]]]));
        patches = null; removeGrade(); markersOn = true;
      }

      // 7. E1, the bloom stage on a real driver. The reference is a CPU transcription of the OLD three.js pass (UnrealBloomPass.js and LuminosityHighPassShader.js, three 0.186.1, with the
      //    sky mask and the luminance cap of bloom.ts at 95ea11c5), written here from the source text, not from the new shader: half-resolution high pass, three's merged-bilinear gaussian
      //    per level (sigma = kernel / 3), 3 * strength * sum(weight * level) added to the picture. A hot patch (luma above the 2.1 sky ceiling) over the 0.75 clear, a patch exactly at the
      //    sky ceiling's reach that does NOT write depth (sky: must not bloom), and the same patch with depth (an object: must).
      {
        const bloom = createBloomStage(() => true);
        const removeBloom = chain.register(bloom);
        const L = (v: number[]): number => v[0] * 0.2126 + v[1] * 0.7152 + v[2] * 0.0722;
        const px = (n: number): number => Math.round((n + 1) * PW / 2);
        type Patch = { x0: number; y0: number; x1: number; y1: number; rgb: number[]; noDepth?: boolean };
        const reference = (ps: Patch[]): Float64Array => {
          // the scene: the 0.75 clear at depth 1, each patch over its pixels (depth 0.5 when it writes depth, else the clear's 1)
          const img = new Float64Array(PW * PW * 3).fill(0.75), dep = new Float64Array(PW * PW).fill(1);
          for (const p of ps) for (let y = px(p.y0); y < px(p.y1); y++) for (let x = px(p.x0); x < px(p.x1); x++) { for (let c = 0; c < 3; c++) img[(y * PW + x) * 3 + c] = p.rgb[c]; if (p.noDepth !== true) dep[y * PW + x] = 0.5; }
          const samp = (src: Float64Array, w: number, h: number, u: number, v: number, c: number): number => {
            const fx = u * w - 0.5, fy = v * h - 0.5, x0 = Math.floor(fx), y0 = Math.floor(fy), tx = fx - x0, ty = fy - y0;
            const at = (x: number, y: number): number => src[(Math.min(h - 1, Math.max(0, y)) * w + Math.min(w - 1, Math.max(0, x))) * 3 + c];
            return (at(x0, y0) * (1 - tx) + at(x0 + 1, y0) * tx) * (1 - ty) + (at(x0, y0 + 1) * (1 - tx) + at(x0 + 1, y0 + 1) * tx) * ty;
          };
          const sm = (e0: number, e1: number, x: number): number => { const t = Math.min(1, Math.max(0, (x - e0) / (e1 - e0))); return t * t * (3 - 2 * t); };
          // 1. high pass at half resolution (three: bilinear read at the half-res pixel centre = the 2x2 average; mask, cap, then smoothstep(0.92, 0.93, luminance))
          const hw = PW / 2;
          const bright = new Float64Array(hw * hw * 3);
          for (let y = 0; y < hw; y++) for (let x = 0; x < hw; x++) {
            const t = [0, 1, 2].map((c) => (img[((2 * y) * PW + 2 * x) * 3 + c] + img[((2 * y) * PW + 2 * x + 1) * 3 + c] + img[((2 * y + 1) * PW + 2 * x) * 3 + c] + img[((2 * y + 1) * PW + 2 * x + 1) * 3 + c]) / 4);
            const d = dep[(2 * y + 1) * PW + 2 * x + 1];
            const t2 = (!(L(t) > 2.1) && d >= 1) ? [0, 0, 0] : t;
            const k = Math.min(1, 1.3 / Math.max(L(t2), 0.0001));
            const t3 = t2.map((v) => v * k);
            const a = sm(0.92, 0.93, L(t3));
            for (let c = 0; c < 3; c++) bright[(y * hw + x) * 3 + c] = t3[c] * a;
          }
          // 2. three's separable blur per level: kernel sizes 6, 10, 14; taps merged pairwise into bilinear fetches
          const levels: Array<{ w: number; v: Float64Array }> = [];
          let src: Float64Array = bright, sw = hw, lw = hw;
          for (const kernel of [6, 10, 14]) {
            const sigma = kernel / 3, coef: number[] = [];
            for (let i = 0; i < kernel; i++) coef.push(0.39894 * Math.exp(-0.5 * i * i / (sigma * sigma)) / sigma);
            const offs: number[] = [], wts: number[] = [];
            for (let i = 1; i < kernel; i += 2) { const wa = coef[i], wb = i + 1 < kernel ? coef[i + 1] : 0; offs.push((i * wa + (i + 1) * wb) / (wa + wb)); wts.push(wa + wb); }
            const pass = (input: Float64Array, iw: number, dx: number, dy: number): Float64Array => {
              const out = new Float64Array(lw * lw * 3);
              for (let y = 0; y < lw; y++) for (let x = 0; x < lw; x++) for (let c = 0; c < 3; c++) {
                const u = (x + 0.5) / lw, v = (y + 0.5) / lw;
                let sum = samp(input, iw, iw, u, v, c) * coef[0];
                for (let i = 0; i < offs.length; i++) { const o = offs[i] / lw; sum += (samp(input, iw, iw, u + dx * o, v + dy * o, c) + samp(input, iw, iw, u - dx * o, v - dy * o, c)) * wts[i]; }
                out[(y * lw + x) * 3 + c] = sum;
              }
              return out;
            };
            const hz = pass(src, sw, 1, 0), vt = pass(hz, lw, 0, 1);
            levels.push({ w: lw, v: vt });
            src = vt; sw = lw; lw = Math.round(lw / 2);
          }
          // 3. the composite: scene + 3 * strength * sum(weight * level), levels upsampled bilinearly
          const wgt = [0.76, 0.68, 0.6];
          const out = new Float64Array(PW * PW * 3);
          for (let y = 0; y < PW; y++) for (let x = 0; x < PW; x++) for (let c = 0; c < 3; c++) {
            let b = 0;
            for (let i = 0; i < 3; i++) b += wgt[i] * samp(levels[i].v, levels[i].w, levels[i].w, (x + 0.5) / PW, (y + 0.5) / PW, c);
            out[(y * PW + x) * 3 + c] = img[(y * PW + x) * 3 + c] + 3 * 0.22 * b;
          }
          return out;
        };
        const refAt = (r: Float64Array, x: number, y: number): Rgb => [0, 1, 2].map((c) => Math.round(Math.min(1, Math.max(0, r[(y * PW + x) * 3 + c])) * 255)) as Rgb;
        const flame: Patch = { x0: -0.25, y0: -0.25, x1: 0.0, y1: 0.0, rgb: [4.0, 3.0, 2.0] }; // pixels 24..31 x 24..31, luma 3.14: above the sky ceiling, so it is no sky even at depth 1
        const probes: Array<[string, number, number]> = [['inside the flame', 28, 28], ['1 px outside', 23, 28], ['4 px outside', 20, 28], ['10 px outside', 14, 28], ['diagonal 10 px', 18, 18], ['the far corner', 60, 60]];
        const run = (ps: Patch[], what: string, extra: Array<[string, number, number]> = []): { got: Uint8Array; ref: Float64Array; layout: Array<[string, number, number, Rgb]> } => {
          patches = ps.map((p) => ({ ...p })); markersOn = false;
          frameAa(); const got = readAa(); e2(`${what} frame`);
          const ref = reference(ps);
          return { got, ref, layout: [...probes, ...extra].map(([n, x, y]) => [n, x, y, refAt(ref, x, y)] as [string, number, number, Rgb]) };
        };
        const a = run([flame], 'bloom');
        results.push(chk('the bloom stage matches the old UnrealBloomPass on a real driver: a hot patch (4, 3, 2) over the 0.75 clear (CPU reference from three 0.186.1)', a.got, a.layout));
        const plain = refAt(new Float64Array(PW * PW * 3).fill(0.75), 0, 0);
        const halo = pxAa(a.got, 20, 28).slice(0, 3);
        results.push({ name: 'control: the halo 4 px from the flame is brighter than the plain clear (a stage that did nothing would pass the flame-core probe alone)', ok: halo[0] > plain[0] + 8, samples: [], note: `halo ${halo} vs clear ${plain}` });
        results.push({ name: 'the bloom asked for an RGBA16F target on a context with EXT_color_buffer_float, and made one mip set (bright + 3 x 2 levels)', ok: (hasFloat ? chain.info().format === 'rgba16f' : chain.info().format === 'rgba8') && bloom.info().textures === 7, samples: [], note: JSON.stringify(bloom.info()) });
        // the sky mask: the same patch at luma 1.5 (under the 2.1 ceiling) with no depth write is sky and feeds nothing, with depth it is an object and blooms
        const sky: Patch = { x0: -0.25, y0: -0.25, x1: 0.0, y1: 0.0, rgb: [1.5, 1.5, 1.5], noDepth: true };
        const skyRun = run([sky], 'bloom sky');
        results.push(chk('sky mask: a luma 1.5 patch at the cleared depth feeds the halo nothing (the picture is the plain scene plus the patch)', skyRun.got, skyRun.layout));
        const obj = run([{ ...sky, noDepth: false }], 'bloom object');
        results.push(chk('control: the same patch WITH depth is an object and blooms (CPU reference)', obj.got, obj.layout));
        const skyHalo = pxAa(skyRun.got, 20, 28)[0], objHalo = pxAa(obj.got, 20, 28)[0];
        results.push({ name: 'control: the sky patch and the object patch differ at the halo probe by more than the tolerance (the mask is what keeps the sky dark)', ok: objHalo - skyHalo > 8, samples: [], note: `sky ${skyHalo}, object ${objHalo}` });
        // 8. the bloom AND the grade in one chain on a real driver (the `needsScene` path: the grade's second program reads the scene on unit 1 while a different texture is the framebuffer
        //    attachment, and the chain keeps the scene out of the ping-pong pair). A 16 x 16 px hot patch (4, 3, 2) over the 0.75 clear. The expected picture is the CPU grade of the CPU bloomed
        //    colour with the light-source restore reading the pre-bloom scene. Run twice: without the markers' depth (two stages, the grade draws straight onto the canvas, no third target) and with it
        //    (the grade writes a texture, the third target exists).
        {
          const grade2 = createGradeStage(() => true);
          const removeGrade2 = chain.register(grade2);
          const big: Patch = { x0: -0.5, y0: -0.5, x1: 0.0, y1: 0.0, rgb: [4.0, 3.0, 2.0] }; // pixels 16..31 x 16..31
          // a dim hot patch just under the restore threshold (max channel 1.25 < 1.32, so the scene's restore weight is 0) whose bloomed colour is far above it: the pixel where a restore that read the
          // BLOOMED picture instead of the scene would go white and this chain must not
          const dimRgb = [1.25, 1.15, 1.0];
          const dim: Patch = { x0: 0.25, y0: -0.5, x1: 0.75, y1: 0.0, rgb: dimRgb }; // pixels 40..55 x 16..31
          const sceneAt = (x: number, y: number): number[] => (x >= 16 && x < 32 && y >= 16 && y < 32 ? [4.0, 3.0, 2.0] : x >= 40 && x < 56 && y >= 16 && y < 32 ? dimRgb : [0.75, 0.75, 0.75]);
          const probes8: Array<[string, number, number]> = [['inside the flame', 24, 24], ['1 px outside', 15, 24], ['3 px outside', 13, 24], ['8 px outside', 8, 24], ['inside the dim patch', 48, 24], ['a corner clear of the markers', 6, 50]];
          const sat = (v: number[]): number[] => (hasFloat ? v : v.map((q) => Math.min(1, q))); // an RGBA8 scene target clamps the bloomed colour before the grade sees it
          const wsrcOf = (v: number[]): number => { const t = Math.min(1, Math.max(0, (Math.max(...v) - 1.32) / (1.6 - 1.32))); return t * t * (3 - 2 * t); };
          for (const withMarkers of [false, true]) {
            const tag = withMarkers ? 'with the markers\' depth (the grade writes a texture, third target)' : 'without markers (the grade draws onto the canvas, no third target)';
            patches = [{ ...big }, { ...dim }]; markersOn = withMarkers;
            frameAa(); const both = readAa(); e2(`bloom + grade frame ${tag}`);
            const ref = reference([big, dim]);
            const bloomed = (x: number, y: number): number[] => [0, 1, 2].map((c) => ref[(y * PW + x) * 3 + c]);
            const expectAt = (x: number, y: number): Rgb => old(sat(bloomed(x, y)), x, y, sceneAt(x, y)).map((v) => Math.round(v)) as Rgb;
            const layout8: Array<[string, number, number, Rgb]> = probes8.map(([n, x, y]) => [n, x, y, expectAt(x, y)]);
            results.push(chk(`bloom + grade on a real driver, ${tag}: the graded picture matches the CPU grade of the CPU bloom with the restore reading the pre-bloom scene`, both, layout8));
            const info8 = chain.info();
            results.push({ name: `bloom + grade ${tag}: the chain runs bloom then grade FUSED (the grade adds the levels, the bloom draws no composite) and keeps no third target either way`, ok: info8.stages.join(',') === 'bloom,grade' && info8.fused === true && info8.sceneKept === false, samples: [], note: JSON.stringify({ stages: info8.stages, fused: info8.fused, sceneKept: info8.sceneKept }) });
            // the flame core is the bloom-off grade (the restore reads the SCENE, not the bloomed picture)
            const core = pxAa(both, 24, 24).slice(0, 3), coreOff = old([4.0, 3.0, 2.0], 24, 24).map((v) => Math.round(v));
            results.push({ name: `bloom + grade ${tag}: the flame core equals the bloom-off grade of the same scene`, ok: core.every((v, i) => Math.abs(v - coreOff[i]) <= 2), samples: [], note: `core ${core} vs bloom-off ${coreOff}` });
            // controls that make the check above able to fail: the 1 px probe sits in a halo bright enough that a restore reading the BLOOMED picture would saturate (wSrc), and it
            // really differs from the bloom-off grade of the plain clear
            const offNear = old([0.75, 0.75, 0.75], 15, 24).map((v) => Math.round(v));
            const gotNear = pxAa(both, 15, 24).slice(0, 3);
            const dimB = bloomed(48, 24), dimGot = pxAa(both, 48, 24).slice(0, 3);
            const dimWrong = old(sat(dimB), 48, 24, sat(dimB)).map((v) => Math.round(v)); // what a restore reading the bloomed picture would show there
            results.push({ name: `control (${tag}): inside the dim patch the scene's restore weight is 0 and the bloomed colour's is >= 0.5, and the picture there is NOT what a restore reading the bloomed picture would show`, ok: wsrcOf(dimRgb) === 0 && wsrcOf(sat(dimB)) >= 0.5 && Math.max(...dimGot.map((v, i) => Math.abs(v - dimWrong[i]))) > 8, samples: [], note: `bloomed ${dimB.map((v) => v.toFixed(2))}, wSrc ${wsrcOf(sat(dimB)).toFixed(2)}, got ${dimGot}, wrong-restore ${dimWrong}` });
            results.push({ name: `control (${tag}): the halo pixel differs from the bloom-off grade of the plain clear by more than the tolerance`, ok: Math.max(...gotNear.map((v, i) => Math.abs(v - offNear[i]))) > 8, samples: [], note: `got ${gotNear} vs bloom-off ${offNear}` });
          }
          removeGrade2(); grade2.release?.();
        }
        patches = null; removeBloom(); markersOn = true;
        bloom.release?.();
      }
      // 5. back to nothing enabled: the frame is the canvas frame again, byte for byte
      frameAa(); const again = readAa();
      results.push({ name: 'with no stage enabled the frame is the canvas frame again, byte for byte', ok: diffPx(direct, again).count === 0, samples: [] });
    } finally { skyFog.on = false; e2('post chain'); }
    results.push({ name: `[${aa ? 'MSAA canvas' : 'single-sample canvas'}] the post chain made no GL error and logged nothing`, ok: errors.length === 0 && postLogs.length === 0, samples: [], note: postLogs.join('; ') });
    chain.dispose();
  };
  runPostChain(true);
  runPostChain(false);

  result.results = results;
  result.errors = errors;
  result.glError = gl.getError();
  result.allOk = results.every((r) => r.ok) && errors.length === 0 && result.glError === 0 && core.health.ok;
} catch (e) {
  result.error = e instanceof Error ? `${e.message}\n${e.stack ?? ''}` : String(e);
}
document.getElementById('glsl-check-result')!.textContent = JSON.stringify(result);
