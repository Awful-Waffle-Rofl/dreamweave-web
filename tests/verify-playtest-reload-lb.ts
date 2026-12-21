/**
 * F23: the strict planner's setup reloads the landblocks the plan's targets stand in (`reload lb <hex>[,<hex>..]`), so every attempt starts in a fresh world. Pure: no
 * browser, no shard. The playbook is built in the test; the spawn cells are what a `spawns` section carries (landblock-local, the cell's high 16 bits name the landblock).
 */
import { describe, expect, it } from 'vitest';
import { playbookIssues, validatePlaybook, type Guide, type GuideStep, type Playbook, type PlaybookSpawn } from '../tools/playtest/playbook.ts';
import { describeAction, MAX_RELOAD_LB, planGuide, reloadLandblocks, type Action, type Plan } from '../tools/playtest/planner.ts';
import { parseArgs, planOptions } from '../tools/playtest/run-guides.ts';
import { classifyVerb, StrictGate, StrictViolation } from '../tools/playtest/strict.ts';

const spawn = (cell: string, extra: Partial<PlaybookSpawn> = {}): PlaybookSpawn => ({ cell, x: 1, y: 2, z: 3, realm: 0, via: 'direct', ...extra });

/** A guide: giver 600, a talk step at the giver, a kill step on creature 700 (a spawn in two landblocks, and one in realm 1), an enter step on set `vault`. */
function fixture(guideExtra: Partial<Guide> = {}, spawns: Playbook['spawns'] | undefined = undefined): Playbook {
  const steps: GuideStep[] = [
    { id: 'greet', text: 'greet', done: { talk: 600 }, npc: 600, pin: { wcid: 600 } },
    { id: 'kill', text: 'kill', done: { kill: 700, need: 1 } },
    { id: 'enter', text: 'enter', done: { enter: 'vault' }, pin: { wcid: 600 } },
  ];
  const guide: Guide = { id: 'G', title: 'G', tier: 'A', requires: [], landblockSets: { vault: ['0x7202', '0x7203'] }, steps, complete: { allSteps: true }, giver: { wcid: 600 }, ...guideExtra };
  return {
    schema: 2, guidesSha: '0123456789abcdef', guides: { G: guide }, dropped: [], writers: {}, carriers: {}, items: {},
    weenies: { '600': { type: 10, name: 'Giver' }, '700': { type: 10, name: 'Beast' } },
    ...(spawns === undefined ? {} : { spawns }),
  };
}

const SPAWNS: NonNullable<Playbook['spawns']> = {
  '600': [spawn('0x01E20103')],
  '700': [spawn('0x01E30349'), spawn('0x01E3034A'), spawn('0x01E00001'), spawn('0x05A10001', { realm: 1 })],
  '999': [spawn('0x09990001')], // a wcid no step goes to
};

const setupLines = (p: Plan): string[] => p.setup.map(describeAction);
const reloadOf = (p: Plan): string[] => setupLines(p).filter((l) => l.startsWith('shard reload '));

