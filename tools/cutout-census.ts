/**
 * cutout-census - how many distinct "cut-out batch" classes, and how many draws a one-BatchedMesh-per-class batch would remove, for the
 * creatures a perf-lab scenario spawns. Node only, no GPU, no server: the creatures are built through the client's own path
 * (ServerObjectManager.createObject, as tools/bench-creature-walk.ts does) from the scenario's population stands.
 *
 *   npx tsx tools/cutout-census.ts [ml-fight-replay | ml-fight-replay-x2] [--ldd N] [--json out.json]
 *
 * Candidate predicate and classes: tools/lib/cutout-census-lib.ts (the runtime admission itself). `runtime` then runs the real
 * ObjectBatchRegistry (dreamweave/perf/objectBatch, the cut-out batch wired, its gate held open as on an Enhanced tier) over the same
 * objects for one frame and reports what it batched: `drawsAfter` is one draw per material-keyed class. Every creature is counted whatever its distance (no frustum cull), so
 * the figure is the "all creatures in view" upper bound; natural spawns at the site are not in the scenario and are not counted.
 * Positions: a stand's spot is the stand plus 5 m along its heading (SpawnStand doc); the counts do not depend on them (creatures are far
 * inside the degrade distance), only the camera-near LOD does.
 *
 * Needs the client dats: ACJS_DAT_DIR (the folder that holds client_portal.dat and client_cell_1.dat), else `<repo>/dat`.
 */
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { writeFileSync } from 'node:fs';
import type * as THREE from 'three';
import { createVirtualClock } from './lib/draw-census-lib.ts';
import { SUBPALETTES, WEENIES } from './lib/ml-fight-pack.ts';
import { loadScenario, parseTeleport } from './lib/perf-scenario.ts';
import { classifyMesh, newTotals, summarize, tally } from './lib/cutout-census-lib.ts';

const REPO = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const argv = process.argv.slice(2);
const SCENARIO = argv.find((a, i) => !a.startsWith('--') && argv[i - 1] !== '--json' && argv[i - 1] !== '--ldd') ?? 'ml-fight-replay';
const JSON_OUT = argv.includes('--json') ? argv[argv.indexOf('--json') + 1] : '';
/** `--ldd N`: the landblock draw distance of the census world (default 1); the order guard sees the statics and scenery it loads. */
const LDD = argv.includes('--ldd') ? Number(argv[argv.indexOf('--ldd') + 1]) : 1;
const log = console.log.bind(console);
console.log = () => {};
console.warn = () => {};

const { TIER_ROWS } = await import('../packages/renderer/src/dreamweave/gfx/qualityTiers.js');
const { assembleCensusWorld, openCensusDats } = await import('./lib/draw-census/world.js');
const { placeCamera } = await import('./lib/draw-census/frame.js');
const { ServerObjectManager } = await import('../packages/renderer/src/world/ServerObjectManager.js');
const { setElidePartsOverride } = await import('../packages/renderer/src/dreamweave/perf/perfSwitch.js');
const { ObjectBatchRegistry } = await import('../packages/renderer/src/dreamweave/perf/objectBatch/ObjectBatchRegistry.js');
const { ClipOrderGuard } = await import('../packages/renderer/src/dreamweave/perf/objectBatch/clipOrderGuard.js');
const { clipBandOrderFreeSlot } = await import('../packages/renderer/src/dreamweave/perf/objectBatch/eligibility.js');
const { CLIP_LIST_RENDER_ORDER } = await import('../packages/renderer/src/models/MaterialFactory.js');
const { takeCutoutBatchStats } = await import('../packages/renderer/src/dreamweave/perf/cutoutBatch.js');

const sc = loadScenario(SCENARIO);
const tier = (TIER_ROWS as Record<string, Record<string, unknown>>)[sc.preset ?? 'high'];
const PLAYER = { cell: 0x15b3002e, x: 131.68, y: 140.6, z: 20.28, heading: sc.heading };
const wire8 = (v: number): number => Math.floor(v / 8) * 8;

interface Spot { wcid: number; cell: number; x: number; y: number; z: number }
const spots: Spot[] = [];
for (const entry of sc.population?.spawn ?? []) {
  for (const st of entry.stands ?? []) {
    const t = parseTeleport(st.teleloc);
    const h = (st.heading * Math.PI) / 180;
    spots.push({ wcid: entry.wcid, cell: t.cell, x: t.x + 5 * Math.sin(h), y: t.y + 5 * Math.cos(h), z: t.z });
  }
}

const clock = createVirtualClock();
clock.install();
const dats = openCensusDats(process.env.ACJS_DAT_DIR || join(REPO, 'dat'));
setElidePartsOverride(true);
const world = assembleCensusWorld(dats, {
  blockX: 0x15, blockY: 0xb3, ldd: LDD, degMul: 1, timeOfDay: 0.8647, dayGroup: 14,
  degrade: { degradeDistance: tier.degradeDistance as number, adaptiveDegradeBias: tier.adaptiveDegradeBias as number, adaptiveDegrade: tier.adaptiveDegrade as boolean },
  buildingDetailTextures: tier.buildingDetailTextures as boolean,
});
const som = new ServerObjectManager(world.setupModelRenderer, world.appearanceManager, world.sceneManager.scene);
som.setPortalDb(world.dats.portalDb);

