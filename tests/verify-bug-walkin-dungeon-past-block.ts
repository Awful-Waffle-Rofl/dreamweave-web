/**
 * BUG.walkin-dungeon-past-block (DreamWeave prod, 2027-01-01) - "Web client failed to continue rendering".
 *
 * The Lugian mine is entered on foot through a building doorway on the surface of 0x200F, so the player stays in
 * outdoor mode with a surface cell (main.ts currentSurfaceCellId). Its 2,426 connected rooms all carry 0x200F ids
 * but run from y 73 to y -927 in that block's frame. Two rules measured the player against the BLOCK, not the room:
 *
 *  1. MovementSync called any surface room stale once the body was 96 m outside the room's block
 *     (BUG.stale-surface-cell-sent), so at y -96 it sent the land cell (0x200E...) and main.ts dropped the room. The
 *     room is only looked up again from inside a building footprint, so it never came back: the client drew the open
 *     sea from 48 m under it (@loc 0x200E0015 [52.76 113.12 -47.6], which is the mine's hub room 0x200F09EF).
 *  2. The object ring followed the block under the body's world position. Past y -240 that hid 0x200F's rooms and
 *     past y -576 it unloaded them, collision included. In a sealed room it now stays on the block that owns the room.
 */
import { beforeAll, describe, expect, it } from 'vitest';
import { existsSync } from 'node:fs';
import { DungeonCollision } from '../packages/renderer/src/world/DungeonCollision.js';
import { MovementSync, type MovementState } from '../packages/renderer/src/network/MovementSync.js';
import { outdoorGroundY, traceGroundAlongPath, floorSearchFromY, type OutdoorGroundSources } from '../packages/renderer/src/world/outdoorGround.js';
import { stepPlayerMovement, type MovementServices } from '../packages/renderer/src/player/OutdoorMovement.js';
import { objectRingPoint, type RingPoint } from '../packages/renderer/src/world/objectRingPoint.js';
import { DAT_PATHS } from './_harness/dat.js';

const IDLE: MovementState = { forward: false, backward: false, turnLeft: false, turnRight: false, strafeLeft: false, strafeRight: false, running: true };
const haveEol = existsSync(DAT_PATHS.portal) && existsSync(DAT_PATHS.cell);
const OX = 0x20 * 192, OY = 0x0f * 192;

const MINE_HUB = 0x200f09ef;
const point = (): RingPoint => ({ x: 0, z: 0, blockX: 0, blockY: 0 });

const sealed = (): boolean => false;
describe('objectRingPoint - in a sealed room the object ring stays on the block that owns the room', () => {
  it('outdoors: the body itself', () => {
    expect(objectRingPoint(0, sealed, OX + 50, OY - 700, point())).toEqual({ x: OX + 50, z: OY - 700, blockX: 0x20, blockY: 0x0b });
    expect(objectRingPoint(0x200f0015, sealed, OX + 50, OY - 1, point())).toMatchObject({ blockX: 0x20, blockY: 0x0e }); // a land cell id is not a room
  });
  it('in a room inside its own block: the body itself', () => {
    expect(objectRingPoint(0x200f0100, sealed, OX + 50, OY + 60, point())).toEqual({ x: OX + 50, z: OY + 60, blockX: 0x20, blockY: 0x0f });
  });
  it('in a room that sees outside, past its block: the body itself, as before', () => {
    expect(objectRingPoint(0x200f0101, (id) => id === 0x200f0101, OX + 50, OY - 28, point())).toEqual({ x: OX + 50, z: OY - 28, blockX: 0x20, blockY: 0x0e });
  });
  it('in a room past any edge of its block: held inside that block', () => {
    for (const [dx, dz] of [[50, -927], [-180, -500], [540, 60], [50, 400], [192, 192]]) {
      const p = objectRingPoint(MINE_HUB, sealed, OX + dx, OY + dz, point());
      expect([p.blockX, p.blockY], `${dx},${dz}`).toEqual([0x20, 0x0f]);
      expect(p.x >= OX && p.x < OX + 192 && p.z >= OY && p.z < OY + 192, `${dx},${dz}`).toBe(true);
    }
  });
});

describe('MovementSync.surfaceCellNear - the room decides, the block frame only when the room is unknown', () => {
  const sentCell = (near: MovementSync['surfaceCellNear'], dz: number): number => {
    const ms = new MovementSync({ sendMessage: () => {} } as never, () => 1);
    ms.surfaceCellNear = near;
    ms.update(IDLE, { worldX: OX + 50, worldZ: OY + dz, groundY: -47.6, playerYaw: 0, landblock: 0, localX: 0, localY: 0, localZ: 0, inDungeon: false, onGround: true, surfaceCell: MINE_HUB }, 1000);
    return ms.lastSentFrame!.cellId >>> 0;
  };
  it('near the room: the room, however far from the block', () => { expect(sentCell(() => true, -900)).toBe(MINE_HUB); });
  it('not near it: the land cell, even inside the block', () => { expect(sentCell(() => false, 50) & 0xffff).toBeLessThan(0x100); });
  it('unknown room, or no collision wired: the block frame, as before', () => {
    for (const near of [null, () => null]) {
      expect(sentCell(near, -90)).toBe(MINE_HUB);
      expect(sentCell(near, -100) >>> 16).toBe(0x200e);
    }
  });
});

