/**
 * tools/playtest/evidence.ts: the page log that keeps the agent's console lines and the travel trace, the bounds on what one attempt may write, and the writer.
 * A fake page feeds console messages; the writer runs against a real temporary directory.
 */
import { mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  CONSOLE_MAX_BYTES, consoleText, FAILURE_REASON_MAX_CHARS, TRACE_LINE_MAX_CHARS, LINE_MAX_CHARS, newestWithin, PageLog, RECORDS_MAX_BYTES, recordsText, RING_EVENTS, RING_LINES, TRACE_MAX_BYTES, traceText, writeAttemptFiles, type ConsolePage,
} from '../tools/playtest/evidence.ts';
import { traceConsoleLine, type TravelTraceEvent } from '../packages/renderer/src/dreamweave/autoplay/agentTravel.js';
import { redactSecrets } from '../tools/playtest/runner-core.ts';
import { parseSheetLevel } from '../tools/playtest/fight.ts';
import { buildReport, renderSummary, type ReportHeader, type StepRecord } from '../tools/playtest/report.ts';

const SECRET = ['fake', 'pw', 'value'].join('-'); // built from pieces: a literal would trip the privacy scan
const dirs: string[] = [];
afterEach(() => { for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true }); });
const tmp = (): string => { const d = mkdtempSync(join(tmpdir(), 'w6-evidence-')); dirs.push(d); return d; };

/** A page whose console the test drives; the clock ticks one second per message so the stamps are checkable. */
function fakePage(): { page: ConsolePage; say(text: string): void; log: PageLog } {
  let fn: ((m: { text(): string }) => void) | null = null;
  const page: ConsolePage = { on: (_e, f) => { fn = f; } };
  let t = Date.UTC(2026, 11, 17, 18, 0, 0);
  const log = new PageLog(page, { now: () => new Date((t += 1000)) });
  return { page, say: (text) => fn!({ text: () => text }), log };
}

const step = (id: string, note = 'x'): StepRecord => ({ id, mode: 'real', pre: 'ok', actions: [note], post: 'ok', ms: 1 }) as unknown as StepRecord;

