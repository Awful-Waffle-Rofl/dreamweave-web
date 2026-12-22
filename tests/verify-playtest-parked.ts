/**
 * tools/playtest: a strict plan that walks only to targets that spawn at random spots (the playbook's `randomSpawns`) is PARKED. A run records
 * it `skipped` with the reason and never touches the character. A playbook without the key plans as before. Pure except the CLI cases, which run the real
 * run-guides.ts on a selection it can finish without a browser (every selected guide parked).
 */
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { runPlan, type ExecPorts } from '../tools/playtest/executor.ts';
import { parsePlaybook, playbookIssues, type Condition, type Guide, type Playbook, type PlaybookSpawn } from '../tools/playtest/playbook.ts';
import { parkedReason, planGuide, planLines } from '../tools/playtest/planner.ts';
import { buildReport, renderSummary, roundStats } from '../tools/playtest/report.ts';

const RANDOM = 100;
const FIXED = 200;
const RANDOM_TWO = 101;
const NOWHERE = 300;
const ITEM = 900;
const NPC = 400;
const REASON = 'parked: needs something that spawns only at random spots (Wisp)';

const spawn: PlaybookSpawn = { cell: '0x01010001', x: 1, y: 2, z: 3, realm: 0, via: 'direct' };
const guideOf = (id: string, dones: Condition[]): Guide => ({
  id, title: id, tier: 'A', requires: [], landblockSets: {}, steps: dones.map((done, i) => ({ id: `s${i}`, text: `step ${i}`, done })), complete: { allSteps: true },
});

function pbOf(guides: Guide[], extra: Partial<Playbook> = {}): Playbook {
  const weenies = Object.fromEntries([[RANDOM, 'Wisp'], [RANDOM_TWO, null], [FIXED, 'Rat'], [NOWHERE, 'Ghost'], [NPC, 'Ann']].map(([w, name]) => [String(w), { type: 10, name: name as string | null }]));
  return {
    schema: 2, guidesSha: '0123456789abcdef', guides: Object.fromEntries(guides.map((g) => [g.id, g])), dropped: [], writers: {}, weenies, carriers: {},
    items: {}, spawns: { [String(FIXED)]: [spawn], [String(NPC)]: [spawn] }, randomSpawns: [RANDOM, RANDOM_TWO], ...extra,
  };
}

const drops = (...from: number[]): Partial<Playbook> => ({ items: { [String(ITEM)]: from.map((source) => ({ kind: 'create' as const, source, destination: 8, chance: 0.5 })) } });
const parkedOf = (done: Condition, extra: Partial<Playbook> = {}): string | undefined => planGuide(pbOf([guideOf('G', [done])], extra), 'G', { strict: true }).parked;

