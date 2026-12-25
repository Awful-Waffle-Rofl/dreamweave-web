/**
 * "Talk to get it": an item an NPC hands over for being used (the playbook's `talk` mark on a `give` row). The planner walks to the NPC and uses it only where
 * nothing else plans; the runner checks the pack, answers Yes to the marked question only, and never gives the item itself.
 */
import { describe, expect, it } from 'vitest';
import { type Condition, type Guide, type GuideStep, type ItemSource, type Playbook, type Recipe } from '../tools/playtest/playbook.ts';
import { describeAction, planGuide, type Action, type Plan } from '../tools/playtest/planner.ts';
import { DialogPolicy } from '../packages/renderer/src/dreamweave/dialogPolicy.js';
import { gateStampReader } from '../tools/playtest/run-data.ts';
import { questionRegex, runPlan, TALK_ATTEMPTS, TALK_CONFIRM_MS, type ExecOptions, type ExecPorts } from '../tools/playtest/executor.ts';
import type { ReplyStatus, ShardResult } from '../tools/playtest/shard-control.ts';

const A = 101, B = 102, C = 103, D = 104, P = 201, R = 203, KEY = 777, NPC = 900, MOB = 901, OTHER = 902;
const NAMES: Record<number, string> = { [A]: 'Ash', [B]: 'Bone', [C]: 'Clay', [D]: 'Dust', [P]: 'Pole', [R]: 'Rod', [KEY]: 'Key', [NPC]: 'Smith', [MOB]: 'Rat', [OTHER]: 'Tanner' };
const talkRow = (extra: Record<string, unknown> = {}, npc = NPC): ItemSource => ({ kind: 'give', source: npc, talk: true, ...extra });
const plainRow: ItemSource = { kind: 'give', source: NPC };
const drop: ItemSource = { kind: 'create', source: MOB, destination: 8, chance: 1 };
const ground: ItemSource = { kind: 'placed', landblock: '0x0001' };
type SpawnRow = NonNullable<Playbook['spawns']>[string][number];
const spawn = (eventOnly = false): SpawnRow[] => [{ cell: '0x00010100', x: 1, y: 2, z: 3, realm: 0, via: 'direct', ...(eventOnly ? { eventOnly: true } : {}) } as unknown as SpawnRow];
const step = (id: string, done: Condition, extra: Partial<GuideStep> = {}): GuideStep => ({ id, text: id, done, ...extra });
const has = (w: number): Condition => ({ hasItem: w });
const make = (used: number, on: number): Recipe => ({ pairs: [[used, on]], toolUse: 1, targetUse: 1, makes: 1 });

interface Fixture { items?: Playbook['items']; recipes?: Playbook['recipes']; partSources?: Playbook['partSources']; steps?: GuideStep[]; spawns?: Playbook['spawns']; writers?: Playbook['writers'] }
function pbOf(o: Fixture = {}): Playbook {
  const guide: Guide = { id: 'G', title: 'G', tier: 'A', requires: [], landblockSets: {}, steps: o.steps ?? [step('s0', has(P))], complete: { allSteps: true } };
  const weenies: Playbook['weenies'] = Object.fromEntries(Object.entries(NAMES).map(([w, name]) => [w, { type: Number(w) >= 900 ? 10 : 1, name }]));
  return {
    schema: 2, guidesSha: '0123456789abcdef', guides: { G: guide }, dropped: [], writers: o.writers ?? {}, carriers: {}, weenies, containers: {},
    spawns: o.spawns ?? { [NPC]: spawn(), [OTHER]: spawn() }, items: o.items ?? { [P]: [talkRow()] },
    ...(o.recipes !== undefined ? { recipes: o.recipes, partSources: o.partSources ?? {} } : {}),
  };
}
const plan = (o: Fixture = {}): Plan => planGuide(pbOf(o), 'G', { strict: true });
const lines = (p: Plan): string[] => p.steps.flatMap((s) => s.actions.map(describeAction));
const talks = (p: Plan): string[] => lines(p).filter((l) => / for item \d+/.test(l));
const why = (p: Plan): string => p.notes.join(' | ');

