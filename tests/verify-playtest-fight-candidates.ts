/**
 * An item with several corpse droppers (Bellows 12710, TrainingAcademy, 2026-12-17: 12703 Thieving Mosswart spawns only in landblocks 0x0363-0x0368, 29333 Thieving
 * Thrungus in all twenty academies). The planner emits ONE `navto npc 12703,29333` and a `fightLoot` with `candidates`; the SERVER picks the copy closest by route and
 * replies `wcid=<picked>`, and the executor fights that creature with that creature's cap. No `wcid=` (an old server) is a clear failure, never a guess.
 * Planner half: the real onboarding fixture patched with both sources. Executor half: a fake shard and agent on a fake clock, as verify-playtest-fight.ts.
 */
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { runPlan, type ExecOptions, type ExecPorts } from '../tools/playtest/executor.ts';
import { corpseName, type FightScene } from '../tools/playtest/fight.ts';
import { loadPlaybookFile, type ItemSource, type Playbook } from '../tools/playtest/playbook.ts';
import { describeAction, MAX_NAVTO_WCIDS, planGuide, type Action, type Plan, type PlannedStep } from '../tools/playtest/planner.ts';
import type { ReplyStatus, ShardResult } from '../tools/playtest/shard-control.ts';

const FIXTURE_V2 = join(dirname(fileURLToPath(import.meta.url)), 'fixtures', 'playtest', 'playbook-onboarding-v2.json');
const create = (source: number, destination: number, chance?: number): ItemSource => ({ kind: 'create', source, destination, ...(chance === undefined ? {} : { chance }) });

const MOSSWART = 12703;
const THRUNGUS = 29333;
const BELLOWS = 12710;
const KIT = { strict: true, weaponWcid: 4001 };

function academy(sources: ItemSource[] | undefined, mutate: (pb: Playbook) => void = () => {}): Playbook {
  const pb = loadPlaybookFile(FIXTURE_V2);
  pb.items = { ...pb.items, '12709': [create(12698, 9, 1)], '13089': [create(12704, 9, 0.3)], '29336': [create(29331, 9, 1)] };
  if (sources !== undefined) pb.items['12710'] = sources;
  pb.weenies['12698'] = { type: 10, name: 'Sparring Golem' };
  pb.weenies['12704'] = { type: 10, name: 'Carpenter Wasp' };
  pb.weenies['29331'] = { type: 10, name: 'Adolescent Olthoi' };
  pb.weenies[String(MOSSWART)] = { type: 10, name: 'Thieving Mosswart' };
  pb.weenies[String(THRUNGUS)] = { type: 10, name: 'Thieving Thrungus' };
  mutate(pb);
  return pb;
}

const BOTH = [create(MOSSWART, 9, 1), create(THRUNGUS, 9, 0.3)];
const bellows = (p: Plan): PlannedStep => p.steps.find((s) => s.id === 'bellows')!;
/** The walk and the fight of the bellows step (its last actions hand the item in, which is not under test). */
const fightPart = (p: Plan): Action[] => bellows(p).actions.slice(0, 3);

// ---------------------------------------------------------------------------------------------------------------------------------------- planner