describe('which strict plans are parked', () => {
  it('a kill, a talk, a hand-in and a looted drop that only a random creature gives are parked, with its name', () => {
    expect(parkedOf({ kill: RANDOM, need: 3 })).toBe(REASON);
    expect(parkedOf({ talk: RANDOM })).toBe(REASON);
    expect(parkedOf({ handIn: ITEM, npc: RANDOM }, drops(FIXED))).toBe(REASON);
    expect(parkedOf({ hasItem: ITEM }, drops(RANDOM))).toBe(REASON);
    expect(parkedOf({ kill: RANDOM_TWO, need: 1 })).toBe(parkedReason(`wcid ${RANDOM_TWO}`));
  });

  it('a plan that walks to at least one target with a fixed place is not parked', () => {
    expect(parkedOf({ kill: RANDOM, need: 1 }, { randomSpawns: [] })).toBeUndefined();
    expect(parkedOf({ kill: FIXED, need: 1 })).toBeUndefined();
    expect(parkedOf({ kill: [FIXED, RANDOM], need: 1 })).toBeUndefined();   // a kill walks to its first creature
    expect(parkedOf({ hasItem: ITEM }, drops(RANDOM, FIXED))).toBeUndefined();   // a drop walks to all of them
    expect(parkedOf({ anyOf: [{ kill: FIXED, need: 1 }, { kill: RANDOM, need: 1 }] })).toBeUndefined();
  });

  it('it judges the walk the plan makes: another accepted target with a fixed place does not unpark it', () => {
    expect(parkedOf({ kill: [RANDOM, FIXED], need: 1 })).toBe(REASON);
    expect(parkedOf({ talk: [RANDOM, FIXED] })).toBe(REASON);
    expect(parkedOf({ anyOf: [{ kill: RANDOM, need: 1 }, { kill: FIXED, need: 1 }] })).toBe(REASON);
  });

  it('a walked list with no fixed place is parked, naming a random one', () => {
    expect(parkedOf({ hasItem: ITEM }, drops(NOWHERE, RANDOM))).toBe(REASON);
    expect(parkedOf({ hasItem: ITEM }, drops(RANDOM, RANDOM_TWO))).toBe(REASON);
    expect(parkedOf({ anyOf: [{ kill: RANDOM, need: 1 }, { kill: RANDOM_TWO, need: 1 }] })).toBe(REASON);
  });

  it('an object is a target like a creature: the walk to a ground item parks too', () => {
    const ground: Partial<Playbook> = { items: { [String(ITEM)]: [{ kind: 'placed', landblock: '0101' }] }, randomSpawns: [ITEM] };
    expect(parkedOf({ hasItem: ITEM }, ground)).toBe(parkedReason(`wcid ${ITEM}`));
    expect(parkedOf({ hasItem: ITEM }, { ...ground, randomSpawns: [] })).toBeUndefined();
  });

  it('a needed part parks the whole: a later step, an allOf part, a wrapped guide step', () => {
    expect(parkedOf({ allOf: [{ kill: FIXED, need: 1 }, { kill: RANDOM, need: 1 }] })).toBe(REASON);
    const two = pbOf([guideOf('G', [{ kill: FIXED, need: 1 }, { kill: RANDOM, need: 1 }])]);
    expect(planGuide(two, 'G', { strict: true }).parked).toBe(REASON);
    const outer = guideOf('O', [{ manual: 'x' } as unknown as Condition]);
    outer.steps = [{ id: 'w', text: 'w', done: { kill: FIXED, need: 1 }, guide: { id: 'G', through: 's0' } }];
    expect(planGuide(pbOf([guideOf('G', [{ kill: RANDOM, need: 1 }]), outer]), 'O', { strict: true }).parked).toBe(REASON);
  });

  it('only a strict plan is parked, and planLines says so', () => {
    const pb = pbOf([guideOf('G', [{ kill: RANDOM, need: 1 }])]);
    expect(planGuide(pb, 'G').parked).toBeUndefined();
    // A plain talk step teleports with `goto npc`, the same verb a strict plan walks: only strict is parked.
    expect(planGuide(pbOf([guideOf('G', [{ talk: RANDOM }])]), 'G').parked).toBeUndefined();
    expect(planLines(planGuide(pb, 'G', { strict: true }))[1]).toBe(`  ${REASON}`);
  });

  it('a playbook without the key plans exactly as before: no parked field, and the key changes nothing else', () => {
    const guide = guideOf('G', [{ kill: RANDOM, need: 1 }]);
    const old = pbOf([guide]);
    delete old.randomSpawns;
    const before = planGuide(old, 'G', { strict: true });
    expect('parked' in before).toBe(false);
    const { parked, ...rest } = planGuide(pbOf([guide]), 'G', { strict: true });
    expect(parked).toBe(REASON);
    expect(rest).toEqual(before);
  });

  it('the parser takes the key, keeps it, and rejects a bad one', () => {
    const pb = pbOf([guideOf('G', [{ kill: RANDOM, need: 1 }])]);
    expect(parsePlaybook(JSON.stringify(pb)).randomSpawns).toEqual([RANDOM, RANDOM_TWO]);
    expect(playbookIssues({ ...pb, randomSpawns: ['100'] }).join()).toContain('randomSpawns');
    expect(playbookIssues({ ...pb, randomSpawns: {} }).join()).toContain('randomSpawns');
  });
});

