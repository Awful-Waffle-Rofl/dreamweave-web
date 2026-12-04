/**
 * DreamWeave nested part skip (scene/HiddenSubtreeMatrixSkip.ts): inside a visible server object the per-frame
 * matrix walk does not visit hidden plain meshes (DegradeLod's swapped-out level-0 meshes, unused `lod_N` holders).
 *
 * Proved against real three.js, with a mirrored world that runs three's stock walk:
 *   - the walk visits exactly the skipped hidden nodes fewer;
 *   - every drawn node's matrixWorld is bit-identical to the stock walk's, including a node shown after its part
 *     or object moved while it was hidden (refreshed by the `visible` accessor before any walk);
 *   - the pick (intersectObjectFresh, and the real ServerObjectManager.pickAtScreenPos) returns the stock hit list
 *     after hidden parts moved, and an idle ray that cannot reach a stale part refreshes nothing.
 */
import { describe, it, expect, afterEach } from 'vitest';
import * as THREE from 'three';
import type { CreateObjectData } from '@ac/network';
import {
  installHiddenSubtreeMatrixSkip, intersectObjectFresh, isNestedSkipRoot, markNestedSkipRoot, nestedSkippable,
  setNestedPartSkip, skippedNestedNodeCount,
} from '../packages/renderer/src/scene/HiddenSubtreeMatrixSkip.js';
import { PART_SKIP_DREAMWEAVE_DEFAULT, perfSwitchOn } from '../packages/renderer/src/dreamweave/perf/perfSwitch.js';
import { ServerObjectManager } from '../packages/renderer/src/world/ServerObjectManager.js';

const baseUpdateMatrix = THREE.Object3D.prototype.updateMatrix;
afterEach(() => { THREE.Object3D.prototype.updateMatrix = baseUpdateMatrix; });

function rng(seed: number): () => number {
  let s = seed;
  return () => ((s = (s * 1103515245 + 12345) & 0x7fffffff) / 0x7fffffff);
}

const geo = new THREE.BoxGeometry(1, 1, 1);
const mesh = (name: string, x = 0, y = 0, z = 0): THREE.Mesh => {
  const m = new THREE.Mesh(geo, new THREE.MeshBasicMaterial());
  m.name = name; m.position.set(x, y, z);
  return m;
};
const group = (name: string, ...kids: THREE.Object3D[]): THREE.Group => {
  const g = new THREE.Group(); g.name = name;
  for (const k of kids) g.add(k);
  return g;
};

class Synced extends THREE.Object3D {
  override updateMatrixWorld(force?: boolean): void { super.updateMatrixWorld(force); }
}

/**
 * One server object shaped like a degraded NPC. Skippable when hidden: part_0's two base meshes, part_0/lod_2
 * (2 meshes), part_1/lod_1 (1 mesh) = 7 nodes. Not skippable: a hidden group holding a light, a hidden mesh with a
 * child, a hidden held copy (`userData.wieldedGuid`), a hidden mesh under a node that overrides updateMatrixWorld,
 * an InstancedMesh.
 */
