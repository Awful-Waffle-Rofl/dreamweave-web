/**
 * DreamWeave perf (perf-lab lead 4, `?lodfast=`, dreamweave/perf/lodFast.ts): DegradeLod.updateParts evaluates an object's parts only
 * when one of them could change level, and every part's level, holder visibility and billboard orientation stay what the per-part
 * loop gives.
 *
 * Twin worlds on the real dat: the same crowd (the four ml-fight-replay Setups, built through ServerObjectManager.createObject, some
 * outdoors with LAND_CELL_KEY, one with NO_DEGRADE_KEY) in two scenes, each with its own DegradeLod. A runs the per-part loop
 * (`setLodFastOverride(false)`), B the grouped path. The viewer walks out from the crowd to 320 m and back on a zig-zag, so every part
 * crosses its band edges in both directions, the 50 m object-distance switch and the 50 m land-cell switch, while the idle animations
 * run. Mid-run, on both alike: the Degrade Distance preference moves (100, 20, 0), Adaptive Degrade turns on with deg_mul driven up
 * and down, the force level is set and cleared, degrades are disabled and enabled, an object is deleted, new ones are created, a root
 * is rescaled, one is hidden behind the draw gate, and the no-degrade and land-cell marks are set and cleared. Every frame, for every node under every root, compared in traversal order:
 * `visible`, the part's `acDegrade.level`, and the quaternion (billboard holders). Then a plain-graph billboard chain.
 */
