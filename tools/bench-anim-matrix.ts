/**
 * bench-anim-matrix - where the per-frame `anim` phase and the scene's matrix walk go for a ~100 creature standing crowd. Node only, no GPU.
 *
 * The crowd is perf-lab/scenarios/ml-fight-replay-x2.json (98 creatures of the seven ml-fight wcids, standing), built through the
 * client's own path exactly as tools/bench-creature-walk.ts builds the 49-creature x1 pack (ServerObjectManager.createObject, the
 * census world, the owned matrix walk installed, the motion table's idle). `--scenario x1` builds the 49 spawnchecked creatures.
 *
 *   npx tsx tools/bench-anim-matrix.ts [--frames 2000] [--mode all|anim|walk|changed|variants|offscreen|walkfloor|walkvariants|animfast] [--profile <dir>] [--json out.json]
 *
 * Modes (each isolates one path; the other paths still advance state between frames but are not timed):
 *   anim         the client's per-frame creature update: `som.updateAnimations(dt)` (activity gate off, as in the census world), timed
 *                whole; then the same loop split into its parts, timed one at a time over the same animatedObjects: MotionManager.update
 *                (the sequence step), AnimationPlayer.getPartTransforms (the keyframe blend) and applyPartTransforms (position.set +
 *                quaternion.set per part, which also runs three's quaternion -> Euler sync). The split loop is a hand copy of the loop in
 *                AnimatedEntity.update; splitSumUs against updateAnimationsUs shows what the rest of updateAnimations costs (remote
 *                physics step, syncRemoteSequence, syncBodyToMesh, the per-frame allocations).
 *   walk         `scene.updateMatrixWorld()` over a scene holding only the creature roots (the owned walk, creatureWalk.ts), timed alone
 *                after `updateAnimations` posed the frame, with the compose / multiply counts of one walk.
 *   changed      how many part nodes get a new local position / quaternion per frame (bitwise), i.e. whether a dirty-skip could skip any.
 *   variants     applyPartTransforms against a copy that writes the quaternion's components without three's onChange (the Euler sync),
 *                on the same transforms, paired and interleaved (A B / B A). Both write identical values; not a shipped path.
 *   offscreen    how many creatures offscreenObjects.ts would suppress at the scenario's camera and at four turned headings.
 *   animfast     the shipped `?animfast=` switch: `updateAnimations` off against on, paired and interleaved, with an A/A control.
 *   walkfloor    the owned walk against flat-array compose / multiply / copy of the same nodes (the arithmetic floor), paired.
 *   walkvariants copies of walkOwned with the delegates check / identity-leaf check / identity write removed one at a time (names the cost of each guard).
 * `--nolod` skips DegradeLod between frames in the anim modes (so a profile of them holds only the animation path).
 *
 * `--profile <dir>` wraps the timed region of a mode in a V8 sampling profile (node:inspector, 100 us interval) and writes
 * `<dir>/<mode>.cpuprofile` plus a top-self-time table (function, file:line in the transpiled code, self ms and share) to stdout.
 *
 * Needs the client dats: ACJS_DAT_DIR (the folder that holds client_portal.dat and client_cell_1.dat), else `<repo>/dat`.
 */
import { readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Session } from 'node:inspector';
import * as THREE from 'three';
import { createVirtualClock } from './lib/draw-census-lib.ts';
import { SUBPALETTES, WEENIES } from './lib/ml-fight-pack.ts';

const REPO = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const argv = process.argv.slice(2);
const arg = (k: string, d: string): string => { const i = argv.indexOf(`--${k}`); return i >= 0 && argv[i + 1] ? argv[i + 1] : d; };
const FRAMES = Number(arg('frames', '2000'));
const MODE = arg('mode', 'all');
const SCENARIO = arg('scenario', 'x2');
const PROFILE_DIR = arg('profile', '');
const JSON_OUT = arg('json', '');
const TIER = 'high';
/** `--nolod`: the anim modes skip DegradeLod between frames (so a profile of them holds only the animation path). */
const NO_LOD = argv.includes('--nolod');

