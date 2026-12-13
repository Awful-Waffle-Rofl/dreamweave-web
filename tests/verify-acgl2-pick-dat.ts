/**
 * acgl2 picking (M5, A5.3) against three.js on RECORDED CreateObjects and the real dats.
 *
 * The objects are the 65 CreateObjects of `tests/fixtures/ac-session-001.bin` (a real ACE session at Holtburg), built by the real `ServerObjectManager` on the draw census world's
 * real `SetupModelRenderer` and `AppearanceManager`, so three.js owns real meshes, real materials (FrontSide / DoubleSide per surface) and real `Mesh.raycast`. The same objects
 * are fed to a real `Acgl2` through the host's real `Acgl2ObjectFeed` (recoloured ones dressed by the appearance layer), a frame is drawn per object from 8 m south of it at
 * deg_mul 0 (every part at level 0), and a grid of rays through and around the object is cast.
 *
 * The oracle is three's pick over what three DRAWS. three's Raycaster never reads `visible`, and DegradeLod keeps each part's base GfxObj meshes hidden beside the
 * `lod_<n>` holder it draws, so three's full raycast also hits geometry nobody sees (a few mm to cm outside the drawn level 0 on the NPC heads and limbs here). Retail
 * tests only the drawn GfxObj (`RenderDeviceD3D::DrawMesh @ 005a0860` -> `Render::GfxObjUnderSelectionRay @ 0054c740`), as acgl2 does, so the hidden nodes are taken
 * off the ray's layer for the oracle. For every ray:
 *   - the END-TO-END find the host runs (`acgl2FindUnderRay`: acgl2's answer for the objects it drew merged with three's for the rest) equals
 *     three's find (`ServerObjectManager.pickAtScreenPos`), same object and the same distance within 1e-6 m;
 *   - acgl2's own answer equals three's raycast over ONLY the objects acgl2 drew: same object, same distance, and no ray that only one of them finds;
 *   - every ray where three's FULL raycast (hidden meshes included) answers differently is explained by its nearest hit being on a hidden node; such rays are counted.
 * Non-vacuous: the test requires that rays hit objects, that acgl2 answered a large share of them, that it drew most objects, and that the hidden-mesh
 * difference actually occurs on this data (otherwise the oracle would prove nothing beyond the full raycast).
 * Skips without the dats.
 */
import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { beforeAll, describe, expect, it, vi } from 'vitest';
import * as THREE from 'three';
import { ClientConnection, decodeCaptureFrames, type ConnectionEvent, type CreateObjectData } from '@ac/network';
import { Acgl2, RECOMMENDED_DYNAMIC_PARTS } from '../packages/acgl2/src/index.js';
import { DatReader } from '../packages/dat-parser/src/DatReader.js';
import { RegionDesc } from '../packages/dat-parser/src/file-types/RegionDesc.js';
import { ServerObjectManager } from '../packages/renderer/src/world/ServerObjectManager.js';
import { Acgl2ObjectFeed } from '../packages/renderer/src/dreamweave/acgl2/objectFeed.js';
import { acgl2FindUnderRay } from '../packages/renderer/src/dreamweave/acgl2/pick.js';
import { rayPartDistanceXyz } from '../packages/world-geom/src/pickGeom.js';
import { DAT_PATHS, openDat } from './_harness/dat.js';
import { createFakeGl } from './_harness/acgl2FakeGl.ts';
import { frame as camera } from './_harness/acgl2WorldRig.ts';

const HAS_DATS = existsSync(DAT_PATHS.portal) && existsSync(DAT_PATHS.cell);
vi.setConfig({ testTimeout: 600_000, hookTimeout: 600_000 });
(globalThis as { WebSocket?: unknown }).WebSocket ??= class { static readonly OPEN = 1; };

function recordedCreateObjects(): CreateObjectData[] {
  const frames = decodeCaptureFrames(new Uint8Array(readFileSync(resolve(__dirname, 'fixtures', 'ac-session-001.bin'))));
  const events: ConnectionEvent[] = [];
  const conn = new ClientConnection('ws://replay-not-connected');
  (conn as unknown as { lastAccount: string }).lastAccount = 'replay';
  (conn as unknown as { lastPassword: string }).lastPassword = 'replay';
  conn.on((e) => events.push(e));
  (conn as unknown as { ws: unknown }).ws = { readyState: 1, send: () => {}, close: () => {} };
  for (const f of frames) { try { (conn as unknown as { handlePacket(p: Uint8Array): void }).handlePacket(f); } catch { /* the replay test's finding, not this one's */ } }
  try { (conn as unknown as { disconnect(): void }).disconnect(); } catch { /* ignore */ }
  return events.filter((e) => e.type === 'objectCreate').map((e) => (e as unknown as { data: CreateObjectData }).data);
}