describe('reload lb in the planner setup', () => {
  it('names the distinct landblocks of the spawns of the killed creature and the enter-set, sorted, right after reset inv; the giver NPC, a spawn in another realm and an untargeted wcid add nothing', () => {
    const p = planGuide(fixture({}, SPAWNS), 'G', { strict: true, reloadLb: true, weaponWcid: 4001 });
    // The giver (600, a talk target in landblock 01E2) adds nothing; the kill target 700 and the enter set do.
    expect(reloadOf(p)).toEqual(['shard reload lb 01E0,01E3,7202,7203']);
    expect(setupLines(p).slice(0, 4)).toEqual(['shard reset quests G', 'shard reset inv', 'shard reload lb 01E0,01E3,7202,7203', 'shard give 4001']);
  });

  it('a list longer than the verb takes (16 ids) is split into several actions of at most 16, in order, none lost or repeated', () => {
    const many: NonNullable<Playbook['spawns']> = { '700': Array.from({ length: 26 }, (_, i) => spawn(`0x${(0x0363 + i).toString(16).toUpperCase().padStart(4, '0')}0001`)) };
    const p = planGuide(fixture({ landblockSets: {} }, many), 'G', { strict: true, reloadLb: true, weaponWcid: 4001 });
    const lines = reloadOf(p);
    expect(MAX_RELOAD_LB).toBe(16);
    expect(lines).toHaveLength(2);
    const ids = lines.map((l) => l.replace('shard reload lb ', '').split(','));
    expect(ids.map((x) => x.length)).toEqual([16, 10]);
    expect(ids.flat()).toEqual(Array.from({ length: 26 }, (_, i) => (0x0363 + i).toString(16).toUpperCase().padStart(4, '0')));
    expect(setupLines(p).slice(0, 5)).toEqual(['shard reset quests G', 'shard reset inv', lines[0], lines[1], 'shard give 4001']);
    // exactly 16 stays one action
    const sixteen = { '700': many['700'].slice(0, 16) };
    expect(reloadOf(planGuide(fixture({ landblockSets: {} }, sixteen), 'G', { strict: true, reloadLb: true }))).toHaveLength(1);
  });

  it('a guide in realm 1 gets no reload action', () => {
    const p = planGuide(fixture({ realm: 1 }, SPAWNS), 'G', { strict: true, reloadLb: true });
    expect(reloadOf(p)).toEqual([]);
  });

  it('the realm of the spawn rows is the guide realm: a realm 0 guide never reads a realm 1 row (control: the same row in realm 0 adds its landblock)', () => {
    const without = planGuide(fixture({}, SPAWNS), 'G', { strict: true, reloadLb: true });
    expect(reloadOf(without)[0]).not.toContain('05A1');
    const sp = { ...SPAWNS, '700': [...SPAWNS['700'], spawn('0x05A20001')] };
    expect(reloadOf(planGuide(fixture({}, sp), 'G', { strict: true, reloadLb: true }))[0]).toContain('05A2');
  });

  it('without the option, and with it but no spawns and no set, the plan has no reload action (a plan without it is the old plan)', () => {
    expect(reloadOf(planGuide(fixture({}, SPAWNS), 'G', { strict: true }))).toEqual([]);
    const bare = fixture({ landblockSets: {} });
    bare.guides.G.steps[2] = { id: 'enter', text: 'enter', done: { talk: 600 }, npc: 600, pin: { wcid: 600 } };
    expect(reloadOf(planGuide(bare, 'G', { strict: true, reloadLb: true }))).toEqual([]);
  });

  it('with the option the plan differs from the plan without it by exactly that one action', () => {
    const on = planGuide(fixture({}, SPAWNS), 'G', { strict: true, reloadLb: true });
    const off = planGuide(fixture({}, SPAWNS), 'G', { strict: true });
    expect(setupLines(on).filter((l) => !l.startsWith('shard reload '))).toEqual(setupLines(off));
    expect(on.steps).toEqual(off.steps);
  });
});

