/**
 * tools/playtest run-guides: the CLI's argument rules, the chain file (the committed onboarding chain is validated against the committed fixture
 * playbook), the guide list and shard slicing, the stamp table, and the report writer. No browser, no shard.
 */
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import * as fsMod from 'node:fs';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { loadPlaybookFile, type Playbook } from '../tools/playtest/playbook.ts';
import { planGuides } from '../tools/playtest/planner.ts';
import { defaultRunTimeoutS, onRunDeadline, parseArgs, readSheetWithin, selectIds, SHEET_READ_MS, stampReaders, UsageError } from '../tools/playtest/run-guides.ts';
import { ChainError, guideReadStamps, loadChainFile, parseChain, parseGuideList, parseShard, shardSlice, stepStampReader, gateStampReader } from '../tools/playtest/run-data.ts';
import { withGateErases } from '../tools/playtest/executor.ts';
import { asciiEscape, buildReport, computeTotals, loadReport, roundStats, parseReport, renderSummary, ReportError, runDirName, writeReport, type GuideRecord, type ReportFs } from '../tools/playtest/report.ts';
import { agentAnswer, makeAgentPort } from '../tools/playtest/session.ts';
import { result as toolResult, TOOL_BY_NAME } from '../tools/ac-agent/tools.ts';
import { toolContent } from '../tools/ac-agent/mcp-server.ts';

const HERE = dirname(fileURLToPath(import.meta.url));
const FIXTURE = join(HERE, 'fixtures', 'playtest', 'playbook-onboarding.json');
const CHAIN_FILE = join(HERE, '..', 'tools', 'playtest', 'chains', 'onboarding.json');
const pb = (): Playbook => loadPlaybookFile(FIXTURE);

const dirs: string[] = [];
afterEach(() => { for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true }); });

const bad = (argv: string[]): string => { try { parseArgs(argv, {}); } catch (e) { if (e instanceof UsageError) return e.message; throw e; } return ''; };

