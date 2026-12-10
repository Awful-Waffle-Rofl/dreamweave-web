/**
 * Node measurement of the terrain overlay pool's CPU side while landblocks stream (perf/draw-merge): flush time per landblock add / swap,
 * the array build work (rebuild count, bytes copied), the draw and triangle counts after frustum culling, for the pool with the texture
 * array merge off and on. No GPU: it measures what the pool does on the main thread, not the GL upload (that scales with the bytes
 * reported here).
 *
 *   npx tsx tools/probe-overlay-array-streaming.ts [--blocks 49] [--tex 512] [--cluster 0,4,2,1]
 *
 * `--cluster` lists the group cluster sizes (landblocks per side; 0 = one group for the whole world) to run for the merge-on pool. The
 * pool must expose `setGroupCluster(n)` for a nonzero size; a pool without it runs only the size 0 row.
 */
import * as THREE from 'three';
import { OverlayMergePool, type PooledOverlayBucket } from '../packages/renderer/src/terrain/OverlayMergePool.js';
import { overlayArrayWork } from '../packages/renderer/src/terrain/OverlayArrayMerge.js';
import { textureSamplerPrefs } from '../packages/renderer/src/models/TextureSamplerPrefs.js';
import { applyRetailLighting } from '../packages/renderer/src/models/RetailLighting.js';

function arg(name: string, def: string): string {
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 && process.argv[i + 1] ? process.argv[i + 1] : def;
}
const GRID = Math.round(Math.sqrt(Number(arg('blocks', '81'))));
const TEX = Number(arg('tex', '512'));
const CLUSTERS = arg('cluster', '0').split(',').map(Number);
const LB = 192;
const FAR = Number(arg('far', '500'));

let seed = 12345;
const rnd = (): number => { seed = (seed * 1664525 + 1013904223) >>> 0; return seed / 4294967296; };

const mapTex: THREE.DataTexture[] = [];
const alphaTex: THREE.DataTexture[] = [];
function texture(size: number, isAlpha: boolean): THREE.DataTexture {
  const data = new Uint8Array(size * size * 4);
  for (let i = 0; i < data.length; i += 4) { data[i] = rnd() * 255; data[i + 1] = rnd() * 255; data[i + 2] = rnd() * 255; data[i + 3] = 255; }
  const t = new THREE.DataTexture(data, size, size, THREE.RGBAFormat);
  t.generateMipmaps = !isAlpha;
  t.minFilter = isAlpha ? THREE.LinearFilter : THREE.LinearMipmapLinearFilter;
  t.magFilter = THREE.LinearFilter;
  t.wrapS = t.wrapT = isAlpha ? THREE.ClampToEdgeWrapping : THREE.RepeatWrapping;
  t.channel = isAlpha ? 0 : 1;
  t.needsUpdate = true;
  return t;
}
for (let i = 0; i < 14; i++) mapTex.push(texture(TEX, false));
for (let i = 0; i < 8; i++) alphaTex.push(texture(TEX / 2, true));

interface Key { id: string; rank: number; road: boolean; cx: number; cy: number; r: number; map: THREE.DataTexture; alpha: THREE.DataTexture; material: THREE.MeshLambertMaterial }
const KEYS: Key[] = [];
for (let rank = 0; rank < 4; rank++) {
  for (let k = 0; k < 14; k++) {
    const map = mapTex[(rank * 3 + k) % mapTex.length];
    const alpha = alphaTex[(k * 2 + rank) % alphaTex.length];
    const material = applyRetailLighting(new THREE.MeshLambertMaterial({ map, alphaMap: alpha, transparent: true, depthWrite: false, polygonOffset: true, polygonOffsetFactor: -2, polygonOffsetUnits: -2 }), 'landscape');
    KEYS.push({ id: `b${rank}_${k}`, rank, road: false, cx: rnd() * GRID, cy: rnd() * GRID, r: 0.8 + rnd() * 1.4, map, alpha, material });
  }
}
for (let k = 0; k < 3; k++) {
  const map = mapTex[10 + k];
  const alpha = alphaTex[k];
  const material = applyRetailLighting(new THREE.MeshLambertMaterial({ map, alphaMap: alpha, transparent: true, depthWrite: false, polygonOffset: true, polygonOffsetFactor: -1, polygonOffsetUnits: -1 }), 'landscape');
  KEYS.push({ id: `r${k}`, rank: 10 + k, road: true, cx: GRID / 2, cy: GRID / 2, r: GRID, map, alpha, material });
}

/** A landblock's buckets (a seeded subset of the keys, 6-40 quads each) at grid cell (gx, gy). */
function blockBuckets(gx: number, gy: number): Map<string, PooledOverlayBucket> {
  const out = new Map<string, PooledOverlayBucket>();
  for (const key of KEYS) {
    // A key is spatially clustered (a terrain type or alpha map occupies a patch of the world), like the real buckets.
    if (Math.hypot(gx + 0.5 - key.cx, gy + 0.5 - key.cy) > key.r || rnd() < 0.15) continue;
    const quads = 6 + Math.floor(rnd() * 34);
    const verts: number[] = [], uvs: number[] = [], indices: number[] = [];
    for (let q = 0; q < quads; q++) {
      const x = gx * LB + (q % 8) * 24, z = gy * LB + Math.floor(q / 8) * 24;
      verts.push(x, 0, z, x + 24, 0, z, x, 0, z + 24, x + 24, 0, z + 24);
      uvs.push(0, 1, 1, 1, 0, 0, 1, 0);
      const b = q * 4;
      indices.push(b, b + 2, b + 1, b + 1, b + 2, b + 3);
    }
    out.set(key.id, {
      verts, uvs, indices, quadCount: quads, material: key.material, layer: key.rank, rank: key.rank,
      name: key.road ? 'roadmerge' : 'blendmerge',
      array: { map: key.map, alpha: key.alpha, hook: key.road ? null : { terrainType: 1, role: 'blend', coarse: false } },
    } as PooledOverlayBucket);
  }
  return out;
}