describe.skipIf(!haveEol)('the Lugian mine at 0x200F, walked from the hub 0x9EF down the south stairs', () => {
  let dc: DungeonCollision;
  let services: MovementServices;
  beforeAll(async () => {
    const { buildLandblockWorld } = await import('./_harness/a9b4-world.js');
    services = { ...(await buildLandblockWorld(0x20, 0x0f, { interiors: true }))({ slidingNormal: null }), stepDownHeight: 1.5 };
    dc = services.outdoorCollision as DungeonCollision;
  }, 120_000);

  it('the reported spot is the hub room, not the sea bed', () => {
    expect(dc.findCellContaining(OX + 52.762665, 0x0e * 192 + 113.117615, -47.5)).toBe(MINE_HUB);
  });

  it('bodyNearCell measures from the room, not its block; an unregistered room is unknown', () => {
    expect(dc.bodyNearCell(0x200f08a9, OX + 50, OY - 97, 0)).toBe(true); // in it, 97 m outside the block
    expect(dc.bodyNearCell(0x200f08a9, OX + 50, OY - 97 - 90, 96)).toBe(true);
    expect(dc.bodyNearCell(0x200f08a9, OX + 50, OY - 97 - 110, 96)).toBe(false);
    expect(dc.bodyNearCell(0x200f08a9, OX + 50 + 110, OY - 97, 96)).toBe(false);
    expect(dc.bodyNearCell(0x200f08a9, OX + 50, OY + 60, 96)).toBe(false); // in the block, 150 m from the room
    expect(dc.bodyNearCell(0xa9b40162, OX + 50, OY - 97, 96)).toBe(null);
  });

  it('the room is kept and sent all the way down (was: dropped for a 0x200E land cell at y -96)', () => {
    let cell = MINE_HUB, x = OX + 50, z = OY - 77, floorY = -47.6, zero = 0;
    dc.setBodyCell(cell);
    const src: OutdoorGroundSources = {
      terrainHeight: (a, b) => services.terrain.getHeightAt(a, b),
      floorHeight: (a, b, y, m, f) => dc.getBodyFloorHeight(a, b, y, 1.5, m, f),
      cellAt: (a, b, f) => dc.findCellContaining(a, b, f + dc.lowerSphereHeight, cell),
      landReachable: (a, b, f) => dc.reachesLandCells(a, b, f),
    };
    services.groundAt = (a, b, y) => outdoorGroundY(src, a, b, y);
    services.landReachable = (a, b, f) => dc.reachesLandCells(a, b, f);
    const ms = new MovementSync({ sendMessage: () => {} } as never, () => 1);
    ms.surfaceCellNear = (c, gx, gy, reach) => dc.bodyNearCell(c, gx, gy, reach);
    const dropped: string[] = [];
    ms.onSurfaceCellCorrected = (stale, sent) => { // main.ts's handler
      dropped.push(`${stale.toString(16)} at y ${(z - OY).toFixed(1)}, sent ${sent.toString(16)}`);
      cell = 0; dc.setBodyCell(0);
    };
    const log: string[] = [];
    for (let i = 0; i < 260; i++) {
      const r = stepPlayerMovement({ x, z, floorY, inDungeon: false, airborne: false, jumpVelocityX: 0, jumpVelocityZ: 0 }, 0, -0.1, 1 / 30, services);
      const g = traceGroundAlongPath((a, b, y) => outdoorGroundY(src, a, b, y), x, z, r.x, r.z, floorSearchFromY(null, floorY, dc.lastStepUp), dc.transitionSphereRadius);
      x = r.x; z = r.z; if (g !== null) floorY = g;
      // main.ts updateSurfaceCellVisibility: no building footprint here, so a dropped room is never looked up again.
      const found = cell !== 0 ? dc.nextBodyCell(cell, x, z, floorY) : 0;
      if (found !== 0) { cell = found; zero = 0; } else if (cell !== 0 && ++zero >= 2) { cell = 0; zero = 0; }
      dc.setBodyCell(cell);
      ms.update(IDLE, { worldX: x, worldZ: z, groundY: floorY, playerYaw: 0, landblock: 0, localX: 0, localY: 0, localZ: floorY, inDungeon: false, onGround: true, surfaceCell: cell }, 1000 + i * 1100);
      if (i % 20 === 0) log.push(`y ${(z - OY).toFixed(1)} z ${floorY.toFixed(1)} cell ${cell.toString(16)}`);
    }
    expect(dropped, log.join('\n')).toEqual([]);
    expect(z - OY, log.join('\n')).toBeLessThan(-97);
    expect(cell >>> 16).toBe(0x200f);
    expect(ms.lastSentFrame!.cellId >>> 16).toBe(0x200f);
    expect(ms.lastSentFrame!.y).toBeCloseTo(z - OY, 1);
  });
});
