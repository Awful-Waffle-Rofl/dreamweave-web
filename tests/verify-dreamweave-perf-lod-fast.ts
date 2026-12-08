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
import { existsSync } from 'node:fs';
import * as THREE from 'three';
import type { DatDatabase } from '../packages/dat-parser/src/DatDatabase.js';
import { DegradeLod, type DegradeChain } from '../packages/renderer/src/models/DegradeLod.js';
import { MaterialFactory } from '../packages/renderer/src/models/MaterialFactory.js';
import { ModelRenderer } from '../packages/renderer/src/models/ModelRenderer.js';
import { SetupModelRenderer } from '../packages/renderer/src/models/SetupModelRenderer.js';
import { TextureManager } from '../packages/renderer/src/models/TextureManager.js';
import { AppearanceManager } from '../packages/renderer/src/models/AppearanceManager.js';
import { ServerObjectManager } from '../packages/renderer/src/world/ServerObjectManager.js';
import { setElidePartsOverride } from '../packages/renderer/src/dreamweave/perf/perfSwitch.js';
import { lodFastOn, setLodFastOverride } from '../packages/renderer/src/dreamweave/perf/lodFast.js';
import { DAT_PATHS, openDat } from './_harness/dat.js';

const CREATURES = [
  { setup: 0x02000a43, mtable: 150995131, palette: 67113247, scale: 1.1, state: 1032 },
  { setup: 0x02000a95, mtable: 150995133, palette: 67113270, scale: 7, state: 1032 },
  { setup: 0x020008f9, mtable: 150995096, palette: 67111919, scale: 1.65, state: 3080 },
  { setup: 0x02000037, mtable: 150994971, palette: 67109307, scale: 1.1, state: 1032 },
] as const;

interface World { som: ServerObjectManager; scene: THREE.Scene; lod: DegradeLod }

function world(portal: DatDatabase): World {
  const mf = new MaterialFactory(portal, new TextureManager(portal));
  const smr = new SetupModelRenderer(portal, new ModelRenderer(portal, mf));
  const lod = new DegradeLod(portal);
  smr.setDegradeLod(lod);
  const scene = new THREE.Scene();
  const som = new ServerObjectManager(smr, new AppearanceManager(portal), scene);
  som.setPortalDb(portal);
  return { som, scene, lod };
}

function create(som: ServerObjectManager, c: (typeof CREATURES)[number], guid: number): THREE.Object3D {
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
  expect(o?.mesh, `setup 0x${c.setup.toString(16)} built`).toBeTruthy();
  return o!.mesh!;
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
      const a = create(A.som, c, guid), b = create(B.som, c, guid);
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
      if (f === 600) { A.som.deleteObject(guids[7]); B.som.deleteObject(guids[7]); rootsA.splice(7, 1); rootsB.splice(7, 1); guids.splice(7, 1); spots.splice(7, 1); }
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
      A.som.updateAnimations(dt);
      B.som.updateAnimations(dt);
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
});
