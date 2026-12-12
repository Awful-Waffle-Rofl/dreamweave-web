/**
 * Browser half of tools/acgl2-gl-smoke.ts: runs the real @ac/acgl2 core on a real WebGL2 context (SwiftShader in headless
 * Chrome) and reports pixels. Bundled to one IIFE by esbuild; writes JSON into <pre id="glsl-check-result">.
 *
 * It exists because the vitest suite drives a FAKE context: this is the check that the self-check, the UBO and data-texture
 * reads, the texture array, the arena and the three draw modes do what the fake says they do.
 */
import { Acgl2, runSelfCheck, type ExecPipeline, type SurfaceRecord } from '../../packages/acgl2/src/index.js';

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

function near(a: number[], b: number[]): boolean { return a.every((v, i) => Math.abs(v - b[i]) <= TOL); }

function main(): unknown {
  const canvas = document.createElement('canvas');
  canvas.width = W; canvas.height = H;
  const gl = canvas.getContext('webgl2', { antialias: false, depth: true, preserveDrawingBuffer: true }) as WebGL2RenderingContext | null;
  if (!gl) return { error: 'no WebGL2 context' };
  const out: Record<string, unknown> = { renderer: String(gl.getParameter(gl.RENDERER)) };
  const errors: string[] = [];
  const err = (label: string): void => { const e = gl.getError(); if (e !== 0) errors.push(`${label}: 0x${e.toString(16)}`); };
  out.errors = errors;
  out.rawSelfCheck = runSelfCheck(gl);
  err('raw self-check');
  const a = new Acgl2({ gl });
  err('construct');
  out.health = a.health;
  out.multiDraw = a.caps.multiDraw != null;
  out.parallelCompile = a.caps.parallelShaderCompile;
  out.limits = { tex: a.caps.maxTextureSize, layers: a.caps.maxArrayTextureLayers, ubo: a.caps.maxUniformBlockSize };
  if (!a.health.ok) return out;
  const fail = a.finishPrograms();
  if (fail) { out.linkFailure = fail; return out; }
  err('finishPrograms');
  const pipes = a.standardPipelines() as readonly ExecPipeline[];

  // ---- content: one small triangle mesh, three solid textures, three surfaces
  const tex = (r: number, g: number, b: number, al: number): Uint8Array => { const u = new Uint8Array(4 * 4 * 4); for (let i = 0; i < 16; i++) u.set([r, g, b, al], i * 4); return u; };
  const colours: Array<[string, number[]]> = [['red', [200, 40, 40, 255]], ['green', [40, 200, 40, 255]], ['blue', [40, 40, 200, 255]], ['halfAlpha', [200, 200, 40, 128]], ['lowAlpha', [200, 40, 200, 100]]];
  const layers = colours.map(([name, c]) => a.textures!.acquire(name, { width: 4, height: 4 }, tex(c[0], c[1], c[2], c[3]))!);
  const surf = (slot: number, img: number, over: Partial<SurfaceRecord> = {}): void => {
    a.surfaces!.set(slot, { bucket: layers[img].bucket, layer: layers[img].layer, alphaRef: 0, luminosity: 0, translucency: 0, uvScrollU: 0, uvScrollV: 0, flags: 0, ...over });
  };
  surf(0, 0); surf(1, 1); surf(2, 2); surf(3, 3);
  surf(4, 4, { alphaRef: 0.5 }); // lowAlpha with a high ref (alpha 100/255 = 0.39 < 0.5: discarded in clip)
  surf(5, 4, { alphaRef: 0.2 }); // lowAlpha with a low ref: kept in clip
  const mesh = a.arena!.add({
    positions: new Float32Array([-0.2, -0.2, 0.5, 0.2, -0.2, 0.5, 0, 0.2, 0.5]), normals: new Float32Array([0, 0, 1, 0, 0, 1, 0, 0, 1]),
    uvs: new Float32Array([0, 0, 1, 0, 0.5, 1]), indices: new Uint16Array([0, 1, 2]), surfaceIndices: [1],
  }, () => ({ slot: 0, list: 'opaque' }));
  const batch = mesh.batches[0];
  const ORIGIN = 1e7; // block origin far from the world origin: only an f64 subtraction keeps the part where it should be
  const CAM = [ORIGIN, 0, 0];
  const partX = [-0.6, 0, 0.6];
  partX.forEach((x, i) => a.parts!.set(i, translate(ORIGIN + x, 0, 0), [ORIGIN, 0, 0], 0));

  const frame = (over: Record<string, unknown> = {}): void => {
    a.ubos!.update({
      view: ident(), proj: ident(), sunDir: [0, 0, 1], sunColor: [0, 0, 0], ambient: [1, 1, 1], objectAmbientScale: 1, fog: null, outputSrgb: true, time: 0, ...over,
    } as never, [ORIGIN, 0, 0], 1, CAM);
  };
  const draw = (rows: number[][], pipeline: number): Uint8Array => {
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    gl.viewport(0, 0, W, H);
    gl.clearColor(0, 0, 0, 1);
    gl.clearDepth(1);
    gl.depthMask(true);
    gl.clear(gl.COLOR_BUFFER_BIT | gl.DEPTH_BUFFER_BIT);
    a.invalidateGlState(); // raw clear/viewport/depthMask above: be conservative
    a.cache.resetFrame();
    const list = new Int32Array(rows.length * 6);
    rows.forEach((r, i) => list.set([pipeline, r[0], r[1], r[2], batch.firstIndex, batch.count], i * 6));
    err('before drawList');
    a.arena!.upload(a.cache); err('arena.upload');
    a.textures!.flush(); err('textures.flush');
    a.parts!.flush(); err('parts.flush');
    a.surfaces!.flush(); err('surfaces.flush');
    a.drawList(list, rows.length, pipes);
    err(`drawList pipeline ${pipeline} x${rows.length}`);
    const buf = new Uint8Array(W * H * 4);
    gl.readPixels(0, 0, W, H, gl.RGBA, gl.UNSIGNED_BYTE, buf);
    return buf;
  };
  const centre = (i: number): [number, number] => toPix(partX[i], -0.1);
  const results: ScenarioResult[] = [];
  const check = (name: string, buf: Uint8Array, wants: Array<{ part: number; want: number[] }>, note?: string): void => {
    const samples: Sample[] = wants.map(({ part, want }) => {
      const [x, y] = centre(part);
      const got = px(buf, x, y);
      return { name: `part${part}`, x, y, got, want, ok: near(got, want) };
    });
    results.push({ name, samples, ok: samples.every((s) => s.ok), note });
  };
  const mul = (c: number[], l: number): number[] => c.slice(0, 3).map((v) => Math.round(v * l));
  const R = colours[0][1], G = colours[1][1], B = colours[2][1];

  // 1. opaque, full ambient, three parts with three surfaces: addressing of parts, surface records, layers
  frame();
  const rows3 = [[layers[0].bucket, 0, 0], [layers[0].bucket, 1, 1], [layers[0].bucket, 2, 2]];
  const plain = draw(rows3, 0);
  check('opaque: part x surface x layer', plain, [{ part: 0, want: R.slice(0, 3) }, { part: 1, want: G.slice(0, 3) }, { part: 2, want: B.slice(0, 3) }]);
  const pxOutside = px(plain, ...toPix(0.9, 0.9));
  results.push({ name: 'opaque: background untouched', samples: [{ name: 'corner', x: 0, y: 0, got: pxOutside, want: [0, 0, 0], ok: near(pxOutside, [0, 0, 0]) }], ok: near(pxOutside, [0, 0, 0]) });

  // 2. lighting: ambient 0.25, no sun -> texel * 0.25 (three's chain: encode(decode(texel * light)))
  frame({ ambient: [0.25, 0.25, 0.25] });
  check('lighting: ambient 0.25', draw(rows3, 0), [{ part: 0, want: mul(R, 0.25) }, { part: 1, want: mul(G, 0.25) }, { part: 2, want: mul(B, 0.25) }]);

  // 3. sun: normal +Z, sun toward +Z, ambient 0, sunColor 0.5 -> light 0.5; sun away -> 0
  frame({ ambient: [0, 0, 0], sunColor: [0.5, 0.5, 0.5], sunDir: [0, 0, 1] });
  check('lighting: sun along the normal', draw(rows3, 0), [{ part: 0, want: mul(R, 0.5) }]);
  frame({ ambient: [0, 0, 0], sunColor: [0.5, 0.5, 0.5], sunDir: [0, 0, -1] });
  check('lighting: sun behind the surface', draw(rows3, 0), [{ part: 0, want: [0, 0, 0] }]);

  // 4. object ambient scale multiplies ambient
  frame({ ambient: [0.2, 0.2, 0.2], objectAmbientScale: 2 });
  check('lighting: objectAmbientScale 2', draw(rows3, 0), [{ part: 0, want: mul(R, 0.4) }]);

  // 5. fog: depth = clip.w = 1; smoothstep(0.5, 1.5, 1.0) = 0.5; mixed after the encode
  frame({ fog: { color: [0, 0, 1], near: 0.5, far: 1.5 } });
  check('fog: smoothstep at mid depth', draw(rows3, 0), [{ part: 0, want: [R[0] / 2, R[1] / 2, (R[2] + 255) / 2].map(Math.round) }]);
  frame({ fog: { color: [0, 0, 1], near: 2, far: 3 } });
  check('fog: nearer than near is unfogged', draw(rows3, 0), [{ part: 0, want: R.slice(0, 3) }]);

  // 6. output not sRGB: out = acSRGBToLinear(texel) (the renderer's linear target)
  frame({ outputSrgb: false });
  const lin = (c: number): number => { const s = c / 255; return Math.round((s <= 0.04045 ? s / 12.92 : Math.pow((s + 0.055) / 1.055, 2.4)) * 255); };
  check('output: linear target', draw(rows3, 0), [{ part: 0, want: R.slice(0, 3).map(lin) }]);

  // 7. clip pass: alpha test against the record's reference, uniform-driven
  frame();
  check('clip: alpha 100/255 < ref 0.5 is discarded', draw([[layers[4].bucket, 0, 4]], 1), [{ part: 0, want: [0, 0, 0] }]);
  check('clip: alpha 100/255 >= ref 0.2 is kept (ONE / INV_SRC_ALPHA)', draw([[layers[4].bucket, 0, 5]], 1), [{ part: 0, want: colours[4][1].slice(0, 3) }]);

  // 8. alpha pass: SRC_ALPHA / INV_SRC_ALPHA over black
  check('alpha: blends by texel alpha', draw([[layers[3].bucket, 0, 3]], 2), [{ part: 0, want: colours[3][1].slice(0, 3).map((v) => Math.round(v * 128 / 255)) }]);

  // 9. the opt-in modes must not change a pixel
  const modes: Record<string, { coalesce: boolean; multidraw: boolean }> = { plain: { coalesce: false, multidraw: false }, coalesce: { coalesce: true, multidraw: false }, multidraw: { coalesce: false, multidraw: true } };
  const sameSurface = [[layers[0].bucket, 0, 0], [layers[0].bucket, 1, 0], [layers[0].bucket, 2, 0]];
  const frames: Record<string, Uint8Array> = {};
  const sums: Record<string, unknown> = {};
  frame();
  for (const [name, o] of Object.entries(modes)) {
    a.executor.options = { ...o };
    frames[name] = draw(sameSurface, 0);
    sums[name] = { draws: a.stats.draws, glCalls: a.stats.glCalls };
    check(`mode ${name}: three parts, one surface`, frames[name], [{ part: 0, want: R.slice(0, 3) }, { part: 1, want: R.slice(0, 3) }, { part: 2, want: R.slice(0, 3) }]);
  }
  const eq = (x: Uint8Array, y: Uint8Array): boolean => x.length === y.length && x.every((v, i) => v === y[i]);
  results.push({ name: 'modes: coalesce frame is byte-identical to plain', samples: [], ok: eq(frames.plain, frames.coalesce) });
  results.push({ name: 'modes: multidraw frame is byte-identical to plain', samples: [], ok: eq(frames.plain, frames.multidraw), note: a.caps.multiDraw ? 'extension present' : 'extension absent: ran the fallback loop' });
  out.modeStats = sums;
  err('end');
  out.glError = errors.length;
  out.results = results;
  out.allOk = results.every((r) => r.ok) && errors.length === 0 && a.health.ok;
  a.dispose();
  return out;
}

let result: unknown;
try { result = main(); } catch (e) { result = { error: e instanceof Error ? `${e.message}\n${e.stack ?? ''}` : String(e) }; }
document.getElementById('glsl-check-result')!.textContent = JSON.stringify(result);
