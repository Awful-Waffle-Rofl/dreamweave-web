/**
 * perf-lab (tools/perf-lab.ts, tools/lib/perf-lab-backlog.ts): the backlog validator, the ledger, the night runner's exit-code mapping and
 * time budget, and the report. No live stack: the child-process spawner and the clock are injected, and every file lives in a temp dir.
 */
import { mkdtempSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { BACKLOG_FILE, readBacklog, realNames, validateBacklog } from '../tools/lib/perf-lab-backlog.ts';
import {
  CANDIDATE_BUDGET_MIN, EXIT_CHECK_FAILED, ledgerCheck, ledgerDecide, main, parseUntil, readLedger, renderHtml, renderMarkdown, runNight, writeLedgerEntry, writeReport,
  type Clock, type LedgerEntry, type NightOptions, type SpawnResult, type Spawner,
} from '../tools/perf-lab.ts';

const tmps: string[] = [];
const tmp = (): string => { const d = mkdtempSync(join(tmpdir(), 'perf-lab-test-')); tmps.push(d); return d; };
afterAll(() => { for (const d of tmps) rmSync(d, { recursive: true, force: true }); });

const NAMES = { scenarios: ['town-40fps', 'holtburg-away', 'a'], ablations: ['objects.hidden', 'terrain.hidden'] };
const good = () => ({
  id: 'x-y', statement: 's', evidence: ['runs/a/ablate.json objects.hidden -1 ms'], fidelity: 'transparent', scenarios: ['town-40fps'], status: 'idea',
});
const file = (...entries: object[]) => ({ schema: 1, entries });

describe('backlog validator', () => {
  it('accepts a good entry and the committed backlog', () => {
    expect(validateBacklog(file(good()), NAMES)).toEqual([]);
    expect(validateBacklog(JSON.parse(readFileSync(BACKLOG_FILE, 'utf8')), realNames())).toEqual([]);
    expect(readBacklog().entries[0].id).toBe('town-object-draw-submit');
  });
  const bad = (patch: Record<string, unknown>, match: RegExp) => {
    const p = validateBacklog(file({ ...good(), ...patch }), NAMES);
    expect(p.join('\n')).toMatch(match);
  };
  it('rejects each rule', () => {
    bad({ id: 'Not Kebab' }, /kebab/);
    bad({ statement: '' }, /statement/);
    bad({ evidence: [] }, /evidence/);
    bad({ evidence: [''] }, /evidence/);
    bad({ fidelity: 'maybe' }, /fidelity/);
    bad({ scenarios: ['town-40fps', 'holtburg-away', 'a'] }, /at most 2/);
    bad({ scenarios: ['nope'] }, /unknown scenario/);
    bad({ scenarios: [] }, /scenarios/);
    bad({ screen: 'bogus' }, /screen/);
    bad({ status: 'later' }, /status/);
    bad({ status: 'queued' }, /queued needs a branch/);
    bad({ status: 'queued', branch: 'b' }, /queued needs a base/);
    bad({ extra: 1 }, /unknown key/);
    expect(validateBacklog(file(good(), good()), NAMES).join()).toMatch(/duplicate id/);
    expect(validateBacklog(file({ ...good(), status: 'queued', branch: 'b', base: 'c', screen: 'objects.hidden' }), NAMES)).toEqual([]);
  });
});

const entry = (over: Partial<LedgerEntry> = {}): LedgerEntry => ({
  id: 'e1', date: '2026-12-04', at: '2026-12-04T10:00:00.000Z', hypothesis: 'batch the object draws', evidence: ['ev'], branch: 'perf/x', pr: null, base: 'b', cand: 'c',
  result: null, label: 'l', verdict: 'neutral', perScenario: {}, decision: 'pending', reason: '', ...over,
});

describe('ledger', () => {
  it('check refuses shelved/rejected by id and by text, passes pending/accepted, and --retry --why prints the prior entry', () => {
    const dir = tmp();
    writeLedgerEntry(entry({ id: 'sh', decision: 'shelved', reason: 'no effect', hypothesis: 'merge the terrain meshes' }), dir);
    writeLedgerEntry(entry({ id: 'rj', decision: 'rejected', reason: 'pixels changed' }), dir);
    writeLedgerEntry(entry({ id: 'ok', decision: 'accepted' }), dir);
    writeLedgerEntry(entry({ id: 'pd' }), dir);
    expect(ledgerCheck('sh', { dir }).code).toBe(EXIT_CHECK_FAILED);
    expect(ledgerCheck('rj', { dir }).code).toBe(EXIT_CHECK_FAILED);
    expect(ledgerCheck('terrain MESHES', { dir }).code).toBe(EXIT_CHECK_FAILED);
    expect(ledgerCheck('ok', { dir }).code).toBe(0);
    expect(ledgerCheck('pd', { dir }).code).toBe(0);
    expect(ledgerCheck('never-seen', { dir }).code).toBe(0);
    const r = ledgerCheck('sh', { dir, retry: true, why: 'new approach' });
    expect(r.code).toBe(0);
    expect(r.message).toContain('no effect');
    expect(r.blocking[0].id).toBe('sh');
    expect(ledgerCheck('sh', { dir, retry: true }).code).not.toBe(0);
  });
  it('decide sets decision and reason on the newest entry for the id only', () => {
    const dir = tmp();
    writeLedgerEntry(entry({ at: '2026-12-03T10:00:00.000Z', date: '2026-12-03' }), dir);
    writeLedgerEntry(entry({ at: '2026-12-04T10:00:00.000Z' }), dir);
    expect(ledgerDecide('e1', 'rejected', 'worse', dir).code).toBe(0);
    const all = readLedger(dir).map((x) => x.entry);
    expect(all.map((e) => e.decision)).toEqual(['pending', 'rejected']);
    expect(all[1].reason).toBe('worse');
    expect(ledgerDecide('e1', 'pending', 'x', dir).code).toBe(64);
    expect(ledgerDecide('e1', 'accepted', ' ', dir).code).toBe(64);
    expect(ledgerDecide('zzz', 'accepted', 'r', dir).code).toBe(EXIT_CHECK_FAILED);
    expect(readdirSync(dir).filter((n) => n.endsWith('.tmp'))).toEqual([]);
  });
  it('a second entry the same day for one id gets its own file', () => {
    const dir = tmp();
    writeLedgerEntry(entry(), dir);
    writeLedgerEntry(entry(), dir);
    expect(readdirSync(dir).sort()).toEqual(['2026-12-04-e1-2.json', '2026-12-04-e1.json']);
  });
  it('the CLI maps ledger check to exit 3 and prints', async () => {
    const dir = tmp();
    writeLedgerEntry(entry({ decision: 'shelved', reason: 'r' }), dir);
    const lines: string[] = [];
    const code = await main(['ledger', 'check', 'e1'], { log: (s) => lines.push(s) }, { ledgerDir: dir });
    expect(code).toBe(3);
    expect(lines.join('\n')).toContain('refused');
    expect(await main(['ledger', 'check', 'e1', '--retry', '--why', 'again'], { log: () => {} }, { ledgerDir: dir })).toBe(0);
  });
});

// ------------------------------------------------------------------ night
function abResult(over: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    schema: 1, kind: 'ab', base: 'basesha', cand: 'candsha', verdict: 'improved', origin: 'http://localhost:3290',
    scenarios: {
      'town-40fps': {
        verdict: 'improved', reason: 'r', sessionsPerArm: 4, minDetectableMs: 0.8, decidedAtSessionsPerArm: 4,
        frame: { deltaMs: -3.21, ci95: [-4.1, -2.3], noiseFloorMs: 0.6 }, floor: { value: 0.6 },
        pixels: { diffPct: 0.01, aaFloorPct: 0.05, maskedPct: { base: 0, cand: 0 } },
      },
    },
    budget: { budgetMs: 2_100_000, spentMs: 1_200_000, stoppedBy: 'decided' }, interrupted: null, ...over,
  };
}

