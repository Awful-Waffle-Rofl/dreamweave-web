/**
 * tools/playtest strict mode (strict.ts, and the strict paths of executor.ts, report.ts and run-guides.ts): the verb table, the gate, and the executor
 * running a plan against a fake shard and a fake agent on a fake clock. No browser, no server, no daemon. Each test pins one rule of strict mode:
 * a skip verb after setup fails with its reason and is never sent, a failed travel / stuck walk / failed pickup fails instead of running a goto or give,
 * a missing pickup polls `locate item` and never calls `regen`.
 */
import { describe, expect, it } from 'vitest';
import { defaultGuideTimeoutMs, runPlan, STRICT_LOCATE_MS, withExtraSetup, type ExecPorts } from '../tools/playtest/executor.ts';
import type { Action, Plan, PlannedStep } from '../tools/playtest/planner.ts';
import { buildReport, computeTotals, renderSummary, type GuideRecord } from '../tools/playtest/report.ts';
import { dialogPolicyFailureIsSetup, parseArgs, planOptions, resumeMatchesStrict, UsageError, wantsDialogPolicy } from '../tools/playtest/run-guides.ts';
import type { ReplyStatus, ShardResult } from '../tools/playtest/shard-control.ts';
import { loadRunSetup, runSetupActions } from '../tools/playtest/run-setup.ts';
import { classifyVerb, isSkipVerb, StrictGate, StrictViolation, STRICT_VERBS } from '../tools/playtest/strict.ts';

const res = (verb: string, status: ReplyStatus, reason: string | null = null, kv: Record<string, string> = {}): ShardResult => ({ seq: 'g1', verb, status, reason, kv, lines: [] });

// ------------------------------------------------------------------------------------------------------------------------------------ the table

describe('the verb table', () => {
  it.each([
    ['ping', 'observe'], ['assert step G s0 done', 'observe'], ['assert item 5 >=1', 'observe'], ['snapshot stamps', 'observe'], ['snapshot inv', 'observe'], ['locate item 12709', 'observe'],
    ['navto npc 12', 'route'], ['navto item 5', 'route'], ['navto step G s0', 'route'],
    ['reset quests G', 'setup'], ['reset inv', 'setup'], ['track G', 'setup'], ['give 5', 'setup'], ['give 5 3', 'setup'], ['stamp set Foo 1', 'setup'], ['stamp erase Foo', 'setup'], ['goto step G s0', 'setup'],
    ['spawn 5', 'skip'], ['kill 5', 'skip'], ['regen item 5', 'skip'], ['reload lb 01E3', 'prep'],
  ] as const)('%s is %s', (line, cls) => {
    expect(classifyVerb(line).rule?.cls).toBe(cls);
  });

  it('a verb or sub-verb the table does not know is unclassified and counts as a skip verb (deny by default)', () => {
    for (const line of ['tp 1 2 3', 'locate npc 5', 'reset everything', 'stamp wipe Foo', 'regen', '']) {
      expect(classifyVerb(line).rule, line).toBeNull();
      expect(isSkipVerb(line), line).toBe(true);
    }
  });

  it('isSkipVerb is true for every verb refused after setup and false for observe and route', () => {
    for (const l of ['goto npc 1', 'give 5', 'spawn 5', 'stamp set A 1', 'stamp erase A', 'kill 5', 'regen item 5', 'reset quests G', 'reset inv', 'track G']) expect(isSkipVerb(l), l).toBe(true);
    for (const l of ['ping', 'assert guide G complete', 'snapshot stamps', 'locate item 5', 'navto npc 1']) expect(isSkipVerb(l), l).toBe(false);
  });

  it('every rule has a class and only goto is limited to one use', () => {
    expect(STRICT_VERBS.every((r) => ['observe', 'route', 'prep', 'setup', 'skip'].includes(r.cls))).toBe(true);
    expect(STRICT_VERBS.filter((r) => r.maxUses !== undefined).map((r) => [r.verb, r.maxUses])).toEqual([['goto', 1]]);
  });
});

// ------------------------------------------------------------------------------------------------------------------------------------ the gate

