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
  acDebugSender, assemblePages, BufferChatSource, FileChatTail, parseReplyLine, percentDecode, percentEncode, randomSeqPrefix, replyVerbMatches,
  SenderUnavailable, ShardControl, ShardTimeout,
} from '../tools/playtest/shard-control.ts';
import { persistentLaunchArgs } from '../tools/lib/game-session.ts';
import { parseArgs } from '../tools/playtest/phase0-gate.ts';
import {
  ATTACH_PROBE_JS, bootPage, collectAttachDiagnostics, datLinkProblem, isGameTabUrl, redactSecrets, DEFAULT_TIMEOUTS, EXIT, identityProblem, isLocalHost, PHASE0_GUIDE, runGate, senderProblem, shardTargetProblem, waitForHttp, withDeadline, wrongBuildHint, hintForReason,
  type AgentPort, type BootPorts, type BuildIdentity, type GatePorts,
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

  it('accepts the prefix only at the start of the chat text, so a player cannot type a reply', () => {
    for (const l of ['Bob says, "x @@T1 g1 ping OK"', '2026-12-11T10:00:00.000Z Bob says, "@@T1 g1 ping OK"', 'You say, "@@T1 g1 ping OK"', '[Tell] Bob: @@T1 g1 ping OK', ' @@T1 g1 ping OK']) {
      expect(parseReplyLine(l), l).toBeNull();
    }
    expect(parseReplyLine('2026-12-11T10:00:00.000Z @@T1 g1 ping OK')).toMatchObject({ seq: 'g1' });
  });

  it('strips the daemon log timestamp and takes the prefix as a parameter', () => {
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
    chat, now: () => t, sleep: async (ms) => { t += ms; }, timeoutMs: 1000, pollMs: 100, seqPrefix: 'g', ...extra,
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

  it('skips unrelated chat, replies for other seqs and replies to another verb', async () => {
    const { control } = rig((l, push) => {
      push('Someone says, "hi"');
      push('@@T1 g9 ping OK');                   // a seq nobody is waiting for
      push(`@@T1 ${seqOf(l)} give OK have=1`);    // the right seq but another verb
      push(`@@T1 ${seqOf(l)} assert-item PASS have=5`);
    });
    expect(await control.call('assert', ['item', 273, '>=5'])).toMatchObject({ seq: 'g1', verb: 'assert-item', status: 'PASS', kv: { have: '5' } });
  });

  it('never lets a reply for a FUTURE seq satisfy a later call (no stash)', async () => {
    let call = 0;
    const { control } = rig((l, push) => {
      call++;
      if (call === 1) { push('@@T1 g2 assert-step PASS'); push(`@@T1 ${seqOf(l)} ping OK`); } // g2's "reply" arrives before g2 exists
      // call 2: the server says nothing
    });
    await control.call('ping');
    const err = await control.call('assert', ['step', 'G', 'talk', 'done']).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ShardTimeout);
  });

  it('ignores a reply planted in the chat BEFORE the command was sent', async () => {
    const { control, chat } = rig(() => undefined);
    chat.push('@@T1 g1 ping OK v=1');
    expect(await control.call('ping').catch((e: unknown) => e)).toBeInstanceOf(ShardTimeout);
  });

  it('ignores a reply a player typed into speech', async () => {
    const { control } = rig((l, push) => push(`Bob says, "x @@T1 ${seqOf(l)} ping OK"`));
    expect(await control.call('ping').catch((e: unknown) => e)).toBeInstanceOf(ShardTimeout);
  });

  it('seqs are per-instance random: two ShardControls disagree, and the token fits ACE (1-16 of [A-Za-z0-9_-])', () => {
    const mk = () => new ShardControl({ send: async () => undefined, chat: new BufferChatSource() });
    const seqs = new Set<string>();
    for (let i = 0; i < 20; i++) seqs.add(mk().nextSeq());
    expect(seqs.size).toBe(20);
    for (const q of seqs) expect(q).toMatch(/^g[0-9a-z]{4}1$/);
    const a = mk();
    expect(a.nextSeq()).not.toBe(a.nextSeq());
    expect(randomSeqPrefix(() => Buffer.from([0, 1, 35, 36]))).toBe('g01z0');
  });

  it('matches the reply verb on its first word, and takes a gate / parse-error ERR for any verb', () => {
    expect(replyVerbMatches('assert', { verb: 'assert-step', status: 'PASS' })).toBe(true);
    expect(replyVerbMatches('reset', { verb: 'reset-quests', status: 'OK' })).toBe(true);
    expect(replyVerbMatches('ping', { verb: 'ping', status: 'OK' })).toBe(true);
    expect(replyVerbMatches('ping', { verb: 'give', status: 'OK' })).toBe(false);
    expect(replyVerbMatches('ping', { verb: 'gate', status: 'ERR' })).toBe(true);
    expect(replyVerbMatches('ping', { verb: '-', status: 'ERR' })).toBe(true);
    expect(replyVerbMatches('ping', { verb: 'gate', status: 'PASS' })).toBe(false);
  });

  it('reassembles a paged reply that arrives across polls and out of order', async () => {
    const chat = new BufferChatSource();
    let step = 0;
    const control = new ShardControl({
      send: async () => undefined, chat, seqPrefix: 'g', timeoutMs: 5000, pollMs: 10, now: () => step * 10, sleep: async () => {
        step++;
        if (step === 1) chat.push('@@T1 g1 snapshot-inv OK n=3 p=2/2 items=c:3');
        if (step === 2) chat.push('@@T1 g1 snapshot-inv OK n=3 p=1/2 items=a:1,b:2');
      },
    });
    const r = await control.call('snapshot', ['inv']);
    expect(r.kv).toEqual({ n: '3', items: 'a:1,b:2,c:3' });
    expect(r.lines).toHaveLength(2);
  });

  it('until stops at once on a status in stopOn (an ERR will not change), and still polls a FAIL', async () => {
    let n = 0;
    const { control } = rig((l, push) => { n++; push(`@@T1 ${seqOf(l)} assert-step ERR unknownstep`); });
    const r = await control.until('assert', ['step', 'G', 'x', 'done'], { timeoutMs: 60_000, stopOn: ['ERR'] });
    expect(r).toMatchObject({ status: 'ERR', reason: 'unknownstep' });
    expect(n).toBe(1);
    n = 0;
    const polled = rig((l, push) => { n++; push(`@@T1 ${seqOf(l)} assert-step ${n < 4 ? 'FAIL' : 'PASS'}`); });
    expect((await polled.control.until('assert', ['step', 'G', 'x', 'done'], { timeoutMs: 60_000, stopOn: ['ERR'] })).status).toBe('PASS');
    expect(n).toBe(4);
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

describe('ShardControl.drainChat', () => {
  const dirs: string[] = [];
  afterEach(() => { for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true }); });

  it('a chat tail only holds what a poll read: lines that arrived during a long agent action reach recentChat once drainChat has polled', async () => {
    const d = mkdtempSync(join(tmpdir(), 'dw-chat-drain-')); dirs.push(d);
    const f = join(d, 'p.chat.log');
    writeFileSync(f, '');
    const control = new ShardControl({ send: async () => undefined, chat: new FileChatTail(f), seqPrefix: 'g' });
    appendFileSync(f, '2026-12-17T10:00:00.000Z [TEST] navto: walking to the Academy\n2026-12-17T10:00:09.000Z [TEST] stuck at the doorway\n');
    expect(control.recentChat(10)).toEqual([]); // nothing polled yet: the failing trip's chat is not in the tail
    await control.drainChat();
    expect(control.recentChat(10)).toEqual(['2026-12-17T10:00:00.000Z [TEST] navto: walking to the Academy', '2026-12-17T10:00:09.000Z [TEST] stuck at the doorway']);
    await control.drainChat(); // a second drain with nothing new changes nothing
    expect(control.recentChat(10)).toHaveLength(2);
  });

  it('draining does not swallow a reply: a later call still sees only the lines that arrive after its own send', async () => {
    const chat = new BufferChatSource();
    const control = new ShardControl({ send: async (l) => { chat.push(`@@T1 ${seqOf(l)} ping OK v=1`); }, chat, now: () => 0, sleep: async () => undefined, seqPrefix: 'g' });
    chat.push('earlier line');
    await control.drainChat();
    expect((await control.call('ping')).status).toBe('OK');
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

describe('wrongBuildHint (a sim grant with the sim manager page server)', () => {
  const grant = { SIM_GRANT: 'job1.' + 'a'.repeat(32) };
  it('names --no-page only under a sim grant whose AC_BASE the gate did not set itself', () => {
    expect(wrongBuildHint(grant, true)).toMatch(/pass --no-page to sim so the gate serves the agent TEST build/);
    expect(wrongBuildHint(grant, false)).toBe(''); // the gate served Vite itself: --no-page is already in effect
    expect(wrongBuildHint({}, true)).toBe(''); // a hand-set AC_BASE with no grant: the advice is about sim
    expect(wrongBuildHint({}, false)).toBe('');
  });
  it('hintForReason keeps the hint for meta-stamp reasons only', () => {
    const hint = wrongBuildHint(grant, true);
    expect(hintForReason(identityProblem({ edition: 'dreamweave', agent: 'off', apiExposed: true, apiDataset: 'exposed', canSend: true })!, hint)).toBe(hint);
    expect(hintForReason(identityProblem({ edition: 'webac', agent: 'on', apiExposed: true, apiDataset: 'exposed', canSend: true })!, hint)).toBe(hint);
    expect(hintForReason(identityProblem({ edition: 'dreamweave', agent: 'on', apiExposed: false, apiDataset: 'exposed', canSend: true })!, hint)).toBe('');
    expect(hintForReason(identityProblem({ edition: 'dreamweave', agent: 'on', apiExposed: true, apiDataset: null, canSend: true })!, hint)).toBe('');
    expect(hintForReason('could not read the page: page closed', hint)).toBe('');
  });
});

describe('build identity', () => {
  const ok: BuildIdentity = { edition: 'dreamweave', agent: 'on', apiExposed: true, apiDataset: 'exposed', canSend: true };
  it('passes only the agent-enabled DreamWeave test build', () => {
    expect(identityProblem(ok)).toBeNull();
    expect(identityProblem({ ...ok, edition: 'webac' })).toMatch(/acjs-edition/);
    expect(identityProblem({ ...ok, edition: null })).toMatch(/acjs-edition/);
    expect(identityProblem({ ...ok, agent: 'off' })).toMatch(/ACJS_AGENT_TEST_BUILD/);
    expect(identityProblem({ ...ok, apiExposed: false })).toMatch(/__acAgent/);
    expect(identityProblem({ ...ok, apiDataset: null })).toMatch(/dwAgentApi/);
    expect(senderProblem(ok)).toBeNull();
    expect(senderProblem({ ...ok, canSend: false })).toMatch(/acDebug\.sendChat/);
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
    attack: async (t) => { calls.push(`attack ${t}`); return { ok: true, text: 'dead' }; },
    travel: async () => ({ ok: false, text: 'travel is not used by the gate' }),
    pickUp: async () => ({ ok: false, text: 'pickUp is not used by the gate' }),
    waitChat: async () => ({ ok: true, text: '' }),
    autoplay: async () => ({ ok: false, message: 'autoplay is not used by the gate' }),
    scene: async () => null,
    equip: async () => ({ ok: false, text: 'equip is not used by the gate' }),
    characterSheet: async () => '',
    loot: async () => ({ ok: false, message: 'loot is not used by the gate' }),
  });
  return { st, serve, agent };
}

function gatePorts(o: Parameters<typeof fakeShard>[0] & { identity?: BuildIdentity; throwIdentity?: boolean; send?: (line: string) => Promise<void> } = {}) {
  const shard = fakeShard(o);
  const r = rig(shard.serve, o.send ? { send: o.send } : {});
  const calls: string[] = [];
  const dumps: Array<{ step: string; detail: string; chat: string[] }> = [];
  const ports: GatePorts = {
    control: r.control,
    agent: shard.agent(calls),
    readIdentity: async () => { if (o.throwIdentity) throw new Error('page closed'); return o.identity ?? { edition: 'dreamweave', agent: 'on', apiExposed: true, apiDataset: 'exposed', canSend: true }; },
    dumpFailure: async (step, detail, chat) => { dumps.push({ step, detail, chat }); return '/run/dir'; },
    log: () => undefined,
    sleep: async () => undefined,
  };
  return { ports, shard, calls, dumps, sent: r.sent };
}

describe('runGate', () => {
  it('exit 3 carries the --no-page hint only for a meta-stamp wrong build', async () => {
    const hint = wrongBuildHint({ SIM_GRANT: 'job1.' + 'a'.repeat(32) }, true);
    expect(hint).not.toBe('');
    const run = async (identity: BuildIdentity | undefined, throwIdentity = false) => {
      const g = gatePorts({ identity, throwIdentity });
      g.ports.buildHint = hint;
      return runGate(g.ports);
    };
    const stamp = await run({ edition: 'dreamweave', agent: 'off', apiExposed: false, apiDataset: null, canSend: false });
    expect(stamp.exit).toBe(EXIT.WRONG_BUILD);
    expect(stamp.message).toContain('pass --no-page to sim');
    const noApi = await run({ edition: 'dreamweave', agent: 'on', apiExposed: false, apiDataset: 'exposed', canSend: true });
    expect(noApi.exit).toBe(EXIT.WRONG_BUILD);
    expect(noApi.message).toMatch(/__acAgent/);
    expect(noApi.message).not.toContain('--no-page');
    const noDataset = await run({ edition: 'dreamweave', agent: 'on', apiExposed: true, apiDataset: null, canSend: true });
    expect(noDataset.message).not.toContain('--no-page');
    const unreadable = await run(undefined, true);
    expect(unreadable.exit).toBe(EXIT.WRONG_BUILD);
    expect(unreadable.message).not.toContain('--no-page');
  });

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
    for (const identity of [{ edition: 'dreamweave', agent: 'off', apiExposed: false, apiDataset: null, canSend: false }, { edition: 'webac', agent: null, apiExposed: true, apiDataset: null, canSend: true }]) {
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

  it('exit 2 before any send when the page has no acDebug.sendChat', async () => {
    const g = gatePorts({ identity: { edition: 'dreamweave', agent: 'on', apiExposed: true, apiDataset: 'exposed', canSend: false } });
    const res = await runGate(g.ports);
    expect(res.exit).toBe(EXIT.SETUP);
    expect(res.message).toMatch(/acDebug\.sendChat/);
    expect(g.sent).toEqual([]);
  });

  it('exit 2 (not 1) when the sender itself says it is unavailable mid-run, and nothing was sent', async () => {
    const attempts: string[] = [];
    const g = gatePorts({ send: async (l) => { attempts.push(l); throw new SenderUnavailable('window.acDebug.sendChat is not on this page'); } });
    const res = await runGate(g.ports);
    expect(res.exit).toBe(EXIT.SETUP);
    expect(res.message).toMatch(/sendChat/);
    expect(attempts).toHaveLength(1); // the ping; the gate stops there
    expect(g.shard.st.commands).toEqual([]); // the fake server never got a line
  });

  it('a timed-out step names what it last saw, and stops calling the agent afterwards', async () => {
    const g = gatePorts();
    let walks = 0;
    g.ports.agent.walkTo = async () => { walks++; await new Promise((r) => setTimeout(r, 30)); return { ok: false, text: 'nothing named that nearby' }; };
    g.ports.sleep = (ms) => new Promise((r) => setTimeout(r, Math.min(ms, 20)));
    const res = await runGate(g.ports, PHASE0_GUIDE, { ...DEFAULT_TIMEOUTS, stepMs: 100 });
    expect(res.exit).toBe(EXIT.STEP_FAILED);
    expect(res.message).toMatch(/timed out after 100 ms; last: walk_to: nothing named that nearby/);
    const after = walks;
    await new Promise((r) => setTimeout(r, 250));
    expect(walks).toBe(after); // the cancelled step made no further walk
    expect(g.sent.some((c) => c.includes('give 1000084'))).toBe(false);
  });

  it('the exit codes are the documented ones', () => {
    expect(EXIT).toEqual({ PASS: 0, STEP_FAILED: 1, SETUP: 2, WRONG_BUILD: 3, NOTHING_VERIFIED: 4, DATA_GAP: 5, PREFLIGHT_SKIP: 10 });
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
    expect(parseArgs(['--run-timeout-s', '10'], {})).toMatch(/at least 60/);
    expect(parseArgs([], {})).toMatchObject({ runMs: 1_200_000 });
    expect(parseArgs(['--run-timeout-s', '3600'], {})).toMatchObject({ runMs: 3_600_000 });
  });

  it('a flag followed by another flag has no value: it never swallows the next flag', () => {
    expect(parseArgs(['--attach', '--dry-run'], {})).toMatchObject({ attach: 'http://localhost:9222', dryRun: true });
    expect(parseArgs(['--character', '--dry-run'], {})).toMatchObject({ character: null, dryRun: true });
    expect(parseArgs(['--character'], {})).toMatchObject({ character: null });
    expect(parseArgs(['--profile', '--help'], {})).toMatchObject({ profile: 'playtest-gate', help: true });
  });
});

describe('bootPage (F1: the game files are imported between goto and the world wait)', () => {
  const ident = (o: Partial<BuildIdentity> = {}): BuildIdentity => ({ edition: 'dreamweave', agent: 'on', apiExposed: false, apiDataset: null, canSend: false, ...o });
  const boot = (o: Partial<BootPorts> = {}) => {
    const order: string[] = [];
    let polls = 0;
    let t = 0;
    const ports: BootPorts = {
      goto: async () => { order.push('goto'); },
      readIdentity: async () => { order.push('identity'); return ident(); },
      importFiles: async () => { order.push('import'); return 'imported' as const; },
      inWorld: async () => { order.push('inWorld'); return ++polls >= 3; },
      sleep: async (ms) => { t += ms; }, now: () => t, log: () => undefined, ...o,
    };
    return { ports, order };
  };

  it('runs goto, identity, import, then polls for the world', async () => {
    const b = boot();
    expect(await bootPage(b.ports)).toBeNull();
    expect(b.order).toEqual(['goto', 'identity', 'import', 'inWorld', 'inWorld', 'inWorld']);
  });

  it('a wrong build stops before the import (exit 3)', async () => {
    const b = boot({ readIdentity: async () => ident({ agent: 'off' }) });
    expect(await bootPage(b.ports)).toMatchObject({ exit: EXIT.WRONG_BUILD });
    expect(b.order).toEqual(['goto']);
  });

  it('a failed import is exit 2 naming AC_DW_FILES_DIR and AC_BROWSER_PROFILE_DIR, and never polls the world', async () => {
    const b = boot({ importFiles: async () => { throw new Error('AC_DW_FILES_DIR /x is not a directory'); } });
    const r = await bootPage(b.ports);
    expect(r).toMatchObject({ exit: EXIT.SETUP });
    expect(r?.message).toMatch(/AC_DW_FILES_DIR/);
    expect(r?.message).toMatch(/AC_BROWSER_PROFILE_DIR/);
    expect(b.order).not.toContain('inWorld');
  });

  it('logs the import status, and a world that never comes names AC_DW_FILES_DIR when the import was disabled', async () => {
    const lines: string[] = [];
    const disabled = boot({ importFiles: async () => 'disabled', inWorld: async () => false, log: (l) => lines.push(l) });
    const r = await bootPage(disabled.ports, 10_000);
    expect(r).toMatchObject({ exit: EXIT.SETUP });
    expect(r?.message).toMatch(/AC_DW_FILES_DIR is unset/);
    expect(lines.some((l) => l.includes('game-file import: disabled'))).toBe(true);
    const notNeeded = boot({ importFiles: async () => 'not-needed', inWorld: async () => false });
    expect((await bootPage(notNeeded.ports, 10_000))?.message).not.toMatch(/AC_DW_FILES_DIR/);
  });

  it('a world that never comes is exit 2 after the ceiling', async () => {
    const b = boot({ inWorld: async () => false });
    expect(await bootPage(b.ports, 10_000)).toMatchObject({ exit: EXIT.SETUP });
  });
});

describe('shardTargetProblem (F3: local and sim shards only, decided before any navigation)', () => {
  const v = (o: { url?: string; base?: string; bridge?: string }) => [{ label: 'AC_URL', value: o.url }, { label: 'AC_BASE', value: o.base }, { label: 'AC_BRIDGE', value: o.bridge }];
  const grantEnv = { SIM_GRANT: 'job1.' + 'a'.repeat(32), SIM_GRANT_FILE: '/grant.json' };
  const grantDeps = {
    readFile: () => JSON.stringify({ v: 1, job: 'job1', token: 'a'.repeat(32), class: 'batch', accounts: [], manager_pid: 4242, live_lock: null, vitest_lock: null, expires_at: '2999-01-01T00:00:00Z' }),
    pidAlive: () => true, now: () => Date.parse('2026-12-11T00:00:00Z'),
  };

  it('passes localhost, loopback and RFC1918 pages and bridges', () => {
    expect(shardTargetProblem(v({ base: 'http://localhost:3231/', bridge: 'ws://127.0.0.1:9090' }), {})).toBeNull();
    expect(shardTargetProblem(v({ url: 'http://192.168.1.50:3000/?ace&bridge=ws://10.1.2.3:9090&account=x' }), {})).toBeNull();
    expect(shardTargetProblem(v({ bridge: 'ws://172.20.0.5:9090' }), {})).toBeNull(); // privacy-scan: allow 172.20.0.5
    expect(shardTargetProblem(v({}), {})).toBeNull();
  });

  it('refuses the public client and its bridge, an AC_URL with a public bridge param, other public hosts and unparseable values', () => {
    expect(shardTargetProblem(v({ bridge: 'wss://bridge.playwebac.com/ws' }), {})).toMatch(/playwebac/);
    expect(shardTargetProblem(v({ url: 'https://playwebac.com/?ace&account=x' }), {})).toMatch(/playwebac\.com/);
    expect(shardTargetProblem(v({ base: 'http://localhost:3000/', url: 'http://localhost:3000/?ace&bridge=wss://bridge.example.org' }), {})).toMatch(/bridge\.example\.org/);
    expect(shardTargetProblem(v({ base: 'https://www-stage.acdreamweave.com/' }), {})).toMatch(/acdreamweave/);
    expect(shardTargetProblem(v({ bridge: 'ws://172.32.0.1:9090' }), {})).toMatch(/172\.32\.0\.1/);
    expect(shardTargetProblem(v({ bridge: 'not a url' }), {})).toMatch(/does not parse/);
    expect(isLocalHost('127.0.0.1') && isLocalHost('::1') && isLocalHost('[::1]') && isLocalHost('foo.localhost')).toBe(true);
    expect(isLocalHost('256.1.1.1') || isLocalHost('8.8.8.8') || isLocalHost('localhost.evil.com')).toBe(false);
  });

  it('a valid sim grant allows a non-local host only when it is the job own bridge host, and never a denied one', () => {
    const env = { ...grantEnv, AC_BRIDGE: 'ws://midrange1.lan:9090' };
    expect(shardTargetProblem(v({ bridge: 'ws://midrange1.lan:9090' }), {}, grantDeps)).toMatch(/midrange1\.lan/);          // no grant
    expect(shardTargetProblem(v({ bridge: 'ws://midrange1.lan:9090' }), env, grantDeps)).toBeNull();                          // the grant job's own bridge
    expect(shardTargetProblem(v({ base: 'http://other.lan:3000/' }), env, grantDeps)).toMatch(/other\.lan.*own bridge host/);   // a grant is not a blanket pass
    expect(shardTargetProblem(v({ bridge: 'wss://playwebac.com/ws' }), grantEnv, grantDeps)).toMatch(/playwebac/);
    expect(shardTargetProblem(v({ bridge: 'wss://bridge.playwebac.com' }), { ...grantEnv, AC_BRIDGE: 'wss://bridge.playwebac.com' }, grantDeps)).toMatch(/playwebac/);
  });

  it('refuses an empty hostname even under a grant, and checks every bridge= value', () => {
    const env = { ...grantEnv, AC_BRIDGE: 'ws://midrange1.lan:9090' };
    expect(shardTargetProblem(v({ bridge: 'localhost:9090' }), {})).toMatch(/empty host|no host/);
    expect(shardTargetProblem(v({ bridge: 'localhost:9090' }), env, grantDeps)).toMatch(/empty host/);
    expect(shardTargetProblem(v({ url: 'http://localhost:3000/?ace&bridge=ws://127.0.0.1:9090&bridge=wss://public.example.org' }), {})).toMatch(/public\.example\.org/);
    expect(shardTargetProblem(v({ url: 'http://localhost:3000/?ace&bridge=ws://127.0.0.1:9090&bridge=nonsense' }), {})).toMatch(/does not parse/);
    expect(shardTargetProblem(v({ url: 'http://localhost:3000/?ace&bridge=ws://127.0.0.1:9090&bridge=ws://10.0.0.1:9090' }), {})).toBeNull();
  });

  it('refuses a worktree dat symlink before serving Vite', () => {
    expect(datLinkProblem(false)).toBeNull();
    expect(datLinkProblem(true)).toMatch(/dat. symlink/);
  });
});

describe('waiting for Vite and the run deadline (F6)', () => {
  it('waitForHttp: up, timeout, and an early exit when the child died', async () => {
    let t = 0;
    const common = { sleep: async (ms: number) => { t += ms; }, now: () => t, everyMs: 1000 };
    let n = 0;
    expect(await waitForHttp({ ...common, probe: async () => ++n >= 3, ms: 60_000, died: () => false })).toBe('up');
    expect(await waitForHttp({ ...common, probe: async () => false, ms: 5000, died: () => false })).toBe('timeout');
    t = 0;
    let probes = 0;
    expect(await waitForHttp({ ...common, probe: async () => { probes++; return false; }, ms: 120_000, died: () => true })).toBe('died');
    expect(probes).toBe(0);
    expect(t).toBe(0); // it did not wait out the clock
  });

  it('withDeadline: the deadline result wins over a run that never finishes, and a fast run wins over the deadline', async () => {
    const hung = await withDeadline(30, () => new Promise<number>(() => undefined), () => 2);
    expect(hung).toBe(2);
    let sawExpired = false;
    const fast = await withDeadline(500, async (sig) => { sawExpired = sig.expired; return 0; }, () => 2);
    expect(fast).toBe(0);
    expect(sawExpired).toBe(false);
  });
});

describe('run deadline: phase boundaries and settling (R2-B)', () => {
  /** A fake inner run in phases, like main()'s: each phase checks the signal first; the daemon phase takes a while and creates the "daemon" at its end. */
  function phases(signalLog: string[], state: { daemon: boolean }, daemonMs: number) {
    return async (signal: { expired: boolean }): Promise<number> => {
      for (const name of ['vite', 'browser', 'page']) {
        if (signal.expired) { signalLog.push(`stopped before ${name}`); return 2; }
        signalLog.push(`ran ${name}`);
        await new Promise((r) => setTimeout(r, 5));
      }
      if (signal.expired) { signalLog.push('stopped before daemon'); return 2; }
      signalLog.push('daemon starting');
      await new Promise((r) => setTimeout(r, daemonMs)); // startDaemon: the detached daemon exists only when this ends
      state.daemon = true;
      signalLog.push('daemon started');
      if (signal.expired) { signalLog.push('stopped before gate'); return 2; }
      signalLog.push('gate ran');
      return 0;
    };
  }

  it('on the deadline the cleanup runs only after the in-flight phase settled, so it sees the daemon that phase created', async () => {
    const log: string[] = [];
    const state = { daemon: false };
    let daemonSeenByCleanup: boolean | null = null;
    const exit = await withDeadline(40, phases(log, state, 120), () => { daemonSeenByCleanup = state.daemon; return 2; }, 2000);
    expect(exit).toBe(2);
    expect(daemonSeenByCleanup).toBe(true);
    expect(log).toEqual(['ran vite', 'ran browser', 'ran page', 'daemon starting', 'daemon started', 'stopped before gate']);
  });

  it('with no settle wait the cleanup would run first and miss the daemon (the mutation this test pins)', async () => {
    const state = { daemon: false };
    let seen: boolean | null = null;
    await withDeadline(40, phases([], state, 120), () => { seen = state.daemon; return 2; }, 0);
    expect(seen).toBe(false);
    await new Promise((r) => setTimeout(r, 200)); // let the detached phase finish
  });

  it('a deadline in an early phase stops at the next boundary and starts nothing more', async () => {
    const log: string[] = [];
    const exit = await withDeadline(8, phases(log, { daemon: false }, 10), () => 2, 2000);
    expect(exit).toBe(2);
    expect(log.some((l) => l.startsWith('stopped before'))).toBe(true);
    expect(log).not.toContain('daemon starting');
    expect(log).not.toContain('gate ran');
  });

  it('a run that finishes in time is untouched, and an inner that never settles is waited for only settleMs', async () => {
    expect(await withDeadline(500, phases([], { daemon: false }, 5), () => 2, 2000)).toBe(0);
    const t0 = Date.now();
    expect(await withDeadline(10, () => new Promise<number>(() => undefined), () => 2, 60)).toBe(2);
    expect(Date.now() - t0).toBeLessThan(1000);
  });
});

describe('openSession extraArgs (launch flags)', () => {
  it('are appended to the persistent launch args when set and absent when unset', () => {
    expect(persistentLaunchArgs({ gpu: false, extraArgs: ['--remote-debugging-port=9360'] }).at(-1)).toBe('--remote-debugging-port=9360');
    expect(persistentLaunchArgs({ gpu: false })).toEqual(persistentLaunchArgs({ gpu: false, extraArgs: [] }));
    expect(persistentLaunchArgs({ gpu: false }).some((a) => a.startsWith('--remote-debugging-port'))).toBe(false);
  });
});


describe('attach diagnostics never print the login, and never hang the failure report', () => {
  const LOGIN = 'http://localhost:3231/?ace&bridge=ws://127.0.0.1:9101&account=simb01&password=hunter2&agent=1&debug=1';
  const fake = (url: string, answer: () => Promise<unknown>) => ({ url: () => url, evaluate: (_js: string) => answer() });
  const never = () => new Promise<unknown>(() => {});

  it('redactSecrets masks every password value, plain or percent-encoded, any case, and leaves the rest', () => {
    expect(redactSecrets(LOGIN)).toBe('http://localhost:3231/?ace&bridge=ws://127.0.0.1:9101&account=simb01&password=***&agent=1&debug=1');
    expect(redactSecrets('a password=one&x=1 b PASSWORD=two c password%3Dthree%26y d')).toBe('a password=***&x=1 b PASSWORD=*** c password%3D*** d');
    expect(redactSecrets('goto "http://h/?password=p@ss" failed')).toBe('goto "http://h/?password=***" failed');
    expect(redactSecrets('no secret here, account=simb01')).toBe('no secret here, account=simb01');
  });

  it('the probe reports origin + path only: it carries no location.href or search', () => {
    expect(ATTACH_PROBE_JS).toContain('location.origin + location.pathname');
    expect(ATTACH_PROBE_JS).not.toMatch(/location\.href|location\.search/);
  });

  it('isGameTabUrl: a query with ace or agent, nothing else', () => {
    expect(isGameTabUrl(LOGIN)).toBe(true);
    expect(isGameTabUrl('http://x/?agent')).toBe(true);
    expect(isGameTabUrl('http://x/?a=1&agent=1')).toBe(true);
    for (const u of ['https://ntp.msn.com/edge/ntp?locale=en-US&startpage=1', 'http://x/', 'http://x/?surface=1', 'http://x/page#?ace', 'http://x/?notagent=1']) expect(isGameTabUrl(u), u).toBe(false);
  });

  it('lists only game tabs, prints no query, and masks a password that an error message or a note carries', async () => {
    const closed: number[] = [];
    const own = fake(LOGIN, async () => JSON.stringify({ at: 'http://localhost:3231/', api: true, self: '+Simb One' }));
    const out = await collectAttachDiagnostics(own, [`pageerror: boom at ${LOGIN}`], async () => ({
      pages: [fake('https://ntp.msn.com/edge/ntp?locale=en-US', async () => '{"at":"leak"}'), fake(LOGIN, async () => { throw new Error(`navigation to ${LOGIN} failed`); })],
      close: async () => { closed.push(1); },
    }), 2000);
    expect(out).toContain('2 page(s), 1 game tab(s)');
    expect(out).toContain('tab http://localhost:3231/: evaluate failed');
    expect(out).not.toMatch(/hunter2|leak|ntp\.msn/);
    expect(out).toContain('password=***');
    expect(closed).toEqual([1]);
  });

  it('a page whose evaluate never resolves cannot hold the report back: it returns at the limit with what answered', async () => {
    const own = fake(LOGIN, async () => '{"at":"http://localhost:3231/","api":false,"self":null}');
    const t0 = Date.now();
    const out = await collectAttachDiagnostics(own, ['console.log: x'], async () => ({ pages: [fake(LOGIN, never)], close: async () => {} }), 150);
    expect(Date.now() - t0).toBeLessThan(3000);
    expect(out).toContain('the gate\'s own page: {"at":"http://localhost:3231/","api":false,"self":null}');
    expect(out).toContain('gave up after');
    expect(out).not.toContain('hunter2');
  });

  it('a hung own page, a hung connect and a failing connect are all reported, never thrown', async () => {
    expect(await collectAttachDiagnostics(fake(LOGIN, never), [], async () => ({ pages: [], close: async () => {} }), 100)).toContain('gave up after');
    expect(await collectAttachDiagnostics(fake(LOGIN, async () => '{}'), [], () => never() as never, 100)).toContain('gave up after');
    const failed = await collectAttachDiagnostics(fake(LOGIN, async () => '{}'), [], async () => { throw new Error(`connect to ws://h/?password=hunter2 refused`); }, 1000);
    expect(failed).toContain('attach diagnostics failed: connect to ws://h/?password=*** refused');
  });
});