interface Rig { runsDir: string; ledgerDir: string; backlogFile: string; clock: Clock & { t: number }; calls: string[][]; o: NightOptions; spawn: Spawner; log: string[]; home: string }
function rig(entries: object[], script: (n: number, args: string[]) => { code: number; wallMin?: number; result?: object }, opts: Partial<NightOptions> = {}): Rig {
  const home = tmp();
  const runsDir = join(home, 'runs');
  const ledgerDir = join(home, 'ledger.d');
  const backlogFile = join(home, 'backlog.json');
  mkdirSync(runsDir, { recursive: true });
  writeFileSync(backlogFile, JSON.stringify({ schema: 1, entries }));
  const clock = { t: new Date(2026, 11, 4, 22, 0, 0).getTime(), now() { return new Date(this.t); }, sleep(ms: number) { this.t += ms; return Promise.resolve(); } };
  const calls: string[][] = [];
  const spawn: Spawner = (_cmd, args) => {
    const n = calls.push(args);
    const s = script(n, args);
    clock.t += (s.wallMin ?? 20) * 60_000;
    const label = args[args.indexOf('--label') + 1];
    if (s.result) { mkdirSync(join(runsDir, label), { recursive: true }); writeFileSync(join(runsDir, label, 'result.json'), JSON.stringify(s.result)); }
    return Promise.resolve<SpawnResult>({ code: s.code, tail: `tail of attempt ${n}` });
  };
  const o: NightOptions = { until: '07:00', dryRun: false, runsDir, maxCandidates: Infinity, skipWaitMin: 10, budgetMin: CANDIDATE_BUDGET_MIN, backlogFile, ledgerDir, ...opts };
  return { runsDir, ledgerDir, backlogFile, clock, calls, o, spawn, log: [], home };
}
const queued = (id: string, over: object = {}) => ({ ...good(), id, status: 'queued', branch: `perf/${id}`, base: 'origin/main', screen: 'objects.hidden', ...over });
const run = (r: Rig) => runNight(r.o, { spawn: r.spawn, clock: r.clock, log: (s) => r.log.push(s) });

