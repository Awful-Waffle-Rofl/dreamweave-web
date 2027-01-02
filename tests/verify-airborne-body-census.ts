/**
 * Jumps from spots found by walking the game's ground path, against retail's physics from the same starts with the same
 * carried state (tests/fixtures/airborne/retail-launches.json.gz, built by tools/gen-airborne-census.ts). Needs the
 * game files.
 *
 * Retail stops some take-offs too (a run into a wall or a corner, a run up a steep ramp, a head or side touching as the
 * body rises). The function may stop only those, and the named ones below.
 */
import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { gunzipSync } from 'node:zlib';
import { describe, expect, it } from 'vitest';
import { fly, type Spot } from './_harness/airborneCensus.js';
import { replayWorld } from './_harness/airborneReplay.js';
import { DAT_PATHS } from './_harness/dat.js';

interface Launch {
  name: string; block: number; kind: Spot['kind'];
  spot: [number, number, number]; slide: [number, number] | null; v: [number, number, number];
  /** The floor's normal, AC axes. */
  floor: [number, number, number];
  stopped: boolean;
}

const { launches } = JSON.parse(gunzipSync(readFileSync(resolve(__dirname, 'fixtures/airborne/retail-launches.json.gz'))).toString()) as {
  launches: Launch[];
};

/**
 * Launches this stops and retail's run does not: 4 of 1512. In three, retail's placement rests the body 8 to 19 cm from
 * where the take-off does; in c1d2-39-s-9 (a wall on a ramp) the cause is not traced.
 */
const OURS_ONLY: string[] = ['c1d2-39-s-9', 'c5b47-37-s-9', 'cc6a9-39-r-4.5', 'cc6a9-39-r-9'];

describe.skipIf(!existsSync(DAT_PATHS.portal) || !existsSync(DAT_PATHS.cell))('airborne sweep launched from walked spots', () => {
  const stopped: string[] = [];
  const through: string[] = [];

  it('stops no take-off that retail does not, and sends none through a face', async () => {
    for (const l of launches) {
      const w = await replayWorld(`0x${((l.block + 0x100) >>> 0).toString(16).padStart(8, '0')}`);
      const spot: Spot = {
        kind: l.kind, x: l.spot[0], y: l.spot[1], z: l.spot[2], dx: 0, dy: 0,
        slide: l.slide ? { x: l.slide[0], y: l.slide[1] } : null,
      };
      const at30 = fly(w, spot, l.v, l.floor, 30);
      if (at30.stopped && !l.stopped) stopped.push(l.name);
      if (at30.through || fly(w, spot, l.v, l.floor, 144).through) through.push(l.name);
    }
    expect(through).toEqual([]);
    expect(stopped.sort()).toEqual([...OURS_ONLY].sort());
  }, 180_000);

  it('the fixture has every kind of spot, and jumps retail stops and lets go', () => {
    expect(new Set(launches.map((l) => l.kind)).size).toBe(6);
    expect(launches.length).toBeGreaterThan(1200);
    expect(launches.filter((l) => l.stopped).length).toBeGreaterThan(50);
    expect(launches.filter((l) => !l.stopped).length).toBeGreaterThan(900);
  });
});
