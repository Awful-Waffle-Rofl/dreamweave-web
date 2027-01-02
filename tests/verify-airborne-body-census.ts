/**
 * Jumps from spots found by walking the game's ground path, against retail's physics from the same starts with the same
 * carried state (tests/fixtures/airborne/retail-launches.json.gz, built by tools/gen-airborne-census.ts). Needs the
 * game files.
 *
 * Retail stops some take-offs too (a run into a wall or a corner, a run up a steep ramp, a head or side touching as the
 * body rises). The function may stop only those, and may lose a jump retail makes from a wall, ledge or doorway only
 * where named below.
 */
import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { gunzipSync } from 'node:zlib';
import { describe, expect, it } from 'vitest';
import { fly, rise, type Spot } from './_harness/airborneCensus.js';
import { replayWorld } from './_harness/airborneReplay.js';
import { DAT_PATHS } from './_harness/dat.js';

interface Launch {
  name: string; block: number; kind: Spot['kind'];
  spot: [number, number, number]; slide: [number, number] | null; v: [number, number, number];
  /** The floor's normal, AC axes. */
  floor: [number, number, number];
}

const { launches, walkIns } = JSON.parse(gunzipSync(readFileSync(resolve(__dirname, 'fixtures/airborne/retail-launches.json.gz'))).toString()) as {
  launches: (Launch & { stopped: boolean })[];
  walkIns: (Launch & { rises: boolean })[];
};

const worldOf = (l: Launch): ReturnType<typeof replayWorld> => replayWorld(`0x${((l.block + 0x100) >>> 0).toString(16).padStart(8, '0')}`);
const spotOf = (l: Launch): Spot => ({
  kind: l.kind, x: l.spot[0], y: l.spot[1], z: l.spot[2], dx: 0, dy: 0,
  slide: l.slide ? { x: l.slide[0], y: l.slide[1] } : null,
});

/**
 * Launches this stops and retail's run does not: 4 of 564. In all four retail's placement moved the body before the
 * jump (ca9b4-19 by 0.8 m, onto a lower tread; ours flies two steps from the higher one and meets a face).
 */
const OURS_ONLY: string[] = ['c1d2-30-r-4.5', 'c1d2-39-r-4.5', 'c286-42-r-9', 'ca9b4-19-r-4.5'];
/** Walk-in jumps retail makes (0.5 m) and this does not: 14 of 288, at six spots. Causes not traced. */
const LOST: string[] = [
  'c1d2-19-walk-s-4.5', 'c1d2-19-walk-s-9', 'c1d2-19-walk-r-4.5', 'c1d2-19-walk-r-9', 'c1d2-39-walk-r-4.5',
  'c286-27-walk-r-4.5', 'c286-27-walk-r-9', 'ca9b4-31-walk-s-4.5', 'ca9b4-31-walk-s-9',
  'ca9b4-41-walk-s-4.5', 'ca9b4-41-walk-s-9', 'ca9b4-41-walk-r-4.5', 'ca9b4-47-walk-r-4.5', 'ca9b4-47-walk-r-9',
];

describe.skipIf(!existsSync(DAT_PATHS.portal) || !existsSync(DAT_PATHS.cell))('airborne sweep launched from walked spots', () => {
  it('stops no take-off that retail does not, and sends none through a face', async () => {
    const stopped: string[] = [];
    const through: string[] = [];
    for (const l of launches) {
      const w = await worldOf(l);
      const at30 = fly(w, spotOf(l), l.v, l.floor, 30);
      if (at30.stopped && !l.stopped) stopped.push(l.name);
      if (at30.through || fly(w, spotOf(l), l.v, l.floor, 144).through) through.push(l.name);
    }
    expect(through).toEqual([]);
    expect(stopped.sort()).toEqual([...OURS_ONLY].sort());
  }, 180_000);

  // Breaks without pressedWall: runs into a wall the ground path stopped short of no longer rise.
  it('loses no jump retail makes after walking into a wall, ledge or doorway', async () => {
    const lost: string[] = [];
    for (const l of walkIns) {
      const top = rise(await worldOf(l), spotOf(l), l.v, l.floor);
      if (l.rises && top < 0.5) lost.push(l.name);
    }
    expect(lost.sort()).toEqual([...LOST].sort());
  }, 180_000);

  it('the fixture has every kind of spot, and jumps retail stops and lets go', () => {
    expect(new Set(launches.map((l) => l.kind)).size).toBe(6);
    expect(new Set(walkIns.map((l) => l.kind)).size).toBe(3);
    expect(launches.length).toBeGreaterThan(500);
    expect(launches.filter((l) => l.stopped).length).toBeGreaterThan(80);
    expect(launches.filter((l) => !l.stopped).length).toBeGreaterThan(350);
    expect(walkIns.filter((l) => l.rises).length).toBeGreaterThan(180);
  });
});