describe('run-guides arguments', () => {
  it('parses a guide run with the defaults', () => {
    const a = parseArgs(['--playbook', 'p.json', '--character', '+Simb One', '--guide', 'A, B'], {});
    expect(a).toMatchObject({ playbook: 'p.json', character: '+Simb One', selection: { ids: ['A', 'B'] }, repeat: 1, retries: 1, stopOnFail: false, optional: false, shard: null, planOnly: false, resume: null, chain: null, allowUnknownSha: false, guideTimeoutS: null, stepTimeoutS: 90 });
  });

  it('takes --flag=value and a character from AC_CHARACTER', () => {
    const a = parseArgs(['--playbook=p.json', '--all', '--shard=2/3', '--retries=0', '--repeat=4'], { AC_CHARACTER: 'Env Char' });
    expect(a).toMatchObject({ character: 'Env Char', selection: { all: true }, shard: { i: 2, n: 3 }, retries: 0, repeat: 4 });
  });

  it('requires exactly one selector, a playbook, and rejects unknown or valueless options', () => {
    expect(bad(['--all'])).toContain('--playbook is required');
    expect(bad(['--playbook', 'p'])).toContain('exactly one of');
    expect(bad(['--playbook', 'p', '--all', '--tier', 'A'])).toContain('exactly one of');
    expect(bad(['--playbook', 'p', '--all', '--bogus'])).toContain('unknown option --bogus');
    expect(bad(['--playbook', 'p', '--guide'])).toContain('--guide needs a value');
    expect(bad(['--playbook', 'p', '--guide', '--all'])).toContain('--guide needs a value');
    expect(bad(['--playbook', 'p', '--tier', 'Z'])).toContain('--tier must be');
    expect(bad(['--playbook', 'p', '--all', 'stray'])).toContain('unexpected argument');
    expect(bad(['--playbook', 'p', '--all', '--shard', '4/3'])).toContain('--shard must be i/n');
    expect(bad(['--playbook', 'p', '--all', '--repeat', '0'])).toContain('--repeat');
    expect(bad(['--playbook', 'p', '--all', '--command', 'test'])).toContain('--command');
    expect(bad(['--playbook', 'p', '--all', '--stop-on-fail=1'])).toContain('takes no value');
  });

  it('--allow-unknown-sha is off by default (strict) and on when given', () => {
    expect(parseArgs(['--playbook', 'p', '--all'], {}).allowUnknownSha).toBe(false);
    expect(parseArgs(['--playbook', 'p', '--all', '--allow-unknown-sha'], {}).allowUnknownSha).toBe(true);
  });

  it('a chain takes --repeat and --stop-on-fail, but not --shard, --resume or --optional', () => {
    expect(parseArgs(['--playbook', 'p', '--chain', 'c.json'], {}).chain).toBe('c.json');
    expect(parseArgs(['--playbook', 'p', '--chain', 'c.json', '--repeat', '3', '--stop-on-fail'], {})).toMatchObject({ chain: 'c.json', repeat: 3, stopOnFail: true });
    for (const extra of [['--shard', '1/2'], ['--resume', 'r.json'], ['--optional']]) expect(bad(['--playbook', 'p', '--chain', 'c.json', ...extra]), extra.join(' ')).toContain('--chain cannot be combined');
    expect(bad(['--playbook', 'p', '--chain', 'c.json', '--all'])).toContain('exactly one of');
  });

  it('--help needs nothing else', () => {
    expect(parseArgs(['--help'], {}).help).toBe(true);
  });

  it('selectIds: all, tier, a list file, and a shard that is disjoint from its siblings and covers the selection', () => {
    const book = pb();
    const all = selectIds(parseArgs(['--playbook', 'p', '--all'], {}), book);
    expect(all).toHaveLength(7);
    const shards = [1, 2, 3].map((i) => selectIds(parseArgs(['--playbook', 'p', '--all', '--shard', `${i}/3`], {}), book));
    expect(shards.flat().sort()).toEqual([...all].sort());
    expect(new Set(shards.flat()).size).toBe(7);
    expect(shards.map((s) => s.length)).toEqual([3, 2, 2]);
    const listed = selectIds(parseArgs(['--playbook', 'p', '--list', 'l.txt'], {}), book, () => '# a comment\nFacilityHub, TrainingAcademy\n');
    expect(listed).toEqual(['FacilityHub', 'TrainingAcademy']);
    expect(() => selectIds(parseArgs(['--playbook', 'p', '--list', 'l.txt'], {}), book, () => '# nothing\n')).toThrow(UsageError);
    expect(() => selectIds(parseArgs(['--playbook', 'p', '--guide', 'Nope'], {}), book)).toThrow(/not in the playbook: Nope/);
  });

  it('the default run timeout covers every guide over all attempts and rounds, capped at 8 h', () => {
    const plans = planGuides(pb(), ['TrainingAcademy']);
    const one = defaultRunTimeoutS(plans, { retries: 0, repeat: 1, guideTimeoutS: 100 });
    expect(one).toBe(100 + 900);
    expect(defaultRunTimeoutS(plans, { retries: 1, repeat: 3, guideTimeoutS: 100 })).toBe(600 + 900);
    expect(defaultRunTimeoutS(plans, { retries: 5, repeat: 100, guideTimeoutS: 1800 })).toBe(8 * 3600);
  });
});