const log = console.log.bind(console);
console.log = () => {};
console.warn = () => {};
const FRAME_MS = 1000 / 60;
const hr = (): number => Number(process.hrtime.bigint()) / 1e3;
const med = (xs: number[]): number => { const s = [...xs].sort((p, q) => p - q); return s[Math.floor(s.length / 2)]; };
const r2 = (x: number): number => Math.round(x * 100) / 100;

const { TIER_ROWS } = await import('../packages/renderer/src/dreamweave/gfx/qualityTiers.js');
const { assembleCensusWorld, openCensusDats } = await import('./lib/draw-census/world.js');
const { placeCamera } = await import('./lib/draw-census/frame.js');
const { ServerObjectManager } = await import('../packages/renderer/src/world/ServerObjectManager.js');
const { setElidePartsOverride } = await import('../packages/renderer/src/dreamweave/perf/perfSwitch.js');
const creatureWalk = await import('../packages/renderer/src/dreamweave/perf/creatureWalk.js');
const { applyPartTransforms } = await import('../packages/renderer/src/animation/AnimatedEntity.js');

const tier = (TIER_ROWS as Record<string, Record<string, unknown>>)[TIER];

interface Spot { wcid: number; cell: number; x: number; y: number; z: number }
const PLAYER = { cell: 0x15b3002e, x: 131.68, y: 140.6, z: 20.28, heading: 299.59 };

/** The crowd's stands: x2 = every `@teleloc 0xCELL [x y z] ...` of the scenario file, x1 = the spawnchecked final positions. */
function loadSpots(): Spot[] {
  if (SCENARIO === 'x1') {
    const sc = JSON.parse(readFileSync(join(REPO, 'perf-lab/ml-fight-replay-spawncheck.json'), 'utf8')) as { spots: { wcid: number; finalCell: string; finalX: number; finalY: number; finalZ: number }[] };
    return sc.spots.map((s) => ({ wcid: s.wcid, cell: parseInt(s.finalCell, 16), x: s.finalX, y: s.finalY, z: s.finalZ }));
  }
  const sc = JSON.parse(readFileSync(join(REPO, 'perf-lab/scenarios/ml-fight-replay-x2.json'), 'utf8')) as { population: { spawn: { wcid: number; stands: { teleloc: string }[] }[] } };
  const out: Spot[] = [];
  for (const g of sc.population.spawn) {
    for (const st of g.stands) {
      const m = /@teleloc\s+(0x[0-9A-Fa-f]+)\s+\[([-\d.]+)\s+([-\d.]+)\s+([-\d.]+)\]/.exec(st.teleloc);
      if (!m) throw new Error(`teleloc ${st.teleloc}`);
      out.push({ wcid: g.wcid, cell: parseInt(m[1], 16), x: Number(m[2]), y: Number(m[3]), z: Number(m[4]) });
    }
  }
  return out;
}
const wire8 = (v: number): number => Math.floor(v / 8) * 8;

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
creatureWalk.setCreatureWalkOverride(true);
const spots = loadSpots();
for (const [i, s] of spots.entries()) som.createObject(createData(s, i) as never);
placeCamera(world, { kind: 'rig', x: px, z: pz, yaw: (PLAYER.heading * Math.PI) / 180 }, PLAYER.z);
const cam = world.sceneManager.camera;
cam.updateMatrixWorld(true);
const viewer = new THREE.Vector3(); cam.getWorldPosition(viewer);
const lod = world.degradeLod;
const dt = FRAME_MS / 1000;

/** One frame's non-timed upkeep: the clock, the animation step (unless `skipAnim`), degrade levels. */
function upkeep(skipAnim = false): void {
  clock.advance(FRAME_MS);
  if (!skipAnim) som.updateAnimations(dt);
  lod.tick(dt);
  lod.updateParts(viewer, world.sceneManager.scene);
}
for (let i = 0; i < 120; i++) { upkeep(); world.sceneManager.scene.updateMatrixWorld(); }

