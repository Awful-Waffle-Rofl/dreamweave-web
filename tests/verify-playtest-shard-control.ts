/**
 * tools/playtest: the /test reply parser, ShardControl's waiting logic and the Phase 0 gate runner, with fakes (no browser, no server, no daemon).
 *
 * The reply goldens in the first block are copied verbatim from ACE's own AutoTestReplyTests.cs (WaffleACE #2657,
 * Source/ACE.Server.Tests/AutoTest/AutoTestReplyTests.cs lines 17-22, 28, 36-37, 75, 84, 122), so the parser is checked against what the C# builder
 * produces, not against this file's idea of it. The paged goldens follow AutoTestReply.Paged's layout (head, fixed pairs, ` p=i/n`, `key=items`).
 */
import { mkdtempSync, appendFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  acDebugSender, assemblePages, BufferChatSource, FileChatTail, parseReplyLine, percentDecode, percentEncode, ShardControl, ShardTimeout,
} from '../tools/playtest/shard-control.ts';
import { parseArgs } from '../tools/playtest/phase0-gate.ts';
import {
  DEFAULT_TIMEOUTS, EXIT, identityProblem, PHASE0_GUIDE, runGate,
  type AgentPort, type BuildIdentity, type GatePorts,
} from '../tools/playtest/phase0-gate-lib.ts';

describe('percent coding and the reply line', () => {
  it('decodes what ACE encodes (AutoTestReplyTests goldens)', () => {
    expect(percentDecode('a%20b%2Cc%3Ad%3De%25f')).toBe('a b,c:d=e%f');
    expect(percentDecode('%C3%A9')).toBe(String.fromCodePoint(0xe9));
    expect(percentDecode('%0A')).toBe('\n');
    expect(percentDecode('plain-name_1')).toBe('plain-name_1');
    expect(percentDecode('100%')).toBe('100%'); // a malformed escape stays literal
    for (const s of ['a b,c:d=e%f', String.fromCodePoint(0xe9, 0x4e2d), 'x\ny', '']) expect(percentDecode(percentEncode(s))).toBe(s);
    expect(percentEncode('a b,c:d=e%f')).toBe('a%20b%2Cc%3Ad%3De%25f');
  });

  it('parses the goldens', () => {
    expect(parseReplyLine('@@T1 1 ping OK v=1 guides=12')).toMatchObject({ seq: '1', verb: 'ping', status: 'OK', reason: null, kv: { v: '1', guides: '12' }, page: null });
    expect(parseReplyLine('@@T1 - gate ERR disabled')).toMatchObject({ seq: null, verb: 'gate', status: 'ERR', reason: 'disabled', kv: {} });
    expect(parseReplyLine('@@T1 5 assert-item PASS have=5')).toMatchObject({ seq: '5', verb: 'assert-item', status: 'PASS', kv: { have: '5' } });
    expect(parseReplyLine('@@T1 - goto-npc PEND')).toMatchObject({ status: 'PEND', reason: null, kv: {} });
    expect(parseReplyLine('@@T1 2 goto-npc ERR noplacement wcid=7')).toMatchObject({ status: 'ERR', reason: 'noplacement', kv: { wcid: '7' } });
    expect(parseReplyLine('@@T1 1 snapshot-inv OK n=0 items=')).toMatchObject({ kv: { n: '0', items: '' } });
  });

  it('decodes values and keeps an encoded "=" or space inside one value', () => {
    const r = parseReplyLine('@@T1 3 snapshot-stamps OK name=has%20space%2Ccomma%3Acolon%3Deq%25pct items=a%2Cb%3Ac:3');
    expect(r?.kv.name).toBe('has space,comma:colon=eq%pct');
    expect(r?.kv.items).toBe('a,b:c:3');
  });

  it('finds the prefix after a timestamp (the daemon chat log) and takes the prefix as a parameter', () => {
    expect(parseReplyLine('2026-12-11T10:00:00.000Z @@T1 7 ping OK v=1')).toMatchObject({ seq: '7', status: 'OK' });
    expect(parseReplyLine('@@T2 7 ping OK v=1')).toBeNull();
    expect(parseReplyLine('@@T2 7 ping OK v=1', '@@T2')).toMatchObject({ seq: '7' });
    expect(parseReplyLine('@@T1 7 ping OK', '@@T2')).toBeNull();
  });

  it('ignores other chat, half lines, unknown statuses and a prefix glued to another word', () => {
    for (const l of ['You say, "hello"', '', '@@T1', '@@T1 1 ping', '@@T1 1 ping MAYBE', 'x@@T1 1 ping OK', '@@T1x 1 ping OK', '[Tell] a: @@T1x 1 ping OK']) {
      expect(parseReplyLine(l), l).toBeNull();
    }
  });

  it('reads p=i/n as paging, not as a pair', () => {
    const r = parseReplyLine('@@T1 42 snapshot-stamps OK n=120 p=2/3 items=a:1,b:2');
    expect(r?.page).toEqual({ i: 2, n: 3 });
    expect(r?.kv).toEqual({ n: '120', items: 'a:1,b:2' });
  });

  it('reassembles pages in order, only when every page is there, and joins the list while keeping fixed pairs single', () => {
    const l = (i: number, items: string) => parseReplyLine(`@@T1 42 snapshot-stamps OK n=120 p=${i}/3 items=${items}`)!;
    expect(assemblePages([l(1, 'a:1'), l(3, 'c:3')])).toBeNull();
    const done = assemblePages([l(3, 'c:3'), l(1, 'a:1'), l(2, 'b:2')])!;
    expect(done.kv).toEqual({ n: '120', items: 'a:1,b:2,c:3' });
    expect(done.lines).toHaveLength(3);
    expect(done.lines[0]).toContain('p=1/3');
    expect(assemblePages([parseReplyLine('@@T1 1 ping OK v=1')!])?.kv).toEqual({ v: '1' });
  });
});

