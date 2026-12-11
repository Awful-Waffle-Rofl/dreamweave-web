/**
 * Measurements for a camera clip over a fixed sample: a checksum of every distance (so a refactor can be shown to leave
 * every answer identical), the per-clip time (mean, p99) and the heap bytes allocated per clip.
 *
 * The heap figure is `process.memoryUsage().heapUsed` over small batches of clips, keeping only batches that saw no
 * scavenge (a drop means a GC ran inside the batch). It is an estimate, good for comparing two builds on one machine,
 * not an exact byte count; a clip that allocates nothing reads close to 0.
 */
import { createHash } from 'node:crypto';

export interface ClipStats { checksum: string; clips: number; meanMs: number; p99Ms: number; bytesPerClip: number; line: string }

/** Distances are rounded to 1e-9 m before hashing: identical arithmetic gives identical text, and a platform's last-bit noise does not. */
export function clipStats(label: string, n: number, run: (i: number) => number): ClipStats {
  const hash = createHash('sha1');
  const ms: number[] = new Array(n);
  for (let i = 0; i < n; i++) {
    const t0 = performance.now();
    const d = run(i);
    ms[i] = performance.now() - t0;
    hash.update(`${d.toFixed(9)};`);
  }
  const sorted = ms.slice().sort((a, b) => a - b);
  const meanMs = ms.reduce((a, b) => a + b, 0) / Math.max(1, n);
  const p99Ms = sorted[Math.floor(sorted.length * 0.99)] ?? 0;
  // Heap pass over the first clips (already warm): batches of 8 with no scavenge inside.
  const BATCH = 8;
  let bytes = 0, counted = 0;
  const limit = Math.min(n, 16000);
  for (let i = 0; i + BATCH <= limit; i += BATCH) {
    const before = process.memoryUsage().heapUsed;
    for (let k = 0; k < BATCH; k++) run(i + k);
    const delta = process.memoryUsage().heapUsed - before;
    if (delta >= 0) { bytes += delta; counted += BATCH; }
  }
  const bytesPerClip = counted > 0 ? bytes / counted : NaN;
  const checksum = hash.digest('hex');
  const line = `[clip-stats ${label}] clips ${n} checksum ${checksum} mean ${meanMs.toFixed(3)} ms p99 ${p99Ms.toFixed(3)} ms heap ${bytesPerClip.toFixed(0)} B/clip (${counted} clips sampled)`;
  process.stderr.write(`${line}\n`);
  return { checksum, clips: n, meanMs, p99Ms, bytesPerClip, line };
}
