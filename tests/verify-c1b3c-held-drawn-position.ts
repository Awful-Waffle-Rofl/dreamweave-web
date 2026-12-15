/**
 * C1b-3c (review F1): where a HELD item is drawn, for the readers that are not the renderer (use / vendor range, the selected-target in-view test, the vivid target indicator,
 * a positional server sound). The holder's `part_N` nodes are no longer posed (the animation writes the holder's RECORD), so `drawnRoot(item).getWorldPosition` answers the
 * holder's REST-pose hand. `ServerObjectManager.drawnPosition` / `drawnPoint` answer from the held copy's record instead.
 *
 * C1b-3d-3: the held item is a record on the holder's record now (HeldRecords.fileHeldCopy); the old three copy kit (the preview's `heldMesh.ts`) builds only the ORACLE node that is posed
 * from the holder's frames, so the expected values stay the old node path's: the holder's part nodes posed from `posedFrames()` (what `AnimatedEntity.applyPartTransforms` did every step before this change),
 * the copy's `matrixWorld` read from them. The test builds a real animated holder and a held copy on the real dat, runs the holder through a run cycle until its hand has left
 * the rest pose, and requires (a) the rest-pose node answer is NOT the animated one (the test can fail), (b) `drawnPosition` equals the posed-node answer.
 * Mutation: `posedFrames()` returning the rest pose makes (b) fail.
 */
import { beforeAll, describe, expect, it } from 'vitest';
import { existsSync } from 'node:fs';
import * as THREE from 'three';
import type { DatDatabase } from '../packages/dat-parser/src/DatDatabase.js';
import { MaterialFactory } from '../packages/renderer/src/models/MaterialFactory.js';
import { ModelRenderer } from '../packages/renderer/src/models/ModelRenderer.js';
import { SetupModelRenderer } from '../packages/renderer/src/models/SetupModelRenderer.js';
import { TextureManager } from '../packages/renderer/src/models/TextureManager.js';
import { AppearanceManager } from '../packages/renderer/src/models/AppearanceManager.js';
import { ServerObjectManager } from '../packages/renderer/src/world/ServerObjectManager.js';
import { itemVisualDescOf } from '../packages/renderer/src/models/WieldedItemVisual.js';
import { fileHeldCopy } from '../packages/renderer/src/models/HeldRecords.js';
import { attachHeldChild, buildWieldedItemMesh } from '../packages/renderer/src/dreamweave/frontdoor/preview/heldMesh.js'; // the old three copy tree, kept for the front-door preview: here ONLY the oracle
import { applyPartTransforms, collectPartObjects } from '../packages/renderer/src/animation/PartNodePose.js';
import { MotionCommand } from '../packages/renderer/src/animation/MotionCommands.js';
import { DAT_PATHS, openDat } from './_harness/dat.js';
import { PLACEMENT_RESTING } from '@ac/world-geom/SetupModelGroup.js';

const HUMAN = { setup: 0x02000001, mtable: 0x09000001, palette: 0, scale: 1, state: 1032 };
const ITEM = { setup: 0x02000037, mtable: 150994971, palette: 67109307, scale: 1, state: 1032 };
const HOLDER = 0x80004001, ITEM_GUID = 0x80004002, LOC = 1;

function data(c: typeof HUMAN, guid: number, x: number): never {
  return {
    guid, name: `obj_${guid}`, pluralName: '', weenieClassId: 1, itemType: 16,
    position: { landblock: 0x15b3002e, x, y: 128.4, z: 20.6, rw: 0.86, rx: 0, ry: 0, rz: 0.51 },
    setupId: c.setup, peTableId: 0, motionTableId: c.mtable, iconId: 0, physicsState: c.state, objectDescFlags: 4,
    radarColor: 0, radarBehavior: 4, basePalette: c.palette, subPalettes: [], textureChanges: [], animPartChanges: [],
    containerId: 0, wielderId: 0, currentWieldedLocation: 0, parentLocation: 0, physicsParentId: 0, validLocations: 0,
    stackSize: 0, maxStackSize: 0, value: 0, burden: 0, uiEffects: 0, usable: 1, useRadius: 0.6, combatUse: 0,
    velocityX: 0, velocityY: 0, velocityZ: 0, omegaX: 0, omegaY: 0, omegaZ: 0, soundTableId: 0, objScale: c.scale, translucency: 0,
    defaultScript: 0, defaultScriptIntensity: 0, iconOverlayId: 0, iconUnderlayId: 0, cooldownId: 0, cooldownDuration: 0,
    initialMotion: { movementType: 0, autonomous: false, motionFlags: 0, styleIndex: 61, forwardCommand: 3, sidestepCommand: 0, turnCommand: 0, forwardSpeed: 1, sidestepSpeed: 1, turnSpeed: 1, actions: [] },
    timestamps: [1, 1, 1, 1, 1, 1, 1, 1, 1],
  } as never;
}

const P = (v: { x: number; y: number; z: number }): [number, number, number] => [v.x, v.y, v.z];
const dist = (a: readonly number[], b: readonly number[]): number => Math.hypot(a[0] - b[0], a[1] - b[1], a[2] - b[2]);