describe('planner: an item with several corpse droppers', () => {
  const plan = planGuide(academy(BOTH), 'TrainingAcademy', KIT);

  it('one navto over EVERY dropper in playbook order, then one fightLoot carrying the candidates and their own caps', () => {
    expect(fightPart(plan)).toEqual([
      { kind: 'shard', verb: `navto npc ${MOSSWART},${THRUNGUS}` },
      { kind: 'agent', op: 'travel', timeoutMs: 600000 },
      { kind: 'fightLoot', creature: MOSSWART, item: BELLOWS, cap: 12, candidates: [{ creature: MOSSWART, cap: 3 }, { creature: THRUNGUS, cap: 12, chance: 0.3 }] },
    ]);
    expect(bellows(plan).mode).toBe('real');
    expect(plan.setupItems ?? []).toEqual([{ wcid: 5084, name: 'Calling Stone', step: 'greet' }]); // 12710 is no longer setup-given: it has a source
  });

  it('the printed plan shows the candidate list and each cap', () => {
    expect(fightPart(plan).map(describeAction)).toEqual([
      `shard navto npc ${MOSSWART},${THRUNGUS}`, 'agent travel (600000ms)', `fightLoot one of ${MOSSWART}, ${THRUNGUS} for ${BELLOWS} (cap 3 | 12 by the picked one)`,
    ]);
  });

  it('the same creature listed twice is one candidate; one creature left is the unchanged one-source shape', () => {
    const p = planGuide(academy([create(MOSSWART, 9, 1), create(MOSSWART, 10, 0.5)]), 'TrainingAcademy', KIT);
    expect(fightPart(p)).toEqual([
      { kind: 'shard', verb: `navto npc ${MOSSWART}` },
      { kind: 'agent', op: 'travel', timeoutMs: 600000 },
      { kind: 'fightLoot', creature: MOSSWART, item: BELLOWS, cap: 3 },
    ]);
  });

  it('a source that is no corpse drop (destination 1) is not a candidate', () => {
    const p = planGuide(academy([create(MOSSWART, 9, 1), create(THRUNGUS, 1, 0.3)]), 'TrainingAcademy', KIT);
    expect(bellows(p).actions[2]).toEqual({ kind: 'fightLoot', creature: MOSSWART, item: BELLOWS, cap: 3 });
  });

  it('the one-source form carries no candidates key at all (existing golden plans hold)', () => {
    const p = planGuide(academy([create(THRUNGUS, 9, 0.3)]), 'TrainingAcademy', KIT);
    const fl = bellows(p).actions.find((a) => a.kind === 'fightLoot')!;
    expect(fl).toEqual({ kind: 'fightLoot', creature: THRUNGUS, item: BELLOWS, cap: 12, chance: 0.3 }); // the 30% row is probabilistic: it carries its chance
    expect('candidates' in fl).toBe(false);
    expect(bellows(p).actions[0]).toEqual({ kind: 'shard', verb: `navto npc ${THRUNGUS}` });
  });

  it('more droppers than the server takes are cut to the first MAX_NAVTO_WCIDS', () => {
    const many = Array.from({ length: MAX_NAVTO_WCIDS + 3 }, (_, i) => create(30000 + i, 9, 1));
    const p = planGuide(academy(many), 'TrainingAcademy', KIT);
    expect((bellows(p).actions[0] as { verb: string }).verb.split(' ')[2].split(',')).toHaveLength(MAX_NAVTO_WCIDS);
    expect((bellows(p).actions[2] as { candidates: unknown[] }).candidates).toHaveLength(MAX_NAVTO_WCIDS);
  });

  it('the cut is not silent: the step carries a note naming the dropped droppers; a list within the limit carries none', () => {
    const many = Array.from({ length: MAX_NAVTO_WCIDS + 2 }, (_, i) => create(30000 + i, 9, 1));
    const note = bellows(planGuide(academy(many), 'TrainingAcademy', KIT)).note ?? '';
    expect(note).toContain(`${MAX_NAVTO_WCIDS + 2} corpse droppers`);
    expect(note).toContain(`first ${MAX_NAVTO_WCIDS}`);
    expect(note).toContain(`dropped: ${30000 + MAX_NAVTO_WCIDS}, ${30000 + MAX_NAVTO_WCIDS + 1}`);
    expect(bellows(plan).note ?? '').not.toContain('corpse droppers');
  });
});

// -------------------------------------------------------------------------------------------------------------------------------------- executor

const res = (verb: string, status: ReplyStatus, reason: string | null = null, kv: Record<string, string> = {}): ShardResult => ({ seq: 'g1', verb, status, reason, kv, lines: [] });
const NAMES: Record<number, string> = { [MOSSWART]: 'Thieving Mosswart', [THRUNGUS]: 'Thieving Thrungus', [BELLOWS]: 'Bellows' };

class World {
  now = 0;
  sent: string[] = [];
  done = new Set<string>();
  inv = new Map<string, number>();
  /** What `navto` answers: the kv pairs of its OK reply (an old server sends no wcid). */
  navtoKv: Record<string, string> = {};
  call = async (verb: string, args: readonly (string | number)[] = []): Promise<ShardResult> => {
    this.sent.push([verb, ...args].join(' '));
    const a = args.map(String);
    switch (verb) {
      case 'reset': this.done.clear(); return res('reset', 'OK');
      case 'track': case 'goto': return res(verb, 'OK');
      case 'navto': return res('navto', 'OK', null, this.navtoKv);
      case 'give':
        this.inv.set(a[0], (this.inv.get(a[0]) ?? 0) + Number(a[1] ?? 1));
        if (a[0] === String(BELLOWS)) this.done.add('s0'); // the step's hasItem leaf is true once the item is in the pack
        return res('give', 'OK');
      case 'snapshot': return res('snapshot', 'OK', null, { stamps: '' });
      case 'assert':
        if (a[0] === 'step') return res('assert-step', this.done.has(a[2]) === (a[3] === 'done') ? 'PASS' : 'FAIL');
        if (a[0] === 'guide') return res('assert-guide', this.done.has('s0') ? 'PASS' : 'FAIL');
        if (a[0] === 'item') return res('assert-item', (this.inv.get(a[1]) ?? 0) >= Number(a[2].replace('>=', '')) ? 'PASS' : 'FAIL');
        return res('assert', 'ERR', 'badargs');
      default: return res('-', 'ERR', 'badargs');
    }
  };
  until = async (verb: string, args: readonly (string | number)[]): Promise<ShardResult> => this.call(verb, args);
  recentChat = (): string[] => [];
}

