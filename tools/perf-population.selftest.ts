/**
 * Self-test for tools/lib/population.ts and the settle loop perf-world-reset uses (pure, no browser).
 * Usage: npx tsx tools/perf-population.selftest.ts   (exit 1 on a failed check)
 *
 * Mutation mode: PERF_POPULATION_MUTANT=no-gate makes `comparable` always agree; MUST exit nonzero. The normal run requires that.
 */
import { spawnSync } from 'node:child_process';
import { comparable as realComparable, fingerprint, matchesExpect, readPopulationJs, readPopulationTask, settlePopulation, type Fingerprint, type PopObject } from './lib/population.ts';

setTimeout(() => { console.error('selftest watchdog: still running after 30 s'); process.exit(1); }, 30_000).unref();
const MUTANT = process.env.PERF_POPULATION_MUTANT ?? '';
if (MUTANT && MUTANT !== 'no-gate') { console.error(`unknown PERF_POPULATION_MUTANT ${MUTANT}`); process.exit(2); }
const comparable: typeof realComparable = MUTANT === 'no-gate' ? () => ({ comparable: true, reasons: [], samePositions: true }) : realComparable;

let fail = 0;
const check = (name: string, ok: boolean, detail = '') => { if (!ok) { fail++; console.error(`FAIL ${name} ${detail}`); } else console.log(`ok   ${name} ${detail}`); };

const C = { x: 100, z: 200 };
const crowd = (n: number, wcid = 1234, dx = 0): PopObject[] => Array.from({ length: n }, (_, i) => ({ guid: 0x80000000 + i, wcid, x: C.x + (i % 10) + dx, z: C.z + Math.floor(i / 10) }));

async function main(): Promise<void> {
  const base = [...crowd(40), ...crowd(10, 143)];
  const fp = fingerprint(base, C, 30);
  check('counts by wcid', fp.total === 50 && fp.byWcid['1234'] === 40 && fp.byWcid['143'] === 10, JSON.stringify(fp.byWcid));
  check('wcid keys ascend numerically', Object.keys(fp.byWcid).join(',') === '143,1234');
  check('byte-stable: shuffled input, same bytes', JSON.stringify(fingerprint([...base].reverse(), C, 30)) === JSON.stringify(fp));
  check('byte-stable: pinned literal hash', fp.posHash === 'ca6a009506821c70', fp.posHash);
  check('position-in-space invariant (same crowd, other centre)', fingerprint(base.map((o) => ({ ...o, x: o.x + 500, z: o.z - 70 })), { x: 600, z: 130 }, 30).posHash === fp.posHash);
  check('radius cut: far objects ignored', fingerprint([...base, { guid: 1, wcid: 9, x: C.x + 500, z: C.z }], C, 30).total === 50);
  check('radius cut is inclusive', fingerprint([{ guid: 1, wcid: 9, x: C.x + 30, z: C.z }], C, 30).total === 1);
  check('sub-metre jitter keeps the hash', fingerprint(base.map((o) => ({ ...o, x: o.x + 0.2 })), C, 30).posHash === fp.posHash);
  check('a moved object changes the hash', fingerprint(base.map((o, i) => (i === 0 ? { ...o, x: o.x + 3 } : o)), C, 30).posHash !== fp.posHash);
  check('empty population', fingerprint([], C, 30).total === 0);

  const same = comparable(fp, fingerprint(base, C, 30), 10);
  check('identical is comparable', same.comparable && same.samePositions);
  const wander = comparable(fp, fingerprint(base.map((o, i) => (i === 0 ? { ...o, x: o.x + 3 } : o)), C, 30), 10);
  check('a wandered object is comparable, positions differ', wander.comparable && !wander.samePositions);
  const small = comparable(fp, fingerprint([...base, ...crowd(4, 77)], C, 30), 5);
  check('4 extra objects stay under the absolute floor', small.comparable, JSON.stringify(small.reasons));
  const piled = comparable(fp, fingerprint([...base, ...crowd(30, 19257)], C, 30), 10);
  check('spawn build-up (+30 drudges) is NOT comparable', !piled.comparable && piled.reasons.some((r) => /wcid 19257: 0 vs 30/.test(r)), JSON.stringify(piled.reasons));
  const drift = comparable(fp, fingerprint([...crowd(30), ...crowd(10, 143)], C, 30), 10);
  check('40 -> 30 of one wcid is NOT comparable at 10%', !drift.comparable && drift.reasons.some((r) => /wcid 1234: 40 vs 30/.test(r)), JSON.stringify(drift.reasons));
  const loose = comparable(fp, fingerprint([...crowd(30), ...crowd(10, 143)], C, 30), 40);
  check('same pair is comparable at 40%', loose.comparable);
  check('different radius is not comparable', !comparable(fp, fingerprint(base, C, 40), 10).comparable);

  const ex = { radiusM: 30, byWcid: { '1234': 40, '143': 10 }, tolerancePct: 10 };
  check('matchesExpect: the base crowd', matchesExpect(fp, ex).comparable);
  check('matchesExpect: missing wcid fails', !matchesExpect(fingerprint(crowd(40), C, 30), ex).comparable);

  // Settle loop on stubbed reads.
  let t = 0;
  const seq = (fps: Fingerprint[]) => { let i = 0; return async () => fps[Math.min(i++, fps.length - 1)]!; };
  const other = fingerprint([...base, ...crowd(30, 5)], C, 30);
  const s1 = await settlePopulation({ read: seq([other, fp, fp]), sleep: async (ms) => { t += ms; }, now: () => t, timeoutMs: 60_000 });
  check('settles on two equal reads', s1.settled && s1.reads === 3, JSON.stringify({ r: s1.reads }));
  t = 0;
  let k = 0;
  const flapping = async () => fingerprint(crowd(10 + (k++ % 2) * 20), C, 30);
  const s2 = await settlePopulation({ read: flapping, sleep: async (ms) => { t += ms; }, now: () => t, intervalMs: 3000, timeoutMs: 30_000 });
  check('never settles -> bounded, settled false', !s2.settled && s2.reads > 2 && s2.reads < 20, `reads ${s2.reads}`);

  // The page task: what it asks the page, and what it does with a bad reply.
  check('page expression reads the player and getAllObjects', /playerModel/.test(readPopulationJs()) && /getAllObjects/.test(readPopulationJs()) && /weenieClassId/.test(readPopulationJs()));
  let threw = false;
  try { await readPopulationTask({ evaluate: async () => null }); } catch { threw = true; }
  check('page task rejects a reply with no object list', threw);

  if (!MUTANT) {
    const r = spawnSync('npx', ['tsx', process.argv[1]!], { encoding: 'utf8', timeout: 25_000, env: { ...process.env, PERF_POPULATION_MUTANT: 'no-gate' } });
    check('mutant no-gate makes the selftest fail', r.status === 1 && /FAIL spawn build-up/.test(r.stderr), `status ${r.status}`);
  }
}
main().then(() => {
  if (fail) { console.error(`${fail} check(s) failed`); process.exit(1); }
  console.log('population selftest passed');
}, (e) => { console.error(e); process.exit(1); });
