/**
 * tools/playtest/walk-trace.ts: the walker lines streamed to the run log as they arrive, the step heartbeat, and the partial console a signal writes. Fakes for the page,
 * the body read and the sink; simulated timers for the heartbeat; a real temporary directory for the flush.
 */
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { PageLog, writeAttemptFiles, type ConsolePage } from '../tools/playtest/evidence.ts';
import { parseArgs } from '../tools/playtest/run-guides.ts';
import { AttemptFlush, HEARTBEAT_AFTER_MS, HEARTBEAT_EVERY_MS, StepHeartbeat, WALK_LINES_PER_SECOND, WalkTrace, walkerLine } from '../tools/playtest/walk-trace.ts';

const dirs: string[] = [];
afterEach(() => { for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true }); vi.useRealTimers(); });
const tmp = (): string => { const d = mkdtempSync(join(tmpdir(), 'walk-trace-')); dirs.push(d); return d; };

const AT = '2026-12-21T10:00:01.234Z';

/** A page whose console the test drives, a PageLog on it, and a WalkTrace tapped into it with a fake clock. */
function rig(perSecond?: number) {
  let fn: ((m: { text(): string }) => void) | null = null;
  const page: ConsolePage = { on: (_e, f) => { fn = f; } };
  const log = new PageLog(page, { now: () => new Date(AT) });
  const out: string[] = [];
  const clock = { ms: 1_000_000 };
  const walk = new WalkTrace({ write: (l) => out.push(l), now: () => clock.ms, ...(perSecond !== undefined ? { perSecond } : {}) });
  log.tap = (t, at) => walk.feed(t, at);
  return { say: (t: string) => fn!({ text: () => t }), out, clock, walk, log };
}

describe('streaming: walker lines reach the sink with the [walk] prefix and the page time', () => {
  it('writes walk, geo route, travel, door and refusal lines, and drops everything else', () => {
    const r = rig();
    r.say('[AC] StringTable loaded: 502 entries');
    r.say('[AC:Chat] hello there');
    r.say('[AC:Agent] jump drive fault: x');
    r.say('[AC:Agent] walk: geo leg of 12.0 m to (10.0, 20.0)');
    r.say('[AC:Agent] geo route: 4 waypoints, 31.5 m');
    r.say('[AC:Agent] [dwAgentTravel] travel: step 1 walk: ok (arrived)');
    r.say('[AC:Agent] walk: the doorway ahead has a closed door, using it');
    r.say('[AC:Agent] walk: stalled by the doorway Door #12');
    r.say('[AC:Agent] [dwAgentTravel] trace {"k":"trip","ev":"start"}');
    expect(r.out).toEqual([
      '[walk] 10:00:01.234 walk: geo leg of 12.0 m to (10.0, 20.0)',
      '[walk] 10:00:01.234 geo route: 4 waypoints, 31.5 m',
      '[walk] 10:00:01.234 [dwAgentTravel] travel: step 1 walk: ok (arrived)',
      '[walk] 10:00:01.234 walk: the doorway ahead has a closed door, using it',
      '[walk] 10:00:01.234 walk: stalled by the doorway Door #12',
    ]);
  });

  it('keeps the evidence ring exactly as before: the tap sees lines the ring also keeps', () => {
    const r = rig();
    r.say('[AC:Agent] walk: a');
    expect(r.log.console(0).lines).toHaveLength(1);
    expect(r.out).toHaveLength(1);
  });

  it('a throwing sink never costs the kept evidence', () => {
    let fn: ((m: { text(): string }) => void) | null = null;
    const log = new PageLog({ on: (_e, f) => { fn = f; } });
    log.tap = () => { throw new Error('sink gone'); };
    fn!({ text: () => '[AC:Agent] walk: a' });
    expect(log.console(0).lines).toHaveLength(1);
  });

  it('walkerLine cuts a very long line', () => {
    expect(walkerLine(`[AC:Agent] walk: ${'x'.repeat(1000)}`)!.length).toBeLessThan(400);
    expect(walkerLine('[AC:Agent] attack planner: hit')).toBeNull();
  });
});