const objs = [...som.getAllObjects().values()].filter((o) => o.mesh);
const roots = objs.map((o) => o.mesh as THREE.Object3D);
const animated = (som as unknown as { animatedObjects: Map<number, { update(dt: number, m?: unknown): void; motionManager: { update(dt: number, m?: unknown): void; getPartTransforms(): never[] }; partObjects: (THREE.Object3D | null)[] }> }).animatedObjects;
const creatureAnims = [...animated.entries()].filter(([g]) => som.getAllObjects().has(g)).map(([, a]) => a);
let nodes = 0, partNodes = 0, shownNodes = 0;
for (const r of roots) { r.traverse((n) => { nodes++; }); partNodes += r.children.filter((c) => /^part_\d+$/.test(c.name)).length; r.traverse((n) => { if (n.visible) shownNodes++; }); }

// ---- profiling helper ----
interface ProfNode { id: number; callFrame: { functionName: string; url: string; lineNumber: number }; hitCount: number; children?: number[] }
async function profiled<T>(label: string, fn: () => T): Promise<T> {
  if (!PROFILE_DIR) return fn();
  const s = new Session(); s.connect();
  const post = (m: string, p?: object): Promise<any> => new Promise((res, rej) => s.post(m, p ?? {}, (e: Error | null, r: unknown) => (e ? rej(e) : res(r))));
  await post('Profiler.enable'); await post('Profiler.setSamplingInterval', { interval: 100 }); await post('Profiler.start');
  const out = fn();
  const { profile } = await post('Profiler.stop');
  s.disconnect();
  mkdirSync(PROFILE_DIR, { recursive: true });
  writeFileSync(join(PROFILE_DIR, `${label}.cpuprofile`), JSON.stringify(profile));
  const self = new Map<string, number>();
  const nodesById = new Map<number, ProfNode>((profile.nodes as ProfNode[]).map((n) => [n.id, n]));
  const dts: number[] = profile.timeDeltas;
  const samples: number[] = profile.samples;
  let total = 0;
  for (let i = 0; i < samples.length; i++) {
    const n = nodesById.get(samples[i])!; const d = dts[i] ?? 0; total += d;
    const k = `${n.callFrame.functionName || '(anon)'} ${n.callFrame.url.replace(/^.*\/dreamweave-web\/|^.*\/dw-web-wt-anim-recon\//, '').replace('file://', '')}:${n.callFrame.lineNumber + 1}`;
    self.set(k, (self.get(k) ?? 0) + d);
  }
  const top = [...self].sort((a, b) => b[1] - a[1]).slice(0, 18);
  log(`\n== profile ${label}: ${r2(total / 1000)} ms sampled; top self time ==`);
  for (const [k, v] of top) log(`${String(r2(v / 1000)).padStart(9)} ms ${String(r2((100 * v) / total)).padStart(5)}%  ${k}`);
  return out;
}

const result: Record<string, unknown> = { scenario: SCENARIO, frames: FRAMES, creatures: roots.length, animatedCreatures: creatureAnims.length, nodes, partNodes, shownNodes, nodesPerCreature: r2(nodes / roots.length) };
const want = (m: string): boolean => MODE === 'all' || MODE === m;

/** Sample which pose-blend state the crowd sits in (a frame is 1/60 s; idle cycles step at 30 fps x speed). */
function poseStats(): { computes: number; partsBlended: number } { return { ...poseBlendStats }; }
const { poseBlendStats } = await import('../packages/renderer/src/animation/AnimationPlayer.js');

