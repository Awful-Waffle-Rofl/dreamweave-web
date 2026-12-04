/**
 * bench-part-skip - CPU cost of the DreamWeave nested part skip (scene/HiddenSubtreeMatrixSkip.ts) in the draw
 * census world: Holtburg (0xA9B4 park spot), the replayed server-object fixture, Classic at LDD 8, census headings
 * h6-h8 by default. Node only, no GPU: the stub renderer's GL calls are free, so what is timed is the JS the skip
 * changes.
 *
 * One process measures ONE arm (`--arm off`: the skip never turned on in this process, so no node was ever hooked;
 * `--arm on`: the shipped default). Per frame, in real time (process.hrtime, untouched by the census's virtual clock):
 *   walk   - scene.updateMatrixWorld()
 *   render - sceneManager.render() with the scene's matrix auto-update off for that call (projectObject, which reads
 *            every node's `visible`, and the stub draws)
 *   pick   - one ServerObjectManager.pickAtScreenPos, as the per-frame hover find does: `--ray miss` (straight up from
 *            the camera: no object hit) or `--ray hover` (camera to the nearest drawn server object with stale parts,
 *            1 m above its origin)
 * Prints one JSON line with medians (microseconds) per heading and overall. Run the arms alternately, several times.
 *   NODE_OPTIONS=--max-old-space-size=6144 npx tsx tools/bench-part-skip.ts --arm off --ray hover --frames 400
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
const ARM = arg('arm', 'on');
const RAY = arg('ray', 'hover');
const FRAMES = Number(arg('frames', '400'));
const HEADINGS = arg('headings', '6,7,8').split(',').map(Number);
const LDD = Number(arg('ldd', '8'));
if (ARM !== 'on' && ARM !== 'off') throw new Error('--arm on|off');
if (RAY !== 'miss' && RAY !== 'hover') throw new Error('--ray miss|hover');

const log = console.log.bind(console);
console.log = () => {};
const PARK = { x: 32532, z: 34567 };
const FRAME_MS = 1000 / 60;
const us = (t0: bigint): number => Number(process.hrtime.bigint() - t0) / 1000;
const median = (a: number[]): number => { const s = [...a].sort((x, y) => x - y); return s[Math.floor(s.length / 2)]; };

const { TIER_ROWS } = await import('../packages/renderer/src/dreamweave/gfx/qualityTiers.js');
const { assembleCensusWorld, openCensusDats, installCensusGfx } = await import('./lib/draw-census/world.js');
const { frameStep, placeCamera, streamSettled, terrainHeightAt } = await import('./lib/draw-census/frame.js');
const { setNestedPartSkip, skippedNestedNodeCount } = await import('../packages/renderer/src/scene/HiddenSubtreeMatrixSkip.js');
const { ServerObjectManager } = await import('../packages/renderer/src/world/ServerObjectManager.js');

const tier = TIER_ROWS.classic as Record<string, unknown>;
const clock = createVirtualClock();
clock.install();
const world = assembleCensusWorld(openCensusDats(), {
  blockX: 0xa9, blockY: 0xb4, ldd: LDD, degMul: 1, timeOfDay: 0.5, dayGroup: 0,
  degrade: { degradeDistance: tier.degradeDistance as number, adaptiveDegradeBias: tier.adaptiveDegradeBias as number, adaptiveDegrade: tier.adaptiveDegrade as boolean },
  buildingDetailTextures: tier.buildingDetailTextures as boolean,
});
const scene = world.sceneManager.scene;
setNestedPartSkip(scene, ARM === 'on');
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

/** Hidden descendants under a drawn root (what the skip leaves stale): picks the hover target. */
function hiddenUnder(root: THREE.Object3D): number {
  let n = 0;
  root.traverse((o) => { if (o !== root && !o.visible) n++; });
  return n;
}

