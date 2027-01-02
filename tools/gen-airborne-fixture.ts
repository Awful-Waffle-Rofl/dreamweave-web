/**
 * Builds tests/fixtures/airborne/retail-jumps.json.gz from a recorded jump batch: the scenarios (JSON array) and the
 * physics harness's per-tick results (JSON lines, 30 Hz, `i` 0 the start after placement). Holds positions and
 * velocities at the start only. The same input gives a byte-identical file.
 *
 *   npx tsx tools/gen-airborne-fixture.ts <batch.json> <results.jsonl> [out.json.gz]
 */
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { gzipSync } from 'node:zlib';

interface Scenario { name: string; cell: string; objects?: { setup: string; state: string; x: number; y: number; z: number }[] }
interface Tick { s: string; i: number; x: number; y: number; z: number; vx: number; vy: number; vz: number; walkable: boolean; cn: number[] | null; summary?: unknown }

/** Scenarios taken from each family, spread evenly over it: about 60 in all. */
const PER_FAMILY: [RegExp, number][] = [[/^ceil-/, 5], [/^roof-steep-/, 4], [/^roof-walk-/, 3], [/^stone-/, 3]];
/** Recorded with a start that was moved, so the flight is not the scenario's. */
const LEFT_OUT = new Set(['roof-steep-a9b4-6', 'roof-steep-a9b4-19']);
/** Also taken: every jump the replay test names (it differs from the recording), so that it is pinned there. */
const ALSO = [
  'ceil-0286-13', 'ceil-0286-19', 'ceil-a9b4-3',
  'roof-steep-a9b4-9', 'roof-steep-a9b4-16', 'roof-steep-c6a9-1', 'roof-steep-c6a9-13',
];
const EVERY = 3;

const [batchPath, resultsPath, outArg] = process.argv.slice(2);
if (!batchPath || !resultsPath) {
  console.error('usage: tsx tools/gen-airborne-fixture.ts <batch.json> <results.jsonl> [out.json.gz]');
  process.exit(2);
}
const out = resolve(outArg ?? 'tests/fixtures/airborne/retail-jumps.json.gz');

const batch = JSON.parse(readFileSync(batchPath, 'utf8')) as Scenario[];
const ticks = new Map<string, Tick[]>();
for (const line of readFileSync(resultsPath, 'utf8').split('\n')) {
  if (!line.trim()) continue;
  const t = JSON.parse(line) as Tick;
  if (t.summary || t.i === undefined) continue;
  let list = ticks.get(t.s);
  if (!list) ticks.set(t.s, list = []);
  list.push(t);
}

const families = new Map<string, Scenario[]>();
for (const s of batch) {
  if (LEFT_OUT.has(s.name) || !ticks.has(s.name)) continue;
  // "stone-run-1.2" and "ceil-01d2-7" are variant 1.2 / 7 of "stone-run" / "ceil-01d2".
  const family = s.name.replace(/-[\d.]+$/, '');
  families.set(family, [...(families.get(family) ?? []), s]);
}

const at = (t: Tick): [number, number, number, number] => [t.i, t.x, t.y, t.z];
const jumps = [...families].flatMap(([family, all]) => {
  const want = Math.min(all.length, PER_FAMILY.find(([re]) => re.test(family))?.[1] ?? 0);
  const spread = Array.from({ length: want }, (_, k) => all[Math.floor((k * all.length) / want)]);
  return [...spread, ...all.filter((s) => ALSO.includes(s.name) && !spread.includes(s))].map((s) => {
    const r = ticks.get(s.name)!;
    const down = r.find((t) => t.i > 0 && t.walkable);
    const end = down ?? r[r.length - 1];
    // On the way down only: the recording runs on along the ground, and its hits there are not the flight's.
    const hit = r.find((t) => t.cn && t.i <= end.i);
    const a = r[0];
    return {
      name: s.name, family, cell: s.cell,
      start: [a.x, a.y, a.z, a.vx, a.vy, a.vz],
      objects: s.objects?.map((o) => ({ setup: Number(o.setup), state: Number(o.state), x: o.x, y: o.y, z: o.z })),
      firstHit: hit ? at(hit) : null,
      touchdown: down ? at(down) : null,
      end: at(end),
      path: r.filter((t) => t.i % EVERY === 0 && t.i <= end.i).map((t) => [t.x, t.y, t.z]),
    };
  });
});

const gz = gzipSync(Buffer.from(JSON.stringify({ hz: 30, every: EVERY, jumps })), { level: 9 });
// The header's modification time and operating system differ between machines.
gz.writeUInt32LE(0, 4);
gz[9] = 255;
mkdirSync(dirname(out), { recursive: true });
writeFileSync(out, gz);
const absent = ALSO.filter((n) => !jumps.some((j) => j.name === n));
if (absent.length) throw new Error(`named jumps not in the recording: ${absent.join(', ')}`);
console.log(`${jumps.length} jumps of ${families.size} families, ${gz.length} bytes -> ${out}`);