describe('planner: talk to get it', () => {
  it('counts another item of the same talk only when its Yes rule gets it', () => {
    const second = (first: Record<string, unknown>, other: Record<string, unknown>): string | undefined =>
      plan({ items: { [P]: [talkRow(first)], [R]: [talkRow(other)] }, steps: [step('a', has(P)), step('b', has(R))] }).steps[1].mode;
    const yes = (question: string) => ({ confirm: true, question });
    expect(second(yes('One?'), yes('One?'))).toBe('real');
    expect(second({}, {})).toBe('real');
    expect(second(yes('One?'), {})).toBe('real');
    expect(second({}, yes('Two?'))).toBe('gap');
    expect(second(yes('One?'), yes('Two?'))).toBe('gap');
  });

  it('walks to the NPC and uses it, and gives nothing from setup', () => {
    const p = plan();
    expect(p.mode).toBe('full');
    expect(talks(p)).toEqual(['agent walkUse 900 "Smith" for item 201']);
    expect(lines(p)).toContain('shard navto npc 900');
    expect([...lines(p), ...p.setup.map(describeAction)].filter((l) => l.startsWith('shard give'))).toEqual([]);
  });

  it('a playbook without the mark plans as before: a gap', () => {
    const p = plan({ items: { [P]: [plainRow] } });
    expect(p.steps[0].mode).toBe('gap');
    expect(talks(p)).toEqual([]);
  });

  it('a route that plans is kept: a full guide keeps its kill, and inside a partial guide the step keeps it too', () => {
    const full = plan({ items: { [P]: [talkRow(), drop] } });
    expect(talks(full)).toEqual([]);
    expect(lines(full)).toContain('fightLoot 901 for 201 (cap 3)');
    const partial = plan({ steps: [step('s0', has(P)), step('s1', has(R))], items: { [P]: [talkRow(), drop], [R]: [talkRow()] } });
    expect(partial.steps[0].actions.map(describeAction)).toContain('fightLoot 901 for 201 (cap 3)');
    expect(talks(partial)).toEqual(['agent walkUse 900 "Smith" for item 203']);
  });

  it('of two options, one that needs no talking wins, and combining wins over talking', () => {
    const either = plan({ steps: [step('s0', { anyOf: [has(P), has(C)] }), step('s1', has(R))], items: { [P]: [talkRow()], [C]: [drop], [R]: [talkRow()] } });
    expect(either.steps[0].actions.map(describeAction)).toContain('fightLoot 901 for 103 (cap 3)');
    const made = plan({ items: { [P]: [{ kind: 'recipe', recipe: 1 }, talkRow()] }, recipes: { 1: make(A, B) }, partSources: { [A]: [ground], [B]: [ground] } });
    expect(talks(made)).toEqual([]);
    expect(lines(made).some((l) => l.startsWith('agent useOn'))).toBe(true);
    const option = plan({ steps: [step('s0', { anyOf: [has(P), has(C)] })], items: { [P]: [talkRow()], [C]: [{ kind: 'recipe', recipe: 1 }] }, recipes: { 1: make(A, B) }, partSources: { [A]: [ground], [B]: [ground] } });
    expect(talks(option)).toEqual([]);
    expect(lines(option).some((l) => l.startsWith('agent useOn'))).toBe(true);
  });

  it('an NPC the data does not place, or places only during an event, is a gap that says so', () => {
    const none = plan({ spawns: {} });
    expect(none.steps[0].mode).toBe('gap');
    expect(why(none)).toMatch(/npc 900 hands it over for being used, but the data places that npc nowhere/);
    const event = plan({ spawns: { [NPC]: spawn(true) } });
    expect(event.steps[0].mode).toBe('gap');
    expect(why(event)).toMatch(/only while an event runs/);
  });

  it('an NPC that wants something first stays a gap that says what', () => {
    for (const [needs, text] of [['stamp=Gate', /wants the stamp Gate first/], ['item=101', /wants item 101 "Ash" handed over first/], ['test', /tests the level, a skill or a stat first/], ['random', /only on a random roll/], ['claim', /once per claim/]] as const) {
      const p = plan({ items: { [P]: [{ kind: 'give', source: NPC, needs }] } });
      expect(p.steps[0].mode).toBe('gap');
      expect(why(p)).toMatch(text);
    }
  });

  it('a marked question with no text is not planned', () => {
    expect(plan({ items: { [P]: [talkRow({ confirm: true })] } }).steps[0].mode).toBe('gap');
    expect(talks(plan({ items: { [P]: [talkRow({ confirm: true, question: 'Take it?' })] } }))).toEqual(['agent walkUse 900 "Smith" for item 201 (answer Yes)']);
  });

  it('gets a recipe part by talking', () => {
    const p = plan({ items: { [P]: [{ kind: 'recipe', recipe: 1 }] }, recipes: { 1: make(A, B) }, partSources: { [A]: [talkRow()], [B]: [ground] } });
    expect(p.mode).toBe('full');
    expect(talks(p)).toEqual(['agent walkUse 900 "Smith" for item 101']);
  });

  it('does not talk for an item already held, or again for one a recipe used up', () => {
    const held = plan({ steps: [step('s0', has(P)), step('s1', has(P))] });
    expect(talks(held)).toHaveLength(1);
    const used = plan({ steps: [step('s0', has(C)), step('s1', has(D))], items: { [C]: [{ kind: 'recipe', recipe: 1 }], [D]: [{ kind: 'recipe', recipe: 2 }] }, recipes: { 1: make(A, B), 2: { pairs: [[A, B]], toolUse: 1, targetUse: 0, makes: 1 } }, partSources: { [A]: [talkRow()], [B]: [ground] } });
    expect(talks(used)).toHaveLength(1);
    expect(used.steps[1].mode).toBe('gap');
  });

  it('talks once per NPC: an item handed in and asked for again is a gap that says so', () => {
    const p = plan({ steps: [step('s0', { handIn: P, npc: OTHER }), step('s1', { handIn: P, npc: OTHER })] });
    expect(talks(p)).toHaveLength(1);
    expect(p.steps[1].mode).toBe('gap');
    expect(why(p)).toMatch(/npc 900 already handed item 201 over earlier in the plan: the plan talks to an NPC once, and a second use is not known to give it again/);
  });

  it('takes the other items of the first talk as held, and asserts them', () => {
    const p = plan({ steps: [step('s0', { handIn: P, npc: OTHER }), step('s1', { handIn: R, npc: OTHER })], items: { [P]: [talkRow()], [R]: [talkRow()] } });
    expect(p.mode).toBe('full');
    expect(talks(p)).toEqual(['agent walkUse 900 "Smith" for item 201']);
    expect(lines(p)).toContain('shard assert item 203 >=1');
  });

  it('leaves no mark from a candidate route the plan turns down', () => {
    const p = plan({ steps: [step('s0', { allOf: [{ anyOf: [has(P), has(C)] }, has(P)] }), step('s1', has(R))], items: { [P]: [talkRow()], [C]: [drop], [R]: [talkRow()] } });
    expect(talks(p)).toEqual(['agent walkUse 900 "Smith" for item 201']);
    expect(p.steps[0].mode).not.toBe('gap');
  });

  it('works inside a wrapped guide', () => {
    const inner: Guide = { id: 'I', title: 'I', tier: 'A', requires: [], landblockSets: {}, steps: [step('get', has(P))], complete: { allSteps: true } };
    const outer = pbOf({ steps: [step('item', has(P), { guide: { id: 'I', through: 'get' } })] });
    const p = planGuide({ ...outer, guides: { ...outer.guides, I: inner } }, 'G', { strict: true });
    expect(talks(p)).toEqual(['agent walkUse 900 "Smith" for item 201']);
    expect(p.mode).toBe('full');
  });

  it('erases the stamps the talk writes, and not the rest of what its NPC writes', () => {
    const writers = { extra: [{ wcid: NPC, trigger: 'Give', itemWcid: D, itemName: null }] };
    const o: Fixture = { writers, items: { [P]: [talkRow({ stamps: ['TalkFlag'] })] } };
    const p = plan(o);
    expect(gateStampReader(pbOf(o), new Map([['G', p]]))('G')).toEqual(['talkflag']);
  });
});

