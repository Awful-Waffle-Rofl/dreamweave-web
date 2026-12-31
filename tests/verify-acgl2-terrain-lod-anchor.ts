/**
 * Distance rule P3: the acgl2 terrain detail rings (8 / 4 / 2 / 1 cells per side) centre on the distance anchor's block, not the camera's.
 *
 * The trigger was distant mountains changing silhouette while the player only turned: the chase camera sits on a boom up to 10 m behind the character, so turning in place swings the
 * camera over a landblock line and the whole far ring re-planned around the new camera block. Every test here runs the real World (the fake-GL rig, no dats; terrain textures stubbed so
 * the LOD meshes really build) through `cull`, with the frame input carrying what the host's `FrameInputBuilder` writes (`anchorBlock`, from the real `BlockAnchor`).
 *
 *   1. a yaw sweep at a fixed character position, camera on a 2.9 m and a 10 m boom: every slot keeps its LOD key at every yaw (with the anchor); without it the keys move (positive control);
 *   2. a walk: one re-plan when the anchor block moves, none while the character jitters across a block line within the 48 m hysteresis (the camera-block fallback re-plans on every crossing);
 *   3. the anchor going away and coming back (Map View, logout, login) and a teleport re-plan from scratch: the settled keys equal a fresh world's, even when the old plan was cut off midway.
 */
import { describe, expect, it, vi } from 'vitest';
import type { FrameInput } from '../packages/acgl2/src/index.js';
import { BlockAnchor, stepDistanceAnchor, ANCHOR_BLOCK_M, ANCHOR_HYSTERESIS_M } from '../packages/world-geom/src/distanceAnchor.js';
import { farLodSideCells, type FarLodScheme } from '../packages/world-geom/src/farLod.js';
import type { LayerTexMerge } from '../packages/world-geom/src/index.js';
import { frame, rig, blockId, type Rig } from './_harness/acgl2WorldRig.ts';

const MERGE: LayerTexMerge = {
  terrainDesc: [{ terrainType: 1, terrainTex: { texGID: 0x05001401, texTiling: 1 } }] as LayerTexMerge['terrainDesc'],
  cornerTerrainMaps: [], sideTerrainMaps: [], roadMaps: [],
};
const BX0 = 64, BY0 = 64, RADIUS = 6;
const B = ANCHOR_BLOCK_M;

interface Scene { r: Rig; slots: number[]; ids: number[] }

/** A rig with a (2 RADIUS + 1)^2 grid of flat-ish terrain blocks around block (cx, cy) and stubbed terrain textures, settled on the camera block fallback. */
function scene(cx = BX0, cy = BY0): Scene {
  const r = rig();
  r.w.setTerrainTextures({ terrainLayer: new Map(), alphaLayer: new Map() } as never, { setRow() {}, clearRow() {}, markLost() {} } as never, MERGE);
  const slots: number[] = [], ids: number[] = [];
  for (let dx = -RADIUS; dx <= RADIUS; dx++) {
    for (let dy = -RADIUS; dy <= RADIUS; dy++) {
      const id = blockId(cx + dx, cy + dy);
      const slot = r.w.addBlock(id);
      expect(slot).toBeGreaterThanOrEqual(0);
      const heights = Array.from({ length: 81 }, (_, i) => (i * 7 + dx * 3 + dy) % 40);
      r.w.setBlockTerrain(slot, { landblockId: id, heights, terrain: new Array(81).fill(0) });
      slots.push(slot); ids.push(id);
    }
  }
  return { r, slots, ids };
}

/** A frame whose camera is `boom` metres behind the character at `yawDeg` (and 1.5 m above it), and whose anchor block is `anchor`'s (absent: undefined). The camera array and the anchor block array are fresh per call. */
function frameAt(char: readonly [number, number], yawDeg: number, boom: number, anchor: BlockAnchor | null): FrameInput {
  const yaw = (yawDeg * Math.PI) / 180;
  const f = frame([char[0] - Math.sin(yaw) * boom, 5, char[1] - Math.cos(yaw) * boom]);
  if (anchor && anchor.placed && !anchor.suspended) f.anchorBlock = Int32Array.from([anchor.block[0], anchor.block[1]]);
  return f;
}