if (arg('mode', 'arms') === 'ab') {
  // Interleaved in one process: blocks of BLOCK frames with the skip off then on, at each heading, after a warm-up.
  // Phase 1 runs off-only blocks BEFORE any node was ever hooked (render0), so the accessor's effect on render is
  // render(off, hooked) - render0.
  const BLOCK = 10;
  const res: Record<string, number[]> = { render0: [], walkOff: [], walkOn: [], renderOff: [], renderOn: [], pickOff: [], pickOn: [] };
  const camAt = (h: number): void => { placeCamera(world, { kind: 'rig', x: PARK.x, z: PARK.z, yaw: headingYaw(h, 12) }, feetY); };
  const rayFor = (): void => {
    const cam = world.sceneManager.camera; cam.updateMatrixWorld(); cam.getWorldPosition(camPos);
    if (RAY === 'miss') { raycaster.set(camPos, new THREE.Vector3(0, 1, 0)); return; }
    let best = Infinity, pickG = 0;
    const frustum = new THREE.Frustum().setFromProjectionMatrix(new THREE.Matrix4().multiplyMatrices(cam.projectionMatrix, cam.matrixWorldInverse));
    for (const o of som.getAllObjects().values()) {
      const m = o.mesh; if (!m || !m.visible || hiddenUnder(m) === 0) continue;
      m.getWorldPosition(target); if (!frustum.containsPoint(target)) continue;
      const d = target.distanceTo(camPos); if (d < best) { best = d; pickG = o.guid; }
    }
    som.getAllObjects().get(pickG)!.mesh!.getWorldPosition(target); target.y += 1;
    raycaster.set(camPos, target.clone().sub(camPos).normalize());
  };
  const frame = (walkKey: string, renderKey: string, pickKey: string): void => {
    step();
    let t = process.hrtime.bigint(); scene.updateMatrixWorld(); const w = us(t);
    scene.matrixWorldAutoUpdate = false; t = process.hrtime.bigint(); world.sceneManager.render(); const r = us(t); scene.matrixWorldAutoUpdate = true;
    t = process.hrtime.bigint(); som.pickAtScreenPos(raycaster); const p = us(t);
    if (walkKey) res[walkKey].push(w); res[renderKey].push(r); if (pickKey) res[pickKey].push(p);
  };
  setNestedPartSkip(scene, false);
  for (const h of HEADINGS) { camAt(h); for (let i = 0; i < 60; i++) { step(); world.sceneManager.render(); } }
  for (let rep = 0; rep < 3; rep++) for (const h of HEADINGS) { camAt(h); rayFor(); for (let i = 0; i < FRAMES / 4; i++) frame('', 'render0', ''); }
  for (let rep = 0; rep < 3; rep++) {
    for (const h of HEADINGS) {
      camAt(h); rayFor();
      for (let b = 0; b < FRAMES / (2 * BLOCK); b++) {
        setNestedPartSkip(scene, false); for (let i = 0; i < BLOCK; i++) frame('walkOff', 'renderOff', 'pickOff');
        setNestedPartSkip(scene, true); for (let i = 0; i < BLOCK; i++) frame('walkOn', 'renderOn', 'pickOn');
      }
    }
  }
  const m: Record<string, number> = {};
  for (const [k, v] of Object.entries(res)) m[k] = Math.round(median(v) * 10) / 10;
  gfx.installation.uninstall(); clock.uninstall();
  log(JSON.stringify({ mode: 'ab', ray: RAY, frames: FRAMES, medians: m,
    walkSave: Math.round((m.walkOff - m.walkOn) * 10) / 10, pickCost: Math.round((m.pickOn - m.pickOff) * 10) / 10,
    accessorCost: Math.round((m.renderOff - m.render0) * 10) / 10, renderOnVsOff: Math.round((m.renderOn - m.renderOff) * 10) / 10 }));
  process.exit(0);
}

const rows: Array<Record<string, number | string>> = [];
const all = { walk: [] as number[], render: [] as number[], pick: [] as number[], total: [] as number[] };
for (const h of HEADINGS) {
  placeCamera(world, { kind: 'rig', x: PARK.x, z: PARK.z, yaw: headingYaw(h, 12) }, feetY);
  for (let i = 0; i < 60; i++) { step(); world.sceneManager.render(); }
  const cam = world.sceneManager.camera;
  cam.updateMatrixWorld();
  cam.getWorldPosition(camPos);
  let hoverGuid = 0;
  if (RAY === 'miss') {
    raycaster.set(camPos, new THREE.Vector3(0, 1, 0));
  } else {
    let best = Infinity;
    const frustum = new THREE.Frustum().setFromProjectionMatrix(new THREE.Matrix4().multiplyMatrices(cam.projectionMatrix, cam.matrixWorldInverse));
    for (const o of som.getAllObjects().values()) {
      const m = o.mesh;
      if (!m || !m.visible || hiddenUnder(m) === 0) continue;
      m.getWorldPosition(target);
      if (!frustum.containsPoint(target)) continue;
      const d = target.distanceTo(camPos);
      if (d < best) { best = d; hoverGuid = o.guid; }
    }
    if (!hoverGuid) throw new Error(`heading ${h}: no drawn server object with hidden parts in view`);
    som.getAllObjects().get(hoverGuid)!.mesh!.getWorldPosition(target);
    target.y += 1;
    raycaster.set(camPos, target.clone().sub(camPos).normalize());
  }
  const r = { walk: [] as number[], render: [] as number[], pick: [] as number[], total: [] as number[] };
  let found = 0;
  for (let f = 0; f < FRAMES; f++) {
    step();
    let t = process.hrtime.bigint();
    scene.updateMatrixWorld();
    const walk = us(t);
    scene.matrixWorldAutoUpdate = false;
    t = process.hrtime.bigint();
    world.sceneManager.render();
    const render = us(t);
    scene.matrixWorldAutoUpdate = true;
    t = process.hrtime.bigint();
    const p = som.pickAtScreenPos(raycaster);
    const pick = us(t);
    if (p) found = p.obj.guid;
    r.walk.push(walk); r.render.push(render); r.pick.push(pick); r.total.push(walk + render + pick);
  }
  for (const k of ['walk', 'render', 'pick', 'total'] as const) all[k].push(...r[k]);
  rows.push({ heading: h, walk: median(r.walk), render: median(r.render), pick: median(r.pick), total: median(r.total),
    nestedSkipped: skippedNestedNodeCount(scene), hover: hoverGuid ? `0x${hoverGuid.toString(16)}` : '-', found: found ? `0x${found.toString(16)}` : '-' });
}
gfx.installation.uninstall();
clock.uninstall();
log(JSON.stringify({ arm: ARM, ray: RAY, frames: FRAMES, ldd: LDD, overall: { walk: median(all.walk), render: median(all.render), pick: median(all.pick), total: median(all.total) }, rows }));
process.exit(0);