describe('run data', () => {
  it('parseShard and shardSlice', () => {
    expect(parseShard('1/1')).toEqual({ i: 1, n: 1 });
    expect(parseShard('0/3')).toBeNull();
    expect(parseShard('a/b')).toBeNull();
    expect(shardSlice(['a', 'b', 'c', 'd', 'e'], { i: 1, n: 2 })).toEqual(['a', 'c', 'e']);
    expect(shardSlice(['a', 'b', 'c', 'd', 'e'], { i: 2, n: 2 })).toEqual(['b', 'd']);
  });

  it('parseGuideList accepts newlines, commas, spaces and # comments', () => {
    expect(parseGuideList('A,B C\n# skip\nD # tail\n\n')).toEqual(['A', 'B', 'C', 'D']);
  });

  it('the committed onboarding chain is valid against the fixture playbook and follows the ACE chaining data', () => {
    const chain = loadChainFile(CHAIN_FILE, pb());
    expect(chain.id).toBe('onboarding');
    expect(chain.links.map((l) => [l.id, l.on, l.next?.id ?? null])).toEqual([
      ['TrainingAcademy', 'leave', 'PathwardenHoltburg'],
      ['PathwardenHoltburg', 'complete', 'UnbiddenDoorHoltburg'],
      ['UnbiddenDoorHoltburg', 'complete', 'UnbiddenDoorShoushi'],
      ['UnbiddenDoorShoushi', 'complete', 'UnbiddenDoorSanamar'],
      ['UnbiddenDoorSanamar', 'complete', 'UnbiddenDoorYaraq'],
      ['UnbiddenDoorYaraq', 'complete', 'FacilityHub'],
      ['FacilityHub', null, null],
    ]);
    expect(chain.links[0].next?.step0).toBe(pb().guides.PathwardenHoltburg.steps[0].id);
  });

  it('parseChain rejects unknown guides, duplicates, a leave without untrackOnLeave, a bad "on", and an "on" on the last guide', () => {
    const book = pb();
    const mk = (guides: unknown[]): string => JSON.stringify({ schema: 1, id: 'c', guides });
    const issues = (text: string): string[] => { try { parseChain(text, book); } catch (e) { if (e instanceof ChainError) return e.issues; throw e; } return []; };
    expect(issues(mk([{ id: 'Nope', on: 'complete' }, { id: 'FacilityHub' }]))[0]).toContain('Nope is not in the playbook');
    expect(issues(mk([{ id: 'FacilityHub', on: 'complete' }, { id: 'FacilityHub' }])).join('\n')).toContain('listed twice');
    expect(issues(mk([{ id: 'PathwardenHoltburg', on: 'leave' }, { id: 'FacilityHub' }])).join('\n')).toContain('no untrackOnLeave');
    expect(issues(mk([{ id: 'PathwardenHoltburg', on: 'sometime' }, { id: 'FacilityHub' }])).join('\n')).toContain('"on" must be leave or complete');
    expect(issues(mk([{ id: 'PathwardenHoltburg', on: 'complete' }, { id: 'FacilityHub', on: 'complete' }])).join('\n')).toContain('last guide');
    expect(issues('{')[0]).toContain('not valid JSON');
    expect(issues(JSON.stringify({ schema: 2, id: 'c', guides: [] }))[0]).toContain('schema');
  });

  it('the stamp reader returns the stamps of a step that reads only stamps, and null for any detector, item or wrapped step', () => {
    const book = pb();
    const read = stepStampReader(book);
    expect(read('Nope', 'x')).toBeNull();
    const withStamp = Object.values(book.guides).flatMap((g) => g.steps.map((s) => [g.id, s] as const)).find(([, s]) => 'stamp' in s.done);
    expect(withStamp).toBeDefined();
    expect(read(withStamp![0], withStamp![1].id)).toEqual([(withStamp![1].done as { stamp: string }).stamp]);
    const talk = Object.values(book.guides).flatMap((g) => g.steps.map((s) => [g.id, s] as const)).find(([, s]) => 'talk' in s.done || 'handIn' in s.done);
    expect(talk).toBeDefined();
    expect(read(talk![0], talk![1].id)).toBeNull();
  });
});