/** Cull until the LOD plan has drained (every queued switch applied), returning the number of frames it took. */
function settle(s: Scene, f: FrameInput): number {
  let n = 0;
  do { s.r.w.cull(f); n++; } while (s.r.w.lodQueued > 0 && n < 400);
  expect(s.r.w.lodQueued, 'the plan drained').toBe(0);
  return n;
}

const keys = (s: Scene): number[] => s.slots.map((sl) => s.r.w.terrainLodKey(sl));

/** The plans the world has made: a spy on the real planLods (the private method the cull calls on a centre change). */
function countPlans(s: Scene): { readonly n: () => number; restore: () => void } {
  const spy = vi.spyOn(s.r.w as unknown as { planLods: (bx: number, by: number) => void }, 'planLods');
  return { n: () => spy.mock.calls.length, restore: () => spy.mockRestore() };
}

/** The anchor at the character's position (a fresh one placed there). */
function anchorAt(x: number, z: number): BlockAnchor {
  const a = new BlockAnchor();
  stepDistanceAnchor(a, { gameStarted: true, mapView: false, x, z, feetY: 3 });
  return a;
}

// A character 1 m short of the east edge of block (BX0, BY0) and 96 m into it north-south: a boom of 2.9 m or 10 m put the camera over the x line for the yaws that point it east.
const CHAR: readonly [number, number] = [BX0 * B + B - 1, BY0 * B + 96];

describe('terrain LOD rings: a yaw sweep at a fixed character position', () => {
  for (const boom of [2.9, 10]) {
    it(`boom ${boom} m, 0..360 deg in 5 deg steps: with the anchor every slot keeps its LOD key; the camera crosses the block line (control)`, () => {
      const s = scene();
      const anchor = anchorAt(CHAR[0], CHAR[1]);
      expect(anchor.block[0]).toBe(BX0);
      expect(anchor.block[1]).toBe(BY0);
      settle(s, frameAt(CHAR, 0, boom, anchor));
      const base = keys(s);
      expect(base.every((k) => k >= 0), 'every block has a mesh').toBe(true);
      // the ring is real: all four detail levels are in use (so a re-centre would change keys)
      const sides = new Set(s.slots.map((sl) => s.r.w.terrainMesh(sl)!.side));
      expect([...sides].sort((a, b) => a - b)).toEqual([1, 2, 4, 8]);
      const plans = countPlans(s);
      const camBlocks = new Set<string>();
      for (let yaw = 0; yaw < 360; yaw += 5) {
        const f = frameAt(CHAR, yaw, boom, anchor);
        camBlocks.add(`${Math.floor(f.cameraPos[0] / B)},${Math.floor(f.cameraPos[2] / B)}`);
        settle(s, f);
        expect(keys(s), `yaw ${yaw}`).toEqual(base);
      }
      expect(plans.n(), 'no re-plan over the whole sweep').toBe(0);
      plans.restore();
      expect(camBlocks.size, 'control: the camera really crossed into another block during the sweep').toBeGreaterThan(1);
    });

    it(`boom ${boom} m, no anchor (the camera fallback): the same sweep moves the LOD keys (positive control: the test discriminates)`, () => {
      const s = scene();
      settle(s, frameAt(CHAR, 0, boom, null));
      const base = keys(s);
      const moved = new Set<number>();
      const plans = countPlans(s);
      for (let yaw = 0; yaw < 360; yaw += 5) {
        settle(s, frameAt(CHAR, yaw, boom, null));
        if (keys(s).some((k, i) => k !== base[i])) moved.add(yaw);
      }
      expect(moved.size, 'some yaws put the ring elsewhere').toBeGreaterThan(10);
      expect(plans.n(), 'the camera block flipped, so the ring re-planned').toBeGreaterThan(1);
      plans.restore();
    });
  }

  it('the plan centre is the anchor block, not the camera block (viewerBlock), and the camera block when the frame carries no anchor', () => {
    const s = scene();
    const anchor = anchorAt(CHAR[0], CHAR[1]);
    const f = frameAt(CHAR, 270, 10, anchor); // camera 10 m east of the character: block BX0 + 1
    expect(Math.floor(f.cameraPos[0] / B)).toBe(BX0 + 1);
    s.r.w.cull(f);
    expect(s.r.w.viewerBlock).toEqual({ x: BX0, y: BY0 });
    const g = frameAt(CHAR, 270, 10, null);
    s.r.w.cull(g);
    expect(s.r.w.viewerBlock).toEqual({ x: BX0 + 1, y: BY0 });
  });
});