describe('night', () => {
  it('exit 0 with improved: ledger entry written from result.json, backlog marked done, perf-ab args correct', async () => {
    const r = rig([queued('a1'), { ...good(), id: 'idea-only' }], () => ({ code: 0, result: abResult() }));
    const out = await run(r);
    expect(out.code).toBe(0);
    expect(r.calls).toHaveLength(1);
    expect(r.calls[0]).toEqual(['tsx', 'tools/perf-ab.ts', '--base', 'origin/main', '--cand', 'perf/a1', '--scenarios', 'town-40fps', '--label', 'night-2026-12-04-a1', '--screen', 'objects.hidden']);
    const [{ entry: e }] = readLedger(r.ledgerDir);
    expect(e).toMatchObject({ id: 'a1', verdict: 'improved', decision: 'pending', base: 'basesha', cand: 'candsha', result: 'runs/night-2026-12-04-a1/result.json', date: '2026-12-04' });
    expect(e.perScenario['town-40fps']).toMatchObject({ verdict: 'improved', deltaMs: -3.21, sessionsPerArm: 4 });
    expect(JSON.parse(readFileSync(r.backlogFile, 'utf8')).entries.map((x: { status: string }) => x.status)).toEqual(['done', 'idea']);
  });
  it('exit 10 then 0: waits skip-wait-min and retries the same candidate', async () => {
    const r = rig([queued('a1')], (n) => (n === 1 ? { code: 10, wallMin: 1 } : { code: 0, result: abResult() }));
    const t0 = r.clock.t;
    const out = await run(r);
    expect(r.calls).toHaveLength(2);
    expect(r.calls[0]).toEqual(r.calls[1]);
    expect(r.clock.t - t0).toBe((1 + 10 + 20) * 60_000);
    expect(readLedger(r.ledgerDir)[0].entry.verdict).toBe('improved');
    expect(out.recorded).toHaveLength(1);
  });
  it('exit 10 until the deadline: stops retrying in time, records nothing, leaves the entry queued', async () => {
    const r = rig([queued('a1'), queued('a2')], () => ({ code: 10, wallMin: 1 }));
    const out = await run(r);
    expect(out.stopped).toMatch(/preflight skip/);
    expect(readLedger(r.ledgerDir)).toHaveLength(0);
    expect(JSON.parse(readFileSync(r.backlogFile, 'utf8')).entries.map((x: { status: string }) => x.status)).toEqual(['queued', 'queued']);
    // every started attempt could still finish by 07:00
    const lastStart = r.clock.t - 1 * 60_000;
    expect(lastStart + CANDIDATE_BUDGET_MIN * 60_000).toBeLessThanOrEqual(new Date(2026, 11, 5, 7, 0).getTime() + 11 * 60_000);
    expect(r.calls.length).toBeGreaterThan(3);
    expect(r.calls.every((c) => c.includes('perf/a1'))).toBe(true);
  });
  it('exit 2 and exit 64 are recorded as verdict error with the exit code and log tail, then the run moves on', async () => {
    for (const code of [2, 64]) {
      const r = rig([queued('a1'), queued('a2')], (n) => (n === 1 ? { code } : { code: 0, result: abResult() }));
      const out = await run(r);
      expect(r.calls).toHaveLength(2);
      const es = readLedger(r.ledgerDir).map((x) => x.entry);
      expect(es[0]).toMatchObject({ id: 'a1', verdict: 'error', exitCode: code });
      expect(es[0].logTail).toContain('tail of attempt 1');
      expect(es[1].verdict).toBe('improved');
      expect(out.recorded).toHaveLength(2);
    }
  });
  it('exit 3 with a result.json records its verdict; exit 0 without one is an error', async () => {
    const r = rig([queued('a1'), queued('a2')], (n) => (n === 1 ? { code: 3, result: abResult({ verdict: 'not-comparable' }) } : { code: 0 }));
    await run(r);
    const es = readLedger(r.ledgerDir).map((x) => x.entry);
    expect(es[0].verdict).toBe('not-comparable');
    expect(es[1].verdict).toBe('error');
  });
  it('never starts a candidate whose budget would overrun --until', async () => {
    const r = rig([queued('a1'), queued('a2')], () => ({ code: 0, result: abResult(), wallMin: 20 }), { until: '22:50' });
    const out = await run(r);
    expect(r.calls).toHaveLength(1);
    expect(out.stopped).toMatch(/would overrun --until/);
    expect(JSON.parse(readFileSync(r.backlogFile, 'utf8')).entries.map((x: { status: string }) => x.status)).toEqual(['done', 'queued']);
    const none = rig([queued('a1')], () => ({ code: 0, result: abResult() }), { until: '22:30' });
    await run(none);
    expect(none.calls).toHaveLength(0);
  });
  it('skips shelved/rejected entries unless retryWhy is set; --max-candidates caps the run', async () => {
    const r = rig([queued('a1'), queued('a2'), queued('a3', { retryWhy: 'new idea' })], () => ({ code: 0, result: abResult() }));
    writeLedgerEntry(entry({ id: 'a1', decision: 'shelved', reason: 'dead' }), r.ledgerDir);
    writeLedgerEntry(entry({ id: 'a3', decision: 'rejected', reason: 'dead' }), r.ledgerDir);
    await run(r);
    expect(r.calls.map((c) => c[c.indexOf('--cand') + 1])).toEqual(['perf/a2', 'perf/a3']);
    const capped = rig([queued('a1'), queued('a2')], () => ({ code: 0, result: abResult() }), { maxCandidates: 1 });
    await run(capped);
    expect(capped.calls).toHaveLength(1);
  });
  it('--dry-run prints candidates, order and estimated end, and spawns nothing', async () => {
    const r = rig([queued('a1'), queued('a2')], () => ({ code: 0, result: abResult() }), { dryRun: true });
    const out = await run(r);
    expect(r.calls).toHaveLength(0);
    expect(out.spawned).toBe(0);
    expect(out.plan.map((p) => p.id)).toEqual(['a1', 'a2']);
    expect(r.log.join('\n')).toMatch(/2 candidate\(s\), est\. end 2026-12-04 23:10/);
    expect(existsSync(r.ledgerDir)).toBe(false);
    expect(JSON.parse(readFileSync(r.backlogFile, 'utf8')).entries[0].status).toBe('queued');
  });
  it('parseUntil picks the next local occurrence', () => {
    const now = new Date(2026, 11, 4, 22, 0);
    expect(parseUntil('07:00', now).getTime()).toBe(new Date(2026, 11, 5, 7, 0).getTime());
    expect(parseUntil('23:30', now).getTime()).toBe(new Date(2026, 11, 4, 23, 30).getTime());
    expect(() => parseUntil('7pm', now)).toThrow();
  });
});