describe('gate stamps (a rerun starts clean)', () => {
  it('lists the stamps the guide NPCs write: Alcott writes ToTheBarkeep and ToPathwarden, which the Pathwarden steps never read', () => {
    const book = pb();
    // The committed fixture keeps only the writers of stamps some step reads; the live export also has these two (Alcott, wcid 44895, both on Use).
    for (const name of ['tothebarkeep', 'topathwarden']) book.writers[name] = [{ wcid: 44895, trigger: 'Use', itemWcid: null, itemName: null }];
    const plans = new Map(planGuides(book, ['PathwardenHoltburg']).map((p) => [p.guideId, p]));
    const gate = gateStampReader(book, plans)('PathwardenHoltburg');
    expect(gate).toEqual(expect.arrayContaining(['tothebarkeep', 'topathwarden', 'lifestonefound1111', 'pathwardencomplete']));
    expect(gate).toEqual([...gate].sort());
    expect(gateStampReader(book, plans)('Nope')).toEqual([]);
  });

  it('a guide giver that no step talks to still counts: its stamps are in the erase list', () => {
    const book = pb();
    const guide = Object.values(book.guides).find((g) => g.giver)!;
    book.writers['onlygiverstamp'] = [{ wcid: guide.giver!.wcid, trigger: 'Use', itemWcid: null, itemName: null }];
    const bare = { ...planGuides(book, [guide.id])[0], steps: [] };
    const gate = gateStampReader(book, new Map([[guide.id, bare]]))(guide.id);
    expect(gate).toContain('onlygiverstamp');
    const ungiven = { ...book, guides: { ...book.guides, [guide.id]: { ...guide, giver: null } } };
    expect(gateStampReader(ungiven, new Map([[guide.id, bare]]))(guide.id)).not.toContain('onlygiverstamp');
  });

  it('guideReadStamps lists every stamp leaf of the guide conditions, including the stamp inside an anyOf with a hand-in', () => {
    const book = pb();
    const read = guideReadStamps(book);
    const g = book.guides.PathwardenHoltburg;
    const all = read('PathwardenHoltburg');
    expect(all).toEqual([...all].sort());
    expect(all).toContain('lifestonefound1111');
    expect(all.every((n) => n === n.toLowerCase())).toBe(true);
    expect(read('Nope')).toEqual([]);
    expect(g).toBeDefined();
  });

  it('stampReaders hands the executor all three readers, each answering for the plans it was given', () => {
    const book = pb();
    const plans = planGuides(book, ['PathwardenHoltburg']);
    const r = stampReaders(book, plans);
    expect(r.readStamps).toBeTypeOf('function');
    expect(r.gateStamps!('PathwardenHoltburg')).toEqual(gateStampReader(book, new Map(plans.map((p) => [p.guideId, p])))('PathwardenHoltburg'));
    expect(r.guideReads!('PathwardenHoltburg')).toContain('lifestonefound1111');
  });

  it('puts one stamp erase per name right after reset inv, and leaves a setup with no reset alone', () => {
    const setup = [{ kind: 'shard' as const, verb: 'reset quests G' }, { kind: 'shard' as const, verb: 'reset inv' }, { kind: 'shard' as const, verb: 'track G' }];
    expect(withGateErases(setup, ['a', 'b']).map((a) => (a.kind === 'shard' ? a.verb : a.kind))).toEqual(['reset quests G', 'reset inv', 'stamp erase a', 'stamp erase b', 'track G']);
    expect(withGateErases(setup, [])).toBe(setup);
    const none = [{ kind: 'shard' as const, verb: 'give 1' }];
    expect(withGateErases(none, ['a'])).toBe(none);
  });
});