describe('PageLog: which console lines it keeps', () => {
  it('keeps the agent log lines (walk legs, travel controller lines) with a wall stamp, and nothing else the page prints', () => {
    const f = fakePage();
    f.say('[AC] StringTable 0x23000001 loaded: 502 entries');
    f.say('[AC:Chat] hello');
    f.say('[AC:Agent] walk leg straight 4.6 m to (25745.8, 342.3), 0 doorway(s) ahead');
    f.say('[AC:Agent] [dwAgentTravel] travel: step 1 walk: ok (arrived)');
    const c = f.log.console(0);
    expect(c.dropped).toBe(0);
    expect(c.lines).toEqual([
      '2026-12-17T18:00:03.000Z [AC:Agent] walk leg straight 4.6 m to (25745.8, 342.3), 0 doorway(s) ahead',
      '2026-12-17T18:00:04.000Z [AC:Agent] [dwAgentTravel] travel: step 1 walk: ok (arrived)',
    ]);
  });

  it('a trace line goes to the trace stream only, parsed and stamped with the wall time; an unparsable one is kept as raw', () => {
    const f = fakePage();
    f.say('[AC:Agent] [dwAgentTravel] trace {"k":"pos","ms":500,"cell":"0x8602021e","x":1.5,"y":2,"z":0}');
    f.say('[AC:Agent] [dwAgentTravel] trace {not json}');
    expect(f.log.console(0).lines).toEqual([]);
    const t = f.log.trace(0).lines.map((l) => JSON.parse(l) as Record<string, unknown>);
    expect(t[0]).toEqual({ k: 'pos', ms: 500, cell: '0x8602021e', x: 1.5, y: 2, z: 0, at: '2026-12-17T18:00:01.000Z' });
    expect(t[1]).toMatchObject({ k: 'raw', at: '2026-12-17T18:00:02.000Z' });
  });

  it('reads back exactly the line the page prints for a trace event (the producer\'s own formatter, not a copy of its shape)', () => {
    const f = fakePage();
    const ev: TravelTraceEvent = { k: 'send', ms: 1234, op: 'stop', from: 'questDirections', sent: true };
    f.say(traceConsoleLine(ev));
    expect(f.log.console(0).lines).toEqual([]);
    expect(JSON.parse(f.log.trace(0).lines[0]!)).toEqual({ ...ev, at: '2026-12-17T18:00:01.000Z' });
  });

  it('mark() scopes both streams to what came after it, so a retry attempt does not carry the first attempt\'s lines', () => {
    const f = fakePage();
    f.say('[AC:Agent] first attempt line');
    f.say('[AC:Agent] [dwAgentTravel] trace {"k":"trip","ev":"start","ms":0}');
    const m = f.log.mark();
    f.say('[AC:Agent] second attempt line');
    f.say('[AC:Agent] [dwAgentTravel] trace {"k":"trip","ev":"start","ms":0}');
    expect(f.log.console(m).lines).toHaveLength(1);
    expect(f.log.console(m).lines[0]).toContain('second attempt line');
    expect(f.log.trace(m).lines).toHaveLength(1);
    expect(f.log.console(0).lines).toHaveLength(2);
  });

  it('cuts a very long line, and redacts a password the page printed', () => {
    const f = fakePage();
    f.say(`[AC:Agent] ${'x'.repeat(LINE_MAX_CHARS * 3)}`);
    f.say(`[AC:Agent] login url ?account=a&password=${SECRET}&x=1`);
    const [long, secret] = f.log.console(0).lines;
    expect(long!.length).toBeLessThan(LINE_MAX_CHARS + 60);
    expect(secret).not.toContain(SECRET);
    expect(secret).toContain('password=***');
  });

  it('holds RING_LINES lines and RING_EVENTS events at most, dropping the oldest', () => {
    const f = fakePage();
    for (let i = 0; i < RING_LINES + 10; i++) f.say(`[AC:Agent] n${i}`);
    for (let i = 0; i < RING_EVENTS + 10; i++) f.say(`[AC:Agent] [dwAgentTravel] trace {"k":"pos","ms":${i}}`);
    const lines = f.log.console(0).lines;
    const events = f.log.trace(0).lines;
    // the byte bound may keep fewer than the ring holds, never more
    expect(lines.length).toBeLessThanOrEqual(RING_LINES);
    expect(lines[lines.length - 1]).toContain(`n${RING_LINES + 9}`);
    expect(events.length).toBeLessThanOrEqual(RING_EVENTS);
    expect(JSON.parse(events[events.length - 1]!).ms).toBe(RING_EVENTS + 9);
    expect(lines.some((l) => l.includes(' n0'))).toBe(false);
  });
});

