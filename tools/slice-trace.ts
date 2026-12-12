/**
 * slice-trace - cut a time slice out of a real trace (a perf-trace run's trace.json.gz) into a committed test fixture, with a meta file saying where it came from.
 *
 *   npx tsx tools/slice-trace.ts --in <trace.json[.gz]> --from-ms <n> --to-ms <n> --name <fixture name> [--out tests/fixtures/trace] [--source <text>]
 *
 * Times are ms after the trace's first event. What is kept is `sliceEvents` (tools/lib/trace-fixture-lib.ts): credential query parameters in any string are REDACTED (trace-redact.ts), nothing else is edited or synthesized. Offline: no browser, no game.
 */
import { mkdirSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { gzipSync } from 'node:zlib';
import { readTraceFile, summarizeTrace } from './lib/trace-summary.ts';
import { sliceEvents } from './lib/trace-fixture-lib.ts';

function arg(argv: string[], name: string): string | null { const i = argv.indexOf(name); return i >= 0 && i + 1 < argv.length ? argv[i + 1] : null; }

export function main(argv: string[]): number {
  const input = arg(argv, '--in'), from = Number(arg(argv, '--from-ms')), to = Number(arg(argv, '--to-ms')), name = arg(argv, '--name');
  if (!input || !name || !Number.isFinite(from) || !Number.isFinite(to) || to <= from) { console.error('usage: slice-trace --in <trace.json[.gz]> --from-ms <n> --to-ms <n> --name <fixture name> [--out dir] [--source text]'); return 64; }
  const out = resolve(arg(argv, '--out') ?? 'tests/fixtures/trace');
  const events = readTraceFile(input);
  let t0 = Infinity;
  for (const e of events) if (e.ph !== 'M' && e.ts > 0) t0 = Math.min(t0, e.ts);
  const kept = sliceEvents(events, t0 + from * 1000, t0 + to * 1000);
  mkdirSync(out, { recursive: true });
  const bytes = gzipSync(Buffer.from(JSON.stringify(kept)), { level: 9 });
  writeFileSync(join(out, `${name}.trace.json.gz`), bytes);
  const s = summarizeTrace(kept);
  writeFileSync(join(out, `${name}.meta.json`), JSON.stringify({
    name, kind: 'slice of a real trace, redacted (credential query parameters), otherwise unedited', generatedBy: 'tools/slice-trace.ts (sliceEvents in tools/lib/trace-fixture-lib.ts)', source: arg(argv, '--source') ?? 'a perf-trace run of the game',
    sliceMs: [from, to], originalEvents: events.length, keptEvents: kept.length, bytesGzip: bytes.length, frames: s.frames.count, callbacks: s.frames.callbackCount,
  }, null, 2) + '\n');
  console.log(`kept ${kept.length} of ${events.length} events, ${bytes.length} bytes gzip, ${s.frames.count} frames (${s.frames.callbackCount} callbacks)`);
  return 0;
}

if (process.argv[1] && /slice-trace\.ts$/.test(process.argv[1])) process.exit(main(process.argv.slice(2)));