describe('report', () => {
  const rec = (o: Partial<GuideRecord> = {}): GuideRecord => ({ id: 'A', tier: 'A', mode: 'full', attempt: 1, result: 'pass', flaky: false, classification: null, ms: 1500, steps: [], failure: null, ...o });
  const header = { runId: '2026-12-11T10-00-00-000Z-x', label: 'x', startedAt: '2026-12-11T10:00:00.000Z', guidesSha: SHA(), playbookSha: SHA(), clientSha: 'abc123', character: '+Simb One' };

  it('totals count each result, flaky guides and the classification of everything that did not pass', () => {
    const t = computeTotals([rec(), rec({ id: 'B', result: 'wired' }), rec({ id: 'C', result: 'fail', classification: 'content', failure: { step: 's', reason: 'r', dumpDir: '/d' } }), rec({ id: 'D', result: 'skipped', classification: 'env' }), rec({ id: 'E', flaky: true, attempt: 2 })]);
    expect(t).toMatchObject({ guides: 5, pass: 2, wired: 1, fail: 1, skipped: 1, flaky: 1, ms: 7500 });
    expect(t.byClassification).toEqual({ setup: 0, 'guide-data': 0, content: 1, runner: 0, env: 1, strict: 0, 'data-gap': 0 });
  });

  it('a data-gap guide is counted in its own bucket and listed under "Missing data: guide steps to fix", not under Failures', () => {
    const gap = rec({ id: 'Gap', result: 'data-gap', classification: 'data-gap', failure: { step: 's3', reason: 'door-unopenable: "Iron Door" (guid 1)', dumpDir: null } });
    const bad = rec({ id: 'Bad', result: 'fail', classification: 'runner', failure: { step: 's1', reason: 'boom', dumpDir: null } });
    expect(computeTotals([gap, bad]).byClassification).toMatchObject({ 'data-gap': 1, runner: 1 });
    const text = renderSummary(buildReport(header, [gap, bad], null, [])).join('\n');
    const [missing, failures] = [text.indexOf('## Missing data: guide steps to fix'), text.indexOf('## Failures')];
    expect(missing).toBeGreaterThan(-1);
    expect(failures).toBeGreaterThan(-1);
    const gapSection = text.slice(missing, failures > missing ? failures : undefined);
    expect(gapSection).toContain('Gap at s3: door-unopenable');
    expect(gapSection).not.toContain('Bad');
    const failSection = text.slice(failures, missing > failures ? missing : undefined);
    expect(failSection).toContain('Bad [fail, runner]');
    expect(failSection).not.toContain('Gap');
  });

  it('roundStats: null without repeat; a held round, a failed round and a pending round break the streak at the right place', () => {
    expect(roundStats({ guides: [rec()], pending: [] })).toBeNull();
    const held = (n: number): GuideRecord[] => [rec({ id: 'A', repeat: n }), rec({ id: 'B', repeat: n, result: 'wired' })];
    expect(roundStats({ guides: [...held(1), ...held(2), ...held(3)], pending: [] })).toEqual({ rounds: 3, held: 3, streak: 3 });
    const failed = [rec({ id: 'A', repeat: 3 }), rec({ id: 'B', repeat: 3, result: 'fail' })];
    expect(roundStats({ guides: [...held(1), ...held(2), ...failed, ...held(4)], pending: [] })).toEqual({ rounds: 4, held: 3, streak: 2 });
    expect(roundStats({ guides: [...held(1), rec({ id: 'A', repeat: 2 })], pending: ['B#2', 'A#3', 'B#3'] })).toEqual({ rounds: 3, held: 1, streak: 1 });
    expect(roundStats({ guides: [rec({ id: 'A', repeat: undefined })], pending: [] })).toBeNull();
    expect(renderSummary(buildReport(header, [...held(1), ...held(2)], null, [])).join('\n')).toContain('- rounds: 2  held 2  streak 2');
  });

  it('the report carries schema 1, the header, totals, the abort and the pending ids; json round-trips through parseReport', () => {
    const r = buildReport(header, [rec()], { guide: 'B', reason: 'lost the server' }, ['B', 'C']);
    expect(r).toMatchObject({ schema: 1, runId: header.runId, server: { guidesSha: SHA(), playbookSha: SHA() }, clientSha: 'abc123', character: '+Simb One', aborted: { guide: 'B' }, pending: ['B', 'C'] });
    expect(parseReport(JSON.stringify(r))).toEqual(r);
  });

  it('parseReport rejects other schemas and records without a result', () => {
    expect(() => parseReport('{')).toThrow(ReportError);
    expect(() => parseReport(JSON.stringify({ schema: 2, runId: 'r', guides: [] }))).toThrow(ReportError);
    expect(() => parseReport(JSON.stringify({ schema: 1, runId: 'r', guides: [{ id: 'A' }] }))).toThrow(/lacks id or result/);
  });

  it('writeReport writes report.json and summary.md; the summary names failures with their dump dir, wired guides, and the abort; ASCII only', () => {
    const dir = mkdtempSync(join(tmpdir(), 'p1exec-report-'));
    dirs.push(dir);
    const r = buildReport(header, [rec(), rec({ id: 'W', result: 'wired', mode: 'wired', latchedBy: 's2' }), rec({ id: 'F', result: 'fail', classification: 'content', failure: { step: 's1', reason: 'post stayed FAIL | pipe', dumpDir: '/runs/F' } })], { guide: 'G', reason: 'lost the server' }, ['G']);
    writeReport(dir, r);
    expect(loadReport(join(dir, 'report.json'))).toEqual(r);
    const md = readFileSync(join(dir, 'summary.md'), 'utf8');
    expect(md).toContain('| F | A | full | fail | content | 1 |');
    expect(md).toContain('details: /runs/F');
    expect(md).toContain('ABORTED on G: lost the server');
    expect(md).toContain('not run (1): G');
    expect(md).toContain('## Wired');
    expect(md).toContain('wired (latched by s2)');
    expect(md).toContain('post stayed FAIL \\| pipe');
    expect(renderSummary(r).join('\n')).toMatch(/^[\x09\x0a\x0d\x20-\x7e]*$/);
  });

  it('a repeated round shows in the summary key, and the run directory name keeps the label safe', () => {
    expect(renderSummary(buildReport(header, [rec({ repeat: 2 })], null, [])).join('\n')).toContain('| A#2 |');
    expect(runDirName('2026-12-11T10-00-00-000Z', 'my label/../x')).toBe('2026-12-11T10-00-00-000Z-my_label____x');
    expect(runDirName('u', '')).toBe('u');
  });
});

function SHA(): string { return '0123456789abcdef'; }