describe('the bounds', () => {
  it('newestWithin keeps the newest lines that fit and says how many older ones went', () => {
    expect(newestWithin(['aaaa', 'bbbb', 'cccc'], 10)).toEqual({ kept: ['bbbb', 'cccc'], dropped: 1 });
    expect(newestWithin(['aaaa'], 100)).toEqual({ kept: ['aaaa'], dropped: 0 });
    expect(newestWithin([], 5)).toEqual({ kept: [], dropped: 0 });
  });

  it('console.txt and travel-trace.jsonl never pass their byte caps, and say when they cut', () => {
    const f = fakePage();
    for (let i = 0; i < 5000; i++) f.say(`[AC:Agent] ${'w'.repeat(200)} ${i}`);
    for (let i = 0; i < 12_000; i++) f.say(`[AC:Agent] [dwAgentTravel] trace {"k":"pos","ms":${i},"pad":"${'p'.repeat(80)}"}`);
    const c = consoleText(f.log.console(0));
    const t = traceText(f.log.trace(0));
    expect(Buffer.byteLength(c)).toBeLessThanOrEqual(CONSOLE_MAX_BYTES + 200);
    expect(Buffer.byteLength(t)).toBeLessThanOrEqual(TRACE_MAX_BYTES + 200);
    expect(c.startsWith('# ')).toBe(true);
    expect(c.trimEnd().endsWith(' 4999')).toBe(true);
    expect(JSON.parse(t.split('\n')[0]!)).toMatchObject({ k: 'truncated' });
    expect(JSON.parse(t.trimEnd().split('\n').pop()!).ms).toBe(11_999);
  });

  it('a page that said nothing gives empty text (so the writer leaves the file out)', () => {
    const f = fakePage();
    expect(consoleText(f.log.console(0))).toBe('');
    expect(traceText(f.log.trace(0))).toBe('');
  });

  it('records.json keeps every step when it fits, and otherwise the first ones that fit with stepsLeftOut', () => {
    const head = { guide: 'G', attempt: 2, round: 1, result: 'fail', classification: 'strict', failure: { step: 's3', reason: 'travel failed (stuck)' } };
    const small = JSON.parse(recordsText(head, [step('s1'), step('s2')])) as Record<string, unknown>;
    expect(small).toMatchObject({ guide: 'G', attempt: 2, round: 1, result: 'fail', failure: { step: 's3' } });
    expect((small.steps as unknown[]).length).toBe(2);
    expect(small.stepsLeftOut).toBeUndefined();
    const big = Array.from({ length: 400 }, (_, i) => step(`s${i}`, 'n'.repeat(2000)));
    const text = recordsText(head, big, 50_000);
    const cut = JSON.parse(text) as { steps: Array<{ id: string }>; stepsLeftOut: number };
    expect(Buffer.byteLength(text)).toBeLessThanOrEqual(50_000);
    expect(cut.steps.length + cut.stepsLeftOut).toBe(400);
    expect(cut.steps[0]!.id).toBe('s0');
    expect(cut.stepsLeftOut).toBeGreaterThan(0);
    expect(RECORDS_MAX_BYTES).toBe(256_000);
  });

  it('the three files together stay far under the 20 MB a run of 4 guides x 2 attempts is allowed', () => {
    expect((CONSOLE_MAX_BYTES + TRACE_MAX_BYTES + RECORDS_MAX_BYTES) * 8).toBeLessThan(10 * 1024 * 1024);
  });
});

describe('writeAttemptFiles', () => {
  it('writes each non-empty file into the (created) directory, redacted, and leaves an empty one out', () => {
    const dir = join(tmp(), 'G', 'a1-r1');
    const out = writeAttemptFiles(dir, { 'console.txt': `line ?password=${SECRET}\n`, 'records.json': '{}\n', 'travel-trace.jsonl': '' });
    expect(out).toBe(dir);
    expect(readdirSync(dir).sort()).toEqual(['console.txt', 'records.json']);
    expect(readFileSync(join(dir, 'console.txt'), 'utf8')).toBe('line ?password=***\n');
  });

  it('applies the run\'s mask after the redaction, and refuses a name that is a path', () => {
    const dir = tmp();
    writeAttemptFiles(dir, { 'console.txt': 'as simb2 here\n' }, (t) => t.replace(/simb2/g, '***'));
    expect(readFileSync(join(dir, 'console.txt'), 'utf8')).toBe('as *** here\n');
    expect(() => writeAttemptFiles(dir, { '../x.txt': 'no' })).toThrow(/path separator/);
    expect(statSync(dir).isDirectory()).toBe(true);
  });
});

