/**
 * C1b-3c (review F1): where a HELD item is drawn, for the readers that are not the renderer (use / vendor range, the selected-target in-view test, the vivid target indicator,
 * a positional server sound). The holder's `part_N` nodes are not posed (the animation writes the holder's RECORD), so a node read would answer the holder's REST-pose hand.
 * `ServerObjectManager.drawnPosition` / `drawnPoint` answer from the held copy's record instead.
 *
 * The expected values are the OLD node path's, taken before the three copy kit was retired (the materials unit): the holder's part nodes posed from the frames the animation
 * hands the record, the copy's world position read from them (probe run on the acgl2-c13c tree, the same dat, the same 90-frame run cycle). The rest-pose node answer is pinned
 * too, so the test can fail: the animated hand must be somewhere else than it.
 */
import { beforeAll, describe, expect, it } from 'vitest';
import { existsSync } from 'node:fs';
import type { DatDatabase } from '../packages/dat-parser/src/DatDatabase.js';
import { ModelRenderer } from '../packages/renderer/src/models/ModelRenderer.js';
import { MaterialFactory } from '../packages/renderer/src/models/MaterialFactory.js';
import { SetupModelRenderer } from '../packages/renderer/src/models/SetupModelRenderer.js';
import { TextureManager } from '../packages/renderer/src/models/TextureManager.js';
import { AppearanceManager } from '../packages/renderer/src/models/AppearanceManager.js';
import { ServerObjectManager } from '../packages/renderer/src/world/ServerObjectManager.js';
import { fileHeldCopy } from '../packages/renderer/src/models/HeldRecords.js';
import { MotionCommand } from '../packages/renderer/src/animation/MotionCommands.js';
import { DAT_PATHS, openDat } from './_harness/dat.js';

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

const dist = (a: readonly number[], b: readonly number[]): number => Math.hypot(a[0] - b[0], a[1] - b[1], a[2] - b[2]);

/** The old node path's answers (see the header): the hand posed from the run cycle's frames, the same hand at rest, and the copy's localToWorld of (0.1, -0.2, 0.3). */
const POSED_NODE = [4162.472971933534, 21.904193641701973, 34497.19372826621] as const;
const REST_NODE = [4163.7163591117405, 21.424028381360007, 34496.69354806569] as const;
const POINT_OF_LOCAL = [4162.634344785263, 21.60117499090581, 34497.044937256476] as const;

describe.skipIf(!existsSync(DAT_PATHS.portal))('a held item is placed by its copy record, not the holder\'s rest-pose part node', () => {
  let portal: DatDatabase;
  beforeAll(async () => { portal = await openDat(DAT_PATHS.portal); });

  it('drawnPosition / drawnPoint of an item in an animated holder\'s hand equal the posed-node answer, and differ from the rest-pose node', () => {
    const smr = new SetupModelRenderer(portal, new ModelRenderer(portal, new MaterialFactory(portal, new TextureManager(portal))));
    const som = new ServerObjectManager(smr, new AppearanceManager(portal));
    som.setPortalDb(portal);
    const holder = som.createObject(data(HUMAN, HOLDER, 131.68))!;
    const item = som.createObject(data(ITEM, ITEM_GUID, 133))!;
    expect(holder.record?.geometry && item.record?.geometry).toBe(true);
    const hr = holder.record!;
    // the item as the world holds it: a copy RECORD on the holder's record
    fileHeldCopy(holder.record!, ITEM_GUID, LOC, NaN, { setupId: ITEM.setup, objScale: 1 });
    item.wielderId = HOLDER; item.parentLocation = LOC;
    som.parentEvent(ITEM_GUID, HOLDER, LOC, 5);
    expect(som.drawnRecord(item)?.heldGuid, 'its copy is the record on the holder').toBe(ITEM_GUID);

    const m = som.getAnimated(HOLDER)!.motionManager;
    m.setForwardMotion(MotionCommand.RunForward, 1);
    for (let f = 0; f < 90; f++) {
      som.updateAnimations(1 / 30);
      expect(som.drawnPosition(item, { x: 0, y: 0, z: 0 }), 'a held item with a holder and a copy is drawn').toBe(true);
    }
    const out = { x: 0, y: 0, z: 0 };
    expect(som.drawnPosition(item, out)).toBe(true);
    const got = [out.x, out.y, out.z];
    expect(dist(POSED_NODE, REST_NODE), 'the run cycle moved the hand off the rest pose').toBeGreaterThan(0.05);
    expect(dist(got, REST_NODE), 'drawnPosition is not the rest-pose node').toBeGreaterThan(0.05);
    expect(dist(got, POSED_NODE), 'drawnPosition equals the posed-node answer').toBeLessThan(2e-4);

    // drawnPoint at a local offset equals the copy's localToWorld on the posed tree
    const pt = { x: 0, y: 0, z: 0 };
    expect(som.drawnPoint(item, 0.1, -0.2, 0.3, pt)).toBe(true);
    expect(dist([pt.x, pt.y, pt.z], POINT_OF_LOCAL), 'drawnPoint equals localToWorld on the posed tree').toBeLessThan(2e-4);

    // a free (not held) object: its own record's position
    const free = { x: 0, y: 0, z: 0 };
    expect(som.drawnPosition(holder, free)).toBe(true);
    expect(dist([free.x, free.y, free.z], [hr.pos[0], hr.pos[1], hr.pos[2]])).toBeLessThan(1e-9);
    // a wielded item whose holder is gone is drawn by nothing
    item.wielderId = 0x80009999;
    expect(som.drawnPosition(item, { x: 0, y: 0, z: 0 })).toBe(false);
  }, 240_000);
});
