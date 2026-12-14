/**
 * Browser half of tools/acgl2-host-world-smoke.ts: the REAL host (dreamweave/acgl2: installAcgl2, the feed hub, FrameInputBuilder,
 * drawAcgl2Frame) driving the REAL acgl2 world model on landblock 0xA9B4 (Holtburg) on the world canvas (WorldCanvas: a plain
 * webgl2 context, no three renderer) with the CORE.18 mirrored camera, in headless Chrome (SwiftShader). The dat files are embedded
 * (recorded by the Node half): `window.__WORLD_DATA`.
 *
 * Frames compared (all 640x360, one pose):
 *   A  the host frame: acgl2 draws terrain, buildings, statics and scenery (the sky roots are empty: three draws nothing any more).
 *   B  the world model alone, fed the convention it documents (the mirror in the f64 view, a plain proj) from a hand-built look-at.
 *      A must equal B: this proves the host's mirror conversion (proj -> view) is the world model's own.
 *   C  the terrain placement and handedness reference: the same terrain geometry (LandblockMesh), flat red and double sided, drawn by a raw-GL
 *      program from the mirrored three camera's own matrices. Terrain pixels in C must be non-sky in A (east is on the right, same silhouette).
 * (C13b: the three-drawn sun disc, veil, marker box and ported decoy, the off frame and the Enhanced render-target frames went with three's draw path.)
 * It writes A, B, C and the diff of A vs C as PNG data URLs.
 */
import * as THREE from 'three';
import { WorldCanvas } from '../../packages/renderer/src/scene/WorldCanvas.js';
import { Acgl2, type FrameInput } from '../../packages/acgl2/src/index.js';
import { LandblockMesh } from '../../packages/world-geom/src/index.js';
import { RegionDesc } from '../../packages/dat-parser/src/file-types/RegionDesc.js';
import { CellLandblock } from '../../packages/dat-parser/src/file-types/CellLandblock.js';
import { DatReader } from '../../packages/dat-parser/src/DatReader.js';
import { installAcgl2 } from '../../packages/renderer/src/dreamweave/acgl2/install.js';
import { LandblockEvents } from '@ac/world-geom/records/landblockEvents.js';
import { Acgl2FeedHub } from '../../packages/renderer/src/dreamweave/acgl2/feed.js';
import { FrameInputBuilder } from '../../packages/renderer/src/dreamweave/acgl2/frameInput.js';
import { createSkyLightsRecord, setSunDir, skyFog } from '../../packages/world-geom/src/records/skyLight.js';
import { mirrorCameraX } from '../../packages/renderer/src/scene/WorldMirror.js';
import { CameraRecord } from '../../packages/world-geom/src/records/camera.js';
import { syncCameraRecord } from './cameraRecordSync.js';

interface WorldData {
  index: Array<[number, number, number]>; b64: string; blocks: number[]; objectBlocks: number[]; center: [number, number];
  eyeGround: number; targetGround: number; centerGround: number; markerGround: number;
}

const W = 640;
const H = 360;
const SKY = [0.53, 0.8, 0.92];
type Rgb = [number, number, number];
const TERRAIN_REF: Rgb = [255, 0, 0];

function decode(d: WorldData): Map<number, ArrayBuffer> {
  const bin = atob(d.b64);
  const u8 = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) u8[i] = bin.charCodeAt(i);
  const files = new Map<number, ArrayBuffer>();
  for (const [id, off, len] of d.index) files.set(id, u8.buffer.slice(off, off + len) as ArrayBuffer);
  return files;
}

