/**
 * The contact a landing leaves (player/HeldContact.ts): standing on a server object the floor search does not see,
 * walking on its top, leaving it, and losing it. Over the real obstacle floor search (DungeonCollision's
 * obstacleLandings), with no game files.
 */
import { describe, expect, it } from 'vitest';
import { heldGround, holdContact, type HeldContact, type HeldFloor } from '../packages/renderer/src/player/HeldContact.js';
import { DungeonCollision } from '../packages/renderer/src/world/DungeonCollision.js';
import { resolvePlayerStepDownHeight } from '../packages/renderer/src/world/fallPhysics.js';

const KEY = 'creature:7:cyl0';
/** A drum of radius 1 m and height 1.2 m at the origin, over level ground at 0. */
const RADIUS = 1, TOP = 1.2;

interface World {
  floor: HeldFloor;
  /** The object as it stands; null = gone. */
  object: { x: number; y: number; z: number } | null;
  floorWithCalls: number;
}

function world(ground: (x: number, z: number) => number | null = () => 0): World & { at: (x: number, z: number, from: number) => HeldFloor } {
  const col = new DungeonCollision();
  const stepDown = resolvePlayerStepDownHeight(null, 1);
  const w = { object: { x: 0, y: 0, z: 0 } as World['object'], floorWithCalls: 0 } as World & { at: (x: number, z: number, from: number) => HeldFloor };
  w.at = (x, z, from) => {
    const terrain = ground(x, z);
    return {
      floor: () => terrain,
      floorWith: (key) => {
        w.floorWithCalls++;
        col.addCylinderObstacle(key as never, w.object!.x, w.object!.z, RADIUS, w.object!.y, w.object!.y + TOP);
        try {
          const top = col.getBodyFloorHeight(x, z, from, stepDown);
          return top === null ? terrain : Math.max(top, terrain ?? -Infinity);
        } finally {
          col.removeKey(key as never);
        }
      },
      objectAt: () => w.object,
    };
  };
  return w;
}

const onDrum = (): HeldContact => holdContact({ x: 0, y: TOP, z: 0 }, { kind: 'object', key: KEY as never }, { x: 0, y: 0, z: 0 });

describe('HeldContact', () => {
  it('stands on an object the floor search misses for 2 s, where the search alone gives the ground under it', () => {
    const w = world();
    let held: HeldContact | null = onDrum();
    for (let i = 0; i < 120; i++) {
      const r = heldGround(held, 0, 0, w.at(0, 0, TOP));
      expect(r.ground).toBe(TOP);
      expect(r.fell).toBe(false);
      held = r.held;
    }
    expect(held).not.toBeNull();
    expect(w.floorWithCalls).toBe(0);
  });

  it('walks across the top with that one object in the search, and steps down when it leaves', () => {
    const w = world();
    let held: HeldContact | null = onDrum();
    let feet = TOP;
    const heights: Array<[number, number]> = [];
    for (let x = 0.1; x <= 2.5; x += 0.1) {
      const r = heldGround(held, x, 0, w.at(x, 0, feet));
      held = r.held;
      feet = r.ground!;
      expect(r.fell).toBe(false);
      heights.push([x, feet]);
    }
    // On the drum while the body sphere is still over it; on the ground once it is clear (radius + body radius).
    for (const [x, y] of heights) {
      // The search rests the sphere its full radius off an object, 5 mm above where a floor does.
      if (x < RADIUS) expect(Math.abs(y - TOP), `x ${x.toFixed(2)}`).toBeLessThan(0.006);
      if (x > RADIUS + 0.5) expect(y, `x ${x.toFixed(2)}`).toBe(0);
    }
    expect(held).toBeNull();
  });

  it('drops the body when the object under it is removed or moves, however small the drop', () => {
    for (const change of [null, { x: 0.5, y: 0, z: 0 }]) {
      const w = world();
      w.object = change;
      const r = heldGround(onDrum(), 0, 0, w.at(0, 0, TOP));
      expect(r).toEqual({ ground: 0, held: null, fell: true });
    }
  });

  it('does not drop it when the object goes but something else is there at the same height', () => {
    const w = world(() => TOP);
    w.object = null;
    expect(heldGround(onDrum(), 0, 0, w.at(0, 0, TOP))).toEqual({ ground: TOP, held: null, fell: false });
  });

  it('holds a wedge until the first move', () => {
    const w = world();
    const wedged = holdContact({ x: 0, y: 3, z: 0 }, { kind: 'wedged' }, null);
    const still = heldGround(wedged, 0, 0, w.at(0, 0, 3));
    expect(still).toEqual({ ground: 3, held: wedged, fell: false });
    const moved = heldGround(still.held, 0.01, 0, w.at(0.01, 0, 3));
    expect(moved).toEqual({ ground: 0, held: null, fell: false });
  });

  it('holds a world support the search does not find, and hands over once the search agrees', () => {
    const w = world();
    const ledge = holdContact({ x: 0, y: 2, z: 0 }, { kind: 'world' }, null);
    expect(heldGround(ledge, 0, 0, w.at(0, 0, 2)).held).toBe(ledge);
    const seen = world(() => 2.004);
    expect(heldGround(ledge, 0, 0, seen.at(0, 0, 2))).toEqual({ ground: 2.004, held: null, fell: false });
  });

  it('with nothing held passes the search through untouched along a walked path', () => {
    const w = world((x, z) => (x > 3 ? null : 0.1 * x + Math.sin(z)));
    for (let i = 0; i < 200; i++) {
      const x = -2 + i * 0.03, z = i * 0.017;
      const src = w.at(x, z, 0);
      expect(heldGround(null, x, z, src)).toEqual({ ground: src.floor(), held: null, fell: false });
    }
    expect(w.floorWithCalls).toBe(0);
  });
});