if (want('anim')) {
  // whole: updateAnimations
  for (let i = 0; i < 300; i++) upkeep();
  const p0 = poseStats();
  const whole: number[] = [];
  await profiled('anim-whole', () => {
    for (let i = 0; i < FRAMES; i++) {
      clock.advance(FRAME_MS);
      const t0 = hr(); som.updateAnimations(dt); whole.push(hr() - t0);
      if (!NO_LOD) { lod.tick(dt); lod.updateParts(viewer, world.sceneManager.scene); }
    }
  });
  const p1 = poseStats();
  // split: the AnimatedEntity.update body, one stage at a time (the same sequences advance; no physics step, so no root motion applied)
  const mmU: number[] = [], getP: number[] = [], applyP: number[] = [], tot: number[] = [];
  const motion = { frame: { origin: { x: 0, y: 0, z: 0 }, orientation: { w: 1, x: 0, y: 0, z: 0 } }, velocity: { x: 0, y: 0, z: 0 }, omega: { x: 0, y: 0, z: 0 } };
  await profiled('anim-split', () => {
    for (let i = 0; i < FRAMES; i++) {
      clock.advance(FRAME_MS);
      let a = 0, b = 0, c = 0;
      for (const anim of creatureAnims) {
        const t0 = hr();
        anim.motionManager.update(dt, motion);
        const t1 = hr();
        const tr = anim.motionManager.getPartTransforms();
        const t2 = hr();
        applyPartTransforms(anim.partObjects, tr);
        const t3 = hr();
        a += t1 - t0; b += t2 - t1; c += t3 - t2;
      }
      mmU.push(a); getP.push(b); applyP.push(c); tot.push(a + b + c);
    }
  });
  result.anim = {
    updateAnimationsUs: r2(med(whole)), perCreatureUs: r2(med(whole) / roots.length),
    poseComputesPerFrame: r2((p1.computes - p0.computes) / FRAMES), partsBlendedPerFrame: r2((p1.partsBlended - p0.partsBlended) / FRAMES),
    split: { motionManagerUpdateUs: r2(med(mmU)), getPartTransformsUs: r2(med(getP)), applyPartTransformsUs: r2(med(applyP)), splitSumUs: r2(med(tot)) },
    note: 'timer overhead: 3 hrtime reads per creature in the split loop (about 0.1 us each)',
  };
}

if (want('walk')) {
  const mini = new THREE.Scene();
  for (const r of roots) mini.add(r);
  mini.updateMatrixWorld(true);
  for (let i = 0; i < 300; i++) { upkeep(); mini.updateMatrixWorld(); }
  const w: number[] = [];
  await profiled('walk', () => {
    for (let i = 0; i < FRAMES; i++) {
      upkeep();
      const t0 = hr(); mini.updateMatrixWorld(); w.push(hr() - t0);
    }
  });
  // what one walk does: counts through three's own matrix methods
  let composes = 0, multiplies = 0;
  const um = THREE.Object3D.prototype.updateMatrix, mm = THREE.Matrix4.prototype.multiplyMatrices;
  THREE.Object3D.prototype.updateMatrix = function (this: THREE.Object3D) { composes++; um.call(this); };
  THREE.Matrix4.prototype.multiplyMatrices = function (this: THREE.Matrix4, a: THREE.Matrix4, b: THREE.Matrix4) { multiplies++; return mm.call(this, a, b); };
  upkeep(); composes = multiplies = 0; mini.updateMatrixWorld();
  THREE.Object3D.prototype.updateMatrix = um; THREE.Matrix4.prototype.multiplyMatrices = mm;
  result.walk = { walkUs: r2(med(w)), perCreatureUs: r2(med(w) / roots.length), composesPerWalk: composes, multipliesPerWalk: multiplies, nodes, usPerNode: r2(med(w) / nodes) };
  for (const r of roots) mini.remove(r);
}

if (want('changed')) {
  // How much of the per-frame pose is actually new: per frame, the part nodes whose local position / quaternion differ from last frame's
  // (bitwise), and the roots whose do. A part that did not change would give the same world matrix again, if its parent did not change either.
  const snap = new Map<THREE.Object3D, number[]>();
  const partsOf = roots.map((r) => r.children.filter((c) => /^part_\d+$/.test(c.name)));
  const read = (n: THREE.Object3D): number[] => [n.position.x, n.position.y, n.position.z, n.quaternion.x, n.quaternion.y, n.quaternion.z, n.quaternion.w, n.scale.x, n.scale.y, n.scale.z];
  const differs = (a: number[], b: number[]): boolean => { for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return true; return false; };
  for (const r of roots) { snap.set(r, read(r)); for (const c of r.children) snap.set(c, read(c)); }
  let partChanged = 0, partTotal = 0, rootChanged = 0, creatureAllStill = 0;
  const N = Math.min(FRAMES, 600);
  for (let i = 0; i < N; i++) {
    upkeep();
    for (const [ri, r] of roots.entries()) {
      const rn = read(r); if (differs(snap.get(r)!, rn)) rootChanged++; snap.set(r, rn);
      let any = false;
      for (const c of partsOf[ri]) { const cn = read(c); partTotal++; if (differs(snap.get(c)!, cn)) { partChanged++; any = true; } snap.set(c, cn); }
      if (!any) creatureAllStill++;
    }
  }
  { const r0 = partsOf[0]; const a = r0.map((c) => read(c)); upkeep(); const b = r0.map((c) => read(c)); result.changedSample = r0.map((c, k) => `${c.name}:${a[k].map((v, j) => (v === b[k][j] ? 0 : 1)).join('')}`).join(' '); }
  result.changed = { frames: N, partsChangedFraction: r2(partChanged / partTotal), rootsChangedFraction: r2(rootChanged / (N * roots.length)), creaturesWithNoChangedPartFraction: r2(creatureAllStill / (N * roots.length)) };
}

