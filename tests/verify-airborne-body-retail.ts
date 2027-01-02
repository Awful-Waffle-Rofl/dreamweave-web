/**
 * stepAirborneBody against recorded retail jumps (tests/fixtures/airborne/retail-jumps.json.gz, 30 Hz), over the
 * landblocks' real collision. Needs the game files.
 *
 * At the recorded rate every jump not named in EXCEPTIONS meets every measure. A named jump is in the fixture and has
 * where it ends now pinned, so one that gets worse (falls through the building, say) fails, and one that gets better
 * must be taken out.
 *
 * At 10, 60 and 144 Hz only "lands or not" holds for all jumps: a hit refuses the whole step, so where the body
 * stops, and everything after, depends on the step length (retail never steps shorter than 1/30 s).
 */
import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { gunzipSync } from 'node:zlib';
import { beforeAll, describe, expect, it } from 'vitest';
import { crossedAt, flyJump, replayWorld, type JumpFlight, type JumpObject } from './_harness/airborneReplay.js';
import { DAT_PATHS } from './_harness/dat.js';

type At = [number, number, number, number];
interface Recorded {
  name: string; family: string; cell: string; start: number[]; objects?: JumpObject[];
  firstHit: At | null; touchdown: At | null; end: At; path: [number, number, number][];
}

const fixture = JSON.parse(gunzipSync(readFileSync(resolve(__dirname, 'fixtures/airborne/retail-jumps.json.gz'))).toString()) as {
  hz: number; every: number; jumps: Recorded[];
};

const ORDER = 'the recording walks a cell\'s objects newest first (ACE ObjCell.cs FindObjCollisions); retail\'s '
  + 'CObjCell::find_obj_collisions @ 0052b750 walks them oldest first, as this does';
const SLOW = 'retail zeroes a velocity under 0.25 m/s (UpdatePhysicsInternal @ 00510700); skipped off the ground, as '
  + 'SteepSlide.ts does, so this one bounces on for 0.13 s before it settles at the same place';
const ABSENT = 'the recording lands on a walkable where our replay world has no polygon, shape or scenery to land on; '
  + 'cause not found';
const STEEP_EDGE = 'slides off a steep face a little differently; cause not found';
/** Jumps that differ from the recording, over all 268 recorded, and the (x, y, z) where ours ends now. */
const EXCEPTIONS: Record<string, { why: string; end: [number, number, number] }> = {
  'ceil-0286-13': { why: ORDER, end: [27.548, -76.955, -17.995] },
  'ceil-0286-19': { why: ORDER, end: [149.708, -76.565, -23.940] },
  'ceil-a9b4-3': { why: SLOW, end: [106.423, 137.653, 66.596] },
  'roof-steep-a9b4-9': { why: ABSENT, end: [140.333, 151.263, 66.005] },
  'roof-steep-a9b4-16': { why: STEEP_EDGE, end: [96.610, 129.241, 66.005] },
  'roof-steep-c6a9-1': { why: ABSENT, end: [55.279, 29.648, 42.005] },
  'roof-steep-c6a9-13': { why: STEEP_EDGE, end: [106.614, 80.001, 43.590] },
};

const RATES = [10, 30, 60, 144];
const NEAR_M = 0.05;
const STEEP_PLACE_M = 0.25;
const TWO_TICKS_S = 2 / 30 + 1e-6;