describe('StrictGate', () => {
  const spy = () => {
    const sent: string[] = [];
    const inner = {
      call: async (verb: string, args: readonly (string | number)[] = []) => { sent.push([verb, ...args].join(' ')); return res(verb, 'OK'); },
      until: async (verb: string, args: readonly (string | number)[] = []) => { sent.push(`until ${[verb, ...args].join(' ')}`); return res(verb, 'PASS'); },
      recentChat: () => ['x'],
    };
    return { sent, inner };
  };

  it('setup phase: setup verbs and ONE goto pass, a second goto and any skip verb are refused', async () => {
    const { sent, inner } = spy();
    const g = new StrictGate();
    const c = g.wrap(inner);
    for (const [v, a] of [['reset', ['quests', 'G']], ['reset', ['inv']], ['give', [5, 2]], ['stamp', ['set', 'Foo', 1]], ['stamp', ['erase', 'Foo']], ['track', ['G']], ['goto', ['step', 'G', 's0']]] as const) await c.call(v, a);
    await expect(c.call('goto', ['npc', 9])).rejects.toMatchObject({ name: 'StrictViolation', reason: 'skip:goto' });
    for (const [v, a] of [['spawn', [5]], ['kill', [5]], ['regen', ['item', 5]]] as const) await expect(c.call(v, a)).rejects.toBeInstanceOf(StrictViolation);
    expect(sent).toEqual(['reset quests G', 'reset inv', 'give 5 2', 'stamp set Foo 1', 'stamp erase Foo', 'track G', 'goto step G s0']);
  });

  it('play phase: observe and route verbs pass, every skip verb is refused with skip:<verb> and never reaches the shard', async () => {
    const { sent, inner } = spy();
    const g = new StrictGate();
    const c = g.wrap(inner);
    g.beginPlay();
    expect(g.phase).toBe('play');
    for (const [v, a] of [['ping', []], ['assert', ['guide', 'G', 'complete']], ['snapshot', ['stamps']], ['locate', ['item', 5]], ['navto', ['npc', 7]]] as const) await c.call(v, a);
    await c.until('assert', ['step', 'G', 's0', 'done']);
    const before = sent.length;
    const refused: Array<[string, readonly (string | number)[], string]> = [
      ['goto', ['npc', 1], 'skip:goto'], ['give', [5], 'skip:give'], ['spawn', [5], 'skip:spawn'], ['stamp', ['set', 'A', 1], 'skip:stamp'], ['stamp', ['erase', 'A'], 'skip:stamp'],
      ['kill', [5], 'skip:kill'], ['regen', ['item', 5], 'skip:regen'], ['reset', ['quests', 'G'], 'skip:reset'], ['reset', ['inv'], 'skip:reset'], ['track', ['G'], 'skip:track'],
    ];
    for (const [v, a, reason] of refused) await expect(c.call(v, a), `${v} ${a.join(' ')}`).rejects.toMatchObject({ reason });
    await expect(c.until('give', [5])).rejects.toBeInstanceOf(StrictViolation);
    expect(sent.length).toBe(before);
    expect(g.refused).toHaveLength(refused.length + 1);
    expect(c.recentChat(1)).toEqual(['x']);
  });

  it('grantDrop opens `give` and nothing else in the play phase, records it, and closes again however the callback ends', async () => {
    const { sent, inner } = spy();
    const g = new StrictGate();
    const c = g.wrap(inner);
    g.beginPlay();
    await expect(c.call('give', [5])).rejects.toMatchObject({ reason: 'skip:give' }); // closed before
    await g.grantDrop(5, async () => {
      await c.call('give', [5]);
      for (const [v, a] of [['spawn', [5]], ['kill', [5]], ['regen', ['item', 5]], ['stamp', ['set', 'A', 1]], ['reset', ['inv']], ['track', ['G']], ['goto', ['npc', 1]]] as const) await expect(c.call(v, a), v).rejects.toBeInstanceOf(StrictViolation);
    });
    expect(sent).toEqual(['give 5']);
    expect(g.granted).toEqual(['give 5']);
    await expect(c.call('give', [5])).rejects.toMatchObject({ reason: 'skip:give' }); // closed after
    await expect(g.grantDrop(5, async () => { throw new Error('boom'); })).rejects.toThrow('boom');
    await expect(c.call('give', [5])).rejects.toMatchObject({ reason: 'skip:give' }); // closed after a throw too
    expect(sent).toEqual(['give 5']);
  });

  it('a grant window admits exactly one `give <wcid>` of ITS wcid: another wcid, a count, a second give and a string-spelled other wcid are refused', async () => {
    const { sent, inner } = spy();
    const g = new StrictGate();
    const c = g.wrap(inner);
    g.beginPlay();
    await g.grantDrop(5, async () => {
      await expect(c.call('give', [6]), 'another wcid').rejects.toMatchObject({ reason: 'skip:give' });
      await expect(c.call('give', [5, 2]), 'a count').rejects.toMatchObject({ reason: 'skip:give' });
      await expect(c.call('give', ['55']), 'a longer wcid').rejects.toMatchObject({ reason: 'skip:give' });
      await expect(c.call('give', []), 'no wcid').rejects.toMatchObject({ reason: 'skip:give' });
      await c.call('give', ['5']); // the wcid, spelled as the executor sends it
      await expect(c.call('give', [5]), 'a second give of the same wcid').rejects.toMatchObject({ reason: 'skip:give' });
      await expect(c.call('give', [6]), 'another wcid after the first').rejects.toMatchObject({ reason: 'skip:give' });
    });
    expect(sent).toEqual(['give 5']);
    expect(g.granted).toEqual(['give 5']);
    // A new window opens a new single give.
    await g.grantDrop(6, async () => { await c.call('give', [6]); });
    expect(sent).toEqual(['give 5', 'give 6']);
  });

  it('an unclassified verb is refused in both phases', async () => {
    const { inner } = spy();
    const g = new StrictGate();
    const c = g.wrap(inner);
    await expect(c.call('tp', [1])).rejects.toMatchObject({ reason: 'skip:tp' });
    g.beginPlay();
    await expect(c.call('tp', [1])).rejects.toMatchObject({ reason: 'skip:tp' });
  });
});

// ---------------------------------------------------------------------------------------------------------------------------------- the executor

class World {
  now = 0;
  sent: string[] = [];
  done = new Set<string>();
  required: string[] = [];
  inv = new Map<string, number>();
  ground = new Map<string, { kind: 'live' | 'generator' | 'linked' | 'plain'; live: boolean }>();
  /** Called on every `locate item`: lets a test put the item on the ground at a given time. */
  onLocate: (wcid: string, w: World) => void = () => undefined;