// ------------------------------------------------------------------ report
describe('report', () => {
  it('writes md and one self-contained html; md ends with the exact Choices lines; no external fetches', async () => {
    const r = rig([queued('a1'), queued('a2')], (n) => (n === 1 ? { code: 0, result: abResult() } : { code: 2 }));
    await run(r);
    // PNGs: three present, only two may be inlined
    const png = join(r.runsDir, 'night-2026-12-04-a1', 'png');
    mkdirSync(png, { recursive: true });
    const tiny = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==', 'base64');
    for (const n of ['base-0-town-40fps.png', 'cand-0-town-40fps.png', 'cand-1-town-40fps.png']) writeFileSync(join(png, n), tiny);
    ledgerDecide('a2', 'shelved', 'broken harness', r.ledgerDir);
    const nightsDir = join(r.home, 'nights');
    const rep = writeReport('2026-12-04', { ledgerDir: r.ledgerDir, runsDir: r.runsDir, nightsDir });
    expect(rep.cards).toBe(2);
    const md = readFileSync(join(nightsDir, '2026-12-04.md'), 'utf8');
    const html = readFileSync(join(nightsDir, '2026-12-04.html'), 'utf8');
    expect(md.trimEnd().split('\n').pop()).toBe('- a1: improved -3.21 ms (ci95 [-4.10, -2.30]); Choices: Accept | Reject');
    expect(md).not.toMatch(/- a2: .*Choices/);
    expect(md).toContain('minDetectableMs 0.80');
    expect(html).not.toMatch(/(src|href)\s*=\s*["']?https?:/i);
    expect(html).not.toMatch(/url\(\s*["']?https?:/i);
    expect((html.match(/<img /g) ?? []).length).toBe(2);
    expect(html).toContain('data:image/png;base64,');
    expect(html).toContain('minDetectableMs');
    expect(html).toContain('stopped by decided');
    expect(html).toContain('identical within the A/A floor');
  });
  it('a neutral card says what effect size the run could resolve; text is escaped', () => {
    const e = entry({ verdict: 'neutral', hypothesis: '<script>x</script>', perScenario: { 'town-40fps': { verdict: 'neutral', deltaMs: 0.1, ci95: [-0.5, 0.7], minDetectableMs: 1.25, sessionsPerArm: 6 } } });
    const cards = [{ entry: e, result: null, pngs: [] }];
    const html = renderHtml('2026-12-04', cards);
    expect(html).toContain('could resolve effects of about 1.25 ms or more');
    expect(html).toContain('NOT ruled out');
    expect(html).not.toContain('<script>');
    expect(renderMarkdown('2026-12-04', cards)).toContain('- e1: neutral 0.10 ms (ci95 [-0.50, 0.70]); Choices: Accept | Reject');
  });
});
