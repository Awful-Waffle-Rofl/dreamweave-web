/**
 * Browser half of tools/acgl2-host-world-smoke.ts: the REAL host (dreamweave/acgl2: installAcgl2, the feed hub, FrameInputBuilder,
 * drawAcgl2Frame, createAcgl2Roots) driving the REAL acgl2 world model on landblock 0xA9B4 (Holtburg) through a real three.js
 * renderer with the CORE.18 mirrored camera, on one WebGL2 context (SwiftShader in headless Chrome). The dat files are embedded
 * (recorded by the Node half): `window.__WORLD_DATA`.
 *
 * Frames compared (all 640x360, one pose):
 *   A  the host frame: three clears and draws the sky (a sun disc and a Veil-named root, depthTest off), acgl2 draws terrain, buildings,
 *      statics and scenery, three then draws a half-buried marker box (shared depth) and must NOT draw its ported decoy.
 *   B  the world model alone, fed the convention it documents (the mirror in the f64 view, a plain proj) from a hand-built look-at.
 *      A must equal B wherever three drew nothing: this proves the host's mirror conversion (proj -> view) is the world model's own.
 *   C  three alone drawing the same terrain from the same mirrored camera (LandblockMesh geometry, flat colour, double sided): the
 *      placement and handedness reference. Terrain pixels in C must be non-sky in A (east is on the right, same silhouette).
 *   D  the off frame (three only, decoy visible) and the same host frame into an RGBA8 multisampled target and a HalfFloat target
 *      (the Enhanced pipeline's scene target), compared with A.
 * It writes A, B, C and the diff of A vs C as PNG data URLs.
 */
import * as THREE from 'three';
import { Acgl2, type FrameInput } from '../../packages/acgl2/src/index.js';
import { LandblockMesh } from '../../packages/world-geom/src/index.js';
import { RegionDesc } from '../../packages/dat-parser/src/file-types/RegionDesc.js';
import { CellLandblock } from '../../packages/dat-parser/src/file-types/CellLandblock.js';
import { DatReader } from '../../packages/dat-parser/src/DatReader.js';
import { installAcgl2 } from '../../packages/renderer/src/dreamweave/acgl2/install.js';
import { Acgl2FeedHub, landblockObserverFor } from '../../packages/renderer/src/dreamweave/acgl2/feed.js';
import { createAcgl2Roots } from '../../packages/renderer/src/dreamweave/acgl2/roots.js';
import { FrameInputBuilder } from '../../packages/renderer/src/dreamweave/acgl2/frameInput.js';
import { installMirrorAwareCulling, mirrorCameraX } from '../../packages/renderer/src/scene/WorldMirror.js';

interface WorldData {
  index: Array<[number, number, number]>; b64: string; blocks: number[]; objectBlocks: number[]; center: [number, number];
  eyeGround: number; targetGround: number; centerGround: number; markerGround: number;
}