describe('collapse and rate limit', () => {
  it('identical consecutive lines are written once, then noted as (xN) when a different line comes', () => {
    const r = rig();
    for (let i = 0; i < 4; i++) r.say('[AC:Agent] walk: waiting at the edge');
    r.say('[AC:Agent] walk: moving on');
    expect(r.out).toEqual([
      '[walk] 10:00:01.234 walk: waiting at the edge',
      '[walk] (the line above repeated x3)',
      '[walk] 10:00:01.234 walk: moving on',
    ]);
  });

  it('a line that comes back after another one is not collapsed into the old run', () => {
    const r = rig();
    r.say('[AC:Agent] walk: a');
    r.say('[AC:Agent] walk: b');
    r.say('[AC:Agent] walk: a');
    expect(r.out.filter((l) => l.includes('walk: a'))).toHaveLength(2);
  });

  it('at most the cap of distinct lines a second are written; the rest are counted and noted when the second turns', () => {
    const r = rig();
    const n = WALK_LINES_PER_SECOND + 5;
    for (let i = 0; i < n; i++) r.say(`[AC:Agent] walk: leg ${i}`);
    expect(r.out).toHaveLength(WALK_LINES_PER_SECOND);
    r.clock.ms += 1000;
    r.say('[AC:Agent] walk: next second');
    expect(r.out).toContain('[walk] (5 line(s) not shown: more than 10 a second)');
    expect(r.out[r.out.length - 1]).toBe('[walk] 10:00:01.234 walk: next second');
  });

  it('flush writes the pending notes and lastLine reports the newest line even when it was not shown', () => {
    const r = rig(1);
    r.say('[AC:Agent] walk: one');
    r.say('[AC:Agent] walk: two');
    expect(r.walk.lastLine()).toBe('walk: two');
    r.walk.flush();
    expect(r.out).toEqual(['[walk] 10:00:01.234 walk: one', '[walk] (1 line(s) not shown: more than 1 a second)']);
  });
});

describe('the step heartbeat on a simulated clock', () => {
  beforeEach(() => { vi.useFakeTimers(); });

  function beat(bodyAt?: () => Promise<{ cell: number; x: number; y: number; z: number } | null>) {
    const out: string[] = [];
    const hb = new StepHeartbeat({ write: (l) => out.push(l), lastLine: () => 'walk: stalled by the doorway Door #12', ...(bodyAt ? { bodyAt } : {}) });
    return { hb, out };
  }

  it('is silent for the first 15 s, prints at 15 s, then every 10 s, with position, last walker line and elapsed time', async () => {
    const { hb, out } = beat(async () => ({ cell: 0xa9b40021, x: 12.34, y: 56.78, z: 90.1 }));
    hb.begin('item');
    await vi.advanceTimersByTimeAsync(HEARTBEAT_AFTER_MS - 1);
    expect(out).toEqual([]);
    await vi.advanceTimersByTimeAsync(1);
    expect(out).toEqual(['[walk] heartbeat: step item pending 15 s, at cell 0xa9b40021 (12.3, 56.8, 90.1); last walker line: walk: stalled by the doorway Door #12']);
    await vi.advanceTimersByTimeAsync(HEARTBEAT_EVERY_MS);
    await vi.advanceTimersByTimeAsync(HEARTBEAT_EVERY_MS);
    expect(out.map((l) => /pending (\d+) s/.exec(l)![1])).toEqual(['15', '25', '35']);
    hb.end();
  });

  it('stops when the step ends: no line comes after end()', async () => {
    const { hb, out } = beat();
    hb.begin('item');
    await vi.advanceTimersByTimeAsync(HEARTBEAT_AFTER_MS + HEARTBEAT_EVERY_MS);
    expect(out).toHaveLength(2);
    hb.end();
    await vi.advanceTimersByTimeAsync(5 * HEARTBEAT_EVERY_MS);
    expect(out).toHaveLength(2);
  });

  it('a step shorter than 15 s never prints', async () => {
    const { hb, out } = beat();
    hb.begin('quick');
    await vi.advanceTimersByTimeAsync(10_000);
    hb.end();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(out).toEqual([]);
  });

  it('without a way to read the body, or when the read hangs or throws, the line still prints and says the position is unknown', async () => {
    for (const bodyAt of [undefined, () => new Promise<null>(() => undefined), async (): Promise<null> => { throw new Error('daemon gone'); }]) {
      const { hb, out } = beat(bodyAt);
      hb.begin('item');
      await vi.advanceTimersByTimeAsync(HEARTBEAT_AFTER_MS + 4000);
      hb.end();
      expect(out).toHaveLength(1);
      expect(out[0]).toContain('position unknown');
    }
  });

  it('a step that ends while the body is being read prints nothing', async () => {
    let release: (v: null) => void = () => undefined;
    const { hb, out } = beat(() => new Promise<null>((r) => { release = r; }));
    hb.begin('item');
    await vi.advanceTimersByTimeAsync(HEARTBEAT_AFTER_MS);
    hb.end();
    release(null);
    await vi.advanceTimersByTimeAsync(1000);
    expect(out).toEqual([]);
  });
});