/** A fake chat: replies are pushed by the fake "server" when the sender is called. */
function rig(serve: (line: string, push: (l: string) => void) => void, extra: Partial<ConstructorParameters<typeof ShardControl>[0]> = {}) {
  const chat = new BufferChatSource();
  const sent: string[] = [];
  let t = 0;
  const control = new ShardControl({
    send: async (l) => { sent.push(l); serve(l, (r) => chat.push(r)); },
    chat, now: () => t, sleep: async (ms) => { t += ms; }, timeoutMs: 1000, pollMs: 100, ...extra,
  });
  return { control, chat, sent, clock: () => t };
}
const seqOf = (line: string): string => /#(\S+)/.exec(line)![1];

describe('ShardControl', () => {
  it('sends "<command> #seq verb args", unique seqs, and returns the reply with that seq', async () => {
    const { control, sent } = rig((l, push) => push(`@@T1 ${seqOf(l)} ping OK v=1 guides=12`));
    const a = await control.call('ping');
    const b = await control.call('ping');
    expect(sent).toEqual(['@test #g1 ping', '@test #g2 ping']);
    expect(a).toMatchObject({ seq: 'g1', status: 'OK', kv: { v: '1', guides: '12' } });
    expect(b.seq).toBe('g2');
  });

  it('can send /test instead of @test', async () => {
    const { control, sent } = rig((l, push) => push(`@@T1 ${seqOf(l)} ping OK`), { command: '/test' });
    await control.call('ping');
    expect(sent).toEqual(['/test #g1 ping']);
  });

  it('skips unrelated chat and replies for other seqs, and keeps an early reply for its own caller', async () => {
    const { control, chat } = rig((l, push) => {
      push('Someone says, "hi"');
      push('@@T1 g9 ping OK');            // a reply to a seq nobody here is waiting for
      push('@@T1 g2 give OK have=3');     // the NEXT call's reply, arriving first
      push(`@@T1 ${seqOf(l)} assert-item PASS have=5`);
    });
    const first = await control.call('assert', ['item', 273, '>=5']);
    expect(first).toMatchObject({ seq: 'g1', status: 'PASS', kv: { have: '5' } });
    // g2's reply was already read while waiting for g1; the second call finds it without it being sent again
    const second = await control.call('give', [273, 3]);
    expect(second).toMatchObject({ seq: 'g2', verb: 'give', kv: { have: '3' } });
    expect(chat.recent(10).length).toBeGreaterThan(0);
  });

  it('reassembles a paged reply that arrives across polls and out of order', async () => {
    const chat = new BufferChatSource();
    let step = 0;
    const control = new ShardControl({
      send: async () => undefined, chat, timeoutMs: 5000, pollMs: 10, now: () => step * 10, sleep: async () => {
        step++;
        if (step === 1) chat.push('@@T1 g1 snapshot-inv OK n=3 p=2/2 items=c:3');
        if (step === 2) chat.push('@@T1 g1 snapshot-inv OK n=3 p=1/2 items=a:1,b:2');
      },
    });
    const r = await control.call('snapshot', ['inv']);
    expect(r.kv).toEqual({ n: '3', items: 'a:1,b:2,c:3' });
    expect(r.lines).toHaveLength(2);
  });

  it('times out with ShardTimeout naming the command and the chat it saw instead', async () => {
    const { control } = rig((_l, push) => push('That is not a valid command.'));
    const err = await control.call('ping').catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ShardTimeout);
    expect((err as ShardTimeout).command).toBe('@test #g1 ping');
    expect((err as ShardTimeout).seen).toContain('That is not a valid command.');
  });

  it('retries a PEND reply, then gives the final one back', async () => {
    let n = 0;
    const { control, sent } = rig((l, push) => push(`@@T1 ${seqOf(l)} goto-npc ${++n < 3 ? 'PEND' : 'OK n=1'}`));
    const r = await control.call('goto', ['npc', 1000080], { pendRetries: 5, pendDelayMs: 100 });
    expect(r.status).toBe('OK');
    expect(sent).toHaveLength(3);
    n = -100;
    const stuck = await control.call('goto', ['npc', 1], { pendRetries: 1, pendDelayMs: 1 });
    expect(stuck.status).toBe('PEND');
  });

  it('until() repeats a FAIL until PASS, and returns the last reply when time runs out', async () => {
    let n = 0;
    const { control, sent } = rig((l, push) => push(`@@T1 ${seqOf(l)} assert-step ${++n < 3 ? 'FAIL' : 'PASS'}`));
    expect((await control.until('assert', ['step', 'G', 'talk', 'done'], { everyMs: 100 })).status).toBe('PASS');
    expect(sent).toHaveLength(3);
    n = -1000;
    expect((await control.until('assert', ['step', 'G', 'talk', 'done'], { timeoutMs: 500, everyMs: 100 })).status).toBe('FAIL');
  });

  it('refuses an argument that would split the command line', async () => {
    const { control, sent } = rig(() => undefined);
    await expect(control.call('reset', ['quests', 'a b'])).rejects.toThrow(/printable ASCII/);
    expect(sent).toHaveLength(0);
  });
});

