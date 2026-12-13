/**
 * Crowd spots (tools/lib/crowd-spots.ts): CROWD_SPOT moves a crowd-ml scenario to another place of the Marae plateau. No browser, no server.
 */
import { describe, expect, it } from 'vitest';
import { loadScenario, parseTeleport } from '../tools/lib/perf-scenario.ts';
import { selectCrowdGuids, worldToCell } from '../tools/lib/crowd-spawn.ts';
import { groundZAt } from '../tools/lib/perf-terrain.ts';
import { CROWD_SPOTS, CROWD_SPOT_MIN_APART_M, applyCrowdSpot, crowdSpotDistanceM, crowdSpotFromEnv, crowdSpotOfCrowdId, shiftTeleloc } from '../tools/lib/crowd-spots.ts';

const ML = ['crowd-ml-n40-day', 'crowd-ml-n40-day-classic'] as const;
const RING_REACH_M = 20; // ring 15 m + stand 5 m

describe('spot 0', () => {
  it('is the committed scenario, coordinates and ledger unchanged', () => {
    for (const name of ML) {
      const s = loadScenario(name);
      expect(applyCrowdSpot(s, 0)).toBe(s);
      expect(s.teleport).toBe('@teleloc 0x1FB50015 [54.5 100.5 90.01] 1 0 0 0');
      expect(s.population.crowdId).toBe('crowd-ml');
    }
    // golden stand: copied from the committed file (the first ring stand, due north of the centre)
    const stand = loadScenario('crowd-ml-n40-day').population.spawn![0]!.stands![0]!;
    expect(stand.teleloc).toBe(shiftTeleloc(stand.teleloc, 0, 0));
    expect(parseTeleport(stand.teleloc).cell >>> 16).toBe(0x1fb5);
  });
  it('is the default when CROWD_SPOT is unset, empty or 0 (loadScenario returns spot 0)', () => {
    expect(crowdSpotFromEnv({})).toBe(0);
    expect(crowdSpotFromEnv({ CROWD_SPOT: '' })).toBe(0);
    expect(crowdSpotFromEnv({ CROWD_SPOT: '0' })).toBe(0);
    expect(loadScenario('crowd-ml-n40-day').teleport).toBe('@teleloc 0x1FB50015 [54.5 100.5 90.01] 1 0 0 0');
  });
  it('matches the scenario file: the spot table starts with the file\'s own centre', () => {
    const t = parseTeleport(loadScenario('crowd-ml-n40-day').teleport);
    expect([t.cell >>> 16, t.x, t.y]).toEqual([CROWD_SPOTS[0]!.landblock, CROWD_SPOTS[0]!.x, CROWD_SPOTS[0]!.y]);
  });
});

