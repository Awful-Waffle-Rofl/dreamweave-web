/**
 * tools/playtest: a strict plan that walks only to targets that spawn at random spots (the playbook's `randomSpawns`) is PARKED. A run records
 * it `skipped` with the reason and never touches the character. A playbook without the key plans as before. Pure except the CLI cases, which run the real
 * run-guides.ts on a selection it can finish without a browser (every selected guide parked).
 */
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { runPlan, type ExecPorts } from '../tools/playtest/executor.ts';
import { parsePlaybook, playbookIssues, type Condition, type Guide, type Playbook, type PlaybookSpawn } from '../tools/playtest/playbook.ts';
import { parkedReason, planGuide, planLines } from '../tools/playtest/planner.ts';
import { sessionShares } from '../tools/playtest/run-guides.ts';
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
    expect(parkedOf({ kill: [FIXED, RANDOM], need: 1 })).toBeUndefined();
    expect(parkedOf({ hasItem: ITEM }, drops(RANDOM, FIXED))).toBeUndefined();   // a drop walks to all of them
    expect(parkedOf({ anyOf: [{ kill: FIXED, need: 1 }, { kill: RANDOM, need: 1 }] })).toBeUndefined();
  });

  it('it judges the walk the plan makes: a talk walks to its first NPC, whatever else it accepts', () => {
    expect(parkedOf({ talk: [RANDOM, FIXED] })).toBe(REASON);
  });

  const walkOf = (done: Condition): string[] => planGuide(pbOf([guideOf('G', [done])]), 'G', { strict: true }).steps[0].actions.flatMap((a) => (a.kind === 'shard' ? [a.verb] : a.kind === 'fight' ? [`fight ${a.creature}`] : []));
  const killRandom: Condition = { kill: RANDOM, need: 1 };
  const killFixed: Condition = { kill: FIXED, need: 1 };

  it('anyOf: an option with no hunt beats one with a hunt, in either order', () => {
    for (const anyOf of [[killRandom, killFixed], [killFixed, killRandom]]) {
      expect(parkedOf({ anyOf })).toBeUndefined();
      expect(walkOf({ anyOf })).toEqual([`navto npc ${FIXED}`, `fight ${FIXED}`]);
    }
  });

  it('anyOf: an option that cannot run does not beat a hunting one', () => {
    expect(parkedOf({ anyOf: [{ manual: 'x' } as unknown as Condition, killRandom] })).toBe(REASON);
    expect(parkedOf({ anyOf: [{ stamp: 'nobody-writes-this' }, killRandom] })).toBe(REASON);
  });

  it('anyOf: an option that needs a setup item does not beat a hunting one', () => {
    const fromRandom: Condition = { hasItem: ITEM };
    const unsourced: Condition = { hasItem: ITEM + 1 };
    for (const anyOf of [[fromRandom, unsourced], [unsourced, fromRandom]]) {
      expect(parkedOf({ anyOf }, drops(RANDOM))).toBe(REASON);
    }
  });

  it('a kill list whose first creature is random walks to the first one with a fixed place', () => {
    expect(walkOf({ kill: [RANDOM, NOWHERE, FIXED, NPC], need: 2 })).toEqual([`navto npc ${FIXED}`, `fight ${FIXED}`]);
    expect(parkedOf({ kill: [RANDOM, NOWHERE, FIXED], need: 2 })).toBeUndefined();
  });

  it('any other kill list plans as before: first creature not random, or none with a fixed place', () => {
    expect(walkOf({ kill: [NOWHERE, FIXED], need: 1 })).toEqual([`navto npc ${NOWHERE}`, `fight ${NOWHERE}`]);
    expect(walkOf({ kill: [RANDOM, NOWHERE], need: 1 })).toEqual([`navto npc ${RANDOM}`, `fight ${RANDOM}`]);
    expect(parkedOf({ kill: [RANDOM, NOWHERE], need: 1 })).toBe(REASON);
    const noKey = pbOf([guideOf('G', [{ kill: [RANDOM, FIXED], need: 1 }])]);
    delete noKey.randomSpawns;
    expect(planGuide(noKey, 'G', { strict: true }).steps[0].actions[0]).toMatchObject({ verb: `navto npc ${RANDOM}` });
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

// Resolved as a module, so a worktree that borrows its parent's node_modules finds it too.
const TSX = createRequire(import.meta.url).resolve('tsx/cli');

describe('run-guides.ts with parked guides', () => {
  const dir = mkdtempSync(join(tmpdir(), 'parked-'));
  afterAll(() => rmSync(dir, { recursive: true, force: true }));
  const pbPath = join(dir, 'pb.json');
  writeFileSync(pbPath, JSON.stringify(pbOf([guideOf('G', [{ kill: RANDOM, need: 1 }]), guideOf('H', [{ talk: RANDOM }]), guideOf('R', [{ kill: FIXED, need: 1 }]), guideOf('Z', [{ kill: RANDOM, need: 1 }, { stamp: 'nobody-writes-this' }])])));

  const onlyParkedPath = join(dir, 'parked-only.json');
  writeFileSync(onlyParkedPath, JSON.stringify(pbOf([guideOf('G', [{ kill: RANDOM, need: 1 }]), guideOf('H', [{ talk: RANDOM }])])));

  // No --character and a server address nothing listens on: a run that tried to log in or open a session could not exit 4.
  const runOn = (playbook: string, out: string, ...select: string[]) => spawnSync(process.execPath, [TSX, 'tools/playtest/run-guides.ts', '--playbook', playbook, '--strict', '--out', join(dir, out), ...select], {
    encoding: 'utf8', timeout: 60_000, env: { ...process.env, AC_CHARACTER: '', AC_URL: '', AC_BASE: '', AC_BRIDGE: '' },
  });
  const run = (out: string, ...select: string[]) => runOn(pbPath, out, ...select);
  const reportOf = (out: string) => JSON.parse(readFileSync(join(dir, out, 'report.json'), 'utf8')) as { server: { guidesSha: string | null }; totals: { skipped: number; fail: number }; guides: Array<{ id: string; result: string; failure: { reason: string } }>; pending: string[] };

  for (const [name, playbook, select, ids] of [
    ['--guide', pbPath, ['--guide', 'G'], ['G']], ['--list-like', pbPath, ['--guide', 'G,H,Z'], ['G', 'H', 'Z']],
    ['--all', onlyParkedPath, ['--all'], ['G', 'H']], ['--tier', onlyParkedPath, ['--tier', 'A'], ['G', 'H']],
  ] as const) {
    it(`${name}: exit 4 (all skipped), each listed with the reason`, () => {
      const r = runOn(playbook, name.slice(2), ...select);
      expect(r.stderr).toBe('');
      expect(r.status).toBe(4);
      const report = reportOf(name.slice(2));
      expect(report.guides.map((g) => [g.id, g.result, g.failure.reason])).toEqual(ids.map((id) => [id, 'skipped', REASON]));
      expect(report.totals).toMatchObject({ skipped: ids.length, fail: 0 });
      expect(r.stdout).toContain(`- skipped, not run, ${REASON}: ${ids.join(', ')}`);
    }, 90_000);
  }

  it('--resume: the earlier report is loaded and its records are kept, one per guide', () => {
    expect(run('first', '--guide', 'G').status).toBe(4);
    const first = JSON.parse(readFileSync(join(dir, 'first', 'report.json'), 'utf8'));
    // What an older client left: a record of another guide, and a real run of G itself.
    first.guides = [{ ...first.guides[0], result: 'fail', parked: undefined, failure: { step: 's0', reason: 'old run', dumpDir: null } }, { ...first.guides[0], id: 'R', result: 'pass', parked: undefined, failure: null }];
    first.server.guidesSha = 'abc';
    const prior = join(dir, 'prior.json');
    writeFileSync(prior, JSON.stringify(first));
    const r = run('resumed', '--guide', 'G,H', '--resume', prior);
    expect(r.stderr).toBe('');
    expect(r.status).toBe(1);   // the kept failure still counts
    const report = reportOf('resumed');
    expect(report.guides.map((g) => [g.id, g.result])).toEqual([['G', 'fail'], ['R', 'pass'], ['H', 'skipped']]);
    expect(report.server.guidesSha).toBe('abc');
  }, 90_000);

  it('--resume: a report of another playbook or mode is refused and nothing is written', () => {
    const prior = join(dir, 'other.json');
    expect(run('seed', '--guide', 'G').status).toBe(4);
    const seed = JSON.parse(readFileSync(join(dir, 'seed', 'report.json'), 'utf8'));
    seed.server.playbookSha = 'ffffffffffffffff';
    writeFileSync(prior, JSON.stringify(seed));
    const r = run('refused', '--guide', 'G', '--resume', prior);
    expect(r.status).toBe(2);
    expect(r.stderr).toContain('do not describe these guides');
    expect(() => reportOf('refused')).toThrow();
  }, 90_000);

  it('--sessions counts only the guides that will run', () => {
    const r = run('sessions', '--guide', 'G,H,R', '--sessions', '3');
    expect(r.stdout).toContain('--sessions 3: only 1 session opened');
    expect(r.stderr).toContain('--character (or AC_CHARACTER) is required');   // one session: no AC_ACCOUNT_2 asked for
    expect(r.status).toBe(2);
  }, 90_000);

  it('the sessions share the guides that will run; the parked ones are only recorded, by the first', () => {
    const plans = ['G', 'P', 'H', 'Q', 'I'].map((guideId) => ({ guideId, ...(guideId === 'P' || guideId === 'Q' ? { parked: REASON } : {}) }));
    expect(sessionShares(plans, 2)).toEqual([['G', 'I', 'P', 'Q'], ['H']]);
    expect(sessionShares(plans.filter((p) => p.parked === undefined), 2)).toEqual([['G', 'I'], ['H']]);
  });

  it('--plan-only marks parked guides in the table and keeps their gap', () => {
    const r = run('plan', '--guide', 'G,R,Z', '--plan-only');
    const lines = r.stdout.split('\n');
    const row = (id: string): string[] => lines.find((l) => l.startsWith(`${id} `) && !l.includes('tier='))!.split(/\s+/);
    expect(lines.find((l) => l.startsWith('guide '))).toMatch(/\bparked$/);
    expect(row('G').at(-1)).toBe('parked');
    expect(row('R').at(-1)).not.toBe('parked');
    expect(row('Z').slice(2, 3)).toEqual(['partial-gap']);
    expect(row('Z').at(-1)).toBe('parked');
    expect(lines).toContain('parked (not run): 2, of them partial-gap: 1');
  }, 90_000);
});
