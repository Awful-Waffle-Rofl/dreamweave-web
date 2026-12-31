import { Acgl2, FAR_DEFAULTS, type FrameInput } from '../../packages/acgl2/src/index.js';
import { RegionDesc } from '../../packages/dat-parser/src/file-types/RegionDesc.js';
import { DatReader } from '../../packages/dat-parser/src/DatReader.js';
import { CellLandblock } from '../../packages/dat-parser/src/file-types/CellLandblock.js';
import { makeTerrainSampler } from '../../packages/world-geom/src/index.js';

const cache = new Map<string, ArrayBuffer | null>();
function file(db: string, id: number): ArrayBuffer | null {
  const k = db + id; const h = cache.get(k); if (h !== undefined) return h;
  const x = new XMLHttpRequest(); x.open('GET', `/f/${db}/${id >>> 0}`, false); x.overrideMimeType('text/plain; charset=x-user-defined'); x.send();
  let out: ArrayBuffer | null = null;
  if (x.status === 200) { const t = x.responseText, u = new Uint8Array(t.length); for (let i = 0; i < t.length; i++) u[i] = t.charCodeAt(i) & 255; out = u.buffer; }
  cache.set(k, out); return out;
}
function perspective(fovY: number, aspect: number, near: number, far: number): Float32Array {
  const f = 1 / Math.tan(fovY / 2);
  return new Float32Array([f / aspect, 0, 0, 0, 0, f, 0, 0, 0, 0, (far + near) / (near - far), -1, 0, 0, (2 * far * near) / (near - far), 0]);
}
function viewMatrix(eyeW: number[], targetW: number[]): Float64Array {
  const eye = [-eyeW[0], eyeW[1], eyeW[2]], target = [-targetW[0], targetW[1], targetW[2]];
  let fx = target[0] - eye[0], fy = target[1] - eye[1], fz = target[2] - eye[2];
  const fl = Math.hypot(fx, fy, fz); fx /= fl; fy /= fl; fz /= fl;
  let rx = -fz, ry = 0, rz = fx; const rl = Math.hypot(rx, ry, rz); rx /= rl; rz /= rl;
  const ux = ry * fz - rz * fy, uy = rz * fx - rx * fz, uz = rx * fy - ry * fx;
  const v = new Float64Array([rx, ux, -fx, 0, ry, uy, -fy, 0, rz, uz, -fz, 0,
    -(rx * eye[0] + ry * eye[1] + rz * eye[2]), -(ux * eye[0] + uy * eye[1] + uz * eye[2]), fx * eye[0] + fy * eye[1] + fz * eye[2], 1]);
  v[0] = -v[0]; v[1] = -v[1]; v[2] = -v[2]; return v;
}
interface Shot { name: string; ew: number; ns: number; heading: number; pitch?: number; up?: number; fov?: number; w?: number; h?: number; far?: boolean; ring?: number; dd?: number; fog?: [number, number]; fogColor?: number[]; sun?: number[]; sunColor?: number[]; ambient?: number[]; farOpts?: object; zoom?: number; frames?: number }
let core: Acgl2 | null = null, gl: WebGL2RenderingContext, canvas: HTMLCanvasElement, at = '', frameNo = 0;
const region = (): RegionDesc => new RegionDesc(new DatReader(file('portal', 0x13000000)!));
let reg: RegionDesc;
const errors: string[] = [];
(window as unknown as { shot: unknown }).shot = async (s: Shot): Promise<unknown> => {
  const W = s.w ?? 1600, H = s.h ?? 900;
  if (!core) {
    canvas = document.createElement('canvas'); document.body.append(canvas);
    gl = canvas.getContext('webgl2', { antialias: true, stencil: true, depth: true, alpha: false, preserveDrawingBuffer: true })!;
    reg = region();
    core = new Acgl2({ gl }); const bad = core.finishPrograms(); if (bad) return { error: bad };
    const src = (db: string) => ({ getFileData: (id: number) => file(db, id), hasFile: (id: number) => file(db, id) !== null });
    core.attachDats({ cell: src('cell'), portal: src('portal') as never, region: reg });
  }
  const a = core; canvas.width = W; canvas.height = H;
  const x = (s.ew + 102) * 240, z = (s.ns + 102) * 240, bx = Math.floor(x / 192), by = Math.floor(z / 192);
  const dd = s.dd ?? 15, ring = s.ring ?? 1, key = `${bx},${by},${dd},${ring}`;
  const t0 = performance.now();
  if (at !== key) {
    if (at) for (const id of [...a.loader!.blocks.keys()]) a.unloadBlock(id);
    a.setFocus(((bx << 24) | (by << 16) | 0xffff) >>> 0);
    for (let dx = -dd; dx <= dd; dx++) for (let dy = -dd; dy <= dd; dy++) a.loadBlock((((bx + dx) << 24) | ((by + dy) << 16) | 0xffff) >>> 0, Math.max(Math.abs(dx), Math.abs(dy)) <= ring);
    at = key;
  }
  const loadMs = performance.now() - t0;
  const id = ((bx << 24) | (by << 16) | 0xffff) >>> 0;
  const ground = makeTerrainSampler(id, CellLandblock.read(new DatReader(file('cell', id)!)), reg).sample(x - bx * 192, z - by * 192)?.z ?? 0;
  const eye = [x, ground + (s.up ?? 4), z], hd = s.heading * Math.PI / 180, p = (s.pitch ?? 0) * Math.PI / 180;
  const target = [eye[0] + Math.sin(hd) * Math.cos(p), eye[1] + Math.sin(p), eye[2] + Math.cos(hd) * Math.cos(p)];
  const fogC = new Float32Array(s.fogColor ?? [0.66, 0.71, 0.8]), fog = s.fog ?? [200, 6000];
  const f: FrameInput = {
    view: viewMatrix(eye, target), proj: perspective((s.fov ?? 60) * Math.PI / 180, W / H, 0.3, 9000), cameraPos: new Float64Array(eye), anchorChar: new Float64Array(eye), anchorBlock: new Int32Array([bx, by]), anchorPos: new Float64Array(eye),
    env: { sunDir: new Float32Array(s.sun ?? [0.45, 0.68, -0.58]), sunColor: new Float32Array(s.sunColor ?? [0.85, 0.82, 0.74]), ambient: new Float32Array(s.ambient ?? [0.42, 0.43, 0.48]), objectAmbientScale: 1, fog: { color: fogC, near: fog[0], far: fog[1] } },
    degMul: (s as { degMul?: number }).degMul ?? 1, degradeDistance: (s as { degDist?: number }).degDist ?? 100, outputSrgb: true, frameNo: 0, farLodScheme: 'high', farShading: true, anisotropy: 8, fullMipChain: true, landscapeTexScale: 2, foliageA2c: true,
    ...((s as { frame?: object }).frame ?? {}),
    farScenery: s.far === false ? null : { ...FAR_DEFAULTS, budgetMs: 200, ...(s.farOpts ?? {}) },
  } as FrameInput;
  // a made-up sky for the haze tint: one flat colour in every direction (the harness draws no sky, so the real probe never fills)
  const hc = (s as { hazeSky?: number[] }).hazeSky, priv = a as unknown as { hazeProbe: unknown };
  priv.hazeProbe = null;
  if (hc) {
    const tex = gl.createTexture()!; gl.bindTexture(gl.TEXTURE_CUBE_MAP, tex);
    for (let i = 0; i < 6; i++) gl.texImage2D(gl.TEXTURE_CUBE_MAP_POSITIVE_X + i, 0, gl.RGBA8, 1, 1, 0, gl.RGBA, gl.UNSIGNED_BYTE, new Uint8Array([hc[0], hc[1], hc[2], 255]));
    gl.texParameteri(gl.TEXTURE_CUBE_MAP, gl.TEXTURE_MIN_FILTER, gl.NEAREST); a.invalidateGlState();
    priv.hazeProbe = { ready: true, texture: tex, dispose() { /* the page ends */ } };
  }
  const n = s.frames ?? 60; let ms = 0, waited = false;
  for (let i = 0; i < n; i++) {
    gl.bindFramebuffer(gl.FRAMEBUFFER, null); gl.viewport(0, 0, W, H); gl.clearColor(fogC[0], fogC[1], fogC[2], 1); gl.depthMask(true); gl.disable(gl.SCISSOR_TEST); gl.colorMask(true, true, true, true);
    gl.clear(gl.COLOR_BUFFER_BIT | gl.DEPTH_BUFFER_BIT | gl.STENCIL_BUFFER_BIT);
    const gd = (s as { grade?: string }).grade;
    if (gd) { a.post.grade = true; a.post.gradeParams = gd === 'vivid' ? new Float32Array([1, 1.3, 0.5, 1, 0.02, 0.22]) : null; const ok = a.gradeInlineState() === 'ready'; Object.assign(f, { gradeInline: ok, gradeWidth: ok ? W : 0, gradeHeight: ok ? H : 0, gradeParams: a.post.gradeParams }); }
    a.invalidateGlState(); f.frameNo = ++frameNo; const t1 = performance.now(); a.beginFrame(f);
    const st = a.farStats, last = i === n - 1 || (s.far === false ? i >= ((s as { minFrames?: number }).minFrames ?? 3) : i > 4 && st !== null && st.waiting === 0 && st.bakes === st.models);
    if (last) { a.drawOpaque({ framebuffer: null, width: W, height: H }); a.drawAlpha({ framebuffer: null, width: W, height: H }); ms = performance.now() - t1; }
    for (let e = gl.getError(); e; e = gl.getError()) if (errors.length < 10) errors.push(`frame ${i}: 0x${e.toString(16)}`);
    if (last && !waited && s.far !== false) { waited = true; await new Promise((r) => setTimeout(r, 1300)); if (i === n - 1) i--; continue; }
    if (last) break;
    await new Promise((r) => setTimeout(r, 0));
  }
  return { png: canvas.toDataURL('image/png'), loadMs, drawMs: ms, far: a.farStats && { ...a.farStats }, failure: a.farFailure, grade: a.gradeInlineState(), graded: f.gradeInline, stats: a.stats, errors, samples: gl.getParameter(gl.SAMPLES), atlas: (s as { atlas?: boolean }).atlas ? atlas(a) : undefined };
};
function atlas(a: Acgl2): unknown {
  const far = (a as unknown as { far: { colorTex: WebGLTexture; normalTex: WebGLTexture; modelN: number } }).far;
  const fb = gl.createFramebuffer(); gl.bindFramebuffer(gl.READ_FRAMEBUFFER, fb); const out: string[] = [];
  for (const t of [far.colorTex, far.normalTex]) {
    const N = Math.min(16, far.modelN), c = document.createElement('canvas'); c.width = 512; c.height = 128 * N; const g = c.getContext('2d')!;
    for (let k = 0; k < N; k++) { gl.framebufferTextureLayer(gl.READ_FRAMEBUFFER, gl.COLOR_ATTACHMENT0, t, 0, k); const im = g.createImageData(512, 128), b = new Uint8Array(512 * 128 * 4); gl.readPixels(0, 0, 512, 128, gl.RGBA, gl.UNSIGNED_BYTE, b); for (let y = 0; y < 128; y++) im.data.set(b.subarray((127 - y) * 2048, (128 - y) * 2048), y * 2048); g.putImageData(im, 0, k * 128); }
    out.push(c.toDataURL('image/png'));
  }
  gl.bindFramebuffer(gl.READ_FRAMEBUFFER, null); gl.deleteFramebuffer(fb); a.invalidateGlState(); return out;
}
(window as unknown as { ready: boolean }).ready = true;
