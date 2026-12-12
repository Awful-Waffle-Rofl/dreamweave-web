/**
 * Browser half of tools/acgl2-world-smoke.ts: loads landblock 0xA9B4 (Holtburg) into the real @ac/acgl2 world on a real WebGL2
 * context (SwiftShader in headless Chrome), draws two frames and reports GL errors, stats, pixel coverage and a PNG of the canvas.
 * The dat files it needs are embedded (recorded by the Node half, so the page needs no dat access): `window.__WORLD_DATA`
 * = { index: [[fileId, offset, length], ...], b64: <all file bytes, base64> }.
 */
import {
  Acgl2, type FrameInput,
} from '../../packages/acgl2/src/index.js';
import { RegionDesc } from '../../packages/dat-parser/src/file-types/RegionDesc.js';
import { DatReader } from '../../packages/dat-parser/src/DatReader.js';

interface WorldData { index: Array<[number, number, number]>; b64: string; blocks: number[]; objectBlocks: number[]; center: [number, number]; eyeGround: number; targetGround: number; centerGround: number }
declare global { interface Window { __WORLD_DATA: WorldData } }

const W = 640;
const H = 360;

function decode(d: WorldData): Map<number, ArrayBuffer> {
  const bin = atob(d.b64);
  const u8 = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) u8[i] = bin.charCodeAt(i);
  const files = new Map<number, ArrayBuffer>();
  for (const [id, off, len] of d.index) files.set(id, u8.buffer.slice(off, off + len) as ArrayBuffer);
  return files;
}

/** Perspective (GL clip, depth -1..1), column-major. */
function perspective(fovY: number, aspect: number, near: number, far: number): Float32Array {
  const f = 1 / Math.tan(fovY / 2);
  return new Float32Array([f / aspect, 0, 0, 0, 0, f, 0, 0, 0, 0, (far + near) / (near - far), -1, 0, 0, (2 * far * near) / (near - far), 0]);
}

/** World -> view for an eye looking at `target`, composed with the host's AC mirror (world x negated) so east is on the right. */
function viewMatrix(eyeW: number[], targetW: number[]): Float64Array {
  // V' = V * diag(-1, 1, 1, 1) with V built for the mirrored eye and target (world x negated).
  const eye = [-eyeW[0], eyeW[1], eyeW[2]], target = [-targetW[0], targetW[1], targetW[2]];
  let fx = target[0] - eye[0], fy = target[1] - eye[1], fz = target[2] - eye[2];
  const fl = Math.hypot(fx, fy, fz); fx /= fl; fy /= fl; fz /= fl;
  // right = f x up(0,1,0)
  let rx = fy * 0 - fz * 1, ry = fz * 0 - fx * 0, rz = fx * 1 - fy * 0;
  const rl = Math.hypot(rx, ry, rz); rx /= rl; ry /= rl; rz /= rl;
  const ux = ry * fz - rz * fy, uy = rz * fx - rx * fz, uz = rx * fy - ry * fx;
  const v = new Float64Array([
    rx, ux, -fx, 0,
    ry, uy, -fy, 0,
    rz, uz, -fz, 0,
    -(rx * eye[0] + ry * eye[1] + rz * eye[2]), -(ux * eye[0] + uy * eye[1] + uz * eye[2]), fx * eye[0] + fy * eye[1] + fz * eye[2], 1,
  ]);
  // negate the world-x column.
  v[0] = -v[0]; v[1] = -v[1]; v[2] = -v[2];
  return v;
}