function createData(s: Spot, i: number): Record<string, unknown> {
  const w = WEENIES[s.wcid];
  if (!w) throw new Error(`no weenie row for ${s.wcid}`);
  const yaw = Math.atan2(PLAYER.x - s.x, PLAYER.y - s.y);
  const half = -yaw / 2;
  const subPalettes = (SUBPALETTES[s.wcid] ?? []).map(([paletteId, offset, length]) => ({ paletteId, offset: wire8(offset), length: wire8(length) }));
  return {
    guid: 0x80000100 + i, name: `creature_${s.wcid}_${i}`, pluralName: '', weenieClassId: s.wcid, itemType: 16,
    position: { landblock: s.cell, x: s.x, y: s.y, z: s.z, rw: Math.cos(half), rx: 0, ry: 0, rz: Math.sin(half) },
    setupId: w.setup, peTableId: w.pe, motionTableId: w.mtable, iconId: 0, physicsState: w.state, objectDescFlags: 4,
    radarColor: 0, radarBehavior: 4, basePalette: w.palette, subPalettes, textureChanges: [], animPartChanges: [],
    containerId: 0, wielderId: 0, currentWieldedLocation: 0, parentLocation: 0, physicsParentId: 0, validLocations: 0,
    stackSize: 0, maxStackSize: 0, value: 0, burden: 0, uiEffects: 0, usable: 1, useRadius: 0.6, combatUse: 0,
    itemsCapacity: 0, containersCapacity: 0, velocityX: 0, velocityY: 0, velocityZ: 0, omegaX: 0, omegaY: 0, omegaZ: 0,
    soundTableId: w.stable, objScale: w.scale, translucency: 0, defaultScript: 0, defaultScriptIntensity: 0,
    iconOverlayId: 0, iconUnderlayId: 0, monarchGuid: 0, hookType: 0, hookItemTypes: 0, houseOwnerId: 0, cooldownId: 0,
    cooldownDuration: 0, petOwner: 0, structure: 0, maxStructure: 0, materialType: 0, targetType: 0, placement: 0,
    initialMotion: { movementType: 0, autonomous: false, motionFlags: 0, styleIndex: 61, forwardCommand: 3, sidestepCommand: 0, turnCommand: 0, forwardSpeed: 1, sidestepSpeed: 1, turnSpeed: 1, actions: [] },
    timestamps: [0, 0, 0, 0, 0, 0, 0, 0, 0],
  };
}

const blockBase = (cell: number): { x: number; z: number } => ({ x: ((cell >>> 24) & 0xff) * 192, z: ((cell >>> 16) & 0xff) * 192 });
const pb = blockBase(PLAYER.cell);
for (const [i, s] of spots.entries()) som.createObject(createData(s, i) as never);
placeCamera(world, { kind: 'rig', x: pb.x + PLAYER.x, z: pb.z + PLAYER.y, yaw: (PLAYER.heading * Math.PI) / 180 }, PLAYER.z);
const cam = world.sceneManager.camera;
cam.updateMatrixWorld(true);
const THREE_ = await import('three');
const viewer = new THREE_.Vector3(); cam.getWorldPosition(viewer);
for (let i = 0; i < 90; i++) {
  clock.advance(1000 / 60);
  som.updateAnimations(1 / 60);
  world.degradeLod.tick(1 / 60);
  world.degradeLod.updateParts(viewer, world.sceneManager.scene);
  world.sceneManager.scene.updateMatrixWorld();
}

