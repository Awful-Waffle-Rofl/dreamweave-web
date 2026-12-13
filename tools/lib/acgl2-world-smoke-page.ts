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
import { CellLandblock } from '../../packages/dat-parser/src/file-types/CellLandblock.js';
import { TextureDecoder, cellAlphaUVs, makeTerrainSampler, farLodBlock, type RgbaImage } from '../../packages/world-geom/src/index.js';
import { planBlockLayers } from '../../packages/acgl2/src/world/Terrain.js';

interface WorldData { mode?: 'eor' | '1999'; index: Array<[number, number, number]>; b64: string; blocks: number[]; objectBlocks: number[]; animBlocks: number[]; center: [number, number]; eyeGround: number; targetGround: number; centerGround: number }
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

/**
 * Terrain pixel check: block 0xA9B4 drawn straight down by acgl2 (no objects, light 1, no fog, display-encoded output, so the land
 * shader's colour is the composited texel itself), compared per CELL with a CPU oracle that composites the same cell from the planner's
 * layers (`planBlockLayers`, the code the three.js path shares) and the decoded dat images: base terrain, blend overlays with their
 * alpha maps rotated by `cellAlphaUVs`, then the road. The comparison window is the inner 60% of each cell, the mean RGB of the rendered
 * pixels vs the mean of the oracle's samples (mip filtering changes texels, not the mean). A wrong layer, alpha-map rotation, packing
 * or cell index changes a cell's mean; so does culling or winding (nothing is drawn). Returns the per-cell numbers and a PNG
 * (left: acgl2 crop of the block, middle: oracle cell means, right: |acgl2 cell mean - oracle cell mean| x16).
 */