const res = (verb: string, status: ReplyStatus, reason: string | null = null, kv: Record<string, string> = {}): ShardResult => ({ seq: '1', verb, status, reason, kv, lines: [] });
const TALK: Action = { kind: 'agent', op: 'walkUse', target: { wcid: NPC, name: 'Smith' }, talk: { item: P } };
const ASK: Action = { kind: 'agent', op: 'walkUse', target: { wcid: NPC, name: 'Smith' }, talk: { item: P, question: 'Do you want the pole, %n?' } };
const YES = { text: 'Do you want the pole, Bob?', button: 'Yes', why: 'rule' };
const BASE = [{ text: 'vitae', button: 'No' }];

/** `landsOn`: the use that delivers (0: none). `popups`: what the page answered after each use. */
function rig(o: { landsOn?: number; held?: boolean; popups?: Array<Array<{ text: string; button: string; why: string }>>; needsYes?: boolean; modal?: string; stale?: { text: string; button: string; why: string } } = {}) {
  let stale = o.stale;
  let uses = 0, swept = 0, now = 0, have = o.held === true;
  const log: string[] = [];
  const sent: string[] = [];
  const policies: Array<Array<{ text: string; button: string }>> = [];
  const control = {
    call: async (verb: string, args: readonly (string | number)[] = []): Promise<ShardResult> => {
      const a = args.map(String);
      sent.push([verb, ...a].join(' '));
      if (verb === 'ping') return res('ping', 'OK');
      if (verb === 'snapshot') return res('snapshot', 'OK', null, { stamps: '' });
      if (verb === 'assert' && a[0] === 'item') { const n = a[1] === String(P) && have ? 1 : 0; return res('assert-item', n >= Number(a[2].replace('>=', '')) ? 'PASS' : 'FAIL', null, { have: String(n) }); }
      if (verb === 'assert') return res(`assert-${a[0]}`, a.at(-1) === 'notdone' || have ? 'PASS' : 'FAIL');
      return res(verb, 'OK');
    },
    until: async (verb: string, args: readonly (string | number)[]): Promise<ShardResult> => control.call(verb, args),
    recentChat: (): string[] => [],
  };
  const agent = {
    walkTo: async () => ({ ok: true, text: 'arrived' }),
    use: async (target: string) => {
      uses++;
      log.push(`use ${target}`);
      const yesRule = policies.at(-1)?.[0]?.button === 'Yes';
      if (uses === (o.landsOn ?? 1) && (!o.needsYes || yesRule)) have = true;
      return { ok: true, text: 'The Smith nods.' };
    },
  };
  const popups = {
    setPolicy: async (rules: Array<{ text: string; button: string }>) => { policies.push(rules); },
    sweep: async () => {
      if (stale !== undefined && sent.some((x) => x.startsWith('assert item'))) { const left = stale; stale = undefined; return { answered: [left], modal: null }; }
      if (uses === 0) return { answered: [], modal: null };
      const answered = o.popups?.[swept++] ?? [];
      return { answered, modal: o.modal ?? null };
    },
  };
  const ports = { control, agent, popups, log: () => undefined, now: () => now, sleep: async (ms: number) => { now += ms; }, dumpFailure: async () => null } as unknown as ExecPorts;
  return { ports, log, sent, policies, now: () => now };
}
const OPTS: ExecOptions = { strict: true, retries: 0, weenieName: (w) => NAMES[w] ?? null, dialogRules: BASE };
function planOf(actions: Action[]): Plan {
  return {
    guideId: 'G', tier: 'A', mode: 'full', notes: [], setup: [{ kind: 'shard', verb: 'reset quests G' }, { kind: 'shard', verb: 'track G' }], final: { kind: 'guide', guideId: 'G', state: 'complete' },
    steps: [{ id: 's0', idx: 0, mode: 'real', optional: false, actions, pre: { kind: 'step', guideId: 'G', stepId: 's0', state: 'notdone' }, post: { kind: 'step', guideId: 'G', stepId: 's0', state: 'done' } }],
  };
}
const run = async (a: Action, o: Parameters<typeof rig>[0] = {}) => {
  const r = rig(o);
  const rec = await runPlan(planOf([a]), r.ports, OPTS);
  return { ...r, rec, why: rec.failure?.reason ?? '' };
};