describe('FileChatTail', () => {
  const dirs: string[] = [];
  afterEach(() => { for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true }); });
  const tmp = () => { const d = mkdtempSync(join(tmpdir(), 'dw-chat-tail-')); dirs.push(d); return join(d, 'p.chat.log'); };

  it('reads only what is appended after it was made, holds a half line until its newline, and survives a missing file', () => {
    const f = tmp();
    const missing = new FileChatTail(f);
    expect(missing.poll()).toEqual([]);
    writeFileSync(f, '2026-12-11T09:00:00.000Z @@T1 old ping OK\n');
    const tail = new FileChatTail(f);
    expect(tail.poll()).toEqual([]); // the earlier run's line is never seen
    appendFileSync(f, '2026-12-11T10:00:00.000Z @@T1 g1 pi');
    expect(tail.poll()).toEqual([]);
    appendFileSync(f, 'ng OK v=1\r\n2026-12-11T10:00:01.000Z hello\n');
    expect(tail.poll()).toEqual(['2026-12-11T10:00:00.000Z @@T1 g1 ping OK v=1', '2026-12-11T10:00:01.000Z hello']);
    expect(parseReplyLine(tail.recent(5)[0])?.seq).toBe('g1');
  });
});

describe('acDebugSender', () => {
  it('runs window.acDebug.sendChat in the page and says so plainly when it is not there', async () => {
    const calls: string[] = [];
    const g = globalThis as unknown as { window?: unknown };
    const prev = g.window;
    try {
      g.window = { acDebug: { sendChat: (s: string) => calls.push(s) } };
      const page = { evaluate: async <R, A>(fn: (a: A) => R, arg: A) => fn(arg) };
      await acDebugSender(page)('@test #g1 ping');
      expect(calls).toEqual(['@test #g1 ping']);
      g.window = {};
      await expect(acDebugSender(page)('x')).rejects.toThrow(/acDebug\.sendChat is not on this page/);
    } finally { g.window = prev; }
  });
});