describe('the partial console a signal writes', () => {
  function flushRig() {
    const dir = tmp();
    const log = new PageLog({ on: () => undefined }, { now: () => new Date(AT) });
    const flush = new AttemptFlush({ evidence: log, write: (key, files) => { writeAttemptFiles(join(dir, key), files, null); } });
    return { dir, log, flush };
  }

  it('writes the attempt\'s records too, and only them on a run with no walk trace', () => {
    const dir = tmp();
    const log = new PageLog({ on: () => undefined }, { now: () => new Date(AT) });
    const flush = new AttemptFlush({ evidence: log, console: false, write: (key, files) => { writeAttemptFiles(join(dir, key), files, null); } });
    flush.start('item/a1-r1', log.mark(), (why) => JSON.stringify({ why }));
    expect(flush.flushPartial('the run reached its time limit')).toBe('item/a1-r1');
    expect(JSON.parse(readFileSync(join(dir, 'item', 'a1-r1', 'records.json'), 'utf8'))).toEqual({ why: 'the run reached its time limit' });
    expect(() => readFileSync(join(dir, 'item', 'a1-r1', 'console.txt'), 'utf8')).toThrow();
  });

  it('writes what the attempt in flight has collected, marked PARTIAL, under its key', () => {
    const { dir, log, flush } = flushRig();
    log.add('[AC:Agent] walk: before the attempt');
    flush.start('item/a1-r1', log.mark());
    log.add('[AC:Agent] walk: geo leg of 12.0 m');
    log.add('[AC:Agent] [dwAgentTravel] trace {"k":"trip","ev":"start"}');
    expect(flush.flushPartial('the run was ended by SIGTERM')).toBe('item/a1-r1');
    const text = readFileSync(join(dir, 'item', 'a1-r1', 'console.txt'), 'utf8');
    expect(text.split('\n')[0]).toBe('# PARTIAL: the run was ended by SIGTERM; the attempt had not ended, so this is only what was collected so far');
    expect(text).toContain('walk: geo leg of 12.0 m');
    expect(text).not.toContain('before the attempt');
    expect(readFileSync(join(dir, 'item', 'a1-r1', 'travel-trace.jsonl'), 'utf8')).toContain('"ev":"start"');
  });

  it('writes nothing when no attempt is in flight, or when the attempt already saved its own files', () => {
    const { dir, log, flush } = flushRig();
    expect(flush.flushPartial('SIGTERM')).toBeNull();
    flush.start('k/a1-r1', log.mark());
    flush.end();
    expect(flush.flushPartial('SIGTERM')).toBeNull();
    expect(() => readFileSync(join(dir, 'k', 'a1-r1', 'console.txt'))).toThrow();
  });

  it('is synchronous and one-shot: a second signal does not write again', () => {
    const { log, flush } = flushRig();
    flush.start('k/a1-r1', log.mark());
    expect(flush.flushPartial('SIGINT')).toBe('k/a1-r1');
    expect(flush.flushPartial('SIGTERM')).toBeNull();
  });
});

describe('--no-walk-trace', () => {
  it('is on by default and off with the flag', () => {
    expect(parseArgs(['--character', 'x', '--playbook', 'p.json', '--all'], {}).walkTrace).toBe(true);
    expect(parseArgs(['--character', 'x', '--playbook', 'p.json', '--all', '--strict'], {}).walkTrace).toBe(true);
    expect(parseArgs(['--character', 'x', '--playbook', 'p.json', '--all', '--no-walk-trace'], {}).walkTrace).toBe(false);
  });
});