/** The world model's own documented convention, built by hand (as tools/lib/acgl2-world-smoke-page.ts does): perspective + a view that carries the mirror. */
function perspective(fovY: number, aspect: number, near: number, far: number): Float32Array {
  const f = 1 / Math.tan(fovY / 2);
  return new Float32Array([f / aspect, 0, 0, 0, 0, f, 0, 0, 0, 0, (far + near) / (near - far), -1, 0, 0, (2 * far * near) / (near - far), 0]);
}
function viewMatrix(eyeW: number[], targetW: number[]): Float64Array {
  const eye = [-eyeW[0], eyeW[1], eyeW[2]], target = [-targetW[0], targetW[1], targetW[2]];
  let fx = target[0] - eye[0], fy = target[1] - eye[1], fz = target[2] - eye[2];
  const fl = Math.hypot(fx, fy, fz); fx /= fl; fy /= fl; fz /= fl;
  let rx = -fz, ry = 0, rz = fx;
  const rl = Math.hypot(rx, ry, rz); rx /= rl; ry /= rl; rz /= rl;
  const ux = ry * fz - rz * fy, uy = rz * fx - rx * fz, uz = rx * fy - ry * fx;
  const v = new Float64Array([
    rx, ux, -fx, 0, ry, uy, -fy, 0, rz, uz, -fz, 0,
    -(rx * eye[0] + ry * eye[1] + rz * eye[2]), -(ux * eye[0] + uy * eye[1] + uz * eye[2]), fx * eye[0] + fy * eye[1] + fz * eye[2], 1,
  ]);
  v[0] = -v[0]; v[1] = -v[1]; v[2] = -v[2];
  return v;
}

const near = (a: ArrayLike<number>, i: number, c: Rgb, tol = 6): boolean => Math.abs(a[i] - c[0]) <= tol && Math.abs(a[i + 1] - c[1]) <= tol && Math.abs(a[i + 2] - c[2]) <= tol;
/** Readback rows are bottom-up; the PNG wants top-down. */
function toPng(rgba: Uint8Array | Uint8ClampedArray): string {
  const c = document.createElement('canvas'); c.width = W; c.height = H;
  const ctx = c.getContext('2d')!;
  const img = ctx.createImageData(W, H);
  for (let y = 0; y < H; y++) img.data.set(rgba.subarray((H - 1 - y) * W * 4, (H - y) * W * 4), y * W * 4);
  ctx.putImageData(img, 0, 0);
  return c.toDataURL('image/png');
}