function main(): unknown {
  const out: Record<string, unknown> = {};
  const errors: string[] = [];
  const canvas = document.createElement('canvas');
  canvas.width = W; canvas.height = H;
  const gl = canvas.getContext('webgl2', { antialias: false, depth: true, stencil: true, preserveDrawingBuffer: true }) as WebGL2RenderingContext | null;
  if (!gl) return { error: 'no webgl2' };
  const err = (label: string): void => { const e = gl.getError(); if (e !== 0) errors.push(`${label}: 0x${e.toString(16)}`); };
  const data = window.__WORLD_DATA;
  const files = decode(data);
  const src = { getFileData: (id: number): ArrayBuffer | null => files.get(id) ?? null, hasFile: (id: number): boolean => files.has(id) };
  const region = new RegionDesc(new DatReader(files.get(0x13000000)!));
  const a = new Acgl2({ gl });
  err('construct');
  out.health = a.health;
  const fail = a.finishPrograms();
  if (fail) return { error: `link failure: ${fail}` };
  const t0 = performance.now();
  a.attachDats({ cell: src, portal: src, region });
  err('attachDats');
  for (const id of data.blocks) a.loadBlock(id, data.objectBlocks.includes(id));
  out.loadMs = Math.round(performance.now() - t0);
  const w = a.world!;
  out.world = { blocks: data.blocks.length, liveParts: w.liveParts, nodes: w.nodeCount, meshes: a.lib!.meshes.length, chains: a.lib!.chains.length, batches: a.lib!.batches.n };

  const [cx, cz] = data.center;
  const target0 = { framebuffer: null, width: W, height: H };
  const clear = [Math.round(0.53 * 255), Math.round(0.8 * 255), Math.round(0.92 * 255)];
  const pose = (label: string, eye: number[], target: number[]): { label: string; frames: unknown[]; coverage: { drawn: number; lowerHalf: number }; png: string } => {
    const frame: FrameInput = {
      view: viewMatrix(eye, target), proj: perspective(Math.PI / 3, W / H, 0.5, 2500), cameraPos: new Float64Array(eye),
      env: {
        sunDir: new Float32Array([0.35, 0.82, 0.45]), sunColor: new Float32Array([1, 0.97, 0.9]), ambient: new Float32Array([0.35, 0.35, 0.4]), objectAmbientScale: 1,
        fog: { color: new Float32Array([0.53, 0.8, 0.92]), near: 300, far: 1800 },
      },
      degMul: 0, outputSrgb: true, frameNo: 1,
    };
    const frames: unknown[] = [];
    for (let f = 0; f < 3; f++) {
      gl.bindFramebuffer(gl.FRAMEBUFFER, null);
      gl.viewport(0, 0, W, H);
      gl.clearColor(0.53, 0.8, 0.92, 1);
      gl.depthMask(true);
      gl.clear(gl.COLOR_BUFFER_BIT | gl.DEPTH_BUFFER_BIT | gl.STENCIL_BUFFER_BIT);
      a.invalidateGlState();
      a.beginFrame({ ...frame, frameNo: f + 1 });
      a.drawOpaque(target0);
      err(`${label} drawOpaque ${f}`);
      a.drawAlpha(target0);
      err(`${label} drawAlpha ${f}`);
      const s = a.stats;
      frames.push({ ...s, callsPerDraw: s.draws ? +(s.glCalls / s.draws).toFixed(3) : 0, opaqueRecords: w.opaqueCount, alphaRecords: w.alphaCount, blocksDrawn: w.stats.blocksDrawn, cellsWalked: w.stats.cellsWalked });
    }
    // Pixel coverage of the last frame: share of pixels that are not the clear colour, overall and in the lower half (ground).
    const buf = new Uint8Array(W * H * 4);
    gl.readPixels(0, 0, W, H, gl.RGBA, gl.UNSIGNED_BYTE, buf);
    let drawn = 0, lower = 0, lowerTotal = 0;
    for (let y = 0; y < H; y++) {
      for (let x = 0; x < W; x++) {
        const i = (y * W + x) * 4;
        const isClear = Math.abs(buf[i] - clear[0]) < 3 && Math.abs(buf[i + 1] - clear[1]) < 3 && Math.abs(buf[i + 2] - clear[2]) < 3;
        if (!isClear) drawn++;
        if (y < H / 2) { lowerTotal++; if (!isClear) lower++; }
      }
    }
    err(`${label} readPixels`);
    return { label, frames, coverage: { drawn: +(drawn / (W * H)).toFixed(3), lowerHalf: +(lower / lowerTotal).toFixed(3) }, png: canvas.toDataURL('image/png') };
  };
  const ground = pose('ground', [cx - 10, data.eyeGround + 6, cz - 70], [cx, data.targetGround + 3, cz + 40]);
  const over = pose('overview', [cx - 30, data.centerGround + 90, cz - 150], [cx, data.centerGround, cz + 20]);
  out.frames = ground.frames;
  out.coverage = ground.coverage;
  out.png = ground.png;
  out.overview = { frames: over.frames, coverage: over.coverage, png: over.png };
  out.renderer = (() => { const e = gl.getExtension('WEBGL_debug_renderer_info'); return e ? String(gl.getParameter(e.UNMASKED_RENDERER_WEBGL)) : 'unknown'; })();
  out.errors = errors;
  out.glError = errors.length;
  out.allOk = errors.length === 0 && a.health.ok && w.opaqueCount > 0 && (out.coverage as { lowerHalf: number }).lowerHalf > 0.5
    && over.coverage.drawn > 0.5 && (over.frames[2] as { callsPerDraw: number }).callsPerDraw <= 2.5;
  return out;
}

let result: unknown;
try { result = main(); } catch (e) { result = { error: e instanceof Error ? `${e.message}\n${e.stack ?? ''}` : String(e) }; }
document.getElementById('glsl-check-result')!.textContent = JSON.stringify(result);