describe('the character level in the report', () => {
  it('parseSheetLevel reads the first line of the sheet, and not a name that holds the word level', () => {
    expect(parseSheetLevel('+Simb Three  level 12  Aluvian Male  NPK\nXP 100 total')).toBe(12);
    expect(parseSheetLevel('Level Best  level 7  Gharu\'ndim Female  NPK')).toBe(7);
    expect(parseSheetLevel('no sheet here')).toBeNull();
    expect(parseSheetLevel('')).toBeNull();
    expect(parseSheetLevel('Name  nothing\nlevel 99  later line')).toBeNull();
  });

  const header: ReportHeader = { runId: 'r', label: 'l', startedAt: '2026-12-17T00:00:00.000Z', guidesSha: null, playbookSha: 'p', clientSha: 'c', character: '+Simb Three' };

  it('report.json carries characterLevel and summary.md shows it; a report without one is unchanged', () => {
    const withLevel = buildReport({ ...header, characterLevel: 12 }, [], null, []);
    expect(withLevel.characterLevel).toBe(12);
    expect(renderSummary(withLevel).join('\n')).toContain('- character: +Simb Three (level 12)');
    const without = buildReport(header, [], null, []);
    expect('characterLevel' in without).toBe(false);
    expect(renderSummary(without).join('\n')).toContain('- character: +Simb Three\n');
  });

  it('a parallel run lists each session\'s level', () => {
    const r = buildReport({ ...header, sessions: [{ session: 1, character: 'A', level: 5 }, { session: 2, character: 'B', level: null }] }, [], null, []);
    expect(r.sessions).toEqual([{ session: 1, character: 'A', level: 5 }, { session: 2, character: 'B', level: null }]);
    expect(renderSummary(r).join('\n')).toContain('1: A L5, 2: B');
  });
});

describe('hard bounds and redaction (review of #754)', () => {
  it('records.json stays under its cap even when failure.reason is 1 MB, and the reason is cut with a marker', () => {
    const head = { guide: 'G', attempt: 1, round: 1, result: 'fail', classification: 'runner', failure: { step: 's1', reason: 'x'.repeat(1_000_000) } };
    const text = recordsText(head, [step('s0'), step('s1')]);
    expect(Buffer.byteLength(text)).toBeLessThanOrEqual(RECORDS_MAX_BYTES);
    const back = JSON.parse(text) as { failure: { step: string; reason: string }; steps: unknown[] };
    expect(back.failure.step).toBe('s1');
    expect(back.failure.reason.length).toBeLessThanOrEqual(FAILURE_REASON_MAX_CHARS + 20);
    expect(back.failure.reason.endsWith('(cut)')).toBe(true);
    expect(back.steps).toHaveLength(2);
    // a short reason is left exactly as it was
    expect((JSON.parse(recordsText({ ...head, failure: { step: 's1', reason: 'short' } }, [])) as { failure: { reason: string } }).failure.reason).toBe('short');
  });

  it('a trace line over TRACE_LINE_MAX_CHARS is kept as a cut raw line, not whole', () => {
    const f = fakePage();
    f.say(`[AC:Agent] [dwAgentTravel] trace {"k":"nav","pad":"${'p'.repeat(TRACE_LINE_MAX_CHARS)}"}`);
    const line = f.log.trace(0).lines[0]!;
    expect(line.length).toBeLessThan(LINE_MAX_CHARS + 80);
    expect(JSON.parse(line)).toMatchObject({ k: 'raw' });
  });

  it('redactSecrets also masks a JSON-style password, either quote, any case, and leaves other keys alone', () => {
    const w = ['pass', 'word'].join('');
    const v = ['fake', 'pw', 'value'].join('-');
    expect(redactSecrets(`{"${w}":"${v}","account":"a"}`)).toBe(`{"${w}":"***","account":"a"}`);
    expect(redactSecrets(`{ '${w}' : '${v}' }`)).toBe(`{ '${w}' : '***' }`);
    expect(redactSecrets(`{"${w.toUpperCase()}":"${v}"}`)).toBe(`{"${w.toUpperCase()}":"***"}`);
    expect(redactSecrets(`?${w}=${v}&x=1`)).toBe(`?${w}=***&x=1`);
    expect(redactSecrets('{"passwordHint":"none","account":"a"}')).toBe('{"passwordHint":"none","account":"a"}');
  });
});
