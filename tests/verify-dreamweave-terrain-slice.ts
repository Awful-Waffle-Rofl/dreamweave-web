/**
 * DreamWeave perf (release-frame split, candidate 3): the ArrivalRing's hold on deferred terrain visuals.
 *
 * C3-tr: the three.js TerrainRenderer that deferred its mesh builds is gone (acgl2 plans and meshes its own terrain), so nothing in the game provides
 * a deferred-terrain dependency to the ring any more; the ring's handling of one is still pinned here with a fake, until the ring's terrain-slice
 * code is deleted with its perf-measure readings (follow-up). The TerrainRenderer golden states and the `?terrainslice=` switch tests went with their subject.
 *
 * ArrivalRing: the hold waits for the terrain, the deadline flush finishes it, a no-hold arrival finishes it at once, a throwing finish
 * still ends the hold; terrainUpdateOptions.
 */
import { describe, it, expect, vi } from 'vitest';
import {
  ArrivalRing, ARRIVAL_DEADLINE_MS, TERRAIN_SLICE_BUDGET_MS, type ArrivalRingStreamer,
} from '../packages/renderer/src/dreamweave/world/ArrivalRing.js';

const at = (bx: number) => bx * 192 + 96;

/** A streamer whose every block is shown at once (the ring's objects never hold here). */
function shownStreamer(): ArrivalRingStreamer {
  return {
    objectRadius: 1, prefetchRadius: 2,
    loadAround: () => {}, streamAround: () => {}, loadNow: () => {},
    isBlockShown: () => true,
  };
}
/** A fake ArrivalTerrain with `n` steps left. */
function fakeTerrain(n: number, opts: { throwOnFinish?: boolean } = {}) {
  const t = {
    left: n, pumps: [] as number[], finishes: 0,
    pending: () => t.left > 0,
    pump: (ms: number) => { t.pumps.push(ms); t.left--; },
    finish: () => { t.finishes++; if (opts.throwOnFinish) throw new Error('finish failed'); t.left = 0; },
  };
  return t;
}
const B = 100;

describe('(e) ArrivalRing and the deferred terrain', () => {
  it('the hold waits for the terrain even with every ring block shown; the per-frame pump drives it', () => {
    const terrain = fakeTerrain(3);
    const ring = new ArrivalRing(shownStreamer(), () => true, { terrainSlice: () => true, terrain });
    ring.arrive(B, B, at(B), at(B), 0);
    expect(ring.debugReadings).toMatchObject({ terrainDeferred: true, terrainSlices: 0, pendingCount: 0 });
    for (let i = 0; i < 3; i++) {
      expect(ring.holdTunnel(10 + i)).toBe(true);
      ring.pumpTerrain();
    }
    expect(terrain.pumps).toEqual([TERRAIN_SLICE_BUDGET_MS, TERRAIN_SLICE_BUDGET_MS, TERRAIN_SLICE_BUDGET_MS]);
    expect(ring.holdTunnel(20)).toBe(false);
    expect(ring.debugReadings).toMatchObject({ terrainSlices: 3, terrainFlushFired: false, holdMs: 20 });
    ring.pumpTerrain(); // nothing pending: a no-op
    expect(terrain.pumps).toHaveLength(3);
  });

  it('the deadline flush finishes the terrain and ends the hold', () => {
    const terrain = fakeTerrain(100);
    const ring = new ArrivalRing(shownStreamer(), () => true, { terrainSlice: () => true, terrain });
    ring.arrive(B, B, at(B), at(B), 0);
    ring.continueBegan(0);
    expect(ring.holdTunnel(ARRIVAL_DEADLINE_MS - 1)).toBe(true);
    expect(ring.holdTunnel(ARRIVAL_DEADLINE_MS)).toBe(false);
    expect(terrain.finishes).toBe(1);
    expect(terrain.left).toBe(0);
    expect(ring.debugReadings).toMatchObject({ flushFired: true, terrainFlushFired: true });
  });

  it('a throwing finish still ends the hold (and does not throw out of holdTunnel)', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      const terrain = fakeTerrain(100, { throwOnFinish: true });
      const ring = new ArrivalRing(shownStreamer(), () => true, { terrainSlice: () => true, terrain });
      ring.arrive(B, B, at(B), at(B), 0);
      ring.continueBegan(0);
      let hold: boolean | undefined;
      expect(() => { hold = ring.holdTunnel(ARRIVAL_DEADLINE_MS); }).not.toThrow();
      expect(hold).toBe(false);
      expect(ring.holdTunnel(ARRIVAL_DEADLINE_MS + 1)).toBe(false);
      expect(warn).toHaveBeenCalled();
    } finally {
      warn.mockRestore();
    }
  });

  it('an arrival without a hold (whole ring, sealed) finishes the terrain at once', () => {
    for (const sealed of [false, true]) {
      const terrain = fakeTerrain(5);
      const ring = new ArrivalRing(shownStreamer(), () => true, { terrainSlice: () => true, terrain });
      if (sealed) ring.arrive(B, B, at(B), at(B), 0, true);
      else ring.arrive(0xf7, 0x85, at(0xf7), at(0x85), 0); // 0xF784 (GROUND_INTERIOR_BLOCKS) in the ring
      expect(terrain.finishes).toBe(1);
      expect(ring.debugReadings.terrainDeferred).toBe(false);
      expect(ring.holdTunnel(1)).toBe(false);
    }
  });

  it('terrainUpdateOptions: deferVisuals only with the ring, the switch and a terrain dependency', () => {
    const terrain = fakeTerrain(0);
    expect(new ArrivalRing(shownStreamer(), () => true, { terrainSlice: () => true, terrain }).terrainUpdateOptions()).toEqual({ deferVisuals: true });
    expect(new ArrivalRing(shownStreamer(), () => false, { terrainSlice: () => true, terrain }).terrainUpdateOptions()).toBeUndefined();
    expect(new ArrivalRing(shownStreamer(), () => true, { terrainSlice: () => false, terrain }).terrainUpdateOptions()).toBeUndefined();
    expect(new ArrivalRing(shownStreamer(), () => true, { terrainSlice: () => true }).terrainUpdateOptions()).toBeUndefined();
    expect(new ArrivalRing(shownStreamer(), () => true).terrainUpdateOptions()).toBeUndefined();
  });
});