describe('build identity', () => {
  const ok: BuildIdentity = { edition: 'dreamweave', agent: 'on', apiExposed: true, apiDataset: 'exposed' };
  it('passes only the agent-enabled DreamWeave test build', () => {
    expect(identityProblem(ok)).toBeNull();
    expect(identityProblem({ ...ok, edition: 'webac' })).toMatch(/acjs-edition/);
    expect(identityProblem({ ...ok, edition: null })).toMatch(/acjs-edition/);
    expect(identityProblem({ ...ok, agent: 'off' })).toMatch(/ACJS_AGENT_TEST_BUILD/);
    expect(identityProblem({ ...ok, apiExposed: false })).toMatch(/__acAgent/);
    expect(identityProblem({ ...ok, apiDataset: null })).toMatch(/dwAgentApi/);
  });
});

/** A fake ACE: the /test verbs the gate uses, with the quest state they read. */
function fakeShard(o: { gate?: 'open' | 'closed' | 'silent'; useStampsTalk?: boolean; giveStampsReturn?: boolean; pendGoto?: number } = {}) {
  const st = { talkDone: false, returnDone: false, hasItem: 0, atNpc: false, pend: o.pendGoto ?? 0, commands: [] as string[] };
  const serve = (line: string, push: (l: string) => void): void => {
    st.commands.push(line.replace(/#\S+ /, ''));
    if (o.gate === 'silent') return;
    const m = /^(\S+) #(\S+) (.*)$/.exec(line)!;
    const seq = m[2];
    const [verb, ...a] = m[3].split(' ');
    const say = (v: string, s: string, rest = ''): void => push(`@@T1 ${seq} ${v} ${s}${rest ? ' ' + rest : ''}`);
    if (o.gate === 'closed') return say('gate', 'ERR', 'disabled');
    if (verb === 'ping') return say('ping', 'OK', 'v=1 guides=162');
    if (verb === 'reset') { st.talkDone = false; st.returnDone = false; st.hasItem = 0; return say('reset-quests', 'OK', 'n=2'); }
    if (verb === 'goto') { if (st.pend > 0) { st.pend--; return say('goto-npc', 'PEND'); } st.atNpc = true; return say('goto-npc', 'OK', 'n=1'); }
    if (verb === 'give') { st.hasItem += Number(a[1] ?? 1); return say('give', 'OK', `have=${st.hasItem}`); }
    if (verb === 'assert' && a[0] === 'item') return say('assert-item', st.hasItem >= 1 ? 'PASS' : 'FAIL', `have=${st.hasItem}`);
    if (verb === 'assert' && a[0] === 'step') {
      const done = a[2] === 'talk' ? st.talkDone : st.returnDone;
      return say('assert-step', done ? 'PASS' : 'FAIL');
    }
    say('-', 'ERR', 'badargs');
  };
  const agent = (calls: string[]): AgentPort => ({
    walkTo: async (t) => { calls.push(`walk ${t}`); return st.atNpc ? { ok: true, text: 'arrived' } : { ok: false, text: 'no such object nearby' }; },
    use: async (t) => { calls.push(`use ${t}`); if (o.useStampsTalk !== false) st.talkDone = true; return { ok: true, text: 'used' }; },
    give: async (i, t) => { calls.push(`give ${i} -> ${t}`); if (o.giveStampsReturn !== false && st.hasItem > 0) { st.returnDone = true; st.hasItem--; } return { ok: true, text: 'given' }; },
    waitChat: async () => ({ ok: true, text: '' }),
  });
  return { st, serve, agent };
}

function gatePorts(o: Parameters<typeof fakeShard>[0] & { identity?: BuildIdentity; throwIdentity?: boolean } = {}) {
  const shard = fakeShard(o);
  const r = rig(shard.serve);
  const calls: string[] = [];
  const dumps: Array<{ step: string; detail: string; chat: string[] }> = [];
  const ports: GatePorts = {
    control: r.control,
    agent: shard.agent(calls),
    readIdentity: async () => { if (o.throwIdentity) throw new Error('page closed'); return o.identity ?? { edition: 'dreamweave', agent: 'on', apiExposed: true, apiDataset: 'exposed' }; },
    dumpFailure: async (step, detail, chat) => { dumps.push({ step, detail, chat }); return '/run/dir'; },
    log: () => undefined,
    sleep: async () => undefined,
  };
  return { ports, shard, calls, dumps, sent: r.sent };
}

describe('runGate', () => {
  it('passes the talk and hand-in steps, in order, with the exact /test commands', async () => {
    const g = gatePorts();
    const res = await runGate(g.ports);
    expect(res.exit).toBe(EXIT.PASS);
    expect(res.steps.every((s) => s.ok)).toBe(true);
    expect(g.sent).toEqual([
      '@test #g1 ping',
      '@test #g2 reset quests UnbiddenDoorHoltburg',
      '@test #g3 goto npc 1000080',
      '@test #g4 assert step UnbiddenDoorHoltburg talk done',
      '@test #g5 give 1000084',
      '@test #g6 assert item 1000084 >=1',
      '@test #g7 goto npc 1000080',
      '@test #g8 assert step UnbiddenDoorHoltburg return done',
    ]);
    expect(g.calls).toEqual(['walk Edda Coleward', 'use Edda Coleward', 'walk Edda Coleward', "give The Doorwright's Hand -> Edda Coleward"]);
    expect(g.dumps).toHaveLength(0);
  });

  it('retries a PEND goto, and a walk that fails until the teleport settles', async () => {
    const g = gatePorts({ pendGoto: 2 });
    expect((await runGate(g.ports)).exit).toBe(EXIT.PASS);
  });

  it('exit 3 and no command sent when the page is not the agent test build', async () => {
    for (const identity of [{ edition: 'dreamweave', agent: 'off', apiExposed: false, apiDataset: null }, { edition: 'webac', agent: null, apiExposed: true, apiDataset: null }]) {
      const g = gatePorts({ identity });
      const res = await runGate(g.ports);
      expect(res.exit).toBe(EXIT.WRONG_BUILD);
      expect(g.sent).toEqual([]);
      expect(res.message).toMatch(/wrong build/);
    }
    const unreadable = gatePorts({ throwIdentity: true });
    expect((await runGate(unreadable.ports)).exit).toBe(EXIT.WRONG_BUILD);
  });

  it('exit 2 naming both gates when ping answers "gate ERR disabled", and nothing after it runs', async () => {
    const g = gatePorts({ gate: 'closed' });
    const res = await runGate(g.ports);
    expect(res.exit).toBe(EXIT.SETUP);
    expect(res.message).toMatch(/autotest_commands_enabled/);
    expect(res.message).toMatch(/AutoTestCommandsAllowed/);
    expect(g.sent).toEqual(['@test #g1 ping']);
    expect(g.calls).toEqual([]);
  });

  it('exit 2 when ping gets no reply at all (no /test command on the server)', async () => {
    const g = gatePorts({ gate: 'silent' });
    const res = await runGate(g.ports);
    expect(res.exit).toBe(EXIT.SETUP);
    expect(res.message).toMatch(/no reply to ping/);
  });

  it('exit 1 with a failure dump when the talk step never completes: the gate really depends on the agent doing the talk', async () => {
    const g = gatePorts({ useStampsTalk: false });
    const res = await runGate(g.ports);
    expect(res.exit).toBe(EXIT.STEP_FAILED);
    expect(res.dumpDir).toBe('/run/dir');
    expect(g.dumps[0].step).toBe('assert step talk done');
    expect(g.dumps[0].detail).toMatch(/assert step talk done/);
    expect(g.dumps[0].chat.some((l) => l.includes('assert-step FAIL'))).toBe(true);
    expect(g.sent.some((c) => c.includes('give 1000084'))).toBe(false); // it stopped at the failed step
  });

  it('exit 1 when the hand-in does not complete the step', async () => {
    const g = gatePorts({ giveStampsReturn: false });
    const res = await runGate(g.ports);
    expect(res.exit).toBe(EXIT.STEP_FAILED);
    expect(g.dumps[0].step).toBe('assert step return done');
  });

  it('exit 1 when the NPC cannot be reached after the retries', async () => {
    const g = gatePorts();
    g.ports.agent.walkTo = async () => ({ ok: false, text: 'nothing named that nearby' });
    const res = await runGate(g.ports);
    expect(res.exit).toBe(EXIT.STEP_FAILED);
    expect(res.message).toMatch(/did not succeed after 6 tries/);
    expect(g.dumps[0].step).toBe('use');
  });

  it('exit 1 when a step outlasts its timeout', async () => {
    const g = gatePorts();
    g.ports.agent.use = () => new Promise(() => undefined);
    const res = await runGate(g.ports, PHASE0_GUIDE, { ...DEFAULT_TIMEOUTS, stepMs: 50 });
    expect(res.exit).toBe(EXIT.STEP_FAILED);
    expect(res.message).toMatch(/timed out after 50 ms/);
  });

  it('the exit codes are the documented ones', () => {
    expect(EXIT).toEqual({ PASS: 0, STEP_FAILED: 1, SETUP: 2, WRONG_BUILD: 3, PREFLIGHT_SKIP: 10 });
  });
});

describe('phase0-gate command line', () => {
  it('takes the character from the flag or AC_CHARACTER, defaults to @test and the daemon chat log, and refuses what it does not know', () => {
    expect(parseArgs(['--character', 'Dev One'], {})).toMatchObject({ character: 'Dev One', command: '@test', chatSource: 'daemon', profile: 'playtest-gate', dryRun: false, attach: undefined });
    expect(parseArgs([], { AC_CHARACTER: 'Env Dev', AC_ATTACH: 'http://127.0.0.1:9345' })).toMatchObject({ character: 'Env Dev', attach: 'http://127.0.0.1:9345' });
    expect(parseArgs(['--command', '/test', '--chat-source', 'page', '--dry-run'], {})).toMatchObject({ command: '/test', chatSource: 'page', dryRun: true });
    expect(parseArgs(['--command', 'test'], {})).toMatch(/--command must be/);
    expect(parseArgs(['--chat-source', 'file'], {})).toMatch(/--chat-source/);
    expect(parseArgs(['--port', '80'], {})).toMatch(/--port/);
    expect(parseArgs(['--step-timeout-s', '1'], {})).toMatch(/at least 5/);
    expect(parseArgs(['--bogus'], {})).toMatch(/unknown option --bogus/);
  });
});