describe('report files', () => {
  const rec = (o: Partial<GuideRecord> = {}): GuideRecord => ({ id: 'A', tier: 'A', mode: 'full', attempt: 1, result: 'pass', flaky: false, classification: null, ms: 1000, steps: [], failure: null, ...o });
  const header = { runId: 'r', label: 'x', startedAt: 's', guidesSha: SHA(), playbookSha: SHA(), clientSha: 'c', character: 'c' };
  const realFs = (): ReportFs => ({ mkdirSync: fsMod.mkdirSync, writeFileSync: fsMod.writeFileSync, renameSync: fsMod.renameSync });

  it('writes through a temp file and a rename, and leaves no temp file behind', () => {
    const dir = mkdtempSync(join(tmpdir(), 'p1exec-atomic-'));
    dirs.push(dir);
    const ops: string[] = [];
    const fs: ReportFs = { ...realFs(), writeFileSync: (p, t) => { ops.push(`write ${p.slice(dir.length + 1)}`); return writeFileSync(p, t); }, renameSync: (a, b) => { ops.push(`rename ${a.slice(dir.length + 1)} ${b.slice(dir.length + 1)}`); return fsMod.renameSync(a, b); } };
    writeReport(dir, buildReport(header, [rec()], null, []), fs);
    expect(ops).toEqual(['write .report.json.tmp', 'rename .report.json.tmp report.json', 'write .summary.md.tmp', 'rename .summary.md.tmp summary.md']);
    expect(readdirSync(dir).sort()).toEqual(['report.json', 'summary.md']);
  });

  it('a write that dies halfway leaves the previous report.json whole and loadable (the resume file)', () => {
    const dir = mkdtempSync(join(tmpdir(), 'p1exec-atomic2-'));
    dirs.push(dir);
    const first = buildReport(header, [rec()], null, []);
    writeReport(dir, first);
    const dying: ReportFs = { ...realFs(), writeFileSync: (p, t) => { writeFileSync(p, t.slice(0, 40)); throw new Error('disk full'); } };
    expect(() => writeReport(dir, buildReport(header, [rec(), rec({ id: 'B' })], null, []), dying)).toThrow('disk full');
    expect(loadReport(join(dir, 'report.json'))).toEqual(first);
  });

  it('summary.md is ASCII even when a server name is not: escaped as \\uXXXX, and JSON keeps the real text', () => {
    const dir = mkdtempSync(join(tmpdir(), 'p1exec-ascii-'));
    dirs.push(dir);
    const name = `Edda Col${String.fromCodePoint(0xe9)}ward ${String.fromCodePoint(0x1f600)}`;
    const g = rec({ id: 'F', result: 'fail', classification: 'content', failure: { step: 's1', reason: `${name} did not answer`, dumpDir: null } });
    writeReport(dir, buildReport(header, [g], null, []));
    const md = readFileSync(join(dir, 'summary.md'), 'utf8');
    expect(md).toMatch(/^[\x09\x0a\x0d\x20-\x7e]*$/);
    expect(md).toContain('Edda Col\\u00e9ward \\u{1f600} did not answer');
    expect(readFileSync(join(dir, 'report.json'), 'utf8')).toContain(String.fromCodePoint(0xe9));
    expect(asciiEscape('plain text 1_2-3')).toBe('plain text 1_2-3');
  });

  it('a summary with no passed or wired guide opens with the warning; one with a held guide does not', () => {
    const none = renderSummary(buildReport(header, [rec({ result: 'skipped', classification: 'env' })], null, [])).join('\n');
    expect(none).toContain('WARNING: no guide held');
    expect(renderSummary(buildReport(header, [rec({ result: 'skipped' }), rec({ id: 'B', result: 'wired' })], null, [])).join('\n')).not.toContain('WARNING');
    expect(renderSummary(buildReport(header, [], null, ['A'])).join('\n')).not.toContain('WARNING');
  });
});