  call = async (verb: string, args: readonly (string | number)[] = []): Promise<ShardResult> => {
    this.sent.push([verb, ...args].join(' '));
    const a = args.map(String);
    switch (verb) {
      case 'ping': return res('ping', 'OK', null, { v: '1', guides: '5', guidesSha: SHA });
      case 'reset': this.done.clear(); return res('reset', 'OK');
      case 'track': case 'goto': return res(verb, 'OK');
      case 'navto': return res('navto', 'OK', null, { cell: '1', steps: '3' });
      case 'locate': {
        this.onLocate(a[1], this);
        const g = this.ground.get(a[1]);
        return g ? res('locate-item', 'OK', null, { kind: g.live ? 'live' : g.kind, n: '1' }) : res('locate-item', 'ERR', 'noplacement');
      }
      case 'give': this.inv.set(a[0], (this.inv.get(a[0]) ?? 0) + 1); return res('give', 'OK');
      case 'regen': return res('regen-item', 'OK');
      case 'snapshot': return res('snapshot-stamps', 'OK', null, { stamps: '' });
      case 'stamp': return res('stamp', 'OK');
      case 'assert':
        if (a[0] === 'step') return res('assert-step', this.done.has(a[2]) === (a[3] === 'done') ? 'PASS' : 'FAIL');
        if (a[0] === 'guide') return res('assert-guide', this.required.every((s) => this.done.has(s)) ? 'PASS' : 'FAIL');
        if (a[0] === 'item') return res('assert-item', (this.inv.get(a[1]) ?? 0) >= Number(a[2].replace('>=', '')) ? 'PASS' : 'FAIL');
        return res('assert', 'ERR', 'badargs');
      default: return res('-', 'ERR', 'badargs');
    }
  };
  until = async (verb: string, args: readonly (string | number)[], o: { timeoutMs?: number } = {}): Promise<ShardResult> => {
    const start = this.now;
    for (;;) {
      const r = await this.call(verb, args);
      if (r.status === 'PASS' || this.now - start >= (o.timeoutMs ?? 20_000)) return r;
      this.now += 1500;
    }
  };
  recentChat = (): string[] => [];
}

const SHA = '0123456789abcdef';

class Agent {
  calls: string[] = [];
  walkOk = true;
  travelOk = true;
  pickOk = true;
  onUse: () => void = () => undefined;
  onPickUp: (item: string) => void = () => undefined;
  walkTo = async (t: string) => { this.calls.push(`walk ${t}`); return { ok: this.walkOk, text: this.walkOk ? 'arrived' : 'no path' }; };
  use = async (t: string) => { this.calls.push(`use ${t}`); this.onUse(); return { ok: true, text: 'done' }; };
  give = async () => ({ ok: true, text: 'done' });
  attack = async () => ({ ok: true, text: 'done' });
  waitChat = async () => ({ ok: true, text: '' });
  travel = async () => {
    this.calls.push('travel');
    return this.travelOk ? { ok: true, text: 'arrived', reason: null, elapsedMs: 1000 } : { ok: false, text: 'travel failed (stuck)', reason: 'stuck', elapsedMs: 1000 };
  };
  pickUp = async (item: string) => { this.calls.push(`pickUp ${item}`); if (this.pickOk) this.onPickUp(item); return { ok: this.pickOk, text: this.pickOk ? 'in your pack' : 'refused' }; };
  autoplay = async () => ({ ok: true });
  loot = async () => ({ ok: true });
  scene = async () => null;
  equip = async () => ({ ok: true, text: 'wielded' });
  characterSheet = async () => '';
}

function rig(): { w: World; agent: Agent; ports: ExecPorts } {
  const w = new World();
  const agent = new Agent();
  const ports: ExecPorts = { control: w, agent, log: () => undefined, now: () => w.now, sleep: async (ms) => { w.now += ms; }, dumpFailure: async () => null };
  return { w, agent, ports };
}

const shard = (verb: string): Action => ({ kind: 'shard', verb });
const stepOf = (id: string, actions: Action[], o: Partial<PlannedStep> = {}): PlannedStep => ({
  id, idx: 0, mode: 'real', optional: false, actions,
  pre: { kind: 'step', guideId: 'G', stepId: id, state: 'notdone' }, post: { kind: 'step', guideId: 'G', stepId: id, state: 'done' }, ...o,
});
const SETUP: Action[] = [shard('reset quests G'), shard('reset inv'), shard('track G'), shard('goto step G s0')];
const planOf = (steps: PlannedStep[], setup: Action[] = SETUP): Plan => ({
  guideId: 'G', tier: 'A', mode: 'full', notes: [], setup, steps: steps.map((s, i) => ({ ...s, idx: i })), final: { kind: 'guide', guideId: 'G', state: 'complete' },
});
const useNpc: Action = { kind: 'agent', op: 'walkUse', target: { wcid: 11, name: 'Edda' } };
const travelTo = (fallback: string): Action[] => [shard('navto npc 11'), { kind: 'agent', op: 'travel', timeoutMs: 60_000, fallback: shard(fallback) }];
/** What the shard saw after the setup's last verb (`goto step G s0` is the setup's ONE goto). */
const afterSetup = (w: World): string[] => w.sent.slice(w.sent.indexOf('goto step G s0') + 1);
const SKIP_AFTER_SETUP = /^(goto|give|spawn|stamp|kill|regen|reset|track) /;

