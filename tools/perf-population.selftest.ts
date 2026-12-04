/**
 * Self-test for tools/lib/population.ts and the settle loop perf-world-reset uses (pure, no browser).
 * Usage: npx tsx tools/perf-population.selftest.ts   (exit 1 on a failed check)
 *
 * Mutation mode: PERF_POPULATION_MUTANT=no-gate makes `comparable` always agree; MUST exit nonzero. The normal run requires that.
 */
import { spawnSync } from 'node:child_process';
import { comparable as realComparable, fingerprint, matchesExpect, readPopulationJs, readPopulationTask, settleAndGate, settlePopulation, type Fingerprint, type PopObject } from './lib/population.ts';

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

  // Small expectations must be able to fail (review finding 4).
  const ex3 = { radiusM: 30, byWcid: { '77': 3 }, tolerancePct: 10 };
  const got0 = matchesExpect(fingerprint(crowd(40), C, 30), ex3);
  check('expect 3, got 0 fails', !got0.comparable && got0.reasons.some((r) => /wcid 77: 0 vs expected 3/.test(r)), JSON.stringify(got0.reasons));
  check('expect 3, got 2 fails (floor shrinks with the expectation)', !matchesExpect(fingerprint([...crowd(40), ...crowd(2, 77)], C, 30), ex3).comparable);
  check('expect 3, got 3 passes', matchesExpect(fingerprint([...crowd(40), ...crowd(3, 77)], C, 30), ex3).comparable);
  check('expect 100, got 97 passes (floor capped at 5, 3% inside 10%)', matchesExpect({ ...fp, byWcid: { '77': 97 } }, { radiusM: 30, byWcid: { '77': 100 }, tolerancePct: 10 }).comparable);
  const vanish = comparable(fingerprint([...base, ...crowd(3, 77)], C, 30), fp, 10, 5, [77]);
  check('comparable: an expected wcid going 3 -> 0 fails despite the floor of 5', !vanish.comparable && /wcid 77: 3 vs 0/.test(vanish.reasons.join()), JSON.stringify(vanish.reasons));
  check('comparable: the same 3 -> 0 is ignored when the wcid is not expected', comparable(fingerprint([...base, ...crowd(3, 77)], C, 30), fp, 10).comparable);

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

  // posHash flips on a half-metre edge between reads; the settle must still settle on counts.
  t = 0;
  const edge = (i: number) => fingerprint(base.map((o) => ({ ...o, x: o.x + (i % 2 ? 0.5 : 0.4) })), C, 30);
  let e = 0;
  const edgeRead = async () => edge(e++);
  check('fixture: the edge jitter does change the hash', edge(0).posHash !== edge(1).posHash);
  const s3 = await settlePopulation({ read: edgeRead, sleep: async (ms) => { t += ms; }, now: () => t, timeoutMs: 60_000 });
  check('half-metre-edge jitter still settles', s3.settled && s3.reads === 2, `reads ${s3.reads}`);

  // The page task: what it asks the page, and what it does with a bad reply.
  check('page expression reads the player and getAllObjects', /playerModel/.test(readPopulationJs()) && /getAllObjects/.test(readPopulationJs()) && /weenieClassId/.test(readPopulationJs()));
  let threw = false;
  try { await readPopulationTask({ evaluate: async () => null }); } catch { threw = true; }
  check('page task rejects a reply with no object list', threw);

  // settleAndGate: the shared settle + expectation gate (perf-world-reset, perf-ablate --settle-population).
  t = 0;
  const gatePage = (objs: PopObject[]) => ({ evaluate: async () => ({ center: C, objects: objs }), waitForTimeout: async (ms: number) => { t += ms; } });
  const expect40 = { radiusM: 30, byWcid: { '1234': 40, '143': 10 }, tolerancePct: 10 };
  const g1 = await settleAndGate(gatePage(base), expect40, { radiusM: 30, timeoutMs: 60_000, now: () => t });
  check('settleAndGate: a settled population within the expectation is ok', g1.ok && g1.settled && g1.reads === 2 && g1.fingerprint?.total === 50, JSON.stringify({ r: g1.reads, why: g1.reasons }));
  const g2 = await settleAndGate(gatePage(crowd(40)), expect40, { radiusM: 30, timeoutMs: 60_000, now: () => t });
  check('settleAndGate: a settled population outside the expectation is not ok and names the wcid', !g2.ok && g2.settled && /wcid 143: 0 vs expected 10/.test(g2.reasons.join()), JSON.stringify(g2.reasons));
  check('settleAndGate: no expectation means settled is enough', (await settleAndGate(gatePage(crowd(40)), undefined, { radiusM: 30, timeoutMs: 60_000, now: () => t })).ok);
  let flip = 0;
  const flappingPage = { evaluate: async () => ({ center: C, objects: crowd(10 + (flip++ % 2) * 20) }), waitForTimeout: async (ms: number) => { t += ms; } };
  t = 0;
  const g3 = await settleAndGate(flappingPage, undefined, { radiusM: 30, timeoutMs: 30_000, now: () => t });
  check('settleAndGate: a population that never settles is not ok', !g3.ok && !g3.settled && /did not settle within 30 s/.test(g3.reasons.join()), JSON.stringify(g3.reasons));

  if (!MUTANT) {
    const r = spawnSync('npx', ['tsx', process.argv[1]!], { encoding: 'utf8', timeout: 25_000, env: { ...process.env, PERF_POPULATION_MUTANT: 'no-gate' } });
    check('mutant no-gate makes the selftest fail', r.status === 1 && /FAIL spawn build-up/.test(r.stderr), `status ${r.status}`);
  }
}
main().then(() => {
  if (fail) { console.error(`${fail} check(s) failed`); process.exit(1); }
  console.log('population selftest passed');
}, (e) => { console.error(e); process.exit(1); });