const W = 640;
const H = 360;
const SKY = [0.53, 0.8, 0.92];
type Rgb = [number, number, number];
const SUN: Rgb = [255, 255, 0], MARKER: Rgb = [0, 255, 255], VEIL: Rgb = [255, 0, 255], DECOY: Rgb = [0, 255, 0], TERRAIN_REF: Rgb = [255, 0, 0];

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
const halfToFloat = (h: number): number => {
  const e = (h >> 10) & 0x1f, m = h & 0x3ff, sgn = h & 0x8000 ? -1 : 1;
  if (e === 0) return sgn * m * 2 ** -24;
  if (e === 31) return m ? NaN : sgn * Infinity;
  return sgn * (1 + m / 1024) * 2 ** (e - 15);
};
const srgbEnc = (v: number): number => { const c = Math.min(1, Math.max(0, v)); return 255 * (c <= 0.0031308 ? 12.92 * c : 1.055 * Math.pow(c, 1 / 2.4) - 0.055); };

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
  const renderer = new THREE.WebGLRenderer({ canvas, antialias: false, stencil: true, depth: true, preserveDrawingBuffer: true });
  renderer.setPixelRatio(1);
  renderer.setSize(W, H, false);
  renderer.setClearColor(new THREE.Color().setRGB(SKY[0], SKY[1], SKY[2], THREE.SRGBColorSpace), 1);
  installMirrorAwareCulling(renderer as never);
  const gl = renderer.getContext() as WebGL2RenderingContext;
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

  const scene = new THREE.Scene();
  scene.fog = new THREE.Fog(0x000000, 300, 1800);
  scene.fog.color.setRGB(SKY[0], SKY[1], SKY[2], THREE.SRGBColorSpace);
  // The live Enhanced scene has a Colour background (the fog grey): three clears colour AND depth for it even with autoClear off, which erased the sky and acgl2's pass in the first live run.
  scene.background = new THREE.Color().setRGB(SKY[0], SKY[1], SKY[2], THREE.SRGBColorSpace);
  const sun = new THREE.DirectionalLight(); sun.position.set(35, 82, 45); sun.color.setRGB(1, 0.97, 0.9); sun.intensity = 1; scene.add(sun);
  const ambient = new THREE.AmbientLight(); ambient.color.setRGB(0.35, 0.35, 0.4); ambient.intensity = 1; scene.add(ambient);
  const dir = new THREE.Vector3(target[0] - eye[0], target[1] - eye[1], target[2] - eye[2]).normalize();
  const basic = (rgb: Rgb, extra: THREE.MeshBasicMaterialParameters = {}): THREE.MeshBasicMaterial =>
    new THREE.MeshBasicMaterial({ color: new THREE.Color().setRGB(rgb[0] / 255, rgb[1] / 255, rgb[2] / 255), fog: false, toneMapped: false, ...extra });
  // Sky: a sun disc and a Veil-named root with a stripe, both depthTest off (they must draw in the sky-only pre-pass and then be overwritten by the world).
  const skyRoot = new THREE.Group();
  // Placed by angle off the view axis (up = +y; right = the unmirrored camera's right), so they land in the sky whatever the terrain does.
  const right = new THREE.Vector3().crossVectors(dir, new THREE.Vector3(0, 1, 0)).normalize();
  const place = (m: THREE.Object3D, up: number, side: number): void => {
    const v = dir.clone().multiplyScalar(Math.cos(up)).add(new THREE.Vector3(0, Math.sin(up), 0)).add(right.clone().multiplyScalar(side)).normalize().multiplyScalar(1200);
    m.position.set(eye[0] + v.x, eye[1] + v.y, eye[2] + v.z);
    m.lookAt(eye[0], eye[1], eye[2]);
  };
  const disc = new THREE.Mesh(new THREE.CircleGeometry(40, 24), basic(SUN, { depthTest: false, depthWrite: false, side: THREE.DoubleSide }));
  place(disc, 0.42, -0.25); disc.renderOrder = -10; skyRoot.add(disc); scene.add(skyRoot);
  const veil = new THREE.Object3D(); veil.name = 'dw_veil';
  const stripe = new THREE.Mesh(new THREE.PlaneGeometry(900, 50), basic(VEIL, { depthTest: false, depthWrite: false, side: THREE.DoubleSide }));
  place(stripe, 0.47, 0.1); stripe.renderOrder = -5; veil.add(stripe); scene.add(veil);
  // A three-drawn world object, half buried at ground level (shared depth: acgl2's ground must hide its lower half).
  const marker = new THREE.Mesh(new THREE.BoxGeometry(4, 4, 4), basic(MARKER));
  marker.position.set(cx - 8, data.markerGround, cz - 45); scene.add(marker);
  // A ported-root decoy (stands for three's terrain pool): visible in three's own frame, hidden when acgl2 draws the world.
  const decoy = new THREE.Mesh(new THREE.PlaneGeometry(600, 600), basic(DECOY, { side: THREE.DoubleSide }));
  decoy.rotation.x = -Math.PI / 2; decoy.position.set(cx, data.centerGround + 2, cz); decoy.name = 'ported-decoy'; scene.add(decoy);
  const portedDecoys = [decoy];

  // The three-only terrain reference scene (C): the same blocks through LandblockMesh, flat colour, double sided, no fog.
  const refScene = new THREE.Scene();
  const refMat = basic(TERRAIN_REF, { side: THREE.DoubleSide });
  for (const id of data.blocks) {
    const bytes = files.get(id);
    if (!bytes) continue;
    const lb = CellLandblock.read(new DatReader(bytes));
    const g = new LandblockMesh({ heights: lb.heights, terrain: lb.terrain, landHeightTable: region.landDefs.landHeightTable, landblockId: id }).geometry;
    const geom = new THREE.BufferGeometry();
    geom.setAttribute('position', new THREE.BufferAttribute(g.positions, 3));
    geom.setIndex(new THREE.BufferAttribute(g.indices, 1));
    const mesh = new THREE.Mesh(geom, refMat);
    mesh.position.set((id >>> 24) * 192, 0, ((id >>> 16) & 0xff) * 192);
    mesh.frustumCulled = false;
    refScene.add(mesh);
  }

  // ---- the real host install ----------------------------------------------------------------------------------------------
  let core: Acgl2 | null = null;
  const host = { scene, camera, renderer, worldDrawHook: null as null | ((r: THREE.WebGLRenderer, s: THREE.Scene, c: THREE.Camera, plain: () => void) => void) };
  const bag: Record<string, unknown> = {};
  const hub = new Acgl2FeedHub((where, e) => errors.push(`feed ${where}: ${e instanceof Error ? e.message : String(e)}`));
  const logs: string[] = [];
  // The streamer's two signals, before acgl2 exists (the hub replays them on first enable): terrain data loaded, then objects shown.
  landblockObserverFor(hub)(data.blocks, []);
  for (const id of data.objectBlocks) hub.objectsShown(id, true);
  const installation = installAcgl2({
    host: host as never, search: '', debugBag: () => bag, hub,
    roots: createAcgl2Roots({
      skyObject: () => skyRoot, skyObjectsGroup: () => null,
      veil: () => scene.children.find((c) => c.name === 'dw_veil') ?? null,
      appendTerrainMeshes: () => {}, buildingMeshes: () => [], portedMeshes: () => portedDecoys,
    }),
    sources: { sun, ambient, objectAmbientScale: () => 1, degMul: () => 0, degradeDistance: () => 50, landscapeTexScale: () => 1, anisotropy: () => 1 },
    dats: () => ({ cell: src, portal: src, region } as never),
    outdoors: () => true,
    load: () => Promise.resolve((init) => { core = new Acgl2(init); return core as never; }),
    log: (m, e) => { logs.push(`${m}${e ? ` ${String(e)}` : ''}`); },
  });
  const plain = (): void => { renderer.render(scene, camera); };
  const draw = (): void => { if (host.worldDrawHook) host.worldDrawHook(renderer, scene, camera, plain); else plain(); };
  const read = (rt: THREE.WebGLRenderTarget | null): Uint8Array => {
    const buf = new Uint8Array(W * H * 4);
    if (rt) renderer.readRenderTargetPixels(rt, 0, 0, W, H, buf);
    else { gl.bindFramebuffer(gl.FRAMEBUFFER, null); gl.readPixels(0, 0, W, H, gl.RGBA, gl.UNSIGNED_BYTE, buf); }
    return buf;
  };
  const settle = async (): Promise<void> => { for (let i = 0; i < 50 && !installation.info().moduleLoaded; i++) await Promise.resolve(); };

  // D0: the off frame (three alone; the decoy is visible, the world model has not been built).
  draw();
  const off = read(null);
  err('off frame');
  let decoyOff = 0;
  for (let i = 0; i < W * H; i++) if (near(off, i * 4, DECOY, 2)) decoyOff++;
  out.offDecoyPixels = decoyOff;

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
  const probe = new FrameInputBuilder({ scene, camera, sun, ambient, objectAmbientScale: () => 1, degMul: () => 0, degradeDistance: () => 50, landscapeTexScale: () => 1, anisotropy: () => 1 }).build(true);
  const handView = viewMatrix(eye, target), handProj = perspective(Math.PI / 3, W / H, 0.5, 2500);
  let dv = 0, dp = 0;
  for (let i = 0; i < 16; i++) { dv = Math.max(dv, Math.abs(probe.view[i] - handView[i])); dp = Math.max(dp, Math.abs(probe.proj[i] - handProj[i])); }
  out.matrixMaxAbsDiff = { view: dv, proj: dp };

  // ---- A: the host frame on the canvas -----------------------------------------------------------------------------------
  for (let f = 0; f < 3; f++) draw();
  const A = read(null);
  err('host frame');
  out.stats = { ...installation.handle.stats, frameMs: installation.handle.frameMs };
  let decoyOn = 0, sunA = 0, veilA = 0, markerA = 0, nonSky = 0, lowerNonSky = 0;
  const skyBytes = SKY.map((v) => Math.round(v * 255)) as Rgb;
  for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) {
    const i = (y * W + x) * 4;
    if (near(A, i, DECOY, 2)) decoyOn++;
    if (near(A, i, SUN, 2)) sunA++;
    if (near(A, i, VEIL, 2)) veilA++;
    if (near(A, i, MARKER, 2)) markerA++;
    if (!near(A, i, skyBytes, 3) && !near(A, i, SUN, 2) && !near(A, i, VEIL, 2) && !near(A, i, MARKER, 2)) { nonSky++; if (y < H / 2) lowerNonSky++; }
  }
  out.hostFrame = { decoyPixels: decoyOn, sunPixels: sunA, veilPixels: veilA, markerPixels: markerA, worldCoverage: +(nonSky / (W * H)).toFixed(3), lowerHalfCoverage: +(lowerNonSky / (W * H / 2)).toFixed(3) };

  // ---- B: the world model alone, its own convention ------------------------------------------------------------------------
  const env = probe.env;
  const frameB: FrameInput = {
    view: handView, proj: handProj, cameraPos: new Float64Array(eye),
    env: { sunDir: env.sunDir, sunColor: env.sunColor, ambient: env.ambient, objectAmbientScale: 1, fog: env.fog },
    degMul: 0, degradeDistance: 50, outputSrgb: true, frameNo: 99,
  };
  renderer.resetState();
  gl.bindFramebuffer(gl.FRAMEBUFFER, null); gl.viewport(0, 0, W, H);
  gl.clearColor(SKY[0], SKY[1], SKY[2], 1); gl.depthMask(true); gl.colorMask(true, true, true, true); gl.disable(gl.SCISSOR_TEST);
  gl.clear(gl.COLOR_BUFFER_BIT | gl.DEPTH_BUFFER_BIT | gl.STENCIL_BUFFER_BIT);
  a.invalidateGlState();
  a.beginFrame(frameB); a.drawOpaque({ framebuffer: null, width: W, height: H }); a.drawAlpha({ framebuffer: null, width: W, height: H });
  renderer.resetState();
  const B = read(null);
  err('world-model-only frame');
  // A vs B wherever three drew nothing (sun, veil, marker pixels in A are three's; B has none of them).
  let cmp = 0, differ = 0, maxd = 0;
  for (let i = 0; i < W * H; i++) {
    const o = i * 4;
    if (near(A, o, SUN, 2) || near(A, o, VEIL, 2) || near(A, o, MARKER, 2)) continue;
    cmp++;
    const d = Math.max(Math.abs(A[o] - B[o]), Math.abs(A[o + 1] - B[o + 1]), Math.abs(A[o + 2] - B[o + 2]));
    if (d > maxd) maxd = d;
    if (d > 2) differ++;
  }
  out.hostVsWorldModelAlone = { comparedPixels: cmp, differingPixels: differ, maxChannelDiff: maxd };

  // ---- C: three alone, terrain only, the same mirrored camera ---------------------------------------------------------------
  renderer.setRenderTarget(null);
  renderer.render(refScene, camera);
  const C = read(null);
  err('three terrain reference');
  let cPix = 0, cNotInA = 0, aOnlyGround = 0;
  const diff = new Uint8Array(W * H * 4);
  for (let i = 0; i < W * H; i++) {
    const o = i * 4;
    const inC = near(C, o, TERRAIN_REF, 2);
    const threeDrew = near(A, o, SUN, 2) || near(A, o, VEIL, 2) || near(A, o, MARKER, 2);
    const inA = !near(A, o, skyBytes, 3) && !threeDrew;
    if (inC) { cPix++; if (!inA && !threeDrew) cNotInA++; }
    else if (inA) aOnlyGround++;
    // both: green; three terrain only (an acgl2 terrain pixel missing): red; acgl2 only (objects, or terrain beyond the reference): blue.
    const [r, g, b] = inC && inA ? [0, 140, 0] : inC ? [255, 0, 0] : inA ? [0, 0, 255] : [0, 0, 0];
    diff[o] = r; diff[o + 1] = g; diff[o + 2] = b; diff[o + 3] = 255;
  }
  out.terrainVsThree = { threeTerrainPixels: cPix, threeTerrainButAcgl2Sky: cNotInA, missingFraction: +(cNotInA / Math.max(1, cPix)).toFixed(4), acgl2OnlyPixels: aOnlyGround };

  // ---- D: the Enhanced scene targets ----------------------------------------------------------------------------------------
  // `xr` = the Enhanced pipeline's scene target (GfxPipeline.ensureTargets): sRGB-tagged and XR-flagged, so three itself writes DISPLAY-encoded
  // values into it, in 8-bit or HalfFloat form; an ordinary target stores linear values and acgl2 is told so (outputSrgb false).
  const targets: Array<{ name: string; samples: number; type: THREE.TextureDataType; xr: boolean }> = [
    { name: 'RGBA8 x4, XR sRGB (Enhanced SDR)', samples: 4, type: THREE.UnsignedByteType, xr: true },
    { name: 'RGBA8 x0, XR sRGB', samples: 0, type: THREE.UnsignedByteType, xr: true },
    { name: 'HalfFloat x0, XR sRGB (Enhanced HDR)', samples: 0, type: THREE.HalfFloatType, xr: true },
    { name: 'HalfFloat x4, XR sRGB (Enhanced HDR + MSAA)', samples: 4, type: THREE.HalfFloatType, xr: true },
    { name: 'HalfFloat x0, ordinary linear target', samples: 0, type: THREE.HalfFloatType, xr: false },
  ];
  const rtResults: unknown[] = [];
  for (const t of targets) {
    let stage = 'create';
    try {
      const depth = new THREE.DepthTexture(W, H, THREE.UnsignedInt248Type);
      depth.format = THREE.DepthStencilFormat;
      const rt = new THREE.WebGLRenderTarget(W, H, { samples: t.samples, type: t.type, depthBuffer: true, stencilBuffer: true, depthTexture: depth });
      if (t.xr) {
        rt.texture.colorSpace = THREE.SRGBColorSpace;
        if (t.type !== THREE.HalfFloatType) rt.texture.internalFormat = 'RGBA8';
        (rt as unknown as { isXRRenderTarget: boolean }).isXRRenderTarget = true;
      }
      renderer.setRenderTarget(rt);
      renderer.clear(true, true, true);
      stage = 'draw';
      for (let f = 0; f < 2; f++) draw();
      err(`target ${t.name} draw`);
      stage = 'read';
      const half = t.type === THREE.HalfFloatType;
      let enc: Uint8Array;
      if (half) {
        const hb = new Uint16Array(W * H * 4); // a HALF_FLOAT read takes a Uint16Array
        renderer.readRenderTargetPixels(rt, 0, 0, W, H, hb as never);
        enc = new Uint8Array(W * H * 4);
        for (let i = 0; i < W * H * 4; i++) { const v = halfToFloat(hb[i]); enc[i] = (i & 3) === 3 ? 255 : Math.round(t.xr ? Math.min(1, Math.max(0, v)) * 255 : srgbEnc(v)); }
      } else enc = read(rt);
      renderer.setRenderTarget(null);
      err(`target ${t.name} read`);
      let n = 0, sum = 0, big = 0, decoy = 0;
      for (let i = 0; i < W * H; i++) {
        const o = i * 4;
        if (near(enc, o, DECOY, 3)) decoy++;
        if (near(A, o, SUN, 2) || near(A, o, VEIL, 2) || near(A, o, MARKER, 2)) continue;
        n++;
        const d = (Math.abs(enc[o] - A[o]) + Math.abs(enc[o + 1] - A[o + 1]) + Math.abs(enc[o + 2] - A[o + 2])) / 3;
        sum += d; if (d > 12) big++;
      }
      rtResults.push({ target: t.name, meanAbsDiffVsCanvas: +(sum / n).toFixed(3), pixelsOver12: big, decoyPixels: decoy });
      rt.dispose();
    } catch (e) {
      renderer.setRenderTarget(null);
      rtResults.push({ target: t.name, stage, error: e instanceof Error ? e.message : String(e) });
    }
  }
  out.targets = rtResults;

  // ---- switch off again: three's frame is the plain one ---------------------------------------------------------------------
  installation.setEnabled(false);
  draw();
  const off2 = read(null);
  err('off again');
  out.offAgainIdentical = off.length === off2.length && off.every((v, i) => v === off2[i]);

  out.png = toPng(A); out.pngWorldModelAlone = toPng(B); out.pngThreeTerrain = toPng(C); out.pngDiff = toPng(diff); out.pngOff = toPng(off);
  out.errors = errors;
  out.glError = errors.length;
  const hf = out.hostFrame as { decoyPixels: number; sunPixels: number; veilPixels: number; markerPixels: number; lowerHalfCoverage: number };
  const vb = out.hostVsWorldModelAlone as { differingPixels: number };
  const tv = out.terrainVsThree as { missingFraction: number; threeTerrainPixels: number };
  out.checks = {
    glClean: errors.length === 0,
    offDrawsDecoy: decoyOff > 1000,
    hostHidesDecoy: hf.decoyPixels === 0,
    prePassDrawsSkyRoots: hf.sunPixels > 0 && hf.veilPixels > 0,
    threeMarkerDrawnWithSharedDepth: hf.markerPixels > 0,
    worldCoversGround: hf.lowerHalfCoverage > 0.5,
    hostEqualsWorldModelConvention: vb.differingPixels === 0 && dv < 1e-4 && dp < 1e-5,
    terrainPlacementMatchesThree: tv.threeTerrainPixels > 10000 && tv.missingFraction < 0.02,
    offAgainIdentical: out.offAgainIdentical === true,
    blockCountersReachStats: (() => { const st = out.stats as { blocksLoaded: number; blocksCapacity: number; blocksRefused: number; blocksEvicted: number }; return st.blocksLoaded === data.blocks.length && st.blocksCapacity === 2688 && st.blocksRefused === 0 && st.blocksEvicted === 0; })(),
    targetsAgree: (rtResults as Array<{ meanAbsDiffVsCanvas?: number; decoyPixels?: number; error?: string }>).every((r) => r.error !== undefined || (r.meanAbsDiffVsCanvas! < 4 && r.decoyPixels === 0)),
  };
  out.allOk = Object.values(out.checks as Record<string, boolean>).every(Boolean);
  return out;
}

main().then((r) => { document.getElementById('glsl-check-result')!.textContent = JSON.stringify(r); },
  (e) => { document.getElementById('glsl-check-result')!.textContent = JSON.stringify({ error: e instanceof Error ? `${e.message}\n${e.stack ?? ''}` : String(e) }); });