function npc(i: number, tag = true): THREE.Group {
  const root = group(`server_${i}`);
  const p0 = group('part_0', mesh('base_a', 0, 0.5, 0), mesh('base_b', 0.3, 0.9, 0),
    group('lod_1', mesh('l1')), group('lod_2', mesh('l2a', 0, 0.2, 0), mesh('l2b', 0.1, 0.4, 0)));
  p0.position.set(0, 1, 0);
  const p1 = group('part_1', mesh('base_c', 0, 0, 0.4), group('lod_1', mesh('l1c')));
  p1.position.set(0.5, 1.5, 0);
  const lit = group('lit', mesh('lm'), new THREE.PointLight());
  const withKid = mesh('withKid'); withKid.add(mesh('kid'));
  const held = group('wielded_1', mesh('sword', 0, 0, 1)); held.userData.wieldedGuid = 0x80000001;
  const synced = new Synced(); synced.name = 'synced'; synced.add(mesh('underSynced'));
  const inst = new THREE.InstancedMesh(geo, new THREE.MeshBasicMaterial(), 2); inst.name = 'inst';
  p1.add(lit, withKid, held, synced, inst);
  root.add(p0, p1);
  root.position.set(i * 4, 0, -10);
  for (const n of ['base_a', 'base_b']) p0.getObjectByName(n)!.visible = false;
  p0.getObjectByName('lod_2')!.visible = false;
  (p1.children[1] as THREE.Object3D).visible = false; // part_1/lod_1
  lit.visible = false; withKid.visible = false; held.visible = false; inst.visible = false;
  (synced.children[0] as THREE.Object3D).visible = false;
  if (tag) markNestedSkipRoot(root);
  return root;
}
const SKIPPABLE_PER_NPC = 7;

interface World { scene: THREE.Scene; roots: THREE.Group[]; nodes: THREE.Object3D[] }

/** `skip`: the scene runs the hidden-subtree skip with the nested part skip on; otherwise three's stock walk. */
function world(skip: boolean, count = 4): World {
  const scene = new THREE.Scene();
  if (skip) { installHiddenSubtreeMatrixSkip(scene); setNestedPartSkip(scene, true); }
  const roots: THREE.Group[] = [];
  for (let i = 0; i < count; i++) { const r = npc(i); roots.push(r); scene.add(r); }
  const nodes: THREE.Object3D[] = [];
  scene.traverse((o) => { if (o !== scene) nodes.push(o); });
  return { scene, roots, nodes };
}

function chainVisible(o: THREE.Object3D): boolean {
  for (let n: THREE.Object3D | null = o; n; n = n.parent) if (!n.visible) return false;
  return true;
}

/** World matrix composed from the local transforms up the chain. */
function expectedWorld(o: THREE.Object3D): THREE.Matrix4 {
  const chain: THREE.Object3D[] = [];
  for (let n: THREE.Object3D | null = o; n; n = n.parent) chain.unshift(n);
  const m = new THREE.Matrix4();
  const local = new THREE.Matrix4();
  for (const n of chain) { local.compose(n.position, n.quaternion, n.scale); m.multiply(local); }
  return m;
}

function expectSame(a: THREE.Object3D, b: THREE.Object3D, what: string): void {
  for (let i = 0; i < 16; i++) {
    if (a.matrixWorld.elements[i] !== b.matrixWorld.elements[i]) {
      throw new Error(`${what}: ${a.name} matrixWorld[${i}] ${a.matrixWorld.elements[i]} != stock ${b.matrixWorld.elements[i]}`);
    }
  }
}

/** Apply the same random frame of edits to both worlds (moves, turns, visibility flips). */
function randomEdits(r: () => number, a: World, b: World): void {
  for (let i = 0; i < a.nodes.length; i++) {
    const x = r(), y = r(), z = r(), t = r(), f = r(), v = r();
    for (const w of [a, b]) {
      const n = w.nodes[i];
      if (t < 0.25) n.position.set(n.position.x + (x - 0.5), n.position.y + (y - 0.5) * 0.2, n.position.z + (z - 0.5));
      if (f < 0.15) n.quaternion.setFromEuler(new THREE.Euler(x, y * 6, z));
      if (v < 0.06) n.visible = !n.visible;
    }
  }
}

function countUpdates(fn: () => void): number {
  let calls = 0;
  THREE.Object3D.prototype.updateMatrix = function (this: THREE.Object3D) { calls++; return baseUpdateMatrix.call(this); };
  try { fn(); } finally { THREE.Object3D.prototype.updateMatrix = baseUpdateMatrix; }
  return calls;
}

