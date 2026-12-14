/**
 * @ac/acgl2 server objects (A3.2) against three.js on RECORDED CreateObjects and the real dats.
 *
 * The fixture is `tests/fixtures/ac-session-001.bin`: the inbound frames of a real ACE session (login at Holtburg), replayed through the real
 * ClientConnection, so every object below is a CreateObject the server actually sent: 65 of them - NPCs with 34 to 45 AnimPartChanges, doors, chests,
 * forges with an ObjScale of 1.4, and a wielded spear (ObjScale 0.9, ParentLocation 1) on its holder. Each is built twice from the same wire fields:
 *   - the three.js way (`buildAppearanceOverrides`, `serverObjectPlacement`, `SetupModelRenderer.createSetupMeshWithOverrides` with a stub part
 *     renderer, the group at a transform with the ObjScale as its scale; the wielded copy as main.ts attachWieldedToCreature hangs it), and
 *   - the acgl2 way (`Acgl2.serverObjects.create` on the real ModelLib, attach, pose).
 * Pinned: the part set (every Setup part's GfxObj: the same list resolveSetupParts gives the three path), each part's world matrix within 1e-5, and the
 * held item's, for every holding location of the real holders. Skips without the dats.
 */
import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { beforeAll, describe, expect, it, vi } from 'vitest';
import * as THREE from 'three';
import { ClientConnection, decodeCaptureFrames, type ConnectionEvent, type CreateObjectData } from '@ac/network';
import { Acgl2, RECOMMENDED_DYNAMIC_PARTS, type Acgl2Dats } from '../packages/acgl2/src/index.js';
import type { PoseFrame } from '../packages/acgl2/src/index.js';
import { DatReader } from '../packages/dat-parser/src/DatReader.js';
import { RegionDesc } from '../packages/dat-parser/src/file-types/RegionDesc.js';
import { SetupModelRenderer } from '../packages/renderer/src/models/SetupModelRenderer.js';
import type { ModelRenderer } from '../packages/renderer/src/models/ModelRenderer.js';
import { buildAppearanceOverrides } from '../packages/world-geom/src/appearance.js';
import { heldItemPlacement, itemVisualDescOf, serverObjectPlacement } from '../packages/renderer/src/models/WieldedItemVisual.js';
import { attachHeldChild, buildWieldedItemMesh } from '../packages/renderer/src/dreamweave/frontdoor/preview/heldMesh.js'; // the three held-copy kit, kept for the preview figure: here the oracle
import { DAT_PATHS, openDat } from './_harness/dat.js';
import { createFakeGl } from './_harness/acgl2FakeGl.ts';

const HAS_DATS = existsSync(DAT_PATHS.portal) && existsSync(DAT_PATHS.cell);
const TOL = 1e-5;

vi.setConfig({ testTimeout: 300_000, hookTimeout: 300_000 });
(globalThis as { WebSocket?: unknown }).WebSocket ??= class { static readonly OPEN = 1; };

/** Every CreateObject (not the player's own) the recorded session carries. */
function recordedCreateObjects(): CreateObjectData[] {
  const frames = decodeCaptureFrames(new Uint8Array(readFileSync(resolve(__dirname, 'fixtures', 'ac-session-001.bin'))));
  const events: ConnectionEvent[] = [];
  const conn = new ClientConnection('ws://replay-not-connected');
  (conn as unknown as { lastAccount: string }).lastAccount = 'replay';
  (conn as unknown as { lastPassword: string }).lastPassword = 'replay'; // placeholder, not a credential. privacy-scan: allow lastPassword=replay
  conn.on((e) => events.push(e));
  (conn as unknown as { ws: unknown }).ws = { readyState: 1, send: () => {}, close: () => {} };
  for (const f of frames) { try { (conn as unknown as { handlePacket(p: Uint8Array): void }).handlePacket(f); } catch { /* a throw is the replay test's finding, not this one's */ } }
  try { (conn as unknown as { disconnect(): void }).disconnect(); } catch { /* ignore */ }
  return events.filter((e) => e.type === 'objectCreate').map((e) => (e as unknown as { data: CreateObjectData }).data);
}