describe('strict executor', () => {
  it('a plan that travels and acts for real passes, and no skip verb is sent after setup', async () => {
    const { w, agent, ports } = rig();
    w.required = ['s0'];
    agent.onUse = () => { w.done.add('s0'); };
    const rec = await runPlan(planOf([stepOf('s0', [...travelTo('goto npc 11'), useNpc])]), ports, { strict: true, retries: 0 });
    expect(rec).toMatchObject({ result: 'pass', classification: null, failure: null });
    expect(afterSetup(w).filter((l) => SKIP_AFTER_SETUP.test(l))).toEqual([]);
    expect(afterSetup(w)).toContain('navto npc 11');
  });

  it('a skip verb in a step fails the guide as strict with skip:<verb>, is never sent, and is not retried', async () => {
    const { w, agent, ports } = rig();
    w.required = ['s0'];
    agent.onUse = () => { w.done.add('s0'); };
    const rec = await runPlan(planOf([stepOf('s0', [shard('give 55'), useNpc])]), ports, { strict: true, retries: 1 });
    expect(rec).toMatchObject({ result: 'fail', classification: 'strict', attempt: 1, flaky: false });
    expect(rec.failure?.step).toBe('s0');
    expect(rec.failure?.reason).toMatch(/^skip:give: /);
    expect(w.inv.size).toBe(0);
    expect(w.sent.filter((l) => l.startsWith('give '))).toEqual([]);
    expect(agent.calls).toEqual([]);
  });

  it.each(['goto npc 11', 'spawn 7', 'kill 7', 'stamp set Foo 1', 'stamp erase Foo', 'regen item 7', 'reset inv', 'track G'])('"%s" after setup is refused with its token and never sent', async (verb) => {
    const { w, ports } = rig();
    const rec = await runPlan(planOf([stepOf('s0', [shard(verb)])]), ports, { strict: true, retries: 0 });
    expect(rec).toMatchObject({ result: 'fail', classification: 'strict' });
    expect(rec.failure?.reason.startsWith(`skip:${verb.split(' ')[0]}: `)).toBe(true);
    expect(afterSetup(w).filter((l) => SKIP_AFTER_SETUP.test(l))).toEqual([]);
  });

  it('the same plan in a plain run still sends the verb (strict is opt-in)', async () => {
    const { w, ports } = rig();
    w.required = ['s0'];
    w.call = ((orig) => async (verb: string, args: readonly (string | number)[] = []) => { if (verb === 'give') w.done.add('s0'); return orig(verb, args); })(w.call);
    const rec = await runPlan(planOf([stepOf('s0', [shard('give 55')])]), ports, { retries: 0 });
    expect(rec.result).toBe('pass');
    expect(w.sent).toContain('give 55');
  });

  it('a second goto in setup fails as strict skip:goto', async () => {
    const { ports } = rig();
    const rec = await runPlan(planOf([stepOf('s0', [useNpc])], [...SETUP, shard('goto npc 11')]), ports, { strict: true, retries: 0 });
    expect(rec).toMatchObject({ result: 'fail', classification: 'strict' });
    expect(rec.failure?.step).toBe('setup');
    expect(rec.failure?.reason).toMatch(/^skip:goto: /);
  });

  it('a kit give spliced into the setup (setupOverride) runs before the phase flips and is allowed', async () => {
    const { w, agent, ports } = rig();
    w.required = ['s0'];
    agent.onUse = () => { w.done.add('s0'); };
    const rec = await runPlan(planOf([stepOf('s0', [useNpc])]), ports, { strict: true, retries: 0, setupOverride: [...SETUP.slice(0, 3), shard('give 4242'), SETUP[3]] });
    expect(rec.result).toBe('pass');
    expect(w.sent).toContain('give 4242');
  });

  it('a gate stamp erase added to setup is allowed (setup verb)', async () => {
    const { w, agent, ports } = rig();
    w.required = ['s0'];
    agent.onUse = () => { w.done.add('s0'); };
    const rec = await runPlan(planOf([stepOf('s0', [useNpc])]), ports, { strict: true, retries: 0, gateStamps: () => ['GateStamp'] });
    expect(rec.result).toBe('pass');
    expect(w.sent).toContain('stamp erase GateStamp');
  });

  it('a failed travel fails as strict fallback:<why> and its goto fallback is never sent (a plain run sends it and goes wired)', async () => {
    const strict = rig();
    strict.agent.travelOk = false;
    const rec = await runPlan(planOf([stepOf('s0', [...travelTo('goto npc 11'), useNpc])]), strict.ports, { strict: true, retries: 0 });
    expect(rec).toMatchObject({ result: 'fail', classification: 'strict' });
    expect(rec.failure?.reason).toMatch(/^fallback:stuck: /);
    expect(strict.w.sent).not.toContain('goto npc 11');
    expect(strict.agent.calls).toEqual(['travel']);
    expect(rec.steps[0].travel).toEqual([expect.objectContaining({ outcome: 'failed', reason: 'stuck', fallbackUsed: false })]);

    const plain = rig();
    plain.agent.travelOk = false;
    plain.w.required = ['s0'];
    plain.agent.onUse = () => { plain.w.done.add('s0'); };
    const p = await runPlan(planOf([stepOf('s0', [...travelTo('goto npc 11'), useNpc])]), plain.ports, { retries: 0 });
    expect(p.result).toBe('wired');
    expect(plain.w.sent).toContain('goto npc 11');
  });

  it('a refused navto fails as strict fallback:<navto reason> without the goto', async () => {
    const { w, ports } = rig();
    w.call = ((orig) => async (verb: string, args: readonly (string | number)[] = []) => (verb === 'navto' ? res('navto', 'ERR', 'noroute') : orig(verb, args)))(w.call);
    const rec = await runPlan(planOf([stepOf('s0', [...travelTo('goto npc 11'), useNpc])]), ports, { strict: true, retries: 0 });
    expect(rec).toMatchObject({ result: 'fail', classification: 'strict' });
    expect(rec.failure?.reason).toMatch(/^fallback:noroute: /);
    expect(w.sent).not.toContain('goto npc 11');
  });

  it('a navto refused with a guide-data reason (noplacement) fails as guide-data with the server reason, and no fallback runs (strict only)', async () => {
    const refuse = (w: World): void => { w.call = ((orig) => async (verb: string, args: readonly (string | number)[] = []) => (verb === 'navto' ? res('navto', 'ERR', 'noplacement') : orig(verb, args)))(w.call); };
    const strict = rig();
    refuse(strict.w);
    const rec = await runPlan(planOf([stepOf('s0', [...travelTo('goto npc 11'), useNpc])]), strict.ports, { strict: true, retries: 0 });
    expect(rec).toMatchObject({ result: 'fail', classification: 'guide-data' });
    expect(rec.failure?.step).toBe('s0');
    expect(rec.failure?.reason).toContain('noplacement');
    expect(rec.failure?.reason).not.toMatch(/^fallback:/);
    expect(strict.w.sent).not.toContain('goto npc 11');
    expect(strict.agent.calls).toEqual([]);
    expect(rec.fallbackSteps ?? []).toEqual([]);

    // A plain run keeps its fallback: the teleport can still work where the route cannot.
    const plain = rig();
    refuse(plain.w);
    plain.w.required = ['s0'];
    plain.agent.onUse = () => { plain.w.done.add('s0'); };
    const p = await runPlan(planOf([stepOf('s0', [...travelTo('goto npc 11'), useNpc])]), plain.ports, { retries: 0 });
    expect(p.result).toBe('wired');
    expect(plain.w.sent).toContain('goto npc 11');
  });

  it('a stuck walk fails as strict fallback:stuckwalk instead of re-teleporting', async () => {
    const { w, agent, ports } = rig();
    agent.walkOk = false;
    const rec = await runPlan(planOf([stepOf('s0', [useNpc])]), ports, { strict: true, retries: 0, walkTries: 2 });
    expect(rec).toMatchObject({ result: 'fail', classification: 'strict' });
    expect(rec.failure?.reason).toMatch(/^fallback:stuckwalk: /);
    expect(afterSetup(w).filter((l) => SKIP_AFTER_SETUP.test(l))).toEqual([]);
    expect(agent.calls.filter((c) => c.startsWith('walk'))).toHaveLength(2);
  });
});

