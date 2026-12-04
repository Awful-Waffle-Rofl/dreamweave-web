/**
 * Square radar wiring (Task 6): the dungeon lifecycle, the weapon-ring state, the feed range and the radar
 * cost bucket. main.ts's frame loop is the consumer; these pin the units it is built from.
 */
import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { EquipMask, getMaxMissileRange, appraisedMissileVelocity } from '@ac/shared';
import type { EquippedItem } from '@ac/shared';
import {
  RadarDungeonTracker, RadarDungeonInput, DungeonLayerBuilder, createSliceScheduler, FLAGS_RETRY_MS, FORCED_SLICE_MS, FALLBACK_SLICE_DELAY_MS, IDLE_TIMEOUT_MS, BUSY_TIMEOUT_MS,
} from '../packages/renderer/src/ui/radar/radarDungeonTracker.js';
import { RadarWeaponState, radarFeedRange, FEED_CORNER_SLACK, RING_RECHECK_MS, MAX_PROFILES } from '../packages/renderer/src/ui/radar/radarWeaponState.js';
import { feedRangeFor, projectBlip, RADAR_ZOOM_DEFAULT, RADAR_ZOOM_MAX, RADAR_ZOOM_MIN } from '../packages/renderer/src/ui/radar/RadarView.js';
import { RING_DEFAULT_METERS } from '../packages/renderer/src/ui/radar/weaponRing.js';
import { radarRangeFor, RadarDotFeed, BLIP_RANGE_INSET, type RadarFeedContext, type RadarFeedObject } from '../packages/renderer/src/ui/RadarBlips.js';
import type { DungeonRadarLayer } from '../packages/renderer/src/ui/radar/DungeonRadarLayer.js';
import type { DungeonMap } from '../packages/renderer/src/ui/maps/dungeonMapModel.js';
import { FRAME_PHASES, PHASE } from '../packages/renderer/src/telemetry/MainThreadCost.js';
import { FRAME_PHASES as BRIDGE_PHASES } from '../services/ws-tcp-bridge/src/clientWorld';

const REPO = resolve(__dirname, '..');
const layerFor = (lb: number) => ({ landblock: lb }) as unknown as DungeonRadarLayer;
const DUNGEON_A = 0x01f60105;
const DUNGEON_B = 0x02a30110;
const OUTDOORS = 0xa9b40021;
const HUT = 0xa9b40105; // interior cell of a surface building
const SEEN_OUTSIDE = 0x01;

describe('RadarDungeonTracker', () => {
  function make() {
    const built: number[] = [];
    let released = 0;
    const t = new RadarDungeonTracker((lb) => { built.push(lb); return layerFor(lb); }, () => { released++; });
    return { t, built, released: () => released };
  }

  it('leaving the dungeon (or switching landblock) disposes the dropped layer\'s bitmap', () => {
    const disposed: number[] = [];
    const t = new RadarDungeonTracker((lb) => ({ landblock: lb, dispose: () => { disposed.push(lb); } }) as unknown as DungeonRadarLayer);
    t.update(DUNGEON_A, 0);
    expect(disposed).toEqual([]);
    t.update(DUNGEON_B, 0); // another landblock: the first layer goes
    expect(disposed).toEqual([0x01f60000]);
    t.update(OUTDOORS, null); // outdoors: the second goes
    expect(disposed).toEqual([0x01f60000, 0x02a30000]);
    t.update(DUNGEON_A, 0);
    t.reset(); // a session's end
    expect(disposed).toEqual([0x01f60000, 0x02a30000, 0x01f60000]);
    t.reset();
    expect(disposed).toHaveLength(3);
  });

  it('outdoors: null, and the builder is never called', () => {
    const { t, built } = make();
    for (let i = 0; i < 5; i++) expect(t.update(OUTDOORS, null)).toBeNull();
    expect(built).toEqual([]);
  });

  it('a dungeon cell builds once per landblock entry over many updates', () => {
    const { t, built } = make();
    const first = t.update(DUNGEON_A, 0);
    expect(first?.landblock).toBe(0x01f60000);
    for (let i = 0; i < 50; i++) expect(t.update(0x01f60100 + (i % 7), 0)).toBe(first);
    expect(built).toEqual([0x01f60000]);
  });

  it('a building interior (sees the outside) is not a dungeon: null, builder untouched', () => {
    const { t, built } = make();
    expect(t.update(HUT, SEEN_OUTSIDE)).toBeNull();
    expect(built).toEqual([]);
  });

  it('walking from a dungeon into a building interior drops the layer', () => {
    const { t, released } = make();
    expect(t.update(DUNGEON_A, 0)).not.toBeNull();
    expect(t.update(HUT, SEEN_OUTSIDE)).toBeNull();
    expect(released()).toBe(1);
  });

  it('a different dungeon landblock never returns the old layer, and builds the new one once', () => {
    const { t, built, released } = make();
    const a = t.update(DUNGEON_A, 0);
    const b = t.update(DUNGEON_B, 0);
    expect(b).not.toBe(a);
    expect(b?.landblock).toBe(0x02a30000);
    for (let i = 0; i < 10; i++) expect(t.update(DUNGEON_B, 0)).toBe(b);
    expect(built).toEqual([0x01f60000, 0x02a30000]);
    expect(released()).toBe(1);
  });

  it('going back to A rebuilds it (no stale cache from B)', () => {
    const { t, built } = make();
    const a1 = t.update(DUNGEON_A, 0);
    t.update(DUNGEON_B, 0);
    const a2 = t.update(DUNGEON_A, 0);
    expect(a2).not.toBe(a1);
    expect(built).toEqual([0x01f60000, 0x02a30000, 0x01f60000]);
  });

  it('leaving to the outdoors and returning rebuilds too', () => {
    const { t, built } = make();
    t.update(DUNGEON_A, 0);
    t.update(OUTDOORS, null);
    t.update(DUNGEON_A, 0);
    expect(built).toEqual([0x01f60000, 0x01f60000]);
  });

  it('a builder with nothing yet (null) is asked again on the next update, until it has one', () => {
    let calls = 0;
    const t = new RadarDungeonTracker((lb) => (++calls < 3 ? null : layerFor(lb)));
    expect(t.update(DUNGEON_A, 0)).toBeNull();
    expect(t.update(DUNGEON_A, 0)).toBeNull();
    expect(t.update(DUNGEON_A, 0)?.landblock).toBe(0x01f60000);
    t.update(DUNGEON_A, 0);
    expect(calls).toBe(3);
  });

  it('a cell whose flags are not known yet counts as a dungeon (isDungeonCell)', () => {
    const { t, built } = make();
    expect(t.update(DUNGEON_A, null)).not.toBeNull();
    expect(built).toHaveLength(1);
  });
});

