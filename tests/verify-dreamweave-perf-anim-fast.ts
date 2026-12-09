/**
 * DreamWeave perf (anim fast, `?animfast=`, dreamweave/perf/animFast.ts): the server-object animation update with the switch on gives
 * the same matrices, local transforms and body state as with it off, bit for bit.
 *
 * What changes with the switch: `applyPartTransforms` and `ServerObjectManager.syncBodyToMesh` write a node's quaternion without three's
 * quaternion -> Euler sync (so the node's `.rotation` goes stale), and `updateAnimations` reuses its stepped set, motion frame and step info.
 *
 *  - Twin worlds on the real dat: the same eight creatures (the four ml-fight-replay Setups, half of them running so the physics step, the
 *    sequence offset and the draw lag all run) are built twice and driven with the same seeded frame times and body rotations, A with the
 *    switch off, B with it on. After every frame each node's position, quaternion, local and world matrix, and each body's position and
 *    orientation, must be identical (Object.is). The comparison itself is proven able to see a one-ulp difference.
 *  - applyPartTransforms alone (no dats): random frames posed both ways give identical nodes.
 *  - The Euler is not read: every `.rotation` in packages/renderer/src is accounted for, and none belongs to a server object's part or root
 *    (the only server-object-adjacent one, main.ts's playerModel, is the local player's own group, which syncBodyToMesh never touches:
 *    the local player has no physics body there). A new `.rotation` use fails the scan until it is looked at.
 */
import { afterEach, beforeAll, describe, expect, it } from 'vitest';
import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import * as THREE from 'three';
import type { DatDatabase } from '../packages/dat-parser/src/DatDatabase.js';
import { DegradeLod } from '../packages/renderer/src/models/DegradeLod.js';
import { MaterialFactory } from '../packages/renderer/src/models/MaterialFactory.js';
import { ModelRenderer } from '../packages/renderer/src/models/ModelRenderer.js';
import { SetupModelRenderer } from '../packages/renderer/src/models/SetupModelRenderer.js';
import { TextureManager } from '../packages/renderer/src/models/TextureManager.js';
import { AppearanceManager } from '../packages/renderer/src/models/AppearanceManager.js';
import { ServerObjectManager } from '../packages/renderer/src/world/ServerObjectManager.js';
import { applyPartTransforms } from '../packages/renderer/src/animation/AnimatedEntity.js';
import { animFastOn, animFastStats, setAnimFastOverride } from '../packages/renderer/src/dreamweave/perf/animFast.js';
import { setCreatureWalkOverride } from '../packages/renderer/src/dreamweave/perf/creatureWalk.js';
import { setElidePartsOverride } from '../packages/renderer/src/dreamweave/perf/perfSwitch.js';
import { DAT_PATHS, openDat } from './_harness/dat.js';

const REPO = resolve(dirname(fileURLToPath(import.meta.url)), '..');

/** The four Setups of the ml-fight-replay pack, with one of their wcids' ObjDesc (local ace_world rows; tools/bench-creature-walk.ts). */
const CREATURES = [
  { setup: 0x02000a43, mtable: 150995131, palette: 67113247, sub: [[67116819, 0, 16], [67113291, 16, 128], [67113291, 144, 112]], scale: 1.1, state: 1032 },
  { setup: 0x02000a95, mtable: 150995133, palette: 67113270, sub: [[67115279, 72, 128], [67115279, 200, 56]], scale: 7, state: 1032 },
  { setup: 0x020008f9, mtable: 150995096, palette: 67111919, sub: [[67111922, 96, 16]], scale: 1.65, state: 3080 },
  { setup: 0x02000037, mtable: 150994971, palette: 67109307, sub: [[67116470, 0, 8], [67114021, 8, 0], [67116470, 8, 128], [67116470, 136, 112]], scale: 1.1, state: 1032 },
] as const;

const READY = 3;
const RUN_FORWARD = 0x44000007;