describe('executor: talk to get it', () => {
  it('uses the NPC once and checks the pack; the shard gives nothing', async () => {
    const r = await run(TALK);
    expect(r.rec.result).toBe('pass');
    expect(r.log).toEqual(['use Smith']);
    expect(r.sent.filter((s) => s.startsWith('give'))).toEqual([]);
  });

  it('does not talk when the item is already held', async () => {
    const r = await run(TALK, { held: true });
    expect(r.log).toEqual([]);
  });

  it('talks once more when nothing came, after waiting for the emote', async () => {
    const r = await run(TALK, { landsOn: 2 });
    expect(r.rec.result).toBe('pass');
    expect(r.log).toEqual(['use Smith', 'use Smith']);
    expect(r.now()).toBeGreaterThanOrEqual(TALK_CONFIRM_MS);
  });

  it('fails when two talks bring nothing, without giving the item', async () => {
    const r = await run(TALK, { landsOn: 0 });
    expect(r.why).toMatch(/^notgiven: used "Smith" for item 201: the item is not in the pack; chat said: The Smith nods\./);
    expect(r.log).toHaveLength(TALK_ATTEMPTS);
    expect(r.sent.filter((s) => s.startsWith('give'))).toEqual([]);
  });

  it('answers Yes to the marked question: the rule goes in front before the use and is taken back after the one answer', async () => {
    const r = await run(ASK, { needsYes: true, popups: [[YES]] });
    expect(r.rec.result).toBe('pass');
    expect(r.policies[0]).toEqual([{ text: questionRegex('Do you want the pole, %n?'), button: 'Yes' }, ...BASE]);
    // the rule, its removal right after the one answer, and the removal on the way out
    expect(r.policies).toHaveLength(3);
    expect(r.policies[1]).toEqual(BASE);
    expect(r.policies.at(-1)).toEqual(BASE);
  });

  it('does not blame the talk for a popup that was up before the use', async () => {
    const r = await run(TALK, { stale: { text: 'Old news', button: 'OK', why: 'ok-only' } });
    expect(r.rec.result).toBe('pass');
  });

  it('fails on a window it cannot answer when nothing came', async () => {
    const r = await run(TALK, { landsOn: 0, modal: 'dialog' });
    expect(r.why).toMatch(/^popup: used "Smith" for item 201: a dialog window/);
  });

  it('answers Yes through the page policy with a default No behind it, and only for the marked question', () => {
    const pressed: string[] = [];
    let open: Array<{ text: string; buttons: string[] }> = [];
    const policy = new DialogPolicy({ dialogs: () => open, answer: (label) => { pressed.push(label); open = []; return true; }, openWindows: () => [], closeWindow: () => null, modal: () => null, emit: () => undefined });
    policy.setRules([{ text: questionRegex('Do you want to search (and loot) the corpse of %tn?'), button: 'Yes' }, { text: '.*', button: 'No' }]);
    for (const text of ['Do you want to search (and loot) the corpse of Pon Mi?', 'Do you want to join the allegiance?']) {
      open = [{ text, buttons: ['Yes', 'No'] }];
      policy.tick();
    }
    expect(pressed).toEqual(['Yes', 'No']);
  });

  it('sets no rule for a talk that asks nothing', async () => {
    const r = await run(TALK);
    expect(r.policies).toEqual([]);
  });

  it('any other window fails the step with its words: another question, an OK popup, a second ask, a talk that asks nothing', async () => {
    const other = { text: 'Join the allegiance?', button: 'No', why: 'default-no' };
    for (const [a, popups] of [[ASK, [[other]]], [ASK, [[{ text: 'Join the allegiance?', button: 'Yes', why: 'rule' }]]], [ASK, [[YES, YES]]], [TALK, [[{ text: 'Hello there', button: 'OK', why: 'ok-only' }]]], [TALK, [[YES]]]] as const) {
      const r = await run(a, { popups: popups.map((x) => [...x]) });
      expect(r.why).toMatch(/^popup: used "Smith" for item 201: a popup appeared/);
    }
    expect((await run(ASK, { popups: [[other]] })).why).toContain('Join the allegiance?');
    expect((await run(ASK, { popups: [[other]] })).policies.at(-1)).toEqual(BASE);
  });

  it('a book the page closed is not a popup', async () => {
    const r = await run(TALK, { popups: [[{ text: 'Book', button: 'close', why: 'close' }]] });
    expect(r.rec.result).toBe('pass');
  });

  it('does not talk again once it has answered Yes', async () => {
    const r = await run(ASK, { landsOn: 0, popups: [[YES]] });
    expect(r.why).toMatch(/^notgiven: .*after answering Yes/);
    expect(r.log).toHaveLength(1);
  });

  it('matches the question as it stands, with any name filled in', () => {
    const re = new RegExp(questionRegex('Loot this corpse (of %tn)?'), 'i');
    expect(re.test('Loot this  corpse (of Pon Mi)?')).toBe(true);
    expect(re.test('Loot this corpse')).toBe(false);
  });
});
