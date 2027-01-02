/**
 * stepAirborneBody against recorded retail jumps (tests/fixtures/airborne/retail-jumps.json.gz, 30 Hz), over the
 * landblocks' real collision. Needs the game files.
 *
 * At the recorded rate every jump not named below meets every measure, which is stricter than the shares the design
 * asks for (height 98%, place and time 95%). A named jump must still miss, so a fix removes its name.
 *
 * At 60 and 144 Hz only "lands or not" holds for all ceiling jumps: a hit refuses the whole step, so where the body
 * stops, and everything after, depends on the step length (retail never steps shorter than 1/30 s).
 */
import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { gunzipSync } from 'node:zlib';
import { beforeAll, describe, expect, it } from 'vitest';
import { flyJump, replayWorld, type JumpFlight, type JumpObject } from './_harness/airborneReplay.js';
import { DAT_PATHS } from './_harness/dat.js';

type At = [number, number, number, number];
interface Recorded {
  name: string; family: string; cell: string; start: number[]; objects?: JumpObject[];
  firstHit: At | null; touchdown: At | null; end: At; path: [number, number, number][];
}

const fixture = JSON.parse(gunzipSync(readFileSync(resolve(__dirname, 'fixtures/airborne/retail-jumps.json.gz'))).toString()) as {
  hz: number; every: number; jumps: Recorded[];
};

/** Steep roofs: only "lands or not" is asserted until the contact mode (sliding down them) is built. */
const STEEP = /^roof-steep-/;

const CONTACT = 'slides along a steep face on the way down: contact mode (step 3) is not built';
const ORDER = 'the recording walks a cell\'s objects newest first (ACE ObjCell.cs FindObjCollisions); retail\'s '
  + 'CObjCell::find_obj_collisions @ 0052b750 walks them oldest first, as this does';
const SLOW = 'retail zeroes a velocity under 0.25 m/s (UpdatePhysicsInternal @ 00510700); skipped off the ground, as '
  + 'SteepSlide.ts does, so this one bounces on for 0.13 s before it settles at the same place';
/** Ceiling jumps that differ from the recording, over all 200 recorded; the fixture holds some of them. */
const EXCEPTIONS: Record<string, string> = {
  'ceil-8602-7': CONTACT, 'ceil-8602-10': CONTACT, 'ceil-8602-20': CONTACT,
  'ceil-5b47-1': CONTACT, 'ceil-5b47-6': CONTACT, 'ceil-5b47-9': CONTACT, 'ceil-5b47-10': CONTACT,
  'ceil-5b47-15': CONTACT, 'ceil-5b47-23': CONTACT,
  'ceil-0286-13': ORDER, 'ceil-0286-19': ORDER,
  'ceil-a9b4-3': SLOW,
};

/** Touches down as recorded, but takes the recording's steep slide as a fall on the way. */
const PATH_EXCEPTIONS: Record<string, string> = { 'ceil-8602-0': CONTACT };

const RATES = [30, 60, 144];
const NEAR_M = 0.05;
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
    return {
      landed: f.landed === (j.touchdown !== null),
      height: Math.abs(p.z - z) < NEAR_M,
      place: Math.hypot(p.x - x, p.y - y) < NEAR_M,
      time: Math.abs(p.t - i / fixture.hz) <= TWO_TICKS_S,
    };
  }

  it('the fixture covers the 14 families', () => {
    expect(new Set(fixture.jumps.map((j) => j.family)).size).toBe(14);
    expect(fixture.jumps.length).toBe(60);
  });

  it('lands, or not, as recorded at 30, 60 and 144 Hz', () => {
    const wrong = fixture.jumps.flatMap((j) => RATES.filter((hz) => !measure(j, of(j, hz)).landed).map((hz) => `${j.name}@${hz}`));
    expect(wrong).toEqual([]);
  });

  it('at 30 Hz touches down at the recorded height, place and time', () => {
    const asserted = fixture.jumps.filter((j) => !STEEP.test(j.family));
    const missed = asserted.filter((j) => {
      const m = measure(j, of(j, 30));
      return !(m.height && m.place && m.time);
    }).map((j) => j.name);
    expect(missed.sort()).toEqual(asserted.map((j) => j.name).filter((n) => n in EXCEPTIONS).sort());
    // The exceptions are a small part of the set, not a way through it.
    expect(missed.length / asserted.length).toBeLessThan(0.1);
  });

  it('at 30 Hz follows the recorded path and hits first where retail did', () => {
    const off: string[] = [];
    for (const j of fixture.jumps) {
      if (STEEP.test(j.family) || j.name in EXCEPTIONS || j.name in PATH_EXCEPTIONS) continue;
      const f = of(j, 30);
      if (j.firstHit && f.hits[0] !== j.firstHit[0]) off.push(`${j.name} first hit at tick ${f.hits[0]}, recorded ${j.firstHit[0]}`);
      j.path.forEach(([x, y, z], k) => {
        const p = f.path[k * fixture.every];
        if (p && Math.hypot(p.x - x, p.y - y, p.z - z) >= NEAR_M) off.push(`${j.name} tick ${k * fixture.every}`);
      });
    }
    expect(off).toEqual([]);
  });

  it('at 60 and 144 Hz reaches the recorded surface on walkable roofs and lifestones', () => {
    const wrong = fixture.jumps.filter((j) => /^(roof-walk|stone)-/.test(j.family))
      .flatMap((j) => [60, 144].filter((hz) => !measure(j, of(j, hz)).height).map((hz) => `${j.name}@${hz}`));
    expect(wrong).toEqual([]);
  });
});