describe('the agent port reads targetGone as not done', () => {
  it('agentAnswer: ok only without an error and without targetGone', () => {
    expect(agentAnswer({ text: 'fine' })).toEqual({ ok: true, text: 'fine' });
    expect(agentAnswer({ text: 'bad', isError: true })).toEqual({ ok: false, text: 'bad' });
    expect(agentAnswer({ text: 'gone from view', isError: false, targetGone: true })).toEqual({ ok: false, text: 'gone from view' });
  });

  it('the tool result carries targetGone only when it is true, and still is not an error', () => {
    expect(toolResult({ ok: false, targetGone: true, message: 'Drudge is dead' })).toEqual({ text: 'Drudge is dead', isError: false, targetGone: true });
    expect(toolResult({ ok: true, message: 'done' })).toEqual({ text: 'done', isError: false });
    expect(toolResult({ ok: false, message: 'no such object' })).toEqual({ text: 'no such object', isError: true });
    expect(agentAnswer(toolResult({ ok: false, targetGone: true, message: 'Drudge is dead' })).ok).toBe(false);
  });

  it('attack alone accepts targetGone as done (goneIsOk); a real error still fails it, and use/cast keep gone a failure', () => {
    const gone = { text: 'Drudge is dead', isError: false, targetGone: true };
    expect(agentAnswer(gone, true)).toEqual({ ok: true, text: 'Drudge is dead' });
    expect(agentAnswer(gone)).toEqual({ ok: false, text: 'Drudge is dead' });
    expect(agentAnswer({ text: 'no such object', isError: true }, true).ok).toBe(false);
    expect(agentAnswer({ text: 'swung', isError: false }, true).ok).toBe(true);
  });

  it('makeAgentPort wires it: ac_attack answering targetGone is ok, ac_use answering targetGone is not (the real tool objects, run stubbed)', async () => {
    const attack = TOOL_BY_NAME.get('ac_attack')!;
    const use = TOOL_BY_NAME.get('ac_use')!;
    const gone = toolResult({ ok: false, targetGone: true, message: 'Drudge is dead' });
    const spies = [vi.spyOn(attack, 'run').mockResolvedValue(gone), vi.spyOn(use, 'run').mockResolvedValue(gone)];
    try {
      const port = makeAgentPort('p');
      expect(await port.attack('Drudge')).toEqual({ ok: true, text: 'Drudge is dead' });
      expect(await port.use('Gem')).toEqual({ ok: false, text: 'Drudge is dead' });
    } finally { for (const sp of spies) sp.mockRestore(); }
  });

  it('result() leaves what MCP and the CLI read byte-identical: toolContent and isError match the pre-change formula for every ok/targetGone combination', () => {
    for (const ok of [true, false]) for (const targetGone of [undefined, true, false]) for (const message of ['', 'done', 'Drudge is dead']) {
      const r = { ok, ...(targetGone === undefined ? {} : { targetGone }), message };
      const old = { text: message, isError: !ok && !targetGone }; // the formula before the targetGone field existed
      const now = toolResult(r);
      expect(now.text).toBe(old.text);
      expect(now.isError).toBe(old.isError);
      expect(toolContent(now)).toEqual(toolContent(old));
      expect(JSON.stringify(toolContent(now))).toBe(JSON.stringify(toolContent(old)));
      expect('targetGone' in now).toBe(targetGone === true);
    }
  });
});

describe('the run\'s own time limit', () => {
  it('writes the records of the attempts in flight first, then says where the report is', () => {
    const order: string[] = [];
    const code = onRunDeadline((tagged, why) => order.push(`flush ${tagged}: ${why}`), 90_000, '/tmp/run-x', (l) => order.push(l))();
    expect(order).toEqual(['flush time limit: the run reached its time limit (--run-timeout-s)', 'the run did not finish within 90 s (--run-timeout-s); the report so far is in /tmp/run-x']);
    expect(code).not.toBe(0);
  });
});

describe('the character sheet read at run start (level for the report, kit for strict)', () => {
  it('answers with the sheet, or with the error when the call throws', async () => {
    expect(await readSheetWithin({ characterSheet: async () => 'A  level 9  x' }, 1000)).toEqual({ sheet: 'A  level 9  x' });
    expect(await readSheetWithin({ characterSheet: async () => { throw new Error('daemon gone'); } }, 1000)).toEqual({ error: 'daemon gone' });
  });

  it('a read that never resolves gives up after the deadline with an error (so no characterLevel, and the run goes on), and does not wait for it', async () => {
    vi.useFakeTimers();
    try {
      const p = readSheetWithin({ characterSheet: () => new Promise<string>(() => undefined) }, SHEET_READ_MS);
      let done = false;
      void p.then(() => { done = true; });
      await vi.advanceTimersByTimeAsync(SHEET_READ_MS - 1);
      expect(done).toBe(false);
      await vi.advanceTimersByTimeAsync(2);
      expect(await p).toEqual({ error: 'no answer within 15 s' });
      expect(SHEET_READ_MS).toBe(15_000);
    } finally { vi.useRealTimers(); }
  });
});
