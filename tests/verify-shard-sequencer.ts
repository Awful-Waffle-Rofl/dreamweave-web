import { describe, expect, it } from 'vitest';
import ShardTimingSequencer, { assignShards, loadTimings, median } from './_harness/shard-sequencer';

describe('duration-balanced shard assignment', () => {
  const items = Array.from({ length: 40 }, (_, i) => ({ key: `f${i}.ts`, seconds: (i % 7) * 3 + (i === 5 ? 100 : 1) }));

  it('puts every file in exactly one of the shards', () => {
    const a = assignShards(items, 5);
    expect(a.size).toBe(items.length);
    for (const v of a.values()) {
      expect(v).toBeGreaterThanOrEqual(0);
      expect(v).toBeLessThan(5);
    }
  });

  it('does not depend on the order the files are listed in', () => {
    const a = assignShards(items, 5);
    const b = assignShards([...items].reverse(), 5);
    expect([...a.entries()].sort()).toEqual([...b.entries()].sort());
  });

  it('balances load: the heaviest shard is within the one largest file of the lightest', () => {
    const a = assignShards(items, 5);
    const load = new Array<number>(5).fill(0);
    for (const it of items) load[a.get(it.key)!] += it.seconds;
    expect(Math.max(...load) - Math.min(...load)).toBeLessThanOrEqual(Math.max(...items.map((i) => i.seconds)));
  });

  it('isolates one huge file on its own shard', () => {
    const a = assignShards([{ key: 'big', seconds: 500 }, ...Array.from({ length: 20 }, (_, i) => ({ key: `s${i}`, seconds: 10 }))], 3);
    const bigShard = a.get('big');
    expect([...a.entries()].filter(([, s]) => s === bigShard).map(([k]) => k)).toEqual(['big']);
  });

  it('spreads files that report 0 s evenly (the per-file overhead is not free)', () => {
    const zeros = Array.from({ length: 1000 }, (_, i) => ({ key: `z${i}.ts`, seconds: 0 }));
    const a = assignShards(zeros, 5);
    const counts = new Array<number>(5).fill(0);
    for (const v of a.values()) counts[v]++;
    expect(counts).toEqual([200, 200, 200, 200, 200]);
  });

  it('median of nothing is a harmless 1 and of an even list is the midpoint', () => {
    expect(median([])).toBe(1);
    expect(median([1, 3])).toBe(2);
  });

  it('the committed timings file parses and has real entries', () => {
    const t = loadTimings();
    expect(Object.keys(t).length).toBeGreaterThan(1000);
    expect(Object.values(t).every((s) => Number.isFinite(s) && s >= 0)).toBe(true);
  });

  it('the real sequencer partitions a file list across shards 1..N, new files included', async () => {
    const root = '/repo';
    const known = Object.keys(loadTimings());
    const specs = [...known, 'tests/verify-brand-new-file.ts'].map((f) => ({ moduleId: `${root}/${f}` }));
    const seen = new Map<string, number>();
    for (let index = 1; index <= 5; index++) {
      const seq = new ShardTimingSequencer({ config: { root, shard: { index, count: 5 } } } as never);
      for (const spec of await seq.shard(specs as never)) seen.set((spec as { moduleId: string }).moduleId, (seen.get((spec as { moduleId: string }).moduleId) ?? 0) + 1);
    }
    expect(seen.size).toBe(specs.length);
    expect([...seen.values()].every((n) => n === 1)).toBe(true);
  });

  it('throws on CI when there is no --shard, and when a spec has no string moduleId', async () => {
    const saved = process.env.CI;
    try {
      process.env.CI = 'true';
      const noShard = new ShardTimingSequencer({ config: { root: '/repo', shard: undefined } } as never);
      await expect(noShard.shard([{ moduleId: '/repo/a.ts' }] as never)).rejects.toThrow(/without a --shard/);
      const seq = new ShardTimingSequencer({ config: { root: '/repo', shard: { index: 1, count: 2 } } } as never);
      await expect(seq.shard([{ moduleId: '/repo/a.ts' }, { moduleId: undefined }] as never)).rejects.toThrow(/moduleId/);
      delete process.env.CI;
      expect(await noShard.shard([{ moduleId: '/repo/a.ts' }] as never)).toHaveLength(1); // off CI: the whole list, as before
    } finally {
      if (saved === undefined) delete process.env.CI; else process.env.CI = saved;
    }
  });
});
