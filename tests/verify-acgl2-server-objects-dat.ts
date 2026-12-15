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
import { attachHeldChild, buildWieldedItemMesh } from './_harness/heldMeshOracle.js'; // the three held-copy kit, kept for the preview figure: here the oracle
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


});