async function main(): Promise<unknown> {
  const out: Record<string, unknown> = {};
  const errors: string[] = [];
  const data = (window as unknown as { __WORLD_DATA: WorldData }).__WORLD_DATA;
  const files = decode(data);
  const src = { getFileData: (id: number): ArrayBuffer | null => files.get(id) ?? null, hasFile: (id: number): boolean => files.has(id) };
  const region = new RegionDesc(new DatReader(files.get(0x13000000)!));

  const canvas = document.createElement('canvas');
  canvas.width = W; canvas.height = H;
  const renderer = new WorldCanvas(canvas, false);
  renderer.setPixelRatio(1);
  renderer.setSize(W, H, false);
  const gl = renderer.getContext();
  const err = (label: string): void => { const e = gl.getError(); if (e !== 0) errors.push(`${label}: 0x${e.toString(16)}`); };
  out.renderer = (() => { const e = gl.getExtension('WEBGL_debug_renderer_info'); return e ? String(gl.getParameter(e.UNMASKED_RENDERER_WEBGL)) : 'unknown'; })();

  const [cx, cz] = data.center;
  const eye = [cx - 10, data.eyeGround + 6, cz - 70];
  const target = [cx, data.targetGround + 3, cz + 40];
  const camera = new THREE.PerspectiveCamera(60, W / H, 0.5, 2500);
  mirrorCameraX(camera);
  camera.position.set(eye[0], eye[1], eye[2]);
  camera.lookAt(target[0], target[1], target[2]);
  camera.updateMatrixWorld();
  camera.updateProjectionMatrix();
  const camRec = syncCameraRecord(new CameraRecord(), camera);

  const scene = new THREE.Scene();
  skyFog.on = true; skyFog.color[0] = SKY[0]; skyFog.color[1] = SKY[1]; skyFog.color[2] = SKY[2]; skyFog.near = 300; skyFog.far = 1800;
  // The live Enhanced scene has a Colour background (the fog grey): three clears colour AND depth for it even with autoClear off, which erased the sky and acgl2's pass in the first live run.
  scene.background = new THREE.Color().setRGB(SKY[0], SKY[1], SKY[2], THREE.SRGBColorSpace);
  const lights = createSkyLightsRecord(); setSunDir(lights, 35, 82, 45); lights.sunColor.set([1, 0.97, 0.9]); lights.sunIntensity = 1; lights.ambientColor.set([0.35, 0.35, 0.4]); lights.ambientIntensity = 1;
  // Nothing here is drawn by three any more: the sky roots are empty (the old sun disc, veil stripe, marker box and ported decoy were three draws, gone with the three draw path).
  const skyRoot = new THREE.Group();

  // The terrain placement reference (C): the same blocks through LandblockMesh, drawn flat red and double sided by a raw-GL program below, from the mirrored three camera's own matrices (independent of acgl2's pipeline).
  const refMeshes: Array<{ geom: THREE.BufferGeometry; ox: number; oz: number }> = [];
  for (const id of data.blocks) {
    const bytes = files.get(id);
    if (!bytes) continue;
    const lb = CellLandblock.read(new DatReader(bytes));
    const g = new LandblockMesh({ heights: lb.heights, terrain: lb.terrain, landHeightTable: region.landDefs.landHeightTable, landblockId: id }).geometry;
    const geom = new THREE.BufferGeometry();
    geom.setAttribute('position', new THREE.BufferAttribute(g.positions, 3));
    geom.setIndex(new THREE.BufferAttribute(g.indices, 1));
    refMeshes.push({ geom, ox: (id >>> 24) * 192, oz: ((id >>> 16) & 0xff) * 192 });
  }

  // ---- the real host install ----------------------------------------------------------------------------------------------
  let core: Acgl2 | null = null;
  const host = { scene, camera, cameraRecord: camRec, renderer, worldDrawHook: null as null | ((r: WorldCanvas, s: THREE.Scene) => void) };
  const bag: Record<string, unknown> = {};
  const landblocks = new LandblockEvents();
  const hub = new Acgl2FeedHub((where, e) => errors.push(`feed ${where}: ${e instanceof Error ? e.message : String(e)}`), landblocks);
  const logs: string[] = [];
  // The streamer's two signals, before acgl2 exists (the hub replays them on first enable): terrain data loaded, then objects shown.
  landblocks.pushLoaded(data.blocks);
  hub.sync();
  for (const id of data.objectBlocks) hub.objectsShown(id, true);
  const installation = installAcgl2({
    host: host as never, search: '', debugBag: () => bag, hub,
    roots: { skyPivots: () => [skyRoot] },
    sources: { lights, degMul: () => 0, degradeDistance: () => 50, landscapeTexScale: () => 1, anisotropy: () => 1 },
    dats: () => ({ cell: src, portal: src, region } as never),
    outdoors: () => true,
    load: () => Promise.resolve((init) => { core = new Acgl2(init); return core as never; }),
    log: (m, e) => { logs.push(`${m}${e ? ` ${String(e)}` : ''}`); },
  });
  const draw = (): void => { host.worldDrawHook?.(renderer, scene); };
  const read = (): Uint8Array => {
    const buf = new Uint8Array(W * H * 4);
    gl.bindFramebuffer(gl.FRAMEBUFFER, null); gl.readPixels(0, 0, W, H, gl.RGBA, gl.UNSIGNED_BYTE, buf);
    return buf;
  };
  const settle = async (): Promise<void> => { for (let i = 0; i < 50 && !installation.info().moduleLoaded; i++) await Promise.resolve(); };

  // Switch on: the module loads, the world model is built, the hub replays the blocks, and the frame draws.
  const t0 = performance.now();
  installation.setEnabled(true);
  await settle();
  installation.setEnabled(true);
  out.buildMs = Math.round(performance.now() - t0);
  out.info = installation.info();
  out.logs = logs;
  if (!installation.handle.enabled || !core) return { ...out, error: `acgl2 did not enable: ${JSON.stringify(installation.info())} ${logs.join(' | ')}` };
  const a = core as Acgl2;
  err('enable');
  out.world = { liveParts: a.world!.liveParts, nodes: a.world!.nodeCount, meshes: a.lib!.meshes.length, blocks: data.blocks.length };

  // ---- matrices: the host's conversion against the world model's documented convention ----------------------------------------
  const probe = new FrameInputBuilder({ camera: camRec, lights, degMul: () => 0, degradeDistance: () => 50, landscapeTexScale: () => 1, anisotropy: () => 1 }).build(true);
  const handView = viewMatrix(eye, target), handProj = perspective(Math.PI / 3, W / H, 0.5, 2500);
  let dv = 0, dp = 0;
  for (let i = 0; i < 16; i++) { dv = Math.max(dv, Math.abs(probe.view[i] - handView[i])); dp = Math.max(dp, Math.abs(probe.proj[i] - handProj[i])); }
  out.matrixMaxAbsDiff = { view: dv, proj: dp };

  // ---- A: the host frame on the canvas -----------------------------------------------------------------------------------
  for (let f = 0; f < 3; f++) draw();
  const A = read();
  err('host frame');
  out.stats = { ...installation.handle.stats, frameMs: installation.handle.frameMs };
  let nonSky = 0, lowerNonSky = 0;
  const skyBytes = SKY.map((v) => Math.round(v * 255)) as Rgb;
  for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) {
    const i = (y * W + x) * 4;
    if (!near(A, i, skyBytes, 3)) { nonSky++; if (y < H / 2) lowerNonSky++; }
  }
  out.hostFrame = { worldCoverage: +(nonSky / (W * H)).toFixed(3), lowerHalfCoverage: +(lowerNonSky / (W * H / 2)).toFixed(3) };

  // ---- B: the world model alone, its own convention ------------------------------------------------------------------------
  const env = probe.env;
  const frameB: FrameInput = {
    view: handView, proj: handProj, cameraPos: new Float64Array(eye),
    env: { sunDir: env.sunDir, sunColor: env.sunColor, ambient: env.ambient, objectAmbientScale: 1, fog: env.fog },
    degMul: 0, degradeDistance: 50, outputSrgb: true, frameNo: 99,
  };
  gl.bindFramebuffer(gl.FRAMEBUFFER, null); gl.viewport(0, 0, W, H);
  gl.clearColor(SKY[0], SKY[1], SKY[2], 1); gl.depthMask(true); gl.colorMask(true, true, true, true); gl.disable(gl.SCISSOR_TEST);
  gl.clear(gl.COLOR_BUFFER_BIT | gl.DEPTH_BUFFER_BIT | gl.STENCIL_BUFFER_BIT);
  a.invalidateGlState();
  a.beginFrame(frameB); a.drawOpaque({ framebuffer: null, width: W, height: H }); a.drawAlpha({ framebuffer: null, width: W, height: H });
  const B = read();
  err('world-model-only frame');
  // A vs B over the whole frame.
  let cmp = 0, differ = 0, maxd = 0;
  for (let i = 0; i < W * H; i++) {
    const o = i * 4;
    cmp++;
    const d = Math.max(Math.abs(A[o] - B[o]), Math.abs(A[o + 1] - B[o + 1]), Math.abs(A[o + 2] - B[o + 2]));
    if (d > maxd) maxd = d;
    if (d > 2) differ++;
  }
  out.hostVsWorldModelAlone = { comparedPixels: cmp, differingPixels: differ, maxChannelDiff: maxd };

  // ---- C: the terrain placement reference: flat red, raw GL, the same mirrored camera ----------------------------------------------
  {
    const mk = (type: number, src: string): WebGLShader => { const sh = gl.createShader(type)!; gl.shaderSource(sh, src); gl.compileShader(sh); if (!gl.getShaderParameter(sh, gl.COMPILE_STATUS)) throw new Error(`ref shader: ${gl.getShaderInfoLog(sh)}`); return sh; };
    const pr = gl.createProgram()!;
    gl.attachShader(pr, mk(gl.VERTEX_SHADER, '#version 300 es\nin vec3 a_pos; uniform mat4 u_mvp; void main() { gl_Position = u_mvp * vec4(a_pos, 1.0); }'));
    gl.attachShader(pr, mk(gl.FRAGMENT_SHADER, '#version 300 es\nprecision mediump float; out vec4 o; void main() { o = vec4(1.0, 0.0, 0.0, 1.0); }'));
    gl.linkProgram(pr);
    if (!gl.getProgramParameter(pr, gl.LINK_STATUS)) throw new Error(`ref link: ${gl.getProgramInfoLog(pr)}`);
    gl.bindFramebuffer(gl.FRAMEBUFFER, null); gl.viewport(0, 0, W, H);
    gl.disable(gl.CULL_FACE); gl.disable(gl.BLEND); gl.disable(gl.SCISSOR_TEST); gl.disable(gl.STENCIL_TEST);
    gl.enable(gl.DEPTH_TEST); gl.depthFunc(gl.LESS); gl.depthMask(true); gl.colorMask(true, true, true, true);
    gl.clearColor(SKY[0], SKY[1], SKY[2], 1); gl.clear(gl.COLOR_BUFFER_BIT | gl.DEPTH_BUFFER_BIT | gl.STENCIL_BUFFER_BIT);
    gl.useProgram(pr);
    const viewInv = new THREE.Matrix4().copy(camera.matrixWorld).invert();
    const aPos = gl.getAttribLocation(pr, 'a_pos');
    for (const m of refMeshes) {
      const mvp = new THREE.Matrix4().copy(camera.projectionMatrix).multiply(viewInv).multiply(new THREE.Matrix4().makeTranslation(m.ox, 0, m.oz));
      gl.uniformMatrix4fv(gl.getUniformLocation(pr, 'u_mvp'), false, mvp.elements);
      const vao = gl.createVertexArray()!; gl.bindVertexArray(vao);
      const vbo = gl.createBuffer()!; gl.bindBuffer(gl.ARRAY_BUFFER, vbo); gl.bufferData(gl.ARRAY_BUFFER, m.geom.getAttribute('position').array as Float32Array, gl.STATIC_DRAW);
      gl.enableVertexAttribArray(aPos); gl.vertexAttribPointer(aPos, 3, gl.FLOAT, false, 0, 0);
      const ibo = gl.createBuffer()!; gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, ibo);
      const idx = m.geom.getIndex()!.array as ArrayLike<number>;
      gl.bufferData(gl.ELEMENT_ARRAY_BUFFER, new Uint32Array(idx as ArrayLike<number> as never), gl.STATIC_DRAW);
      gl.drawElements(gl.TRIANGLES, m.geom.getIndex()!.count, gl.UNSIGNED_INT, 0);
      gl.bindVertexArray(null); gl.deleteVertexArray(vao); gl.deleteBuffer(vbo); gl.deleteBuffer(ibo);
    }
    gl.useProgram(null);
    a.invalidateGlState();
  }
  const C = read();
  err('terrain reference');
  let cPix = 0, cNotInA = 0, aOnlyGround = 0;
  const diff = new Uint8Array(W * H * 4);
  for (let i = 0; i < W * H; i++) {
    const o = i * 4;
    const inC = near(C, o, TERRAIN_REF, 2);
    const inA = !near(A, o, skyBytes, 3);
    if (inC) { cPix++; if (!inA) cNotInA++; }
    else if (inA) aOnlyGround++;
    // both: green; three terrain only (an acgl2 terrain pixel missing): red; acgl2 only (objects, or terrain beyond the reference): blue.
    const [r, g, b] = inC && inA ? [0, 140, 0] : inC ? [255, 0, 0] : inA ? [0, 0, 255] : [0, 0, 0];
    diff[o] = r; diff[o + 1] = g; diff[o + 2] = b; diff[o + 3] = 255;
  }
  out.terrainVsThree = { threeTerrainPixels: cPix, threeTerrainButAcgl2Sky: cNotInA, missingFraction: +(cNotInA / Math.max(1, cPix)).toFixed(4), acgl2OnlyPixels: aOnlyGround };

  out.png = toPng(A); out.pngWorldModelAlone = toPng(B); out.pngThreeTerrain = toPng(C); out.pngDiff = toPng(diff);
  out.errors = errors;
  out.glError = errors.length;
  const hf = out.hostFrame as { lowerHalfCoverage: number };
  const vb = out.hostVsWorldModelAlone as { differingPixels: number };
  const tv = out.terrainVsThree as { missingFraction: number; threeTerrainPixels: number };
  out.checks = {
    glClean: errors.length === 0,
    worldCoversGround: hf.lowerHalfCoverage > 0.5,
    hostEqualsWorldModelConvention: vb.differingPixels === 0 && dv < 1e-4 && dp < 1e-5,
    terrainPlacementMatchesThree: tv.threeTerrainPixels > 10000 && tv.missingFraction < 0.02,
    blockCountersReachStats: (() => { const st = out.stats as { blocksLoaded: number; blocksCapacity: number; blocksRefused: number; blocksEvicted: number }; return st.blocksLoaded === data.blocks.length && st.blocksCapacity === 2688 && st.blocksRefused === 0 && st.blocksEvicted === 0; })(),
  };
  out.allOk = Object.values(out.checks as Record<string, boolean>).every(Boolean);
  return out;
}

main().then((r) => { document.getElementById('glsl-check-result')!.textContent = JSON.stringify(r); },
  (e) => { document.getElementById('glsl-check-result')!.textContent = JSON.stringify({ error: e instanceof Error ? `${e.message}\n${e.stack ?? ''}` : String(e) }); });
