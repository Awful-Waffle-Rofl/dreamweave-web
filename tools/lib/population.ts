/**
 * population - the perf lab's world-population fingerprint (plan docs/superpowers/specs/2026-12-03-perf-lab-plan.md section 4, PR5).
 *
 * Server objects (spawns, NPCs, ground items) pile up across sessions and inflated one ratchet run's draws by 60%. A session records
 * the fingerprint of the objects around its scenario point; two sessions whose fingerprints are not `comparable` must not be compared.
 *
 * The fingerprint is pure: counts by wcid within a radius of a centre, plus a hash of the 1 m-rounded positions RELATIVE to the centre
 * (so the same crowd seen from two sessions hashes alike). `comparable` follows the perf-compare content gate (tools/perf-compare.ts
 * header): a row differs when its largest and smallest value differ by more than `tolerancePct` of the largest AND by `minAbs` or more
 * objects. The position hash is reported, never gating (a drudge that wandered 2 m is the same world).
 *
 * `readPopulationJs` is the page side: the raw list read from `__ac.serverObjectManager` the way deleteSpawnsNear reads it
 * (tools/lib/game-session.ts), positions in world metres (mesh x/z), centre = the player model.
 */
import { createHash } from 'node:crypto';

export interface PopObject { guid: number; wcid: number; x: number; z: number }
export interface PopRead { center: { x: number; z: number } | null; objects: PopObject[] }
export interface Fingerprint {
  radiusM: number;
  total: number;
  /** wcid (decimal string) -> count, keys in ascending numeric order. */
  byWcid: Record<string, number>;
  /** sha1 (first 16 hex) of the sorted "wcid:dx:dz" lines, dx/dz = 1 m-rounded offset from the centre. */
  posHash: string;
}

/** A page expression: the player's position and every server object the client holds (no radius cut; the pure side applies it). */
export function readPopulationJs(): string {
  return `(() => {
    const ac = window.__ac;
    const p = ac && ac.playerModel && ac.playerModel.position;
    const objects = [];
    const all = ac && ac.serverObjectManager && ac.serverObjectManager.getAllObjects && ac.serverObjectManager.getAllObjects();
    if (all) for (const [guid, o] of all) {
      const m = o && o.record && { x: o.record.pos[0], z: o.record.pos[2] };
      if (!m) continue;
      objects.push({ guid: guid >>> 0, wcid: o.weenieClassId, x: m.x, z: m.z });
    }
    return { center: p ? { x: p.x, z: p.z } : null, objects };
  })()`;
}

export interface EvalPage { evaluate(js: string): Promise<unknown> }
export async function readPopulationTask(page: EvalPage): Promise<PopRead> {
  const r = (await page.evaluate(readPopulationJs())) as PopRead;
  if (!r || !Array.isArray(r.objects)) throw new Error('readPopulationTask: the page returned no object list (is __ac.serverObjectManager there?)');
  return r;
}

/** Fingerprint of the objects within `radiusM` (inclusive, horizontal) of `center`. Pure and byte-stable. */
export function fingerprint(objects: readonly PopObject[], center: { x: number; z: number }, radiusM: number): Fingerprint {
  const counts = new Map<number, number>();
  const lines: string[] = [];
  let total = 0;
  for (const o of objects) {
    if (Math.hypot(o.x - center.x, o.z - center.z) > radiusM) continue;
    total++;
    counts.set(o.wcid, (counts.get(o.wcid) ?? 0) + 1);
    // Math.round(-0.4) is -0: normalise so "-0" never reaches the hash.
    const dx = Math.round(o.x - center.x) + 0;
    const dz = Math.round(o.z - center.z) + 0;
    lines.push(`${o.wcid}:${dx}:${dz}`);
  }
  lines.sort();
  const byWcid: Record<string, number> = {};
  for (const w of [...counts.keys()].sort((a, b) => a - b)) byWcid[String(w)] = counts.get(w)!;
  const posHash = createHash('sha1').update(lines.join('\n')).digest('hex').slice(0, 16);
  return { radiusM, total, byWcid, posHash };
}

export const DEFAULT_MIN_ABS = 5;

export interface Comparison {
  comparable: boolean;
  /** Human-readable rows that differ (empty when comparable). */
  reasons: string[];
  /** Informational: identical 1 m positions. */
  samePositions: boolean;
}

/**
 * Two fingerprints describe the same crowd within tolerance (see the header for the rule). CALLERS MUST pass the scenario's expected wcids
 * (`Object.keys(scenario.population.expect.byWcid)`) as `expectWcids`: without them a small expected population can vanish under the
 * absolute floor of `minAbs` and still read as comparable.
 */
export function comparable(a: Fingerprint, b: Fingerprint, tolerancePct: number, minAbs = DEFAULT_MIN_ABS, expectWcids: readonly (string | number)[] = []): Comparison {
  const mustHave = new Set(expectWcids.map(String));
  const reasons: string[] = [];
  if (a.radiusM !== b.radiusM) reasons.push(`radius differs (${a.radiusM} m vs ${b.radiusM} m)`);
  const differs = (x: number, y: number): boolean => {
    const big = Math.max(x, y);
    const d = Math.abs(x - y);
    return d >= minAbs && d > (tolerancePct / 100) * big;
  };
  if (differs(a.total, b.total)) reasons.push(`total ${a.total} vs ${b.total}`);
  for (const w of new Set([...Object.keys(a.byWcid), ...Object.keys(b.byWcid)])) {
    const x = a.byWcid[w] ?? 0;
    const y = b.byWcid[w] ?? 0;
    // A wcid the scenario expects must not vanish (or appear from nothing) just because the count is small.
    const gone = mustHave.has(w) && (x === 0) !== (y === 0);
    if (gone || differs(x, y)) reasons.push(`wcid ${w}: ${x} vs ${y}`);
  }
  return { comparable: reasons.length === 0, reasons, samePositions: a.posHash === b.posHash };
}