describe('strict budget, retries and extra setup', () => {
  const pickStep = (id: string): PlannedStep => stepOf(id, [{ kind: 'agent', op: 'pickUp', target: { wcid: 12709, name: 'Academy Token' }, fallback: shard('give 12709') }]);

  it('the strict guide budget adds STRICT_LOCATE_MS per pickUp action; a plain budget is unchanged', () => {
    const plan = planOf([pickStep('s0'), pickStep('s1')]);
    const plain = defaultGuideTimeoutMs(plan);
    expect(defaultGuideTimeoutMs(plan, false)).toBe(plain);
    expect(defaultGuideTimeoutMs(plan, true) - plain).toBe(2 * STRICT_LOCATE_MS);
    expect(defaultGuideTimeoutMs(planOf([stepOf('s0', [useNpc])]), true)).toBe(defaultGuideTimeoutMs(planOf([stepOf('s0', [useNpc])])));
  });

  it('25 pickups that each wait ~100 s need the strict budget: the base budget is shorter than the summed waits, and the run passes only with it', async () => {
    const n = 25;
    const steps = Array.from({ length: n }, (_, i): PlannedStep => stepOf(`p${i}`, [{ kind: 'agent', op: 'pickUp', target: { wcid: 5000 + i, name: `Token ${i}` }, fallback: shard(`give ${5000 + i}`) }]));
    const plan = planOf(steps);
    const waitMs = n * 100_000;
    expect(defaultGuideTimeoutMs(plan, false)).toBeLessThan(waitMs);
    expect(defaultGuideTimeoutMs(plan, true)).toBeGreaterThan(waitMs + 60_000);
    const { w, agent, ports } = rig();
    w.required = steps.map((s) => s.id);
    const firstSeen = new Map<string, number>();
    for (let i = 0; i < n; i++) w.ground.set(String(5000 + i), { kind: 'generator', live: false });
    w.onLocate = (wcid, world) => { const t0 = firstSeen.get(wcid) ?? world.now; firstSeen.set(wcid, t0); if (world.now - t0 >= 100_000) world.ground.get(wcid)!.live = true; };
    agent.onPickUp = (item) => { w.done.add(`p${item.split(' ')[1]}`); };
    const rec = await runPlan(plan, ports, { strict: true, retries: 0 });
    expect(rec).toMatchObject({ result: 'pass', failure: null });
    expect(w.now).toBeGreaterThan(defaultGuideTimeoutMs(plan, false) + 1);
  });

  it('a pickup that never appears ends as strict notpresent, not as a guide timeout, with the default budget', async () => {
    const { w, ports } = rig();
    w.ground.set('12709', { kind: 'generator', live: false });
    const rec = await runPlan(planOf([pickStep('s0')]), ports, { strict: true, retries: 0 });
    expect(rec.classification).toBe('strict');
    expect(rec.failure?.reason).toMatch(/^notpresent: /);
  });

  it('withExtraSetup splices before the first goto into a copy and leaves the setup alone', () => {
    const before = [...SETUP];
    const out = withExtraSetup(SETUP, [shard('give 4242')]);
    expect(out.map((a) => (a.kind === 'shard' ? a.verb : a.kind))).toEqual(['reset quests G', 'reset inv', 'track G', 'give 4242', 'goto step G s0']);
    expect(SETUP).toEqual(before);
    expect(withExtraSetup([shard('reset inv')], [shard('give 1')]).map((a) => (a.kind === 'shard' ? a.verb : ''))).toEqual(['reset inv', 'give 1']);
    expect(withExtraSetup(SETUP, [])).toEqual(SETUP);
  });

  it('extraSetup runs in the setup phase of EVERY attempt: a retry after a strict fallback failure still sends the kit give, and gets a fresh gate (its one goto is allowed again)', async () => {
    const { w, agent, ports } = rig();
    w.required = ['s0'];
    agent.onUse = () => { w.done.add('s0'); };
    let travels = 0;
    agent.travel = async () => { agent.calls.push('travel'); travels++; return travels === 1 ? { ok: false, text: 'travel failed (stuck)', reason: 'stuck', elapsedMs: 1 } : { ok: true, text: 'arrived', reason: null, elapsedMs: 1 }; };
    const rec = await runPlan(planOf([stepOf('s0', [...travelTo('goto npc 11'), useNpc])]), ports, { strict: true, retries: 1, extraSetup: [shard('give 4242')] });
    expect(rec).toMatchObject({ result: 'pass', attempt: 2, flaky: true });
    expect(rec.firstFailure?.reason).toMatch(/^fallback:stuck: /);
    expect(w.sent.filter((l) => l === 'give 4242')).toHaveLength(2);
    expect(w.sent.filter((l) => l === 'goto step G s0')).toHaveLength(2);
    expect(w.sent).not.toContain('goto npc 11');
    expect(afterSetup(w).filter((l) => SKIP_AFTER_SETUP.test(l) && l !== 'goto step G s0' && l !== 'reset quests G' && l !== 'reset inv' && l !== 'track G' && l !== 'give 4242')).toEqual([]);
  });

  it('extraSetup kit gives are recorded as setup items (named from the names the server gave), once per wcid', async () => {
    const { w, agent, ports } = rig();
    w.required = ['s0'];
    agent.onUse = () => { w.done.add('s0'); };
    const names = new Map([['4242', 'Iron Sword']]);
    const plan = { ...planOf([stepOf('s0', [useNpc])]), setupItems: [{ wcid: 7, name: 'Start Item', step: 'a' }] };
    const rec = await runPlan(plan, ports, { strict: true, retries: 0, names, extraSetup: [shard('give 4242'), shard('give 7'), shard('give 99 2')] });
    expect(rec.setupItems).toEqual([{ wcid: 7, name: 'Start Item', step: 'a' }, { wcid: 4242, name: 'Iron Sword', step: 'kit' }, { wcid: 99, name: null, step: 'kit' }]);
  });

  it('a plan whose setup gave items carries them on the record, and the STRICT summary shows them (absent field: nothing)', async () => {
    const { w, agent, ports } = rig();
    w.required = ['s0'];
    agent.onUse = () => { w.done.add('s0'); };
    const plan = { ...planOf([stepOf('s0', [useNpc])]), setupItems: [{ wcid: 4242, name: 'Iron Sword', step: 'kit' }] };
    const rec = await runPlan(plan, ports, { strict: true, retries: 0 });
    expect(rec.setupItems).toEqual([{ wcid: 4242, name: 'Iron Sword', step: 'kit' }]);
    const text = renderSummary(buildReport({ runId: 'r', label: 'l', startedAt: 't', guidesSha: SHA, playbookSha: SHA, clientSha: 'c', character: 'Ch', strict: true }, [rec], null, [])).join('\n');
    expect(text).toContain('items given in setup, not earned in play: G: Iron Sword (4242, for kit)');
    expect(text).toContain('(setup gave 1 item)');
    const bare = await runPlan(planOf([stepOf('s0', [useNpc])]), rig().ports, { strict: true, retries: 0 });
    expect('setupItems' in bare).toBe(false);
  });
});