describe('terrain LOD rings: a walk re-plans once per anchor move, never while jittering inside the hysteresis', () => {
  const EDGE = (BX0 + 1) * B; // the line between block BX0 and BX0 + 1
  const stepWalk = (s: Scene, anchor: BlockAnchor | null, x: number, drive: BlockAnchor | null, yaw: number): void => {
    if (drive) stepDistanceAnchor(drive, { gameStarted: true, mapView: false, x, z: CHAR[1], feetY: 3 });
    settle(s, frameAt([x, CHAR[1]], yaw, 10, anchor));
  };

  it('with the anchor: jitter across the line within 47 m is free, the first step past 48 m is one re-plan, and the jitter around the new line is free again', () => {
    const s = scene();
    const anchor = anchorAt(EDGE - 100, CHAR[1]);
    settle(s, frameAt([EDGE - 100, CHAR[1]], 0, 10, anchor));
    const plans = countPlans(s);
    // 200 steps jittering over the line, 47 m either way (the camera swings with the yaw too)
    for (let i = 0; i < 200; i++) stepWalk(s, anchor, EDGE + ((i % 2 === 0) ? ANCHOR_HYSTERESIS_M - 1 : -(ANCHOR_HYSTERESIS_M - 1)), anchor, (i * 37) % 360);
    expect(anchor.block[0]).toBe(BX0);
    expect(plans.n(), 'jitter inside 47 m: no re-plan').toBe(0);
    const before = keys(s);
    // 49 m into the next block: the anchor moves, once
    stepWalk(s, anchor, EDGE + ANCHOR_HYSTERESIS_M + 1, anchor, 0);
    expect(anchor.block[0]).toBe(BX0 + 1);
    expect(plans.n(), 'one re-plan when the anchor moved').toBe(1);
    expect(s.r.w.viewerBlock).toEqual({ x: BX0 + 1, y: BY0 });
    expect(keys(s), 'the ring moved with it').not.toEqual(before);
    // and back and forth over the same line: the anchor sits at BX0 + 1 until the character is 49 m back
    for (let i = 0; i < 200; i++) stepWalk(s, anchor, EDGE + ((i % 2 === 0) ? ANCHOR_HYSTERESIS_M - 1 : -(ANCHOR_HYSTERESIS_M - 1)), anchor, (i * 53) % 360);
    expect(anchor.block[0]).toBe(BX0 + 1);
    expect(plans.n(), 'jitter around the new line: still just the one').toBe(1);
    plans.restore();
  });

  it('positive control, no anchor: the same jitter re-plans on every crossing of the camera block', () => {
    const s = scene();
    settle(s, frameAt([EDGE - 100, CHAR[1]], 0, 10, null));
    const plans = countPlans(s);
    for (let i = 0; i < 200; i++) stepWalk(s, null, EDGE + ((i % 2 === 0) ? ANCHOR_HYSTERESIS_M - 1 : -(ANCHOR_HYSTERESIS_M - 1)), null, 90);
    expect(plans.n()).toBeGreaterThan(100);
    plans.restore();
  });
});