describe('DungeonLayerBuilder', () => {
  const map = (lb: number) => ({ landblock: lb }) as unknown as DungeonMap;
  type Run = (timeRemaining: () => number) => void;
  /** A map builder that is pending for `mapSteps - 1` steps, then done; a layer that bakes over `bakeSteps` steps. */
  function make(opts: { ensure?: (lb: number) => Promise<unknown> | undefined; mapSteps?: number; bakeSteps?: number; emptyMap?: boolean } = {}) {
    const queue: Run[] = [];
    const log: string[] = [];
    const mapSteps = opts.mapSteps ?? 1;
    const bakeSteps = opts.bakeSteps ?? 1;
    const b = new DungeonLayerBuilder({
      ensure: opts.ensure,
      createMapBuilder: (lb) => {
        let n = 0;
        return { step: () => { log.push(`map ${lb.toString(16)}`); return ++n < mapSteps ? 'pending' : opts.emptyMap ? null : map(lb); } };
      },
      makeLayer: (m) => {
        let n = 0;
        return { landblock: m.landblock, bakeStep: () => { log.push(`bake ${m.landblock.toString(16)}`); return ++n >= bakeSteps; } } as unknown as DungeonRadarLayer;
      },
      schedule: (run) => { queue.push(run); },
    });
    const tr = () => 10;
    return { b, queue, log, tr, runOne: () => queue.shift()!(tr), flush: () => { while (queue.length) queue.shift()!(tr); } };
  }
  const tick = () => new Promise((r) => setTimeout(r, 0));

  it('the first request returns null and builds in scheduled slices, not in the frame', () => {
    const { b, queue, log, flush } = make({ mapSteps: 3, bakeSteps: 2 });
    expect(b.request(0x01f60000)).toBeNull();
    expect(log).toEqual([]);
    expect(queue).toHaveLength(1);
    flush();
    expect(log).toEqual(['map 1f60000', 'map 1f60000', 'map 1f60000', 'bake 1f60000', 'bake 1f60000']);
    expect(b.request(0x01f60000)?.landblock).toBe(0x01f60000);
  });

  it('each slice is its own scheduled task: one map or bake step per slice when the budget is spent', () => {
    const { b, queue, runOne } = make({ mapSteps: 4, bakeSteps: 3 });
    b.request(0x01f60000);
    let slices = 0;
    while (queue.length) { runOne(); slices++; }
    expect(slices).toBe(4 + 3 - 1); // the slice that finishes the map also starts the bake
  });

  it('the layer is not returned until its bake is complete', () => {
    const { b, runOne, queue } = make({ bakeSteps: 3 });
    b.request(0x01f60000);
    runOne();
    expect(b.request(0x01f60000)).toBeNull(); // map done, bake step 1 of 3
    runOne();
    expect(b.request(0x01f60000)).toBeNull();
    runOne();
    expect(queue).toHaveLength(0);
    expect(b.request(0x01f60000)?.landblock).toBe(0x01f60000);
  });

  it('repeated requests for the same landblock never start a second build', () => {
    const { b, queue } = make();
    for (let i = 0; i < 20; i++) b.request(0x01f60000);
    expect(queue).toHaveLength(1);
  });

  it('waits for the landblock to be made resident before it builds', async () => {
    let resolveEnsure!: () => void;
    const ensured: number[] = [];
    const { b, queue, log } = make({ ensure: (lb) => { ensured.push(lb); return new Promise<void>((r) => { resolveEnsure = r; }); } });
    b.request(0x01f60000);
    await tick();
    expect(queue).toHaveLength(0);
    resolveEnsure();
    await tick();
    expect(queue).toHaveLength(1);
    queue.shift()!(() => 10);
    expect(log).toEqual(['map 1f60000', 'bake 1f60000']);
    expect(ensured).toEqual([0x01f60000]);
  });

  it('a failed load still builds from what is resident', async () => {
    const { b, queue } = make({ ensure: () => Promise.reject(new Error('net')) });
    b.request(0x01f60000);
    await tick();
    expect(queue).toHaveLength(1);
  });

  it('a build abandoned on landblock change stops at its next slice and is never returned', () => {
    const { b, queue, log, runOne } = make({ mapSteps: 3 });
    b.request(0x01f60000);
    runOne(); // A: map step 1 of 3, pending
    b.request(0x02a30000); // the player moved to B
    const stale = queue.length;
    expect(stale).toBe(2); // A's next slice and B's first
    log.length = 0;
    while (queue.length) runOne();
    expect(log.some((l) => l === 'map 1f60000' || l === 'bake 1f60000')).toBe(false); // A did no more work
    expect(b.request(0x02a30000)?.landblock).toBe(0x02a30000);
  });

  it('an abandoned build in its bake phase is never returned either', () => {
    const { b, queue, runOne, log } = make({ bakeSteps: 5 });
    b.request(0x01f60000);
    runOne(); // map done, bake 1 of 5
    b.release();
    log.length = 0;
    while (queue.length) runOne();
    expect(log).toEqual([]);
    expect(b.request(0x01f60000)).toBeNull(); // a fresh request starts over
  });

  it('release cancels a build in flight and forgets the layer', () => {
    const { b, flush, log } = make();
    b.request(0x01f60000);
    b.release();
    flush();
    expect(log).toEqual([]);
    b.request(0x01f60000);
    flush();
    expect(b.request(0x01f60000)).not.toBeNull();
  });

  it('release frees the finished layer\'s map bitmap (dispose), once, and a build still in flight has none to free', () => {
    const disposed: number[] = [];
    const b = new DungeonLayerBuilder({
      createMapBuilder: (lb) => ({ step: () => ({ landblock: lb }) as unknown as DungeonMap }),
      makeLayer: (m) => ({ landblock: m.landblock, bakeStep: () => true, dispose: () => { disposed.push(m.landblock); } }) as unknown as DungeonRadarLayer,
      schedule: (run) => { run(() => 10); },
    });
    b.request(0x01f60000);
    expect(b.request(0x01f60000)).not.toBeNull();
    expect(disposed).toEqual([]);
    b.release();
    expect(disposed).toEqual([0x01f60000]);
    b.release(); // nothing left to free
    expect(disposed).toEqual([0x01f60000]);
  });

  it('a map with no cells (null) leaves the radar without one and is not rebuilt every frame', () => {
    const { b, flush, log } = make({ emptyMap: true });
    b.request(0x01f60000);
    flush();
    for (let i = 0; i < 10; i++) expect(b.request(0x01f60000)).toBeNull();
    expect(log).toEqual(['map 1f60000']);
  });

  it('a throwing builder does not escape into the frame', () => {
    const queue: Run[] = [];
    const b = new DungeonLayerBuilder({
      createMapBuilder: () => ({ step: () => { throw new Error('bad cell'); } }),
      makeLayer: () => { throw new Error('unused'); },
      schedule: (r) => queue.push(r),
    });
    b.request(0x01f60000);
    expect(() => queue.shift()!(() => 10)).not.toThrow();
    expect(b.request(0x01f60000)).toBeNull();
  });

  it('works end to end behind the tracker: A -> B -> A builds three times, each only once', () => {
    const { b, flush, log } = make({ mapSteps: 2, bakeSteps: 2 });
    const t = new RadarDungeonTracker((lb) => b.request(lb), () => b.release());
    expect(t.update(DUNGEON_A, 0)).toBeNull();
    flush();
    expect(t.update(DUNGEON_A, 0)?.landblock).toBe(0x01f60000);
    expect(t.update(DUNGEON_B, 0)).toBeNull();
    flush();
    expect(t.update(DUNGEON_B, 0)?.landblock).toBe(0x02a30000);
    expect(t.update(DUNGEON_A, 0)).toBeNull(); // not B's layer, and A is rebuilt
    flush();
    expect(t.update(DUNGEON_A, 0)?.landblock).toBe(0x01f60000);
    expect(log.filter((l) => l.startsWith('bake')).length).toBe(6);
  });

  it('leaving the dungeon mid-build (tracker release) abandons the build', () => {
    const { b, queue, runOne, log } = make({ mapSteps: 3 });
    const t = new RadarDungeonTracker((lb) => b.request(lb), () => b.release());
    t.update(DUNGEON_A, 0);
    runOne();
    t.update(OUTDOORS, null);
    log.length = 0;
    while (queue.length) runOne();
    expect(log).toEqual([]);
    expect(t.update(DUNGEON_A, 0)).toBeNull();
  });
});

