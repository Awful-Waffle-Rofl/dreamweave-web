/**
 * C1b-3c: AnimatedEntity owns no three node. The per-frame part transforms it hands the object record (`posedFrames`) are the ones the OLD code wrote onto real
 * `part_N` nodes, for real creature animations over the real dats.
 *
 * The golden (tests/fixtures/c1b3c-part-pose-golden.json) was recorded from the code at the base of this change (the parent of C1b-3c, where AnimatedEntity drove real
 * part nodes through applyPartTransforms and a dormant placeholder part became a node through materializePart), NOT from the code under test: a throwaway test ran the
 * old AnimatedEntity on a THREE group built by SetupModelRenderer, with this script, and printed every part node's local position and quaternion:
 *   - dt = 1/60 for 60 frames; the motion table's default stance, then WalkForward (or RunForward) at speed 1 from frame 3 (idle: no command);
 *   - `everyFrame` false (the 30 Hz held pose) or true; elision on for every case but one (a human's placeholder parts 17-33 are dormant);
 *   - the dormant parts were made nodes at frame 7 (what an emitter riding one does) and are recorded from then on;
 *   - samples at frames 0-10, 15, 20, 30, 40, 59; after frame 30 the entity was rebound to a rebuilt group (an appearance rebuild) and posed
 *     from its current frame (`poseCurrent`): the `rebind` sample.
 * Positions and quaternions are three's axes (position (x, z, y), quaternion (-x, -z, -y, w) of the AC frame), which is also what the record's part slots hold, so this
 * file compares them as they stand. This file imports no three.
 *
 * Needs the client dats (skipped without them; tools/sim-vitest.sh finds them on the sim machine).
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { existsSync, readFileSync } from 'node:fs';
import { AnimatedEntity, setAnimQuantum, setAnimQuantumAll, setAnimQuantumBlend } from '../packages/renderer/src/animation/AnimatedEntity.js';
import { MotionCommand } from '../packages/renderer/src/animation/MotionCommands.js';
import { DAT_PATHS, openDat } from './_harness/dat.js';

interface Sample { f: number | 'rebind'; parts: Record<string, number[]> }
interface GoldenCase {
  label: string; setupId: number; motionTableId: number; script: 'idle' | 'walk' | 'run'; everyFrame: boolean; elide: boolean;
  dormant: number[]; materializeAt: number; rebindAt: number; samples: Sample[];
}
interface Golden { tolerance: number; cases: GoldenCase[] }

const GOLDEN = JSON.parse(readFileSync(new URL('./fixtures/c1b3c-part-pose-golden.json', import.meta.url), 'utf8')) as Golden;
const DT = 1 / 60;
const FRAMES = 60;

beforeEach(() => { setAnimQuantum(true); });
afterEach(() => { setAnimQuantum(false); setAnimQuantumAll(false); setAnimQuantumBlend(false); });

/** The pose of part `i` as three's local position and quaternion, from the frame the record is written from (AC (x, y, z) -> (x, z, y); (x, y, z, w) -> (-x, -z, -y, w)). */
function nodePoseOf(frame: { origin: { x: number; y: number; z: number }; orientation: { x: number; y: number; z: number; w: number } }): number[] {
  const o = frame.origin, q = frame.orientation;
  return [o.x, o.z, o.y, -q.x, -q.z, -q.y, q.w];
}

describe('golden sanity', () => {
  it('the golden covers walk, run and idle, both pose paths, an elided build and the rebind sample', () => {
    expect(GOLDEN.cases.length).toBe(8);
    expect(new Set(GOLDEN.cases.map((c) => c.script))).toEqual(new Set(['idle', 'walk', 'run']));
    expect(new Set(GOLDEN.cases.map((c) => c.everyFrame))).toEqual(new Set([true, false]));
    expect(GOLDEN.cases.some((c) => c.dormant.length === 17)).toBe(true);
    for (const c of GOLDEN.cases) expect(c.samples.some((s) => s.f === 'rebind'), c.label).toBe(true);
  });
});

describe.skipIf(!existsSync(DAT_PATHS.portal))('AnimatedEntity.posedFrames equals the old part-node poses (real dats)', () => {
  const portal = existsSync(DAT_PATHS.portal) ? openDat(DAT_PATHS.portal) : null;

  for (const c of GOLDEN.cases) {
    it(c.label, () => {
      setAnimQuantum(true);
      const e = new AnimatedEntity(portal as never);
      expect(e.initFromMotionTable(c.motionTableId)).toBe(true);
      e.everyFrame = c.everyFrame;
      const want = new Map<number | 'rebind', Sample>(c.samples.map((s) => [s.f, s]));
      let compared = 0, parts = 0;
      const check = (f: number | 'rebind'): void => {
        const s = want.get(f);
        if (!s) return;
        const frames = e.posedFrames();
        for (const [k, row] of Object.entries(s.parts)) {
          const i = Number(k);
          expect(frames.length, `${c.label} frame ${f}: part ${i} exists`).toBeGreaterThan(i);
          const got = nodePoseOf(frames[i]);
          for (let j = 0; j < 7; j++) expect(Math.abs(got[j] - row[j]), `${c.label} frame ${f} part ${i} value ${j}: ${got[j]} vs ${row[j]}`).toBeLessThanOrEqual(GOLDEN.tolerance);
          parts++;
        }
        compared++;
      };
      for (let f = 0; f < FRAMES; f++) {
        if (f === 3 && c.script === 'walk') e.motionManager.setForwardMotion(MotionCommand.WalkForward, 1.0);
        if (f === 3 && c.script === 'run') e.motionManager.setForwardMotion(MotionCommand.RunForward, 1.0);
        e.update(DT);
        check(f);
        if (f === c.rebindAt) {
          e.poseCurrent();
          check('rebind');
        }
      }
      expect(compared, `${c.label}: every golden sample was reached`).toBe(c.samples.length);
      expect(parts).toBeGreaterThan(c.samples.length * 10);
    }, 60_000);
  }

  it('the control: a walking creature really moves its parts between frames (the golden would not pass on a frozen pose)', () => {
    const walk = GOLDEN.cases.find((c) => c.label.startsWith('human walk, every frame'))!;
    const a = walk.samples.find((s) => s.f === 10)!.parts['1'], b = walk.samples.find((s) => s.f === 40)!.parts['1'];
    expect(a.some((v, j) => Math.abs(v - b[j]) > 1e-3)).toBe(true);
  });
});