if (want('variants')) {
  // applyPartTransforms, stock against a variant that writes the quaternion's components without three's onChange (the Euler sync),
  // timed on the same transforms, paired and interleaved (A B / B A). Both write identical values.
  type Fr = { origin: { x: number; y: number; z: number }; orientation: { w: number; x: number; y: number; z: number } };
  const applyRaw = (parts: readonly (THREE.Object3D | null)[], tr: readonly Fr[]): void => {
    const count = Math.min(tr.length, parts.length);
    for (let i = 0; i < count; i++) {
      const o = parts[i]; const f = tr[i];
      if (!o || !f) continue;
      o.position.set(f.origin.x, f.origin.z, f.origin.y);
      const q = o.quaternion as unknown as { _x: number; _y: number; _z: number; _w: number };
      q._x = -f.orientation.x; q._y = -f.orientation.z; q._z = -f.orientation.y; q._w = f.orientation.w;
    }
  };
  const motion = { frame: { origin: { x: 0, y: 0, z: 0 }, orientation: { w: 1, x: 0, y: 0, z: 0 } }, velocity: { x: 0, y: 0, z: 0 }, omega: { x: 0, y: 0, z: 0 } };
  const trs: Fr[][] = [];
  const runStock = (): number => { const t0 = hr(); for (let k = 0; k < creatureAnims.length; k++) applyPartTransforms(creatureAnims[k].partObjects, trs[k] as never); return hr() - t0; };
  const runRaw = (): number => { const t0 = hr(); for (let k = 0; k < creatureAnims.length; k++) applyRaw(creatureAnims[k].partObjects, trs[k]); return hr() - t0; };
  const prepare = (): void => { clock.advance(FRAME_MS); trs.length = 0; for (const a of creatureAnims) { a.motionManager.update(dt, motion); trs.push(a.motionManager.getPartTransforms() as never); } };
  for (let i = 0; i < 300; i++) { prepare(); runStock(); runRaw(); }
  const sa: number[] = [], sb: number[] = [], sd: number[] = [];
  for (let i = 0; i < FRAMES; i++) {
    prepare();
    let ta, tb;
    if (i % 2 === 0) { ta = runStock(); tb = runRaw(); } else { tb = runRaw(); ta = runStock(); }
    sa.push(ta); sb.push(tb); sd.push(tb - ta);
  }
  result.variants = { applyStockUs: r2(med(sa)), applyNoEulerUs: r2(med(sb)), pairedDeltaUs: r2(med(sd)) };
}

if (want('offscreen')) {
  // How many creatures the page's off-screen suppression (offscreenObjects.ts) would hold out of the draw at the scenario's own camera.
  const off = await import('../packages/renderer/src/dreamweave/perf/offscreenObjects.js');
  const skip = await import('../packages/renderer/src/scene/HiddenSubtreeMatrixSkip.js');
  const scene = new THREE.Scene();
  skip.installHiddenSubtreeMatrixSkip(scene);
  for (const r of roots) scene.add(r);
  scene.updateMatrixWorld(true);
  off.setOffscreenObjectsOverride(true);
  const oo = new off.OffscreenObjects({ scene, objects: () => objs, hooks: { setVisibleQuiet: skip.setVisibleQuiet, refreshSubtree: skip.refreshSubtree } });
  const rows: Record<string, number> = {};
  for (const dh of [0, 45, 90, 180, 270]) {
    placeCamera(world, { kind: 'rig', x: px, z: pz, yaw: ((PLAYER.heading + dh) * Math.PI) / 180 }, PLAYER.z);
    cam.updateMatrixWorld(true); cam.getWorldPosition(viewer);
    for (let i = 0; i < 120; i++) { upkeep(); oo.decide(cam); oo.beforeDraw(cam, false); scene.updateMatrixWorld(); oo.afterDraw(); }
    rows[`heading+${dh}`] = oo.lastSkipped;
  }
  result.offscreen = { creatures: roots.length, suppressedByHeadingOffset: rows };
  for (const r of roots) scene.remove(r);
  off.setOffscreenObjectsOverride(null);
}