describe('terrain LOD rings: an anchor flip or a teleport re-plans from scratch', () => {
  /** What a fresh world draws with the anchor in block (bx, by): the keys the settled ring must equal. */
  function freshKeys(bx: number, by: number): number[] {
    const fresh = scene();
    settle(fresh, { ...frameAt(CHAR, 0, 10, null), anchorBlock: Int32Array.from([bx, by]) });
    return keys(fresh);
  }

  it('Map View (anchor absent) follows the camera, and the anchor coming back re-plans onto the character even when the camera sits in the same block', () => {
    const s = scene();
    const anchor = anchorAt(CHAR[0], CHAR[1]);
    settle(s, frameAt(CHAR, 270, 10, anchor)); // camera in block BX0 + 1
    expect(s.r.w.viewerBlock.x).toBe(BX0);
    anchor.suspended = true; // Map View
    settle(s, frameAt(CHAR, 270, 10, anchor));
    expect(s.r.w.viewerBlock.x).toBe(BX0 + 1);
    // a camera that sits in the anchor's own block: the flip alone is a plan (counted), and the ring stays where it is
    const plans = countPlans(s);
    settle(s, frameAt(CHAR, 90, 10, anchor)); // suspended, camera in block BX0: re-plan (block change)
    settle(s, frameAt(CHAR, 90, 10, anchor)); // same again: none
    expect(plans.n()).toBe(1);
    anchor.suspended = false; // Map View closes: same block as the camera's, but the plan is from the anchor again
    settle(s, frameAt(CHAR, 90, 10, anchor));
    expect(plans.n(), 'the flip back is a plan').toBe(2);
    expect(keys(s)).toEqual(freshKeys(BX0, BY0));
    plans.restore();
  });

  it('a teleport (the anchor re-places 3 blocks away) re-plans, and a teleport that cuts a plan off midway ends on the fresh world\'s keys', () => {
    const s = scene();
    const anchor = anchorAt(CHAR[0], CHAR[1]);
    settle(s, frameAt(CHAR, 0, 10, anchor));
    const epoch0 = anchor.epoch;
    // jump 3 blocks east: more than the 2-block teleport rule, so the anchor re-places and the epoch advances
    stepDistanceAnchor(anchor, { gameStarted: true, mapView: false, x: (BX0 + 3) * B + 96, z: CHAR[1], feetY: 3 });
    expect(anchor.epoch).toBe(epoch0 + 1);
    expect(anchor.block[0]).toBe(BX0 + 3);
    const f = frameAt([(BX0 + 3) * B + 96, CHAR[1]], 0, 10, anchor);
    s.r.w.cull(f); // one frame: the plan starts (LOD_BUILDS_PER_FRAME meshes) and is NOT finished
    expect(s.r.w.lodQueued, 'the plan is still running').toBeGreaterThan(0);
    // a second teleport while it runs: one block back west (a hop of 3 more blocks)
    stepDistanceAnchor(anchor, { gameStarted: true, mapView: false, x: BX0 * B + 96, z: CHAR[1], feetY: 3 });
    expect(anchor.epoch).toBe(epoch0 + 2);
    settle(s, frameAt([BX0 * B + 96, CHAR[1]], 0, 10, anchor));
    expect(s.r.w.viewerBlock).toEqual({ x: BX0, y: BY0 });
    expect(keys(s), 'the cut-off plan left nothing behind').toEqual(freshKeys(BX0, BY0));
  });

  it('every slot lands on the retail band for its distance from the anchor block (the ring is the documented 8 / 4 / 2 / 1)', () => {
    const s = scene();
    const anchor = anchorAt(CHAR[0], CHAR[1]);
    settle(s, frameAt(CHAR, 123, 10, anchor));
    for (let i = 0; i < s.slots.length; i++) {
      const dx = (s.ids[i] >>> 24) - anchor.block[0], dy = ((s.ids[i] >>> 16) & 0xff) - anchor.block[1];
      expect(s.r.w.terrainMesh(s.slots[i])!.side, `block ${dx},${dy}`).toBe(farLodSideCells('retail', Math.max(Math.abs(dx), Math.abs(dy))));
    }
  });
});