import { afterEach, beforeAll, describe, expect, it } from 'vitest';
import { existsSync, readFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import * as THREE from 'three';
import type { DatDatabase } from '../packages/dat-parser/src/DatDatabase.js';
import { DegradeLod, type DegradeChain } from '../packages/renderer/src/models/DegradeLod.js';
import { MaterialFactory } from '../packages/renderer/src/models/MaterialFactory.js';
import { ModelRenderer } from '../packages/renderer/src/models/ModelRenderer.js';
import { SetupModelRenderer } from '../packages/renderer/src/models/SetupModelRenderer.js';
import { TextureManager } from '../packages/renderer/src/models/TextureManager.js';
import { AppearanceManager } from '../packages/renderer/src/models/AppearanceManager.js';
import { ServerObjectManager } from '../packages/renderer/src/world/ServerObjectManager.js';
import { elidePartsOn, oneProgOn, setElidePartsOverride } from '../packages/renderer/src/dreamweave/perf/perfSwitch.js';
import { lodFastOn, setLodFastOverride } from '../packages/renderer/src/dreamweave/perf/lodFast.js';
import { LOD_FAST_REACH_RESAMPLE } from '../packages/renderer/src/models/DegradeLod.js';
import { applyPartTransforms, collectPartObjects } from '../packages/renderer/src/animation/PartNodePose.js';
import { MotionCommand } from '../packages/renderer/src/animation/MotionCommands.js';
import { DAT_PATHS, openDat } from './_harness/dat.js';
import { PLACEMENT_RESTING } from '@ac/world-geom/SetupModelGroup.js';

const CREATURES = [
  { setup: 0x02000a43, mtable: 150995131, palette: 67113247, scale: 1.1, state: 1032 },
  { setup: 0x02000a95, mtable: 150995133, palette: 67113270, scale: 7, state: 1032 },
  { setup: 0x020008f9, mtable: 150995096, palette: 67111919, scale: 1.65, state: 3080 },
  { setup: 0x02000037, mtable: 150994971, palette: 67109307, scale: 1.1, state: 1032 },
] as const;

interface World { som: ServerObjectManager; scene: THREE.Scene; lod: DegradeLod; smr: SetupModelRenderer; roots: Map<number, THREE.Object3D> }

function world(portal: DatDatabase): World {
  const mf = new MaterialFactory(portal, new TextureManager(portal));
  const smr = new SetupModelRenderer(portal, new ModelRenderer(portal, mf));
  const lod = new DegradeLod(portal);
  smr.setDegradeLod(lod);
  const scene = new THREE.Scene();
  const som = new ServerObjectManager(smr, new AppearanceManager(portal));
  som.setPortalDb(portal);
  return { som, scene, lod, smr, roots: new Map() };
}

/**
 * A server object has no scene node (C1b-3f-5): the object lives in the manager (its record, its animation), and the node tree DegradeLod measures is built apart, the way a static or
 * the player's model is, from the same Setup, standing where the object's record stands. `pose` writes the animation's frames onto it (what AnimatedEntity.applyPartTransforms did
 * for the degrade distance before the nodes stopped being posed), so the distances measured are the animated ones.
 */
function create(w: World, c: (typeof CREATURES)[number], guid: number): THREE.Object3D {
  const som = w.som;
  const o = som.createObject({
    guid, name: `creature_${guid}`, pluralName: '', weenieClassId: 1, itemType: 16,
    position: { landblock: 0x15b3002e, x: 131.68, y: 128.4, z: 20.6, rw: 0.86, rx: 0, ry: 0, rz: 0.51 },
    setupId: c.setup, peTableId: 0, motionTableId: c.mtable, iconId: 0, physicsState: c.state, objectDescFlags: 4,
    radarColor: 0, radarBehavior: 4, basePalette: c.palette, subPalettes: [], textureChanges: [], animPartChanges: [],
    containerId: 0, wielderId: 0, currentWieldedLocation: 0, parentLocation: 0, physicsParentId: 0, validLocations: 0,
    stackSize: 0, maxStackSize: 0, value: 0, burden: 0, uiEffects: 0, usable: 1, useRadius: 0.6, combatUse: 0,
    velocityX: 0, velocityY: 0, velocityZ: 0, omegaX: 0, omegaY: 0, omegaZ: 0, soundTableId: 0, objScale: c.scale, translucency: 0,
    defaultScript: 0, defaultScriptIntensity: 0, iconOverlayId: 0, iconUnderlayId: 0, cooldownId: 0, cooldownDuration: 0,
    initialMotion: { movementType: 0, autonomous: false, motionFlags: 0, styleIndex: 61, forwardCommand: 3, sidestepCommand: 0, turnCommand: 0, forwardSpeed: 1, sidestepSpeed: 1, turnSpeed: 1, actions: [] },
    timestamps: [1, 1, 1, 1, 1, 1, 1, 1, 1],
  } as never);
  expect(o?.record?.geometry, `setup 0x${c.setup.toString(16)} built`).toBe(true);
  const root = w.smr.createSetupMeshWithOverrides(c.setup, o!.placement ?? PLACEMENT_RESTING, undefined, undefined, undefined, false, oneProgOn(), elidePartsOn()); // the arguments the object's old build passed (oneProgram, elide)
  expect(root, `setup 0x${c.setup.toString(16)} node tree`).toBeTruthy();
  root!.position.fromArray(o!.record!.pos); root!.quaternion.fromArray(o!.record!.quat); root!.scale.setScalar(o!.record!.objScale);
  w.scene.add(root!);
  w.roots.set(guid, root!);
  return root!;
}

/** The animation step, then the animation's frames onto the node trees. */
function step(w: World, dt: number): void {
  w.som.updateAnimations(dt);
  for (const [guid, root] of w.roots) {
    const frames = w.som.partFramesOf(guid);
    if (frames) applyPartTransforms(collectPartObjects(root as never), frames as never);
  }
}

/** Delete the object and its node tree. */
function drop(w: World, guid: number): void {
  w.som.deleteObject(guid);
  const root = w.roots.get(guid);
  if (root) w.scene.remove(root);
  w.roots.delete(guid);
}

/** Every node under every root, in traversal order: visible, degrade level, quaternion. */
function snapshot(roots: readonly THREE.Object3D[]): string[] {
  const out: string[] = [];
  roots.forEach((root, ri) => {
    let i = 0;
    root.traverse((o) => {
      const lvl = (o.userData.acDegrade as { level?: number } | undefined)?.level;
      const q = o.quaternion;
      out.push(`${ri}/${i++} ${o.visible ? 1 : 0} ${lvl ?? '-'} ${q.x.toFixed(9)},${q.y.toFixed(9)},${q.z.toFixed(9)},${q.w.toFixed(9)}`);
    });
  });
  return out;
}

function levels(roots: readonly THREE.Object3D[]): Map<number, number> {
  const m = new Map<number, number>();
  for (const r of roots) r.traverse((o) => { const l = (o.userData.acDegrade as { level?: number } | undefined)?.level; if (l !== undefined) m.set(l, (m.get(l) ?? 0) + 1); });
  return m;
}

describe.skipIf(!existsSync(DAT_PATHS.portal))('lod fast on the real dat', () => {
  let portal: DatDatabase;
  beforeAll(() => { portal = openDat(DAT_PATHS.portal); setElidePartsOverride(true); });
  afterEach(() => { setLodFastOverride(null); });

  it('twin worlds: every node identical every frame over band edges, preference / bias / force / disable changes, spawns and deletes', () => {
    const A = world(portal), B = world(portal);
    const rootsA: THREE.Object3D[] = [], rootsB: THREE.Object3D[] = [];
    const guids: number[] = [];
    const spots: THREE.Vector3[] = [];
    const add = (i: number, at: THREE.Vector3): void => {
      const c = CREATURES[i % CREATURES.length];
      const guid = 0x80002000 + i;
      const a = create(A, c, guid), b = create(B, c, guid);
      for (const r of [a, b]) {
        r.position.copy(at);
        if (i % 3 === 0) r.userData[DegradeLod.LAND_CELL_KEY] = true;
        if (i === 5) r.userData[DegradeLod.NO_DEGRADE_KEY] = true;
      }
      rootsA.push(a); rootsB.push(b); guids.push(guid); spots.push(at.clone());
    };
    for (let i = 0; i < 20; i++) {
      const ang = (i * 2.399963) % (Math.PI * 2), d = 2 + i * 4;
      add(i, new THREE.Vector3(Math.sin(ang) * d, 0, Math.cos(ang) * d));
    }
    const viewer = new THREE.Vector3();
    const dt = 1 / 30;
    let frames = 0, changes = 0, skippedB = 0, evaluatedA = 0;
    const seen = new Set<number>();
    let prev = snapshot(rootsA);
    const FRAMES = 900;
    for (let f = 0; f < FRAMES; f++) {
      // Mid-run changes, the same on both.
      const both = (fn: (w: World) => void): void => { fn(A); fn(B); };
      if (f === 120) both((w) => w.lod.setPrefs({ degradeDistance: 20 }));
      if (f === 240) both((w) => w.lod.setPrefs({ degradeDistance: 0 }));
      if (f === 300) both((w) => { w.lod.setPrefs({ adaptiveDegrade: true }); w.lod.controller.pin(-0.6); });
      if (f === 360) both((w) => w.lod.controller.pin(0.4));
      if (f === 420) both((w) => { w.lod.controller.pin(null); w.lod.setPrefs({ adaptiveDegrade: false, adaptiveDegradeBias: -0.5 }); });
      if (f === 480) both((w) => { w.lod.forceLevel = 2; });
      if (f === 500) both((w) => { w.lod.forceLevel = -1; });
      if (f === 540) both((w) => { w.lod.disabled = true; });
      if (f === 560) both((w) => { w.lod.disabled = false; });
      if (f === 600) { drop(A, guids[7]); drop(B, guids[7]); rootsA.splice(7, 1); rootsB.splice(7, 1); guids.splice(7, 1); spots.splice(7, 1); }
      if (f === 620) for (let k = 20; k < 24; k++) add(k, new THREE.Vector3(30 - k, 0, 60 + k * 9));
      if (f === 650) { rootsA[3].scale.multiplyScalar(2.5); rootsB[3].scale.multiplyScalar(2.5); }
      if (f === 680) for (const r of [rootsA[6], rootsB[6]]) r.userData[DegradeLod.NO_DEGRADE_KEY] = true;
      if (f === 690) for (const r of [rootsA[9], rootsB[9]]) delete r.userData[DegradeLod.LAND_CELL_KEY];
      if (f === 740) for (const r of [rootsA[6], rootsB[6]]) delete r.userData[DegradeLod.NO_DEGRADE_KEY];
      if (f === 700) for (const r of [rootsA[4], rootsB[4]]) { r.userData[DegradeLod.DRAW_GATE_KEY] = true; r.visible = false; }
      if (f === 760) for (const r of [rootsA[4], rootsB[4]]) r.visible = true;
      if (f === 800) both((w) => w.lod.setPrefs({ degradeDistance: 100, adaptiveDegradeBias: 1 }));
      // The viewer: out to 320 m and back on a zig-zag, 1.6 m up.
      const t = f / FRAMES, out = t < 0.5 ? t * 2 : (1 - t) * 2;
      const r = out * 320;
      viewer.set(Math.sin(f * 0.05) * 6 + r * 0.3, 1.6, r);
      step(A, dt);
      step(B, dt);
      for (let i = 0; i < spots.length; i++) { rootsA[i].position.copy(spots[i]); rootsB[i].position.copy(spots[i]); }
      A.scene.updateMatrixWorld();
      B.scene.updateMatrixWorld();
      setLodFastOverride(false);
      A.lod.updateParts(viewer, A.scene);
      evaluatedA += A.lod.lastUpdate.evaluated;
      setLodFastOverride(true);
      expect(lodFastOn()).toBe(true);
      B.lod.updateParts(viewer, B.scene);
      skippedB += (B.lod.lastUpdate as { fastSkipped?: number }).fastSkipped ?? 0;
      const sa = snapshot(rootsA), sb = snapshot(rootsB);
      expect(sb.length).toBe(sa.length);
      for (let i = 0; i < sa.length; i++) if (sa[i] !== sb[i]) expect(sb[i], `frame ${f}`).toBe(sa[i]);
      if (sa.length === prev.length) for (let i = 0; i < sa.length; i++) if (sa[i] !== prev[i]) changes++;
      prev = sa;
      for (const k of levels(rootsA).keys()) seen.add(k);
      frames++;
    }
    expect(frames).toBe(FRAMES);
    // Not vacuous: levels changed many times, several levels were used, and the grouped path skipped most of the work.
    expect(changes).toBeGreaterThan(200);
    expect(seen.size).toBeGreaterThanOrEqual(3);
    expect(skippedB).toBeGreaterThan(evaluatedA / 2);
  });

  // Review 3 A1: poses the idle never shows (run, walk, attack, death) at Degrade Distance 0 and 20, the viewer parked close
  // (the per-part branch) and creeping, objects held in place: the reach the group was built with is outgrown by the pose
  // while nothing else moves, which only the reach resample catches.
  for (const dd of [0, 20]) it(`walk, run, attack and death motions at degrade distance ${dd}: every node identical every frame`, () => {
    const A = world(portal), B = world(portal);
    for (const w of [A, B]) w.lod.setPrefs({ degradeDistance: dd });
    const rootsA: THREE.Object3D[] = [], rootsB: THREE.Object3D[] = [], spots: THREE.Vector3[] = [], guids: number[] = [];
    for (let i = 0; i < 12; i++) {
      const c = CREATURES[i % CREATURES.length], guid = 0x80003000 + i;
      const ang = i * 2.399963, d = 1.5 + i * 0.9;
      const at = new THREE.Vector3(Math.sin(ang) * d, 0, Math.cos(ang) * d);
      const a = create(A, c, guid), b = create(B, c, guid);
      a.position.copy(at); b.position.copy(at);
      rootsA.push(a); rootsB.push(b); spots.push(at); guids.push(guid);
    }
    const viewer = new THREE.Vector3();
    const dt = 1 / 30;
    // How far a creature's parts reach from its origin, from the pose the animation wrote (nothing poses the part nodes: the record is written from these frames).
    const reachOf = (i: number): number => {
      let r = 0;
      for (const fr of A.som.partFramesOf(guids[i]) ?? []) if (fr) r = Math.max(r, Math.hypot(fr.origin.x, fr.origin.y, fr.origin.z) * CREATURES[i % CREATURES.length].scale);
      return r;
    };
    const idleReach = new Map<number, number>(), maxReach = new Map<number, number>();
    let changes = 0, skipped = 0;
    let prev: string[] | null = null;
    const mm = (w: World, g: number) => w.som.getAnimated(g)?.motionManager;
    for (let f = 0; f < 720; f++) {
      const all = (fn: (m: NonNullable<ReturnType<typeof mm>>, i: number) => void): void => {
        for (const w of [A, B]) guids.forEach((g, i) => { const m = mm(w, g); if (m) fn(m, i); });
      };
      if (f === 60) all((m, i) => { m.setForwardMotion(i % 2 ? MotionCommand.RunForward : MotionCommand.WalkForward, 1); });
      if (f === 200) all((m) => { m.setForwardMotion(MotionCommand.Ready, 1); m.setStance(MotionCommand.HandCombat); });
      if (f >= 240 && f < 480 && f % 40 === 0) all((m, i) => { m.queueAction([MotionCommand.AttackHigh1, MotionCommand.AttackMed1, MotionCommand.AttackLow1][(i + f / 40) % 3], 1); });
      if (f === 500) all((m) => { m.playDeath(MotionCommand.Dead & 0xffff, 1); });
      step(A, dt);
      step(B, dt);
      for (let i = 0; i < spots.length; i++) { rootsA[i].position.copy(spots[i]); rootsB[i].position.copy(spots[i]); }
      A.scene.updateMatrixWorld();
      B.scene.updateMatrixWorld();
      // Parked about 4..14 m from the pack (inside the per-part radius of the near ones), creeping.
      viewer.set(Math.sin(f * 0.01) * 3, 1.6, 8 + Math.sin(f * 0.004) * 5);
      setLodFastOverride(false); A.lod.updateParts(viewer, A.scene);
      setLodFastOverride(true); B.lod.updateParts(viewer, B.scene);
      skipped += B.lod.lastUpdate.fastSkipped;
      const sa = snapshot(rootsA), sb = snapshot(rootsB);
      for (let i = 0; i < sa.length; i++) if (sa[i] !== sb[i]) expect(sb[i], `frame ${f}`).toBe(sa[i]);
      if (prev && prev.length === sa.length) for (let i = 0; i < sa.length; i++) if (sa[i] !== prev[i]) changes++;
      prev = sa;
      rootsA.forEach((_r, i) => { const x = reachOf(i); if (f === 50) idleReach.set(i, x); maxReach.set(i, Math.max(maxReach.get(i) ?? 0, x)); });
    }
    // Not vacuous: the motions reached farther than the idle pose did for some creature, levels changed, and the grouped path skipped work.
    expect([...maxReach].some(([i, r]) => r > (idleReach.get(i) ?? 0) * 1.15)).toBe(true);
    expect(changes).toBeGreaterThan(0);
    expect(skipped).toBeGreaterThan(0);
    // The reach resample fired: some group was re-evaluated because a motion took its parts past the reach its range was built with.
    expect(B.lod.groupCensus().reachResamples, 'groups re-evaluated by the reach resample').toBeGreaterThan(0);
  });

  // C1b-3c: DegradeLod reads an animated creature's part poses from the object's RECORD (nothing poses a server object's part nodes any more). The golden is the per-frame digest
  // of every node's visible flag, degrade level and (non-part) quaternion, recorded from the code at the base of C1b-3c, where AnimatedEntity posed the part nodes and DegradeLod
  // measured those. A creature mid-walk, run, attack and death at degrade distance 0 and 20 changes levels with its limbs' reach, so a rest pose (the old nodes never posed)
  // gives a different digest series.
  const POSE_GOLDEN = JSON.parse(readFileSync(new URL('./fixtures/c1b3c-degrade-pose-golden.json', import.meta.url), 'utf8')) as { runs: Record<string, { digests: string[]; distinct: number }> };
  const poseDigest = (roots: readonly THREE.Object3D[]): string => {
    const out: string[] = [];
    roots.forEach((root, ri) => {
      let i = 0;
      root.traverse((o) => {
        if ((o as { isLight?: boolean }).isLight) return; // C1b-3f-4: the golden was re-recorded from the base code without the three Setup light nodes (deleted)
        const lvl = (o.userData.acDegrade as { level?: number } | undefined)?.level;
        const q = o.quaternion;
        const isPart = /^part_\d+$/.test(o.name);
        out.push(`${ri}/${i++} ${o.visible ? 1 : 0} ${lvl ?? '-'} ${isPart ? '' : [q.x, q.y, q.z, q.w].map((v) => (Math.round(v * 1e6) / 1e6 + 0).toFixed(6)).join(',')}`);
      });
    });
    return createHash('sha1').update(out.join('\n')).digest('hex').slice(0, 16);
  };
  for (const fast of [false, true]) for (const dd of [0, 20]) it(`animated creatures: the degrade levels and holder orientations equal the old node path's (golden), fast=${fast} degrade distance ${dd}`, () => {
    setLodFastOverride(fast);
    const W = world(portal);
    W.lod.setPrefs({ degradeDistance: dd });
    const roots: THREE.Object3D[] = [], spots: THREE.Vector3[] = [], guids: number[] = [];
    for (let i = 0; i < 12; i++) {
      const c = CREATURES[i % CREATURES.length], guid = 0x80003000 + i;
      const ang = i * 2.399963, d = 1.5 + i * 0.9;
      const at = new THREE.Vector3(Math.sin(ang) * d, 0, Math.cos(ang) * d);
      const a = create(W, c, guid);
      a.position.copy(at);
      roots.push(a); spots.push(at); guids.push(guid);
    }
    const viewer = new THREE.Vector3();
    const want = POSE_GOLDEN.runs[`fast=${fast},dd=${dd}`];
    const got: string[] = [];
    for (let f = 0; f < 720; f++) {
      const all = (fn: (m: NonNullable<ReturnType<ServerObjectManager['getAnimated']>>['motionManager'], i: number) => void): void => {
        guids.forEach((g, i) => { const e = W.som.getAnimated(g); if (e) fn(e.motionManager, i); });
      };
      if (f === 60) all((m, i) => { m.setForwardMotion(i % 2 ? MotionCommand.RunForward : MotionCommand.WalkForward, 1); });
      if (f === 200) all((m) => { m.setForwardMotion(MotionCommand.Ready, 1); m.setStance(MotionCommand.HandCombat); });
      if (f >= 240 && f < 480 && f % 40 === 0) all((m, i) => { m.queueAction([MotionCommand.AttackHigh1, MotionCommand.AttackMed1, MotionCommand.AttackLow1][(i + f / 40) % 3], 1); });
      if (f === 500) all((m) => { m.playDeath(MotionCommand.Dead & 0xffff, 1); });
      step(W, 1 / 30);
      for (let i = 0; i < spots.length; i++) roots[i].position.copy(spots[i]);
      W.scene.updateMatrixWorld();
      viewer.set(Math.sin(f * 0.01) * 3, 1.6, 8 + Math.sin(f * 0.004) * 5);
      W.lod.updateParts(viewer, W.scene);
      got.push(poseDigest(roots));
    }
    expect(new Set(got).size, 'not a constant series').toBe(want.distinct);
    const firstBad = got.findIndex((d, f) => d !== want.digests[f]);
    expect(firstBad, `first frame whose digest differs from the golden`).toBe(-1);
    if (fast) expect(W.lod.groupCensus().reachResamples, 'the reach resample fired on the real pose').toBeGreaterThan(0);
  }, 240_000);
});

describe('lod fast (plain graphs)', () => {
  afterEach(() => { setLodFastOverride(null); });

  it('a billboard level is oriented every frame on both paths; a chain-less registration and a part reparented between frames agree', () => {
    const mk = (): { lod: DegradeLod; scene: THREE.Scene; root: THREE.Group; parts: THREE.Group[] } => {
      const lod = new DegradeLod(null);
      const chain: DegradeChain = {
        infoId: 1, levelIds: [0x01000001, 0x01000002], sortCenter: new THREE.Vector3(0, 0.5, 0),
        degrades: [
          { gfxObjId: 0x01000001, degradeMode: 1, minDist: 0, idealDist: 10, maxDist: 20 },
          { gfxObjId: 0x01000002, degradeMode: 2, minDist: 1e9, idealDist: 1e9, maxDist: 1e9 },
        ],
      } as unknown as DegradeChain;
      lod.setChain(0x01000001, chain);
      const scene = new THREE.Scene();
      const root = new THREE.Group();
      scene.add(root);
      const parts: THREE.Group[] = [];
      for (let i = 0; i < 3; i++) {
        const part = new THREE.Group();
        part.position.set(i, 0, 0);
        part.add(new THREE.Mesh(new THREE.BoxGeometry(), new THREE.MeshBasicMaterial()));
        root.add(part);
        lod.attachPart(part, 0x01000001, () => { const g = new THREE.Group(); g.add(new THREE.Mesh(new THREE.BoxGeometry(), new THREE.MeshBasicMaterial())); return g; }, root);
        parts.push(part);
      }
      return { lod, scene, root, parts };
    };
    const A = mk(), B = mk();
    const viewer = new THREE.Vector3();
    for (let f = 0; f < 200; f++) {
      viewer.set(Math.sin(f * 0.1) * 3, 1, 5 + f * 0.6);
      if (f === 120) { const other = new THREE.Group(); A.scene.add(other); other.add(A.parts[2]); const o2 = new THREE.Group(); B.scene.add(o2); o2.add(B.parts[2]); }
      for (const w of [A, B]) { w.root.rotation.y = f * 0.03; w.scene.updateMatrixWorld(); }
      setLodFastOverride(false); A.lod.updateParts(viewer, A.scene);
      setLodFastOverride(true); B.lod.updateParts(viewer, B.scene);
      expect(snapshot([B.scene]), `frame ${f}`).toEqual(snapshot([A.scene]));
    }
    expect(levels([A.scene]).get(1)).toBeGreaterThan(0);
  });

  /** One object (root at the origin), one part per offset, on a three-level Normal chain: level 0 below 4 m, 1 to 6 m, 2 beyond. */
  const mkBands = (offsets: readonly THREE.Vector3[]): { lod: DegradeLod; scene: THREE.Scene; root: THREE.Group } => {
    const lod = new DegradeLod(null);
    lod.setPrefs({ degradeDistance: 0 });
    const chain: DegradeChain = {
      infoId: 2, levelIds: [0x01000011, 0x01000012, 0x01000013], sortCenter: new THREE.Vector3(),
      degrades: [
        { gfxObjId: 0x01000011, degradeMode: 1, minDist: 4, idealDist: 4, maxDist: 4 },
        { gfxObjId: 0x01000012, degradeMode: 1, minDist: 6, idealDist: 6, maxDist: 6 },
        { gfxObjId: 0x01000013, degradeMode: 1, minDist: 1e9, idealDist: 1e9, maxDist: 1e9 },
      ],
    } as unknown as DegradeChain;
    lod.setChain(0x01000011, chain);
    const scene = new THREE.Scene();
    const root = new THREE.Group();
    scene.add(root);
    for (const at of offsets) {
      const part = new THREE.Group();
      part.position.copy(at);
      part.add(new THREE.Mesh(new THREE.BoxGeometry(0.2, 0.2, 0.2), new THREE.MeshBasicMaterial()));
      root.add(part);
      lod.attachPart(part, 0x01000011, () => { const g = new THREE.Group(); g.add(new THREE.Mesh(new THREE.BoxGeometry(0.2, 0.2, 0.2), new THREE.MeshBasicMaterial())); return g; }, root);
    }
    return { lod, scene, root };
  };
  const twinRun = (A: ReturnType<typeof mkBands>, B: ReturnType<typeof mkBands>, frames: number, step: (f: number, viewer: THREE.Vector3) => void): number => {
    const viewer = new THREE.Vector3();
    let changes = 0;
    let prev = snapshot([A.scene]);
    for (let f = 0; f < frames; f++) {
      step(f, viewer);
      for (const w of [A, B]) w.scene.updateMatrixWorld();
      setLodFastOverride(false); A.lod.updateParts(viewer, A.scene);
      setLodFastOverride(true); B.lod.updateParts(viewer, B.scene);
      const sa = snapshot([A.scene]);
      expect(snapshot([B.scene]), `frame ${f}`).toEqual(sa);
      for (let i = 0; i < sa.length; i++) if (sa[i] !== prev[i]) changes++;
      prev = sa;
    }
    return changes;
  };

  it('per-part distances: a limb swinging across a band edge while the origin stays put changes level on both paths (the reach slack)', () => {
    const A = mkBands([new THREE.Vector3(1.5, 0, 0)]), B = mkBands([new THREE.Vector3(1.5, 0, 0)]);
    // The viewer stands 3 m away (inside the 5 m per-part radius); the root turns, so the part's distance runs 1.5 .. 4.5 m.
    const changes = twinRun(A, B, 260, (f, viewer) => {
      viewer.set(0, 0, 3);
      for (const w of [A, B]) w.root.rotation.y = f * 0.05;
    });
    expect(changes).toBeGreaterThanOrEqual(4);
  });

  it('a change of distance branch (object distance to per-part distance at 5 m) is evaluated, not taken on the old range', () => {
    const A = mkBands([new THREE.Vector3(0, 0, 1.5)]), B = mkBands([new THREE.Vector3(0, 0, 1.5)]);
    // The viewer walks in along the part's side: at 5.2 m the object distance gives level 1 (4 .. 6 m); just inside 5 m the part,
    // 1.5 m nearer, is under 4 m (level 0) while the origin distance is still inside the old range.
    const changes = twinRun(A, B, 120, (f, viewer) => { viewer.set(0, 0, 7 - f * 0.04); });
    expect(changes).toBeGreaterThanOrEqual(2);
    expect(B.lod.lastUpdate.evaluated + (B.lod.lastUpdate as { fastSkipped?: number }).fastSkipped!).toBe(1);
  });

  it('a part reparented under a no-degrade group between frames takes the new parent\'s marks on both paths (the group is not trusted)', () => {
    const A = mkBands([new THREE.Vector3(1.5, 0, 0)]), B = mkBands([new THREE.Vector3(1.5, 0, 0)]);
    const holders = [A, B].map((w) => { const g = new THREE.Group(); g.userData[DegradeLod.NO_DEGRADE_KEY] = true; w.scene.add(g); return g; });
    const changes = twinRun(A, B, 40, (f, viewer) => {
      viewer.set(0, 0, 12); // level 2 until the move, level 0 (no degrade) after it
      if (f === 10) [A, B].forEach((w, k) => holders[k].add(w.root.children[0]));
    });
    expect(changes).toBeGreaterThanOrEqual(1);
  });

  it('an object translating across band edges with the viewer still, and a viewer teleporting between bands, agree every frame', () => {
    const A = mkBands([new THREE.Vector3(0.5, 0, 0)]), B = mkBands([new THREE.Vector3(0.5, 0, 0)]);
    const jumps = [3, 300, 5.5, 2, 40, 4.5];
    const changes = twinRun(A, B, 300, (f, viewer) => {
      if (f < 150) { viewer.set(0, 0, 0); for (const w of [A, B]) w.root.position.set(0, 0, 2 + f * 0.05); }
      else { for (const w of [A, B]) w.root.position.set(0, 0, 0); viewer.set(0, 0, jumps[Math.floor((f - 150) / 25) % jumps.length]); }
    });
    expect(changes).toBeGreaterThanOrEqual(6);
  });

  it('a part equipped into an existing group mid-run is levelled on both paths, and only the touched group is evaluated (review 3 A2)', () => {
    const offs = [new THREE.Vector3(0.5, 0, 0), new THREE.Vector3(-0.5, 0, 0)];
    const A = mkBands(offs), B = mkBands(offs);
    // Two more objects in B's world (and A's), so a full rebuild would show as three groups evaluated.
    const extra = (w: ReturnType<typeof mkBands>, x: number): THREE.Group => {
      const root = new THREE.Group(); root.position.set(x, 0, 0); w.scene.add(root);
      const part = new THREE.Group(); part.add(new THREE.Mesh(new THREE.BoxGeometry(0.2, 0.2, 0.2), new THREE.MeshBasicMaterial())); root.add(part);
      w.lod.attachPart(part, 0x01000011, () => { const g = new THREE.Group(); g.add(new THREE.Mesh(new THREE.BoxGeometry(0.2, 0.2, 0.2), new THREE.MeshBasicMaterial())); return g; }, root);
      return root;
    };
    for (const w of [A, B]) { extra(w, 30); extra(w, -30); }
    const equip = (w: ReturnType<typeof mkBands>): void => {
      const part = new THREE.Group(); part.position.set(0, 0.8, 0.3); part.add(new THREE.Mesh(new THREE.BoxGeometry(0.2, 0.2, 0.2), new THREE.MeshBasicMaterial()));
      w.root.add(part);
      w.lod.attachPart(part, 0x01000011, () => { const g = new THREE.Group(); g.add(new THREE.Mesh(new THREE.BoxGeometry(0.2, 0.2, 0.2), new THREE.MeshBasicMaterial())); return g; }, w.root);
    };
    let evaluatedOnEquip = -1;
    twinRun(A, B, 60, (f, viewer) => {
      viewer.set(0, 0, 5);
      if (f === 30) { equip(A); equip(B); }
      if (f === 31) evaluatedOnEquip = B.lod.lastUpdate.groupsEvaluated; // read after frame 30's update
      if (f === 45) for (const w of [A, B]) w.lod.resetParts(); // levels set outside updateParts: every range is dropped
    });
    expect(evaluatedOnEquip).toBe(1);
    expect(B.lod.partCount).toBe(5);
  });

  it('parts of different objects under one parent (fallback statics under a landblock group) agree every frame (never one shared range)', () => {
    const mk = (): ReturnType<typeof mkBands> => {
      const w = mkBands([]);
      const xs = [0, 3, 7, 12];
      for (const x of xs) {
        const part = new THREE.Group(); part.position.set(x, 0, 0);
        part.add(new THREE.Mesh(new THREE.BoxGeometry(0.2, 0.2, 0.2), new THREE.MeshBasicMaterial()));
        w.root.add(part);
        w.lod.attachPart(part, 0x01000011, () => { const g = new THREE.Group(); g.add(new THREE.Mesh(new THREE.BoxGeometry(0.2, 0.2, 0.2), new THREE.MeshBasicMaterial())); return g; }, part);
      }
      return w;
    };
    const A = mk(), B = mk();
    const changes = twinRun(A, B, 200, (f, viewer) => { viewer.set(-3 + f * 0.1, 0, 1); });
    expect(changes).toBeGreaterThanOrEqual(6);
    expect(B.lod.lastUpdate.fastSkipped).toBe(0);
  });

  it('an object that moves away under a shared parent is levelled the same frame (a mixed group never borrows its first object\'s range)', () => {
    const mk = (): ReturnType<typeof mkBands> => {
      const w = mkBands([]);
      for (const x of [0, 0.4]) {
        const part = new THREE.Group(); part.position.set(x, 0, 0);
        part.add(new THREE.Mesh(new THREE.BoxGeometry(0.2, 0.2, 0.2), new THREE.MeshBasicMaterial()));
        w.root.add(part);
        w.lod.attachPart(part, 0x01000011, () => { const g = new THREE.Group(); g.add(new THREE.Mesh(new THREE.BoxGeometry(0.2, 0.2, 0.2), new THREE.MeshBasicMaterial())); return g; }, part);
      }
      return w;
    };
    const A = mk(), B = mk();
    // Viewer 0.5 m from the first object: inside level 0's range even after a shared slack of 0.4 * 2 + 2 m. The second object
    // jumps to 10 m at frame 20 (between the resamples at 14 and 29): level 2 on the per-part path that frame.
    const viewer = new THREE.Vector3(0, 0, 0.5);
    let changedAt = -1;
    let prev = '';
    for (let f = 0; f < 40; f++) {
      if (f === 20) for (const w of [A, B]) w.root.children[1].position.set(10, 0, 0);
      for (const w of [A, B]) w.scene.updateMatrixWorld();
      setLodFastOverride(false); A.lod.updateParts(viewer, A.scene);
      setLodFastOverride(true); B.lod.updateParts(viewer, B.scene);
      const a = JSON.stringify(snapshot([A.scene]));
      if (f > 0 && a !== prev && changedAt < 0) changedAt = f;
      prev = a;
      expect(JSON.stringify(snapshot([B.scene])), `frame ${f}`).toBe(a);
    }
    expect(changedAt, 'the move changes the per-part level (non-vacuous)').toBe(20);
  });

  it('a limb that jumps far past its slack while the root stays still is levelled again within LOD_FAST_REACH_RESAMPLE frames (the reach resample)', () => {
    const A = mkBands([new THREE.Vector3(0.3, 0, 0)]), B = mkBands([new THREE.Vector3(0.3, 0, 0)]);
    const viewer = new THREE.Vector3(0, 0, 1); // origin 1 m, inside level 0's range less the slack (4 - 2.6 m); the jumped limb at 11 m: level 2
    let caughtAt = -1;
    for (let f = 0; f < 60; f++) {
      if (f === 20) for (const w of [A, B]) w.root.children[0].position.set(0, 0, -10);
      for (const w of [A, B]) w.scene.updateMatrixWorld();
      setLodFastOverride(false); A.lod.updateParts(viewer, A.scene);
      setLodFastOverride(true); B.lod.updateParts(viewer, B.scene);
      const same = JSON.stringify(snapshot([A.scene])) === JSON.stringify(snapshot([B.scene]));
      if (f < 20) expect(same, `frame ${f}`).toBe(true);
      if (f >= 20 && same && caughtAt < 0) caughtAt = f;
      if (caughtAt >= 0) expect(same, `frame ${f} (after the catch at ${caughtAt})`).toBe(true);
    }
    expect(caughtAt).toBeGreaterThanOrEqual(20);
    expect(caughtAt).toBeLessThan(20 + LOD_FAST_REACH_RESAMPLE + 1);
  });

  /** A part (one small box) under `parent`, registered with the band chain; `object` defaults to `parent`. */
  const addPart = (w: ReturnType<typeof mkBands>, parent: THREE.Object3D, at: THREE.Vector3, object: THREE.Object3D | null = parent): THREE.Group => {
    const part = new THREE.Group(); part.position.copy(at);
    part.add(new THREE.Mesh(new THREE.BoxGeometry(0.2, 0.2, 0.2), new THREE.MeshBasicMaterial()));
    parent.add(part);
    w.lod.attachPart(part, 0x01000011, () => { const g = new THREE.Group(); g.add(new THREE.Mesh(new THREE.BoxGeometry(0.2, 0.2, 0.2), new THREE.MeshBasicMaterial())); return g; }, object ?? part);
    return part;
  };
  /** One frame of both worlds: matrices, A on the per-part path, B grouped; returns whether every node agrees. */
  const step2 = (A: ReturnType<typeof mkBands>, B: ReturnType<typeof mkBands>, viewer: THREE.Vector3): boolean => {
    for (const w of [A, B]) w.scene.updateMatrixWorld();
    setLodFastOverride(false); A.lod.updateParts(viewer, A.scene);
    setLodFastOverride(true); B.lod.updateParts(viewer, B.scene);
    return JSON.stringify(snapshot([A.scene])) === JSON.stringify(snapshot([B.scene]));
  };

  it('the reach resample reaches a group within LOD_FAST_REACH_RESAMPLE frames while earlier groups are removed one per frame (the stagger key is fixed per group, review 4 F2)', () => {
    const mk = (): { w: ReturnType<typeof mkBands>; roots: THREE.Group[]; limb: THREE.Group } => {
      const w = mkBands([]);
      const roots: THREE.Group[] = [];
      let limb: THREE.Group | null = null;
      for (let i = 0; i < 40; i++) {
        const r = new THREE.Group(); w.scene.add(r); roots.push(r);
        limb = addPart(w, r, new THREE.Vector3(0.3, 0, 0));
      }
      return { w, roots, limb: limb! };
    };
    const A = mk(), B = mk();
    // Viewer 1 m from every origin: level 0 with the slack. From frame 10 one EARLIER group leaves per frame, so the target's
    // array index falls by one while the frame rises by one: keyed on the index, its resample turn would never come
    // ((frame + index) % 15 stays 5). The target's limb jumps to 11 m (level 2) at frame 20.
    const viewer = new THREE.Vector3(0, 0, 1);
    let caughtAt = -1;
    for (let f = 0; f < 60; f++) {
      if (f >= 10 && f < 45) for (const x of [A, B]) x.w.scene.remove(x.roots[f - 10]);
      if (f === 20) for (const x of [A, B]) x.limb.position.set(0, 0, -10);
      const same = step2(A.w, B.w, viewer);
      if (f < 20) expect(same, `frame ${f}`).toBe(true);
      if (f >= 20 && same && caughtAt < 0) caughtAt = f;
      if (caughtAt >= 0) expect(same, `frame ${f} (after the catch at ${caughtAt})`).toBe(true);
    }
    expect(caughtAt).toBeGreaterThanOrEqual(20);
    expect(caughtAt, 'caught within one resample period, during the removals').toBeLessThan(20 + LOD_FAST_REACH_RESAMPLE);
  });

  it('a rebuild keeps no removed entry (the scratch list is emptied), the last part\'s removal deletes its group, and dispose drops every group (review 4 F3, F4)', () => {
    const w = mkBands([new THREE.Vector3(0.3, 0, 0), new THREE.Vector3(-0.3, 0, 0), new THREE.Vector3(0, 0.3, 0)]);
    const other = new THREE.Group(); w.scene.add(other);
    const lone = addPart(w, other, new THREE.Vector3(0.2, 0, 0));
    const viewer = new THREE.Vector3(0, 0, 1);
    setLodFastOverride(true);
    const run = (n: number): void => { for (let f = 0; f < n; f++) { w.scene.updateMatrixWorld(); w.lod.updateParts(viewer, w.scene); } };
    run(3);
    expect(w.lod.groupCensus()).toMatchObject({ groups: 2, keyed: 2, entries: 4, scratch: 0 });
    w.root.remove(w.root.children[1]); // one part of the first object leaves: pruned, then the group's list shrinks at the rebuild
    run(3);
    expect(w.lod.groupCensus(), 'no group holds the removed entry, in its list or its scratch').toMatchObject({ groups: 2, keyed: 2, entries: 3, scratch: 0 });
    other.remove(lone); // the second object's only part: its group goes
    run(3);
    expect(w.lod.groupCensus(), 'the emptied group is deleted').toMatchObject({ groups: 1, keyed: 1, entries: 2, scratch: 0 });
    w.lod.dispose();
    expect(w.lod.groupCensus()).toMatchObject({ groups: 0, keyed: 0, entries: 0, scratch: 0 });
  });

  it('a group built solo that gains another object\'s part mid-run takes the per-part path, and goes back when the part leaves (review 4 F4)', () => {
    const A = mkBands([new THREE.Vector3(0.3, 0, 0), new THREE.Vector3(-0.3, 0, 0)]), B = mkBands([new THREE.Vector3(0.3, 0, 0), new THREE.Vector3(-0.3, 0, 0)]);
    const viewer = new THREE.Vector3(0, 0, 0.5);
    const extra: THREE.Group[] = [];
    let skippedLate = 0, sawLevel2 = false;
    for (let f = 0; f < 60; f++) {
      // Frame 10: a part that is its OWN object, under the same parent. Frame 20: it moves to 10 m (level 2 on the per-part path
      // that frame): a group still marked solo would hold it at level 0 on the first object's range. Frame 30: it leaves.
      if (f === 10) for (const w of [A, B]) extra.push(addPart(w, w.root, new THREE.Vector3(0.2, 0, 0), null));
      if (f === 20) for (const p of extra) p.position.set(10, 0, 0);
      if (f === 30) for (const p of extra) p.parent!.remove(p);
      expect(step2(A, B, viewer), `frame ${f}`).toBe(true);
      if (f >= 40) skippedLate += B.lod.lastUpdate.fastSkipped;
      if (f >= 20 && f < 30 && (levels([A.scene]).get(2) ?? 0) > 0) sawLevel2 = true;
    }
    expect(sawLevel2, 'the moved part reached level 2 on the per-part path (non-vacuous)').toBe(true);
    expect(skippedLate, 'solo again once the part left: the group skips').toBeGreaterThan(0);
  });

  it('a limb that swings out by less than the slack between two resamples keeps the per-part level every frame (the slack covers the frames in between)', () => {
    const A = mkBands([new THREE.Vector3(0.3, 0, 0)]), B = mkBands([new THREE.Vector3(0.3, 0, 0)]);
    // Origin 3.5 m from the viewer: level 0 (under 4 m) by 0.5 m. With the slack (0.3 * 2 + 2 m) the group is never in range and
    // is evaluated every frame; with no slack it would be in range, and the swing at frame 20 (between the resamples at frames 14
    // and 29) would keep level 0 for nine frames while the per-part path gives level 1.
    const viewer = new THREE.Vector3(0, 0, 3.5);
    let changedAt = -1;
    let prev = '';
    for (let f = 0; f < 40; f++) {
      if (f === 20) for (const w of [A, B]) w.root.children[0].position.set(0, 0, -0.8);
      for (const w of [A, B]) w.scene.updateMatrixWorld();
      setLodFastOverride(false); A.lod.updateParts(viewer, A.scene);
      setLodFastOverride(true); B.lod.updateParts(viewer, B.scene);
      const a = JSON.stringify(snapshot([A.scene]));
      if (f > 0 && a !== prev && changedAt < 0) changedAt = f;
      prev = a;
      expect(JSON.stringify(snapshot([B.scene])), `frame ${f}`).toBe(a);
    }
    expect(changedAt, 'the swing changes the per-part level (non-vacuous)').toBe(20);
  });
});