describe('nested part skip: the walk', () => {
  it('ships on in the DreamWeave edition, off with ?partskip=0 and off upstream', () => {
    expect(PART_SKIP_DREAMWEAVE_DEFAULT).toBe(true);
    const i = { search: '', dreamWeave: true, urlOverrides: false, dreamWeaveDefault: PART_SKIP_DREAMWEAVE_DEFAULT };
    expect(perfSwitchOn('partskip', i)).toBe(true);
    expect(perfSwitchOn('partskip', { ...i, search: '?partskip=0' })).toBe(false);
    expect(perfSwitchOn('partskip', { ...i, dreamWeave: false })).toBe(false);
  });

  it('visits exactly the skippable hidden nodes fewer than the walk without it', () => {
    const w = world(true, 3);
    w.scene.updateMatrixWorld(); // settle
    setNestedPartSkip(w.scene, false);
    const off = countUpdates(() => w.scene.updateMatrixWorld());
    expect(skippedNestedNodeCount(w.scene)).toBe(0);
    setNestedPartSkip(w.scene, true);
    const on = countUpdates(() => w.scene.updateMatrixWorld());
    expect(skippedNestedNodeCount(w.scene)).toBe(3 * SKIPPABLE_PER_NPC);
    expect(off - on).toBe(3 * SKIPPABLE_PER_NPC);
  });

  it('applies only to tagged roots, and only while its switch is on', () => {
    const scene = new THREE.Scene(); installHiddenSubtreeMatrixSkip(scene); setNestedPartSkip(scene, true);
    scene.add(npc(0, false));
    scene.updateMatrixWorld();
    expect(skippedNestedNodeCount(scene)).toBe(0);
    const tagged = new THREE.Scene(); installHiddenSubtreeMatrixSkip(tagged); setNestedPartSkip(tagged, false);
    tagged.add(npc(0));
    tagged.updateMatrixWorld();
    expect(skippedNestedNodeCount(tagged)).toBe(0);
  });

  it('a hidden part shown after its part and object moved is current at once, before any walk', () => {
    const w = world(true, 1);
    const root = w.roots[0];
    const part = root.getObjectByName('part_0')!;
    const base = part.getObjectByName('base_a')!;
    const lod2 = part.getObjectByName('lod_2')!;
    w.scene.updateMatrixWorld();
    const before = base.matrixWorld.clone();
    for (let f = 0; f < 5; f++) {
      root.position.x += 3; part.position.y += 0.5; part.quaternion.setFromEuler(new THREE.Euler(0, f, 0));
      w.scene.updateMatrixWorld();
    }
    // Skipped: still the matrix it had when it was hidden.
    expect(base.matrixWorld.equals(before)).toBe(true);
    base.visible = true;
    lod2.visible = true;
    for (const o of [base, lod2, ...lod2.children]) {
      const e = expectedWorld(o).elements, a = o.matrixWorld.elements;
      for (let i = 0; i < 16; i++) expect(a[i]).toBeCloseTo(e[i], 9);
    }
  });

  it('over random moves and visibility flips every drawn node is bit-identical to the stock walk', () => {
    const r = rng(9001);
    const a = world(true), b = world(false);
    let skippedFrames = 0;
    for (let frame = 0; frame < 400; frame++) {
      randomEdits(r, a, b);
      a.scene.updateMatrixWorld(); b.scene.updateMatrixWorld();
      if (skippedNestedNodeCount(a.scene) > 0) skippedFrames++;
      for (let i = 0; i < a.nodes.length; i++) if (chainVisible(a.nodes[i])) expectSame(a.nodes[i], b.nodes[i], `frame ${frame}`);
    }
    expect(skippedFrames).toBeGreaterThan(300);
  });

  it('the shown-before-walk matrices also match stock when the frame is drawn without a walk (indoor second pass)', () => {
    const r = rng(77);
    const a = world(true), b = world(false);
    for (let frame = 0; frame < 200; frame++) {
      // Edits, a walk, then visibility flips with no walk after: a pass rendering with auto-update off.
      randomEdits(r, a, b);
      a.scene.updateMatrixWorld(); b.scene.updateMatrixWorld();
      for (let i = 0; i < a.nodes.length; i++) {
        const v = r();
        if (v < 0.05) { a.nodes[i].visible = !a.nodes[i].visible; b.nodes[i].visible = a.nodes[i].visible; }
      }
      for (let i = 0; i < a.nodes.length; i++) if (chainVisible(a.nodes[i])) expectSame(a.nodes[i], b.nodes[i], `frame ${frame}`);
    }
  });
});

