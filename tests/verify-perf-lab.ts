/**
 * perf-lab (tools/perf-lab.ts, tools/lib/perf-lab-backlog.ts): the backlog validator, the ledger, the night runner's exit-code mapping and
 * time budget, and the report. No live stack: the child-process spawner and the clock are injected, and every file lives in a temp dir.
 */
import { copyFileSync, mkdtempSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync, existsSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, afterEach, describe, expect, it, vi } from 'vitest';
import { formatBacklog, writeBacklogAtomic, type BacklogEntry } from '../tools/lib/perf-lab-backlog.ts';
import { BACKLOG_FILE, readBacklog, realNames, validateBacklog } from '../tools/lib/perf-lab-backlog.ts';
import {
  CANDIDATE_BUDGET_MIN, EXIT_CHECK_FAILED, EXIT_USAGE, nightIdleOverrideRefusal, planFloors, spawnTimeoutMs, ledgerFromRun, realSpawner, shutdownOnSignal, resetShutdownForTest, isShuttingDown, shutdownCode, ledgerCheck, ledgerBacklogCheck, EXIT_ALREADY_FILED, ledgerDecide, main, parseUntil, readLedger, renderHtml, renderMarkdown, runNight, writeLedgerEntry, writeReport,
  type Clock, type LedgerEntry, type NightOptions, type SpawnResult, type Spawner,
} from '../tools/perf-lab.ts';

afterEach(() => resetShutdownForTest());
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
    expect(readBacklog().entries.length).toBeGreaterThan(0); // the committed queue changes nightly: pin validity, not its contents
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