class Agent {
  autoplays: Array<{ attack: boolean; nav: boolean; questTarget?: Array<string | number> }> = [];
  loots: number[] = [];
  /** The creature standing there, and its corpses (at ms, guid, drops the item). */
  fighting = THRUNGUS;
  kills: Array<{ at: number; guid: number; drops?: boolean }> = [];
  private running = false;
  private startedAt = 0;
  constructor(private readonly w: World) {}
  private died(): number { return this.running ? this.kills.filter((k) => k.at > this.startedAt && k.at <= this.w.now).length : 0; }
  walkTo = async () => ({ ok: true, text: 'arrived' });
  use = async () => ({ ok: true, text: 'done' });
  give = async () => ({ ok: true, text: 'done' });
  attack = async () => ({ ok: true, text: 'done' });
  waitChat = async () => ({ ok: true, text: '' });
  travel = async () => ({ ok: true, text: 'arrived', reason: null, elapsedMs: 1 });
  pickUp = async () => ({ ok: true, text: 'ok' });
  characterSheet = async () => '';
  equip = async () => ({ ok: true, text: 'wielded' });
  autoplay = async (o: { attack: boolean; nav: boolean; questTarget?: Array<string | number> }): Promise<{ ok: boolean; stopReason?: string; targetDied?: number }> => {
    this.autoplays.push(o);
    if (!(o.attack || o.nav)) { const targetDied = this.died(); this.running = false; return { ok: true, stopReason: 'player', targetDied }; }
    if (!this.running) { this.running = true; this.startedAt = this.w.now; }
    return { ok: true, targetDied: this.died() };
  };
  loot = async (container: number): Promise<{ ok: boolean; taken?: number[] }> => {
    this.loots.push(container);
    if (this.kills.find((x) => x.guid === container)?.drops) { this.w.inv.set(String(BELLOWS), 1); this.w.done.add('s0'); return { ok: true, taken: [999] }; }
    return { ok: true, taken: [] };
  };
  scene = async (): Promise<FightScene | null> => {
    const now = this.w.now;
    return {
      dead: false,
      targetName: NAMES[this.fighting],
      corpses: this.kills.filter((k) => k.at <= now).map((k) => ({ guid: k.guid, name: corpseName(NAMES[this.fighting]) })),
    };
  };
}

function rig(): { w: World; agent: Agent; ports: ExecPorts } {
  const w = new World();
  const agent = new Agent(w);
  return { w, agent, ports: { control: w, agent, log: () => undefined, now: () => w.now, sleep: async (ms) => { w.now += ms; }, dumpFailure: async () => null } };
}

const shard = (verb: string): Action => ({ kind: 'shard', verb });
const SETUP: Action[] = [shard('reset quests G'), shard('reset inv'), shard('track G'), shard('goto step G s0')];
const TRAVEL: Action = { kind: 'agent', op: 'travel', timeoutMs: 600000 };
const MULTI: Action = { kind: 'fightLoot', creature: MOSSWART, item: BELLOWS, cap: 12, candidates: [{ creature: MOSSWART, cap: 3 }, { creature: THRUNGUS, cap: 2 }] };
const planOf = (actions: Action[]): Plan => ({
  guideId: 'G', tier: 'A', mode: 'full', notes: [], setup: SETUP, final: { kind: 'guide', guideId: 'G', state: 'complete' },
  steps: [{ id: 's0', idx: 0, mode: 'real', optional: false, actions, pre: { kind: 'step', guideId: 'G', stepId: 's0', state: 'notdone' }, post: { kind: 'step', guideId: 'G', stepId: 's0', state: 'done' } } as PlannedStep],
});
const OPTS: ExecOptions = { strict: true, retries: 0, weenieName: (w: number) => NAMES[w] ?? null };
const multiPlan = (): Plan => planOf([shard(`navto npc ${MOSSWART},${THRUNGUS}`), TRAVEL, MULTI]);