describe('reloadLandblocks: only what an earlier attempt can have changed', () => {
  const walkUse = (wcid: number): Action => ({ kind: 'agent', op: 'walkUse', target: { wcid } });
  const pbWith = (spawns: NonNullable<Playbook['spawns']>, weenies: Record<string, { type: number; name: string | null }> = {}): Playbook => ({ ...fixture({}, spawns), weenies: { ...fixture().weenies, ...weenies } });
  const lb = (pb: Playbook, actions: Action[]): string[] | null => reloadLandblocks(pb, pb.guides.G, actions);

  it('a talk or give NPC standing in a town landblock is NOT reloaded; a fight creature is', () => {
    const pb = pbWith({ '600': [spawn('0xA9B40001')], '700': [spawn('0x01E30001')] });
    const talk: Action[] = [{ kind: 'shard', verb: 'navto npc 600' }, walkUse(600), { kind: 'agent', op: 'give', target: { wcid: 600 }, item: { wcid: 5 } }];
    expect(lb(pb, talk)).toBeNull();
    expect(lb(pb, [...talk, { kind: 'fight', creature: 700, count: 1 }])).toEqual(['01E3']);
    expect(lb(pb, [{ kind: 'fightLoot', creature: 700, item: 9, cap: 3 }])).toEqual(['01E3']);
  });

  it('a picked up item and a worked object (a non-person weenie) are reloaded; a walkUse of a person or of an unknown weenie is not', () => {
    const pb = pbWith({ '800': [spawn('0x01E50001')], '801': [spawn('0x01E60001')], '802': [spawn('0x01E70001')], '803': [spawn('0x01E80001')], '804': [spawn('0x01E90001')] }, { '800': { type: 1, name: 'Key' }, '801': { type: 26, name: 'Lever' }, '802': { type: 10, name: 'Guard' }, '803': { type: 12, name: 'Vendor' } });
    expect(lb(pb, [{ kind: 'shard', verb: 'navto item 800' }, { kind: 'agent', op: 'pickUp', target: { wcid: 800 } }])).toEqual(['01E5']);
    expect(lb(pb, [walkUse(801)])).toEqual(['01E6']);
    expect(lb(pb, [walkUse(802), walkUse(803), walkUse(804)])).toBeNull();
  });

  it('a strict plan only: a plain plan asked for reloadLb sends none, even when its steps name an enter set (control: the strict plan of the same guide does)', () => {
    const enterOnly = (): Playbook => ({ ...fixture({}, SPAWNS), guides: { G: { ...fixture().guides.G, giver: null, steps: [{ id: 'enter', text: 'enter', done: { enter: 'vault' } }] } } });
    const plain = planGuide(enterOnly(), 'G', { reloadLb: true });
    expect(plain.steps[0].actions.map(describeAction)).toContain('shard goto set G vault'); // the set is in the plan, so only the strict rule keeps it out of setup
    expect(reloadOf(plain)).toEqual([]);
    expect(reloadOf(planGuide(enterOnly(), 'G', { strict: true, reloadLb: true }))).toEqual(['shard reload lb 7202,7203']);
  });
});

describe('reload lb: the runner flag, the verb class and the playbook field', () => {
  it('the real StrictGate lets `reload lb` through in setup and in play (prep: it restores the world, a kill step uses it), while a skip verb is still refused in play', () => {
    const g = new StrictGate();
    expect(() => g.check('reload', ['lb', '01E3'])).not.toThrow();
    g.beginPlay();
    expect(() => g.check('reload', ['lb', '01E3'])).not.toThrow();
    expect(() => g.check('regen', ['item', '5'])).toThrow(StrictViolation);
  });

  it('--no-reload-lb turns it off; the default is on, and planOptions carries it to the planner', () => {
    const base = ['--playbook', 'p.json', '--guide', 'G', '--strict'];
    expect(parseArgs(base, {}).reloadLb).toBe(true);
    expect(parseArgs([...base, '--no-reload-lb'], {}).reloadLb).toBe(false);
    expect(planOptions(parseArgs(base, {}))).toMatchObject({ reloadLb: true });
    expect(planOptions(parseArgs([...base, '--no-reload-lb'], {}))).not.toHaveProperty('reloadLb');
    expect(planOptions(parseArgs(['--playbook', 'p.json', '--guide', 'G'], {}))).not.toHaveProperty('reloadLb'); // a plain run: consistent with spawns, which only a strict run passes
  });

  it('`reload lb` is a prep verb: classified, so a strict run may send it in setup and in play (a kill step reloads a landblock whose target is dead)', () => {
    expect(classifyVerb('reload lb 01E3,7202').rule?.cls).toBe('prep');
    expect(classifyVerb('reload other').rule).toBeNull();
  });

  it('respawnS is optional on a spawn and, when present, must be a positive number', () => {
    const pb = (sp: unknown): unknown => ({ ...fixture(), spawns: { '700': [sp] } });
    expect(playbookIssues(pb(spawn('0x01E30349')))).toEqual([]);
    expect(playbookIssues(pb(spawn('0x01E30349', { respawnS: 420 })))).toEqual([]);
    for (const bad of [0, -1, '420', Number.NaN]) expect(playbookIssues(pb({ ...spawn('0x01E30349'), respawnS: bad })).join('\n')).toMatch(/respawnS/);
    expect(validatePlaybook(pb(spawn('0x01E30349', { respawnS: 420 }))).spawns?.['700'][0].respawnS).toBe(420);
    expect(validatePlaybook(fixture()).spawns).toBeUndefined();
  });
});