const KNOBS = { off: false, skipPlayer: false, skipCreature: false, skipItem: false, skipHeld: false, recolour: true };
const TARGET = { framebuffer: null, width: 640, height: 480 };
const EPS = 1e-6;

describe.skipIf(!HAS_DATS)('acgl2 pick vs three.js raycast on recorded CreateObjects (real dats)', () => {
  let a: Acgl2;
  let som: ServerObjectManager;
  let feed: Acgl2ObjectFeed;
  let objects: Array<{ guid: number; x: number; y: number; z: number }> = [];
  let modelRenderer: { createMesh(gfxObjId: number): THREE.Group | null };

  beforeAll(async () => {
    const { assembleCensusWorld } = await import('../tools/lib/draw-census/world.js');
    const portalDb = openDat(DAT_PATHS.portal);
    const cellDb = openDat(DAT_PATHS.cell);
    const region = new RegionDesc(new DatReader(portalDb.getFileData(0x13000000)!));
    const world = assembleCensusWorld({ portalDb, cellDb, regionDesc: region }, {
      blockX: 0xa9, blockY: 0xb4, ldd: 3, degMul: 0, timeOfDay: 0.5, dayGroup: 0,
      degrade: { degradeDistance: 50, adaptiveDegrade: true, adaptiveDegradeBias: 0 },
      buildingDetailTextures: false,
    });
    const fake = createFakeGl();
    a = new Acgl2({ gl: fake.gl, dynamicParts: RECOMMENDED_DYNAMIC_PARTS });
    expect(a.finishPrograms()).toBeNull();
    a.attachDats({ cell: cellDb, portal: portalDb as never, region });
    modelRenderer = world.modelRenderer as unknown as typeof modelRenderer;
    som = new ServerObjectManager(world.setupModelRenderer, world.appearanceManager, world.sceneManager.scene);
    som.setPortalDb(portalDb);
    const blocks = new Set<number>();
    for (const d of recordedCreateObjects()) {
      const o = som.createObject(d);
      if (o?.position) blocks.add((o.position.landblock & 0xffff0000) >>> 0);
    }
    for (const b of blocks) a.world!.addBlock(b);
    // Pose three's part nodes from the animation player's own frames, as `ServerObjectManager.update` does every frame (the nodes are at the rest placement until it runs, and the
    // feed hands acgl2 the player's frames): both sides then stand in one pose. The node keeps its Setup scale; only position and rotation come from the frame.
    for (const o of som.getAllObjects().values()) {
      const frames = o.mesh ? som.partFramesOf(o.guid) : null;
      if (!o.mesh || !frames) continue;
      for (const n of o.mesh.children) {
        if (!n.name.startsWith('part_')) continue;
        const f = frames[Number(n.name.slice(5))];
        if (!f) continue;
        n.position.set(f.origin.x, f.origin.z, f.origin.y);
        n.quaternion.set(-f.orientation.x, -f.orientation.z, -f.orientation.y, f.orientation.w);
      }
    }
    world.sceneManager.scene.updateMatrixWorld(true);
    feed = new Acgl2ObjectFeed({
      objects: () => som.getAllObjects(),
      frames: (guid) => som.partFramesOf(guid),
      appearanceOf: (obj) => som.appearanceOf(obj),
    });
    feed.attach(a.serverObjects as never, a.appearance as never);
    const wp = new THREE.Vector3();
    objects = [...som.getAllObjects().values()].filter((o) => o.mesh && o.mesh.visible && !o.wielderId).map((o) => { o.mesh!.getWorldPosition(wp); return { guid: o.guid, x: wp.x, y: wp.y, z: wp.z }; });
  });

  it('every ray of a grid through and around each recorded object: acgl2 equals three\'s raycast over what three DRAWS, and every difference from three\'s full raycast is a hit on a hidden mesh', () => {
    expect(objects.length).toBeGreaterThanOrEqual(50);
    let rays = 0, threeHits = 0, acglAnswers = 0, agreeAcgl = 0, drawnFrames = 0, hiddenOnly = 0;
    const diffs: string[] = [];
    const unexplained: string[] = [];
    const rc = new THREE.Raycaster();
    const dir = new THREE.Vector3();
    let frameNo = 0, diag = 0;
    // three's Raycaster never reads `visible`: it tests every mesh under a root whose layers match. Under an object's part node DegradeLod keeps the part's
    // BASE GfxObj meshes hidden beside the `lod_<n>` holder it draws (DegradeLod.attachPart), so three's raycast also hits geometry it does not draw. Retail tests
    // only what it draws (RenderDeviceD3D::DrawMesh @ 005a0860 hands the drawn CGfxObj to Render::GfxObjUnderSelectionRay @ 0054c740), as acgl2 does. The oracle
    // is therefore three's own pick with every node that has a hidden ancestor-or-self taken off the ray's layer; the full raycast is kept to count the difference.
    // A Hidden-only root (PhysicsState 0x4000 without NoDraw 0x20): retail still draws it (`set_hidden @ 00514c60` gives only its children NoDraw) and picks it
    // (`CPhysicsPart::Draw @ 0050d7a0` sets `check_curr_object` from the object's id alone), and acgl2's feed draws it. three on this branch still hides the root;
    // main's #495 (`world/HiddenDraw.ts`, PHYSICS_NODRAW_MASK) makes three draw it, and reaches acgl2 through #497. Until then the oracle shows such a root
    // the way #495 does; once #497 is merged this is a no-op (the root is already visible).
    const hiddenOnlyRoots: THREE.Object3D[] = [];
    for (const ob of som.getAllObjects().values()) {
      const ps = ob.physicsState ?? 0;
      if (ob.mesh && !ob.mesh.visible && (ps & 0x4000) !== 0 && (ps & 0x20) === 0) hiddenOnlyRoots.push(ob.mesh);
    }
    const hidden: Array<{ node: THREE.Object3D; mask: number }> = [];
    for (const ob of som.getAllObjects().values()) {
      const rootShown = ob.mesh !== null && hiddenOnlyRoots.includes(ob.mesh);
      ob.mesh?.traverse((n) => {
        let hid = false;
        for (let q: THREE.Object3D | null = n; q !== null && !hid; q = q === ob.mesh ? null : q.parent) if (!q.visible && !(rootShown && q === ob.mesh)) hid = true;
        if (hid && n !== ob.mesh) hidden.push({ node: n, mask: n.layers.mask });
      });
    }
    const drawnOnlyRays = (on: boolean): void => { for (const h of hidden) h.node.layers.mask = on ? 0 : h.mask; for (const r of hiddenOnlyRoots) r.visible = on; };
    const isHidden = (n: THREE.Object3D): boolean => hidden.some((h) => h.node === n);
    // One mismatched ray, both sides: every three hit on the object (its node path, hidden flags, face, sidedness, and pickGeom's arithmetic run over three's OWN
    // buffers) and, per acgl2 part, the drawn level, the mesh's GfxObj and the distance pickGeom gives over acgl2's pick geometry.
    const explain = (guid: number, ray: { origin: { x: number; y: number; z: number }; direction: { x: number; y: number; z: number }; near: number; far: number }, r: THREE.Raycaster, label: string): void => {
      const obj = som.getAllObjects().get(guid);
      if (!obj?.mesh) return;
      const root = obj.mesh;
      const threeParts = new Set<string>();
      const out: string[] = [`[a53] EXPLAIN ${guid.toString(16)} ${label}`];
      const one = (positions: ArrayLike<number>, indices: ArrayLike<number> | null, side: number, world: ArrayLike<number>): number => rayPartDistanceXyz(
        ray.origin.x, ray.origin.y, ray.origin.z, ray.direction.x, ray.direction.y, ray.direction.z, 0, Infinity, { id: 0, world, positions, indices, side, sphere: null, box: null });
      for (const h of r.intersectObject(root, true).slice(0, 4)) {
        const names: string[] = [];
        for (let n: THREE.Object3D | null = h.object; n !== null && n !== root.parent; n = n.parent) { names.push((n.name || n.type) + (n.visible ? '' : '(HIDDEN)')); if (n.name.startsWith('part_')) threeParts.add(n.name); }
        const m = h.object as THREE.Mesh;
        const g = m.geometry;
        const mat = (Array.isArray(m.material) ? m.material[0] : m.material) as THREE.Material;
        const pg = one(g.attributes.position.array, g.index ? g.index.array : null, mat.side, m.matrixWorld.elements);
        out.push(`  three d=${h.distance.toFixed(6)} face=${h.faceIndex} side=${mat.side} verts=${g.attributes.position.count} idx=${g.index?.count ?? -1} pickGeomOnThreeBuffers=${pg.toFixed(6)} path=${names.reverse().join('/')}`);
      }
      const handle = feed.handleOf(guid);
      const rec = a.serverObjects!.recOf(handle);
      const w = a.world!, dyn = w.dyn!;
      const rows = { first: 0, count: 0 };
      if (rec === null || !dyn.rowsOf(handle, rows)) { out.push('  acgl2: no record'); console.log(out.join('\n')); return; } // eslint-disable-line no-console
      const m16 = new Float64Array(16);
      for (let k = 0; k < rows.count; k++) {
        const row = rows.first + k, level = dyn.drawnLevelAt(row);
        const chain = w.store.chains[w.chainOf[row]];
        const mi = level >= 0 ? chain.levelMesh[level] : -1;
        const pg = mi >= 0 ? (w.store as unknown as { pickGeometryOf(i: number): { positions: ArrayLike<number>; front: ArrayLike<number> | null; both: ArrayLike<number> | null } | null }).pickGeometryOf(mi) : null;
        const posed = dyn.rowWorldInto(row, m16);
        const df = pg && posed && pg.front ? one(pg.positions, pg.front, 0, m16) : Infinity;
        const db = pg && posed && pg.both ? one(pg.positions, pg.both, 2, m16) : Infinity;
        const meshGfx = mi >= 0 ? (w.store as unknown as { meshes: Array<{ gfxId: number }> }).meshes[mi].gfxId : 0;
        const node = root.getObjectByName(`part_${rec.parts[k].index}`);
        let md = -1;
        if (node && posed) { md = 0; for (let q = 0; q < 16; q++) md = Math.max(md, Math.abs(m16[q] - node.matrixWorld.elements[q])); }
        const kids = node ? node.children.map((c) => (c.name || c.type) + (c.visible ? '' : '(HIDDEN)') + `[${c.children.map((cc) => (cc.name || cc.type) + (cc.visible ? '' : '(HIDDEN)')).join(',')}]`).join(' ') : 'no node';
        if (Number.isFinite(df) || Number.isFinite(db) || threeParts.has(`part_${rec.parts[k].index}`)) {
          out.push(`  acgl2 part ${rec.parts[k].index} gfx ${rec.parts[k].gfxId.toString(16)} level ${level} mesh ${mi} meshGfx ${meshGfx.toString(16)} front ${pg?.front ? pg.front.length / 3 : 0} both ${pg?.both ? pg.both.length / 3 : 0} verts ${pg ? pg.positions.length / 3 : 0} dFront=${df.toFixed(6)} dBoth=${db.toFixed(6)} matrixDiff=${md} threeNode=${kids}`);
        }
      }
      console.log(out.join('\n')); // eslint-disable-line no-console
    };
    for (const o of objects) {
      const cam: [number, number, number] = [o.x, o.y + 1.2, o.z - 8];
      feed.update(++frameNo, KNOBS);
      a.beginFrame(camera(cam));
      a.drawOpaque(TARGET); a.drawAlpha(TARGET);
      if (feed.counts.drawn > 0) drawnFrames++;
      for (let ix = -3; ix <= 3; ix++) for (let iy = 0; iy < 4; iy++) {
        const tx = o.x + ix * 0.4, ty = o.y + 0.2 + iy * 0.5, tz = o.z;
        dir.set(tx - cam[0], ty - cam[1], tz - cam[2]).normalize();
        rc.set(new THREE.Vector3(cam[0], cam[1], cam[2]), dir);
        rays++;
        const ownRay = { origin: { x: cam[0], y: cam[1], z: cam[2] }, direction: { x: dir.x, y: dir.y, z: dir.z }, near: 0, far: Infinity };
        // Full three (hidden meshes included), for the difference count (pickNearest: no UI-hidden rule, so a difference is only the geometry's).
        const full = som.pickNearest(rc);
        drawnOnlyRays(true);
        let ref: ReturnType<ServerObjectManager['pickAtScreenPos']>, refAll: ReturnType<ServerObjectManager['pickNearest']>, merged: ReturnType<typeof acgl2FindUnderRay>, drawnOnly: ReturnType<ServerObjectManager['pickNearest']>;
        try {
          ref = som.pickAtScreenPos(rc);
          refAll = som.pickNearest(rc);
          merged = acgl2FindUnderRay(feed, som as never, rc);
          drawnOnly = som.pickNearest(rc, (guid) => !feed.isDrawn(guid));
        } finally { drawnOnlyRays(false); }
        if (ref) threeHits++;
        if ((full?.obj.guid ?? 0) !== (refAll?.obj.guid ?? 0) || Math.abs((full?.distance ?? 0) - (refAll?.distance ?? 0)) > EPS) {
          hiddenOnly++;
          // Explained only when three's full nearest hit is on a hidden node (a mesh three does not draw).
          const first = full ? som.getAllObjects().get(full.obj.wielderId || full.obj.guid)?.mesh : undefined;
          const hit = first ? rc.intersectObject(first, true)[0] : undefined;
          const shownRoot = refAll !== null && refAll.obj.mesh !== null && hiddenOnlyRoots.includes(refAll.obj.mesh); // the drawn-only answer is a Hidden-only root (#495)
          if (!shownRoot && (!full || !hit || !isHidden(hit.object))) unexplained.push(`${o.guid.toString(16)} ray (${ix},${iy}): full three ${full ? full.obj.guid.toString(16) + '@' + full.distance.toFixed(6) : 'none'} vs drawn-only ${refAll ? refAll.obj.guid.toString(16) + '@' + refAll.distance.toFixed(6) : 'none'}`);
        }
        // The END-TO-END find the host runs equals three's pick over what three draws.
        if ((ref?.obj.guid ?? 0) !== (merged?.obj.guid ?? 0) || Math.abs((ref?.distance ?? 0) - (merged?.distance ?? 0)) > EPS) {
          diffs.push(`${o.guid.toString(16)} ray (${ix},${iy}): three ${ref ? ref.obj.guid.toString(16) + '@' + ref.distance.toFixed(6) : 'none'} vs merged ${merged ? merged.obj.guid.toString(16) + '@' + merged.distance.toFixed(6) : 'none'}`);
        }
        // acgl2's own answer equals three's (drawn-only) raycast over the objects acgl2 drew: same object, same distance, and no ray only one of them finds.
        const mine = feed.pick(ownRay);
        if (mine) acglAnswers++;
        if (mine && drawnOnly && drawnOnly.obj.guid === mine.guid && Math.abs(drawnOnly.distance - mine.distance) <= EPS) agreeAcgl++;
        else if (mine || drawnOnly) {
          diffs.push(`${o.guid.toString(16)} ray (${ix},${iy}): acgl2 ${mine ? mine.guid.toString(16) + '@' + mine.distance.toFixed(6) : 'none'} vs three-on-drawn ${drawnOnly ? drawnOnly.obj.guid.toString(16) + '@' + drawnOnly.distance.toFixed(6) : 'none'}`);
          if (diag < 8) { diag++; explain((mine?.guid ?? drawnOnly?.obj.guid)!, ownRay, rc, mine ? `acgl2 ${mine.guid.toString(16)}@${mine.distance.toFixed(6)}` : 'acgl2 none'); }
        }
      }
    }
    // eslint-disable-next-line no-console
    console.log(`[a53] rays ${rays}, three (drawn-only) hits ${threeHits}, acgl2 answered ${acglAnswers}, agree ${agreeAcgl}, frames with objects drawn ${drawnFrames}, hidden nodes ${hidden.length}, Hidden-only roots shown as #495 draws them ${hiddenOnlyRoots.length}, rays where three's full raycast differs (hidden-mesh hits) ${hiddenOnly}, differences ${diffs.length}`);
    for (const d of diffs.slice(0, 25)) console.log(`[a53] diff ${d}`); // eslint-disable-line no-console
    for (const d of unexplained.slice(0, 25)) console.log(`[a53] unexplained ${d}`); // eslint-disable-line no-console
    expect(diffs).toEqual([]);
    expect(unexplained).toEqual([]);
    expect(rays).toBeGreaterThan(1000);
    expect(threeHits).toBeGreaterThan(200);
    expect(acglAnswers).toBeGreaterThan(200);
    expect(agreeAcgl).toBe(acglAnswers);
    expect(drawnFrames).toBeGreaterThan(objects.length / 2);
    // The oracle really differs from the full raycast here: the hidden base meshes exist and some rays hit one (23 of 1456 when this was written).
    expect(hidden.length).toBeGreaterThan(0);
    expect(hiddenOnly).toBeGreaterThan(0);
  });

  it('from 60 m, where parts draw at degraded levels: acgl2 equals three\'s raycast over three\'s OWN build of each drawn part\'s level GfxObj, posed where acgl2 drew it', () => {
    // The oracle is independent of acgl2's pick geometry (ModelLib's winding swap and its undo): three's ModelRenderer builds the level's GfxObj with its own
    // materials (FrontSide / DoubleSide per SidesType), and three's Raycaster tests it. What it shares with acgl2 is the level and the matrix of each drawn row.
    const w = a.world!, dyn = w.dyn!;
    const store = w.store as unknown as { meshes: Array<{ gfxId: number }> };
    const cache = new Map<number, THREE.Group | null>();
    const m16 = new Float64Array(16);
    const rc = new THREE.Raycaster();
    const dir = new THREE.Vector3();
    const rows = { first: 0, count: 0 };
    let rays = 0, answers = 0, agree = 0, degradedRows = 0, degradedHits = 0, frameNo = 100_000;
    const diffs: string[] = [];
    for (const o of objects) {
      const cam: [number, number, number] = [o.x, o.y + 1.2, o.z - 60];
      feed.update(++frameNo, KNOBS);
      a.beginFrame(camera(cam));
      a.drawOpaque(TARGET); a.drawAlpha(TARGET);
      // This frame's drawn rows: handle, row, level, and three's mesh of that level posed at the row's matrix.
      const drawn: Array<{ h: number; level: number; group: THREE.Group }> = [];
      for (let x = 0; x < dyn.slotTop; x++) {
        const h = dyn.slotHandle(x);
        if (h < 0 || !dyn.rowsOf(h, rows)) continue;
        for (let k = 0; k < rows.count; k++) {
          const row = rows.first + k, level = dyn.drawnLevelAt(row);
          if (level < 0) continue;
          const mi = w.store.chains[w.chainOf[row]].levelMesh[level];
          if (mi < 0 || !dyn.rowWorldInto(row, m16)) continue;
          const gfx = store.meshes[mi].gfxId;
          if (!cache.has(gfx)) cache.set(gfx, modelRenderer.createMesh(gfx));
          const proto = cache.get(gfx);
          if (!proto) continue;
          const group = proto.clone(false);
          for (const c of proto.children) { const m = (c as THREE.Mesh).clone(false); m.matrixAutoUpdate = false; m.matrixWorld.fromArray(m16 as unknown as number[]); group.add(m); }
          drawn.push({ h, level, group });
          if (level > 0) degradedRows++;
        }
      }
      for (let ix = -3; ix <= 3; ix++) for (let iy = 0; iy < 4; iy++) {
        dir.set(o.x + ix * 0.4 - cam[0], o.y + 0.2 + iy * 0.5 - cam[1], o.z - cam[2]).normalize();
        rc.set(new THREE.Vector3(cam[0], cam[1], cam[2]), dir);
        rays++;
        let best = Infinity, bestH = -1, bestLevel = -1;
        for (const d of drawn) {
          for (const c of d.group.children) {
            const hit = rc.intersectObject(c, false)[0];
            if (hit && hit.distance < best) { best = hit.distance; bestH = d.h; bestLevel = d.level; }
          }
        }
        const oracleGuid = bestH >= 0 ? feed.handleToGuid(bestH) : 0;
        const mine = feed.pick({ origin: { x: cam[0], y: cam[1], z: cam[2] }, direction: { x: dir.x, y: dir.y, z: dir.z }, near: 0, far: Infinity });
        if (mine) answers++;
        if (bestH >= 0 && bestLevel > 0) degradedHits++;
        if ((mine?.guid ?? 0) === oracleGuid && (mine === null || Math.abs(mine.distance - best) <= EPS)) { if (mine) agree++; }
        else diffs.push(`${o.guid.toString(16)} ray (${ix},${iy}): acgl2 ${mine ? mine.guid.toString(16) + '@' + mine.distance.toFixed(6) : 'none'} vs three-level-build ${oracleGuid ? oracleGuid.toString(16) + '@' + best.toFixed(6) + ' level ' + bestLevel : 'none'}`);
      }
    }
    console.log(`[a53] far: rays ${rays}, acgl2 answered ${answers}, agree ${agree}, degraded rows drawn ${degradedRows}, rays whose nearest hit is a degraded part ${degradedHits}, differences ${diffs.length}`); // eslint-disable-line no-console
    for (const d of diffs.slice(0, 25)) console.log(`[a53] far diff ${d}`); // eslint-disable-line no-console
    expect(diffs).toEqual([]);
    expect(answers).toBeGreaterThan(100);
    expect(degradedRows).toBeGreaterThan(0);
    expect(degradedHits).toBeGreaterThan(20);
  });
});