describe('nested part skip: picking', () => {
  type Hit = { d: number; px: number; py: number; pz: number; face: number | null | undefined; path: string };
  const pathOf = (o: THREE.Object3D, root: THREE.Object3D): string => {
    const p: number[] = [];
    for (let n: THREE.Object3D = o; n !== root; n = n.parent!) p.unshift(n.parent!.children.indexOf(n));
    return p.join('/');
  };
  const hits = (list: THREE.Intersection[], root: THREE.Object3D): Hit[] =>
    list.map((h) => ({ d: h.distance, px: h.point.x, py: h.point.y, pz: h.point.z, face: h.faceIndex, path: pathOf(h.object, root) }));

  /** Rays from a camera ahead of the row of objects, fanned over all of them. */
  function rays(): THREE.Raycaster[] {
    const out: THREE.Raycaster[] = [];
    const origin = new THREE.Vector3(6, 1.5, 6);
    for (let ix = -40; ix <= 40; ix++) {
      for (let iy = -6; iy <= 6; iy++) {
        const dir = new THREE.Vector3(ix * 0.012, iy * 0.03, -1).normalize();
        out.push(new THREE.Raycaster(origin, dir));
      }
    }
    return out;
  }

  it('hit lists equal three\'s full walk after hidden parts moved, and include hits on hidden parts', () => {
    const r = rng(4242);
    const a = world(true), b = world(false);
    const cast = rays();
    let compared = 0, hiddenHits = 0;
    for (let frame = 0; frame < 30; frame++) {
      randomEdits(r, a, b);
      a.scene.updateMatrixWorld(); b.scene.updateMatrixWorld();
      for (const rc of cast) {
        for (let k = 0; k < a.roots.length; k++) {
          if (!a.roots[k].visible) continue;
          const got = hits(intersectObjectFresh(rc, a.roots[k]), a.roots[k]);
          const want = hits(rc.intersectObject(b.roots[k], true), b.roots[k]);
          expect(got).toEqual(want);
          compared += want.length;
          for (const h of rc.intersectObject(b.roots[k], true)) if (!chainVisible(h.object)) hiddenHits++;
        }
      }
    }
    expect(compared).toBeGreaterThan(1000);
    expect(hiddenHits).toBeGreaterThan(100);
  });

  it('a hidden part moved after it went stale (its bound cached) is still found where stock finds it', () => {
    const a = world(true, 1), b = world(false, 1);
    // Straight down 3 m to the side of the object: nothing of it is there until lod_2 moves there.
    const rc = new THREE.Raycaster(new THREE.Vector3(3, 30, -10), new THREE.Vector3(0, -1, 0));
    for (const w of [a, b]) w.scene.updateMatrixWorld();
    expect(rc.intersectObject(b.roots[0], true)).toEqual([]);
    // Build the stale node's bound with a ray that misses it (aimed far away).
    const miss = new THREE.Raycaster(new THREE.Vector3(500, 30, 500), new THREE.Vector3(0, -1, 0));
    expect(intersectObjectFresh(miss, a.roots[0])).toEqual([]);
    for (const w of [a, b]) {
      const lod2 = w.roots[0].getObjectByName('lod_2')!;
      lod2.children[0].position.set(0, 0, 0);
      lod2.position.set(3, 0, 0); // moved while hidden, under the ray: the cached bound is out of date
      w.scene.updateMatrixWorld();
    }
    const got = hits(intersectObjectFresh(rc, a.roots[0]), a.roots[0]);
    const want = hits(rc.intersectObject(b.roots[0], true), b.roots[0]);
    expect(want.length).toBeGreaterThan(0);
    expect(got).toEqual(want);
  });

  it('an idle ray that cannot reach any stale part refreshes nothing; one that may reach it refreshes', () => {
    const a = world(true, 4);
    a.scene.updateMatrixWorld();
    a.roots[0].position.x += 1; a.scene.updateMatrixWorld();
    const miss = new THREE.Raycaster(new THREE.Vector3(-50, 1, 50), new THREE.Vector3(0, 0, 1));
    for (const root of a.roots) intersectObjectFresh(miss, root); // first pick builds the bounds
    const idle = countUpdates(() => { for (const root of a.roots) intersectObjectFresh(miss, root); });
    expect(idle).toBe(0);
    const near = new THREE.Raycaster(new THREE.Vector3(0, 30, -10), new THREE.Vector3(0, -1, 0));
    const hit = countUpdates(() => { intersectObjectFresh(near, a.roots[0]); });
    expect(hit).toBeGreaterThan(0);
  });

  it('the root-level gate: a root whose last walk left nothing stale is cast by three itself', () => {
    const scene = new THREE.Scene(); installHiddenSubtreeMatrixSkip(scene); setNestedPartSkip(scene, true);
    const plain = group('server_plain', group('part_0', mesh('only')));
    markNestedSkipRoot(plain);
    const degraded = npc(1);
    scene.add(plain, degraded);
    scene.updateMatrixWorld();
    const rc = new THREE.Raycaster(new THREE.Vector3(0, 30, 0), new THREE.Vector3(0, -1, 0));
    const seen: THREE.Object3D[] = [];
    const own = rc.intersectObject.bind(rc);
    rc.intersectObject = ((o: THREE.Object3D, rec?: boolean, out?: THREE.Intersection[]) => { seen.push(o); return own(o, rec, out); }) as typeof rc.intersectObject;
    intersectObjectFresh(rc, plain);
    intersectObjectFresh(rc, degraded);
    expect(seen).toEqual([plain]);
    setNestedPartSkip(scene, false); scene.updateMatrixWorld(); // a walk without the skip leaves nothing stale
    intersectObjectFresh(rc, degraded);
    expect(seen).toEqual([plain, degraded]);
  });

  it('nestedSkippable is the rule the walk applies (hidden plain leaves and plain groups of them only)', () => {
    const root = npc(0);
    const names = (pred: (o: THREE.Object3D) => boolean): string[] => {
      const out: string[] = [];
      root.traverse((o) => { if (o !== root && pred(o)) out.push(o.name); });
      return out;
    };
    // part_1's lod_1 is the hidden one; underSynced matches the rule but sits under an override, which walks it itself.
    expect(names(nestedSkippable).sort()).toEqual(['base_a', 'base_b', 'lod_1', 'lod_2', 'underSynced']);
  });
});