describe('executor: fightLoot with candidates', () => {
  it('fights the wcid the navto reply named, not the first candidate, and loots from its corpses', async () => {
    const { w, agent, ports } = rig();
    w.navtoKv = { wcid: String(THRUNGUS), name: 'Thieving Thrungus' };
    agent.fighting = THRUNGUS;
    agent.kills = [{ at: 4000, guid: 0x80001, drops: true }];
    const rec = await runPlan(multiPlan(), ports, OPTS);
    expect(rec).toMatchObject({ result: 'pass', classification: null, failure: null });
    expect(agent.autoplays[0]).toEqual({ attack: true, nav: false, questTarget: [THRUNGUS] });
    expect(agent.loots).toEqual([0x80001]);
    expect(w.sent).toContain(`navto npc ${MOSSWART},${THRUNGUS}`);
  });

  it('the cap is the PICKED candidate\'s own: 29333 caps at 2, so the third corpse is never looted', async () => {
    const { w, agent, ports } = rig();
    w.navtoKv = { wcid: String(THRUNGUS) };
    agent.kills = [{ at: 4000, guid: 1 }, { at: 12_000, guid: 2 }, { at: 20_000, guid: 3 }];
    const rec = await runPlan(multiPlan(), ports, OPTS);
    expect(rec).toMatchObject({ result: 'fail', classification: 'strict' });
    expect(rec.failure?.reason).toMatch(/^notdropped: 2 kill\(s\) of Thieving Thrungus \(cap 2\)/);
    expect(agent.loots).toEqual([1, 2]);
  });

  it('a reply naming the first candidate fights it with ITS cap (3)', async () => {
    const { w, agent, ports } = rig();
    w.navtoKv = { wcid: String(MOSSWART) };
    agent.fighting = MOSSWART;
    agent.kills = [{ at: 4000, guid: 1 }, { at: 12_000, guid: 2 }, { at: 20_000, guid: 3 }, { at: 28_000, guid: 4 }];
    const rec = await runPlan(multiPlan(), ports, OPTS);
    expect(agent.autoplays[0].questTarget).toEqual([MOSSWART]);
    expect(rec.failure?.reason).toMatch(/^notdropped: 3 kill\(s\) of Thieving Mosswart \(cap 3\)/);
  });

  it('a reply with no wcid= (an old server) fails the step clearly, fights nothing, and never guesses the first candidate', async () => {
    const { w, agent, ports } = rig();
    w.navtoKv = { name: 'Thieving Thrungus' };
    agent.kills = [{ at: 4000, guid: 1, drops: true }];
    const rec = await runPlan(multiPlan(), ports, OPTS);
    expect(rec).toMatchObject({ result: 'fail', classification: 'runner' });
    expect(rec.failure?.reason).toMatch(/^navto-no-wcid: .*wcid=.*accepted the list.*fallback:badargs/);
    expect(agent.autoplays).toEqual([]);
    expect(agent.loots).toEqual([]);
  });

  it('a reply naming a wcid that is not a candidate fails the step too', async () => {
    const { w, agent, ports } = rig();
    w.navtoKv = { wcid: '555' };
    const rec = await runPlan(multiPlan(), ports, OPTS);
    expect(rec).toMatchObject({ result: 'fail', classification: 'runner' });
    expect(rec.failure?.reason).toMatch(/^navto-wcid-unlisted: .*wcid=555/);
    expect(agent.autoplays).toEqual([]);
  });

  it('a wcid= left by an EARLIER navto never stands in for this one: the verb clears it first', async () => {
    const { w, agent, ports } = rig();
    w.navtoKv = { wcid: String(THRUNGUS) };
    agent.kills = [{ at: 4000, guid: 1, drops: true }];
    const first = planOf([shard(`navto npc ${MOSSWART},${THRUNGUS}`), TRAVEL, shard(`navto npc ${MOSSWART},${THRUNGUS}`), TRAVEL, MULTI]);
    let n = 0;
    const call = w.call;
    w.call = async (verb, args) => { const r = await call(verb, args); if (verb === 'navto' && ++n === 2) return { ...r, kv: { name: 'x' } }; return r; };
    const rec = await runPlan(first, ports, OPTS);
    expect(rec.failure?.reason).toMatch(/^navto-no-wcid/);
  });

  it('a server without the list verb answers ERR badargs: the strict step fails fallback:badargs, nothing is fought', async () => {
    const { w, agent, ports } = rig();
    const call = w.call;
    w.call = async (verb, args) => (verb === 'navto' ? res('navto', 'ERR', 'badargs') : call(verb, args));
    const rec = await runPlan(multiPlan(), ports, OPTS);
    expect(rec).toMatchObject({ result: 'fail', classification: 'strict' });
    expect(rec.failure?.reason).toMatch(/^fallback:badargs/);
    expect(agent.autoplays).toEqual([]);
  });

  it('the creature name comes from the navto reply when the playbook has none (learnName: wcid= and name=)', async () => {
    const { w, agent, ports } = rig();
    w.navtoKv = { wcid: String(THRUNGUS), name: 'Thieving Thrungus' };
    agent.kills = [{ at: 4000, guid: 0x80001, drops: true }];
    const itemOnly = { ...OPTS, weenieName: (x: number) => (x === BELLOWS ? 'Bellows' : null) };
    const rec = await runPlan(multiPlan(), ports, itemOnly);
    expect(rec).toMatchObject({ result: 'pass', failure: null });
    expect(agent.loots).toEqual([0x80001]); // the corpse scan used "Corpse of Thieving Thrungus", learned from the reply
  });

  it('the one-source fightLoot is unchanged: it needs no wcid= and fights its own creature', async () => {
    const { w, agent, ports } = rig();
    w.navtoKv = {}; // an old server's reply
    agent.fighting = THRUNGUS;
    agent.kills = [{ at: 4000, guid: 1, drops: true }];
    const rec = await runPlan(planOf([shard(`navto npc ${THRUNGUS}`), TRAVEL, { kind: 'fightLoot', creature: THRUNGUS, item: BELLOWS, cap: 3 }]), ports, OPTS);
    expect(rec).toMatchObject({ result: 'pass', failure: null });
    expect(agent.autoplays[0].questTarget).toEqual([THRUNGUS]);
  });
});