function world(portal: DatDatabase): { som: ServerObjectManager; scene: THREE.Scene } {
  const mf = new MaterialFactory(portal, new TextureManager(portal));
  const model = new ModelRenderer(portal, mf);
  const smr = new SetupModelRenderer(portal, model);
  const lod = new DegradeLod(portal);
  smr.setDegradeLod(lod);
  const scene = new THREE.Scene();
  const som = new ServerObjectManager(smr, new AppearanceManager(portal), scene);
  som.setPortalDb(portal);
  return { som, scene };
}

function create(som: ServerObjectManager, c: (typeof CREATURES)[number], guid: number, forward: number): THREE.Object3D {
  const o = som.createObject({
    guid, name: `creature_${guid}`, pluralName: '', weenieClassId: 1, itemType: 16,
    position: { landblock: 0x15b3002e, x: 131.68, y: 128.4, z: 20.6, rw: 0.86, rx: 0, ry: 0, rz: 0.51 },
    setupId: c.setup, peTableId: 0, motionTableId: c.mtable, iconId: 0, physicsState: c.state, objectDescFlags: 4,
    radarColor: 0, radarBehavior: 4, basePalette: c.palette,
    subPalettes: c.sub.map(([paletteId, offset, length]) => ({ paletteId, offset, length })), textureChanges: [], animPartChanges: [],
    containerId: 0, wielderId: 0, currentWieldedLocation: 0, parentLocation: 0, physicsParentId: 0, validLocations: 0,
    stackSize: 0, maxStackSize: 0, value: 0, burden: 0, uiEffects: 0, usable: 1, useRadius: 0.6, combatUse: 0,
    velocityX: 0, velocityY: 0, velocityZ: 0, omegaX: 0, omegaY: 0, omegaZ: 0, soundTableId: 0, objScale: c.scale, translucency: 0,
    defaultScript: 0, defaultScriptIntensity: 0, iconOverlayId: 0, iconUnderlayId: 0, cooldownId: 0, cooldownDuration: 0,
    initialMotion: { movementType: 0, autonomous: false, motionFlags: 0, styleIndex: 61, forwardCommand: forward, sidestepCommand: 0, turnCommand: 0, forwardSpeed: 1, sidestepSpeed: 1, turnSpeed: 1, actions: [] },
    timestamps: [1, 1, 1, 1, 1, 1, 1, 1, 1],
  } as never);
  expect(o?.mesh, `setup 0x${c.setup.toString(16)} built`).toBeTruthy();
  return o!.mesh!;
}

