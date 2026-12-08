/**
 * bench-creature-walk - what a crowd of animated creatures costs in three's two per-frame scene-graph walks
 * (`Scene.updateMatrixWorld`, the render's `projectObject`), and the node census behind it. Node only, no GPU.
 *
 * The creatures are the ml-fight-replay pack (perf-lab/scenarios/ml-fight-replay.json, positions from
 * perf-lab/ml-fight-replay-spawncheck.json): 49 creatures of the four Setups 0x02000A43, 0x02000A95, 0x020008F9 and
 * 0x02000037, built through the client's own path (ServerObjectManager.createObject -> buildMesh -> SetupModelRenderer,
 * DegradeLod, ElidedParts, ObjectLights, the motion table's idle) in the draw census world (tools/lib/draw-census), with the
 * camera where the capture's camera was. The ObjDesc is what the local ace_world rows give these weenies: a base palette,
 * no sub-palettes, texture or part changes and no wielded items (weenie_properties_d_i_d 6; no anim_part or create_list rows).
 *
 *   npx tsx tools/bench-creature-walk.ts [--census] [--offscreen] [--turn [--hold 200] [--cycles 6]] [--frames 2000] [--tier high] [--json out.json]
 *
 * `--census` prints the per-creature node census and exits. Otherwise the timing runs: each frame advances the idle
 * animation (updateAnimations, not timed), then times the matrix walk of a scene holding only the 49 creature roots, and a
 * render of that scene on the census stub context (projectObject + draw submission into a stub GL). With the creature-walk
 * switch available (dreamweave/perf/creatureWalk.ts) the two arms (stock walk, owned walk) alternate A B / B A and the paired
 * differences are reported; microseconds from Node are not browser milliseconds.
 *
 * `--offscreen` times perf-lab lead 2 instead (dreamweave/perf/offscreenObjects.ts), with the owned walk on in both arms and the
 * hidden-subtree skip installed on the creature scene, as in the page: the player's heading turns 3 degrees per frame pair, so the
 * capture's rig camera sweeps the pack all around, and each frame pair runs the same view with the skip off and on (A B / B A). Each
 * arm times DegradeLod.updateParts, the matrix walk and the stub render; the on arm also times decide / beforeDraw / afterDraw. The
 * fraction of creatures suppressed per frame is reported with the paired saving.
 *
 * `--turn` measures the worst frame of a turn-and-hold (the camera faces the pack, snaps 180 degrees away and holds `--hold` frames,
 * default 200, past the object batch's 120-frame release age, then snaps back), with the off-screen skip off and on in alternate
 * cycles (`--cycles`, default 6). Each frame times decide, DegradeLod.updateParts and the draw (the matrix walk, the object batch's
 * beginFrame, the stub render) with the owned walk and the hidden-subtree skip installed; reported per arm: worst frame, p99 and
 * mean, the turn-away and turn-back frames, and the fewest parts the object batch held registered during the hold (a drop means a
 * release, and the turn back then re-registers).
 *
 * `--lod [--churn N]` times DegradeLod.updateParts with the lodfast switch off and on (alternating pairs); with `--churn N`, every
 * N frame pairs one creature is deleted and created again before EACH arm (a spawn / despawn: the registered set changes), so the
 * cost of a changed set (the group rebuild and what it re-evaluates) is in the timed frames; `--churn-burst K` does K at once (a
 * streamed landblock's worth of registrations).
 *
 * Needs the client dats: ACJS_DAT_DIR (the folder that holds client_portal.dat and client_cell_1.dat), else `<repo>/dat`.
 */
import { readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import * as THREE from 'three';
import { createVirtualClock } from './lib/draw-census-lib.ts';

const REPO = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const argv = process.argv.slice(2);
const arg = (k: string, d: string): string => { const i = argv.indexOf(`--${k}`); return i >= 0 && argv[i + 1] ? argv[i + 1] : d; };
const TIER = arg('tier', 'high');
const FRAMES = Number(arg('frames', '2000'));
const CENSUS = argv.includes('--census');
const JSON_OUT = arg('json', '');
/**
 * `--skin`: the ObjDesc each creature carries. `db` (default): the weenie's own rows from the local ace_world (base palette plus its
 * weenie_properties_palette sub-palettes; these wcids have no texture_map or anim_part rows), offset and length cut to the wire's
 * 8-entry units as the client receives them. `plain`: the Setup alone (no palette at all). `heavy`: `db` plus one texture change and
 * one AnimPart change per creature (identity swaps: the override paths run, the look is the Setup's).
 */
const SKIN = arg('skin', 'db');
if (!['db', 'plain', 'heavy'].includes(SKIN)) throw new Error('--skin db|plain|heavy');

const log = console.log.bind(console);
console.log = () => {};
console.warn = () => {};
const FRAME_MS = 1000 / 60;
const hr = (): number => Number(process.hrtime.bigint()) / 1e3;
const med = (xs: number[]): number => { const s = [...xs].sort((p, q) => p - q); return s[Math.floor(s.length / 2)]; };
const r2 = (x: number): number => Math.round(x * 100) / 100;
const pctOf = (xs: number[], q: number): number => { const s = [...xs].sort((p, q2) => p - q2); return s[Math.min(s.length - 1, Math.floor(q * s.length))] ?? 0; };

const { TIER_ROWS } = await import('../packages/renderer/src/dreamweave/gfx/qualityTiers.js');
const { assembleCensusWorld, openCensusDats } = await import('./lib/draw-census/world.js');
const { placeCamera } = await import('./lib/draw-census/frame.js');
const { ServerObjectManager } = await import('../packages/renderer/src/world/ServerObjectManager.js');
const { setElidePartsOverride } = await import('../packages/renderer/src/dreamweave/perf/perfSwitch.js');
const { elidedPartIndices } = await import('../packages/renderer/src/models/ElidedParts.js');
let creatureWalk: typeof import('../packages/renderer/src/dreamweave/perf/creatureWalk.js') | null = null;
try { creatureWalk = await import('../packages/renderer/src/dreamweave/perf/creatureWalk.js'); } catch { creatureWalk = null; }

const tier = (TIER_ROWS as Record<string, Record<string, unknown>>)[TIER];
if (!tier) throw new Error(`--tier ${Object.keys(TIER_ROWS).join('|')}`);

/** The seven wcids of the pack (perf-lab/ml-fight-replay-notes.md table; ObjDesc rows from the local ace_world). */
const SUBPALETTES: Record<number, [number, number, number][]> = {
  1002840: [[67116819, 0, 16], [67113291, 16, 128], [67113291, 144, 112]],
  1003650: [[67116819, 0, 16], [67113291, 16, 128], [67113291, 144, 112]],
  1002842: [[67115279, 72, 128], [67115279, 200, 56]],
  1002843: [[67115387, 72, 128], [67115387, 200, 56]],
  1002845: [[67111922, 96, 19]],
  1002846: [[67116470, 0, 8], [67114021, 8, 4], [67116470, 12, 128], [67116470, 140, 116]],
  1003652: [[67116470, 0, 8], [67114021, 8, 4], [67116470, 12, 128], [67116470, 140, 116]],
};
const WEENIES: Record<number, { setup: number; mtable: number; stable: number; pe: number; palette: number; scale: number; state: number }> = {
  1002840: { setup: 0x02000a43, mtable: 150995131, stable: 536871034, pe: 872415376, palette: 67113247, scale: 1.1, state: 1032 },
  1003650: { setup: 0x02000a43, mtable: 150995131, stable: 536871034, pe: 872415376, palette: 67113247, scale: 0.77, state: 1032 },
  1002842: { setup: 0x02000a95, mtable: 150995133, stable: 536871035, pe: 872415377, palette: 67113270, scale: 7, state: 1032 },
  1002843: { setup: 0x02000a95, mtable: 150995133, stable: 536871035, pe: 872415377, palette: 67113270, scale: 6, state: 1032 },
  1002845: { setup: 0x020008f9, mtable: 150995096, stable: 536871001, pe: 872415348, palette: 67111919, scale: 1.65, state: 3080 },
  1002846: { setup: 0x02000037, mtable: 150994971, stable: 536870921, pe: 872415260, palette: 67109307, scale: 1.1, state: 1032 },
  1003652: { setup: 0x02000037, mtable: 150994971, stable: 536870921, pe: 872415260, palette: 67109307, scale: 0.77, state: 1032 },
};

interface Spot { order: number; wcid: number; finalCell: string; finalX: number; finalY: number; finalZ: number }
const spawn = JSON.parse(readFileSync(join(REPO, 'perf-lab/ml-fight-replay-spawncheck.json'), 'utf8')) as { spots: Spot[] };
/** The capture's player (teleport 0x15B3002E [131.68 140.6 20.28]) and heading 299.59. */
const PLAYER = { cell: 0x15b3002e, x: 131.68, y: 140.6, z: 20.28, heading: 299.59 };

function createData(s: Spot, i: number): Record<string, unknown> {
  const w = WEENIES[s.wcid];
  if (!w) throw new Error(`no weenie row for ${s.wcid}`);
  // Face the player (AC heading: the quaternion about +z).
  const yaw = Math.atan2(PLAYER.x - s.finalX, PLAYER.y - s.finalY);
  const half = -yaw / 2;
  return {
    guid: 0x80000100 + i, name: `creature_${s.wcid}_${i}`, pluralName: '', weenieClassId: s.wcid, itemType: 16,
    position: { landblock: parseInt(s.finalCell, 16), x: s.finalX, y: s.finalY, z: s.finalZ, rw: Math.cos(half), rx: 0, ry: 0, rz: Math.sin(half) },
    setupId: w.setup, peTableId: w.pe, motionTableId: w.mtable, iconId: 0, physicsState: w.state, objectDescFlags: 4,
    radarColor: 0, radarBehavior: 4, ...skinOf(s.wcid, w.setup),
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

/** The wire's sub-palette units: offset and length are sent divided by 8 and multiplied back by the client (ServerMessageHandler). */
const wire8 = (v: number): number => Math.floor(v / 8) * 8;
function skinOf(wcid: number, setupId: number): Record<string, unknown> {
  if (SKIN === 'plain') return { basePalette: 0, subPalettes: [], textureChanges: [], animPartChanges: [] };
  const subPalettes = (SUBPALETTES[wcid] ?? []).map(([paletteId, offset, length]) => ({ paletteId, offset: wire8(offset), length: wire8(length) }));
  const base = { basePalette: WEENIES[wcid].palette, subPalettes, textureChanges: [] as unknown[], animPartChanges: [] as unknown[] };
  if (SKIN === 'heavy') {
    const setup = world.setupModelRenderer.loadSetupModel(setupId)!;
    const gfx = setup.parts[setup.parts.length > 1 ? 1 : 0];
    base.animPartChanges = [{ partIndex: setup.parts.length > 1 ? 1 : 0, partId: gfx }];
    const g = world.modelRenderer.loadGfxObj(setup.parts[0])!;
    const surf = world.materialFactory.getSurface(g.surfaces[0]) as unknown as { origTextureId?: number; textureId?: number } | null;
    const tex = (surf?.origTextureId ?? surf?.textureId ?? 0) >>> 0;
    if (tex) base.textureChanges = [{ partIndex: 0, oldTexture: tex, newTexture: tex }];
  }
  return base;
}

const clock = createVirtualClock();
clock.install();
const dats = openCensusDats(process.env.ACJS_DAT_DIR || join(REPO, 'dat'));
setElidePartsOverride(true);
const world = assembleCensusWorld(dats, {
  blockX: 0x15, blockY: 0xb3, ldd: 1, degMul: 1, timeOfDay: 0.8647, dayGroup: 14,
  degrade: { degradeDistance: tier.degradeDistance as number, adaptiveDegradeBias: tier.adaptiveDegradeBias as number, adaptiveDegrade: tier.adaptiveDegrade as boolean },
  buildingDetailTextures: tier.buildingDetailTextures as boolean,
});
const som = new ServerObjectManager(world.setupModelRenderer, world.appearanceManager, world.sceneManager.scene);
som.setPortalDb(world.dats.portalDb);
const blockBase = (cell: number): { x: number; z: number } => ({ x: ((cell >>> 24) & 0xff) * 192, z: ((cell >>> 16) & 0xff) * 192 });
const pb = blockBase(PLAYER.cell);
const px = pb.x + PLAYER.x, pz = pb.z + PLAYER.y;
// Build with the owned walk installed (the page installs it in DreamWeave; the census world runs in no edition), so both arms can be timed.
creatureWalk?.setCreatureWalkOverride(true);
for (const [i, s] of spawn.spots.entries()) som.createObject(createData(s, i) as never);
placeCamera(world, { kind: 'rig', x: px, z: pz, yaw: (PLAYER.heading * Math.PI) / 180 }, PLAYER.z);
const cam = world.sceneManager.camera;
cam.updateMatrixWorld(true);
const viewer = new THREE.Vector3(); cam.getWorldPosition(viewer);

/** One frame of the creature work main.ts runs before the draw: animation, degrade levels. */
function prep(): void {
  clock.advance(FRAME_MS);
  som.updateAnimations(FRAME_MS / 1000);
  world.degradeLod.tick(FRAME_MS / 1000);
  world.degradeLod.updateParts(viewer, world.sceneManager.scene);
}
for (let i = 0; i < 90; i++) { prep(); world.sceneManager.scene.updateMatrixWorld(); }

const objs = [...som.getAllObjects().values()].filter((o) => o.mesh);
const roots = objs.map((o) => o.mesh as THREE.Object3D);

// ---- census ----
interface Row { setup: string; scale: number; dist: number; nodes: number; groups: number; meshes: number; other: number; otherKinds: string; shownNodes: number; hiddenNodes: number; autoUpdate: number; maxDepth: number; parts: number; meshesPerPart: string; lodHolders: number; dormant: number; overrides: number; identityLeaves: number; leaves: number }
function census(o: (typeof objs)[number]): Row {
  const root = o.mesh as THREE.Object3D;
  let nodes = 0, groups = 0, meshes = 0, other = 0, shown = 0, auto = 0, maxDepth = 0, lod = 0, overrides = 0, idLeaves = 0, leaves = 0;
  const otherKinds = new Map<string, number>();
  const walk = (n: THREE.Object3D, depth: number, parentShown: boolean): void => {
    nodes++;
    const s = parentShown && n.visible;
    if (s) shown++;
    if (n.matrixAutoUpdate) auto++;
    if (depth > maxDepth) maxDepth = depth;
    if ((n as THREE.Mesh).isMesh) meshes++;
    else if ((n as THREE.Group).isGroup) groups++;
    else { other++; otherKinds.set(n.type, (otherKinds.get(n.type) ?? 0) + 1); }
    if (/^lod_\d+$/.test(n.name)) lod++;
    if (n.children.length === 0) {
      leaves++;
      const p = n.position, q = n.quaternion, sc = n.scale;
      if (p.x === 0 && p.y === 0 && p.z === 0 && q.x === 0 && q.y === 0 && q.z === 0 && q.w === 1 && sc.x === 1 && sc.y === 1 && sc.z === 1) idLeaves++;
    }
    if (n.updateMatrixWorld !== THREE.Object3D.prototype.updateMatrixWorld) overrides++;
    for (const c of n.children) walk(c, depth + 1, s);
  };
  walk(root, 0, true);
  const parts = root.children.filter((c) => /^part_\d+$/.test(c.name));
  const mpp = new Map<number, number>();
  for (const p of parts) { let m = 0; p.traverse((n) => { if ((n as THREE.Mesh).isMesh) m++; }); mpp.set(m, (mpp.get(m) ?? 0) + 1); }
  const e = root.matrixWorld.elements;
  return {
    setup: `0x${(o.setupId >>> 0).toString(16).padStart(8, '0').toUpperCase()}`, scale: root.scale.x,
    dist: r2(Math.hypot(e[12] - viewer.x, e[13] - viewer.y, e[14] - viewer.z)),
    nodes, groups, meshes, other, otherKinds: [...otherKinds].map(([k, v]) => `${k}:${v}`).join(','),
    shownNodes: shown, hiddenNodes: nodes - shown, autoUpdate: auto, maxDepth, parts: parts.length,
    meshesPerPart: [...mpp].sort((a, b) => a[0] - b[0]).map(([k, v]) => `${k}x${v}`).join(' '),
    lodHolders: lod, dormant: elidedPartIndices(root).length, overrides, identityLeaves: idLeaves, leaves,
  };
}
const rows = objs.map(census);
if (CENSUS) {
  // Materials and textures: how many distinct ones the pack's meshes draw with, per Setup (shared across creatures, or one per creature).
  const matInfo = new Map<string, { meshes: number; mats: Set<THREE.Material>; maps: Set<THREE.Texture> }>();
  for (const o of objs) {
    const k = `0x${(o.setupId >>> 0).toString(16).padStart(8, '0').toUpperCase()}`;
    if (!matInfo.has(k)) matInfo.set(k, { meshes: 0, mats: new Set(), maps: new Set() });
    const mi = matInfo.get(k)!;
    (o.mesh as THREE.Object3D).traverse((n) => {
      const m = n as THREE.Mesh;
      if (!m.isMesh) return;
      mi.meshes++;
      for (const mat of Array.isArray(m.material) ? m.material : [m.material]) {
        mi.mats.add(mat);
        const map = (mat as THREE.MeshLambertMaterial).map;
        if (map) mi.maps.add(map);
      }
    });
  }
  // Per-frame churn: material / texture versions (needsUpdate bumps them) over 60 more frames.
  const versions = (): number => {
    let v = 0;
    for (const o of objs) (o.mesh as THREE.Object3D).traverse((n) => {
      const m = n as THREE.Mesh;
      if (!m.isMesh) return;
      for (const mat of Array.isArray(m.material) ? m.material : [m.material]) { v += mat.version; v += (mat as THREE.MeshLambertMaterial).map?.version ?? 0; }
    });
    return v;
  };
  const v0 = versions();
  for (let i = 0; i < 60; i++) { prep(); world.sceneManager.scene.updateMatrixWorld(); }
  const v1 = versions();
  // Object batch eligibility: the registry the page installs (dreamweave/perf/objectBatch), one frame over the pack.
  const { ObjectBatchRegistry } = await import('../packages/renderer/src/dreamweave/perf/objectBatch/index.js');
  const reg = new ObjectBatchRegistry({ scene: world.sceneManager.scene, roots: () => objs, isActive: () => true });
  reg.beginFrame();
  const bstats = reg.stats();
  const reasonsBySetup = new Map<string, Map<string, number>>();
  for (const o of objs) {
    const k = `0x${(o.setupId >>> 0).toString(16).padStart(8, '0').toUpperCase()}`;
    if (!reasonsBySetup.has(k)) reasonsBySetup.set(k, new Map());
    const rm = reasonsBySetup.get(k)!;
    (o.mesh as THREE.Object3D).traverse((n) => {
      const m = n as THREE.Mesh;
      if (!m.isMesh) return;
      const r = reg.isBatched(m) ? 'batched' : (reg.reasonOf(m) ?? 'unseen');
      rm.set(r, (rm.get(r) ?? 0) + 1);
    });
  }
  reg.dispose();
  console.log = log;
  const bySetup = new Map<string, Row[]>();
  for (const r of rows) { const k = r.setup; if (!bySetup.has(k)) bySetup.set(k, []); bySetup.get(k)!.push(r); }
  const summary = [...bySetup].map(([setup, rs]) => ({
    setup, count: rs.length,
    nodes: [...new Set(rs.map((r) => r.nodes))].join('/'), groups: [...new Set(rs.map((r) => r.groups))].join('/'),
    meshes: [...new Set(rs.map((r) => r.meshes))].join('/'), other: [...new Set(rs.map((r) => r.otherKinds || '-'))].join('/'),
    shown: [...new Set(rs.map((r) => r.shownNodes))].join('/'), hidden: [...new Set(rs.map((r) => r.hiddenNodes))].join('/'),
    autoUpdate: [...new Set(rs.map((r) => r.autoUpdate))].join('/'), maxDepth: [...new Set(rs.map((r) => r.maxDepth))].join('/'),
    parts: [...new Set(rs.map((r) => r.parts))].join('/'), meshesPerPart: [...new Set(rs.map((r) => r.meshesPerPart))].join(' | '),
    lodHolders: [...new Set(rs.map((r) => r.lodHolders))].join('/'), dormant: [...new Set(rs.map((r) => r.dormant))].join('/'),
    overrides: [...new Set(rs.map((r) => r.overrides))].join('/'),
    leaves: [...new Set(rs.map((r) => r.leaves))].join('/'), identityLeaves: [...new Set(rs.map((r) => r.identityLeaves))].join('/'),
    dist: `${Math.min(...rs.map((r) => r.dist))}-${Math.max(...rs.map((r) => r.dist))}`,
  }));
  const total = rows.reduce((a, r) => a + r.nodes, 0);
  const out = {
    skin: SKIN, creatures: rows.length, totalNodes: total, totalShown: rows.reduce((a, r) => a + r.shownNodes, 0), summary,
    materials: [...matInfo].map(([setup, mi]) => ({ setup, meshes: mi.meshes, distinctMaterials: mi.mats.size, distinctMaps: mi.maps.size })),
    perFrameVersionBumps: (v1 - v0) / 60,
    batch: { batched: bstats.batched, classes: bstats.classes, refused: bstats.refused, bySetup: [...reasonsBySetup].map(([setup, m]) => ({ setup, ...Object.fromEntries(m) })) },
    rows,
  };
  console.log(JSON.stringify(out, null, 1));
  if (JSON_OUT) writeFileSync(JSON_OUT, JSON.stringify(out, null, 1));
  process.exit(0);
}

// ---- timing ----
if (argv.includes('--offscreen')) await benchOffscreen();
if (argv.includes('--turn')) await benchTurn();
if (argv.includes('--lod')) await benchLod();
const mini = new THREE.Scene();
for (const r of roots) mini.add(r);
mini.updateMatrixWorld(true);
const renderer = world.renderer;
function frame(): { walk: number; render: number } {
  prep();
  const t0 = hr();
  mini.updateMatrixWorld();
  const t1 = hr();
  const auto = mini.matrixWorldAutoUpdate;
  mini.matrixWorldAutoUpdate = false;
  renderer.render(mini, cam);
  mini.matrixWorldAutoUpdate = auto;
  const t2 = hr();
  return { walk: t1 - t0, render: t2 - t1 };
}
const setArm = (owned: boolean): void => { creatureWalk?.setCreatureWalkOverride(owned); };
for (let i = 0; i < 300; i++) { setArm(false); frame(); if (creatureWalk) { setArm(true); frame(); } }
const aW: number[] = [], aR: number[] = [], bW: number[] = [], bR: number[] = [], dW: number[] = [], dR: number[] = [];
for (let i = 0; i < FRAMES; i++) {
  let fa, fb;
  if (!creatureWalk) { setArm(false); fa = frame(); aW.push(fa.walk); aR.push(fa.render); continue; }
  if (i % 2 === 0) { setArm(false); fa = frame(); setArm(true); fb = frame(); } else { setArm(true); fb = frame(); setArm(false); fa = frame(); }
  aW.push(fa.walk); aR.push(fa.render); bW.push(fb.walk); bR.push(fb.render); dW.push(fb.walk - fa.walk); dR.push(fb.render - fa.render);
}
const n = roots.length;
const res = {
  tier: TIER, frames: FRAMES, creatures: n, nodes: rows.reduce((a, r) => a + r.nodes, 0),
  stock: { walkUs: r2(med(aW)), walkUsPerCreature: r2(med(aW) / n), renderUs: r2(med(aR)), renderUsPerCreature: r2(med(aR) / n) },
  ...(creatureWalk ? {
    owned: { walkUs: r2(med(bW)), walkUsPerCreature: r2(med(bW) / n), renderUs: r2(med(bR)), renderUsPerCreature: r2(med(bR) / n) },
    pairedDelta: { walkUs: r2(med(dW)), renderUs: r2(med(dR)) },
  } : {}),
};
console.log = log;
console.log(JSON.stringify(res, null, 1));
if (JSON_OUT) writeFileSync(JSON_OUT, JSON.stringify(res, null, 1));
process.exit(0);

/** `--offscreen`: lead 2's paired saving over a full sweep of the rig camera around the pack (see the header). */
async function benchOffscreen(): Promise<never> {
  const off = await import('../packages/renderer/src/dreamweave/perf/offscreenObjects.js');
  const skip = await import('../packages/renderer/src/scene/HiddenSubtreeMatrixSkip.js');
  creatureWalk?.setCreatureWalkOverride(true);
  const scene = new THREE.Scene();
  skip.installHiddenSubtreeMatrixSkip(scene);
  for (const r of roots) scene.add(r);
  scene.updateMatrixWorld(true);
  const lod = world.degradeLod;
  const oo = new off.OffscreenObjects({ scene, objects: () => objs, hooks: { setVisibleQuiet: skip.setVisibleQuiet, refreshSubtree: skip.refreshSubtree } });
  const renderer = world.renderer;
  const view = (i: number): void => {
    placeCamera(world, { kind: 'rig', x: px, z: pz, yaw: ((PLAYER.heading + 3 * i) * Math.PI) / 180 }, PLAYER.z);
    cam.updateMatrixWorld(true);
    cam.getWorldPosition(viewer);
  };
  const draw = (): number => {
    const auto = scene.matrixWorldAutoUpdate;
    scene.updateMatrixWorld();
    scene.matrixWorldAutoUpdate = false;
    renderer.render(scene, cam);
    scene.matrixWorldAutoUpdate = auto;
    return 0;
  };
  const armOff = (): { lod: number; draw: number; decide: number } => {
    off.setOffscreenObjectsOverride(false);
    oo.decide(cam); // wakes anything the on arm left suppressed (not timed: the switch-off path)
    clock.advance(FRAME_MS); som.updateAnimations(FRAME_MS / 1000); lod.tick(FRAME_MS / 1000);
    const t0 = hr(); lod.updateParts(viewer, scene); const t1 = hr(); draw(); const t2 = hr();
    return { lod: t1 - t0, draw: t2 - t1, decide: 0 };
  };
  const armOn = (): { lod: number; draw: number; decide: number; skipped: number } => {
    off.setOffscreenObjectsOverride(true);
    clock.advance(FRAME_MS); som.updateAnimations(FRAME_MS / 1000); lod.tick(FRAME_MS / 1000);
    const t0 = hr(); oo.decide(cam); const t1 = hr(); lod.updateParts(viewer, scene); const t2 = hr();
    oo.beforeDraw(cam, false);
    try { draw(); } finally { oo.afterDraw(); }
    const t3 = hr();
    return { lod: t2 - t1, draw: t3 - t2, decide: t1 - t0, skipped: oo.lastSkipped };
  };
  for (let i = 0; i < 240; i++) { view(i); armOff(); armOn(); }
  const d: number[] = [], dl: number[] = [], dd: number[] = [], dec: number[] = [], sk: number[] = [], aT: number[] = [], bT: number[] = [];
  for (let i = 0; i < FRAMES; i++) {
    view(i);
    let a, b;
    if (i % 2 === 0) { a = armOff(); b = armOn(); } else { b = armOn(); a = armOff(); }
    const ta = a.lod + a.draw, tb = b.lod + b.draw + b.decide;
    aT.push(ta); bT.push(tb); d.push(tb - ta); dl.push(b.lod - a.lod); dd.push(b.draw - a.draw); dec.push(b.decide); sk.push(b.skipped);
  }
  const n = roots.length;
  const mean = (xs: number[]): number => xs.reduce((p, q) => p + q, 0) / xs.length;
  const res = {
    mode: 'offscreen', tier: TIER, frames: FRAMES, creatures: n,
    skippedPerFrame: { mean: r2(mean(sk)), median: med(sk), fraction: r2(mean(sk) / n) },
    off: { totalUs: r2(med(aT)) },
    on: { totalUs: r2(med(bT)), decideUs: r2(med(dec)) },
    pairedDelta: { totalUs: r2(med(d)), lodUs: r2(med(dl)), drawUs: r2(med(dd)), perSkippedUs: r2(med(d) / Math.max(1e-9, mean(sk))) },
    stats: oo.readStats(),
  };
  console.log = log;
  console.log(JSON.stringify(res, null, 1));
  if (JSON_OUT) writeFileSync(JSON_OUT, JSON.stringify(res, null, 1));
  process.exit(0);
}

/** `--turn`: the worst frame of a turn-and-hold, the off-screen skip off and on (see the header). */
async function benchTurn(): Promise<never> {
  const HOLD = Number(arg('hold', '200'));
  const CYCLES = Number(arg('cycles', '6'));
  const off = await import('../packages/renderer/src/dreamweave/perf/offscreenObjects.js');
  const skip = await import('../packages/renderer/src/scene/HiddenSubtreeMatrixSkip.js');
  const { ObjectBatchRegistry } = await import('../packages/renderer/src/dreamweave/perf/objectBatch/index.js');
  creatureWalk?.setCreatureWalkOverride(true);
  const scene = new THREE.Scene();
  skip.installHiddenSubtreeMatrixSkip(scene);
  for (const r of roots) scene.add(r);
  scene.updateMatrixWorld(true);
  const lod = world.degradeLod;
  const oo = new off.OffscreenObjects({ scene, objects: () => objs, hooks: { setVisibleQuiet: skip.setVisibleQuiet, refreshSubtree: skip.refreshSubtree } });
  const reg = new ObjectBatchRegistry({ scene, roots: () => objs, isActive: () => true });
  const renderer = world.renderer;
  const face = (away: boolean): void => {
    placeCamera(world, { kind: 'rig', x: px, z: pz, yaw: ((PLAYER.heading + (away ? 180 : 0)) * Math.PI) / 180 }, PLAYER.z);
    cam.updateMatrixWorld(true);
    cam.getWorldPosition(viewer);
  };
  const render = (): void => {
    scene.updateMatrixWorld();
    reg.beginFrame();
    const auto = scene.matrixWorldAutoUpdate;
    scene.matrixWorldAutoUpdate = false;
    renderer.render(scene, cam);
    scene.matrixWorldAutoUpdate = auto;
  };
  const one = (): number => {
    clock.advance(FRAME_MS); som.updateAnimations(FRAME_MS / 1000); lod.tick(FRAME_MS / 1000);
    const t0 = hr();
    oo.decide(cam);
    lod.updateParts(viewer, scene);
    oo.draw(cam, false, render);
    return hr() - t0;
  };
  interface Arm { all: number[]; away: number[]; back: number[]; minBatchedAway: number; batchedFacing: number }
  const arms: Record<'off' | 'on', Arm> = {
    off: { all: [], away: [], back: [], minBatchedAway: Infinity, batchedFacing: 0 },
    on: { all: [], away: [], back: [], minBatchedAway: Infinity, batchedFacing: 0 },
  };
  // Warm: both arms, facing and away.
  for (const on of [false, true]) { off.setOffscreenObjectsOverride(on); for (let i = 0; i < 60; i++) { face(i % 20 >= 10); one(); } }
  for (let c = 0; c < CYCLES; c++) {
    const key = c % 2 === 0 ? 'off' : 'on';
    const a = arms[key];
    off.setOffscreenObjectsOverride(key === 'on');
    face(false);
    for (let i = 0; i < 60; i++) one();
    a.batchedFacing = reg.stats().batched;
    face(true);
    for (let i = 0; i < HOLD; i++) {
      const t = one();
      a.all.push(t);
      if (i === 0) a.away.push(t);
      a.minBatchedAway = Math.min(a.minBatchedAway, reg.stats().batched);
    }
    face(false);
    for (let i = 0; i < 60; i++) {
      const t = one();
      a.all.push(t);
      if (i === 0) a.back.push(t);
    }
  }
  const pct = (xs: number[], q: number): number => { const s2 = [...xs].sort((p, q2) => p - q2); return s2[Math.min(s2.length - 1, Math.floor(q * s2.length))]; };
  const mean = (xs: number[]): number => xs.reduce((p, q) => p + q, 0) / Math.max(1, xs.length);
  const sum = (a: Arm) => ({
    worstUs: r2(Math.max(...a.all)), p99Us: r2(pct(a.all, 0.99)), meanUs: r2(mean(a.all)),
    turnAwayUs: a.away.map(r2), turnBackUs: a.back.map(r2), batchedFacing: a.batchedFacing, minBatchedDuringHold: a.minBatchedAway,
  });
  const res = { mode: 'turn', tier: TIER, hold: HOLD, cycles: CYCLES, creatures: roots.length, off: sum(arms.off), on: sum(arms.on), stats: oo.readStats() };
  reg.dispose();
  console.log = log;
  console.log(JSON.stringify(res, null, 1));
  if (JSON_OUT) writeFileSync(JSON_OUT, JSON.stringify(res, null, 1));
  process.exit(0);
}

/**
 * `--lod`: the census of what DegradeLod.updateParts walks for the pack (registered parts, per object, by level, chain
 * band edges) and its per-call cost while the rig camera sweeps the pack, with the lodfast switch (when present) off and
 * on in alternating pairs.
 */
async function benchLod(): Promise<never> {
  let fast: { setLodFastOverride(on: boolean | null): void } | null = null;
  try { fast = await import('../packages/renderer/src/dreamweave/perf/lodFast.js'); } catch { fast = null; }
  const lod = world.degradeLod as unknown as {
    partCount: number; levelCensus(): Record<number, number>; lastUpdate: Record<string, number>;
    updateParts(v: THREE.Vector3, s: THREE.Object3D): void; tick(dt: number): void; effectiveDegradeDistance: number; bias: number;
    objectDistance2dSq: number; parts: Set<{ part: THREE.Object3D; object: THREE.Object3D | null; chain: { degrades: { idealDist: number; minDist: number; maxDist: number }[] } }>;
  };
  const scene = world.sceneManager.scene;
  const view = (i: number): void => {
    placeCamera(world, { kind: 'rig', x: px, z: pz, yaw: ((PLAYER.heading + 3 * i) * Math.PI) / 180 }, PLAYER.z);
    cam.updateMatrixWorld(true);
    cam.getWorldPosition(viewer);
  };
  const step = (): void => { clock.advance(FRAME_MS); som.updateAnimations(FRAME_MS / 1000); lod.tick(FRAME_MS / 1000); scene.updateMatrixWorld(); };
  view(0); step(); lod.updateParts(viewer, scene);
  const perObject = new Map<THREE.Object3D, number>();
  const levels = new Map<number, number>();
  for (const e of lod.parts) {
    const o = e.object ?? e.part.parent ?? e.part;
    perObject.set(o, (perObject.get(o) ?? 0) + 1);
    levels.set(e.chain.degrades.length, (levels.get(e.chain.degrades.length) ?? 0) + 1);
  }
  const edges = new Set<string>();
  for (const e of lod.parts) edges.add(e.chain.degrades.map((l) => `${l.minDist}/${l.idealDist}/${l.maxDist}`).join(' | '));
  const census = {
    registeredParts: lod.partCount, objects: perObject.size, partsPerObject: [...new Set(perObject.values())].sort((a, b) => a - b),
    chainLengths: Object.fromEntries(levels), distinctChains: edges.size, chains: [...edges].slice(0, 12),
    levelCensus: lod.levelCensus(), lastUpdate: { ...lod.lastUpdate },
    degradeDistance: lod.effectiveDegradeDistance, bias: lod.bias, objectSortDistance: Math.sqrt(lod.objectDistance2dSq),
  };
  const tA: number[] = [], tB: number[] = [], d: number[] = [];
  const evalA: number[] = [], evalB: number[] = [];
  const once = (on: boolean): number => {
    fast?.setLodFastOverride(on);
    step();
    const t0 = hr(); lod.updateParts(viewer, scene); const t1 = hr();
    (on ? evalB : evalA).push(lod.lastUpdate.evaluated);
    return t1 - t0;
  };
  const CHURN = Number(arg('churn', '0')), BURST = Math.max(1, Number(arg('churn-burst', '1')));
  let churned = 0;
  /** Despawn and respawn BURST creatures (the next ones in turn): their parts leave the registry and come back as new entries. */
  const churn = (): void => {
    for (let k = 0; k < BURST; k++) {
      const idx = churned++ % spawn.spots.length;
      som.deleteObject(0x80000100 + idx);
      som.createObject(createData(spawn.spots[idx], idx) as never);
    }
  };
  const evalOnChurnA: number[] = [], evalOnChurnB: number[] = [];
  for (let i = 0; i < 240; i++) { view(i); once(false); if (fast) once(true); }
  for (let i = 0; i < FRAMES; i++) {
    view(i);
    const doChurn = CHURN > 0 && i % CHURN === 0;
    const arm = (on: boolean): number => { if (doChurn) churn(); const t = once(on); if (doChurn) (on ? evalOnChurnB : evalOnChurnA).push(lod.lastUpdate.evaluated); return t; };
    if (!fast) { tA.push(arm(false)); continue; }
    let a, b;
    if (i % 2 === 0) { a = arm(false); b = arm(true); } else { b = arm(true); a = arm(false); }
    tA.push(a); tB.push(b); d.push(b - a);
  }
  const mean = (xs: number[]): number => xs.reduce((p, q) => p + q, 0) / Math.max(1, xs.length);
  const res = {
    mode: 'lod', tier: TIER, frames: FRAMES, census,
    off: { updatePartsUs: r2(med(tA)), perPartUs: r2(med(tA) / lod.partCount), evaluatedPerFrame: r2(mean(evalA)) },
    ...(fast ? { on: { updatePartsUs: r2(med(tB)), evaluatedPerFrame: r2(mean(evalB)) }, pairedDeltaUs: r2(med(d)) } : {}),
    levelCensusEnd: lod.levelCensus(),
    ...(CHURN > 0 ? { churn: { every: CHURN, burst: BURST, events: churned, evaluatedOnChurnOff: r2(mean(evalOnChurnA)), evaluatedOnChurnOn: r2(mean(evalOnChurnB)), p99OffUs: r2(pctOf(tA, 0.99)), p99OnUs: r2(pctOf(tB, 0.99)) } } : {}),
  };
  console.log = log;
  console.log(JSON.stringify(res, null, 1));
  if (JSON_OUT) writeFileSync(JSON_OUT, JSON.stringify(res, null, 1));
  process.exit(0);
}