describe('feed range', () => {
  it('the square radar feeds feedRangeFor(viewRadius) indoors and outdoors (no 25 m switch)', () => {
    for (const r of [RADAR_ZOOM_MIN, RADAR_ZOOM_DEFAULT, 123, RADAR_ZOOM_MAX]) {
      for (const indoors of [true, false]) {
        expect(radarFeedRange(r, radarRangeFor(indoors))).toBe(feedRangeFor(r) + BLIP_RANGE_INSET + FEED_CORNER_SLACK);
      }
    }
    expect(radarFeedRange(75, radarRangeFor(true))).toBeCloseTo(75 * Math.SQRT2 + 1, 5);
  });
  it('the real RadarDotFeed passes a dot in the very corner of the square at every zoom (the feed filters on range - 1)', () => {
    const feed = new RadarDotFeed<RadarFeedObject>();
    for (const r of [RADAR_ZOOM_MIN, 10, RADAR_ZOOM_DEFAULT, 75, 200, RADAR_ZOOM_MAX]) {
      const ctx: RadarFeedContext<RadarFeedObject> = {
        playerWorldX: 0, playerWorldZ: 0, playerFeetY: 0, range: radarFeedRange(r, radarRangeFor(false)),
        fellows: null, fellowshipLeaderGuid: 0, playerMonarchGuid: undefined, playerPKStatus: undefined, eligible: () => true,
      };
      // worldZ = -dz: dx east, dz south. (r, -r) is the north-east corner; (0.99r, 0.99r) is near the south-east one.
      const objs: RadarFeedObject[] = [
        { guid: 1, worldX: r, worldY: 0, worldZ: r, radarColor: 2, name: 'corner' },
        { guid: 2, worldX: 0.99 * r, worldY: 0, worldZ: -0.99 * r, radarColor: 2, name: 'near corner' },
        { guid: 3, worldX: -r, worldY: 0, worldZ: -r, radarColor: 2, name: 'sw corner' },
      ];
      const dots = feed.build(objs, ctx);
      expect(dots.map((d) => d.guid), `r=${r}`).toEqual([1, 2, 3]);
      for (const d of dots) {
        const at = projectBlip(d.dx, d.dz, 0, r, 90);
        expect(at, `r=${r} guid ${d.guid}`).not.toBeNull();
      }
      // Control: a dot beyond the corner is outside both the feed and the square.
      const far = feed.build([{ guid: 4, worldX: r * 1.5, worldY: 0, worldZ: r * 1.5, radarColor: 2, name: 'far' }], ctx);
      expect(far).toHaveLength(0);
    }
  });
  it('the disc radars (no square radar) keep today\'s 25 / 75 range', () => {
    expect(radarFeedRange(null, radarRangeFor(true))).toBe(25);
    expect(radarFeedRange(null, radarRangeFor(false))).toBe(75);
  });
  it('speech and tell range stay the retail rule', () => {
    expect(radarRangeFor(true)).toBe(25);
    expect(radarRangeFor(false)).toBe(75);
  });
});