describe('fight actions (step 6: tests/verify-playtest-fight.ts runs them)', () => {
  it.each([
    ['fight', { kind: 'fight', creature: 12698, count: 1 }],
    ['fightLoot', { kind: 'fightLoot', creature: 12698, item: 12709, cap: 3 }],
  ] as const)('%s with no creature name anywhere fails as guide-data, before Auto Fight starts', async (_n, action) => {
    const { agent, ports } = rig();
    const rec = await runPlan(planOf([stepOf('s0', [action as Action])]), ports, { strict: true, retries: 0 });
    expect(rec.result).toBe('fail');
    expect(rec.classification).toBe('guide-data');
    expect(rec.failure?.reason).toMatch(/no name for the creature 12698/);
    expect(agent.calls).toEqual([]);
  });
});

describe('strict pickups', () => {
  const pick = (): Action => ({ kind: 'agent', op: 'pickUp', target: { wcid: 12709, name: 'Academy Token' }, fallback: shard('give 12709') });

  it('an item that is not on the ground is polled with locate item for 120 s, never respawned, and fails as notpresent', async () => {
    const { w, agent, ports } = rig();
    w.ground.set('12709', { kind: 'generator', live: false });
    const rec = await runPlan(planOf([stepOf('s0', [pick()])]), ports, { strict: true, retries: 0 });
    expect(rec).toMatchObject({ result: 'fail', classification: 'strict' });
    expect(rec.failure?.reason).toMatch(/^notpresent: /);
    expect(w.sent.filter((l) => l.startsWith('regen'))).toEqual([]);
    expect(afterSetup(w).filter((l) => SKIP_AFTER_SETUP.test(l))).toEqual([]);
    const locates = w.sent.filter((l) => l === 'locate item 12709').length;
    expect(locates).toBeGreaterThanOrEqual(2);
    expect(w.now).toBeGreaterThanOrEqual(STRICT_LOCATE_MS);
    expect(w.now).toBeLessThan(STRICT_LOCATE_MS + 10_000); // the poll ends with the window, it does not run on
    expect(locates).toBeLessThanOrEqual(STRICT_LOCATE_MS / 3000 + 2);
    expect(agent.calls).toEqual([]);
    expect(rec.steps[0].pickups).toEqual([expect.objectContaining({ outcome: 'fallback', reason: 'notpresent', fallbackUsed: false, regen: false })]);
  });

  it('an item that appears while polling is picked up for real (pass, no regen, no fallback give)', async () => {
    const { w, agent, ports } = rig();
    w.required = ['s0'];
    w.ground.set('12709', { kind: 'generator', live: false });
    w.onLocate = (wcid, world) => { if (world.now >= 9000) world.ground.get(wcid)!.live = true; };
    agent.onPickUp = () => { w.done.add('s0'); };
    const rec = await runPlan(planOf([stepOf('s0', [pick()])]), ports, { strict: true, retries: 0 });
    expect(rec).toMatchObject({ result: 'pass', failure: null });
    expect(agent.calls).toEqual(['pickUp Academy Token']);
    expect(w.sent.filter((l) => l.startsWith('regen') || l.startsWith('give'))).toEqual([]);
    expect(rec.steps[0].pickups).toEqual([expect.objectContaining({ outcome: 'real', regen: false })]);
  });

  it('a pickup the agent refuses fails as strict fallback:pickup and its give fallback is not sent', async () => {
    const { w, agent, ports } = rig();
    w.ground.set('12709', { kind: 'live', live: true });
    agent.pickOk = false;
    const rec = await runPlan(planOf([stepOf('s0', [pick()])]), ports, { strict: true, retries: 0 });
    expect(rec).toMatchObject({ result: 'fail', classification: 'strict' });
    expect(rec.failure?.reason).toMatch(/^fallback:pickup: /);
    expect(w.sent.filter((l) => l.startsWith('give'))).toEqual([]);
    expect(rec.steps[0].pickups).toEqual([expect.objectContaining({ outcome: 'fallback', reason: 'pickup', fallbackUsed: false })]);
  });

  it('the same missing item in a plain run still respawns it with regen (strict is opt-in)', async () => {
    const { w, agent, ports } = rig();
    w.required = ['s0'];
    w.ground.set('12709', { kind: 'generator', live: false });
    w.call = ((orig) => async (verb: string, args: readonly (string | number)[] = []) => { if (verb === 'regen') w.ground.get('12709')!.live = true; return orig(verb, args); })(w.call);
    agent.onPickUp = () => { w.done.add('s0'); };
    const rec = await runPlan(planOf([stepOf('s0', [pick()])]), ports, { retries: 0 });
    expect(rec.result).toBe('pass');
    expect(w.sent).toContain('regen item 12709');
  });
});