describe.skipIf(!existsSync(DAT_PATHS.portal) || !existsSync(DAT_PATHS.cell))('airborne sweep against recorded retail jumps', () => {
  const flights = new Map<string, JumpFlight>();
  const of = (jump: Recorded, hz: number): JumpFlight => flights.get(`${jump.name}@${hz}`)!;

  beforeAll(async () => {
    for (const j of fixture.jumps) {
      const w = await replayWorld(j.cell);
      const [x, y, z, vx, vy, vz] = j.start;
      for (const hz of RATES) {
        flights.set(`${j.name}@${hz}`, flyJump(w, { name: j.name, cell: j.cell, x, y, z, vx, vy, vz, seconds: 4, objects: j.objects }, 1 / hz));
      }
    }
    const rows: Record<string, Record<string, number>> = {};
    for (const j of fixture.jumps) {
      for (const hz of RATES) {
        const m = measure(j, of(j, hz));
        const r = (rows[`${j.family} @${hz}`] ??= { n: 0, landed: 0, height: 0, place: 0, time: 0 });
        r.n++; r.landed += +m.landed; r.height += +m.height; r.place += +m.place; r.time += +m.time;
      }
    }
    console.table(rows);
  }, 120_000);

  function measure(j: Recorded, f: JumpFlight): { landed: boolean; height: boolean; place: boolean; time: boolean } {
    const p = f.path[f.path.length - 1];
    const [i, x, y, z] = j.touchdown ?? j.end;
    // Down a steep roof the place is held to the design's looser bound.
    const near = j.family.startsWith('roof-steep') ? STEEP_PLACE_M : NEAR_M;
    return {
      landed: f.landed === (j.touchdown !== null),
      height: Math.abs(p.z - z) < NEAR_M,
      place: Math.hypot(p.x - x, p.y - y) < near,
      time: Math.abs(p.t - i / fixture.hz) <= TWO_TICKS_S,
    };
  }

  it('the fixture covers the 14 families and holds every named jump', () => {
    expect(new Set(fixture.jumps.map((j) => j.family)).size).toBe(14);
    expect(fixture.jumps.length).toBe(67);
    const names = new Set(fixture.jumps.map((j) => j.name));
    expect(Object.keys(EXCEPTIONS).filter((n) => !names.has(n))).toEqual([]);
  });

  it('lands, or not, as recorded at 10, 30, 60 and 144 Hz', () => {
    const wrong = fixture.jumps.flatMap((j) => RATES.filter((hz) => !measure(j, of(j, hz)).landed).map((hz) => `${j.name}@${hz}`));
    expect(wrong).toEqual([]);
  });

  it('reports a landing on the step that reaches it, at 10 and 30 Hz', () => {
    // A landing noticed late shows as a last step that only reports where the body already was. Only a frame of several
    // sub-steps can lose one; at short frames a fall can also end a hair above the floor by chance.
    const late = fixture.jumps.flatMap((j) => [10, 30].filter((hz) => {
      const f = of(j, hz);
      const [a, b] = f.path.slice(-2);
      return f.landed && f.last.landed!.support.kind !== 'wedged' && Math.abs(a.z - b.z) < 0.0002;
    }).map((hz) => `${j.name}@${hz}`));
    expect(late).toEqual([]);
  });

  it('at 30 Hz touches down at the recorded height, place and time', () => {
    const missed = fixture.jumps.filter((j) => {
      const m = measure(j, of(j, 30));
      return !(m.height && m.place && m.time);
    }).map((j) => j.name);
    expect(missed.sort()).toEqual(Object.keys(EXCEPTIONS).sort());
  });

  it('ends each named jump where it is pinned', () => {
    const moved = Object.entries(EXCEPTIONS).flatMap(([name, { end }]) => {
      const f = flights.get(`${name}@30`)!;
      const p = f.path[f.path.length - 1];
      return Math.hypot(p.x - end[0], p.y - end[1], p.z - end[2]) < NEAR_M ? []
        : [`${name} [${p.x.toFixed(3)}, ${p.y.toFixed(3)}, ${p.z.toFixed(3)}]`];
    });
    expect(moved).toEqual([]);
  });

  it('at 30 Hz follows the recorded path and hits first where and when retail did', () => {
    const off: string[] = [];
    for (const j of fixture.jumps) {
      // Down a steep roof only the touchdown is held to the recording.
      if (j.family.startsWith('roof-steep') || j.name in EXCEPTIONS) continue;
      const f = of(j, 30);
      if (j.firstHit) {
        const [i, x, y, z] = j.firstHit;
        const p = f.path[f.hits[0]];
        if (f.hits[0] !== i || Math.hypot(p.x - x, p.y - y, p.z - z) >= NEAR_M) off.push(`${j.name} first hit at tick ${f.hits[0]}, recorded ${i}`);
      }
      j.path.forEach(([x, y, z], k) => {
        // Past the end of our flight the body is where it ended.
        const p = f.path[Math.min(k * fixture.every, f.path.length - 1)];
        if (Math.hypot(p.x - x, p.y - y, p.z - z) >= NEAR_M) off.push(`${j.name} tick ${k * fixture.every}`);
      });
    }
    expect(off).toEqual([]);
  });

  it('at 60 and 144 Hz reaches the recorded surface on walkable roofs and lifestones', () => {
    const wrong = fixture.jumps.filter((j) => /^(roof-walk|stone)-/.test(j.family))
      .flatMap((j) => [60, 144].filter((hz) => !measure(j, of(j, hz)).height).map((hz) => `${j.name}@${hz}`));
    expect(wrong).toEqual([]);
  });

  it('passes through no face on the way, at any rate', async () => {
    const through: string[] = [];
    for (const j of fixture.jumps) {
      const w = await replayWorld(j.cell);
      for (const hz of RATES) {
        const at = crossedAt(w, of(j, hz).path);
        if (at !== null) through.push(`${j.name}@${hz} step ${at}`);
      }
    }
    expect(through).toEqual([]);
  }, 60_000);

  it('flies the same whatever room the player is in', async () => {
    const moved: string[] = [];
    for (const j of fixture.jumps.filter((q) => (Number(q.cell) >>> 16) === 0xa9b4)) {
      const w = await replayWorld(j.cell);
      const [x, y, z, vx, vy, vz] = j.start;
      // A room of a Holtburg building the flights do not enter.
      w.air.collider.setBodyCell(0xa9b4011b);
      try {
        const f = flyJump(w, { name: j.name, cell: j.cell, x, y, z, vx, vy, vz, seconds: 4, objects: j.objects }, 1 / 30);
        if (JSON.stringify(f.path) !== JSON.stringify(of(j, 30).path)) moved.push(j.name);
      } finally {
        w.air.collider.setBodyCell(0);
      }
    }
    expect(moved).toEqual([]);
  }, 60_000);
});