const fileId = (gx: number, gy: number): number => ((gx & 255) << 24) | ((gy & 255) << 16) | 0xffff;
const pct = (a: number[], p: number): number => { const s = [...a].sort((x, y) => x - y); return s[Math.min(s.length - 1, Math.floor(s.length * p))]; };
const fmt = (n: number): string => n.toFixed(2);

/** Draws and triangles of what a 70 degree camera at the grid centre looking along +x would submit after three's bounding-sphere test. */
function cullCounts(pool: OverlayMergePool, headingDeg: number, far: number): { draws: number; tris: number; allDraws: number; allTris: number } {
  const cam = new THREE.PerspectiveCamera(70, 16 / 9, 0.5, far);
  cam.position.set(GRID * LB / 2, 3, GRID * LB / 2);
  const h = headingDeg * Math.PI / 180;
  cam.lookAt(cam.position.x + Math.cos(h) * 100, 3, cam.position.z + Math.sin(h) * 100);
  cam.updateMatrixWorld(true);
  const fr = new THREE.Frustum().setFromProjectionMatrix(new THREE.Matrix4().multiplyMatrices(cam.projectionMatrix, cam.matrixWorldInverse));
  let draws = 0, tris = 0, allDraws = 0, allTris = 0;
  for (const m of pool.meshes) {
    const t = (m.geometry.getIndex()!.count) / 3;
    allDraws++; allTris += t;
    if (!m.geometry.boundingSphere) m.geometry.computeBoundingSphere();
    if (fr.intersectsSphere(m.geometry.boundingSphere!)) { draws++; tris += t; }
  }
  return { draws, tris, allDraws, allTris };
}

function run(label: string, merge: boolean, cluster: number): void {
  seed = 777;
  const scene = new THREE.Scene();
  const pool = new OverlayMergePool(scene);
  pool.setFrustumCull(true, null);
  const p = pool as unknown as { setGroupCluster?: (n: number) => void };
  if (cluster > 0) {
    if (!p.setGroupCluster) { console.log(`${label}: pool has no setGroupCluster, skipped`); return; }
    p.setGroupCluster(cluster);
  }
  pool.setArrayMerge(merge);
  const w0 = { ...overlayArrayWork };
  const stream: number[] = [];
  for (let gy = 0; gy < GRID; gy++) for (let gx = 0; gx < GRID; gx++) {
    const bk = blockBuckets(gx, gy);
    const t0 = performance.now();
    pool.addBlock(fileId(gx, gy), bk);
    pool.flush();
    stream.push(performance.now() - t0);
  }
  const wStream = { rebuilds: overlayArrayWork.rebuilds - w0.rebuilds, mb: (overlayArrayWork.bytesCopied - w0.bytesCopied) / 1048576 };
  // Steady state: slide the window one column (drop the west column, add an east one), one block per flush, as a walking player streams.
  const w1 = { ...overlayArrayWork };
  const swap: number[] = [];
  for (let step = 0; step < 3; step++) for (let gy = 0; gy < GRID; gy++) {
    const gxOld = step, gxNew = GRID + step;
    const bk = blockBuckets(gxNew, gy);
    const t0 = performance.now();
    pool.removeBlock(fileId(gxOld, gy));
    pool.addBlock(fileId(gxNew, gy), bk);
    pool.flush();
    swap.push(performance.now() - t0);
  }
  const wSwap = { rebuilds: overlayArrayWork.rebuilds - w1.rebuilds, mb: (overlayArrayWork.bytesCopied - w1.bytesCopied) / 1048576 };
  // A texture preference change (anisotropy slider): every array regroups when the merge is on.
  const t2 = performance.now();
  (textureSamplerPrefs as unknown as { notifyChanged(): void }).notifyChanged();
  const regroup = performance.now() - t2;
  const counts = [0, 90, 180, 270].map((h) => cullCounts(pool, h, FAR));
  const avg = (f: (c: typeof counts[number]) => number): number => counts.reduce((a, c) => a + f(c), 0) / counts.length;
  console.log(
    `${label.padEnd(18)} meshes=${String(pool.meshes.length).padStart(3)} ` +
    `stream: flush mean ${fmt(stream.reduce((a, b) => a + b, 0) / stream.length)} p95 ${fmt(pct(stream, 0.95))} max ${fmt(Math.max(...stream))} ms, rebuilds ${wStream.rebuilds}, copied ${fmt(wStream.mb)} MB | ` +
    `walk: flush mean ${fmt(swap.reduce((a, b) => a + b, 0) / swap.length)} p95 ${fmt(pct(swap, 0.95))} max ${fmt(Math.max(...swap))} ms, rebuilds ${wSwap.rebuilds}, copied ${fmt(wSwap.mb)} MB | ` +
    `regroup ${fmt(regroup)} ms | after cull (4 headings, ${FAR} m): draws ${fmt(avg((c) => c.draws))} of ${fmt(avg((c) => c.allDraws))}, tris ${Math.round(avg((c) => c.tris))} of ${Math.round(avg((c) => c.allTris))}`,
  );
  pool.clear();
}

console.log(`grid ${GRID}x${GRID} landblocks, map ${TEX}px x${mapTex.length}, alpha ${TEX / 2}px x${alphaTex.length}, ${KEYS.length} keys`);
run('per-key (off)', false, 0);
for (const c of CLUSTERS) run(c === 0 ? 'array merge on' : `merge on, cluster ${c}`, true, c);