function terrainPixelCheck(a: Acgl2, canvas: HTMLCanvasElement, gl: WebGL2RenderingContext, files: Map<number, ArrayBuffer>, region: RegionDesc, blockId: number, objectBlocks: number[]): Record<string, unknown> {
  const SIZE = 1024;
  const texMerge = region.terrainInfo.landSurfaces.texMerge!;
  const lb = CellLandblock.read(new DatReader(files.get(blockId)!));
  const src = { landblockId: blockId, heights: lb.heights, terrain: lb.terrain, landHeightTable: region.landDefs.landHeightTable };
  const plan = planBlockLayers(src, farLodBlock('retail', 0, 0), texMerge);
  const sampler = makeTerrainSampler(blockId, lb, region);
  const portal = { getFileData: (id: number): ArrayBuffer | null => files.get(id) ?? null, hasFile: (id: number): boolean => files.has(id) };
  const decoder = new TextureDecoder(portal as never, 4096, null);
  const imgs = new Map<number, RgbaImage | null>();
  const img = (id: number): RgbaImage | null => { if (!imgs.has(id)) { let r: RgbaImage | null = null; try { r = decoder.getRGBA(id); } catch { r = null; } imgs.set(id, r); } return imgs.get(id)!; };
  const texel = (im: RgbaImage, u: number, v: number, out: number[]): void => {
    // bilinear, repeat
    const fx = u * im.width - 0.5, fy = v * im.height - 0.5;
    const x0 = Math.floor(fx), y0 = Math.floor(fy), tx = fx - x0, ty = fy - y0;
    for (let c = 0; c < 4; c++) {
      const g = (x: number, y: number): number => im.data[(((y % im.height) + im.height) % im.height * im.width + (((x % im.width) + im.width) % im.width)) * 4 + c];
      out[c] = (g(x0, y0) * (1 - tx) + g(x0 + 1, y0) * tx) * (1 - ty) + (g(x0, y0 + 1) * (1 - tx) + g(x0 + 1, y0 + 1) * tx) * ty;
    }
  };
  const t = [0, 0, 0, 0], al = [0, 0, 0, 0];
  const oracle = (cell: number, fa: number, fb: number, out: number[]): void => {
    const base = img(plan.baseTex[cell]);
    if (base) { texel(base, fa, 1 - fb, t); out[0] = t[0]; out[1] = t[1]; out[2] = t[2]; } else { out[0] = out[1] = out[2] = 127.5; }
    const overlay = (texId: number, alphaId: number, rot: number): void => {
      const im = img(texId), am = img(alphaId);
      if (!im || !am) return;
      const uv = cellAlphaUVs(rot); // SW, SE, NW, NE
      const u = uv[0] + (uv[2] - uv[0]) * fa + (uv[4] - uv[0]) * fb;
      const v = uv[1] + (uv[3] - uv[1]) * fa + (uv[5] - uv[1]) * fb;
      texel(am, u, v, al);
      const op = 1 - al[3] / 255;
      texel(im, fa, 1 - fb, t);
      for (let c = 0; c < 3; c++) out[c] = out[c] * (1 - op) + t[c] * op;
    };
    for (let i = 0; i < 3; i++) if (plan.blendMask[cell] & (1 << i)) overlay(plan.blendTex[cell * 3 + i], plan.blendAlpha[cell * 3 + i], plan.blendRot[cell * 3 + i]);
    if (plan.roadFull[cell]) { const rd = img(plan.roadTex); if (rd) { texel(rd, fa, 1 - fb, t); out[0] = t[0]; out[1] = t[1]; out[2] = t[2]; } }
    else for (let i = 0; i < 2; i++) if (plan.roadMask[cell] & (1 << i)) overlay(plan.roadTex, plan.roadAlpha[cell * 2 + i], plan.roadRot[cell * 2 + i]);
  };

  // Render: terrain only, straight down from 600 m, 24 degree field of view, light 1, fog off, display-encoded output.
  for (const id of objectBlocks) a.setObjectsLoaded(id, false);
  const bx = (blockId >>> 24) & 0xff, by = (blockId >>> 16) & 0xff;
  const cx = bx * 192 + 96, cz = by * 192 + 96, top = 600;
  canvas.width = SIZE; canvas.height = SIZE;
  const view = new Float64Array([1, 0, 0, 0, 0, 0, 1, 0, 0, 1, 0, 0, -cx, -cz, -top, 1]); // image right = east, up = north; det -1: the host's mirror
  const proj = perspective((24 * Math.PI) / 180, 1, 5, 3000);
  const one = new Float32Array([1, 1, 1]);
  a.invalidateGlState();
  gl.bindFramebuffer(gl.FRAMEBUFFER, null);
  gl.viewport(0, 0, SIZE, SIZE);
  gl.clearColor(0, 0, 0, 1);
  gl.depthMask(true);
  gl.clear(gl.COLOR_BUFFER_BIT | gl.DEPTH_BUFFER_BIT | gl.STENCIL_BUFFER_BIT);
  a.beginFrame({
    view, proj, cameraPos: new Float64Array([cx, top, cz]),
    env: { sunDir: new Float32Array([0, 1, 0]), sunColor: new Float32Array([0, 0, 0]), ambient: one, objectAmbientScale: 1, fog: null },
    degMul: 0, outputSrgb: true, frameNo: 100,
  });
  a.drawOpaque({ framebuffer: null, width: SIZE, height: SIZE });
  a.drawAlpha({ framebuffer: null, width: SIZE, height: SIZE });
  const buf = new Uint8Array(SIZE * SIZE * 4);
  gl.readPixels(0, 0, SIZE, SIZE, gl.RGBA, gl.UNSIGNED_BYTE, buf);

  const project = (x: number, y: number, z: number): [number, number] => {
    const cxv = x - cx, cyv = z - cz, czv = y - top; // camera space (view above)
    const f = 1 / Math.tan((12 * Math.PI) / 180);
    const ndcX = (f * cxv) / -czv, ndcY = (f * cyv) / -czv;
    return [(ndcX * 0.5 + 0.5) * SIZE, (ndcY * 0.5 + 0.5) * SIZE];
  };
  const lo = 0.2, hi = 0.8;
  const cells: Array<{ cell: number; render: number[]; oracle: number[]; meanAbs: number; maxAbs: number; px: number }> = [];
  // Quadrant windows: the inner window split into SW, SE, NW, NE sub-windows (cell-local fa east, fb north). A per-cell mean is blind to an
  // alpha map rotated or mirrored inside a symmetric window; a quadrant mean is not.
  const quads: Array<{ cell: number; q: number; render: number[]; oracle: number[]; meanAbs: number; maxAbs: number; px: number }> = [];
  const mid = (lo + hi) / 2;
  const render = [0, 0, 0], acc = [0, 0, 0], tmp = [0, 0, 0];
  /** Mean rendered colour and mean oracle colour of the sub-window [fa0,fa1] x [fb0,fb1] of one cell. */
  const windowMeans = (col: number, row: number, cell: number, fa0: number, fa1: number, fb0: number, fb1: number): { r: number[]; o: number[]; n: number } => {
    const corner = (fa: number, fb: number): [number, number] => {
      const lx = (col + fa) * 24, ly = (row + fb) * 24;
      const g = sampler.sample(lx, ly);
      return project(bx * 192 + lx, g ? g.z : 0, by * 192 + ly);
    };
    const cs = [corner(fa0, fb0), corner(fa1, fb0), corner(fa0, fb1), corner(fa1, fb1)];
    const x0 = Math.ceil(Math.min(...cs.map((c) => c[0]))), x1 = Math.floor(Math.max(...cs.map((c) => c[0])));
    const y0 = Math.ceil(Math.min(...cs.map((c) => c[1]))), y1 = Math.floor(Math.max(...cs.map((c) => c[1])));
    render[0] = render[1] = render[2] = 0;
    let n = 0;
    for (let y = y0; y <= y1; y++) for (let x = x0; x <= x1; x++) { const i = (y * SIZE + x) * 4; render[0] += buf[i]; render[1] += buf[i + 1]; render[2] += buf[i + 2]; n++; }
    acc[0] = acc[1] = acc[2] = 0;
    const G = 16;
    for (let j = 0; j < G; j++) for (let i = 0; i < G; i++) { oracle(cell, fa0 + ((i + 0.5) / G) * (fa1 - fa0), fb0 + ((j + 0.5) / G) * (fb1 - fb0), tmp); acc[0] += tmp[0]; acc[1] += tmp[1]; acc[2] += tmp[2]; }
    return { r: render.map((v) => v / Math.max(1, n)), o: acc.map((v) => v / (G * G)), n };
  };
  for (let col = 0; col < 8; col++) {
    for (let row = 0; row < 8; row++) {
      const cell = col * 8 + row;
      const w = windowMeans(col, row, cell, lo, hi, lo, hi);
      const d = [Math.abs(w.r[0] - w.o[0]), Math.abs(w.r[1] - w.o[1]), Math.abs(w.r[2] - w.o[2])];
      cells.push({ cell, render: w.r.map((v) => +v.toFixed(1)), oracle: w.o.map((v) => +v.toFixed(1)), meanAbs: (d[0] + d[1] + d[2]) / 3, maxAbs: Math.max(...d), px: w.n });
      for (let q = 0; q < 4; q++) {
        const qa = q & 1, qb = q >> 1; // 0 SW, 1 SE, 2 NW, 3 NE
        const wq = windowMeans(col, row, cell, qa ? mid : lo, qa ? hi : mid, qb ? mid : lo, qb ? hi : mid);
        const dq = [Math.abs(wq.r[0] - wq.o[0]), Math.abs(wq.r[1] - wq.o[1]), Math.abs(wq.r[2] - wq.o[2])];
        quads.push({ cell, q, render: wq.r.map((v) => +v.toFixed(1)), oracle: wq.o.map((v) => +v.toFixed(1)), meanAbs: (dq[0] + dq[1] + dq[2]) / 3, maxAbs: Math.max(...dq), px: wq.n });
      }
    }
  }
  const meanAbs = cells.reduce((s, c) => s + c.meanAbs, 0) / cells.length;
  const worst = cells.reduce((m, c) => (c.maxAbs > m.maxAbs ? c : m), cells[0]);
  const worstQ = quads.reduce((m, c) => (c.maxAbs > m.maxAbs ? c : m), quads[0]);
  // Diff image.
  const out = document.createElement('canvas');
  out.width = 3 * 512; out.height = 512;
  const ctx = out.getContext('2d')!;
  const [bx0, by0] = project(bx * 192, 60, by * 192), [bx1, by1] = project(bx * 192 + 192, 60, by * 192 + 192);
  const im = ctx.createImageData(512, 512), om = ctx.createImageData(512, 512), dm = ctx.createImageData(512, 512);
  for (let y = 0; y < 512; y++) {
    for (let x = 0; x < 512; x++) {
      const sx = Math.floor(bx0 + ((x + 0.5) / 512) * (bx1 - bx0)), sy = Math.floor(by1 - ((y + 0.5) / 512) * (by1 - by0)); // north up on screen
      const si = (Math.min(SIZE - 1, Math.max(0, SIZE - 1 - sy)) * SIZE + Math.min(SIZE - 1, Math.max(0, sx))) * 4;
      const o = (y * 512 + x) * 4;
      const c = cells[Math.min(7, Math.floor(x / 64)) * 8 + Math.min(7, Math.floor((511 - y) / 64))];
      for (let k = 0; k < 3; k++) {
        im.data[o + k] = buf[si + k]; om.data[o + k] = c.oracle[k];
        dm.data[o + k] = Math.min(255, Math.abs(c.render[k] - c.oracle[k]) * 16); // per-cell mean difference x16
      }
      im.data[o + 3] = om.data[o + 3] = dm.data[o + 3] = 255;
    }
  }
  ctx.putImageData(im, 0, 0); ctx.putImageData(om, 512, 0); ctx.putImageData(dm, 1024, 0);
  return {
    cells: cells.length, meanAbsAllCells: +meanAbs.toFixed(2), worstCell: { cell: worst.cell, render: worst.render, oracle: worst.oracle, maxAbs: +worst.maxAbs.toFixed(1) },
    cellsOver16: cells.filter((c) => c.meanAbs > 16).length, minWindowPixels: Math.min(...cells.map((c) => c.px)),
    quadrants: quads.length, meanAbsAllQuadrants: +(quads.reduce((m, c) => m + c.meanAbs, 0) / quads.length).toFixed(2),
    worstQuadrant: { cell: worstQ.cell, quadrant: worstQ.q, render: worstQ.render, oracle: worstQ.oracle, maxAbs: +worstQ.maxAbs.toFixed(1) },
    quadrantsOver8: quads.filter((c) => c.meanAbs > 8).length, minQuadrantPixels: Math.min(...quads.map((c) => c.px)),
    blendCells: Array.from(plan.blendMask).filter((m) => m !== 0).length, roadCells: Array.from(plan.roadMask).filter((m, i) => m !== 0 || plan.roadFull[i] !== 0).length,
    png: out.toDataURL('image/png'),
  };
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
  const pose = (label: string, eye: number[], target: number[], degMul = 0): { label: string; frames: unknown[]; coverage: { drawn: number; lowerHalf: number }; png: string } => {
    const frame: FrameInput = {
      view: viewMatrix(eye, target), proj: perspective(Math.PI / 3, W / H, 0.5, 2500), cameraPos: new Float64Array(eye),
      env: {
        sunDir: new Float32Array([0.35, 0.82, 0.45]), sunColor: new Float32Array([1, 0.97, 0.9]), ambient: new Float32Array([0.35, 0.35, 0.4]), objectAmbientScale: 1,
        fog: { color: new Float32Array([0.53, 0.8, 0.92]), near: 300, far: 1800 },
      },
      degMul, outputSrgb: true, frameNo: 1,
    };
    const frames: unknown[] = [];
    // Settle the terrain LOD first: a block that only changes level builds a bounded number of meshes per frame (World.LOD_BUILDS_PER_FRAME).
    for (let f = 0; f < 12; f++) { a.invalidateGlState(); a.beginFrame({ ...frame, frameNo: 100 + f }); a.drawOpaque(target0); a.drawAlpha(target0); }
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
  // MODEL FACING. The same view drawn with back-face culling on (the real pipelines) and off: a model wound for the right front face
  // draws (nearly) the same either way, because its nearest surface is front-facing; a model wound inside out loses its near faces to
  // culling and shows its far inner faces, so the two frames differ over the whole model. Measured on the Holtburg poses (share of
  // pixels that differ by more than 24 of 255 in any channel): right winding ground 0.0135 / overview 0.0001; inside out (the ModelLib
  // swap reverted) ground 0.2499 / overview 0.0293.
  const cullOffShare = (eye: number[], target: number[]): number => {
    const frame: FrameInput = {
      view: viewMatrix(eye, target), proj: perspective(Math.PI / 3, W / H, 0.5, 2500), cameraPos: new Float64Array(eye),
      env: { sunDir: new Float32Array([0.35, 0.82, 0.45]), sunColor: new Float32Array([1, 0.97, 0.9]), ambient: new Float32Array([0.35, 0.35, 0.4]), objectAmbientScale: 1, fog: null },
      degMul: 0, outputSrgb: true, frameNo: 1,
    };
    const shot = (): Uint8Array => {
      for (let f = 0; f < 2; f++) {
        gl.bindFramebuffer(gl.FRAMEBUFFER, null);
        gl.viewport(0, 0, W, H);
        gl.clearColor(0.53, 0.8, 0.92, 1);
        gl.depthMask(true);
        gl.clear(gl.COLOR_BUFFER_BIT | gl.DEPTH_BUFFER_BIT | gl.STENCIL_BUFFER_BIT);
        a.invalidateGlState();
        a.beginFrame({ ...frame, frameNo: 200 + f });
        a.drawOpaque(target0);
        a.drawAlpha(target0);
      }
      const px = new Uint8Array(W * H * 4);
      gl.readPixels(0, 0, W, H, gl.RGBA, gl.UNSIGNED_BYTE, px);
      return px;
    };
    const pl = a.standardPipelines() as unknown as Array<{ cullBack: boolean }>;
    const kept = pl.map((p) => p.cullBack);
    const on = shot();
    pl.forEach((p) => { p.cullBack = false; });
    const off = shot();
    pl.forEach((p, i) => { p.cullBack = kept[i]; });
    let differ = 0;
    for (let i = 0; i < W * H * 4; i += 4) {
      if (Math.abs(on[i] - off[i]) > 24 || Math.abs(on[i + 1] - off[i + 1]) > 24 || Math.abs(on[i + 2] - off[i + 2]) > 24) differ++;
    }
    return +(differ / (W * H)).toFixed(4);
  };
  // The texture LOD bias reaches the TERRAIN program (its colour arrays are sampled with textureGrad, so the bias scales the gradients): the same ground view with
  // mipBias +4 against 0, over the lower quarter of the frame (ground only). A land shader that ignored Frame.mipBias would read 0 here.
  const biasDiff = (eye: number[], target: number[]): number => {
    const frame: FrameInput = {
      view: viewMatrix(eye, target), proj: perspective(Math.PI / 3, W / H, 0.5, 2500), cameraPos: new Float64Array(eye),
      env: { sunDir: new Float32Array([0.35, 0.82, 0.45]), sunColor: new Float32Array([1, 0.97, 0.9]), ambient: new Float32Array([0.35, 0.35, 0.4]), objectAmbientScale: 1, fog: null },
      degMul: 0, outputSrgb: true, frameNo: 1,
    };
    const shot = (over: Partial<FrameInput>): Uint8Array => {
      for (let f = 0; f < 2; f++) {
        gl.bindFramebuffer(gl.FRAMEBUFFER, null);
        gl.viewport(0, 0, W, H);
        gl.clearColor(0.53, 0.8, 0.92, 1);
        gl.depthMask(true);
        gl.clear(gl.COLOR_BUFFER_BIT | gl.DEPTH_BUFFER_BIT | gl.STENCIL_BUFFER_BIT);
        a.invalidateGlState();
        a.beginFrame({ ...frame, ...over, frameNo: 300 + f });
        a.drawOpaque(target0);
        a.drawAlpha(target0);
      }
      const px = new Uint8Array(W * H * 4);
      gl.readPixels(0, 0, W, H, gl.RGBA, gl.UNSIGNED_BYTE, px);
      return px;
    };
    const base = shot({}), biased = shot({ mipBias: 4 });
    let sum = 0, n = 0;
    for (let y = 0; y < H / 4; y++) for (let x = 0; x < W; x++) { const i = (y * W + x) * 4; sum += Math.abs(base[i] - biased[i]) + Math.abs(base[i + 1] - biased[i + 1]) + Math.abs(base[i + 2] - biased[i + 2]); n += 3; }
    return +(sum / n).toFixed(3);
  };
  out.terrainBiasDiff = biasDiff([cx - 10, data.eyeGround + 6, cz - 70], [cx, data.targetGround + 3, cz + 40]);
  err('terrain mip bias');
  const facing = { ground: cullOffShare([cx - 10, data.eyeGround + 6, cz - 70], [cx, data.targetGround + 3, cz + 40]), overview: cullOffShare([cx - 30, data.centerGround + 90, cz - 150], [cx, data.centerGround, cz + 20]) };
  err('model facing');
  out.modelFacing = facing;
  const ground = pose('ground', [cx - 10, data.eyeGround + 6, cz - 70], [cx, data.targetGround + 3, cz + 40]);
  const over = pose('overview', [cx - 30, data.centerGround + 90, cz - 150], [cx, data.centerGround, cz + 20]);
  out.frames = ground.frames;
  out.coverage = ground.coverage;
  out.png = ground.png;
  out.overview = { frames: over.frames, coverage: over.coverage, png: over.png };
  // The same view with every part forced to its finest level (deg_mul -1) and to its coarsest (deg_mul 1): a darkness that only the coarse one has is a LOD problem.
  out.overviewFine = { png: pose('overview-fine', [cx - 30, data.centerGround + 90, cz - 150], [cx, data.centerGround, cz + 20], -1).png };
  out.overviewCoarse = { png: pose('overview-coarse', [cx - 30, data.centerGround + 90, cz - 150], [cx, data.centerGround, cz + 20], 1).png };
  // Last: it unloads the objects and resizes the canvas.
  const centerBlock = ((((cx / 192) | 0) << 24) | (((cz / 192) | 0) << 16) | 0xffff) >>> 0;
  // 1999 mode: the oracle decodes textures the load never read (they are not embedded), so the pixel check and the animated-static check (a block of
  // the end-of-retail world) do not apply; the run proves the overlay-served dats draw without GL errors and with coverage.
  const is1999 = data.mode === '1999';
  const tp = is1999 ? ({ skipped: true } as Record<string, unknown>) : terrainPixelCheck(a, canvas, gl, files, region, centerBlock, data.objectBlocks);
  err('terrain pixel check');
  out.terrainPixel = tp;
  out.renderer = (() => { const e = gl.getExtension('WEBGL_debug_renderer_info'); return e ? String(gl.getParameter(e.UNMASKED_RENDERER_WEBGL)) : 'unknown'; })();
  // A4.3: an animated static draws at its animation's pose. A second core WITH a dynamic band loads the animated block; the first held static is viewed from
  // 6 m, drawn at clock 0 (frame 0), at clock 0 again (control: identical), and after 0.5 s (15 animation frames: the pixels must change).
  out.animatedStatic = is1999 ? { ok: true, skipped: true } : (() => {
    const b = new Acgl2({ gl, dynamicParts: 4096 });
    if (b.finishPrograms()) return { ok: false, error: 'link failure' };
    b.attachDats({ cell: src, portal: src, region });
    for (const id of data.animBlocks) b.loadBlock(id, true);
    const st = b.statics;
    if (!st || st.stats.held === 0) return { ok: false, error: 'no held static', stats: st?.stats ?? null };
    const p = new Float64Array(16);
    b.world!.dyn!.partWorldInto(st.handleAt(0), 0, p);
    const eye = [p[12] - 5, p[13] + 3, p[14] - 4], target = [p[12], p[13], p[14]];
    const frame: FrameInput = {
      view: viewMatrix(eye, target), proj: perspective(Math.PI / 3, W / H, 0.3, 2500), cameraPos: new Float64Array(eye),
      env: { sunDir: new Float32Array([0.35, 0.82, 0.45]), sunColor: new Float32Array([1, 0.97, 0.9]), ambient: new Float32Array([0.35, 0.35, 0.4]), objectAmbientScale: 1, fog: null },
      degMul: 0, outputSrgb: true, frameNo: 1,
    };
    const shot = (clock: number): Uint8Array => {
      b.updateStatics(clock);
      for (let f = 0; f < 3; f++) { // 3 frames: terrain LOD builds settle
        gl.bindFramebuffer(gl.FRAMEBUFFER, null);
        gl.viewport(0, 0, W, H);
        gl.clearColor(0.53, 0.8, 0.92, 1);
        gl.depthMask(true);
        gl.clear(gl.COLOR_BUFFER_BIT | gl.DEPTH_BUFFER_BIT | gl.STENCIL_BUFFER_BIT);
        b.invalidateGlState();
        b.beginFrame({ ...frame, frameNo: 400 + f });
        b.drawOpaque(target0);
        b.drawAlpha(target0);
      }
      const px = new Uint8Array(W * H * 4);
      gl.readPixels(0, 0, W, H, gl.RGBA, gl.UNSIGNED_BYTE, px);
      return px;
    };
    const diff = (x: Uint8Array, y: Uint8Array): number => { let n = 0; for (let i = 0; i < x.length; i += 4) if (Math.abs(x[i] - y[i]) + Math.abs(x[i + 1] - y[i + 1]) + Math.abs(x[i + 2] - y[i + 2]) > 24) n++; return n; };
    const first = shot(0);   // the clock starts: frame 0
    const same = shot(0);    // same clock: nothing steps (dt 0)
    const later = shot(0.5); // one 0.5 s step: 15 animation frames
    err('animated static');
    const drawn = (() => { let n = 0; for (let i = 0; i < first.length; i += 4) if (Math.abs(first[i] - 135) > 3 || Math.abs(first[i + 1] - 204) > 3) n++; return n; })();
    const r = { held: st.stats.held, stepped: st.stats.stepped, drawnPixels: drawn, controlDiffPixels: diff(first, same), movedPixels: diff(first, later), setup: st.setupAt(0).toString(16) };
    return { ...r, ok: r.held > 0 && r.stepped > 0 && r.drawnPixels > 100 && r.controlDiffPixels === 0 && r.movedPixels > 20 };
  })();
  out.errors = errors;
  out.glError = errors.length;
  out.allOk = errors.length === 0 && a.health.ok && w.opaqueCount > 0 && (out.coverage as { lowerHalf: number }).lowerHalf > 0.5
    && over.coverage.drawn > 0.5 && (over.frames[2] as { callsPerDraw: number }).callsPerDraw <= 2.5
    && (is1999 || (facing.ground < 0.05 && facing.overview < 0.01
    && (out.terrainBiasDiff as number) > 4 && (out.animatedStatic as { ok: boolean }).ok
    && (tp.meanAbsAllCells as number) <= 10 && (tp.cellsOver16 as number) === 0 && (tp.meanAbsAllQuadrants as number) <= 3 && (tp.quadrantsOver8 as number) === 0));
  return out;
}

let result: unknown;
try { result = main(); } catch (e) { result = { error: e instanceof Error ? `${e.message}\n${e.stack ?? ''}` : String(e) }; }
document.getElementById('glsl-check-result')!.textContent = JSON.stringify(result);