if (want('walkfloor')) {
  // The arithmetic floor of the walk: the same compose / multiply / copy work on flat arrays (no recursion, no per-node checks), against the
  // owned walk, paired and interleaved. Not a candidate (it assumes the tree never changes): it bounds what any walk restructure can save.
  const mini = new THREE.Scene();
  for (const r of roots) mini.add(r);
  mini.updateMatrixWorld(true);
  const parts: THREE.Object3D[] = [], partRoot: THREE.Object3D[] = [], leaves: THREE.Object3D[] = [], leafPart: THREE.Object3D[] = [];
  for (const r of roots) for (const c of r.children) { if (!/^part_\d+$/.test(c.name)) continue; parts.push(c); partRoot.push(r); for (const l of c.children) if (l.children.length === 0) { leaves.push(l); leafPart.push(c); } }
  const flat = (): void => {
    for (const r of roots) { r.updateMatrix(); r.matrixWorld.multiplyMatrices(mini.matrixWorld, r.matrix); }
    for (let i = 0; i < parts.length; i++) { const p = parts[i]; p.updateMatrix(); p.matrixWorld.multiplyMatrices(partRoot[i].matrixWorld, p.matrix); }
    for (let i = 0; i < leaves.length; i++) leaves[i].matrixWorld.copy(leafPart[i].matrixWorld);
  };
  for (let i = 0; i < 300; i++) { upkeep(); mini.updateMatrixWorld(); flat(); }
  const fa: number[] = [], fb: number[] = [], fd: number[] = [];
  for (let i = 0; i < FRAMES; i++) {
    upkeep();
    let ta, tb;
    if (i % 2 === 0) { const t0 = hr(); mini.updateMatrixWorld(); ta = hr() - t0; const t1 = hr(); flat(); tb = hr() - t1; }
    else { const t1 = hr(); flat(); tb = hr() - t1; const t0 = hr(); mini.updateMatrixWorld(); ta = hr() - t0; }
    fa.push(ta); fb.push(tb); fd.push(tb - ta);
  }
  result.walkfloor = { ownedWalkUs: r2(med(fa)), flatArithmeticUs: r2(med(fb)), pairedDeltaUs: r2(med(fd)), parts: parts.length, leaves: leaves.length };
  for (const r of roots) mini.remove(r);
}