const maxDiff = (a: ArrayLike<number>, b: ArrayLike<number>): number => { let m = 0; for (let i = 0; i < 16; i++) m = Math.max(m, Math.abs(a[i] - b[i])); return m; };

interface Xform { name: string; pos: [number, number, number]; quat: [number, number, number, number] }
const rq = (() => { const q = new THREE.Quaternion().setFromAxisAngle(new THREE.Vector3(0.3, 0.8, 0.5).normalize(), 1.1); return [q.x, q.y, q.z, q.w] as [number, number, number, number]; })();
const XFORMS: Xform[] = [
  { name: 'origin', pos: [0, 0, 0], quat: [0, 0, 0, 1] },
  { name: 'rotated, in a landblock', pos: [1234.5, 31.25, 876.5], quat: rq },
  { name: 'far east, rotated', pos: [41000.25, 70, 16000.5], quat: [0, Math.sin(0.35), 0, Math.cos(0.35)] },
];
const entryOf = (x: Xform): Float64Array => Float64Array.from(new THREE.Matrix4().compose(new THREE.Vector3(...x.pos), new THREE.Quaternion(...x.quat), new THREE.Vector3(1, 1, 1)).elements);

describe.skipIf(!HAS_DATS)('acgl2 server objects vs three.js on recorded CreateObjects (real dats)', () => {
  let a: Acgl2;
  let renderer: SetupModelRenderer;
  let created: CreateObjectData[];

  beforeAll(() => {
    const portalDb = openDat(DAT_PATHS.portal);
    const cellDb = openDat(DAT_PATHS.cell);
    const region = new RegionDesc(new DatReader(portalDb.getFileData(0x13000000)!));
    const fake = createFakeGl();
    a = new Acgl2({ gl: fake.gl, dynamicParts: RECOMMENDED_DYNAMIC_PARTS });
    expect(a.finishPrograms()).toBeNull();
    a.attachDats({ cell: cellDb, portal: portalDb, region } as unknown as Acgl2Dats);
    renderer = new SetupModelRenderer(portalDb, { createMesh: () => new THREE.Group() } as unknown as ModelRenderer);
    created = recordedCreateObjects();
  });

  /** The three.js object for a CreateObject, placed at `x` with its ObjScale. */
  function threeObject(d: CreateObjectData, x: Xform, frames: Array<PoseFrame | null> | null = null): THREE.Group {
    const ov = buildAppearanceOverrides(d, () => null);
    const g = renderer.createSetupMeshWithOverrides(d.setupId, serverObjectPlacement(d), ov.partChanges, ov.perPartTextureOverrides, undefined)!;
    expect(g, `three build of 0x${d.setupId.toString(16)}`).toBeTruthy();
    g.position.set(...x.pos); g.quaternion.set(...x.quat);
    if (d.objScale && d.objScale !== 1) g.scale.setScalar(d.objScale);
    if (frames) for (const n of g.children) { // an animated pose: the part's node takes the frame, keeping the Setup's scale
      const f = frames[Number(n.name.slice(5))];
      if (!f) continue;
      n.position.set(f.origin.x, f.origin.z, f.origin.y);
      n.quaternion.set(-f.orientation.x, -f.orientation.z, -f.orientation.y, f.orientation.w);
    }
    return g;
  }

  /** A small deterministic perturbation of every part's placement frame: an animated pose that differs from rest in every part. */
  function wobble(d: CreateObjectData): Array<PoseFrame | null> {
    const setup = renderer.loadSetupModel(d.setupId)!;
    const base = setup.placementFrames.get(serverObjectPlacement(d)) ?? setup.placementFrames.get(0);
    return setup.parts.map((_, i) => {
      const f = base?.frames[i];
      const o = f?.origin ?? { x: 0, y: 0, z: 0 }, q = f?.orientation ?? { x: 0, y: 0, z: 0, w: 1 };
      const s = Math.sin(0.4 * i + 0.3), c = Math.cos(0.4 * i + 0.3);
      const rn = { x: q.x + 0.1 * s, y: q.y + 0.05 * c, z: q.z + 0.07 * s, w: q.w }; // nudged, then renormalised below
      const n = Math.hypot(rn.x, rn.y, rn.z, rn.w);
      return { origin: { x: o.x + 0.02 * s, y: o.y - 0.01 * c, z: o.z + 0.03 * s }, orientation: { x: rn.x / n, y: rn.y / n, z: rn.z / n, w: rn.w / n } };
    });
  }

  it('the fixture is the session it claims to be: 65 CreateObjects with setups, part changes, scaled objects and a wielded item', () => {
    expect(created.length).toBe(65);
    expect(created.filter((d) => d.setupId).length).toBe(65);
    expect(created.filter((d) => d.animPartChanges.length > 0).length).toBeGreaterThanOrEqual(30);
    expect(created.filter((d) => d.objScale && d.objScale !== 1).map((d) => d.objScale.toFixed(2)).sort()).toEqual(['0.90', '1.40', '1.40']);
    expect(created.filter((d) => d.wielderId && d.parentLocation).length).toBe(1);
  });

  it('every recorded CreateObject: the part set equals the three.js build\'s and every part\'s world matrix is within 1e-5, rest and animated, at three transforms', () => {
    const so = a.serverObjects!;
    a.lib!.collect(0); // the library's own numbers at rest, to compare with after the churn
    const libAtStart = { ...a.lib!.stats };
    let objects = 0, parts = 0, withChanges = 0, scaled = 0, dropped = 0, replaced = 0;
    for (const d of created) {
      for (const x of XFORMS) for (const animated of [false, true]) {
        const frames = animated ? wobble(d) : null;
        const g = threeObject(d, x, frames);
        g.updateMatrixWorld(true);
        const h = so.create({ setupId: d.setupId, objScale: d.objScale, placement: serverObjectPlacement(d), desc: d });
        const label = `${d.name} 0x${d.setupId.toString(16)} ${x.name} ${animated ? 'animated' : 'rest'}`;
        expect(h, label).toBeGreaterThanOrEqual(0);
        expect(so.setPose(h, entryOf(x), frames)).toBe(true);
        // the part set: every Setup part, with the GfxObj three drew
        const three = g.children.map((n) => [Number(n.name.slice(5)), n.userData.gfxObjId as number] as const).sort((p, q) => p[0] - q[0]);
        const ours = so.resolvedOf(h)!.map((p) => [p.partIndex, p.gfxObjId] as const);
        expect(ours, `${label}: part set`).toEqual(three);
        // the parts with a row: the matrices; the parts without one have no geometry
        const rec = so.recOf(h)!;
        const rowOf = new Map(rec.parts.map((p, k) => [p.index, k]));
        const out = new Float64Array(16);
        for (const [index, gfx] of ours) {
          const k = rowOf.get(index);
          if (k === undefined) { expect(a.lib!.chainFor(gfx, false), `${label}: part ${index} has no row`).toBeLessThan(0); dropped++; continue; }
          expect(a.world!.dyn!.partWorldInto(h, k, out)).toBe(true);
          const node = g.getObjectByName(`part_${index}`)!;
          expect(maxDiff(out, node.matrixWorld.elements), `${label}: part ${index}`).toBeLessThanOrEqual(TOL);
          parts++;
        }
        if (d.animPartChanges.some((c) => c.partId !== renderer.loadSetupModel(d.setupId)!.parts[c.partIndex])) { replaced++; }
        so.remove(h);
        if (!animated && x === XFORMS[0]) { objects++; if (d.animPartChanges.length) withChanges++; if (d.objScale && d.objScale !== 1) scaled++; }
      }
    }
    expect(objects).toBe(65);
    expect(withChanges).toBeGreaterThanOrEqual(30);
    expect(scaled).toBe(3);
    expect(replaced).toBeGreaterThan(0); // part changes that really replace a GfxObj were exercised, not only no-op ones
    expect(parts).toBeGreaterThan(1500);
    expect(a.world!.dyn!.stats.objects).toBe(0);
    // 390 creates and removes of 65 recorded objects (variant records keyed by string included) leave nothing behind in the real ModelLib
    a.lib!.collect(0);
    expect(a.lib!.stats).toEqual(libAtStart);
  });

  it('the fixture names a part twice: the case the last-change-wins rule exists for', () => {
    const dup = created.filter((d) => new Set(d.animPartChanges.map((c) => c.partIndex)).size < d.animPartChanges.length);
    expect(dup.length).toBeGreaterThan(0);
  });

  it('a part change really reaches the part: the replaced GfxObj is the one the part row draws', () => {
    const so = a.serverObjects!;
    let checked = 0;
    for (const d of created) {
      const setup = renderer.loadSetupModel(d.setupId)!;
      // a part named twice takes its last change (the three.js path's Map; the recorded session does name parts twice)
      const last = new Map<number, number>();
      for (const c of d.animPartChanges) last.set(c.partIndex, c.partId);
      const changed = [...last].filter(([i, g]) => i < setup.parts.length && g !== setup.parts[i]).map(([partIndex, partId]) => ({ partIndex, partId }));
      if (changed.length === 0) continue;
      const h = so.create({ setupId: d.setupId, placement: serverObjectPlacement(d), desc: d });
      const rec = so.recOf(h)!;
      for (const c of changed) {
        const part = rec.parts.find((p) => p.index === c.partIndex);
        if (part) { expect(part.gfxId).toBe(c.partId); expect(a.lib!.chains[part.chain].gfxId).toBe(c.partId); checked++; }
      }
      so.remove(h);
    }
    expect(checked).toBeGreaterThan(20);
  });

  it('the recorded wielded spear on its recorded holder: the part gfx set and attach matrices equal the three.js attach, rest and animated holder, three transforms', () => {
    const so = a.serverObjects!;
    const itemData = created.find((d) => d.wielderId && d.parentLocation)!;
    const holderData = created.find((d) => d.guid === itemData.wielderId)!;
    expect(holderData).toBeTruthy();
    const visual = itemVisualDescOf({ ...itemData, objScale: itemData.objScale, initialMotion: itemData.initialMotion, hasMovement: itemData.hasMovement })!;
    let n = 0;
    for (const x of XFORMS) for (const animated of [false, true]) {
      const frames = animated ? wobble(holderData) : null;
      const root = threeObject(holderData, x, frames);
      const holderSetup = renderer.loadSetupModel(holderData.setupId)!;
      const loc = holderSetup.holdingLocations.get(itemData.parentLocation)!;
      const itemMesh = buildWieldedItemMesh(renderer, visual, undefined, () => null)!;
      itemMesh.position.set(loc.frame.origin.x, loc.frame.origin.z, loc.frame.origin.y);
      itemMesh.quaternion.set(-loc.frame.orientation.x, -loc.frame.orientation.z, -loc.frame.orientation.y, loc.frame.orientation.w);
      attachHeldChild(root, root.getObjectByName(`part_${loc.partId}`)!, itemMesh, itemData.parentLocation, itemData.guid);
      root.updateMatrixWorld(true);

      const holder = so.create({ setupId: holderData.setupId, objScale: holderData.objScale, placement: serverObjectPlacement(holderData), desc: holderData });
      const item = so.create({ setupId: itemData.setupId, objScale: itemData.objScale, placement: serverObjectPlacement(itemData), desc: itemData });
      expect(so.attach(holder, item, itemData.parentLocation, heldItemPlacement(undefined, visual))).toBe(true);
      so.setPose(holder, entryOf(x), frames);
      const label = `spear on ${holderData.name} ${x.name} ${animated ? 'animated' : 'rest'}`;
      // the item's part gfx set: what three built for the copy
      const three = itemMesh.children.map((c) => [Number(c.name.slice(5)), c.userData.gfxObjId as number] as const).sort((p, q) => p[0] - q[0]);
      expect(so.resolvedOf(item)!.map((p) => [p.partIndex, p.gfxObjId] as const), `${label}: item part set`).toEqual(three);
      const rec = so.recOf(item)!;
      const out = new Float64Array(16);
      for (let k = 0; k < rec.parts.length; k++) {
        expect(a.world!.dyn!.partWorldInto(item, k, out)).toBe(true);
        expect(maxDiff(out, itemMesh.getObjectByName(`part_${rec.parts[k].index}`)!.matrixWorld.elements), `${label}: item part ${rec.parts[k].index}`).toBeLessThanOrEqual(TOL);
        n++;
      }
      so.remove(holder);
    }
    expect(n).toBeGreaterThanOrEqual(3 * 2);
  });

  it('every holding location of every recorded holder x four recorded items x ObjScale of holder and item x three transforms equals the three.js attach', () => {
    const so = a.serverObjects!;
    const holders = created.filter((d, i, all) => d.setupId && renderer.loadSetupModel(d.setupId)!.holdingLocations.size > 0 && all.findIndex((e) => e.setupId === d.setupId && e.animPartChanges.length === d.animPartChanges.length) === i);
    const items = created.filter((d) => [0x2001713, 0x2000110, 0x200030b, 0x2000290].includes(d.setupId)).filter((d, i, all) => all.findIndex((e) => e.setupId === d.setupId) === i);
    expect(holders.length).toBeGreaterThanOrEqual(2);
    expect(items.length).toBe(4);
    let n = 0, locations = 0;
    for (const hd of holders) {
      const holderSetup = renderer.loadSetupModel(hd.setupId)!;
      for (const location of holderSetup.holdingLocations.keys()) {
        locations++;
        for (const [iIdx, id] of items.entries()) {
          const x = XFORMS[(n + 1) % XFORMS.length];
          const holderScale = n % 3 === 0 ? 1.4 : 1;
          const itemScale = iIdx % 2 === 0 ? 1 : 1.35;
          const placement = [undefined, 0, 3, 6, 102][n % 5];
          const animated = n % 2 === 0;
          const frames = animated ? wobble(hd) : null;
          const hdScaled: CreateObjectData = { ...hd, objScale: holderScale };
          const root = threeObject(hdScaled, x, frames);
          const loc = holderSetup.holdingLocations.get(location)!;
          const visual = itemVisualDescOf({ ...id, objScale: itemScale })!;
          const itemMesh = buildWieldedItemMesh(renderer, visual, placement, () => null)!;
          itemMesh.position.set(loc.frame.origin.x, loc.frame.origin.z, loc.frame.origin.y);
          itemMesh.quaternion.set(-loc.frame.orientation.x, -loc.frame.orientation.z, -loc.frame.orientation.y, loc.frame.orientation.w);
          attachHeldChild(root, root.getObjectByName(`part_${loc.partId}`)!, itemMesh, location, id.guid);
          root.updateMatrixWorld(true);

          const holder = so.create({ setupId: hd.setupId, objScale: holderScale, placement: serverObjectPlacement(hd), desc: hd });
          const item = so.create({ setupId: id.setupId, objScale: itemScale, placement: serverObjectPlacement(id), desc: id });
          expect(so.attach(holder, item, location, heldItemPlacement(placement, visual))).toBe(true);
          so.setPose(holder, entryOf(x), frames);
          const rec = so.recOf(item)!;
          const out = new Float64Array(16);
          const label = `holder ${hd.name} loc ${location} item 0x${id.setupId.toString(16)} placement ${placement} holder scale ${holderScale} item scale ${itemScale} ${x.name}`;
          for (let k = 0; k < rec.parts.length; k++) {
            expect(a.world!.dyn!.partWorldInto(item, k, out), label).toBe(true);
            expect(maxDiff(out, itemMesh.getObjectByName(`part_${rec.parts[k].index}`)!.matrixWorld.elements), `${label}: part ${rec.parts[k].index}`).toBeLessThanOrEqual(TOL);
          }
          so.remove(holder);
          n++;
        }
      }
    }
    expect(locations).toBeGreaterThanOrEqual(8);
    expect(n).toBeGreaterThanOrEqual(30);
    expect(a.world!.dyn!.stats.objects).toBe(0);
  });
});
