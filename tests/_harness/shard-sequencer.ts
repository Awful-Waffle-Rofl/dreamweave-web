/**
 * Vitest sequencer that splits the suite across `--shard=i/N` jobs by DURATION instead of by file count.
 *
 * Vitest's default `shard()` hashes each file path and cuts the sorted list into equal-sized slices, so a shard's
 * time is whatever its files happen to cost (one shard took 249 s while the rest took 64-113 s). This one reads
 * measured per-file seconds from tests/_harness/shard-timings.json and assigns files greedily, slowest first, to
 * the currently lightest shard (longest-processing-time rule). Every shard job computes the same assignment from
 * the same file list and the same committed timings, so the shards are disjoint and together cover every file.
 *
 * A file missing from the timings (new since the last regeneration) gets the median of the known files, so it
 * lands somewhere sensible and never breaks the split. Regenerate with tools/ci-shard-timings.mjs (its header
 * says how). Files that are listed in the timings but no longer exist are ignored.
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { BaseSequencer } from 'vitest/node';

export const TIMINGS_FILE = join(dirname(fileURLToPath(import.meta.url)), 'shard-timings.json');

export function loadTimings(file = TIMINGS_FILE): Record<string, number> {
  try {
    return (JSON.parse(readFileSync(file, 'utf8')) as { files?: Record<string, number> }).files ?? {};
  } catch {
    return {}; // no timings: every file counts the same, which degrades to a file-count split
  }
}

export function median(values: number[]): number {
  if (!values.length) return 1;
  const s = [...values].sort((a, b) => a - b);
  const m = s.length >> 1;
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
}

/**
 * Fixed cost of simply having a file in a shard (transform + import + worker hand-off), in the same units as the
 * timings (the JSON reporter's per-file seconds). The reporter's per-file time leaves it out, so without it the ~1200
 * files that report ~0 s all looked free and piled onto ONE shard (first CI run: 1368 files and 280 s there against
 * 164 files and 89-154 s on the others). Fit from that run: a shard's test step is about 0.5 x its summed file seconds
 * + 0.15 s per file, i.e. 0.3 file-seconds per file.
 */
export const PER_FILE_OVERHEAD_SECONDS = 0.3;

/**
 * Greedy longest-processing-time split of `items` into `count` bins. Returns the bin (0-based) of each item's index.
 * Ties break on the file key so the result is deterministic whatever order vitest lists the files in.
 */
export function assignShards(items: { key: string; seconds: number }[], count: number): Map<string, number> {
  const order = [...items].sort((a, b) => b.seconds - a.seconds || (a.key < b.key ? -1 : a.key > b.key ? 1 : 0));
  const load = new Array<number>(count).fill(0);
  const out = new Map<string, number>();
  for (const it of order) {
    let best = 0;
    for (let i = 1; i < count; i++) if (load[i] < load[best]) best = i;
    load[best] += it.seconds + PER_FILE_OVERHEAD_SECONDS;
    out.set(it.key, best);
  }
  return out;
}

export default class ShardTimingSequencer extends BaseSequencer {
  async shard(files: Parameters<BaseSequencer['shard']>[0]): ReturnType<BaseSequencer['shard']> {
    const { root, shard } = this.ctx.config;
    // On CI a missing --shard would silently run the whole suite in every shard job (or none of the split's guarantees):
    // fail loudly instead of returning the full list.
    if (!shard) {
      if (process.env.CI) throw new Error('shard-sequencer: shard() called without a --shard value on CI');
      return [...files];
    }
    for (const spec of files) {
      if (typeof (spec as { moduleId?: unknown }).moduleId !== 'string') throw new Error('shard-sequencer: a test specification has no string moduleId');
    }
    const timings = loadTimings();
    const fallback = median(Object.values(timings));
    const keyOf = (spec: { moduleId: string }) => relative(root, spec.moduleId).replace(/\\/g, '/');
    const assignment = assignShards(
      files.map((spec) => ({ key: keyOf(spec), seconds: timings[keyOf(spec)] ?? fallback })),
      shard.count,
    );
    const mine = files.filter((spec) => assignment.get(keyOf(spec)) === shard.index - 1);
    // tools/ci-report.mjs compares what each shard actually ran with this plan (total files listed, files assigned here).
    const plan = process.env.ACJS_SHARD_PLAN_FILE;
    // Written once and the variable then removed: a test that spawns its own `vitest --shard` would otherwise inherit
    // it and overwrite this shard's plan (seen on CI: shard 3's plan was a child run's 5/5 with 2027 files).
    if (plan && !existsSync(plan)) {
      delete process.env.ACJS_SHARD_PLAN_FILE;
      mkdirSync(dirname(plan), { recursive: true });
      writeFileSync(plan, JSON.stringify({ index: shard.index, count: shard.count, total: files.length, mine: mine.length }));
    }
    return mine;
  }
}