if (want('walkvariants')) {
  // Which part of the owned walk's per-leaf bookkeeping costs what: copies of creatureWalk.walkOwned with one piece removed each (the
  // matrices come out the same on this crowd; each removal is NOT exact in general: it names the cost of the check, not a candidate).
  const mini = new THREE.Scene();
  for (const r of roots) mini.add(r);
  mini.updateMatrixWorld(true);
  const base = THREE.Object3D.prototype.updateMatrixWorld;
  type Opt = { delegates: boolean; identityLocal: boolean; identityWrite: boolean };
  const mk = (o: Opt): ((n: THREE.Object3D, f: boolean) => void) => {
    const idLocal = (n: THREE.Object3D): boolean => {
      const p = n.position, sc = n.scale; if (p.x !== 0 || p.y !== 0 || p.z !== 0 || sc.x !== 1 || sc.y !== 1 || sc.z !== 1) return false;
      const q = n.quaternion as unknown as { _x: number; _y: number; _z: number; _w: number }; return q._w === 1 && q._x === 0 && q._y === 0 && q._z === 0;
    };
    const walk = (n: THREE.Object3D, force: boolean): void => {
      if (n.matrixAutoUpdate) n.updateMatrix();
      if (n.matrixWorldNeedsUpdate || force) {
        if (n.matrixWorldAutoUpdate === true) { if (n.parent === null) n.matrixWorld.copy(n.matrix); else n.matrixWorld.multiplyMatrices(n.parent.matrixWorld, n.matrix); }
        n.matrixWorldNeedsUpdate = false; force = true;
      }
      const ch = n.children;
      for (let i = 0, l = ch.length; i < l; i++) {
        const c = ch[i];
        if (o.delegates && c.updateMatrixWorld !== base && !creatureWalk.isOwnedWalkRoot(c)) { c.updateMatrixWorld(force); continue; }
        if (c.children.length === 0 && c.matrixAutoUpdate && (!o.identityLocal || idLocal(c))) {
          if (o.identityWrite) c.matrix.identity();
          if (c.matrixWorldAutoUpdate === true) c.matrixWorld.copy(n.matrixWorld);
          c.matrixWorldNeedsUpdate = false; continue;
        }
        walk(c, force);
      }
    };
    return walk;
  };
  const arms: [string, Opt][] = [['stockChecks', { delegates: true, identityLocal: true, identityWrite: true }], ['noDelegatesCheck', { delegates: false, identityLocal: true, identityWrite: true }], ['noIdentityWrite', { delegates: false, identityLocal: true, identityWrite: false }], ['noIdentityCheck', { delegates: false, identityLocal: false, identityWrite: true }], ['neither', { delegates: false, identityLocal: false, identityWrite: false }]];
  const fns = arms.map(([, o]) => mk(o));
  const run = (k: number): number => { const t0 = hr(); for (const r of roots) { r.updateMatrix(); r.matrixWorld.multiplyMatrices(mini.matrixWorld, r.matrix); r.matrixWorldNeedsUpdate = false; for (const c of r.children) fns[k](c, true); } return hr() - t0; };
  for (let i = 0; i < 300; i++) { upkeep(); for (let k = 0; k < arms.length; k++) run(k); }
  const T: number[][] = arms.map(() => []);
  for (let i = 0; i < FRAMES; i++) { upkeep(); for (let j = 0; j < arms.length; j++) { const k = (i + j) % arms.length; T[k].push(run(k)); } }
  result.walkvariants = Object.fromEntries(arms.map(([name], k) => [name + 'Us', r2(med(T[k]))]));
  for (const r of roots) mini.remove(r);
}

if (want('animfast')) {
  // The shipped switch (dreamweave/perf/animFast.ts, `?animfast=`): `som.updateAnimations` with it off against on, paired and interleaved
  // (A B / B A). The census world runs in no edition, so the page switch reads off: every other mode here measures the stock path.
  const af = await import('../packages/renderer/src/dreamweave/perf/animFast.js');
  const arm = (on: boolean): number => { af.setAnimFastOverride(on); clock.advance(FRAME_MS); const t0 = hr(); som.updateAnimations(dt); const t = hr() - t0; lod.tick(dt); lod.updateParts(viewer, world.sceneManager.scene); return t; };
  for (let i = 0; i < 300; i++) { arm(false); arm(true); }
  const a: number[] = [], b: number[] = [], d: number[] = [];
  for (let i = 0; i < FRAMES; i++) {
    let ta, tb;
    if (i % 2 === 0) { ta = arm(false); tb = arm(true); } else { tb = arm(true); ta = arm(false); }
    a.push(ta); b.push(tb); d.push(tb - ta);
  }
  // A/A control: the same arm against itself, so the pair method's own noise is on the page.
  const c: number[] = [];
  for (let i = 0; i < FRAMES; i++) { const x = arm(true), y = arm(true); c.push(y - x); }
  af.setAnimFastOverride(null);
  result.animfast = { offUs: r2(med(a)), onUs: r2(med(b)), pairedDeltaUs: r2(med(d)), pairedDeltaPct: r2((100 * med(d)) / med(a)), aaControlDeltaUs: r2(med(c)) };
}

console.log = log;
console.log(JSON.stringify(result, null, 1));
if (JSON_OUT) writeFileSync(JSON_OUT, JSON.stringify(result, null, 1));
process.exit(0);