describe.skipIf(!existsSync(DAT_PATHS.portal))('a held item is placed by its copy record, not the holder\'s rest-pose part node', () => {
  let portal: DatDatabase;
  beforeAll(async () => { portal = await openDat(DAT_PATHS.portal); });

  it('drawnPosition / drawnPoint of an item in an animated holder\'s hand equal the posed-node answer, and differ from the rest-pose node', () => {
    const smr = new SetupModelRenderer(portal, new ModelRenderer(portal, new MaterialFactory(portal, new TextureManager(portal))));
    const scene = new THREE.Scene();
    const som = new ServerObjectManager(smr, new AppearanceManager(portal));
    som.setPortalDb(portal);
    const holder = som.createObject(data(HUMAN, HOLDER, 131.68))!;
    const item = som.createObject(data(ITEM, ITEM_GUID, 133))!;
    expect(holder.record?.geometry && item.record?.geometry).toBe(true);
    // The oracle holder: a three node tree (the old kit still builds one for previews) placed where the holder's record stands. The server object has no node of its own.
    const hr = holder.record!;
    const root = smr.createSetupMeshWithOverrides(HUMAN.setup, holder.placement ?? PLACEMENT_RESTING)!;
    root.position.fromArray(hr.pos); root.quaternion.fromArray(hr.quat); root.scale.setScalar(hr.objScale);
    scene.add(root);
    const loc = smr.loadSetupModel(HUMAN.setup)!.holdingLocations.get(LOC)!;
    const part = root.getObjectByName(`part_${loc.partId}`)!;
    const copy = buildWieldedItemMesh(smr, itemVisualDescOf(item as never)!, undefined, () => null)!;
    copy.position.set(loc.frame.origin.x, loc.frame.origin.z, loc.frame.origin.y);
    copy.quaternion.set(-loc.frame.orientation.x, -loc.frame.orientation.z, -loc.frame.orientation.y, loc.frame.orientation.w);
    attachHeldChild(root, part, copy, LOC, ITEM_GUID); // the oracle node (the old copy tree): nothing in the world reads it
    // the item as the world holds it: a copy RECORD on the holder's record
    fileHeldCopy(holder.record!, ITEM_GUID, LOC, NaN, { setupId: ITEM.setup, objScale: 1 });
    item.wielderId = HOLDER; item.parentLocation = LOC;
    som.parentEvent(ITEM_GUID, HOLDER, LOC, 5);
    scene.updateMatrixWorld(true);
    expect(som.drawnRecord(item)?.heldGuid, 'its copy is the record on the holder').toBe(ITEM_GUID);

    // the rest-pose answer: what the holder's unposed part node gives (the pre-fix reader)
    const restNode = P(copy.getWorldPosition(new THREE.Vector3()));

    const m = som.getAnimated(HOLDER)!.motionManager;
    m.setForwardMotion(MotionCommand.RunForward, 1);
    for (let f = 0; f < 90; f++) {
      som.updateAnimations(1 / 30);
      const out = { x: 0, y: 0, z: 0 };
      expect(som.drawnPosition(item, out), 'a held item with a holder and a copy is drawn').toBe(true);
    }
    // the posed-node answer (the old path): the holder's part nodes posed from the frames the animation hands the record, the copy's matrixWorld read from them
    root.position.fromArray(hr.pos); root.quaternion.fromArray(hr.quat); root.scale.setScalar(hr.objScale); // the oracle holder stands where the record moved to (the run cycle walked it)
    const frames = som.partFramesOf(HOLDER)!;
    applyPartTransforms(collectPartObjects(root as never), frames as never);
    scene.updateMatrixWorld(true);
    const posedNode = P(copy.getWorldPosition(new THREE.Vector3()));

    const out = { x: 0, y: 0, z: 0 };
    expect(som.drawnPosition(item, out)).toBe(true);
    // the test can fail: the animated hand is somewhere else than the rest-pose node
    expect(dist(posedNode, restNode), 'the run cycle moved the hand off the rest pose').toBeGreaterThan(0.05);
    expect(dist(P(out), restNode), 'drawnPosition is not the rest-pose node').toBeGreaterThan(0.05);
    expect(dist(P(out), posedNode), 'drawnPosition equals the posed-node answer').toBeLessThan(2e-4);

    // drawnPoint at a local offset equals the copy's localToWorld on the posed tree
    const lx = 0.1, ly = -0.2, lz = 0.3;
    const pt = { x: 0, y: 0, z: 0 };
    expect(som.drawnPoint(item, lx, ly, lz, pt)).toBe(true);
    const want = copy.localToWorld(new THREE.Vector3(lx, ly, lz));
    expect(dist(P(pt), P(want)), 'drawnPoint equals localToWorld on the posed tree').toBeLessThan(2e-4);

    // a free (not held) object: its own record's position
    const free = { x: 0, y: 0, z: 0 };
    expect(som.drawnPosition(holder, free)).toBe(true);
    expect(dist(P(free), [hr.pos[0], hr.pos[1], hr.pos[2]])).toBeLessThan(1e-9);
    // a wielded item whose holder is gone is drawn by nothing
    item.wielderId = 0x80009999;
    expect(som.drawnPosition(item, { x: 0, y: 0, z: 0 })).toBe(false);
  }, 240_000);
});