/** Seeded generator (mulberry32). */
function rng(seed: number): () => number {
  let a = seed >>> 0;
  return () => { a = (a + 0x6d2b79f5) >>> 0; let t = a; t = Math.imul(t ^ (t >>> 15), t | 1); t ^= t + Math.imul(t ^ (t >>> 7), t | 61); return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
}

function nodes(root: THREE.Object3D): THREE.Object3D[] { const out: THREE.Object3D[] = []; root.traverse((o) => out.push(o)); return out; }

/** The first difference between two same-shaped subtrees (position, quaternion, scale, local and world matrices, bit for bit), or null. */
export function firstNodeDifference(a: THREE.Object3D, b: THREE.Object3D): string | null {
  const na = nodes(a), nb = nodes(b);
  if (na.length !== nb.length) return `node count ${na.length} vs ${nb.length}`;
  for (let i = 0; i < na.length; i++) {
    const x = na[i], y = nb[i];
    if (x.name !== y.name) return `node ${i} name ${x.name} vs ${y.name}`;
    const xs = [x.position.x, x.position.y, x.position.z, x.quaternion.x, x.quaternion.y, x.quaternion.z, x.quaternion.w, x.scale.x, x.scale.y, x.scale.z, ...x.matrix.elements, ...x.matrixWorld.elements];
    const ys = [y.position.x, y.position.y, y.position.z, y.quaternion.x, y.quaternion.y, y.quaternion.z, y.quaternion.w, y.scale.x, y.scale.y, y.scale.z, ...y.matrix.elements, ...y.matrixWorld.elements];
    for (let k = 0; k < xs.length; k++) if (!Object.is(xs[k], ys[k])) return `node ${i} (${x.name}) value ${k}: ${xs[k]} vs ${ys[k]}`;
  }
  return null;
}

describe('the comparison can see a one-ulp difference', () => {
  it('firstNodeDifference reports a quaternion component nudged by one ulp, and a matrix element', () => {
    const mk = (): THREE.Group => { const g = new THREE.Group(); const c = new THREE.Group(); c.name = 'part_0'; c.quaternion.set(0.1, 0.2, 0.3, 0.9); g.add(c); g.updateMatrixWorld(true); return g; };
    const a = mk(), b = mk();
    expect(firstNodeDifference(a, b)).toBeNull();
    const q = b.children[0].quaternion as unknown as { _w: number };
    q._w = q._w + Number.EPSILON; // 1 ulp at 0.9
    expect(firstNodeDifference(a, b)).toMatch(/part_0/);
    const c = mk();
    c.children[0].matrixWorld.elements[5] += 1e-16;
    expect(firstNodeDifference(a, c)).toMatch(/part_0/);
  });
});

describe('applyPartTransforms: the quiet write poses nodes exactly as the stock write does', () => {
  afterEach(() => { setAnimFastOverride(null); });
  it('random frames (the same sequence both ways): identical positions, quaternions and matrices; only the Euler is left stale', () => {
    const r = rng(20261208);
    const build = (): THREE.Group => { const g = new THREE.Group(); for (let i = 0; i < 24; i++) { const p = new THREE.Group(); p.name = `part_${i}`; g.add(p); } return g; };
    const A = build(), B = build();
    const partsA = A.children as THREE.Object3D[], partsB = B.children as THREE.Object3D[];
    let staleEuler = 0;
    for (let f = 0; f < 200; f++) {
      const frames = partsA.map(() => {
        const q = new THREE.Quaternion(r() - 0.5, r() - 0.5, r() - 0.5, r() - 0.5).normalize();
        return { origin: { x: r() * 4 - 2, y: r() * 4 - 2, z: r() * 4 - 2 }, orientation: { w: q.w, x: q.x, y: q.y, z: q.z } };
      });
      setAnimFastOverride(false); applyPartTransforms(partsA, frames);
      animFastStats.posed = 0;
      setAnimFastOverride(true); applyPartTransforms(partsB, frames);
      expect(animFastStats.posed).toBe(frames.length);
      A.updateMatrixWorld(true); B.updateMatrixWorld(true);
      expect(firstNodeDifference(A, B), `frame ${f}`).toBeNull();
      for (let i = 0; i < partsA.length; i++) if (!partsB[i].rotation.equals(partsA[i].rotation)) staleEuler++;
    }
    // The trade, stated: the quiet write leaves `.rotation` behind (so nothing may read it: see the scan below).
    expect(staleEuler).toBeGreaterThan(0);
  });
  it('a hole or a null frame in the arrays is skipped the same way, and the switch off counts nothing', () => {
    const parts = [new THREE.Group(), null, new THREE.Group()];
    const frames = [{ origin: { x: 1, y: 2, z: 3 }, orientation: { w: 1, x: 0, y: 0, z: 0 } }, { origin: { x: 1, y: 2, z: 3 }, orientation: { w: 1, x: 0, y: 0, z: 0 } }, undefined as never];
    setAnimFastOverride(true); animFastStats.posed = 0; applyPartTransforms(parts, frames);
    expect(animFastStats.posed).toBe(1);
    setAnimFastOverride(false); animFastStats.posed = 0; applyPartTransforms(parts, frames);
    expect(animFastStats.posed).toBe(0);
  });
});

describe('nothing reads a server-object node\'s Euler', () => {
  /** Every `.rotation` property use under packages/renderer/src: file -> count, with why it is not a server-object part or root. */
  const KNOWN: Record<string, { count: number; why: string }> = {
    'dreamweave/autoplay/PatrolMarkerOverlay.ts': { count: 1, why: 'a marker mesh the overlay builds' },
    'dreamweave/dungeon3d/Dungeon3DView.ts': { count: 1, why: 'the 3D view\'s own player marker' },
    'dreamweave/frontdoor/preview/kit.ts': { count: 1, why: 'the front-door preview holder' },
    'dreamweave/perf/objectBatch/eligibility.ts': { count: 1, why: 'a Texture.rotation (UV transform), not an Object3D' },
    'dreamweave/quests/QuestMarkerOverlay.ts': { count: 1, why: 'a quest marker mesh' },
    'effects/SkyboxRenderer.ts': { count: 2, why: 'sky meshes' },
    'main.ts': { count: 1, why: 'playerModel.rotation.y: the local player\'s own group; its body is null, so syncBodyToMesh never writes its quaternion' },
    'scene/CameraController.ts': { count: 1, why: 'the camera' },
    'scene/RendererWarmup.ts': { count: 2, why: 'the warm-up camera' },
    'terrain/TerrainRenderer.ts': { count: 2, why: 'a terrain alpha match record\'s rotation field, not an Object3D' },
    'ui/BarberPanel.ts': { count: 1, why: 'the barber preview\'s model group (a figure built for the panel)' },
    'ui/GameUI.ts': { count: 3, why: 'examine / paperdoll figure clones and their own model groups (clone() copies the quaternion through its onChange, so a clone\'s Euler is in sync)' },
    'ui/goarrow/ArrowHud.ts': { count: 1, why: 'a 2D canvas particle field' },
    'ui/maps/UbMaps.ts': { count: 9, why: 'the map widget\'s own number' },
  };

  /** `.rotation` property uses in a source text, comment lines excluded. */
  function rotationUses(text: string): number {
    let n = 0;
    for (const line of text.split(/\r?\n/)) {
      const t = line.trim();
      if (t.startsWith('//') || t.startsWith('*') || t.startsWith('/*')) continue;
      n += (line.match(/\.rotation\b/g) ?? []).length;
    }
    return n;
  }
  function walk(dir: string, out: string[]): void {
    for (const e of readdirSync(dir)) {
      const p = join(dir, e);
      if (statSync(p).isDirectory()) { if (e !== 'node_modules') walk(p, out); } else if (p.endsWith('.ts')) out.push(p);
    }
  }

  it('the scan counts a use and ignores a comment (so a new read cannot hide)', () => {
    expect(rotationUses('const e = part.rotation.x;\n// part.rotation.y\n * obj.rotation\nm.rotation = 1;')).toBe(2);
  });

  it('every `.rotation` use in packages/renderer/src is a known, non-server-object one', () => {
    const root = join(REPO, 'packages/renderer/src');
    const files: string[] = []; walk(root, files);
    const found: Record<string, number> = {};
    for (const f of files) { const n = rotationUses(readFileSync(f, 'utf8')); if (n > 0) found[relative(root, f).split('\\').join('/')] = n; }
    expect(found, 'a new `.rotation` use: check it is not on a server object\'s part or root (their Euler is stale with ?animfast=), then list it in KNOWN').toEqual(Object.fromEntries(Object.entries(KNOWN).map(([k, v]) => [k, v.count])));
  });
});

describe.skipIf(!existsSync(DAT_PATHS.portal))('anim fast on the real dat: twin worlds', () => {
  let portal: DatDatabase;
  beforeAll(() => { portal = openDat(DAT_PATHS.portal); setElidePartsOverride(true); });
  afterEach(() => { setAnimFastOverride(null); setCreatureWalkOverride(null); });

  it('eight creatures (half running) over 400 frames of seeded dt and body turns: every node and body identical to the switch-off twin', () => {
    setCreatureWalkOverride(true);
    const A = world(portal), B = world(portal);
    const rootsA: THREE.Object3D[] = [], rootsB: THREE.Object3D[] = [];
    const guids: number[] = [];
    for (let i = 0; i < 8; i++) {
      const c = CREATURES[i % CREATURES.length];
      const guid = 0x80004000 + i;
      const fwd = i % 2 === 0 ? READY : RUN_FORWARD;
      guids.push(guid);
      rootsA.push(create(A.som, c, guid, fwd));
      rootsB.push(create(B.som, c, guid, fwd));
    }
    const r = rng(7);
    let rootWrites = 0, moved = 0;
    const start = guids.map((g) => ({ ...A.som.getObject(g)!.physics!.pos }));
    for (let f = 0; f < 400; f++) {
      // The same seeded frame time and (every 5th frame) body turn for both worlds.
      const dt = f === 150 ? 0.3 : 1 / 120 + r() * (1 / 20);
      const turn = f % 5 === 2 ? { a: r() * 6.283, tilt: (r() - 0.5) * 0.4 } : null;
      for (const [w, fast] of [[A, false], [B, true]] as const) {
        setAnimFastOverride(fast);
        // Frames 120-199: one creature has no cell, so the first loop skips it and the catch-all loop advances its sequence (unless a stale
        // `stepped` set from an earlier frame still lists it: the case the per-frame clear is for).
        w.som.getObject(guids[1])!.physics!.inCell = !(f >= 120 && f < 200);
        if (turn) {
          for (const g of guids) {
            const body = w.som.getObject(g)!.physics!;
            const h = turn.a / 2, t = turn.tilt / 2;
            // a yaw about +z with a small tilt about +x (AC axes), normalised: not a pure yaw, so the Euler extraction has work to do
            const qz = { w: Math.cos(h), x: 0, y: 0, z: Math.sin(h) }, qx = { w: Math.cos(t), x: Math.sin(t), y: 0, z: 0 };
            const q = { w: qz.w * qx.w, x: qz.w * qx.x, y: qz.x * qx.w + qz.y * qx.z, z: qz.z * qx.w };
            const n = Math.hypot(q.w, q.x, q.y, q.z);
            body.orient = { w: q.w / n, x: q.x / n, y: q.y / n, z: q.z / n };
          }
          if (w === A) rootWrites++;
        }
        w.som.updateAnimations(dt);
      }
      A.scene.updateMatrixWorld(); B.scene.updateMatrixWorld();
      for (let i = 0; i < guids.length; i++) {
        const oa = A.som.getObject(guids[i])!, ob = B.som.getObject(guids[i])!;
        const pa = oa.physics!, pb = ob.physics!;
        for (const [k, x, y] of [
          ['pos.x', pa.pos.x, pb.pos.x], ['pos.y', pa.pos.y, pb.pos.y], ['pos.z', pa.pos.z, pb.pos.z],
          ['orient.w', pa.orient.w, pb.orient.w], ['orient.x', pa.orient.x, pb.orient.x], ['orient.y', pa.orient.y, pb.orient.y], ['orient.z', pa.orient.z, pb.orient.z],
          ['worldX', oa.worldX, ob.worldX], ['worldY', oa.worldY, ob.worldY], ['worldZ', oa.worldZ, ob.worldZ],
        ] as const) expect(Object.is(x, y), `frame ${f} object ${i} body ${k}: ${x} vs ${y}`).toBe(true);
        expect(firstNodeDifference(rootsA[i], rootsB[i]), `frame ${f} object ${i}`).toBeNull();
      }
    }
    for (const [i, g] of guids.entries()) { const p = B.som.getObject(g)!.physics!.pos; moved += Math.hypot(p.x - start[i].x, p.y - start[i].y); }
    // Not vacuous: the bodies were turned and the runners ran; a part's pose changed over the run; the fast path really ran in B only.
    expect(rootWrites).toBeGreaterThan(50);
    expect(moved).toBeGreaterThan(5);
    const parts = rootsB[0].children.filter((p) => /^part_/.test(p.name));
    const before = parts.map((p) => p.quaternion.clone());
    setAnimFastOverride(true); animFastStats.posed = 0;
    B.som.updateAnimations(0.2);
    expect(animFastStats.posed).toBeGreaterThan(8 * 10);
    expect(parts.some((p, i) => !p.quaternion.equals(before[i])), 'some part turned').toBe(true);
    setAnimFastOverride(false); animFastStats.posed = 0;
    A.som.updateAnimations(0.2);
    expect(animFastStats.posed).toBe(0);
    expect(animFastOn()).toBe(false);
  });
});