// ---------------------------------------------------------------------------------------------------------------------- report and run-guides

describe('report and CLI', () => {
  const rec = (classification: GuideRecord['classification']): GuideRecord => ({
    id: 'G', tier: 'A', mode: 'full', attempt: 1, result: classification === null ? 'pass' : 'fail', flaky: false, classification, ms: 1, steps: [],
    failure: classification === null ? null : { step: 's0', reason: 'skip:give: x', dumpDir: null },
  });
  const header = { runId: 'r', label: 'l', startedAt: 't', guidesSha: SHA, playbookSha: SHA, clientSha: 'c', character: 'Ch' };

  it('Classification has strict: it is counted and listed in the summary', () => {
    const t = computeTotals([rec('strict'), rec(null)]);
    expect(t.byClassification.strict).toBe(1);
    expect(renderSummary(buildReport(header, [rec('strict')], null, [])).join('\n')).toContain('strict 1');
  });

  it('a strict run is labelled in the report and the summary; a plain run is unchanged', () => {
    const strict = buildReport({ ...header, strict: true }, [rec(null)], null, []);
    expect(strict.strict).toBe(true);
    expect(renderSummary(strict).join('\n')).toContain('STRICT RUN');
    const plain = buildReport(header, [rec(null)], null, []);
    expect('strict' in plain).toBe(false);
    expect(renderSummary(plain).join('\n')).not.toContain('STRICT');
  });

  it('planOptions passes strict through (and no weaponWcid), a plain run does not', () => {
    const a = parseArgs(['--playbook', 'p.json', '--guide', 'G', '--strict'], {});
    expect(planOptions(a)).toEqual({ includeOptional: true, travel: true, pickups: true, strict: true, reloadLb: true });
    expect(planOptions(parseArgs(['--playbook', 'p.json', '--guide', 'G'], {}))).toEqual({ includeOptional: false });
  });

  it('--strict turns the dialog policy on (with no --dialog-rules) and makes a failed setPolicy a setup failure; a plain run keeps the warning', () => {
    const base = ['--playbook', 'p.json', '--guide', 'G'];
    const strict = parseArgs([...base, '--strict'], {});
    const plain = parseArgs(base, {});
    expect(wantsDialogPolicy(strict)).toBe(true);
    expect(wantsDialogPolicy(plain)).toBe(false);
    expect(dialogPolicyFailureIsSetup(strict)).toBe(true);
    expect(dialogPolicyFailureIsSetup(plain)).toBe(false);
    expect(wantsDialogPolicy({ dialogRules: 'r.json', strict: false })).toBe(true);
    expect(wantsDialogPolicy({ dialogRules: null, strict: false })).toBe(false);
  });

  it('--resume must match --strict: a strict report cannot be resumed plain, nor a plain one strict', () => {
    expect(resumeMatchesStrict({ strict: true }, { strict: true })).toBe(true);
    expect(resumeMatchesStrict({}, { strict: false })).toBe(true);
    expect(resumeMatchesStrict({}, { strict: true })).toBe(false);
    expect(resumeMatchesStrict({ strict: true }, { strict: false })).toBe(false);
  });

  it('--strict implies --travel --pickups --optional and cannot be combined with --chain', () => {
    const base = ['--playbook', 'p.json', '--guide', 'G'];
    expect(parseArgs([...base, '--strict'], {})).toMatchObject({ strict: true, travel: true, pickups: true, optional: true });
    expect(parseArgs(base, {})).toMatchObject({ strict: false, travel: false, pickups: false, optional: false });
    expect(() => parseArgs(['--playbook', 'p.json', '--chain', 'c.json', '--strict'], {})).toThrow(UsageError);
  });
});