/** A scenario's `population.expect` (perf-scenario.ts) against a fingerprint: every EXPECTED wcid within its tolerance (other wcids are not judged). */
export function matchesExpect(fp: Fingerprint, expect: { radiusM: number; byWcid: Record<string, number>; tolerancePct: number }, minAbs = DEFAULT_MIN_ABS): Comparison {
  const reasons: string[] = [];
  if (fp.radiusM !== expect.radiusM) reasons.push(`radius differs (${fp.radiusM} m vs expected ${expect.radiusM} m)`);
  for (const [w, want] of Object.entries(expect.byWcid)) {
    const got = fp.byWcid[w] ?? 0;
    const d = Math.abs(got - want);
    // The absolute floor shrinks with the expectation (a count of 3 must not hide behind a floor of 5); an expected wcid that is absent always fails.
    const floor = Math.min(minAbs, Math.max(1, Math.ceil((want * expect.tolerancePct) / 100)));
    if ((want > 0 && got === 0) || (d >= floor && d > (expect.tolerancePct / 100) * Math.max(got, want))) reasons.push(`wcid ${w}: ${got} vs expected ${want}`);
  }
  return { comparable: reasons.length === 0, reasons, samePositions: false };
}

export interface SettleOpts {
  read: () => Promise<Fingerprint>;
  sleep: (ms: number) => Promise<void>;
  now?: () => number;
  /** Gap between reads, ms. */
  intervalMs?: number;
  /** Bounded wait, ms. */
  timeoutMs?: number;
  /** How many CONSECUTIVE equal reads end the wait (default 2). A caller that must not take "not streamed in yet" for "empty" asks for 3. */
  stable?: number;
}
export interface SettleResult { settled: boolean; fingerprint: Fingerprint | null; reads: number }

/**
 * Read until two consecutive fingerprints have equal counts (total and by wcid), or the wait runs out. The 1 m position hash is NOT part of
 * the test: an object standing on a half-metre edge flips its rounded cell between reads and would never settle.
 */
export async function settlePopulation(o: SettleOpts): Promise<SettleResult> {
  const now = o.now ?? Date.now;
  const deadline = now() + (o.timeoutMs ?? 120_000);
  const need = Math.max(2, o.stable ?? 2);
  let prev: Fingerprint | null = null;
  let reads = 0;
  let agree = 1;
  for (;;) {
    const fp = await o.read();
    reads++;
    agree = prev && prev.total === fp.total && JSON.stringify(prev.byWcid) === JSON.stringify(fp.byWcid) ? agree + 1 : 1;
    if (agree >= need) return { settled: true, fingerprint: fp, reads };
    prev = fp;
    if (now() >= deadline) return { settled: false, fingerprint: fp, reads };
    await o.sleep(o.intervalMs ?? 3000);
  }
}

export interface SettleGateOpts {
  /** Radius of the fingerprint, m (perf-world-reset: the scenario's population.expect.radiusM, else 60). */
  radiusM: number;
  timeoutMs: number;
  /** Gap between reads, ms. Default 3000. */
  intervalMs?: number;
  now?: () => number;
}
export interface SettleGateResult {
  /** True when the population settled AND (when the scenario states an expectation) matched it. */
  ok: boolean;
  settled: boolean;
  reads: number;
  fingerprint: Fingerprint | null;
  /** Why it failed: the settle timeout, or each wcid outside its expectation. Empty when ok. */
  reasons: string[];
}

/**
 * THE settle-and-expect gate that perf-world-reset and perf-ablate (--settle-population) share: read the population every few seconds until two
 * consecutive reads agree, then check the scenario's `population.expect` when it has one. A population that never settles, or settles outside the
 * expectation, is not ok.
 */
export async function settleAndGate(
  page: EvalPage & { waitForTimeout(ms: number): Promise<unknown> },
  expect: { radiusM: number; byWcid: Record<string, number>; tolerancePct: number } | undefined,
  o: SettleGateOpts,
): Promise<SettleGateResult> {
  const r = await settlePopulation({
    read: async () => { const p = await readPopulationTask(page); if (!p.center) throw new Error('no player position'); return fingerprint(p.objects, p.center, o.radiusM); },
    sleep: async (ms) => { await page.waitForTimeout(ms); },
    timeoutMs: o.timeoutMs, intervalMs: o.intervalMs, now: o.now,
  });
  if (!r.settled || !r.fingerprint) return { ok: false, settled: false, reads: r.reads, fingerprint: r.fingerprint, reasons: [`the population did not settle within ${o.timeoutMs / 1000} s`] };
  if (expect) {
    const m = matchesExpect(r.fingerprint, expect);
    if (!m.comparable) return { ok: false, settled: true, reads: r.reads, fingerprint: r.fingerprint, reasons: m.reasons };
  }
  return { ok: true, settled: true, reads: r.reads, fingerprint: r.fingerprint, reasons: [] };
}
