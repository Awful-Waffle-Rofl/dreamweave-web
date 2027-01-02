/**
 * Launches from spots found by walking the game's ground path (tests/_harness/airborneCensus.ts), over two landblocks.
 * Needs the game files.
 *
 * Held to nothing: no launch goes through a face or under the terrain. Some launches are refused or stopped by
 * retail's own rules (a run into a corner, a body the ground path leaves overlapping a face), so those are only
 * bounded, for the standing jump.
 */
import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { gunzipSync } from 'node:zlib';
import { describe, expect, it } from 'vitest';
import { findSpots, KINDS, launch, type Failure } from './_harness/airborneCensus.js';
import { replayWorld } from './_harness/airborneReplay.js';
import { DAT_PATHS } from './_harness/dat.js';

const fixture = JSON.parse(gunzipSync(readFileSync(resolve(__dirname, 'fixtures/airborne/retail-jumps.json.gz'))).toString()) as {
  jumps: { cell: string; start: number[] }[];
};
/** A town with buildings, and a dungeon. */
const BLOCKS = [0xa9b4, 0x8602];
const PER_KIND = 4;

describe.skipIf(!existsSync(DAT_PATHS.portal) || !existsSync(DAT_PATHS.cell))('airborne sweep launched from walked spots', () => {
  it('sends no standing or running jump through a face or under the ground', async () => {
    const failures: Failure[] = [];
    const kinds = new Set<string>();
    let spots = 0;
    for (const block of BLOCKS) {
      const jumps = fixture.jumps.filter((j) => (Number(j.cell) >>> 16) === block);
      const w = await replayWorld(jumps[0].cell);
      const seeds = jumps.map((j) => ({ x: j.start[0], y: j.start[1], z: j.start[2] - w.restFloat }))
        .map((s) => ({ ...s, z: w.nav.kit.floor(w.bx + s.x, w.by + s.y, s.z + 0.5) ?? s.z }));
      for (const spot of findSpots(w, seeds, PER_KIND, 300)) {
        spots++;
        kinds.add(spot.kind);
        for (const hz of [30, 144]) for (const up of [4.5, 9]) failures.push(...launch(w, spot, hz, up));
      }
    }
    expect(spots).toBeGreaterThanOrEqual(30);
    expect([...kinds].sort()).toEqual([...KINDS].sort());
    expect(failures.filter((f) => /^(through|under)/.test(f.what))).toEqual([]);
    const standing = failures.filter((f) => f.jump === 'standing').length;
    expect(standing / (spots * 4)).toBeLessThan(0.2);
  }, 120_000);
});