describe('RadarWeaponState', () => {
  const item = (id: number, slot: EquipMask) => ({ id, weenieClassId: id, name: `i${id}`, slot } as unknown as EquippedItem);
  const bow = item(100, EquipMask.MissileWeapon);
  const sword = item(200, EquipMask.MeleeWeapon);

  it('asks for a missing profile once, quietly, then uses it', () => {
    const w = new RadarWeaponState();
    const asked: number[] = [];
    expect(w.ringMeters(0, () => [bow], (g) => asked.push(g))).toBe(RING_DEFAULT_METERS);
    expect(asked).toEqual([100]);
    // Not asked again, however long it waits.
    for (let t = 1; t < 20; t++) w.ringMeters(t * RING_RECHECK_MS, () => [bow], (g) => asked.push(g));
    expect(asked).toEqual([100]);
    w.noteProfile(100, 24, 0);
    expect(w.ringMeters(20 * RING_RECHECK_MS, () => [bow], (g) => asked.push(g))).toBe(getMaxMissileRange(24));
    expect(asked).toEqual([100]);
  });

  it('a profile arriving updates the ring at once, inside the recheck window', () => {
    const w = new RadarWeaponState();
    w.ringMeters(1000, () => [bow], () => {});
    w.noteProfile(100, 30, 0);
    expect(w.ringMeters(1001, () => [bow], () => {})).toBe(getMaxMissileRange(30));
  });

  it('a placeholder velocity keeps the 75 m default, and a stored estimate counts', () => {
    const w = new RadarWeaponState();
    w.noteProfile(100, 1.0, 0);
    expect(w.ringMeters(0, () => [bow], () => {})).toBe(75);
    w.noteProfile(100, 1.0, 1);
    expect(w.ringMeters(1, () => [bow], () => {})).toBe(getMaxMissileRange(1.0));
  });

  it('a melee weapon or no weapon never asks and keeps 75', () => {
    const w = new RadarWeaponState();
    const asked: number[] = [];
    expect(w.ringMeters(0, () => [sword], (g) => asked.push(g))).toBe(75);
    expect(w.ringMeters(10_000, () => [], (g) => asked.push(g))).toBe(75);
    expect(asked).toEqual([]);
  });

  it('reads the equipment at most every RING_RECHECK_MS (no per-frame work)', () => {
    const w = new RadarWeaponState();
    let reads = 0;
    const eq = () => { reads++; return [bow]; };
    for (let t = 0; t < RING_RECHECK_MS; t += 16) w.ringMeters(t, eq, () => {});
    expect(reads).toBe(1);
    w.ringMeters(RING_RECHECK_MS, eq, () => {});
    expect(reads).toBe(2);
  });

  it('swapping to a new bow asks for that one', () => {
    const w = new RadarWeaponState();
    const asked: number[] = [];
    w.ringMeters(0, () => [bow], (g) => asked.push(g));
    w.ringMeters(RING_RECHECK_MS, () => [item(101, EquipMask.MissileWeapon)], (g) => asked.push(g));
    expect(asked).toEqual([100, 101]);
  });

  it('reset (a new character session) forgets profiles and requests, so a relog appraises again', () => {
    const w = new RadarWeaponState();
    const asked: number[] = [];
    w.ringMeters(0, () => [bow], (g) => asked.push(g));
    w.noteProfile(100, 24, 0);
    w.reset();
    expect(w.profiles.size).toBe(0);
    expect(w.requested.size).toBe(0);
    expect(w.ringMeters(1, () => [bow], (g) => asked.push(g))).toBe(75);
    expect(asked).toEqual([100, 100]);
  });
});