describe('the four spots', () => {
  it('are at least 300 m apart, pairwise', () => {
    for (let a = 0; a < CROWD_SPOTS.length; a++) for (let b = a + 1; b < CROWD_SPOTS.length; b++) expect(crowdSpotDistanceM(a, b), `${a}-${b}`).toBeGreaterThanOrEqual(CROWD_SPOT_MIN_APART_M);
  });
  it('keep the whole ring and its stands inside their landblock, on flat ground at the scenario height', () => {
    for (const [i, sp] of CROWD_SPOTS.entries()) {
      expect(sp.x - RING_REACH_M, `spot ${i}`).toBeGreaterThanOrEqual(0);
      expect(sp.x + RING_REACH_M, `spot ${i}`).toBeLessThanOrEqual(192);
      expect(sp.y - RING_REACH_M, `spot ${i}`).toBeGreaterThanOrEqual(0);
      expect(sp.y + RING_REACH_M, `spot ${i}`).toBeLessThanOrEqual(192);
      expect(groundZAt(sp.landblock, sp.x, sp.y)).toBe(90);
    }
  });
  it.each([1, 2, 3])('spot %i moves the teleport, every stand and the ledger, and nothing else', (k) => {
    for (const name of ML) {
      const base = loadScenario(name);
      const m = applyCrowdSpot(base, k);
      const sp = CROWD_SPOTS[k]!;
      const t = parseTeleport(m.teleport), b = parseTeleport(base.teleport);
      expect([t.cell >>> 16, t.x, t.y, t.z, t.q]).toEqual([sp.landblock, sp.x, sp.y, b.z, b.q]);
      expect(t.cell & 0xffff).toBe(worldToCell((sp.landblock >> 8) * 192 + sp.x, (sp.landblock & 0xff) * 192 + sp.y).cell & 0xffff);
      expect(m.population.crowdId).toBe(`crowd-ml-s${k}`);
      expect(crowdSpotOfCrowdId(m.population.crowdId)).toBe(k);
      const bs = base.population.spawn![0]!.stands!, ms = m.population.spawn![0]!.stands!;
      expect(ms.length).toBe(bs.length);
      ms.forEach((st, i) => {
        const p = parseTeleport(st.teleloc), q = parseTeleport(bs[i]!.teleloc);
        expect(st.heading).toBe(bs[i]!.heading);
        expect(p.z).toBe(q.z);
        expect(p.q).toEqual(q.q);
        // same offset from the centre as at spot 0
        expect(p.x + (p.cell >>> 24) * 192 - ((t.cell >>> 24) * 192 + t.x)).toBeCloseTo(q.x + (q.cell >>> 24) * 192 - ((b.cell >>> 24) * 192 + b.x), 1);
        expect(p.y + ((p.cell >>> 16) & 0xff) * 192 - (((t.cell >>> 16) & 0xff) * 192 + t.y)).toBeCloseTo(q.y + ((q.cell >>> 16) & 0xff) * 192 - (((b.cell >>> 16) & 0xff) * 192 + b.y), 1);
        expect(p.cell >>> 16).toBe(sp.landblock); // never leaves the spot's landblock
        expect(groundZAt(sp.landblock, p.x, p.y)).toBe(90);
      });
      expect({ ...m, teleport: '', population: { ...m.population, spawn: undefined, crowdId: '' } }).toEqual({ ...base, teleport: '', population: { ...base.population, spawn: undefined, crowdId: '' } });
    }
  });
});

describe('cleanup scope', () => {
  it('selectCrowdGuids for a spot-1 scenario ignores a creature standing at spot 0 (and the reverse)', () => {
    const base = loadScenario('crowd-ml-n40-day'), moved = applyCrowdSpot(base, 1);
    const at = (sp: { landblock: number; x: number; y: number }, guid: number) => ({ guid, wcid: 1008454, x: (sp.landblock >> 8) * 192 + sp.x + 3, z: (sp.landblock & 0xff) * 192 + sp.y });
    const objs = [at(CROWD_SPOTS[0]!, 0x80000001), at(CROWD_SPOTS[1]!, 0x80000002)];
    expect(selectCrowdGuids(objs, moved)).toEqual([0x80000002]);
    expect(selectCrowdGuids(objs, base)).toEqual([0x80000001]);
  });
});

describe('refusals', () => {
  it('rejects a spot out of range or a non-integer CROWD_SPOT', () => {
    expect(() => crowdSpotFromEnv({ CROWD_SPOT: '4' })).toThrow(/0\.\.3/);
    expect(() => crowdSpotFromEnv({ CROWD_SPOT: '-1' })).toThrow();
    expect(() => crowdSpotFromEnv({ CROWD_SPOT: 'a' })).toThrow();
    expect(() => applyCrowdSpot(loadScenario('crowd-ml-n40-day'), 9)).toThrow();
  });
  it('refuses the indoor crowd at another spot, and leaves crowd-less scenarios alone', () => {
    expect(() => applyCrowdSpot(loadScenario('crowd-exc-n40'), 1)).toThrow(/no alternative spots/);
    const town = loadScenario('town-noon');
    expect(applyCrowdSpot(town, 2)).toBe(town);
  });
});
