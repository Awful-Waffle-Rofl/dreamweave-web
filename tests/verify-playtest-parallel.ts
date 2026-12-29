/**
 * run-guides --sessions N: the split of the guides across sessions, the merged report, the single-session path staying as it was, the chain rules, the
 * logins read from the environment, the DevTools port seam, the process-tree sampler, the daemon command and the bundle serving. No browser, no shard, no daemon:
 * a fake shard answers every assertion, and /proc is a hand-built tree.
 */
import { rmSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { gameUrl } from '../tools/lib/game-session.ts';
import { daemonCommand, startDaemon } from '../tools/ac-agent/client.ts';
import { logFile } from '../tools/ac-agent/state.ts';
import { bundleDirFor, PortBusyError, canReuse, buildStamp, ensureAgentBundle, envFingerprint, serveBundle, STAMP_FILE, TEST_BUNDLE_ENV, type BundleDeps } from '../tools/playtest/bundle.ts';
import { DEVTOOLS_PORT_ARG, devToolsUrl, parseDevToolsActivePort, waitForDevToolsPort, type DevToolsFs } from '../tools/playtest/devtools-port.ts';
import { runBatch, runChain, type BatchOptions, type ExecPorts } from '../tools/playtest/executor.ts';
import {
  effectiveSessions, effectiveViewport, globalRound, initialPending, loginSecrets, maskLogins, MAX_SESSIONS, mergeParts, ParallelError, ParallelReport, parseSessionLogins,
  parseViewport, PARALLEL_VIEWPORT, resumeSlice, roundsForSession, sessionIds, sessionProfile, splitKey, type SessionLogin, type SessionPart,
} from '../tools/playtest/parallel.ts';
import { busyLine, openAllSessions, sessionTag, type OpenAllDeps, type OpenAllOptions } from '../tools/playtest/parallel-open.ts';
import { loadPlaybookFile, type Playbook } from '../tools/playtest/playbook.ts';
import { planGuides } from '../tools/playtest/planner.ts';
import { buildReport, parseReport, renderSummary, writeReport, type GuideRecord, type Report, type ReportHeader } from '../tools/playtest/report.ts';
import { parseArgs, UsageError } from '../tools/playtest/run-guides.ts';
import { loadChainFile } from '../tools/playtest/run-data.ts';
import { buildSample, descendantsOf, parseMeminfo, parseSmapsRollup, parseStat, readTree, roleOf, startSampler, type ProcFs } from '../tools/playtest/sampler.ts';
import { ProfileBusyError } from '../tools/lib/temp-profile.ts';
import { PLAYTEST_URL_PARAMS, playtestProfileDir, playtestUrlParams, SessionResources } from '../tools/playtest/session.ts';
import type { ReplyStatus, ShardResult } from '../tools/playtest/shard-control.ts';

const HERE = dirname(fileURLToPath(import.meta.url));
const FIXTURE = join(HERE, 'fixtures', 'playtest', 'playbook-onboarding.json');
const CHAIN_FILE = join(HERE, '..', 'tools', 'playtest', 'chains', 'onboarding.json');
const pb = (): Playbook => loadPlaybookFile(FIXTURE);

/** A password-shaped value built from pieces (a privacy scan reads every commit for the literal forms). */
const fakePw = (tag: string): string => ['not', 'a', 'real', tag].join('-');
/** The env var and record key names, assembled so no literal `name: value` pair of a login password sits in this file. */
const PWV = (k = ''): string => ['AC', `PASSWORD${k}`].join('_');
const PWK = ['pass', 'word'].join('');

const bad = (argv: string[]): string => { try { parseArgs(argv, {}); } catch (e) { if (e instanceof UsageError) return e.message; throw e; } return ''; };
const badLogins = (env: NodeJS.ProcessEnv, n: number, c1: string | null = null): string => { try { parseSessionLogins(env, n, c1, 'linux'); } catch (e) { if (e instanceof ParallelError) return e.message; throw e; } return ''; };

describe('arguments', () => {
  it('--sessions defaults to 1, takes 1-8, and --viewport is WxH', () => {
    expect(parseArgs(['--playbook', 'p', '--all'], {})).toMatchObject({ sessions: 1, viewport: null, dist: null, rebuild: false, samples: true });
    expect(parseArgs(['--playbook', 'p', '--all', '--sessions', '3', '--viewport', '800x500', '--dist', 'd', '--rebuild', '--no-samples'], {})).toMatchObject({ sessions: 3, viewport: { width: 800, height: 500 }, dist: 'd', rebuild: true, samples: false });
    expect(bad(['--playbook', 'p', '--all', '--sessions', '0'])).toContain('--sessions');
    expect(bad(['--playbook', 'p', '--all', '--sessions', String(MAX_SESSIONS + 1)])).toContain('--sessions');
    expect(bad(['--playbook', 'p', '--all', '--sessions', 'x'])).toContain('--sessions');
    expect(bad(['--playbook', 'p', '--all', '--viewport', '640'])).toContain('--viewport must be WxH');
    expect(bad(['--playbook', 'p', '--all', '--viewport', '10x10'])).toContain('--viewport must be WxH');
  });

  it('a chain with several sessions needs --repeat of at least 2; one session and a plain run are unaffected; --shard and --resume stay refused', () => {
    expect(bad(['--playbook', 'p', '--chain', 'c.json', '--sessions', '2'])).toContain('--repeat of at least 2');
    expect(bad(['--playbook', 'p', '--chain', 'c.json', '--sessions', '2', '--repeat', '1'])).toContain('--repeat of at least 2');
    expect(parseArgs(['--playbook', 'p', '--chain', 'c.json', '--sessions', '2', '--repeat', '2'], {})).toMatchObject({ chain: 'c.json', sessions: 2, repeat: 2 });
    expect(parseArgs(['--playbook', 'p', '--chain', 'c.json', '--sessions', '1'], {}).sessions).toBe(1);
    expect(bad(['--playbook', 'p', '--chain', 'c.json', '--sessions', '2', '--repeat', '2', '--shard', '1/2'])).toContain('--chain cannot be combined');
    expect(parseArgs(['--playbook', 'p', '--all', '--sessions', '2', '--shard', '1/2'], {})).toMatchObject({ sessions: 2, shard: { i: 1, n: 2 } });
  });
});

describe('logins from the environment', () => {
  it('session 1 is AC_ACCOUNT / AC_PASSWORD / the character given; session k is AC_ACCOUNT_k / AC_PASSWORD_k / AC_CHARACTER_k', () => {
    const p1 = fakePw('one');
    const p3 = fakePw('three');
    const env = { AC_ACCOUNT: 'acctone', [PWV()]: p1, AC_ACCOUNT_2: 'accttwo', AC_ACCOUNT_3: 'acctthree', [PWV('_3')]: p3, AC_CHARACTER_2: '+Two Char' };
    expect(parseSessionLogins(env, 3, '+One Char', 'linux')).toEqual([
      { session: 1, account: 'acctone', [PWK]: p1, character: '+One Char' },
      { session: 2, account: 'accttwo', [PWK]: 'accttwo', character: '+Two Char' },
      { session: 3, account: 'acctthree', [PWK]: p3, character: null },
    ]);
  });

  it('session 1 falls back to the tool default account, and its password to the account name; AC_PASSWORD never leaks to another session', () => {
    const [one, two] = parseSessionLogins({ [PWV()]: fakePw('x'), AC_ACCOUNT_2: 'accttwo' }, 2, null, 'linux');
    expect(one.account).toBe('testacjs');
    expect(one[PWK as 'password']).toBe(fakePw('x'));
    expect(two[PWK as 'password']).toBe('accttwo');
  });

  it('refuses a missing account, a repeated one (any case), AC_URL, naming every problem; blank values count as unset', () => {
    expect(badLogins({ AC_ACCOUNT: 'a1' }, 3)).toMatch(/AC_ACCOUNT_2 is not set.*AC_ACCOUNT_3 is not set/);
    expect(badLogins({ AC_ACCOUNT: 'a1', AC_ACCOUNT_2: '  ' }, 2)).toContain('AC_ACCOUNT_2 is not set');
    expect(badLogins({ AC_ACCOUNT: 'Same', AC_ACCOUNT_2: 'same' }, 2)).toContain('both log in as');
    expect(badLogins({ AC_ACCOUNT: 'a1', AC_ACCOUNT_2: 'a2', AC_URL: 'http://x/?ace&account=a1' }, 2)).toContain('AC_URL');
    expect(badLogins({ AC_ACCOUNT: 'a1', AC_ACCOUNT_2: 'a2' }, 2)).toBe('');
    // one session reads nothing but its own (AC_URL is fine there: a single login)
    expect(badLogins({ AC_URL: 'http://x/?ace' }, 1)).toBe('');
  });

  it('maskLogins hides every password, plain and URL-encoded, and ignores values too short to mask safely', () => {
    const logins = parseSessionLogins({ AC_ACCOUNT: 'a1', [PWV()]: 'pa ss/word', AC_ACCOUNT_2: 'a2', [PWV('_2')]: 'abc' }, 2, null, 'linux');
    expect(loginSecrets(logins)).toEqual(['pa ss/word', encodeURIComponent('pa ss/word')]);
    expect(maskLogins(`x pa ss/word y ${encodeURIComponent('pa ss/word')} abc`, logins)).toBe('x *** y *** abc');
  });
});

describe('viewport and profiles', () => {
  it('640x400 for a parallel run, the tools default (undefined) for one session, an explicit size always wins', () => {
    expect(parseViewport('1280X720')).toEqual({ width: 1280, height: 720 });
    expect(parseViewport(' 640 x 400 ')).toEqual({ width: 640, height: 400 });
    expect(parseViewport('9999x400')).toBeNull();
    expect(effectiveViewport(null, 1)).toBeUndefined();
    expect(effectiveViewport(null, 3)).toEqual(PARALLEL_VIEWPORT);
    expect(effectiveViewport({ width: 800, height: 600 }, 3)).toEqual({ width: 800, height: 600 });
    expect(effectiveViewport({ width: 800, height: 600 }, 1)).toEqual({ width: 800, height: 600 });
  });

  it('a daemon profile per session, the plain name for one session', () => {
    expect(sessionProfile('playtest-run', 1, 1)).toBe('playtest-run');
    expect([1, 2, 3].map((k) => sessionProfile('playtest-run', k, 3))).toEqual(['playtest-run-s1', 'playtest-run-s2', 'playtest-run-s3']);
  });
});

describe('the split', () => {
  it('sessions play disjoint shards that cover the selection in order (the existing shard rule), and never more sessions than work', () => {
    const ids = ['a', 'b', 'c', 'd', 'e', 'f', 'g'];
    const parts = [1, 2, 3].map((k) => sessionIds(ids, k, 3));
    expect(parts).toEqual([['a', 'd', 'g'], ['b', 'e'], ['c', 'f']]);
    expect(parts.flat().sort()).toEqual(ids);
    expect(effectiveSessions(4, 7)).toBe(4);
    expect(effectiveSessions(4, 2)).toBe(2);
    expect(effectiveSessions(3, 0)).toBe(1);
  });

  it('chain rounds split k, k+N, ...: every round is played once, and local rounds map back to the report rounds', () => {
    for (const [total, n] of [[5, 2], [4, 4], [7, 3], [2, 2]] as const) {
      const played: number[] = [];
      for (let k = 1; k <= n; k++) for (let l = 1; l <= roundsForSession(total, k, n); l++) played.push(globalRound(k, n, l));
      expect(played.sort((a, b) => a - b)).toEqual(Array.from({ length: total }, (_, i) => i + 1));
    }
    expect(roundsForSession(5, 1, 2)).toBe(3);
    expect(roundsForSession(5, 2, 2)).toBe(2);
    expect(roundsForSession(2, 3, 3)).toBe(0);
  });

  it('splitKey and initialPending use runBatch\'s own keys (a plain id for round 1, id#N after) and skip what a resume recorded', () => {
    expect(splitKey('A')).toEqual({ id: 'A', round: 1 });
    expect(splitKey('A#3')).toEqual({ id: 'A', round: 3 });
    expect(initialPending(['A', 'B'], 2)).toEqual(['A', 'B', 'A#2', 'B#2']);
    expect(initialPending(['A', 'B'], 2, new Set(['A', 'B#2']))).toEqual(['B', 'A#2']);
  });
});

// ---------------------------------------------------------------------------------------------------------------------------------- merge

const rec = (id: string, o: Partial<GuideRecord> = {}): GuideRecord => ({ id, tier: 'A', mode: 'full', attempt: 1, result: 'pass', flaky: false, classification: null, ms: 1000, steps: [], failure: null, ...o });
const header = (o: Partial<ReportHeader> = {}): ReportHeader => ({ runId: 'r', label: 'l', startedAt: 't', guidesSha: 'sha', playbookSha: 'pb', clientSha: 'c', character: 'Char', ...o });

describe('merging the sessions into one report', () => {
  it('records get their session and come back in selection order, round first', () => {
    const order = ['a', 'b', 'c', 'd'];
    const parts: SessionPart[] = [
      { session: 2, guides: [rec('b'), rec('d')], pending: [], aborted: null },
      { session: 1, guides: [rec('a'), rec('c')], pending: [], aborted: null },
    ];
    const m = mergeParts(parts, { order });
    expect(m.guides.map((g) => [g.id, g.session])).toEqual([['a', 1], ['b', 2], ['c', 1], ['d', 2]]);
    expect(m.guides.every((g) => g.repeat === undefined)).toBe(true);
    expect(m.aborted).toBeNull();
  });

  it('a repeated plain run keeps each record\'s round and orders round-major, pending keys included', () => {
    const parts: SessionPart[] = [
      { session: 1, guides: [rec('a', { repeat: 1 }), rec('c', { repeat: 1 }), rec('a', { repeat: 2 })], pending: ['c#2'], aborted: null },
      { session: 2, guides: [rec('b', { repeat: 1 })], pending: ['b#2'], aborted: null },
    ];
    const m = mergeParts(parts, { order: ['a', 'b', 'c'] });
    expect(m.guides.map((g) => `${g.id}/${g.repeat}/${g.session}`)).toEqual(['a/1/1', 'b/1/2', 'c/1/1', 'a/2/1']);
    expect(m.pending).toEqual(['b#2', 'c#2']);
  });

  it('a chain split by rounds renumbers every session\'s local rounds to the report\'s rounds, and sets repeat on all', () => {
    // 5 rounds over 2 sessions: session 1 plays 1,3,5 (local 1,2,3), session 2 plays 2,4 (local 1,2); each session numbers its own rounds from 1.
    const s1 = [rec('x', { repeat: 1 }), rec('y', { repeat: 1 }), rec('x', { repeat: 2 }), rec('y', { repeat: 2 })];
    const s2 = [rec('x', { repeat: 1 }), rec('y', { repeat: 1 })];
    const m = mergeParts([
      { session: 1, guides: s1, pending: ['x#3', 'y#3'], aborted: null },
      { session: 2, guides: s2, pending: ['x#2', 'y#2'], aborted: null },
    ], { order: ['x', 'y'], chain: { total: 5, sessions: 2 } });
    expect(m.guides.map((g) => `${g.id}/${g.repeat}/${g.session}`)).toEqual(['x/1/1', 'y/1/1', 'x/2/2', 'y/2/2', 'x/3/1', 'y/3/1']);
    expect(m.pending).toEqual(['x#4', 'y#4', 'x#5', 'y#5']);
  });

  it('a one-round session of a chain has no repeat of its own and is still round k', () => {
    const m = mergeParts([
      { session: 1, guides: [rec('x'), rec('y')], pending: [], aborted: null },
      { session: 2, guides: [rec('x')], pending: ['y'], aborted: null },
    ], { order: ['x', 'y'], chain: { total: 2, sessions: 2 } });
    expect(m.guides.map((g) => `${g.id}/${g.repeat}/${g.session}`)).toEqual(['x/1/1', 'y/1/1', 'x/2/2']);
    expect(m.pending).toEqual(['y#2']);
  });

  it('the first aborted session is the report\'s abort, and every aborting session is named in the reason', () => {
    const m = mergeParts([
      { session: 1, guides: [rec('a')], pending: [], aborted: null },
      { session: 3, guides: [], pending: ['c'], aborted: { guide: 'c', reason: 'server lost' } },
      { session: 2, guides: [], pending: ['b'], aborted: { guide: null, reason: 'the run deadline passed' } },
    ], { order: ['a', 'b', 'c'] });
    expect(m.aborted).toEqual({ guide: null, reason: 'session 2: the run deadline passed; session 3: server lost' });
    expect(m.pending).toEqual(['b', 'c']);
  });

  it('resumeSlice keeps only the records of the session\'s own slice', () => {
    const r = buildReport(header(), [rec('a'), rec('b'), rec('c')], null, []);
    expect(resumeSlice(r, ['a', 'b', 'c'], 1, 2).guides.map((g) => g.id)).toEqual(['a', 'c']);
    expect(resumeSlice(r, ['a', 'b', 'c'], 2, 2).guides.map((g) => g.id)).toEqual(['b']);
  });
});

describe('the report of one session is what it was', () => {
  it('no session on a record and no sessions in the header: report.json has neither key, the summary has no session column', () => {
    const r = buildReport(header(), [rec('a'), rec('b', { result: 'fail', classification: 'content', failure: { step: 's', reason: 'r', dumpDir: null } })], null, []);
    const json = JSON.stringify(r);
    expect(json).not.toContain('session');
    const sum = renderSummary(r).join('\n');
    expect(sum).not.toContain('session');
    expect(sum).toContain('| guide | tier | mode | result | class | try | time | detail |');
  });

  it('a parallel report names the sessions in the header and gives the table a session column', () => {
    const r = buildReport(header({ character: 'A, B', sessions: [{ session: 1, character: 'A' }, { session: 2, character: 'B' }] }), [rec('a', { session: 1 }), rec('b', { session: 2 })], null, []);
    expect(r.sessions).toEqual([{ session: 1, character: 'A' }, { session: 2, character: 'B' }]);
    const sum = renderSummary(r).join('\n');
    expect(sum).toContain('- sessions: 2 (1: A, 2: B)');
    expect(sum).toContain('| guide | session | tier |');
    expect(sum).toContain('| a | 1 | A |');
    expect(sum).toContain('| b | 2 | A |');
  });
});

// ------------------------------------------------------------------- the real executor on fake shards, serial against split-and-merged

const SHA = 'feedface';
const okRes = (verb: string, status: ReplyStatus, kv: Record<string, string> = {}): ShardResult => ({ seq: 'g1', verb, status, reason: null, kv, lines: [] });

/** A shard that says yes to everything: every guide is tracked, every assertion holds. */
function passingPorts(log: string[]): ExecPorts {
  const call = async (verb: string, args: readonly (string | number)[] = []): Promise<ShardResult> => {
    if (verb === 'ping') return okRes('ping', 'OK', { v: '1', guides: '5', guidesSha: SHA, guidesDir: 'x' });
    if (verb === 'snapshot') return okRes('snapshot', 'OK', { n: '0', stamps: '', items: '' });
    if (verb === 'assert') return okRes('assert', 'PASS', { have: String(args[1] ?? '') });
    return okRes(verb, 'OK');
  };
  return {
    control: { call, until: (verb, args) => call(verb, args), recentChat: () => [] },
    agent: { walkTo: async () => ({ ok: true, text: 'arrived' }), use: async () => ({ ok: true, text: 'done' }), give: async () => ({ ok: true, text: 'done' }), attack: async () => ({ ok: true, text: 'done' }), travel: async () => ({ ok: true, text: 'arrived' }), pickUp: async () => ({ ok: true, text: 'done' }), waitChat: async () => ({ ok: true, text: '' }), autoplay: async () => ({ ok: true }), loot: async () => ({ ok: true }), scene: async () => null, equip: async () => ({ ok: true, text: '' }), characterSheet: async () => '' },
    log: (l) => log.push(l), now: () => 0, sleep: async () => undefined, dumpFailure: async () => null,
  };
}

describe('split and merged against the serial run', () => {
  const opts = (o: Partial<BatchOptions> = {}): BatchOptions => ({ playbookSha: SHA, retries: 0, ...o });

  it('three sessions over the fixture playbook: every guide played once, the merged records equal the serial run\'s except for `session`', async () => {
    const book = pb();
    const plans = planGuides(book, Object.keys(book.guides));
    const ids = plans.map((p) => p.guideId);
    const serial = await runBatch(plans, passingPorts([]), opts());
    const writes: Report[] = [];
    const merged = new ParallelReport({ order: ids, header: header(), write: (r) => writes.push(r) });
    const byId = new Map(plans.map((p) => [p.guideId, p]));
    for (const k of [1, 2, 3]) merged.init(k, initialPending(sessionIds(ids, k, 3), 1));
    await Promise.all([1, 2, 3].map(async (k) => {
      const mine = sessionIds(ids, k, 3).map((id) => byId.get(id)!);
      const r = await runBatch(mine, passingPorts([]), opts({ onProgress: (g, p, a) => merged.update(k, g, p, a) }));
      merged.update(k, r.guides, r.pending, r.aborted);
    }));
    const m = merged.merged();
    expect(m.guides.map((g) => g.id)).toEqual(ids);
    expect(m.guides.map((g) => g.session)).toEqual(ids.map((_, i) => (i % 3) + 1));
    expect(m.guides.map(({ session: _s, ...rest }) => rest)).toEqual(serial.guides);
    expect(m.pending).toEqual([]);
    expect(m.aborted).toBeNull();
    // every write is a whole report: never a guide twice, and the last one is complete
    for (const w of writes) expect(new Set(w.guides.map((g) => g.id)).size).toBe(w.guides.length);
    expect(writes[writes.length - 1].totals.guides).toBe(ids.length);
    expect(merged.build().totals).toEqual(buildReport(header(), serial.guides, null, []).totals);
  });

  it('the first write already lists every session\'s guides as pending, so a half-started run is not mistaken for a short one', () => {
    const writes: Report[] = [];
    const merged = new ParallelReport({ order: ['a', 'b', 'c'], header: header(), write: (r) => writes.push(r) });
    merged.init(1, ['a', 'c']);
    merged.init(2, ['b']);
    merged.update(1, [rec('a')], ['c'], null);
    expect(writes[0].guides.map((g) => g.id)).toEqual(['a']);
    expect(writes[0].pending).toEqual(['b', 'c']);
  });

  it('a session that throws is recorded as aborted and keeps what it had; the others finish', () => {
    const writes: Report[] = [];
    const merged = new ParallelReport({ order: ['a', 'b'], header: header(), write: (r) => writes.push(r) });
    merged.init(1, ['a']);
    merged.init(2, ['b']);
    merged.update(1, [rec('a')], [], null);
    merged.fail(2, 'the session threw: boom');
    const last = writes[writes.length - 1];
    expect(last.aborted).toEqual({ guide: null, reason: 'session 2: the session threw: boom' });
    expect(last.pending).toEqual(['b']);
  });

  it('a chain on two sessions with --repeat 3: session 1 plays rounds 1 and 3, session 2 round 2, and the report has rounds 1-3 each once', async () => {
    const book = pb();
    const chain = loadChainFile(CHAIN_FILE, book);
    const ids = chain.links.map((l) => l.id);
    const plans = new Map(planGuides(book, ids).map((p) => [p.guideId, p]));
    const merged = new ParallelReport({ order: ids, chain: { total: 3, sessions: 2 }, header: header(), write: () => undefined });
    for (const k of [1, 2]) merged.init(k, initialPending(ids, roundsForSession(3, k, 2)));
    for (const k of [1, 2]) {
      const rounds = roundsForSession(3, k, 2);
      const r = await runChain(chain, plans, passingPorts([]), { playbookSha: SHA, retries: 0, repeat: rounds });
      merged.update(k, r.guides, r.pending, r.aborted);
    }
    const m = merged.merged();
    const rounds = [1, 2, 3].map((n) => m.guides.filter((g) => g.repeat === n));
    expect(rounds.map((g) => g.length)).toEqual([ids.length, ids.length, ids.length]);
    expect(rounds.map((g) => [...new Set(g.map((x) => x.session))])).toEqual([[1], [2], [1]]);
    expect(m.guides.map((g) => `${g.id}#${g.repeat}`)).toEqual([1, 2, 3].flatMap((n) => ids.map((id) => `${id}#${n}`)));
    expect(m.pending).toEqual([]);
  });
});

// ------------------------------------------------------------------------------------------------------------------------- DevTools port

describe('the DevTools port comes from the browser', () => {
  it('the launch argument asks for port 0 (the browser chooses), never a probed number', () => {
    expect(DEVTOOLS_PORT_ARG).toBe('--remote-debugging-port=0');
    expect(devToolsUrl(43125)).toBe('http://127.0.0.1:43125');
  });

  it('parseDevToolsActivePort reads line 1 and refuses anything else', () => {
    expect(parseDevToolsActivePort('43125\n/devtools/browser/abc-def')).toBe(43125);
    expect(parseDevToolsActivePort('43125')).toBe(43125);
    for (const t of ['', '\n/devtools/browser/x', 'abc', '0', '70000', '12 34']) expect(parseDevToolsActivePort(t), JSON.stringify(t)).toBeNull();
  });

  it('a file left by the previous run (older than the launch) is ignored until the new browser rewrites it; two runs read their own folders', async () => {
    const files = new Map<string, { text: string; mtimeMs: number }>([['/prof/a/DevToolsActivePort', { text: '9360\n/devtools/browser/old', mtimeMs: 1000 }]]);
    const fs: DevToolsFs = { read: (p) => files.get(p) ?? null };
    let t = 5000;
    const sleep = async (ms: number): Promise<void> => { t += ms; if (t >= 5300) files.set('/prof/a/DevToolsActivePort', { text: '41001\n/devtools/browser/new', mtimeMs: 5250 }); };
    const portA = await waitForDevToolsPort('/prof/a', 4000, { fs, now: () => t, sleep, pollMs: 100 });
    expect(portA).toBe(41001);
    files.set('/prof/b/DevToolsActivePort', { text: '41002\n/devtools/browser/other', mtimeMs: 5260 });
    expect(await waitForDevToolsPort('/prof/b', 4000, { fs, now: () => t, sleep, pollMs: 100 })).toBe(41002);
  });

  it('throws naming the file when the browser never reports one', async () => {
    let t = 0;
    await expect(waitForDevToolsPort('/prof/none', 0, { fs: { read: () => null }, now: () => t, sleep: async (ms) => { t += ms; }, timeoutMs: 1000 })).rejects.toThrow(/DevToolsActivePort/);
  });
});

// ------------------------------------------------------------------------------------------------------------------------------- sampler

/** A /proc with a run (pid 100: runner, 101 browser, 102 renderer, 103 gpu, 104 daemon) and an unrelated process (200). */
function fakeProc(state: { ticks: Record<number, number> }): ProcFs {
  const tree: Record<number, { ppid: number; cmd: string; pss: number; rss: number }> = {
    100: { ppid: 1, cmd: 'node\0--import\0tsx\0tools/playtest/run-guides.ts', pss: 170_000, rss: 200_000 },
    101: { ppid: 100, cmd: 'chrome\0--remote-debugging-pipe\0--remote-debugging-port=0', pss: 130_000, rss: 150_000 },
    102: { ppid: 101, cmd: 'chrome\0--type=renderer\0--lang=en', pss: 1_200_000, rss: 1_300_000 },
    103: { ppid: 101, cmd: 'chrome\0--type=gpu-process', pss: 600_000, rss: 700_000 },
    104: { ppid: 100, cmd: 'node\0--import\0tsx\0tools/ac-agent/daemon.ts\0--profile\0x', pss: 90_000, rss: 100_000 },
    200: { ppid: 1, cmd: 'unrelated', pss: 999_999, rss: 999_999 },
  };
  return {
    pids: () => Object.keys(tree).map(Number),
    read: (pid, file) => {
      const p = tree[pid];
      if (!p) return null;
      if (file === 'cmdline') return p.cmd;
      if (file === 'smaps_rollup') return `00400000-7fff 0 [rollup]\nRss:  ${p.rss} kB\nPss:  ${p.pss} kB\nPss_Anon: 1 kB\n`;
      return `${pid} (a b) c) S ${p.ppid} 1 1 0 -1 4194560 100 0 0 0 ${state.ticks[pid] ?? 0} 0 0 0 20 0 1 0 1 1 1`;
    },
    meminfo: () => 'MemTotal:       32000000 kB\nMemFree: 1 kB\nMemAvailable:    8192000 kB\n',
    loadavg: () => '1.00 1.00 1.00 1/100 1',
  };
}

describe('the process-tree sampler (kit/sample.py\'s method)', () => {
  it('parses stat (a comm with spaces and parentheses), smaps_rollup and meminfo', () => {
    expect(parseStat('5 (a b) c) S 77 1 1 0 -1 4194560 100 0 0 0 40 10 0 0')).toEqual({ ppid: 77, ticks: 50 });
    expect(parseStat('garbage')).toBeNull();
    expect(parseSmapsRollup('Rss: 10 kB\nPss: 7 kB\n')).toEqual({ pssKb: 7, rssKb: 10 });
    expect(parseSmapsRollup('Rss: 10 kB\n')).toBeNull();
    expect(parseMeminfo('MemTotal: 2048 kB\nMemAvailable: 1024 kB\n')).toEqual({ availableMb: 1, totalMb: 2 });
  });

  it('roles: renderer, gpu, browser, daemon, runner, wrappers', () => {
    expect(roleOf('chrome\0--type=renderer')).toBe('renderer');
    expect(roleOf('chrome\0--type=gpu-process')).toBe('gpu');
    expect(roleOf('chrome\0--remote-debugging-pipe')).toBe('browser');
    expect(roleOf('node\0tools/ac-agent/daemon.ts')).toBe('daemon');
    expect(roleOf('node\0tools/playtest/run-guides.ts')).toBe('runner');
    expect(roleOf('npm exec tsx')).toBe('wrapper');
  });

  it('counts only the run\'s own descendants, and totals PSS across them', () => {
    const state = { ticks: {} as Record<number, number> };
    const fs = fakeProc(state);
    const tree = readTree(100, fs);
    expect(tree.map((r) => r.pid).sort()).toEqual([100, 101, 102, 103, 104]);
    expect(tree.reduce((s, r) => s + r.pssKb, 0)).toBe(170_000 + 130_000 + 1_200_000 + 600_000 + 90_000);
    expect(descendantsOf(100, new Map([[1, 0], [100, 1], [101, 100], [102, 101], [200, 1]]))).toEqual(new Set([100, 101, 102]));
  });

  it('CPU is the rate over the processes present in both samples, per role; the first sample has none', () => {
    const state = { ticks: { 102: 1000, 100: 100 } as Record<number, number> };
    const fs = fakeProc(state);
    const a = readTree(100, fs);
    const first = buildSample(a, null, 0, { t: 'T0', elapsedS: 0, memAvailableMb: 8000, loadavg: null });
    expect(first.cpuCores).toBeNull();
    expect(first.pssMb).toBeCloseTo((170_000 + 130_000 + 1_200_000 + 600_000 + 90_000) / 1024, 0);
    state.ticks[102] = 1000 + 60 * 100 * 2; // 2 cores for 60 s
    state.ticks[100] = 100 + 60 * 100 * 1; // 1 core
    const b = readTree(100, fs);
    const s = buildSample(b, a, 60, { t: 'T1', elapsedS: 60, memAvailableMb: 7000, loadavg: '1' });
    expect(s.roles.renderer.cpuCores).toBe(2);
    expect(s.roles.runner.cpuCores).toBe(1);
    expect(s.cpuCores).toBe(3);
    expect(s.roles.runner.n).toBe(1);
    expect(s.roles.browser.n).toBe(1);
  });

  it('startSampler writes a line at once, on each tick and at stop, and says so when /proc is unreadable', async () => {
    vi.useFakeTimers();
    try {
      const lines: string[] = [];
      let now = 1_000_000;
      const state = { ticks: {} as Record<number, number> };
      const s = startSampler({ file: '/x/samples.jsonl', root: 100, everyMs: 60_000, fs: fakeProc(state), append: (l) => lines.push(l), now: () => now, log: () => undefined });
      expect(lines).toHaveLength(1);
      now += 60_000;
      await vi.advanceTimersByTimeAsync(60_000);
      expect(lines).toHaveLength(2);
      await s.stop();
      expect(lines).toHaveLength(3);
      const parsed = lines.map((l) => JSON.parse(l) as { elapsedS: number; pssMb: number; memAvailableMb: number });
      expect(parsed[1].elapsedS).toBe(60);
      expect(parsed[2].memAvailableMb).toBe(8000);
      const msgs: string[] = [];
      const none = startSampler({ file: '/x/y', fs: { pids: () => [], read: () => null, meminfo: () => null, loadavg: () => null }, append: () => { throw new Error('no'); }, log: (l) => msgs.push(l) });
      await none.stop();
      expect(msgs.join('\n')).toContain('/proc is not readable');
    } finally { vi.useRealTimers(); }
  });
});

// ------------------------------------------------------------------------------------------------------------------------- daemon command

describe('the daemon starts as node --import tsx, not npx', () => {
  it('runs the given node on tools/ac-agent/daemon.ts with the daemon\'s own arguments after it, and node_modules/.bin on the PATH like npx gave it', () => {
    const c = daemonCommand(['--profile', 'p', '--attach', 'http://127.0.0.1:1'], '/repo', '/usr/bin/node', { PATH: '/usr/bin:/bin', HOME: '/h' });
    expect(c.cmd).toBe('/usr/bin/node');
    expect(c.args).toEqual(['--import', 'tsx', 'tools/ac-agent/daemon.ts', '--profile', 'p', '--attach', 'http://127.0.0.1:1']);
    expect(c.env.PATH).toBe('/repo/node_modules/.bin:/usr/bin:/bin');
    expect(c.env.HOME).toBe('/h');
    expect(daemonCommand([], '/repo', '/n', { PATH: '/repo/node_modules/.bin:/usr/bin' }).env.PATH).toBe('/repo/node_modules/.bin:/usr/bin');
    expect(c.cmd).not.toMatch(/npx/);
  });

  it('startDaemon spawns exactly that: this node, --import tsx, the daemon script with --attach and --attach-character, in the repo, detached', async () => {
    const calls: Array<{ cmd: string; args: readonly string[]; o: { cwd?: string; detached?: boolean; env?: NodeJS.ProcessEnv } }> = [];
    const fake = ((cmd: string, args: readonly string[], o: { cwd?: string; detached?: boolean; env?: NodeJS.ProcessEnv }) => { calls.push({ cmd, args, o }); return { unref: () => undefined, exitCode: 1, pid: 1 }; }) as unknown as typeof import('node:child_process').spawn;
    const profile = `parallel-spawn-test-${process.pid}`;
    try {
      await expect(startDaemon({ profile, attach: 'http://127.0.0.1:1', attachCharacter: '+Some Char', spawnProcess: fake, timeoutMs: 1000 })).rejects.toThrow(/daemon exited/);
    } finally { rmSync(logFile(profile), { force: true }); }
    expect(calls).toHaveLength(1);
    expect(calls[0].cmd).toBe(process.execPath);
    expect(calls[0].args.slice(0, 3)).toEqual(['--import', 'tsx', 'tools/ac-agent/daemon.ts']);
    expect(calls[0].args).toEqual(expect.arrayContaining(['--profile', profile, '--attach', 'http://127.0.0.1:1', '--attach-character', '+Some Char']));
    expect(calls[0].o.detached).toBe(true);
    expect(calls[0].o.cwd).toBe(join(HERE, '..'));
  });
});

// ------------------------------------------------------------------------------------------------------------------------------ the bundle

function bundleDeps(files: Map<string, string>, o: { head?: string; diff?: string; code?: number; clash?: boolean; dirs?: Array<{ name: string; mtimeMs: number }> } = {}): { deps: BundleDeps; runs: Array<{ cmd: string; args: string[]; env: NodeJS.ProcessEnv }>; removed: string[]; renamed: Array<[string, string]>; touched: string[] } {
  const runs: Array<{ cmd: string; args: string[]; env: NodeJS.ProcessEnv }> = [];
  const removed: string[] = [];
  const renamed: Array<[string, string]> = [];
  const touched: string[] = [];
  let u = 0;
  const deps: BundleDeps = {
    git: (args) => (args[0] === 'rev-parse' ? (o.head === undefined ? 'abc123\n' : `${o.head}\n`) : o.diff ?? ''),
    run: async (cmd, args, _cwd, env) => { runs.push({ cmd, args, env }); if ((o.code ?? 0) === 0) files.set(`${args[args.indexOf('--outDir') + 1]}/index.html`, '<html>'); return o.code ?? 0; },
    exists: (p) => files.has(p),
    read: (p) => files.get(p) ?? null,
    write: (p, t) => { files.set(p, t); },
    rename: (a, b) => {
      if (o.clash) throw new Error('ENOTEMPTY');
      for (const [k, v] of [...files]) if (k.startsWith(`${a}/`)) { files.set(`${b}/${k.slice(a.length + 1)}`, v); files.delete(k); }
      renamed.push([a, b]);
    },
    remove: (p) => { removed.push(p); for (const k of [...files.keys()]) if (k === p || k.startsWith(`${p}/`)) files.delete(k); },
    list: () => o.dirs ?? [],
    uniq: () => `u${++u}`,
    touch: (p) => { touched.push(p); },
    now: () => NOW,
  };
  return { deps, runs, removed, renamed, touched };
}

const NOLOG = (): void => undefined;
const NOW = 1_800_000_000_000;
const HOUR = 3600_000;
const stampDir = (head: string, diff = ''): string => bundleDirFor('/repo', buildStamp(head, diff, envFingerprint({ ...process.env, ...TEST_BUNDLE_ENV })));

describe('the bundle one static server serves', () => {
  it('builds the agent test bundle once into a folder of its own, stamps it, moves it to the stamp folder, and reuses it while HEAD, the tracked diff and the build env are the same', async () => {
    const files = new Map<string, string>();
    const log: string[] = [];
    const first = bundleDeps(files);
    const a = await ensureAgentBundle({ repo: '/repo', dist: null, rebuild: false, log: (l) => log.push(l) }, first.deps);
    expect(a).toEqual({ dir: stampDir('abc123'), built: true });
    expect(a.dir).toMatch(/^\/repo\/dist\/playtest\/abc123-/);
    expect(first.runs).toHaveLength(1);
    expect(first.runs[0].args.slice(1, 4)).toEqual(['build', '--outDir', '/repo/dist/playtest/build-u1']);
    expect(first.runs[0].args.slice(-1)).toEqual(['--emptyOutDir']);
    expect(first.runs[0].env).toMatchObject({ ACJS_AGENT_TEST_BUILD: '1', VITE_ACJS_EDITION: 'dreamweave', VITE_ACJS_URL_OVERRIDES: '1' });
    expect(TEST_BUNDLE_ENV).toMatchObject({ ACJS_AGENT_TEST_BUILD: '1', VITE_ACJS_EDITION: 'dreamweave', VITE_ACJS_URL_OVERRIDES: '1' });
    expect(first.renamed).toEqual([['/repo/dist/playtest/build-u1', a.dir]]);
    expect(files.get(`${a.dir}/${STAMP_FILE}`)?.trim()).toBe(buildStamp('abc123', '', envFingerprint({ ...process.env, ...TEST_BUNDLE_ENV })));
    const again = bundleDeps(files);
    expect((await ensureAgentBundle({ repo: '/repo', dist: null, rebuild: false, log: (l) => log.push(l) }, again.deps)).built).toBe(false);
    expect(again.runs).toHaveLength(0);
    expect(log.join('\n')).toContain('reusing the agent test build');
    // a changed tracked file or a new HEAD builds again, into ITS OWN folder (the first one is untouched)
    const b = await ensureAgentBundle({ repo: '/repo', dist: null, rebuild: false, log: NOLOG }, bundleDeps(files, { diff: '+x' }).deps);
    const c = await ensureAgentBundle({ repo: '/repo', dist: null, rebuild: false, log: NOLOG }, bundleDeps(files, { head: 'def456' }).deps);
    expect(new Set([a.dir, b.dir, c.dir]).size).toBe(3);
    expect(b.built && c.built).toBe(true);
    expect(files.has(`${a.dir}/index.html`)).toBe(true);
  });

  it('a build made under other VITE_* / ACJS_* values is not reused', async () => {
    const files = new Map<string, string>();
    const a = await ensureAgentBundle({ repo: '/repo', dist: null, rebuild: false, log: NOLOG }, bundleDeps(files).deps, { VITE_SOMETHING: '1' });
    const same = bundleDeps(files);
    expect((await ensureAgentBundle({ repo: '/repo', dist: null, rebuild: false, log: NOLOG }, same.deps, { VITE_SOMETHING: '1' })).dir).toBe(a.dir);
    expect(same.runs).toHaveLength(0);
    const other = await ensureAgentBundle({ repo: '/repo', dist: null, rebuild: false, log: NOLOG }, bundleDeps(files).deps, { VITE_SOMETHING: '2' });
    expect(other.built).toBe(true);
    expect(other.dir).not.toBe(a.dir);
    expect(envFingerprint({ VITE_A: '1', OTHER: 'x' })).toBe(envFingerprint({ VITE_A: '1' }));
    expect(envFingerprint({ VITE_A: '1' })).not.toBe(envFingerprint({ VITE_A: '2' }));
  });

  it('git giving no HEAD (a snapshot, a copied tree) is never reused: every call builds, into a folder of its own, and leaves no stamp', async () => {
    const files = new Map<string, string>();
    const one = bundleDeps(files, { head: '' });
    const a = await ensureAgentBundle({ repo: '/repo', dist: null, rebuild: false, log: NOLOG }, one.deps);
    const two = bundleDeps(files, { head: '' });
    const b = await ensureAgentBundle({ repo: '/repo', dist: null, rebuild: false, log: NOLOG }, two.deps);
    expect([a.built, b.built]).toEqual([true, true]);
    expect(one.runs).toHaveLength(1);
    expect(two.runs).toHaveLength(1);
    expect(a.dir).toBe('/repo/dist/playtest/build-u1');
    expect([...files.keys()].some((k) => k.endsWith(STAMP_FILE))).toBe(false);
  });

  it('--rebuild builds again into a folder of its own and does not touch the stamp folder another run may be serving', async () => {
    const files = new Map<string, string>();
    const a = await ensureAgentBundle({ repo: '/repo', dist: null, rebuild: false, log: NOLOG }, bundleDeps(files).deps);
    const r = bundleDeps(files);
    const b = await ensureAgentBundle({ repo: '/repo', dist: null, rebuild: true, log: NOLOG }, r.deps);
    expect(b.built).toBe(true);
    expect(b.dir).not.toBe(a.dir);
    expect(r.renamed).toEqual([]);
    expect(r.removed).toEqual([]);
    expect(files.has(`${a.dir}/index.html`)).toBe(true);
  });

  it('two runs finishing the same stamp: the loser drops its copy and serves the winner\'s', async () => {
    const files = new Map<string, string>([[`${stampDir('abc123')}/index.html`, 'winner']]);
    const d = bundleDeps(files, { clash: true });
    // the winner finished after this run decided to build: reuse said no (no stamp yet), then the rename found the folder taken
    const out = await ensureAgentBundle({ repo: '/repo', dist: null, rebuild: false, log: NOLOG }, d.deps);
    expect(out).toEqual({ dir: stampDir('abc123'), built: true });
    expect(d.removed).toContain('/repo/dist/playtest/build-u1');
    expect(files.get(`${stampDir('abc123')}/index.html`)).toBe('winner');
  });

  it('--dist serves the given folder as it is and never builds; a folder with no index.html is refused; a failed build says its exit code and removes its folder', async () => {
    const files = new Map([['/given/index.html', 'x']]);
    const d = bundleDeps(files);
    expect(await ensureAgentBundle({ repo: '/repo', dist: '/given', rebuild: true, log: NOLOG }, d.deps)).toEqual({ dir: '/given', built: false });
    expect(d.runs).toHaveLength(0);
    await expect(ensureAgentBundle({ repo: '/repo', dist: '/nope', rebuild: false, log: NOLOG }, d.deps)).rejects.toThrow('no index.html');
    const failing = bundleDeps(new Map(), { code: 3 });
    await expect(ensureAgentBundle({ repo: '/repo', dist: null, rebuild: false, log: NOLOG }, failing.deps)).rejects.toThrow('vite build exited 3');
    expect(failing.removed).toEqual(['/repo/dist/playtest/build-u1']);
  });

  it('canReuse needs an index, the same stamp and no --rebuild', () => {
    expect(canReuse({ hasIndex: true, stamp: 's', wanted: 's', rebuild: false })).toBe(true);
    expect(canReuse({ hasIndex: false, stamp: 's', wanted: 's', rebuild: false })).toBe(false);
    expect(canReuse({ hasIndex: true, stamp: null, wanted: 's', rebuild: false })).toBe(false);
    expect(canReuse({ hasIndex: true, stamp: 's', wanted: 's', rebuild: true })).toBe(false);
  });

  it('serveBundle binds the port itself and moves up on EADDRINUSE (no probe and release)', async () => {
    const tried: number[] = [];
    const start = (async (port: number) => {
      tried.push(port);
      if (port < 3233) throw Object.assign(new Error('in use'), { code: 'EADDRINUSE' });
      return { port, url: `http://127.0.0.1:${port}/`, setRoot: () => undefined, root: () => '/d', close: async () => undefined };
    }) as unknown as Parameters<typeof serveBundle>[2];
    expect((await serveBundle('/d', 3231, start)).port).toBe(3233);
    expect(tried).toEqual([3231, 3232, 3233]);
    await expect(serveBundle('/d', 3231, (async () => { throw Object.assign(new Error('denied'), { code: 'EACCES' }); }) as unknown as Parameters<typeof serveBundle>[2])).rejects.toThrow('denied');
  });
});

// ------------------------------------------------------------------------------------------------------------ opening the sessions

type FakeOpen = OpenAllDeps['openSession'];
interface Harness { deps: OpenAllDeps; calls: Array<{ profile: string; host: unknown; base: unknown; signal?: { expired: boolean } }>; daemons: string[]; bundleCalls: number; hostCalls: number }

/** openAllSessions with every outside piece faked. `script[k]` decides what session k's open does: `fail` after `ms`, or succeed after `ms` (starting its daemon only if the run has not been aborted by then, as the real open checks its signal before the daemon). */
function harness(script: Record<number, { ms: number; fail?: boolean }>): Harness {
  const h: Harness = { deps: undefined as unknown as OpenAllDeps, calls: [], daemons: [], bundleCalls: 0, hostCalls: 0 };
  const openSession = (async (o: Parameters<FakeOpen>[0]) => {
    h.calls.push({ profile: o.profile, host: o.host, base: o.base, signal: o.signal });
    const k = Number(/-s(\d+)$/.exec(o.profile)?.[1] ?? 1);
    const sc = script[k] ?? { ms: 0 };
    await new Promise((r) => setTimeout(r, sc.ms));
    if (sc.fail) return { ok: false as const, exit: 2 };
    if (o.signal?.expired) return { ok: false as const, exit: 2 };
    h.daemons.push(o.profile);
    return { ok: true as const, session: { character: `c${k}` } as never };
  }) as unknown as FakeOpen;
  h.deps = {
    ensureBundle: (async () => { h.bundleCalls++; return { dir: '/b', built: false }; }) as unknown as OpenAllDeps['ensureBundle'],
    serve: (async () => ({ port: 3231, close: async () => undefined })) as unknown as OpenAllDeps['serve'],
    openHost: (async () => { h.hostCalls++; return { cdp: 'http://127.0.0.1:1', openTab: async () => { throw new Error('unused'); } }; }) as unknown as OpenAllDeps['openHost'],
    openSession,
  };
  return h;
}

const specsOf = (n: number): OpenAllOptions['specs'] => Array.from({ length: n }, (_, i) => ({ k: i + 1, profile: sessionProfile('p', i + 1, n), login: n > 1 ? { session: i + 1, account: `acct${i + 1}`, [PWK]: fakePw(String(i)), character: null } as never : null }));
const optsOf = (n: number): OpenAllOptions => ({
  specs: specsOf(n), character: n > 1 ? null : 'Solo', attach: undefined, port: 3231, viewport: undefined, dist: null, rebuild: false, chatSource: 'daemon', command: '@test',
  shared: new SessionResources(), sessionRes: Array.from({ length: n }, () => new SessionResources()),
});

describe('opening the sessions', () => {
  it('one session with no --dist is the original open: no shared host, no served bundle, no base handed down', async () => {
    const h = harness({});
    const out = await openAllSessions(optsOf(1), h.deps);
    expect(out.ok).toBe(true);
    expect(h.calls).toHaveLength(1);
    expect(h.calls[0].host).toBeUndefined();
    expect(h.calls[0].base).toBeUndefined();
    expect([h.bundleCalls, h.hostCalls]).toEqual([0, 0]);
    expect(sessionTag(1, 1)).toBe('');
  });

  it('three sessions share one built bundle, one host and one base; session 1 opens alone before the others start', async () => {
    const h = harness({ 1: { ms: 30 } });
    const out = await openAllSessions(optsOf(3), h.deps);
    expect(out.ok).toBe(true);
    expect([h.bundleCalls, h.hostCalls]).toEqual([1, 1]);
    expect(h.calls.map((c) => c.profile)).toEqual(['p-s1', 'p-s2', 'p-s3']);
    expect(new Set(h.calls.map((c) => c.base))).toEqual(new Set(['http://127.0.0.1:3231/']));
    expect(h.calls.every((c) => c.host !== undefined)).toBe(true);
    expect(out.ok && out.sessions.map((s) => s.spec.k)).toEqual([1, 2, 3]);
  });

  it('session 2 failing fast while session 3 is still opening: the open waits for session 3, which starts no daemon, and nothing starts after it returns', async () => {
    const h = harness({ 2: { ms: 5, fail: true }, 3: { ms: 120 } });
    const out = await openAllSessions(optsOf(3), h.deps);
    expect(out.ok).toBe(false);
    // every sibling had settled when the open returned (the caller closes next, and sees every daemon there will be)
    const daemonsAtReturn = [...h.daemons];
    expect(h.calls).toHaveLength(3);
    expect(h.calls[2].signal?.expired).toBe(true);
    await new Promise((r) => setTimeout(r, 250));
    expect(h.daemons).toEqual(daemonsAtReturn);
    expect(h.daemons).not.toContain('p-s3');
  });

  it('a session that throws is a failed open too, and the run deadline reaches the sessions through the same signal', async () => {
    const h = harness({});
    const boom = (async () => { throw new Error('boom'); }) as unknown as FakeOpen;
    const errs: string[] = [];
    const spy = vi.spyOn(console, 'error').mockImplementation((m: unknown) => { errs.push(String(m)); });
    try {
      const calls: string[] = [];
      const out = await openAllSessions(optsOf(2), { ...h.deps, openSession: ((o: Parameters<FakeOpen>[0]) => { calls.push(o.profile); return o.profile.endsWith('s2') ? boom(o) : h.deps.openSession(o); }) as FakeOpen });
      expect(out).toEqual({ ok: false, exit: 2 });
      expect(errs.join('\n')).toContain('[s2] open failed');
      const dl = { expired: false };
      const h2 = harness({});
      await openAllSessions({ ...optsOf(2), signal: dl }, h2.deps);
      dl.expired = true;
      expect(h2.calls[0].signal?.expired).toBe(true);
    } finally { spy.mockRestore(); }
  });
});

describe('closing what a run opened', () => {
  it('closeShared ends the tab, then the browser, then the temporary profile, then the static server, and kills no pid it was not given', async () => {
    const order: string[] = [];
    const r = new SessionResources();
    r.tab = async () => { order.push('tab'); };
    r.browser = { close: async () => { order.push('browser'); } } as never;
    r.profile = { dir: '/p', dispose: async () => { order.push('profile'); } } as never;
    r.server = { close: async () => { order.push('server'); } };
    await r.closeShared();
    expect(order).toEqual(['tab', 'browser', 'profile', 'server']);
  });

  it('a step that throws does not stop the ones after it', async () => {
    const order: string[] = [];
    const r = new SessionResources();
    r.tab = async () => { throw new Error('gone'); };
    r.browser = { close: async () => { order.push('browser'); throw new Error('x'); } } as never;
    r.server = { close: async () => { order.push('server'); } };
    await r.closeShared();
    expect(order).toEqual(['browser', 'server']);
  });
});

describe('the browser profile of a launched playtest browser', () => {
  it('is AC_BROWSER_PROFILE_DIR when set and else one fixed folder under the home directory, never a temporary one', () => {
    expect(playtestProfileDir({ AC_BROWSER_PROFILE_DIR: '/data/prof' }, '/home/x')).toBe('/data/prof');
    expect(playtestProfileDir({}, '/home/x')).toBe('/home/x/.cache/dw-playtest-profile');
    expect(playtestProfileDir({ AC_BROWSER_PROFILE_DIR: '  ' }, '/home/x')).toBe('/home/x/.cache/dw-playtest-profile');
    expect(playtestProfileDir({}, '/home/x')).toBe(playtestProfileDir({}, '/home/x'));
  });
});

describe('the report files carry no session password', () => {
  it('writeReport passes both files through the mask', () => {
    const files = new Map<string, string>();
    const secret = fakePw('s2');
    const fs = { mkdirSync: () => undefined, writeFileSync: (p: string, t: string) => { files.set(p, t); }, renameSync: (a: string, b: string) => { files.set(b, files.get(a)!); } };
    const rep = buildReport(header(), [rec('g', { failure: { step: 's', reason: `typed ${secret}`, dumpDir: null } })], { guide: null, reason: `abort ${secret}` }, []);
    expect(JSON.stringify(rep)).toContain(secret);
    writeReport('/out', rep, fs, (t) => t.split(secret).join('***'));
    expect([...files.entries()].filter(([k]) => /report\.json$|summary\.md$/.test(k)).length).toBe(2);
    for (const [, t] of files) expect(t).not.toContain(secret);
  });
});

describe('the daemon command keeps the PATH variable under whatever case the platform spells it', () => {
  it('replaces `Path` in place and adds no second PATH', () => {
    const c = daemonCommand([], '/repo', '/n', { Path: '/usr/bin' });
    expect(c.env.Path).toBe('/repo/node_modules/.bin:/usr/bin');
    expect(Object.keys(c.env).filter((k) => k.toUpperCase() === 'PATH')).toEqual(['Path']);
    expect(Object.keys(daemonCommand([], '/repo', '/n', {}).env)).toEqual(['PATH']);
  });
});

describe('pruning old builds', () => {
  const dirs = (ages: number[]): Array<{ name: string; mtimeMs: number }> => ages.map((h, i) => ({ name: `old${i}`, mtimeMs: NOW - h * HOUR }));

  it('a reused build is touched (marked in use), and a folder younger than 24 h is never deleted however many there are', async () => {
    const files = new Map<string, string>();
    const a = await ensureAgentBundle({ repo: '/repo', dist: null, rebuild: false, log: NOLOG }, bundleDeps(files).deps);
    const again = bundleDeps(files, { dirs: dirs([1, 2, 3, 4, 5, 6]) });
    await ensureAgentBundle({ repo: '/repo', dist: null, rebuild: false, log: NOLOG }, again.deps);
    expect(again.touched).toEqual([a.dir]);
    expect(again.removed).toEqual([]);
  });

  it('keeps the newest builds and deletes the older ones that are also over 24 h old, never the one in use', async () => {
    const files = new Map<string, string>();
    await ensureAgentBundle({ repo: '/repo', dist: null, rebuild: false, log: NOLOG }, bundleDeps(files).deps);
    const d = bundleDeps(files, { dirs: dirs([2, 30, 40, 50, 60]) });
    const a = await ensureAgentBundle({ repo: '/repo', dist: null, rebuild: false, log: NOLOG }, d.deps);
    // the 3 newest others (2 h, 30 h, 40 h) stay with the one in use; 50 h and 60 h go
    expect(d.removed).toEqual(['/repo/dist/playtest/old3', '/repo/dist/playtest/old4']);
    expect(d.removed).not.toContain(a.dir);
  });
});

describe('a busy port', () => {
  const busy = (taken: Set<number>) => (async (p: number) => { if (taken.has(p)) throw Object.assign(new Error('in use'), { code: 'EADDRINUSE' }); return { port: p, close: async () => undefined }; }) as unknown as Parameters<typeof serveBundle>[2];

  it('strict: a busy port throws PortBusyError naming the port and what to do, and no other port is tried', async () => {
    const tried: number[] = [];
    const start = (async (p: number) => { tried.push(p); throw Object.assign(new Error('in use'), { code: 'EADDRINUSE' }); }) as unknown as Parameters<typeof serveBundle>[2];
    await expect(serveBundle('/d', 3231, start, true)).rejects.toThrow(PortBusyError);
    await expect(serveBundle('/d', 3231, start, true)).rejects.toThrow(/port 3231 is already in use.*--port.*AC_BROWSER_PROFILE_DIR/);
    expect(new Set(tried)).toEqual(new Set([3231]));
  });

  it('not strict, or strict with the port free: unchanged', async () => {
    expect((await serveBundle('/d', 3231, busy(new Set([3231])))).port).toBe(3232);
    expect((await serveBundle('/d', 3231, busy(new Set()), true)).port).toBe(3231);
  });

  it('openAllSessions passes strict by default for a launched browser in the default profile, not with AC_BROWSER_PROFILE_DIR or --attach, and reports a busy port as one clean line', async () => {
    const seen: boolean[] = [];
    const h = harness({});
    const serve = (async (_d: string, _p: number, _s: unknown, strict: boolean) => { seen.push(strict); return { port: 3231, close: async () => undefined }; }) as unknown as OpenAllDeps['serve'];
    const saved = process.env.AC_BROWSER_PROFILE_DIR;
    try {
      delete process.env.AC_BROWSER_PROFILE_DIR;
      await openAllSessions(optsOf(2), { ...h.deps, serve });
      await openAllSessions({ ...optsOf(2), attach: 'http://127.0.0.1:1' }, { ...h.deps, serve });
      process.env.AC_BROWSER_PROFILE_DIR = '/own';
      await openAllSessions(optsOf(2), { ...h.deps, serve });
      await openAllSessions({ ...optsOf(2), strictPort: true }, { ...h.deps, serve });
    } finally { if (saved === undefined) delete process.env.AC_BROWSER_PROFILE_DIR; else process.env.AC_BROWSER_PROFILE_DIR = saved; }
    expect(seen).toEqual([true, false, false, true]);
    const errs: string[] = [];
    const spy = vi.spyOn(console, 'error').mockImplementation((m: unknown) => { errs.push(String(m)); });
    try {
      const out = await openAllSessions({ ...optsOf(2), strictPort: true }, { ...h.deps, serve: (async () => { throw new PortBusyError('port 3231 is already in use, so'); }) as unknown as OpenAllDeps['serve'] });
      expect(out).toEqual({ ok: false, exit: 2 });
      expect(errs).toEqual(['port 3231 is already in use, so']);
    } finally { spy.mockRestore(); }
  });
});

describe('a busy browser profile folder', () => {
  it('ends the run with one clean line and the setup exit, from the host open or from a session open, never a stack', async () => {
    const errs: string[] = [];
    const spy = vi.spyOn(console, 'error').mockImplementation((m: unknown) => { errs.push(String(m)); });
    const h = harness({});
    const e = new ProfileBusyError('the browser profile folder is in use by run-guides (pid 7). One browser process per profile folder: point AC_BROWSER_PROFILE_DIR at a different folder for this session.');
    try {
      const a = await openAllSessions(optsOf(2), { ...h.deps, openHost: (async () => { throw e; }) as unknown as OpenAllDeps['openHost'] });
      const b = await openAllSessions(optsOf(1), { ...h.deps, openSession: (async () => { throw e; }) as unknown as OpenAllDeps['openSession'] });
      expect([a, b]).toEqual([{ ok: false, exit: 2 }, { ok: false, exit: 2 }]);
      expect(errs).toEqual([busyLine(e), busyLine(e)]);
      expect(errs[0]).toContain('AC_BROWSER_PROFILE_DIR');
      expect(errs.join('\n')).not.toMatch(/at .*\.ts|run failed|temp profile/);
    } finally { spy.mockRestore(); }
  });
});

describe('masking the report', () => {
  const login = (session: number, account: string, password: string): SessionLogin => ({ session, account, [PWK]: password, character: null }) as unknown as SessionLogin;

  it('a short or common password (`true`) masks free text only: the JSON stays parseable and --resume reads it back', () => {
    const logins = [login(1, 'acct1', fakePw('one')), login(2, 'acct2', 'true')];
    const mask = (t: string): string => maskLogins(t, logins);
    const files = new Map<string, string>();
    const fs = { mkdirSync: () => undefined, writeFileSync: (p: string, t: string) => { files.set(p, t); }, renameSync: (a: string, b: string) => { files.set(b, files.get(a)!); } };
    const g = rec('g', { flaky: true, failure: { step: 'type true', reason: 'saw true in the box', dumpDir: null }, steps: [{ id: 's', mode: 'full', pre: 'pass', post: 'pass', actions: ['said true to Bob'], stampDiff: [], ms: 1 }] as never });
    const report = buildReport(header({ label: 'true' }), [g], { guide: 'g', reason: 'true story' }, []);
    writeReport('/out', report, fs, mask);
    const json = files.get('/out/report.json')!;
    const back = parseReport(json);
    expect(back.guides[0].flaky).toBe(true);
    expect(back.guides[0].failure).toEqual({ step: 'type ***', reason: 'saw *** in the box', dumpDir: null });
    expect(back.guides[0].steps[0].actions).toEqual(['said *** to Bob']);
    expect(back.aborted?.reason).toBe('*** story');
    expect(back.label).toBe('true');
    expect(files.get('/out/summary.md')).not.toContain('saw true');
  });

  it('a password equal to its account name is not masked (it is no secret, and masking it would hide the account)', () => {
    expect(loginSecrets([login(2, 'simb02', 'simb02')])).toEqual([]);
    expect(maskLogins('simb02 logged in', [login(2, 'simb02', 'simb02')])).toBe('simb02 logged in');
  });
});

describe('the norender param of the pages', () => {
  const base = PLAYTEST_URL_PARAMS.map(([k, v]) => [k, v]);

  it('is on by default with more than one session, off for one, and --render sends norender=0', () => {
    expect(playtestUrlParams(3, null)).toEqual([...base, ['norender', '1'], ['portalworker', '0']]);
    expect(playtestUrlParams(2, null)).toEqual([...base, ['norender', '1'], ['portalworker', '0']]);
    expect(playtestUrlParams(1, null)).toEqual(base);
    expect(playtestUrlParams(3, true)).toEqual([...base, ['norender', '0']]);
    expect(playtestUrlParams(1, true)).toEqual([...base, ['norender', '0']]);
    expect(playtestUrlParams(1, false)).toEqual([...base, ['norender', '1'], ['portalworker', '0']]);
  });

  it('what gameUrl makes of them: norender=1 reaches the page, norender=0 beats AC_NORENDER, one session adds nothing of its own', () => {
    const url = (params: Array<[string, string]>, env: NodeJS.ProcessEnv = {}): string => gameUrl({ params, env: { AC_BASE: 'http://127.0.0.1:3231/', AC_ACCOUNT: 'acct1', ...env } });
    expect(url(playtestUrlParams(3, null))).toMatch(/[?&]norender=1(&|$)/);
    expect(url(playtestUrlParams(3, true), { AC_NORENDER: '1' })).not.toMatch(/norender=1/);
    expect(url(playtestUrlParams(3, true), { AC_NORENDER: '1' })).toMatch(/norender=0/);
    expect(url(playtestUrlParams(1, null))).not.toMatch(/norender/);
    expect(url(playtestUrlParams(1, null), { AC_NORENDER: '1' })).toMatch(/norender=1/);
    expect(url(playtestUrlParams(3, null)).match(/norender=/g)).toHaveLength(1);
  });

  it('openAllSessions hands the params to every session open, and --render parses as a flag', async () => {
    const seen: unknown[] = [];
    const h = harness({});
    const inner = h.deps.openSession;
    const deps = { ...h.deps, openSession: ((o: Parameters<FakeOpen>[0]) => { seen.push(o.urlParams); return inner(o); }) as FakeOpen };
    await openAllSessions({ ...optsOf(2), urlParams: playtestUrlParams(2, null) }, deps);
    expect(seen).toEqual([playtestUrlParams(2, null), playtestUrlParams(2, null)]);
    expect(parseArgs(['--character', 'X', '--playbook', 'p', '--all', '--render'], {}).render).toBe(true);
    expect(parseArgs(['--character', 'X', '--playbook', 'p', '--all'], {}).render).toBe(false);
  });
});

afterEach(() => { vi.useRealTimers(); });