/** Ports that fail the test on any use but the log: nothing may reach the shard, the agent or the page. */
function untouchable(logged: string[]): ExecPorts {
  return new Proxy({} as ExecPorts, {
    get: (_t, key) => {
      if (key === 'log') return (l: string) => { logged.push(l); };
      throw new Error(`the parked guide touched ports.${String(key)}`);
    },
  });
}

describe('a run of a parked guide', () => {
  const plan = planGuide(pbOf([guideOf('G', [{ kill: RANDOM, need: 1 }])]), 'G', { strict: true });

  it('is skipped, not failed, at once and without touching anything but the log', async () => {
    const logged: string[] = [];
    const rec = await runPlan(plan, untouchable(logged));
    expect(rec).toMatchObject({ id: 'G', result: 'skipped', attempt: 0, classification: null, parked: true, steps: [], failure: { step: 'plan', reason: REASON } });
    expect(logged).toEqual([`[run] G SKIPPED: ${REASON}`]);
  });

  it('is counted as skipped, listed in the summary with its reason, and does not break a round', async () => {
    const rec = await runPlan(plan, untouchable([]), { repeat: 1 });
    const passed = { ...rec, id: 'P', result: 'pass' as const, failure: null, parked: undefined };
    const header = { runId: 'r', label: 'l', startedAt: 'now', guidesSha: null, playbookSha: 'x', clientSha: 'c', character: 'C' };
    const report = buildReport(header, [rec, passed], null, []);
    expect(report.totals).toMatchObject({ skipped: 1, pass: 1, fail: 0 });
    expect(renderSummary(report)).toContain(`- skipped, not run, ${REASON}: G`);
    expect(renderSummary(buildReport(header, [passed], null, [])).some((l) => l.startsWith('- skipped, not run'))).toBe(false);
    expect(roundStats({ guides: [{ ...rec, repeat: 2 }, { ...passed, repeat: 2 }], pending: [] })).toEqual({ rounds: 1, held: 1, streak: 1 });
  });
});

describe('run-guides.ts on parked guides only', () => {
  const dir = mkdtempSync(join(tmpdir(), 'parked-'));
  afterAll(() => rmSync(dir, { recursive: true, force: true }));
  const pbPath = join(dir, 'pb.json');
  writeFileSync(pbPath, JSON.stringify(pbOf([guideOf('G', [{ kill: RANDOM, need: 1 }]), guideOf('H', [{ talk: RANDOM }])])));

  // No --character and a server address nothing listens on: a run that tried to log in or open a session could not exit 4.
  const run = (out: string, ...select: string[]) => spawnSync(resolve('node_modules/.bin/tsx'), ['tools/playtest/run-guides.ts', '--playbook', pbPath, '--strict', '--out', join(dir, out), ...select], {
    encoding: 'utf8', timeout: 60_000, env: { ...process.env, AC_CHARACTER: '', AC_URL: '', AC_BASE: '', AC_BRIDGE: '' },
  });
  const reportOf = (out: string) => JSON.parse(readFileSync(join(dir, out, 'report.json'), 'utf8')) as { totals: { skipped: number; fail: number }; guides: Array<{ id: string; result: string; failure: { reason: string } }>; pending: string[] };

  for (const [name, select, ids] of [['--guide', ['--guide', 'G'], ['G']], ['--all', ['--all'], ['G', 'H']], ['--tier', ['--tier', 'A'], ['G', 'H']]] as const) {
    it(`${name}: exit 4 (all skipped), each listed with the reason`, () => {
      const r = run(name.slice(2), ...select);
      expect(r.stderr).toBe('');
      expect(r.status).toBe(4);
      const report = reportOf(name.slice(2));
      expect(report.guides.map((g) => [g.id, g.result, g.failure.reason])).toEqual(ids.map((id) => [id, 'skipped', REASON]));
      expect(report.totals).toMatchObject({ skipped: ids.length, fail: 0 });
      expect(r.stdout).toContain(`- skipped, not run, ${REASON}: ${ids.join(', ')}`);
    }, 90_000);
  }
});
