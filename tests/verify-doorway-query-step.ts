/**
 * The host's per-frame step of the hidden-doorway rule (dreamweave/acgl2/doorwayQueryStep.ts) on a fake handle: the book advances only on drawn frames, a size or pixel-ratio change
 * resets the verdicts (not the first reading), and the rule off switches the manager off and judges nothing.
 */
import { describe, expect, it } from 'vitest';
import { stepDoorwayQuery, type DoorwayQueryViewState } from '../packages/renderer/src/dreamweave/acgl2/doorwayQueryStep.js';
import type { DoorwayQueryHandle } from '../packages/renderer/src/dreamweave/acgl2/switch.js';

function fake(): { dq: DoorwayQueryHandle; calls: string[] } {
  const calls: string[] = [];
  const dq = {
    usesGl: true, begin: () => { calls.push('begin'); }, hidden: () => false, setOn: (on: boolean) => { calls.push(`on:${on}`); }, setDry: (d: boolean) => { calls.push(`dry:${d}`); },
    reset: () => { calls.push('reset'); }, report: () => ({}),
  } as unknown as DoorwayQueryHandle;
  return { dq, calls };
}
const POSE = [0, 0, 0, 0, 0, -1];
const fresh = (): DoorwayQueryViewState => ({ size: -1, ratio: -1 });

describe('hidden-doorway host step', () => {
  it('a frame that is not drawn (the background ticker) never advances the book, however many pass; a drawn frame does', () => {
    const { dq, calls } = fake(); const st = fresh();
    for (let i = 0; i < 50; i++) expect(stepDoorwayQuery(dq, true, false, false, POSE, 1000, 1, st)).toBe(true);
    expect(calls.filter((c) => c === 'begin')).toHaveLength(0);
    stepDoorwayQuery(dq, true, false, true, POSE, 1000, 1, st);
    expect(calls.filter((c) => c === 'begin')).toHaveLength(1);
  });

  it('a canvas size or pixel-ratio change resets the verdicts once; the first reading and an unchanged view do not', () => {
    const { dq, calls } = fake(); const st = fresh();
    stepDoorwayQuery(dq, true, false, true, POSE, 1000, 1, st);
    stepDoorwayQuery(dq, true, false, true, POSE, 1000, 1, st);
    expect(calls).not.toContain('reset');
    stepDoorwayQuery(dq, true, false, true, POSE, 1200, 1, st);
    expect(calls.filter((c) => c === 'reset')).toHaveLength(1);
    stepDoorwayQuery(dq, true, false, true, POSE, 1200, 2, st);
    expect(calls.filter((c) => c === 'reset')).toHaveLength(2);
    stepDoorwayQuery(dq, true, false, true, POSE, 1200, 2, st);
    expect(calls.filter((c) => c === 'reset')).toHaveLength(2);
  });

  it('the rule off (or no manager) switches it off, advances nothing and judges no gate; dry is passed through', () => {
    const { dq, calls } = fake(); const st = fresh();
    expect(stepDoorwayQuery(dq, false, false, true, POSE, 1000, 1, st)).toBe(false);
    expect(calls).toEqual(['on:false']);
    expect(stepDoorwayQuery(undefined, true, false, true, POSE, 1000, 1, st)).toBe(false);
    calls.length = 0;
    expect(stepDoorwayQuery(dq, true, true, true, POSE, 1000, 1, st)).toBe(true);
    expect(calls).toEqual(['on:true', 'dry:true', 'begin']);
  });
});