describe('the run setup reaches the executor (run-setup.json -> extraSetup -> what the shard is sent)', () => {
  const GEM = '49563';
  const cfgActions = (): Action[] => runSetupActions(loadRunSetup());

  it('an attempt whose pack holds no gem is sent `give 49563`, after the guide own reset inv and before its goto', async () => {
    const { w, agent, ports } = rig();
    w.required = ['s0'];
    agent.onUse = () => { w.done.add('s0'); };
    const rec = await runPlan(planOf([stepOf('s0', [useNpc])]), ports, { strict: true, retries: 0, extraSetup: cfgActions() });
    expect(rec.result).toBe('pass');
    expect(w.sent).toContain(`assert item ${GEM} >=1`);
    expect(w.sent.filter((l) => l === `give ${GEM}`)).toHaveLength(1);
    expect(w.sent.indexOf(`give ${GEM}`)).toBeGreaterThan(w.sent.indexOf('reset inv'));
    expect(w.sent.indexOf(`give ${GEM}`)).toBeLessThan(w.sent.indexOf('goto step G s0'));
  });

  it('an attempt whose pack already holds the gem gives no second one', async () => {
    const { w, agent, ports } = rig();
    w.required = ['s0'];
    w.inv.set(GEM, 1);
    agent.onUse = () => { w.done.add('s0'); };
    const rec = await runPlan(planOf([stepOf('s0', [useNpc])]), ports, { strict: true, retries: 0, extraSetup: cfgActions() });
    expect(rec.result).toBe('pass');
    expect(w.sent).toContain(`assert item ${GEM} >=1`);
    expect(w.sent).not.toContain(`give ${GEM}`);
  });

  it('a config with no items adds nothing to the setup', async () => {
    const { w, agent, ports } = rig();
    w.required = ['s0'];
    agent.onUse = () => { w.done.add('s0'); };
    await runPlan(planOf([stepOf('s0', [useNpc])]), ports, { strict: true, retries: 0, extraSetup: runSetupActions({ items: [], clearFlags: [] }) });
    expect(w.sent.filter((l) => l.startsWith('give ') || l.startsWith(`assert item ${GEM}`))).toEqual([]);
  });

  it('every attempt\'s setup gives the gem after its own reset inv: a failed first attempt and its retry send two resets and two gives, each give after its reset', async () => {
    const { w, agent, ports } = rig();
    // The fake world's `reset` does not empty the pack; the real one does (`reset inv`), which is what makes a per-attempt give necessary.
    const control = { call: async (v: string, a: readonly (string | number)[] = []) => { if (v === 'reset' && a[0] === 'inv') w.inv.clear(); return w.call(v, a); }, until: w.until, recentChat: w.recentChat };
    w.required = ['s0'];
    agent.onUse = () => { w.done.add('s0'); };
    let travels = 0;
    agent.travel = async () => { agent.calls.push('travel'); travels++; return travels === 1 ? { ok: false, text: 'travel failed (stuck)', reason: 'stuck', elapsedMs: 1 } : { ok: true, text: 'arrived', reason: null, elapsedMs: 1 }; };
    const rec = await runPlan(planOf([stepOf('s0', [...travelTo('goto npc 11'), useNpc])]), { ...ports, control }, { strict: true, retries: 1, extraSetup: cfgActions() });
    expect(rec).toMatchObject({ result: 'pass', attempt: 2, flaky: true });
    const resets = w.sent.flatMap((l, i) => (l === 'reset inv' ? [i] : []));
    const gives = w.sent.flatMap((l, i) => (l === `give ${GEM}` ? [i] : []));
    expect(resets).toHaveLength(2);
    expect(gives).toHaveLength(2);
    expect(gives[0]).toBeGreaterThan(resets[0]);
    expect(gives[0]).toBeLessThan(resets[1]);
    expect(gives[1]).toBeGreaterThan(resets[1]);
  });
});