describe('executor: a grant uses the PICKED candidate\'s own chance', () => {
  // THRUNGUS is a 30% drop, MOSSWART a sure one (the planner gives a candidate a chance only for a probabilistic row).
  const ROLLED: Action = { kind: 'fightLoot', creature: MOSSWART, item: BELLOWS, cap: 12, candidates: [{ creature: MOSSWART, cap: 3 }, { creature: THRUNGUS, cap: 12, chance: 0.3 }] };
  const gives = (w: World): string[] => w.sent.slice(w.sent.indexOf('goto step G s0') + 1).filter((l) => l.startsWith('give '));
  const planRolled = (): Plan => planOf([shard(`navto npc ${MOSSWART},${THRUNGUS}`), TRAVEL, ROLLED]);

  it('the navto picked the 30% creature: its first looted kill without the item is granted, and the report names that creature and chance', async () => {
    const { w, agent, ports } = rig();
    w.navtoKv = { wcid: String(THRUNGUS) };
    agent.fighting = THRUNGUS;
    agent.kills = [{ at: 4000, guid: 1 }];
    const rec = await runPlan(planRolled(), ports, OPTS);
    expect(rec, JSON.stringify(rec.failure)).toMatchObject({ result: 'pass', failure: null });
    expect(gives(w)).toEqual([`give ${BELLOWS}`]);
    expect(rec.granted).toEqual([{ step: 's0', item: { wcid: BELLOWS, name: 'Bellows' }, creature: { wcid: THRUNGUS, name: 'Thieving Thrungus' }, chance: 0.3, kills: 1 }]);
    expect(rec.steps[0].actions.join('\n')).toContain('Bellows (12710) granted by the test after 1 kill(s): drop chance 30% from Thieving Thrungus');
  });

  it('the navto picked the creature with no chance (a sure drop): nothing is granted, and it ends strict:notdropped at ITS cap', async () => {
    const { w, agent, ports } = rig();
    w.navtoKv = { wcid: String(MOSSWART) };
    agent.fighting = MOSSWART;
    agent.kills = [{ at: 4000, guid: 1 }, { at: 12_000, guid: 2 }, { at: 20_000, guid: 3 }];
    const rec = await runPlan(planRolled(), ports, OPTS);
    expect(rec).toMatchObject({ result: 'fail', classification: 'strict' });
    expect(rec.failure?.reason).toMatch(/^notdropped: 3 kill\(s\) of Thieving Mosswart \(cap 3\)/);
    expect(gives(w)).toEqual([]);
    expect(rec.granted).toBeUndefined();
  });

  it('a navto reply naming a creature the plan does not list grants nothing (the step fails before any fight)', async () => {
    const { w, agent, ports } = rig();
    w.navtoKv = { wcid: '555' };
    agent.kills = [{ at: 4000, guid: 1 }];
    const rec = await runPlan(planRolled(), ports, OPTS);
    expect(rec.failure?.reason).toMatch(/^navto-wcid-unlisted/);
    expect(gives(w)).toEqual([]);
  });
});