describe('ledger check also reads the backlog', () => {
  const bEntry = (over: Partial<BacklogEntry>): BacklogEntry => ({
    id: 'b1', statement: 'cull far animated parts', evidence: ['ev'], fidelity: 'transparent', scenarios: ['town-40fps'], screen: 'objects.hidden',
    status: 'idea', ...over,
  });
  const backlog = (entries: BacklogEntry[]): string => {
    const f = join(tmp(), 'backlog.json');
    writeBacklogAtomic({ schema: 1, entries }, f);
    return f;
  };
  it('a backlog-only shelved entry blocks with 3 and --retry --why passes it', () => {
    const backlogFile = backlog([bEntry({ id: 'bs', status: 'shelved', pr: 'o/r#1' })]);
    const dir = tmp();
    const r = ledgerBacklogCheck('bs', { dir, backlogFile });
    expect(r.code).toBe(EXIT_CHECK_FAILED);
    expect(r.message).toContain('shelved');
    expect(r.message).toContain('o/r#1');
    expect(ledgerBacklogCheck('cull FAR', { dir, backlogFile }).code).toBe(EXIT_CHECK_FAILED);
    expect(ledgerBacklogCheck('cull FAR', { dir, backlogFile, exact: true }).code).toBe(0);
    expect(ledgerBacklogCheck('bs', { dir, backlogFile, retry: true }).code).toBe(EXIT_USAGE);
    expect(ledgerBacklogCheck('bs', { dir, backlogFile, retry: true, why: 'new data' }).code).toBe(0);
  });
  it('a backlog-only queued, idea or done entry reports as already filed (4) with status, branch and PR', () => {
    const backlogFile = backlog([bEntry({ id: 'bq', status: 'queued', branch: 'origin/perf/bq', base: 'abc' }), bEntry({ id: 'bi', statement: 'other' }), bEntry({ id: 'bd', statement: 'other2', status: 'done', pr: 'o/r#2' })]);
    const dir = tmp();
    const q = ledgerBacklogCheck('bq', { dir, backlogFile });
    expect(q.code).toBe(EXIT_ALREADY_FILED);
    expect(q.message).toContain('queued');
    expect(q.message).toContain('origin/perf/bq');
    expect(ledgerBacklogCheck('bi', { dir, backlogFile }).code).toBe(EXIT_ALREADY_FILED);
    expect(ledgerBacklogCheck('bd', { dir, backlogFile }).message).toContain('o/r#2');
  });
  it('ledger-only results are unchanged, and no match anywhere is ok', () => {
    const dir = tmp();
    const backlogFile = backlog([bEntry({ id: 'other' })]);
    writeLedgerEntry(entry({ id: 'sh', decision: 'shelved', reason: 'no effect' }), dir);
    writeLedgerEntry(entry({ id: 'ok', decision: 'accepted' }), dir);
    expect(ledgerBacklogCheck('sh', { dir, backlogFile }).code).toBe(EXIT_CHECK_FAILED);
    expect(ledgerBacklogCheck('sh', { dir, backlogFile, retry: true, why: 'w' }).code).toBe(0);
    expect(ledgerBacklogCheck('ok', { dir, backlogFile }).code).toBe(0);
    const none = ledgerBacklogCheck('never-seen', { dir, backlogFile });
    expect(none.code).toBe(0);
    expect(none.message).toBe('ok: no prior entry');
    expect(ledgerBacklogCheck(' ', { dir, backlogFile }).code).toBe(EXIT_USAGE);
  });
  it('an id in both: a rejected ledger entry plus a shelved backlog entry shows both and blocks; accepted ledger plus done backlog is filed', () => {
    const dir = tmp();
    writeLedgerEntry(entry({ id: 'both', decision: 'rejected', reason: 'pixels changed' }), dir);
    writeLedgerEntry(entry({ id: 'acc', decision: 'accepted' }), dir);
    const backlogFile = backlog([bEntry({ id: 'both', status: 'shelved', pr: 'o/r#3' }), bEntry({ id: 'acc', statement: 'x', status: 'done', pr: 'o/r#4' })]);
    const r = ledgerBacklogCheck('both', { dir, backlogFile });
    expect(r.code).toBe(EXIT_CHECK_FAILED);
    expect(r.message).toContain('pixels changed');
    expect(r.message).toContain('o/r#3');
    expect(ledgerBacklogCheck('both', { dir, backlogFile, retry: true, why: 'w' }).code).toBe(0);
    const a = ledgerBacklogCheck('acc', { dir, backlogFile });
    expect(a.code).toBe(EXIT_ALREADY_FILED);
    expect(a.message).toContain('o/r#4');
  });
  it('an unreadable or malformed backlog.json fails the gate loudly instead of passing it', () => {
    const dir = tmp();
    const bad = join(tmp(), 'backlog.json');
    writeFileSync(bad, '{bad');
    const noEntries = join(tmp(), 'backlog.json');
    writeFileSync(noEntries, '{"schema":1}');
    for (const f of [bad, noEntries, join(tmp(), 'missing.json')]) {
      const r = ledgerBacklogCheck('anything', { dir, backlogFile: f });
      expect(r.code).toBe(EXIT_USAGE);
      expect(r.message).toContain(f);
    }
  });
  it('--retry lifts a shelved match but never the already-filed report for a live match', () => {
    const dir = tmp();
    const both = backlog([bEntry({ id: 'sa', statement: 'shared words', status: 'shelved' }), bEntry({ id: 'qb', statement: 'shared words', status: 'queued', branch: 'origin/perf/qb', base: 'abc' })]);
    const r = ledgerBacklogCheck('shared words', { dir, backlogFile: both, retry: true, why: 'new data' });
    expect(r.code).toBe(EXIT_ALREADY_FILED);
    expect(r.message).toContain('qb');
    expect(r.message).toContain('retrying (new data)');
    const only = backlog([bEntry({ id: 'live', status: 'idea' })]);
    expect(ledgerBacklogCheck('live', { dir, backlogFile: only, retry: true, why: 'w' }).code).toBe(EXIT_ALREADY_FILED);
    const done = ledgerBacklogCheck('d1', { dir, backlogFile: backlog([bEntry({ id: 'd1', status: 'done', pr: 'o/r#9' })]) });
    expect(done.message).toContain('already built and measured');
    expect(done.message).toContain('retryWhy');
    const shelvedOnly = ledgerBacklogCheck('sa', { dir, backlogFile: backlog([bEntry({ id: 'sa', status: 'shelved' })]), retry: true, why: 'because' });
    expect(shelvedOnly.code).toBe(0);
    expect(shelvedOnly.message).toContain('retrying (because)');
    expect(shelvedOnly.message).not.toContain('no prior entry');
  });
  it('the CLI uses the backlog file it is given and exits 4 for a filed idea', async () => {
    const backlogFile = backlog([bEntry({ id: 'cli' })]);
    const lines: string[] = [];
    expect(await main(['ledger', 'check', 'cli'], { log: (s) => lines.push(s) }, { ledgerDir: tmp(), backlogFile })).toBe(4);
    expect(lines.join('\n')).toContain('already filed');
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

interface Rig { spawnOpts: (({ budgetMin?: number }) | undefined)[]; runsDir: string; ledgerDir: string; backlogFile: string; clock: Clock & { t: number }; calls: string[][]; o: NightOptions; spawn: Spawner; log: string[]; home: string }
function rig(entries: object[], script: (n: number, args: string[]) => { code: number; wallMin?: number; result?: object; aa?: object }, opts: Partial<NightOptions> = {}): Rig {
  const home = tmp();
  const runsDir = join(home, 'runs');
  const ledgerDir = join(home, 'ledger.d');
  const backlogFile = join(home, 'backlog.json');
  mkdirSync(runsDir, { recursive: true });
  writeFileSync(backlogFile, JSON.stringify({ schema: 1, entries }));
  const clock = { t: new Date(2026, 11, 4, 22, 0, 0).getTime(), now() { return new Date(this.t); }, sleep(ms: number) { this.t += ms; return Promise.resolve(); } };
  const calls: string[][] = [];
  const spawnOpts: ({ budgetMin?: number } | undefined)[] = [];
  const spawn: Spawner = (_cmd, args, so) => {
    const n = calls.push(args);
    spawnOpts.push(so);
    const s = script(n, args);
    clock.t += (s.wallMin ?? 20) * 60_000;
    const label = args[args.indexOf('--label') + 1];
    if (s.result) { mkdirSync(join(runsDir, label), { recursive: true }); writeFileSync(join(runsDir, label, 'result.json'), JSON.stringify(s.result)); }
    if (s.aa) { mkdirSync(join(runsDir, label), { recursive: true }); writeFileSync(join(runsDir, label, 'aa.json'), JSON.stringify(s.aa)); }
    return Promise.resolve<SpawnResult>({ code: s.code, tail: `tail of attempt ${n}` });
  };
  const o: NightOptions = { until: '07:00', dryRun: false, runsDir, maxCandidates: Infinity, skipWaitMin: 10, budgetMin: CANDIDATE_BUDGET_MIN, backlogFile, ledgerDir, noFloors: true, nightsDir: join(home, 'nights'), ...opts };
  return { spawnOpts, runsDir, ledgerDir, backlogFile, clock, calls, o, spawn, log: [], home };
}
const queued = (id: string, over: object = {}) => ({ ...good(), id, status: 'queued', branch: `perf/${id}`, base: 'origin/main', screen: 'objects.hidden', ...over });
const FLOOR_LABEL = `night-2026-12-04-floor-originmain-${createHash('sha1').update('origin/main').digest('hex').slice(0, 6)}-town-40fps`;
const isFloor = (args: string[]): boolean => args.includes('--aa');
const aaResult = (scenario: string, measured: number, extended = false) => ({ kind: 'aa', sessions: Array.from({ length: measured }, (_, i) => ({ index: i, wallMs: 1 })), floors: { [scenario]: { key: 'k', sessions: 20, floor: { value: 0.42, pairs: 100 }, extended } } });
const run = (r: Rig, stop?: () => boolean) => runNight(r.o, { spawn: r.spawn, clock: r.clock, log: (s) => r.log.push(s), stop: stop ?? (() => false) });

describe('realSpawner per-call budget', () => {
  it('a spawn with {budgetMin} arms its hard-kill timer at (budget + 25) min, one without at the spawner default', async () => {
    const delays: number[] = [];
    const real = globalThis.setTimeout;
    const spy = vi.spyOn(globalThis, 'setTimeout').mockImplementation(((fn: () => void, ms?: number, ...a: unknown[]) => { if (typeof ms === 'number' && ms >= 60_000) delays.push(ms); return real(fn, ms, ...a); }) as typeof setTimeout);
    try {
      const sp = realSpawner(CANDIDATE_BUDGET_MIN, { quiet: true });
      await sp('true', []);
      await sp('true', [], { budgetMin: 70 });
    } finally { spy.mockRestore(); }
    expect(delays.filter((d) => d === 60 * 60_000)).toHaveLength(1);
    expect(delays.filter((d) => d === 95 * 60_000)).toHaveLength(1);
  });
});

describe('night floors', () => {
  const withFloors = (entries: object[], script: Parameters<typeof rig>[1], opts: Partial<NightOptions> = {}) => rig(entries, script, { noFloors: false, ...opts });
  const q = (id: string, over: object = {}) => queued(id, { scenarios: ['town-40fps'], screen: undefined, ...over });
  const floorCalls = (r: Rig) => r.calls.filter(isFloor);
  const candCalls = (r: Rig) => r.calls.filter((c) => !isFloor(c));
  const floorsFile = (r: Rig) => JSON.parse(readFileSync(join(r.home, 'nights', '2026-12-04-floors.json'), 'utf8')) as { floors: { base: string; scenario: string; status: string; result: string | null }[]; skippedCandidates: { id: string; reason: string }[] };

  it('runs one perf-ab --aa per distinct (base, scenario) BEFORE the first candidate, with the perf-ab args', async () => {
    const r = withFloors([q('a1'), q('a2'), q('a3', { base: 'origin/other', scenarios: ['town-40fps', 'holtburg-away'] })], (_n, args) => (isFloor(args) ? { code: 0, wallMin: 2, aa: aaResult(args[args.indexOf('--scenarios') + 1]!, 0) } : { code: 0, result: abResult() }));
    const out = await run(r);
    expect(out.code).toBe(0);
    expect(r.calls.slice(0, 3).every(isFloor)).toBe(true);
    expect(r.calls.slice(3).every((c) => !isFloor(c))).toBe(true);
    expect(floorCalls(r).map((c) => [c[c.indexOf('--base') + 1], c[c.indexOf('--scenarios') + 1]])).toEqual([['origin/main', 'town-40fps'], ['origin/other', 'town-40fps'], ['origin/other', 'holtburg-away']]);
    expect(floorCalls(r)[0]).toEqual(['tsx', 'tools/perf-ab.ts', '--aa', '--base', 'origin/main', '--scenarios', 'town-40fps', '--label', FLOOR_LABEL, '--runs-dir', r.runsDir]);
    expect(candCalls(r)).toHaveLength(3);
    // the floors file feeds the report
    expect(floorsFile(r).floors.map((f) => f.status)).toEqual(['present', 'present', 'present']);
    expect(floorsFile(r).floors[0]!.result).toBe(`runs/${FLOOR_LABEL}/aa.json`);
  });
  it('F1: a floor run is spawned with its own 70 min budget (hard kill at 95 min), a candidate with the default spawner budget', async () => {
    const r = withFloors([q('a1')], (_n, args) => (isFloor(args) ? { code: 0, wallMin: 2, aa: aaResult('town-40fps', 0) } : { code: 0, result: abResult() }));
    await run(r);
    expect(r.spawnOpts[0]).toEqual({ budgetMin: 70 });
    expect(r.spawnOpts[1]).toBeUndefined();
    expect(spawnTimeoutMs(70)).toBe(95 * 60_000);
    expect(spawnTimeoutMs(CANDIDATE_BUDGET_MIN)).toBe(60 * 60_000);
    const custom = withFloors([q('a1')], (_n, args) => (isFloor(args) ? { code: 0, wallMin: 2, aa: aaResult('town-40fps', 0) } : { code: 0, result: abResult() }), { floorBudgetMin: 50 });
    await run(custom);
    expect(custom.spawnOpts[0]).toEqual({ budgetMin: 50 });
  });
  it('F6: two bases whose first 12 alphanumerics agree get different floor labels', () => {
    const e = (base: string) => ({ ...q('x'), base }) as never;
    const steps = planFloors([e('refs/heads/feature-x'), e('refs/heads/feature-y')], '2026-12-04', '/runs');
    expect(steps).toHaveLength(2);
    expect(steps[0]!.label).not.toBe(steps[1]!.label);
    expect(steps[0]!.label).toMatch(/^night-2026-12-04-floor-refsheadsfea-[0-9a-f]{6}-town-40fps$/);
  });
  it('F7: main(night) wires --no-floors and the nights dir through to runNight', async () => {
    const mk = (extra: string[]) => {
      const r = rig([q('a1')], (_n, args) => (isFloor(args) ? { code: 0, wallMin: 2, aa: aaResult('town-40fps', 0) } : { code: 0, result: abResult() }));
      const lines: string[] = [];
      const code = main(['night', '--until', '07:00', '--runs-dir', r.runsDir, ...extra], { spawn: r.spawn, clock: r.clock, log: (l) => lines.push(l) }, { backlogFile: r.backlogFile, ledgerDir: r.ledgerDir, nightsDir: join(r.home, 'nights') });
      return { r, lines, code };
    };
    const off = mk(['--no-floors']);
    expect(await off.code).toBe(0);
    expect(off.r.calls.some(isFloor)).toBe(false);
    expect(off.r.calls).toHaveLength(1);
    expect(JSON.parse(readFileSync(join(off.r.home, 'nights', '2026-12-04-floors.json'), 'utf8')).floors).toEqual([]);
    const on = mk([]);
    expect(await on.code).toBe(0);
    expect(on.r.calls.filter(isFloor)).toHaveLength(1);
    expect(existsSync(join(on.r.home, 'nights', '2026-12-04-floors.json'))).toBe(true);
  });
  it('F4: a night refuses to start while PERF_IDLE_MIN_SECS is set (its children would inherit the owner-present override), and starts normally without it', async () => {
    const run = (env: NodeJS.ProcessEnv) => {
      const r = rig([q('a1')], (_n, args) => (isFloor(args) ? { code: 0, wallMin: 2, aa: aaResult('town-40fps', 0) } : { code: 0, result: abResult() }));
      const lines: string[] = [];
      const code = main(['night', '--until', '07:00', '--runs-dir', r.runsDir], { spawn: r.spawn, clock: r.clock, log: (l) => lines.push(l) }, { backlogFile: r.backlogFile, ledgerDir: r.ledgerDir, nightsDir: join(r.home, 'nights') }, env);
      return { r, lines, code };
    };
    for (const v of ['0', '600', 'soon', '']) {
      const refused = run({ PERF_IDLE_MIN_SECS: v });
      expect(await refused.code, JSON.stringify(v)).toBe(EXIT_USAGE);
      expect(refused.r.calls, JSON.stringify(v)).toHaveLength(0); // nothing was spawned
      expect(refused.lines.join('\n')).toMatch(/PERF_IDLE_MIN_SECS is set .*unset/);
    }
    const ok = run({});
    expect(await ok.code).toBe(0);
    expect(ok.r.calls.length).toBeGreaterThan(0);
    expect(nightIdleOverrideRefusal({})).toBeNull();
    expect(nightIdleOverrideRefusal({ PERF_IDLE_MIN_SECS: '0' })).toMatch(/refused/);
  });
  it('--no-floors spawns no floor run', async () => {
    const r = withFloors([q('a1')], () => ({ code: 0, result: abResult() }), { noFloors: true });
    await run(r);
    expect(floorCalls(r)).toHaveLength(0);
    expect(candCalls(r)).toHaveLength(1);
  });
  it('a floor that measured sessions is reported built, an extended one extended', async () => {
    const r = withFloors([q('a1'), q('a2', { base: 'origin/other' })], (_n, args) => {
      if (!isFloor(args)) return { code: 0, result: abResult() };
      return { code: 0, wallMin: 60, aa: aaResult('town-40fps', 20, args.includes('origin/other')) };
    });
    await run(r);
    expect(floorsFile(r).floors.map((f) => f.status)).toEqual(['built', 'extended']);
  });
  it('a FAILED floor stops that scenario: the candidates that need it are skipped, stay queued, and are reported "no floor"; other scenarios still run', async () => {
    const r = withFloors([q('a1'), q('a2'), q('b1', { scenarios: ['holtburg-away'] })], (_n, args) => {
      if (isFloor(args)) return args[args.indexOf('--scenarios') + 1] === 'town-40fps' ? { code: 2, wallMin: 3 } : { code: 0, wallMin: 1, aa: aaResult('holtburg-away', 0) };
      return { code: 0, result: abResult() };
    });
    const out = await run(r);
    expect(candCalls(r).map((c) => c[c.indexOf('--cand') + 1])).toEqual(['perf/b1']);
    expect(JSON.parse(readFileSync(r.backlogFile, 'utf8')).entries.map((x: { status: string }) => x.status)).toEqual(['queued', 'queued', 'done']);
    expect(out.recorded).toHaveLength(1);
    const f = floorsFile(r);
    expect(f.skippedCandidates.map((c) => c.id)).toEqual(['a1', 'a2']);
    expect(f.skippedCandidates[0]!.reason).toMatch(/^no floor/);
    expect(f.floors.find((x) => x.scenario === 'town-40fps')!.status).toBe('failed');
    const md = renderMarkdown('2026-12-04', [], { schema: 1, date: '2026-12-04', floors: f.floors as never, skippedCandidates: f.skippedCandidates as never });
    expect(md).toMatch(/## Floors/);
    expect(md).toMatch(/## Re-queued[\s\S]*- a1: not run; no floor/);
  });
  it('after a failed floor for a scenario, later floors for that scenario (another base) are not started', async () => {
    const r = withFloors([q('a1'), q('a2', { base: 'origin/other' })], (_n, args) => (isFloor(args) ? { code: 3, wallMin: 3 } : { code: 0, result: abResult() }));
    await run(r);
    expect(floorCalls(r)).toHaveLength(1);
    expect(candCalls(r)).toHaveLength(0);
    expect(floorsFile(r).floors.map((f) => f.status)).toEqual(['failed', 'skipped']);
  });
  it('a floor run counts against --until: it is not started when its 70 min budget would overrun; its candidates are skipped, others run', async () => {
    // the night starts 22:00: a 70 min floor run would end 23:10, past --until 23:05
    const r = withFloors([q('a1')], () => ({ code: 0, result: abResult() }), { until: '23:05' });
    const out = await run(r);
    expect(r.calls).toHaveLength(0);
    expect(floorsFile(r).floors[0]).toMatchObject({ status: 'skipped' });
    expect(floorsFile(r).skippedCandidates.map((c) => c.id)).toEqual(['a1']);
    expect(out.recorded).toHaveLength(0);
    // the second floor does not fit after the first one has spent its time
    const r2 = withFloors([q('a1'), q('b1', { scenarios: ['holtburg-away'] })], (_n, args) => (isFloor(args) ? { code: 0, wallMin: 70, aa: aaResult(args[args.indexOf('--scenarios') + 1]!, 20) } : { code: 0, result: abResult(), wallMin: 5 }), { until: '00:00' });
    await run(r2);
    expect(floorCalls(r2)).toHaveLength(1);
    expect(floorsFile(r2).floors.map((f) => f.status)).toEqual(['built', 'skipped']);
    expect(candCalls(r2).map((c) => c[c.indexOf('--cand') + 1])).toEqual(['perf/a1']);
  });
  it('exit 10 during a floor run waits --skip-wait-min and retries the same floor', async () => {
    const r = withFloors([q('a1')], (n, args) => (isFloor(args) ? (n === 1 ? { code: 10, wallMin: 1 } : { code: 0, wallMin: 5, aa: aaResult('town-40fps', 0) }) : { code: 0, result: abResult() }));
    const t0 = r.clock.t;
    await run(r);
    expect(r.calls.slice(0, 2).every(isFloor)).toBe(true);
    expect(r.calls[0]).toEqual(r.calls[1]);
    expect(r.clock.t - t0).toBe((1 + 10 + 5 + 20) * 60_000);
    expect(candCalls(r)).toHaveLength(1);
  });
  it('exit 10 on a floor until the deadline: no more floor runs, the candidate is skipped as no floor', async () => {
    const r = withFloors([q('a1')], () => ({ code: 10, wallMin: 1 }), { until: '00:30' });
    await run(r);
    expect(candCalls(r)).toHaveLength(0);
    expect(floorsFile(r).skippedCandidates.map((c) => c.id)).toEqual(['a1']);
    expect(floorsFile(r).floors[0]!.status).toBe('skipped');
  });
  it('a signal during the floor step stops the night with no candidate run', async () => {
    let n = 0;
    const r = withFloors([q('a1')], () => ({ code: 0, wallMin: 1, aa: aaResult('town-40fps', 0) }));
    const out = await run(r, () => ++n > 2);
    expect(out.stopped).toBe('shutdown signal');
    expect(candCalls(r)).toHaveLength(0);
  });
  it('a stale floor result.json-style leftover aa.json is removed before the floor run', async () => {
    const r = withFloors([q('a1')], (_n, args) => ({ code: isFloor(args) ? 2 : 0 }));
    mkdirSync(join(r.runsDir, FLOOR_LABEL), { recursive: true });
    writeFileSync(join(r.runsDir, FLOOR_LABEL, 'aa.json'), JSON.stringify(aaResult('town-40fps', 5)));
    await run(r);
    expect(floorsFile(r).floors[0]!.status).toBe('failed');
  });
  it('--dry-run lists the floor steps and their worst-case time and spawns nothing', async () => {
    const r = withFloors([q('a1'), q('a2'), q('b1', { scenarios: ['holtburg-away'] })], () => ({ code: 0 }), { dryRun: true });
    await run(r);
    expect(r.calls).toHaveLength(0);
    const log = r.log.join('\n');
    expect(log).toMatch(/floors: 2 step\(s\) before the first candidate, worst case 140 min \(70 min each/);
    expect(log).toMatch(/floor origin\/main \/ town-40fps: npx tsx tools\/perf-ab\.ts --aa --base origin\/main --scenarios town-40fps/);
    expect(existsSync(join(r.home, 'nights'))).toBe(false);
    const none = withFloors([q('a1')], () => ({ code: 0 }), { dryRun: true, noFloors: true });
    await run(none);
    expect(none.log.join('\n')).toMatch(/floors: skipped \(--no-floors\)/);
  });
  it('the report shows a Floors section from the night file and merges a second run of the same night', async () => {
    const r = withFloors([q('a1')], (_n, args) => (isFloor(args) ? { code: 0, wallMin: 1, aa: aaResult('town-40fps', 3) } : { code: 0, result: abResult() }));
    await run(r);
    const w = writeReport('2026-12-04', { ledgerDir: r.ledgerDir, runsDir: r.runsDir, nightsDir: join(r.home, 'nights') });
    const md = readFileSync(w.md, 'utf8');
    expect(md).toMatch(/## Floors\n\n- origin\/main \/ town-40fps: built; 3 session\(s\) measured, 20 pooled, floor 0\.420 ms; runs\/night-2026-12-04-floor-originmain-[0-9a-f]{6}-town-40fps\/aa\.json/);
    expect(readFileSync(w.html, 'utf8')).toMatch(/<h2>Floors<\/h2>/);
  });
});

describe('night', () => {
  it('exit 0 with improved: ledger entry written from result.json, backlog marked done, perf-ab args correct', async () => {
    const r = rig([queued('a1'), { ...good(), id: 'idea-only' }], () => ({ code: 0, result: abResult() }));
    const out = await run(r);
    expect(out.code).toBe(0);
    expect(r.calls).toHaveLength(1);
    expect(r.calls[0]).toEqual(['tsx', 'tools/perf-ab.ts', '--base', 'origin/main', '--cand', 'perf/a1', '--scenarios', 'town-40fps', '--label', 'night-2026-12-04-a1', '--runs-dir', r.runsDir, '--screen', 'objects.hidden']);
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

// ------------------------------------------------------------------ review fixes
describe('night review fixes', () => {
  it('F4: an error leaves the entry queued; two consecutive errors stop the night', async () => {
    const one = rig([queued('a1')], () => ({ code: 2 }));
    await run(one);
    expect(JSON.parse(readFileSync(one.backlogFile, 'utf8')).entries[0].status).toBe('queued');
    const r = rig([queued('a1'), queued('a2'), queued('a3')], () => ({ code: 2 }));
    const out = await run(r);
    expect(r.calls).toHaveLength(2);
    expect(out.stopped).toMatch(/2 consecutive failed attempts/);
    expect(r.log.join('\n')).toMatch(/stopped, 2 consecutive failed attempts/);
    expect(JSON.parse(readFileSync(r.backlogFile, 'utf8')).entries.map((x: { status: string }) => x.status)).toEqual(['queued', 'queued', 'queued']);
    // a good run between errors resets the count
    const mixed = rig([queued('a1'), queued('a2'), queued('a3'), queued('a4')], (n) => (n % 2 ? { code: 2 } : { code: 0, result: abResult() }));
    await run(mixed);
    expect(mixed.calls).toHaveLength(4);
  });
  it('F3: a night that crosses midnight stamps every entry with the start date; at stays real', async () => {
    const r = rig([queued('a1'), queued('a2')], () => ({ code: 0, result: abResult(), wallMin: 120 }));
    await run(r);
    const es = readLedger(r.ledgerDir).map((x) => x.entry);
    expect(es.map((e) => e.date)).toEqual(['2026-12-04', '2026-12-04']);
    expect(new Date(es[1].at).getDate()).toBe(5);
    expect(readdirSync(r.ledgerDir).sort()).toEqual(['2026-12-04-a1.json', '2026-12-04-a2.json']);
    const rep = writeReport('2026-12-04', { ledgerDir: r.ledgerDir, runsDir: r.runsDir, nightsDir: join(r.home, 'n') });
    expect(rep.cards).toBe(2);
  });
  it('F5: the result path is relative to the runs dir parent and uses its real name', () => {
    const home = tmp();
    const runsDir = join(home, 'nightly-runs');
    mkdirSync(join(runsDir, 'L'), { recursive: true });
    writeFileSync(join(runsDir, 'L', 'result.json'), JSON.stringify(abResult()));
    const e = ledgerFromRun(queued('a1') as never, 'L', { code: 0, tail: '' }, runsDir, new Date());
    expect(e.result).toBe(join('nightly-runs', 'L', 'result.json'));
    expect(existsSync(join(home, e.result!))).toBe(true);
  });
  it('F6: a window over 14 h is refused without --yes; the deadline is printed; skip-wait-min must be >= 1', async () => {
    const r = rig([queued('a1')], () => ({ code: 0, result: abResult() }), { until: '22:00' });
    const out = await run(r);
    expect(out.code).toBe(64);
    expect(r.calls).toHaveLength(0);
    expect(r.log.join('\n')).toMatch(/deadline 2026-12-05 22:00 \(24\.0 h window\)/);
    expect(r.log.join('\n')).toMatch(/refused: starting 2026-12-04 22:00, --until 22:00 gives deadline 2026-12-05 22:00/);
    const ok = rig([queued('a1')], () => ({ code: 0, result: abResult() }), { until: '22:00', yes: true });
    expect((await run(ok)).code).toBe(0);
    expect(ok.calls).toHaveLength(1);
    const zero = rig([queued('a1')], () => ({ code: 0, result: abResult() }), { skipWaitMin: 0 });
    expect((await run(zero)).code).toBe(64);
    expect(zero.calls).toHaveLength(0);
  });
  it('F7: a stale result.json from an earlier attempt is deleted before each spawn and never read', async () => {
    let seen: boolean | null = null;
    const r = rig([queued('a1')], () => ({ code: 2 }));
    const label = 'night-2026-12-04-a1';
    mkdirSync(join(r.runsDir, label), { recursive: true });
    writeFileSync(join(r.runsDir, label, 'result.json'), JSON.stringify(abResult()));
    const inner = r.spawn;
    r.spawn = (c, a) => { seen = existsSync(join(r.runsDir, label, 'result.json')); return inner(c, a); };
    await run(r);
    expect(seen).toBe(false);
    expect(readLedger(r.ledgerDir)[0].entry.verdict).toBe('error');
  });
  const INTR = { reason: 'preflight skip mid-run', exitCode: 10 };
  it('F8/N4: an interrupted run keeps its partial result, exit code and interruption, and stays queued; error only without a readable result', async () => {
    const r = rig([queued('a1'), queued('a2')], (n) => (n === 1 ? { code: 75, result: abResult({ verdict: 'undecided (interrupted)', interrupted: INTR }) } : { code: 2, result: abResult({ verdict: 'undecided (interrupted)', interrupted: INTR }) }));
    await run(r);
    const es = readLedger(r.ledgerDir).map((x) => x.entry);
    expect(es.map((e) => e.verdict)).toEqual(['undecided (interrupted)', 'undecided (interrupted)']);
    expect(es.map((e) => e.exitCode)).toEqual([75, 2]);
    expect(es[0].interrupted).toEqual(INTR);
    expect(es[0].perScenario['town-40fps']).toBeTruthy();
    expect(JSON.parse(readFileSync(r.backlogFile, 'utf8')).entries.map((x: { status: string }) => x.status)).toEqual(['queued', 'queued']);
  });
  it('N4: a decided verdict with an interrupted run stays queued and still counts as a failed attempt', async () => {
    const r = rig([queued('a1')], () => ({ code: 75, result: abResult({ verdict: 'improved', interrupted: INTR }) }));
    await run(r);
    const [{ entry: e }] = readLedger(r.ledgerDir);
    expect(e.verdict).toBe('improved');
    expect(e.interrupted).toEqual(INTR);
    expect(JSON.parse(readFileSync(r.backlogFile, 'utf8')).entries[0].status).toBe('queued');
    const html = renderHtml('2026-12-04', [{ entry: e, result: null, pngs: [] }]);
    expect(html).toContain('interrupted: preflight skip mid-run');
    expect(renderMarkdown('2026-12-04', [{ entry: e, result: null, pngs: [] }])).toContain('interrupted: preflight skip mid-run');
  });
  it('N4: two interrupted runs in a row stop the night', async () => {
    const r = rig([queued('a1'), queued('a2'), queued('a3')], () => ({ code: 75, result: abResult({ verdict: 'improved', interrupted: INTR }) }));
    const out = await run(r);
    expect(r.calls).toHaveLength(2);
    expect(out.stopped).toMatch(/2 consecutive failed attempts/);
    expect(JSON.parse(readFileSync(r.backlogFile, 'utf8')).entries.map((x: { status: string }) => x.status)).toEqual(['queued', 'queued', 'queued']);
  });
  it('N7: a sleep that overshoots past the deadline records nothing and leaves the entry queued', async () => {
    const r = rig([queued('a1')], () => ({ code: 10, wallMin: 1 }), { until: '22:50' });
    r.clock.sleep = function (this: { t: number }, ms: number) { this.t += ms + 5 * 60_000; return Promise.resolve(); };
    const out = await run(r);
    expect(r.calls).toHaveLength(1);
    expect(out.recorded).toEqual([]);
    expect(readLedger(r.ledgerDir)).toHaveLength(0);
    expect(out.stopped).toMatch(/would overrun/);
    expect(JSON.parse(readFileSync(r.backlogFile, 'utf8')).entries[0].status).toBe('queued');
  });
  it('F9: a queued id is blocked only by its own ledger entry, not by another entry mentioning it; an empty query is refused', async () => {
    const r = rig([queued('mesh')], () => ({ code: 0, result: abResult() }));
    writeLedgerEntry(entry({ id: 'other', decision: 'shelved', reason: 'r', hypothesis: 'merge the mesh draws' }), r.ledgerDir);
    await run(r);
    expect(r.calls).toHaveLength(1);
    expect(ledgerCheck('mesh', { dir: r.ledgerDir }).code).toBe(EXIT_CHECK_FAILED);
    expect(ledgerCheck('', { dir: r.ledgerDir }).code).toBe(64);
    expect(ledgerCheck('  ', { dir: r.ledgerDir }).code).toBe(64);
  });
});

describe('F2 realSpawner', () => {
  const alive = (pid: number): boolean => { try { process.kill(pid, 0); return true; } catch { return false; } };
  const waitDead = async (pid: number): Promise<boolean> => { for (let i = 0; i < 40; i++) { if (!alive(pid)) return true; await new Promise((r) => setTimeout(r, 50)); } return false; };
  it('a timeout kills the whole process group and resolves within the grace period', async () => {
    const d = tmp();
    const pidFile = join(d, 'gc.pid');
    const sp = realSpawner(1, { timeoutMs: 2000, killGraceMs: 500, pipeGraceMs: 300, cwd: d, quiet: true });
    const t0 = Date.now();
    const res = await sp('sh', ['-c', `sleep 30 & echo $! > ${pidFile}; wait`]);
    expect(Date.now() - t0).toBeLessThan(5000);
    expect(res.tail).toContain('hard timeout');
    const gc = Number(readFileSync(pidFile, 'utf8').trim());
    expect(gc).toBeGreaterThan(1);
    expect(await waitDead(gc)).toBe(true);
  });
  it('resolves on exit, not close, when a surviving grandchild holds the pipes', async () => {
    const d = tmp();
    const pidFile = join(d, 'gc.pid');
    const sp = realSpawner(1, { timeoutMs: 60_000, pipeGraceMs: 300, cwd: d, quiet: true });
    const t0 = Date.now();
    const res = await sp('sh', ['-c', `sleep 20 & echo $! > ${pidFile}; echo hello; exit 7`]);
    const took = Date.now() - t0;
    const gc = Number(readFileSync(pidFile, 'utf8').trim());
    expect(res.code).toBe(7);
    expect(res.tail).toContain('hello');
    expect(took).toBeLessThan(5000);
    // N2: a normal exit leaves no group member behind (no cleanup in this test: the spawner must have reaped it)
    expect(await waitDead(gc)).toBe(true);
  });
  it('N2: a grandchild that ignores SIGTERM is SIGKILLed before the promise resolves', async () => {
    const d = tmp();
    const pidFile = join(d, 'gc.pid');
    const sp = realSpawner(1, { timeoutMs: 2000, killGraceMs: 60_000, pipeGraceMs: 300, cwd: d, quiet: true });
    const t0 = Date.now();
    const res = await sp('sh', ['-c', `sh -c 'trap "" TERM; echo $$ > ${pidFile}; sleep 40' & wait`]);
    expect(Date.now() - t0).toBeLessThan(5000);
    expect(res.tail).toContain('hard timeout');
    const gc = Number(readFileSync(pidFile, 'utf8').trim());
    expect(gc).toBeGreaterThan(1);
    expect(await waitDead(gc)).toBe(true);
  });
  it('N1: a signal kills every live child group (TERM, then KILL after the grace) and exits 130 / 143', async () => {
    const d = tmp();
    const pidFile = join(d, 'gc.pid');
    const sp = realSpawner(1, { timeoutMs: 60_000, pipeGraceMs: 300, cwd: d, quiet: true });
    const running = sp('sh', ['-c', `sh -c 'trap "" TERM; echo $$ > ${pidFile}; sleep 40' & wait`]);
    for (let i = 0; i < 60 && !existsSync(pidFile); i++) await new Promise((r) => setTimeout(r, 50));
    const gc = Number(readFileSync(pidFile, 'utf8').trim());
    expect(alive(gc)).toBe(true);
    const codes: number[] = [];
    await shutdownOnSignal('SIGINT', { graceMs: 300, exit: (c) => codes.push(c) });
    expect(codes).toEqual([130]);
    expect(await waitDead(gc)).toBe(true);
    await running;
    const again: number[] = [];
    await shutdownOnSignal('SIGTERM', { graceMs: 10, exit: (c) => again.push(c) });
    expect(again).toEqual([143]);
  });
});

describe('report and backlog formatting review fixes', () => {
  it('F10: the verdict CSS class is slugified and undecided / pixels-changed have a colour', () => {
    const html = renderHtml('2026-12-04', [{ entry: entry({ verdict: 'undecided (budget)' }), result: null, pngs: [] }]);
    expect(html).toContain('class="v-undecided-budget"');
    expect(html).not.toContain('v-undecided (budget)');
    expect(html).toMatch(/\.v-undecided-budget[^}]*\{color:/);
    expect(html).toMatch(/\.v-pixels-changed[^}]*\{color:|\.v-pixels-changed,/);
  });
  it('F10: writeBacklogAtomic keeps the compact format: the committed file round-trips and a status flip rewrites one line', () => {
    const d = tmp();
    const f = join(d, 'backlog.json');
    copyFileSync(BACKLOG_FILE, f);
    const before = readFileSync(f, 'utf8');
    const b = readBacklog(f);
    writeBacklogAtomic(b, f);
    expect(readFileSync(f, 'utf8')).toBe(before);
    // A flip to a status the first entry does not already have (the committed file's own statuses move as ideas get decided).
    b.entries[0].status = b.entries[0].status === 'done' ? 'shelved' : 'done';
    writeBacklogAtomic(b, f);
    const a = before.split('\n'), z = readFileSync(f, 'utf8').split('\n');
    expect(z.length).toBe(a.length);
    expect(z.filter((l, i) => l !== a[i])).toHaveLength(1);
    expect(formatBacklog({ k: ['a', 'b'] })).toBe('{\n  "k": ["a", "b"]\n}');
  });
});

describe('N5 ledger robustness', () => {
  it('a corrupt file in ledger.d does not break ledger check, decide or report; the entry write leaves no temp file', () => {
    const dir = tmp();
    writeLedgerEntry(entry({ id: 'good', decision: 'shelved', reason: 'r' }), dir);
    writeFileSync(join(dir, '2026-12-04-broken.json'), '{"id": "brok');
    expect(ledgerCheck('good', { dir }).code).toBe(EXIT_CHECK_FAILED);
    expect(ledgerDecide('good', 'rejected', 'x', dir).code).toBe(0);
    const rep = writeReport('2026-12-04', { ledgerDir: dir, runsDir: join(dir, 'runs'), nightsDir: join(dir, 'n') });
    expect(rep.cards).toBe(1);
    expect(readdirSync(dir).filter((n) => n.endsWith('.tmp'))).toEqual([]);
  });
});

describe('round 3: shutdown, report sections, unmeasured verdicts', () => {
  const statuses = (r: Rig) => JSON.parse(readFileSync(r.backlogFile, 'utf8')).entries.map((x: { status: string }) => x.status);
  it('F1: a signal mid-run stops the night: one spawn, no ledger entry for the cut candidate, nothing marked done', async () => {
    let stopped = false;
    const r = rig([queued('a1'), queued('a2')], () => { stopped = true; return { code: 130 }; });
    const out = await run(r, () => stopped);
    expect(out.spawned).toBe(1);
    expect(r.calls).toHaveLength(1);
    expect(readLedger(r.ledgerDir)).toHaveLength(0);
    expect(statuses(r)).toEqual(['queued', 'queued']);
    expect(out.stopped).toMatch(/shutdown/);
  });
  it('F1: the flag is checked before a candidate starts (and before a retry)', async () => {
    const r = rig([queued('a1')], () => ({ code: 0, result: abResult() }));
    const out = await run(r, () => true);
    expect(r.calls).toHaveLength(0);
    expect(out.stopped).toMatch(/shutdown/);
    expect(statuses(r)).toEqual(['queued']);
  });
  it('F1: after a signal the real spawner spawns nothing, and a second signal skips the grace and exits at once', async () => {
    const codes: number[] = [];
    const first = shutdownOnSignal('SIGINT', { graceMs: 400, exit: (c) => codes.push(c) });
    expect(isShuttingDown()).toBe(true);
    const sp = realSpawner(1, { quiet: true });
    expect(await sp('sh', ['-c', 'exit 0'])).toEqual({ code: 130, tail: 'shutdown' });
    await shutdownOnSignal('SIGTERM', { graceMs: 60_000, exit: (c) => codes.push(c) });
    expect(codes).toEqual([143]);
    await first;
    expect(codes).toEqual([143, 130]);
  });
  it('item 3: not-comparable and undecidable keep the entry queued, count toward the 2-in-a-row stop and are re-queued with their reason', async () => {
    for (const verdict of ['not-comparable', 'undecidable']) {
      const res = abResult({ verdict, scenarios: { 'town-40fps': { verdict, reason: 'no fresh A/A floor', sessionsPerArm: 3 } } });
      const one = rig([queued('a1')], () => ({ code: 3, result: res }));
      await run(one);
      expect(statuses(one)).toEqual(['queued']);
      const [{ entry: e }] = readLedger(one.ledgerDir);
      expect(e.verdict).toBe(verdict);
      expect(e.requeued).toContain('no fresh A/A floor');
      const three = rig([queued('a1'), queued('a2'), queued('a3')], () => ({ code: 3, result: res }));
      const out = await run(three);
      expect(three.calls).toHaveLength(2);
      expect(out.stopped).toMatch(/2 consecutive failed attempts/);
      expect(statuses(three)).toEqual(['queued', 'queued', 'queued']);
    }
  });
  it('B1: a night stopped by a signal returns 130 (SIGINT) or 143 (SIGTERM), not 0', async () => {
    let stopped = false;
    const r = rig([queued('a1'), queued('a2')], () => { stopped = true; return { code: 130 }; });
    const out = await runNight(r.o, { spawn: r.spawn, clock: r.clock, log: () => {}, stop: () => stopped, stopCode: () => 143 });
    expect(out.code).toBe(143);
    const real = rig([queued('a1')], () => ({ code: 0, result: abResult() }));
    expect((await run(real)).code).toBe(0);
    // the default code comes from the stored signal
    expect(shutdownCode()).toBe(130);
    void shutdownOnSignal('SIGTERM', { graceMs: 5, exit: () => {} });
    expect(shutdownCode()).toBe(143);
    const viaFlag = rig([queued('a1')], () => ({ code: 0, result: abResult() }));
    expect((await runNight(viaFlag.o, { spawn: viaFlag.spawn, clock: viaFlag.clock, log: () => {} })).code).toBe(143);
  });
  it('B2: one decided scenario plus one not-comparable scenario stays queued and lands in Re-queued', async () => {
    const mixed = abResult({
      verdict: 'improved',
      scenarios: {
        'town-40fps': { verdict: 'improved', reason: 'r', sessionsPerArm: 4, frame: { deltaMs: -3, ci95: [-4, -2] }, minDetectableMs: 0.8 },
        'holtburg-away': { verdict: 'not-comparable', reason: 'floor stale', sessionsPerArm: 0 },
      },
    });
    const r = rig([queued('a1', { scenarios: ['town-40fps', 'holtburg-away'] })], () => ({ code: 0, result: mixed }));
    await run(r);
    expect(statuses(r)).toEqual(['queued']);
    const [{ entry: e }] = readLedger(r.ledgerDir);
    expect(e.verdict).toBe('improved');
    expect(e.requeued).toMatch(/holtburg-away.*floor stale/);
    const md = readFileSync(writeReport('2026-12-04', { ledgerDir: r.ledgerDir, runsDir: r.runsDir, nightsDir: join(r.home, 'n') }).md, 'utf8');
    expect(md.split('## Pending')[0]).toMatch(/Re-queued[\s\S]*- a1: improved; nothing measured for holtburg-away/);
    expect(md.split('## Pending')[1]).not.toContain('a1');
  });
  it('item 3: screened-out closes the entry and gets a decision line', async () => {
    const res = abResult({ verdict: 'screened-out', scenarios: { 'town-40fps': { verdict: 'screened-out', reason: 'cost below target', sessionsPerArm: 0 } } });
    const r = rig([queued('a1')], () => ({ code: 0, result: res }));
    await run(r);
    expect(statuses(r)).toEqual(['done']);
    const rep = writeReport('2026-12-04', { ledgerDir: r.ledgerDir, runsDir: r.runsDir, nightsDir: join(r.home, 'n') });
    const md = readFileSync(rep.md, 'utf8');
    expect(md).toMatch(/- a1: screened-out .*Choices: Accept \| Reject/);
  });
  it('F5: the report asks for decisions only on completed runs; error, interrupted and unmeasured cards go under Re-queued', async () => {
    const INT = { reason: 'preflight skip mid-run', exitCode: 10 };
    const script = [
      { code: 0, result: abResult() },
      { code: 2 },
      { code: 75, result: abResult({ verdict: 'improved', interrupted: INT }) },
    ];
    const r = rig([queued('ok1'), queued('bad2'), queued('int3')], (n) => script[n - 1]);
    // the breaker stops after 2 failures; bad2 and int3 are consecutive
    await run(r);
    const rep = writeReport('2026-12-04', { ledgerDir: r.ledgerDir, runsDir: r.runsDir, nightsDir: join(r.home, 'n') });
    const md = readFileSync(rep.md, 'utf8');
    const [head, pend] = md.split('## Pending');
    expect(head).toContain('## Re-queued (no decision needed)');
    const requeued = head.split('## Re-queued (no decision needed)')[1];
    expect(requeued).toMatch(/- bad2: error; perf-ab exited 2/);
    expect(requeued).toMatch(/- int3: improved; interrupted: preflight skip mid-run/);
    expect(requeued).not.toContain('Choices');
    expect(pend).toContain('- ok1: improved');
    expect(pend).not.toMatch(/bad2|int3/);
    expect(md.trimEnd().split('\n').pop()).toMatch(/^- ok1: improved .*; Choices: Accept \| Reject$/);
    const html = readFileSync(rep.html, 'utf8');
    expect(html).toContain('Re-queued (no decision needed):');
  });
});
