/**
 * bench-hover-pick - where the per-frame hover pick (ServerObjectManager.pickAtScreenPos, run every frame by
 * main.ts runHoverFind -> hoverWorldAt -> findUnderRay) spends its time, in the draw census world: Holtburg
 * (0xA9B4 park spot), the replayed server-object fixture, Classic at LDD 8, census headings h6-h8. Node only.
 *
 * Rays: `miss` (straight up from the camera: no object hit) and `hover` (camera to the nearest drawn server
 * object, 1 m above its origin). Timing is real time (process.hrtime), the census's virtual clock untouched.
 *
 *   --mode profile  per-frame counts (roots, nodes, meshes by kind, hidden meshes, sphere / box survivors,
 *                   triangles tested, hits) and interleaved component timings
 *   --mode ab       stock pickAtScreenPos vs the DreamWeave pre-filter, interleaved in blocks, with an
 *                   every-frame equality check of the result
 *
 *   NODE_OPTIONS=--max-old-space-size=6144 npx tsx tools/bench-hover-pick.ts --mode profile --ray miss
 */
import { readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { gunzipSync } from 'node:zlib';
import * as THREE from 'three';
import { createVirtualClock, headingYaw } from './lib/draw-census-lib.ts';

const REPO = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const argv = process.argv.slice(2);
const arg = (k: string, d: string): string => { const i = argv.indexOf(`--${k}`); return i >= 0 && argv[i + 1] ? argv[i + 1] : d; };
const MODE = arg('mode', 'profile');
const RAY = arg('ray', 'hover');
const FRAMES = Number(arg('frames', '200'));
const HEADINGS = arg('headings', '6,7,8').split(',').map(Number);
const LDD = Number(arg('ldd', '8'));
/** --cold: render the frame before each timed pick (one variant per frame, rotating), as the live loop does. */
const COLD = argv.includes('--cold');
/** --churn K: K visible roots get a child added and removed every frame (an effect attached and dropped) before the pick. */
const CHURN = Number(arg('churn', '0'));
if (RAY !== 'miss' && RAY !== 'hover') throw new Error('--ray miss|hover');

const log = console.log.bind(console);
console.log = () => {};
const PARK = { x: 32532, z: 34567 };
const FRAME_MS = 1000 / 60;
const now = (): bigint => process.hrtime.bigint();
const us = (t0: bigint): number => Number(now() - t0) / 1000;
const median = (a: number[]): number => { if (!a.length) return NaN; const s = [...a].sort((x, y) => x - y); return Math.round(s[Math.floor(s.length / 2)] * 10) / 10; };

const { TIER_ROWS } = await import('../packages/renderer/src/dreamweave/gfx/qualityTiers.js');
const { assembleCensusWorld, openCensusDats, installCensusGfx } = await import('./lib/draw-census/world.js');
const { frameStep, placeCamera, streamSettled, terrainHeightAt } = await import('./lib/draw-census/frame.js');
const { ServerObjectManager } = await import('../packages/renderer/src/world/ServerObjectManager.js');
const { rayMayHit } = await import('../packages/renderer/src/world/RaycastBroadPhase.js');
const { setPickPrefilterOverride, pickPrefilterStats } = await import('../packages/renderer/src/dreamweave/perf/pickRootPrefilter.js');

const tier = TIER_ROWS.classic as Record<string, unknown>;
const clock = createVirtualClock();
clock.install();
const world = assembleCensusWorld(openCensusDats(), {
  blockX: 0xa9, blockY: 0xb4, ldd: LDD, degMul: 1, timeOfDay: 0.5, dayGroup: 0,
  degrade: { degradeDistance: tier.degradeDistance as number, adaptiveDegradeBias: tier.adaptiveDegradeBias as number, adaptiveDegrade: tier.adaptiveDegrade as boolean },
  buildingDetailTextures: tier.buildingDetailTextures as boolean,
});
const scene = world.sceneManager.scene;
streamSettled(world, PARK.x, PARK.z, 0);
const feetY = terrainHeightAt(world, PARK.x, PARK.z);
const fixture = JSON.parse(gunzipSync(readFileSync(join(REPO, 'tests/fixtures/draw-census/a9b4-objects.json.gz'))).toString('utf8')) as { objects: unknown[] };
const som = new ServerObjectManager(world.setupModelRenderer, world.appearanceManager, scene);
som.setPortalDb(world.dats.portalDb);
for (const o of fixture.objects) som.createObject(o as never);
const gfx = installCensusGfx(world, 'classic', () => som);
const st = { playerX: PARK.x, playerZ: PARK.z, feetY, surfaceCellId: 0, objects: som };
const step = (): void => { clock.advance(FRAME_MS); frameStep(world, st, FRAME_MS / 1000); };
const raycaster = new THREE.Raycaster();
const camPos = new THREE.Vector3();
const target = new THREE.Vector3();
const camAt = (h: number): void => { placeCamera(world, { kind: 'rig', x: PARK.x, z: PARK.z, yaw: headingYaw(h, 12) }, feetY); };

/** Aim the ray for the current camera: straight up (miss) or at the nearest drawn server object (hover). */
function aim(): number {
  const cam = world.sceneManager.camera; cam.updateMatrixWorld(); cam.getWorldPosition(camPos);
  if (RAY === 'miss') { raycaster.set(camPos, new THREE.Vector3(0, 1, 0)); return 0; }
  let best = Infinity, pickG = 0;
  const frustum = new THREE.Frustum().setFromProjectionMatrix(new THREE.Matrix4().multiplyMatrices(cam.projectionMatrix, cam.matrixWorldInverse));
  for (const o of som.getAllObjects().values()) {
    const m = o.mesh; if (!m || !m.visible || o.uiHidden) continue;
    m.getWorldPosition(target); if (!frustum.containsPoint(target)) continue;
    const d = target.distanceTo(camPos); if (d < best) { best = d; pickG = o.guid; }
  }
  som.getAllObjects().get(pickG)!.mesh!.getWorldPosition(target); target.y += 1;
  raycaster.set(camPos, target.clone().sub(camPos).normalize());
  return pickG;
}

const MESH_RAYCAST = THREE.Mesh.prototype.raycast;
const kindOf = (o: THREE.Object3D): string => {
  const r = (o as THREE.Mesh).raycast;
  if (r === THREE.Object3D.prototype.raycast) return 'none';
  if (r === MESH_RAYCAST) return 'mesh';
  if (r === THREE.InstancedMesh.prototype.raycast) return 'instanced';
  if (r === THREE.SkinnedMesh.prototype.raycast) return 'skinned';
  if (r === THREE.Points.prototype.raycast) return 'points';
  if (r === THREE.Line.prototype.raycast) return 'line';
  if (r === THREE.Sprite.prototype.raycast) return 'sprite';
  return 'other';
};
const _inv = new THREE.Matrix4();
const _ray = new THREE.Ray();

/** The counts of one stock pick (no timing): what three visits and tests. */
function countPick(): Record<string, number> {
  const c: Record<string, number> = { roots: 0, rootsSkippedInvisible: 0, nodes: 0, nodesHiddenChain: 0, meshes: 0, hiddenMeshes: 0,
    sphereSurvivors: 0, hiddenSphereSurvivors: 0, boxTested: 0, boxSurvivors: 0, trianglesTested: 0, hits: 0, rootsWithHits: 0, rootsSphereSurvivor: 0 };
  const kinds: Record<string, number> = {};
  const walk = (o: THREE.Object3D, hidden: boolean, root: { any: boolean }): void => {
    c.nodes++; const h = hidden || !o.visible; if (h) c.nodesHiddenChain++;
    if (o.layers.test(raycaster.layers)) {
      const k = kindOf(o); if (k !== 'none') kinds[k] = (kinds[k] ?? 0) + 1;
      if (k === 'mesh') {
        const m = o as THREE.Mesh; c.meshes++; if (h) c.hiddenMeshes++;
        if (rayMayHit(m, raycaster)) {
          c.sphereSurvivors++; root.any = true; if (h) c.hiddenSphereSurvivors++;
          if (m.geometry.boundingBox) { c.boxTested++; _inv.copy(m.matrixWorld).invert(); _ray.copy(raycaster.ray).applyMatrix4(_inv); if (!_ray.intersectsBox(m.geometry.boundingBox)) return walkKids(o, h, root); }
          c.boxSurvivors++;
          const g = m.geometry; const n = g.index ? g.index.count : g.attributes.position.count; c.trianglesTested += Math.floor(Math.min(n, g.drawRange.count) / 3);
          const hits: THREE.Intersection[] = []; m.raycast(raycaster, hits); c.hits += hits.length;
        }
      }
    }
    walkKids(o, h, root);
  };
  const walkKids = (o: THREE.Object3D, h: boolean, root: { any: boolean }): void => { for (const ch of o.children) walk(ch, h, root); };
  for (const obj of som.getAllObjects().values()) {
    if (!obj.mesh) continue;
    if (!obj.mesh.visible) { c.rootsSkippedInvisible++; continue; }
    c.roots++; const r = { any: false }; const before = c.hits;
    walk(obj.mesh, false, r);
    if (r.any) c.rootsSphereSurvivor++; if (c.hits > before) c.rootsWithHits++;
  }
  for (const [k, v] of Object.entries(kinds)) c[`kind_${k}`] = v;
  return c;
}

/** Variant timings of the same work, each a subset of the stock pick. */
const pickWith = (on: boolean): unknown => { setPickPrefilterOverride(on); return som.pickAtScreenPos(raycaster); };
const variants: Record<string, () => unknown> = {
  stock: () => pickWith(false),
  /** Map iteration + visible check + Object3D recursion with layers.test, no raycast calls. */
  walkOnly: () => {
    let n = 0;
    const rec = (o: THREE.Object3D): void => { if (o.layers.test(raycaster.layers)) n++; const ch = o.children; for (let i = 0; i < ch.length; i++) rec(ch[i]); };
    for (const obj of som.getAllObjects().values()) { if (!obj.mesh || !obj.mesh.visible) continue; rec(obj.mesh); }
    return n;
  },
  /** walkOnly + the exact sphere test (rayMayHit) per mesh: the broad phase three runs. */
  walkSphere: () => {
    let n = 0;
    const rec = (o: THREE.Object3D): void => { if (o.layers.test(raycaster.layers) && rayMayHit(o, raycaster)) n++; const ch = o.children; for (let i = 0; i < ch.length; i++) rec(ch[i]); };
    for (const obj of som.getAllObjects().values()) { if (!obj.mesh || !obj.mesh.visible) continue; rec(obj.mesh); }
    return n;
  },
  /** stock minus the per-root array allocation and sort: one shared array, intersect() recursion. */
  sharedArray: () => {
    const arr: THREE.Intersection[] = [];
    for (const obj of som.getAllObjects().values()) { if (!obj.mesh || !obj.mesh.visible) continue; arr.length = 0; raycaster.intersectObject(obj.mesh, true, arr); }
    return arr.length;
  },
};
if (argv.includes('--probe')) {
  /** cache-cold probe: two walks back to back (cold + warm), and the per-root array-free stock order */
  variants.walkTwice = () => { variants.walkOnly(); return variants.walkOnly(); };
  variants.stockTwice = () => { variants.stock(); return variants.stock(); };
}
if (argv.includes('--proto')) {
  const BASE_RAYCAST = THREE.Object3D.prototype.raycast;
  /** stock's per-root update, run only for roots the pre-test keeps */
  const stockRoot = (obj: { mesh: THREE.Object3D }, best: { obj: unknown; d: number }): void => {
    const hits = raycaster.intersectObject(obj.mesh, true);
    if (hits.length > 0 && hits[0].distance < best.d) { best.d = hits[0].distance; best.obj = obj; }
  };
  const mayHitRec = (o: THREE.Object3D): boolean => {
    if (o.raycast !== BASE_RAYCAST && o.layers.test(raycaster.layers) && rayMayHit(o, raycaster)) return true;
    const ch = o.children; for (let i = 0; i < ch.length; i++) if (mayHitRec(ch[i])) return true;
    return false;
  };
  variants.recurseProto = () => {
    const best = { obj: null as unknown, d: Infinity };
    for (const obj of som.getAllObjects().values()) { if (!obj.mesh || !obj.mesh.visible) continue; if (mayHitRec(obj.mesh)) stockRoot(obj as never, best); }
    return best.obj;
  };
  const flatAll = new Map<THREE.Object3D, THREE.Object3D[]>();
  const flatMesh = new Map<THREE.Object3D, THREE.Object3D[]>();
  const flatFor = (root: THREE.Object3D, meshesOnly: boolean): THREE.Object3D[] => {
    const cache = meshesOnly ? flatMesh : flatAll;
    let l = cache.get(root);
    if (!l) { l = []; root.traverse((o) => { if (!meshesOnly || o.raycast !== BASE_RAYCAST) l!.push(o); }); cache.set(root, l); }
    return l;
  };
  const flatVariant = (meshesOnly: boolean) => () => {
    const best = { obj: null as unknown, d: Infinity };
    for (const obj of som.getAllObjects().values()) {
      if (!obj.mesh || !obj.mesh.visible) continue;
      const l = flatFor(obj.mesh, meshesOnly);
      for (let i = 0; i < l.length; i++) { const o = l[i]; if (o.raycast !== BASE_RAYCAST && o.layers.test(raycaster.layers) && rayMayHit(o, raycaster)) { stockRoot(obj as never, best); break; } }
    }
    return best.obj;
  };
  variants.flatAllProto = flatVariant(false);
  variants.flatMeshProto = flatVariant(true);
}
variants.prefilter = () => pickWith(true);
/** The pick as it was before it tested drawn meshes only: three's own recursive raycast, hidden subtrees included (same machine, same frame: the before/after of that change). */
variants.threeStock = () => {
  let best = Infinity;
  for (const obj of som.getAllObjects().values()) {
    if (!obj.mesh || !obj.mesh.visible) continue;
    const h = raycaster.intersectObject(obj.mesh, true)[0];
    if (h && h.distance < best) best = h.distance;
  }
  return best;
};
if (MODE === 'ab') for (const k of Object.keys(variants)) if (k !== 'stock' && k !== 'prefilter' && k !== 'threeStock') delete variants[k];

/** a plain traversal of the whole scene (every node touched once): a cache-evicting stand-in for render */
let touched = 0;
function touchScene(): void { scene.traverse((o) => { touched += o.matrixWorld.elements[12] > 0 ? 1 : 0; }); }
const churnRoots = [...som.getAllObjects().values()].filter((o) => o.mesh && o.mesh.visible).slice(0, CHURN).map((o) => o.mesh!);
const churnFx = churnRoots.map(() => new THREE.Object3D());
function churn(): void { for (let i = 0; i < churnRoots.length; i++) { churnRoots[i].add(churnFx[i]); churnRoots[i].remove(churnFx[i]); } }
const res: Record<string, number[]> = {};
for (const k of Object.keys(variants)) res[k] = [];
const counts: Record<string, number[]> = {};
let mismatches = 0, frames = 0;
const sameResult = (a: unknown, b: unknown): boolean => {
  const x = a as { obj: { guid: number }; distance: number } | null, y = b as typeof x;
  if (!x || !y) return x === y;
  return x.obj === y.obj && Object.is(x.distance, y.distance);
};

for (const h of HEADINGS) { camAt(h); for (let i = 0; i < 60; i++) { step(); world.sceneManager.render(); } }
const order = Object.keys(variants);
for (let rep = 0; rep < 3; rep++) {
  for (const h of HEADINGS) {
    camAt(h);
    for (let i = 0; i < 10; i++) step();
    const g = aim();
    for (let f = 0; f < FRAMES / 3; f++) {
      step(); scene.updateMatrixWorld();
      if (COLD) {
        // the live order: the frame's walk and render, then ONE pick (caches as the frame left them)
        if (!argv.includes('--norender')) { scene.matrixWorldAutoUpdate = false; world.sceneManager.render(); scene.matrixWorldAutoUpdate = true; }
        if (argv.includes('--touch')) touchScene();
        churn();
        const k = order[f % order.length];
        const t = now(); variants[k](); res[k].push(us(t));
        frames++;
        if (!sameResult(pickWith(false), pickWith(true))) mismatches++;
        continue;
      }
      if (MODE === 'profile' && f % 20 === 0) for (const [k, v] of Object.entries(countPick())) (counts[k] ??= []).push(v);
      // rotate the variant order each frame so none always runs first after the frame step
      const rot = f % order.length;
      let stockRes: unknown, preRes: unknown;
      for (let j = 0; j < order.length; j++) {
        const k = order[(j + rot) % order.length];
        const t = now(); const r = variants[k](); res[k].push(us(t));
        if (k === 'stock') stockRes = r; if (k === 'prefilter') preRes = r;
      }
      frames++;
      if (!sameResult(stockRes, preRes)) mismatches++;
      if (RAY === 'hover' && f === 0 && rep === 0) {
        const s = stockRes as { obj: { guid: number } } | null;
        log(`# heading ${h}: aimed 0x${g.toString(16)}, stock found ${s ? `0x${s.obj.guid.toString(16)}` : '-'}`);
      }
    }
  }
}
const m: Record<string, number> = {};
for (const [k, v] of Object.entries(res)) m[k] = median(v);
const cm: Record<string, number> = {};
for (const [k, v] of Object.entries(counts)) cm[k] = median(v);
gfx.installation.uninstall(); clock.uninstall();
const saving = Math.round((m.stock - m.prefilter) * 10) / 10;
log(JSON.stringify({ mode: MODE, ray: RAY, cold: COLD, churn: churnRoots.length, frames, mismatches, mediansUs: m, savingUs: saving, savingPct: Math.round(1000 * saving / m.stock) / 10, prefilterStats: pickPrefilterStats, counts: cm }, null, 1));
process.exit(0);
