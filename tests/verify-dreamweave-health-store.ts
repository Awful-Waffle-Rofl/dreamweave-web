/** DreamWeave health store: the v1 snapshot / delta / disabled rules, and when "no entry" may mean full health. */
import { describe, expect, it } from 'vitest';
import { HealthStore } from '../packages/renderer/src/dreamweave/combat/healthStore.js';
import type { HealthUpdate, HealthUpdateKind } from '../packages/renderer/src/dreamweave/combat/healthWire.js';

const msg = (kind: HealthUpdateKind, ...e: Array<[number, number]>): HealthUpdate =>
  ({ version: 1, kind, entries: e.map(([guid, percent]) => ({ guid, percent })) });
const guids = (s: HealthStore): number[] => { const out: number[] = []; s.forEachGuid((g) => out.push(g)); return out; };

describe('health store', () => {
  it('knows nothing until a Snapshot, even an empty one', () => {
    const s = new HealthStore();
    expect([s.ready, s.get(1)]).toEqual([false, undefined]);
    s.apply(msg('delta', [1, 50]));
    expect([s.ready, s.get(1)]).toEqual([false, 50]);
    const v = s.hurtVersion;
    s.apply(msg('snapshot'));
    expect([s.ready, s.get(1), s.size]).toEqual([true, undefined, 0]);
    expect(s.hurtVersion).toBeGreaterThan(v);
  });
  it('a Delta replaces one value, 100 clears it, and only a change of WHO is hurt bumps the version', () => {
    const s = new HealthStore();
    s.apply(msg('snapshot', [1, 75], [2, 40]));
    expect(guids(s).sort()).toEqual([1, 2]);
    const v = s.hurtVersion;
    s.apply(msg('delta', [1, 30]));
    expect([s.get(1), s.get(2), s.hurtVersion]).toEqual([30, 40, v]);
    s.apply(msg('delta', [1, 100]));
    expect([s.get(1), s.hurtVersion]).toEqual([undefined, v + 1]);
    s.apply(msg('delta', [1, 100]));
    expect(s.hurtVersion).toBe(v + 1);
    s.apply(msg('delta', [3, 0]));
    expect([s.get(3), s.hurtVersion]).toEqual([0, v + 2]);
  });
  it('Disabled clears everything and takes nothing until the next Snapshot', () => {
    const s = new HealthStore();
    s.apply(msg('snapshot', [1, 75]));
    s.apply(msg('disabled'));
    expect([s.ready, s.disabled, s.size]).toEqual([false, true, 0]);
    s.apply(msg('delta', [1, 20]));
    expect(s.size).toBe(0);
    s.apply(msg('snapshot', [1, 20]));
    expect([s.ready, s.disabled, s.get(1)]).toEqual([true, false, 20]);
  });
  it('forget and clear; guids are unsigned', () => {
    const s = new HealthStore();
    s.apply(msg('snapshot', [-2, 10]));
    expect(s.get(0xfffffffe)).toBe(10);
    s.forget(-2);
    expect(s.size).toBe(0);
    s.apply(msg('delta', [5, 10]));
    const v = s.hurtVersion;
    s.clear();
    expect([s.ready, s.size, s.hurtVersion]).toEqual([false, 0, v + 1]);
  });
});