describe('nested part skip: the server object wiring', () => {
  function createData(guid: number): CreateObjectData {
    return {
      guid, name: `obj${guid.toString(16)}`, weenieClassId: 1, itemType: 0x1,
      position: { landblock: 0x00000001, x: 0, y: 0, z: 0, rw: 1, rx: 0, ry: 0, rz: 0 }, setupId: 0x02000001, motionTableId: 0, iconId: 0,
      physicsState: 0, objectDescFlags: 0, radarColor: 0, radarBehavior: 0,
      basePalette: 0, subPalettes: [], textureChanges: [], animPartChanges: [],
      containerId: 0, wielderId: 0, currentWieldedLocation: 0, parentLocation: 0,
      validLocations: 0, stackSize: 0, maxStackSize: 0, value: 0, burden: 0,
      uiEffects: 0, usable: 0, useRadius: 0.6,
      velocityX: 0, velocityY: 0, velocityZ: 0, soundTableId: 0,
      objScale: 1.0, translucency: 0, defaultScript: 0, defaultScriptIntensity: 1.0,
      iconOverlayId: 0, iconUnderlayId: 0, cooldownId: 0, cooldownDuration: 0,
    } as unknown as CreateObjectData;
  }

  function som(scene: THREE.Scene, models: Map<number, THREE.Group>): ServerObjectManager {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const m = new ServerObjectManager({} as any, {} as any, scene);
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    (m as any).buildMesh = (d: CreateObjectData) => models.get(d.guid) ?? null;
    return m;
  }

  it('a created object\'s root is tagged, and pickAtScreenPos finds what the stock walk finds', () => {
    const skipScene = new THREE.Scene(); installHiddenSubtreeMatrixSkip(skipScene); setNestedPartSkip(skipScene, true);
    const stockScene = new THREE.Scene();
    const guids = [0x50000001, 0x50000002, 0x50000003];
    const ma = new Map(guids.map((g, i) => [g, npc(i, false)]));
    const mb = new Map(guids.map((g, i) => [g, npc(i, false)]));
    const sa = som(skipScene, ma), sb = som(stockScene, mb);
    for (const g of guids) { sa.createObject(createData(g)); sb.createObject(createData(g)); }
    for (const g of guids) {
      expect(isNestedSkipRoot(sa.getAllObjects().get(g)!.mesh!)).toBe(true);
      // Place the objects in a row facing the camera, as npc() would.
      for (const s of [sa, sb]) s.getAllObjects().get(g)!.mesh!.position.set(guids.indexOf(g) * 4, 0, -10);
    }
    skipScene.updateMatrixWorld(); stockScene.updateMatrixWorld();
    expect(skippedNestedNodeCount(skipScene)).toBe(3 * SKIPPABLE_PER_NPC);
    const r = rng(5);
    let found = 0;
    for (let frame = 0; frame < 10; frame++) {
      for (const g of guids) {
        const dx = r() * 2 - 1, dz = r() * 2 - 1, yaw = r() * 6;
        for (const s of [sa, sb]) {
          const root = s.getAllObjects().get(g)!.mesh!;
          root.position.x += dx; root.position.z += dz;
          root.getObjectByName('part_0')!.quaternion.setFromEuler(new THREE.Euler(0, yaw, 0));
        }
      }
      skipScene.updateMatrixWorld(); stockScene.updateMatrixWorld();
      for (let ix = -30; ix <= 30; ix++) {
        for (let iy = -4; iy <= 4; iy++) {
          const rc = new THREE.Raycaster(new THREE.Vector3(5, 1.5, 6), new THREE.Vector3(ix * 0.015, iy * 0.04, -1).normalize());
          const got = sa.pickAtScreenPos(rc), want = sb.pickAtScreenPos(rc);
          expect(got?.obj.guid ?? 0).toBe(want?.obj.guid ?? 0);
          expect(got?.distance ?? -1).toBe(want?.distance ?? -1);
          if (want) found++;
        }
      }
    }
    expect(found).toBeGreaterThan(200);
  });

  it('an appearance rebuild tags the new root too', () => {
    const scene = new THREE.Scene(); installHiddenSubtreeMatrixSkip(scene); setNestedPartSkip(scene, true);
    const g = 0x50000009;
    const models = new Map([[g, npc(0, false)]]);
    const s = som(scene, models);
    s.createObject(createData(g));
    const first = s.getAllObjects().get(g)!.mesh!;
    models.set(g, npc(1, false));
    s.updateAppearance({ guid: g, basePalette: 0, subPalettes: [], textureChanges: [], animPartChanges: [], instanceSequence: 0, visualDescSequence: 1 });
    const second = s.getAllObjects().get(g)!.mesh!;
    expect(second).not.toBe(first);
    expect(isNestedSkipRoot(second)).toBe(true);
  });
});