describe('radar cost bucket', () => {
  it("'radar' sits immediately before 'hud' in FRAME_PHASES", () => {
    const i = FRAME_PHASES.indexOf('radar');
    expect(i).toBeGreaterThan(0);
    expect(FRAME_PHASES[i + 1]).toBe('hud');
    expect(PHASE.radar).toBe(i);
  });
  it('the bridge whitelist knows the phase (a missing name would be dropped from every first_minute report)', () => {
    expect([...BRIDGE_PHASES]).toEqual([...FRAME_PHASES]);
  });
  it('the hitch probe keeps its own copy in step', () => {
    const src = readFileSync(resolve(REPO, 'tools/hitch-probe.ts'), 'utf8');
    const m = /const FRAME_PHASES = \[([^\]]*)\]/.exec(src)!;
    const names = m[1]!.split(',').map((s) => s.trim().replace(/'/g, ''));
    expect(names).toEqual([...FRAME_PHASES]);
  });
});

describe('RadarWeaponState.noteIdentify', () => {
  it('stores the profile as sent, not the 20 m/s stand-in appraisedMissileVelocity would give', () => {
    const w = new RadarWeaponState();
    w.noteIdentify(0x5000_0001, { weaponTime: 20, maxVelocity: 1.0, maxVelocityEstimated: 0 });
    expect(w.profiles.get(0x5000_0001)).toEqual({ maxVelocity: 1.0, estimated: 0 });
    expect(appraisedMissileVelocity(1.0, 0)).toBe(20); // the substitution the raw cache must not carry
    w.noteIdentify(0x5000_0002, { weaponTime: 20, maxVelocity: 24, maxVelocityEstimated: 1 });
    expect(w.profiles.get(0x5000_0002)).toEqual({ maxVelocity: 24, estimated: 1 });
  });
  it('a failed appraisal (WeaponTime < 0), a missing profile, and the unsigned form of a guid', () => {
    const w = new RadarWeaponState();
    w.noteIdentify(100, { weaponTime: -1, maxVelocity: 24, maxVelocityEstimated: 0 });
    w.noteIdentify(101, null);
    w.noteIdentify(102, undefined);
    expect(w.profiles.size).toBe(0);
    w.noteIdentify(-0x7fff_ffff, { weaponTime: 1, maxVelocity: 24 }); // a signed guid is keyed unsigned, the estimate defaults to 0
    expect(w.profiles.get((-0x7fff_ffff) >>> 0)).toEqual({ maxVelocity: 24, estimated: 0 });
  });
  it('a profile for the wielded bow reaches the ring (end to end through noteIdentify)', () => {
    const w = new RadarWeaponState();
    const bow = { id: 100, slot: EquipMask.MissileWeapon } as unknown as EquippedItem;
    w.noteIdentify(100, { weaponTime: 20, maxVelocity: 24, maxVelocityEstimated: 0 });
    expect(w.ringMeters(0, () => [bow], () => { throw new Error('must not appraise'); })).toBe(getMaxMissileRange(24));
  });
});

describe('RadarDungeonInput', () => {
  function make() {
    const reads: number[] = [];
    const built: number[] = [];
    const tracker = new RadarDungeonTracker((lb) => { built.push(lb); return layerFor(lb); });
    const input = new RadarDungeonInput(tracker, (id) => { reads.push(id); return id === HUT ? SEEN_OUTSIDE : 0; });
    return { input, reads, built };
  }

  it('reads the cell flags once per cell change, never per frame', () => {
    const { input, reads } = make();
    for (let i = 0; i < 100; i++) input.update(DUNGEON_A, 100 + i, 200, 0);
    expect(reads).toEqual([DUNGEON_A]);
    input.update(DUNGEON_B, 100, 200, 0); // another landblock: its flags are read, once
    input.update(DUNGEON_B, 101, 200, 0);
    expect(reads).toEqual([DUNGEON_A, DUNGEON_B]);
  });

  it('flags are read per cell the first time: a sealed cell then a SeenOutside cell of the SAME landblock gives a layer, then null; a known cell is not read again', () => {
    const flagsOf = new Map<number, number>([[DUNGEON_A, 0], [DUNGEON_A + 1, SEEN_OUTSIDE]]);
    const reads: number[] = [];
    const built: number[] = [];
    const input = new RadarDungeonInput(
      new RadarDungeonTracker((lb) => { built.push(lb); return layerFor(lb); }),
      (id) => { reads.push(id); return flagsOf.get(id) ?? 0; },
    );
    expect(input.update(DUNGEON_A, 1, 1, 0)?.landblock).toBe(0x01f60000);
    expect(input.update(DUNGEON_A + 1, 1, 1, 0)).toBeNull();
    expect(input.update(DUNGEON_A, 1, 1, 0)).not.toBeNull(); // and back into the sealed cell
    expect(reads).toEqual([DUNGEON_A, DUNGEON_A + 1]); // the way back into the sealed cell reads nothing (its flags are known)
    // Crossing many times between two known cells never reads again, and still switches the layer on and off.
    for (let i = 0; i < 20; i++) {
      expect(input.update(DUNGEON_A + 1, 1, 1, 0)).toBeNull();
      expect(input.update(DUNGEON_A, 1, 1, 0)).not.toBeNull();
    }
    expect(reads).toEqual([DUNGEON_A, DUNGEON_A + 1]);
    // A session's end forgets them: the same cells are read again.
    input.reset();
    input.update(DUNGEON_A, 1, 1, 0);
    expect(reads).toEqual([DUNGEON_A, DUNGEON_A + 1, DUNGEON_A]);
  });

  it('a null read is never cached: the cell is read again after it was unresident, then not again once known', () => {
    let clock = 1000;
    let resident = false;
    const reads: number[] = [];
    const input = new RadarDungeonInput(
      new RadarDungeonTracker((lb) => layerFor(lb)),
      (id) => { reads.push(id); return resident ? 0 : null; },
      () => clock,
    );
    expect(input.update(DUNGEON_A, 1, 1, 0)).toBeNull();
    input.update(OUTDOORS, 1, 1, 0); // leaves the cell with its flags still unread
    resident = true; clock += FLAGS_RETRY_MS;
    expect(input.update(DUNGEON_A, 1, 1, 0)).not.toBeNull(); // back in: read again, now resident
    input.update(OUTDOORS, 1, 1, 0);
    expect(input.update(DUNGEON_A, 1, 1, 0)).not.toBeNull();
    expect(reads).toEqual([DUNGEON_A, DUNGEON_A]); // the null, the retry; the last return trip read nothing
  });

  describe('a real cell whose flags are not resident yet (null)', () => {
    function pending() {
      let clock = 1000;
      let resident = false;
      const reads: number[] = [];
      const built: number[] = [];
      const input = new RadarDungeonInput(
        new RadarDungeonTracker((lb) => { built.push(lb); return layerFor(lb); }),
        (id) => { reads.push(id); return resident ? SEEN_OUTSIDE : null; },
        () => clock,
      );
      return { input, reads, built, advance: (ms: number) => { clock += ms; }, makeResident: () => { resident = true; } };
    }

    it('gets no map and starts no build, then settles as a building once resident (nothing was ever built)', () => {
      const { input, built, advance, makeResident } = pending();
      expect(input.update(HUT, 1, 1, 0)).toBeNull();
      advance(FLAGS_RETRY_MS);
      expect(input.update(HUT, 1, 1, 0)).toBeNull();
      makeResident();
      advance(FLAGS_RETRY_MS);
      expect(input.update(HUT, 1, 1, 0)).toBeNull(); // SeenOutside: a building
      expect(built).toEqual([]);
    });

    it('is read again no sooner than FLAGS_RETRY_MS, however many frames pass (a missing cell is not asked for every frame)', () => {
      const { input, reads, advance } = pending();
      for (let i = 0; i < 100; i++) { input.update(HUT, 1, 1, 0); advance(2); } // 200 ms of frames
      expect(reads).toEqual([HUT]);
      advance(60); // 260 ms since the first read
      input.update(HUT, 1, 1, 0);
      expect(reads).toEqual([HUT, HUT]);
      for (let i = 0; i < 100; i++) { input.update(HUT, 1, 1, 0); advance(2); } // 200 ms more: still inside the second window
      expect(reads).toHaveLength(2);
      for (let i = 0; i < 100; i++) { input.update(HUT, 1, 1, 0); advance(2); } // past it
      expect(reads).toHaveLength(3);
      expect(FLAGS_RETRY_MS).toBeGreaterThanOrEqual(250);
    });

    it('once it reads (a sealed cell), the layer comes and no more reads happen', () => {
      let clock = 0;
      let resident = false;
      const reads: number[] = [];
      const input = new RadarDungeonInput(
        new RadarDungeonTracker((lb) => layerFor(lb)),
        (id) => { reads.push(id); return resident ? 0 : null; },
        () => clock,
      );
      expect(input.update(DUNGEON_A, 1, 1, 0)).toBeNull();
      resident = true;
      clock += FLAGS_RETRY_MS;
      expect(input.update(DUNGEON_A, 1, 1, 0)?.landblock).toBe(0x01f60000);
      for (let i = 0; i < 20; i++) input.update(DUNGEON_A, 1, 1, 0);
      expect(reads).toHaveLength(2);
    });

    it('a new cell is read at once, whatever the last cell\'s retry time', () => {
      const { input, reads } = pending();
      input.update(HUT, 1, 1, 0);
      input.update(HUT + 1, 1, 1, 0);
      expect(reads).toEqual([HUT, HUT + 1]);
    });

    it('a landblock-only id still counts as a dungeon with no read (the UB missing-cell rule)', () => {
      const { input, reads } = pending();
      expect(input.update(0x01f6ffff, 1, 1, 0)?.landblock).toBe(0x01f60000);
      expect(reads).toEqual([]);
    });
  });

  it('reset drops the layer and releases the builder, and the next update rebuilds', () => {
    const built: number[] = [];
    let released = 0;
    const input = new RadarDungeonInput(
      new RadarDungeonTracker((lb) => { built.push(lb); return layerFor(lb); }, () => { released++; }),
      () => 0,
    );
    const a = input.update(DUNGEON_A, 10, 10, 0);
    expect(a).not.toBeNull();
    input.reset();
    expect(released).toBe(1);
    const again = input.update(DUNGEON_A, 10, 10, 0);
    expect(again).not.toBe(a);
    expect(built).toEqual([0x01f60000, 0x01f60000]);
    input.reset(); input.reset(); // nothing tracked: no second release
    expect(released).toBe(2);
  });

  it('never reads a landblock-only id (0xXXYYFFFF) or an outdoor cell as an EnvCell, and a landblock id counts as a dungeon', () => {
    const { input, reads, built } = make();
    expect(input.update(0x01f6ffff, 10, 10, 0)?.landblock).toBe(0x01f60000);
    expect(input.update(0x01f6fffe, 10, 10, 0)?.landblock).toBe(0x01f60000);
    expect(input.update(OUTDOORS & 0xffff0000 | 0x21, 10, 10, 0)).toBeNull(); // an outdoor land cell
    expect(input.update(0, 10, 10, 0)).toBeNull();
    expect(reads).toEqual([]);
    expect(built).toEqual([0x01f60000]);
  });

  it('a building interior reads SeenOutside and gets no map', () => {
    const { input, reads, built } = make();
    expect(input.update(HUT, 1, 1, 0)).toBeNull();
    expect(reads).toEqual([HUT]);
    expect(built).toEqual([]);
  });

  it('the position is the live world position in the cell\'s landblock frame (192 m per landblock), feet height as z', () => {
    const { input } = make();
    // Landblock 0x01F6: lbX 0x01, lbY 0xF6 -> origin (192, 246 * 192) in world metres.
    input.update(DUNGEON_A, 192 + 30.5, 246 * 192 + 77.25, -12.5);
    expect(input.px).toBeCloseTo(30.5, 9);
    expect(input.py).toBeCloseTo(77.25, 9);
    expect(input.pz).toBe(-12.5);
    // A landblock far east: 0xA9B4 interior -> origin (169 * 192, 180 * 192).
    input.update(0xa9b40105, 169 * 192 + 5, 180 * 192 + 6, 1);
    expect(input.px).toBeCloseTo(5, 9);
    expect(input.py).toBeCloseTo(6, 9);
  });

  it('moves with the player every frame while the layer is built once', () => {
    const { input, built } = make();
    const a = input.update(DUNGEON_A, 192 + 1, 246 * 192 + 1, 0);
    const px1 = input.px;
    const b = input.update(DUNGEON_A, 192 + 9, 246 * 192 + 1, 0);
    expect(b).toBe(a);
    expect(input.px).toBeCloseTo(px1 + 8, 9);
    expect(built).toHaveLength(1);
  });
});

describe('RadarWeaponState profile cap', () => {
  it('keeps at most MAX_PROFILES, evicting the oldest first, and an update does not refresh age or grow it', () => {
    const w = new RadarWeaponState();
    for (let g = 1; g <= MAX_PROFILES; g++) w.noteProfile(g, 24, 0);
    expect(w.profiles.size).toBe(MAX_PROFILES);
    w.noteProfile(1, 30, 0); // an update of the oldest: still there, same size
    expect(w.profiles.size).toBe(MAX_PROFILES);
    expect(w.profiles.get(1)!.maxVelocity).toBe(30);
    w.noteProfile(MAX_PROFILES + 1, 24, 0); // a new one evicts the oldest (guid 1)
    expect(w.profiles.size).toBe(MAX_PROFILES);
    expect(w.profiles.has(1)).toBe(false);
    expect(w.profiles.has(2)).toBe(true);
    expect(w.profiles.has(MAX_PROFILES + 1)).toBe(true);
    for (let g = MAX_PROFILES + 2; g < MAX_PROFILES + 100; g++) w.noteProfile(g, 24, 0);
    expect(w.profiles.size).toBe(MAX_PROFILES);
  });
});

describe('createSliceScheduler', () => {
  function fake(withIdle: boolean) {
    let t = 1000;
    const idle: Array<{ cb: (d: { didTimeout: boolean; timeRemaining(): number }) => void; timeout: number | undefined }> = [];
    const timeouts: Array<{ cb: () => void; ms: number }> = [];
    const g = {
      ...(withIdle ? { requestIdleCallback: (cb: (d: { didTimeout: boolean; timeRemaining(): number }) => void, o?: { timeout: number }) => { idle.push({ cb, timeout: o?.timeout }); return idle.length; } } : {}),
      setTimeout: (cb: () => void, ms: number) => { timeouts.push({ cb, ms }); return timeouts.length; },
    };
    return { g, idle, timeouts, advance: (ms: number) => { t += ms; }, now: () => t };
  }

  it('an idle period passes its own timeRemaining through', () => {
    const f = fake(true);
    const seen: number[] = [];
    let remaining = 7.5;
    createSliceScheduler(f.g, f.now)((tr) => { seen.push(tr()); remaining = 3; seen.push(tr()); });
    expect(f.timeouts).toHaveLength(0);
    expect(f.idle).toHaveLength(1);
    expect(f.idle[0]!.timeout).toBe(IDLE_TIMEOUT_MS);
    f.idle[0]!.cb({ didTimeout: false, timeRemaining: () => remaining });
    expect(seen).toEqual([7.5, 3]);
  });

  it('a slice the browser forced after its timeout gets the fixed 4 ms budget, ignoring the deadline', () => {
    const f = fake(true);
    const seen: number[] = [];
    createSliceScheduler(f.g, f.now)((tr) => { seen.push(tr()); f.advance(1.5); seen.push(tr()); f.advance(3); seen.push(tr()); });
    f.idle[0]!.cb({ didTimeout: true, timeRemaining: () => 0 });
    expect(seen).toEqual([FORCED_SLICE_MS, FORCED_SLICE_MS - 1.5, FORCED_SLICE_MS - 4.5]);
  });

  it('after a forced slice the next one asks for the one-frame deadline; a slice that got idle time puts the long one back', () => {
    const f = fake(true);
    const schedule = createSliceScheduler(f.g, f.now);
    schedule(() => {});
    expect(f.idle[0]!.timeout).toBe(IDLE_TIMEOUT_MS); // nothing known about the page yet
    f.idle[0]!.cb({ didTimeout: true, timeRemaining: () => 0 });
    schedule(() => {});
    expect(f.idle[1]!.timeout).toBe(BUSY_TIMEOUT_MS);
    f.idle[1]!.cb({ didTimeout: true, timeRemaining: () => 0 });
    schedule(() => {});
    expect(f.idle[2]!.timeout).toBe(BUSY_TIMEOUT_MS);
    f.idle[2]!.cb({ didTimeout: false, timeRemaining: () => 12 }); // the page idled
    schedule(() => {});
    expect(f.idle[3]!.timeout).toBe(IDLE_TIMEOUT_MS);
    expect(BUSY_TIMEOUT_MS).toBeLessThan(IDLE_TIMEOUT_MS);
  });

  it('a never-idle page runs enough 4 ms slices in 6 s of page time for the biggest dungeon (108 slices) to finish', () => {
    // A throttled page: its main thread is busy, so an idle callback that timed out runs at the first 50 ms tick after its
    // deadline (the frame length at throttle 4). Time is simulated; each slice takes the forced 4 ms.
    let now = 0;
    const queue: Array<{ due: number; cb: (d: { didTimeout: boolean; timeRemaining(): number }) => void }> = [];
    const g = {
      requestIdleCallback: (cb: (d: { didTimeout: boolean; timeRemaining(): number }) => void, o?: { timeout: number }) => { queue.push({ due: now + (o?.timeout ?? 0), cb }); return queue.length; },
      setTimeout: () => 0,
    };
    const TICK = 50; const SLICES_NEEDED = 108; const WINDOW_MS = 6000;
    const schedule = createSliceScheduler(g, () => now);
    let slices = 0; let worst = 0;
    const slice = (tr: () => number): void => {
      slices++;
      worst = Math.max(worst, tr()); // the budget the slice is given
      now += FORCED_SLICE_MS;
      if (slices < SLICES_NEEDED) schedule(slice);
    };
    schedule(slice);
    let finishedAt = -1;
    while (queue.length && now <= WINDOW_MS) {
      const next = queue.shift()!;
      now = Math.max(now, Math.ceil(next.due / TICK) * TICK); // busy until the next tick at or after its deadline
      next.cb({ didTimeout: true, timeRemaining: () => 0 });
      if (slices >= SLICES_NEEDED && finishedAt < 0) finishedAt = now;
    }
    expect(slices).toBe(SLICES_NEEDED);
    expect(finishedAt).toBeGreaterThan(0);
    expect(finishedAt).toBeLessThanOrEqual(WINDOW_MS);
    expect(worst).toBeLessThanOrEqual(FORCED_SLICE_MS); // no slice is given more than the forced budget
  });

  it('without requestIdleCallback (Safari): a setTimeout of at least 16 ms, never 0, with the fixed budget', () => {
    const f = fake(false);
    const seen: number[] = [];
    const schedule = createSliceScheduler(f.g, f.now);
    schedule((tr) => { seen.push(tr()); });
    schedule((tr) => { seen.push(tr()); });
    expect(f.idle).toHaveLength(0);
    expect(f.timeouts).toHaveLength(2);
    for (const t of f.timeouts) expect(t.ms).toBeGreaterThanOrEqual(16);
    f.timeouts[0]!.cb();
    expect(seen).toEqual([FORCED_SLICE_MS]);
    expect(FALLBACK_SLICE_DELAY_MS).toBeGreaterThanOrEqual(16);
  });

  it('defaults to the real globals without throwing (a scheduled slice runs later, via the host timer)', async () => {
    const schedule = createSliceScheduler();
    const budget = await new Promise<number>((resolve) => schedule((tr) => resolve(tr())));
    expect(budget).toBeLessThanOrEqual(FORCED_SLICE_MS);
    expect(Number.isFinite(budget)).toBe(true);
  });
});