describe('terrain LOD rings: the block the character stands in is always drawn at full detail (8 cells per side)', () => {
  const EX = (BX0 + 1) * B, EZ = (BY0 + 1) * B; // the lines between BX0 / BX0 + 1 and BY0 / BY0 + 1
  const H = ANCHOR_HYSTERESIS_M - 1; // 47 m: the deepest the character gets before the anchor must follow
  // [name, anchor placed at (x0, z0), the character then goes to (x1, z1), the anchor block that must result]
  const rows: Array<[string, number, number, number, number, number, number]> = [
    ['EDGE + 47 on x: the anchor holds block BX0, the character stands in BX0 + 1', EX - 100, BY0 * B + 96, EX + H, BY0 * B + 96, BX0, BY0],
    ['EDGE - 47 on x: the anchor sits in BX0 + 1, the character stands in BX0', EX + 100, BY0 * B + 96, EX - H, BY0 * B + 96, BX0 + 1, BY0],
    ['EDGE + 47 on z: the anchor holds block BY0, the character stands in BY0 + 1', BX0 * B + 96, EZ - 100, BX0 * B + 96, EZ + H, BX0, BY0],
    ['the diagonal (+47, +47): the character stands in (BX0 + 1, BY0 + 1), the anchor holds (BX0, BY0)', EX - 100, EZ - 100, EX + H, EZ + H, BX0, BY0],
    ['the diagonal (-47, -47): the character stands in (BX0, BY0), the anchor sits in (BX0 + 1, BY0 + 1)', EX + 100, EZ + 100, EX - H, EZ - H, BX0 + 1, BY0 + 1],
    ['a 2-block hop east is followed at once, even only 10 m into the new block', BX0 * B + 96, BY0 * B + 96, (BX0 + 2) * B + 10, BY0 * B + 96, BX0 + 2, BY0],
    ['a 2-block diagonal hop is followed on both axes', BX0 * B + 96, BY0 * B + 96, (BX0 - 2) * B + 180, (BY0 + 2) * B + 10, BX0 - 2, BY0 + 2],
  ];
  for (const scheme of ['retail', 'medium', 'high'] as FarLodScheme[]) { // on High every block has 8 cells a side, so only the anchor block can be wrong there, never a block's cell count
    for (const [name, x0, z0, x1, z1, abx, aby] of rows) {
      it(`${scheme}: ${name}`, () => {
        const s = scene();
        const anchor = anchorAt(x0, z0);
        const f0 = frameAt([x0, z0], 0, 10, anchor);
        f0.farLodScheme = scheme;
        settle(s, f0);
        stepDistanceAnchor(anchor, { gameStarted: true, mapView: false, x: x1, z: z1, feetY: 3 });
        expect([anchor.block[0], anchor.block[1]], 'the anchor block after the step').toEqual([abx, aby]);
        const f1 = frameAt([x1, z1], 0, 10, anchor);
        f1.farLodScheme = scheme;
        settle(s, f1);
        const cbx = Math.floor(x1 / B), cby = Math.floor(z1 / B);
        const slot = s.r.w.slotOf(blockId(cbx, cby));
        expect(slot, 'the character block has a slot').toBeGreaterThanOrEqual(0);
        expect(s.r.w.terrainMesh(slot)!.side, `the block (${cbx}, ${cby}) the character stands in`).toBe(8);
        expect(s.r.w.viewerBlock).toEqual({ x: abx, y: aby });
      });
    }
  }
});