const totals = newTotals();
let hiddenMeshes = 0;
const perSetup = new Map<number, { candidates: number; meshes: number }>();
const objs = [...som.getAllObjects().values()].filter((o) => o.mesh);
for (const o of objs) {
  const root = o.mesh as THREE.Object3D;
  const ps = perSetup.get(o.setupId >>> 0) ?? { candidates: 0, meshes: 0 };
  perSetup.set(o.setupId >>> 0, ps);
  const walk = (n: THREE.Object3D, groupOrderOk: boolean): void => {
    // An invisible node hides its subtree (an unused LOD level, an elided part): it submits no draw, so it is counted apart.
    if (!n.visible) { n.traverse((d) => { if ((d as THREE.Mesh).isMesh) hiddenMeshes++; }); return; }
    if ((n as THREE.Mesh).isMesh) {
      const c = classifyMesh(n as THREE.Mesh, groupOrderOk);
      tally(totals, c);
      ps.meshes++;
      if (c.category === 'cutout-candidate') ps.candidates++;
    }
    const ok = groupOrderOk && (!(n as THREE.Group).isGroup || n.renderOrder === 0);
    for (const ch of n.children) walk(ch, ok);
  };
  walk(root, true);
}
const cand = summarize(totals.candidateClasses);
const nomap = summarize(totals.noMapClasses);
// Every material shared across creatures by identity: the same predicate keyed by material alone (geometry ignored), for the sensitivity of the key.
const matOnly = new Set([...totals.candidateClasses.keys()].map((k) => k.split('|')[0]));
// The real registry over the same objects, the cut-out gate open (Enhanced tiers), with both order guards as installObjectBatch wires
// them: the walk (server-object parts) and ClipOrderGuard, backfilled from the census world scene (statics, scenery, cells built above).
const guard = new ClipOrderGuard();
guard.backfill(world.sceneManager.scene);
const registry = new ObjectBatchRegistry({
  scene: world.sceneManager.scene, roots: () => objs, isActive: () => true,
  materialBatch: { switchOn: () => true, clipExact: () => true, foreignClipConflict: (members) => guard.conflict(world.sceneManager.scene, cam, members), foreignTracked: () => guard.tracked },
});
takeCutoutBatchStats();
const FRAMES = 30;
for (let i = 0; i < FRAMES; i++) {
  clock.advance(1000 / 60);
  som.updateAnimations(1 / 60);
  world.sceneManager.scene.updateMatrixWorld();
  registry.beginFrame();
}
const perFrame = takeCutoutBatchStats();
const rs = registry.stats();
/** A mesh's identity for the report: its ancestor names and the surface / gfxobj ids its material and nodes carry. */
const describe = (m: THREE.Mesh): Record<string, unknown> => {
  const chain: string[] = [];
  for (let p: THREE.Object3D | null = m; p && p !== world.sceneManager.scene; p = p.parent) chain.push(p.name || p.type);
  const mat = (Array.isArray(m.material) ? m.material : [m.material]).map((x) => ({
    transparent: x.transparent, depthWrite: x.depthWrite, alphaTest: x.alphaTest, blending: x.blending, ud: Object.keys(x.userData ?? {}),
  }));
  const wp = new THREE_.Vector3(); m.getWorldPosition(wp);
  return { chain: chain.join(' < '), instanced: (m as THREE.InstancedMesh).isInstancedMesh === true, count: (m as THREE.InstancedMesh).count ?? 1,
    distance: +wp.distanceTo(viewer).toFixed(1), materials: mat };
};
const foreign: THREE.Mesh[] = [];
guard.conflicting(world.sceneManager.scene, cam, foreign);
const walkHits: Array<Record<string, unknown>> = [];
for (const o of objs) {
  (o.mesh as THREE.Object3D).traverseVisible((n) => {
    const m = n as THREE.Mesh;
    if (m.isMesh && m.renderOrder === CLIP_LIST_RENDER_ORDER && !clipBandOrderFreeSlot(m.material)) walkHits.push({ setup: `0x${(o.setupId >>> 0).toString(16)}`, ...describe(m) });
  });
}
const otherTransparent: Array<Record<string, unknown>> = [];
for (const o of objs) {
  (o.mesh as THREE.Object3D).traverseVisible((n) => {
    const m = n as THREE.Mesh;
    if (m.isMesh && classifyMesh(m, true).category === 'other-transparent') otherTransparent.push({ setup: `0x${(o.setupId >>> 0).toString(16)}`, renderOrder: m.renderOrder, ...describe(m) });
  });
}
const guards = {
  frames: FRAMES, perFrame: { clipInstances: perFrame.clipInstances / FRAMES, plainInstances: perFrame.plainInstances / FRAMES },
  clipDrawingFraction: perFrame.clipDrawingFrames / FRAMES, walkConflictFrames: rs.clipConflictFrames, foreignConflictFrames: rs.clipForeignConflictFrames,
  foreignTracked: guard.tracked, foreignInView: foreign.length, foreignGuard: guard.diagnostics(), foreignMeshes: foreign.slice(0, 20).map(describe), walkMeshes: walkHits.slice(0, 20), otherTransparent: otherTransparent.slice(0, 20),
};
const runtime = {
  clipClasses: rs.clipClasses, clipBatched: rs.clipBatched, clipBatchedVisible: rs.clipBatchedVisible, clipDrawing: rs.clipDrawing,
  plainClasses: rs.plainClasses, plainBatchedVisible: rs.plainBatchedVisible,
  arrayBatched: rs.batched - rs.clipBatched - rs.plainBatchedVisible, refused: rs.refused,
  drawsBefore: rs.clipBatchedVisible + rs.plainBatchedVisible, drawsAfter: rs.clipClasses + rs.plainClasses,
};
registry.dispose();
const out = {
  scenario: SCENARIO, creatures: objs.length, visibleMeshes: totals.meshes, hiddenMeshes, byCategory: totals.byCategory, refusals: totals.refusals,
  cutout: { ...cand, distinctMaterials: matOnly.size, drawsAfter: cand.classes },
  opaqueNoMapWouldJoin: nomap,
  runtime,
  guards,
  perSetup: [...perSetup].map(([s, v]) => ({ setup: `0x${s.toString(16).toUpperCase().padStart(8, '0')}`, ...v })),
};
console.log = log;
log(JSON.stringify(out, null, 1));
if (JSON_OUT) writeFileSync(JSON_OUT, JSON.stringify(out, null, 1));
process.exit(0);
