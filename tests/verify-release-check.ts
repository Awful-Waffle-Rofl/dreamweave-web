// The release check's pure logic (tools/playtest/release/lib.ts, cases/route.ts): status rules, restores, dialog pick, line matching.
// Fakes only: the clock advances itself, so nothing waits.
import { describe, expect, it } from 'vitest';
import { recall } from '../tools/playtest/release/cases/common.ts';
import { CASES } from '../tools/playtest/release/cases/index.ts';
import { hasRealmFix, places, record, runQ6, serverCommit, type Q6Game } from '../tools/playtest/release/cases/q6.ts';
import { judgeLevelLimit } from '../tools/playtest/release/cases/q7.ts';
import { checkRoute, type RouteStep } from '../tools/playtest/release/cases/route.ts';
import {
  Blocked, caseStatus, exitCode, firstMatch, ReleaseClient, runCase, selectCases,
  resetClient, resolveSpecs, RESTORE_LIMIT_MS, summaryMarkdown, buildReport, withNotRun, type CaseContext, type CaseResult, type ClientPort, type Clock, type Deadline, type Dialog, type ReleaseCase, type ResolvedSpec,
} from '../tools/playtest/release/lib.ts';
import { CRASHED, FIRST_TRY_MS, OpenFailed, openWithRetry, refusalOf, SECOND_TRY_MS, type PageState, type Tried } from '../tools/playtest/release/open.ts';
import { refuseBusyPort, slotVitePort } from '../tools/playtest/release/port.ts';
import { prepareClients } from '../tools/playtest/release/prepare.ts';
import { pickReady, readReady, type ReadyCharacter } from '../tools/playtest/release/ready.ts';

function fakeClock(): Clock {
  let t = 0;
  return { now: () => t, sleep: async (ms) => { t += ms; } };
}

function fakePort(role: 'staff' | 'plain', state: { dialogs: Dialog[]; lines: string[]; pressed: string[] } = { dialogs: [], lines: [], pressed: [] }): ClientPort {
  return {
    role, name: role,
    agent: { peace: async () => ({ ok: true, text: '' }) } as unknown as ClientPort['agent'],
    mark: async () => state.lines.length,
    // As the page gives them: each line behind its channel.
    linesSince: async (mark) => state.lines.slice(mark).map((l) => `(system) ${l}`),
    sendRaw: async (text) => { state.lines.push(`echo ${text}`); },
    self: async () => ({ guid: 1, name: role, level: 1, cell: 0, dead: false, combatMode: 'peace' }),
    inventory: async () => [],
    dialogs: async () => [...state.dialogs],
    press: async (button) => { state.pressed.push(button); state.dialogs.pop(); return true; },
    evaluate: async <T,>() => undefined as T,
    screenshot: async () => {},
  };
}

const provider = { open: async (spec: ResolvedSpec) => fakePort(spec.role), done: async () => {} };
const at: Deadline = (_ms, fn) => fn();
const kase = (run: ReleaseCase['run']): ReleaseCase => ({ id: 'T-1', title: 't', needs: { clients: ['staff'] }, timeLimitS: 1, run });

describe('release check status rules', () => {
  const pass = { label: 'a', state: 'pass' as const, evidence: '' };
  it('fail beats blocked, and nothing checked or skipped is never a pass', () => {
    expect(caseStatus([{ ...pass, state: 'fail' }], 'stopped').status).toBe('fail');
    expect(caseStatus([pass], 'stopped').status).toBe('blocked');
    expect(caseStatus([], null).status).toBe('blocked');
    expect(caseStatus([pass, { ...pass, state: 'blocked' }], null).status).toBe('blocked');
    expect(caseStatus([pass], null).status).toBe('pass');
  });
  it('exit codes', () => {
    const r = (status: CaseResult['status']) => ({ status }) as CaseResult;
    expect(exitCode([r('pass')])).toBe(0);
    expect(exitCode([r('blocked'), r('fail')])).toBe(1);
    expect(exitCode([])).toBe(2);
    expect(exitCode([r('pass'), r('blocked')])).toBe(3);
  });
});

describe('release check runner', () => {
  it('runs restores in reverse order, also after a throw', async () => {
    const order: string[] = [];
    const result = await runCase(kase(async (ctx) => {
      ctx.restore('one', async () => { order.push('one'); });
      ctx.restore('two', async () => { order.push('two'); throw new Error('boom'); });
      ctx.check('start', true, 'x');
      throw new Error('mid-case');
    }), { provider, deadline: at, clock: fakeClock() });
    expect(order).toEqual(['two', 'one']);
    expect(result.status).toBe('blocked');
    expect(result.reason).toContain('mid-case');
    expect(result.restoreErrors).toEqual(['two: boom']);
  });
  it('a case out of time is blocked, its client stops, and the restore still drives the game', async () => {
    let first = true;
    const late: Deadline = async (_ms, fn, onDeadline) => {
      if (!first) return fn();
      first = false;
      await fn();
      return onDeadline();
    };
    let held: ReleaseClient | null = null;
    let restored: string[] = [];
    const result = await runCase(kase(async (ctx) => {
      held = ctx.staff;
      ctx.check('start', true, 'x');
      ctx.restore('say', async (c) => { restored = await c.staff.send('bye', { until: /bye/ }); });
    }), { provider, deadline: late, clock: fakeClock() });
    expect(result.status).toBe('blocked');
    expect(restored).toEqual(['echo bye']);
    expect(() => held!.mark()).toThrow(Blocked);
  });
  it('a role the case did not ask for is blocked', async () => {
    const result = await runCase(kase(async (ctx) => { await ctx.plain.self(); }), { provider, deadline: at, clock: fakeClock() });
    expect(result.status).toBe('blocked');
    expect(result.reason).toContain('plain');
  });
});

describe('release check waiting', () => {
  it('answers the next dialog with its own spelling of the button, and blocks without it', async () => {
    const state = { dialogs: [{ text: 'first?', buttons: ['Yes', 'No'] }], lines: [], pressed: [] as string[] };
    const c = new ReleaseClient(fakePort('plain', state), fakeClock());
    expect(await c.answerDialog('yes')).toBe('first?');
    expect(state.pressed).toEqual(['Yes']);
    state.dialogs.push({ text: 'second?', buttons: ['OK'] });
    await expect(c.answerDialog('Yes', { after: 'first?' })).rejects.toThrow(Blocked);
    state.dialogs.length = 0;
    await expect(c.answerDialog('Yes', { timeoutMs: 500 })).rejects.toThrow('no dialog opened');
  });
  it('matches lines, also with a global regex, and gives up after the limit', async () => {
    const re = /mule/g;
    expect(firstMatch(['a mule', 'a mule'], re)).toBe('a mule');
    expect(firstMatch(['x', 'a mule'], re)).toBe('a mule');
    const c = new ReleaseClient(fakePort('staff'), fakeClock());
    expect((await c.waitLine(/never/, 0, 1000)).line).toBeNull();
    expect(await c.send('hello')).toEqual(['echo hello']);
  });
});

/** Landblock 0x0159 is the test's dungeon; everything else is on the map. */
const dungeons = (lb: number): boolean => lb === 0x0159;

describe('release check cases', () => {
  it('has unique ids, sorted, and every plain case names staff first', () => {
    const ids = CASES.map((c) => c.id);
    const key = (id: string) => id.replace(/-(\d+)$/, (_m, n: string) => `-${n.padStart(3, '0')}`);
    expect(new Set(ids).size).toBe(ids.length);
    expect(ids.map(key)).toEqual(ids.map(key).sort());
    for (const c of CASES) {
      const specs = resolveSpecs(c.needs.clients ?? []);
      if (specs.some((s) => s.role === 'plain')) expect(specs[0]?.role).toBe('staff');
    }
    expect(selectCases(CASES, 'q-7,C-2').map((c) => c.id)).toEqual(['C-2', 'Q-7']);
    expect(() => selectCases(CASES, 'Z-9')).toThrow('Z-9');
  });
  it('compares the last outdoor point of a route with the named place', () => {
    // 32.4S, 12.7E as landblock 0x95??: global = (coordinate + 101.95) * 240.
    const gx = (12.7 + 101.95) * 240;
    const gy = (-32.4 + 101.95) * 240;
    const lbx = Math.floor(gx / 192);
    const lby = Math.floor(gy / 192);
    const cell = ((lbx << 24) | (lby << 16) | 1) >>> 0;
    const portal: RouteStep = { cell, x: gx - lbx * 192, y: gy - lby * 192, z: 0, toCell: 0x01590100, toX: 0, toY: 0, toZ: 0, label: 'Take Shops', distance: 0 };
    expect(checkRoute([portal], { at: '32.4S, 12.7E' }, dungeons).ok).toBe(true);
    expect(checkRoute([portal], { at: '32.4S, 13.7E' }, dungeons).ok).toBe(false);
    expect(checkRoute([portal], { endsIn: 0x0159 }, dungeons).ok).toBe(true);
    expect(checkRoute([], { endsIn: 0x0159 }, dungeons).ok).toBe(false);
    // A portal inside a building (an indoor cell at a real map position) is the place; a dungeon cell far off the map is not.
    const town: RouteStep = { ...portal, x: portal.x + 500, toCell: 0, label: 'Take Portal' };
    const inBuilding: RouteStep = { ...portal, cell: (cell & 0xffff0000 | 0x0102) >>> 0, label: 'Take Shops' };
    const inDungeon: RouteStep = { ...portal, cell: 0x01590100, x: 10, y: -20, toCell: 0, label: 'Find it' };
    expect(checkRoute([town, inBuilding, inDungeon], { at: '32.4S, 12.7E' }, dungeons).ok).toBe(true);
    // The server's own lengths decide the walks: a lone walk of 26 km ends at the right spot and is still no route to it.
    const walk: RouteStep = { ...portal, toCell: 0, label: 'Walk to it', distance: 26_000 };
    const at = { at: '32.4S, 12.7E' };
    expect(checkRoute([walk], at, dungeons).ok).toBe(false);
    expect(checkRoute([walk], at, dungeons).evidence).toContain('final walk 26.00 km');
    expect(checkRoute([{ ...walk, distance: 2000 }], at, dungeons).ok).toBe(true);
    expect(checkRoute([{ ...walk, distance: undefined }], at, dungeons).ok).toBe(false);
    expect(checkRoute([{ ...portal, distance: 26_000 }, { ...walk, distance: 100 }], at, dungeons).ok).toBe(false);
  });
});

describe('a recall', () => {
  const ctx = { require: (ok: unknown, why: string) => { if (!ok) throw new Blocked(why); } } as unknown as CaseContext;
  const PORTAL = 'In Portal Space - Please Wait...';
  /** A client at `cell`. Each `/mp` takes the next answer; `lands` says after which send a recall lands, as the wait for it begins. */
  const client = (cell: number, answers: string[][], lands: { during?: number; after?: boolean } = { after: true }) => {
    const log: string[] = [];
    const sent: string[] = [];
    const land = (): void => { log.push(PORTAL); cell = 0x01f50224; };
    const c = {
      self: async () => ({ cell }), mark: async () => log.length, sleep: async () => undefined,
      send: async (command: string) => { sent.push(command); const a = answers.shift() ?? []; log.push(...a); if (lands.during === sent.length) land(); return a; },
      waitLine: async (re: RegExp, since: number) => { if (lands.after) land(); const lines = log.slice(since); return { line: lines.find((l) => re.test(l)) ?? null, lines }; },
      waitFor: async (probe: () => Promise<unknown>) => { if (lands.after) land(); return (await probe()) || null; },
    } as unknown as ReleaseClient;
    return { c, sent };
  };
  const BUSY = ["You're too busy!"];

  it('is asked again while the character is too busy', async () => {
    const { c, sent } = client(0xa9b40019, [BUSY, BUSY, []]);
    await expect(recall(ctx, c, '/mp', 0x01f5)).resolves.toBeUndefined();
    expect(sent).toHaveLength(3);
  });
  it('from inside the same landblock waits for the portal space, not for the landblock it is already in', async () => {
    await expect(recall(ctx, client(0x01f5015d, [[]]).c, '/mp', 0x01f5)).resolves.toBeUndefined();
    await expect(recall(ctx, client(0x01f5015d, [[]], {}).c, '/mp', 0x01f5)).rejects.toThrow('did not happen');
  });
  it('goes to the Marketplace first when /dn is asked from inside its own landblock, where the server refuses it', async () => {
    const { c, sent } = client(0x00070134, [[], []]);
    await recall(ctx, c, '/dn', 0x0007).catch(() => undefined); // the fake only ever lands in the Marketplace
    expect(sent.slice(0, 2)).toEqual(['/mp', '/dn']);
  });
  it('does not take the landing of an earlier recall for its own', async () => {
    // Outside and too busy: the earlier recall lands during the first send, the second send starts a new one that has not landed yet.
    await expect(recall(ctx, client(0xa9b40019, [BUSY, []], { during: 1 }).c, '/mp', 0x01f5)).rejects.toThrow('did not happen');
    await expect(recall(ctx, client(0x01f5015d, [[]], { during: 1 }).c, '/mp', 0x01f5)).rejects.toThrow('did not happen');
  });
});

describe('release check client options', () => {
  const ready = (key: string, access: number, level: number, mule = false): ReadyCharacter => ({ key, account: key, password: key, name: key, access, level, mule });

  it('names the clients in order and refuses a need that cannot be met', () => {
    expect(resolveSpecs(['staff', 'staff', 'plain', { role: 'plain', level: 50 }]).map((s) => s.as)).toEqual(['staff', 'staff2', 'plain', 'plain2']);
    expect(() => resolveSpecs(['staff', { role: 'plain', as: 'staff' }])).toThrow(Blocked);
    expect(() => resolveSpecs([{ role: 'plain', level: 50 }])).toThrow('staff client');
    expect(() => resolveSpecs(['staff', { role: 'plain', mule: true, level: 80 }])).toThrow('50 or below');
    expect(() => resolveSpecs(['staff', { role: 'plain', allegianceWith: 'boss' }])).toThrow('boss');
    expect(() => resolveSpecs(['staff', { role: 'plain', level: 80, maxLevel: 50 }])).toThrow('maxLevel 50');
  });

  it('hands out a ready character: mule only when asked, the lowest level that is high enough, staff by access', () => {
    const pool = [ready('admin', 5, 275), ready('p80', 0, 80), ready('p10', 0, 10), ready('mule', 0, 50, true)];
    expect(pickReady(pool, { role: 'staff', as: 'staff' })?.key).toBe('admin');
    expect(pickReady(pool, { role: 'plain', as: 'plain' })?.key).toBe('p10');
    expect(pickReady(pool, { role: 'plain', as: 'plain', level: 50 })?.key).toBe('p80');
    expect(pickReady(pool, { role: 'plain', as: 'plain', mule: true })?.key).toBe('mule');
    expect(pickReady(pool, { role: 'plain', as: 'plain', level: 200 })).toBeNull();
    expect(pickReady(pool, { role: 'plain', as: 'plain', maxLevel: 50 })?.key).toBe('p10');
    expect(pickReady(pool.filter((c) => c.key !== 'p10'), { role: 'plain', as: 'plain', maxLevel: 50 })).toBeNull(); // p80 cannot become a mule
    expect(readReady(undefined, () => { throw new Error('not read'); })).toEqual([]);
    expect(readReady('f', () => JSON.stringify({ characters: [ready('a', 0, 1), { key: 'broken' }] })).map((c) => c.key)).toEqual(['a']);
    expect(() => readReady('f', () => '{}')).toThrow('characters');
  });

  it('gives each browser slot its own page port, the same on every PC', () => {
    expect(slotVitePort('http://127.0.0.1:9401')).toBe(3300);
    expect(slotVitePort('http://127.0.0.1:9502')).toBe(3301);
    expect(slotVitePort('http://127.0.0.1:9400')).toBe(3290);
    expect(slotVitePort(undefined)).toBe(3251);
  });

  /** A world where `@grantxp` raises the level and the oath is accepted only when `accepts`. */
  function world(accepts: boolean) {
    const sent: string[] = [];
    const state = { level: 1, dialogs: [] as Dialog[], sworn: '' };
    const open = async (spec: ResolvedSpec): Promise<ClientPort> => {
      const seen = { dialogs: [] as Dialog[], lines: [] as string[], pressed: [] as string[] };
      const port = fakePort(spec.role, seen);
      const name = spec.as;
      let recalling = false;
      return {
        ...port, name,
        self: async () => ({ guid: 1, name, level: spec.role === 'plain' ? state.level : 275, cell: 0x01f50100, dead: false, combatMode: 'peace' }),
        sendRaw: async (text) => { sent.push(text); if (text.startsWith('@grantxp')) state.level = 50; if (text === '/mp') recalling = true; },
        // The recall lands only after the command's own answer, as in the game.
        mark: async () => { const at = seen.lines.length; if (recalling) { recalling = false; seen.lines.push('In Portal Space - Please Wait...'); } return at; },
        dialogs: async () => (spec.as === 'plain' ? [...state.dialogs] : []),
        press: async () => { state.dialogs.pop(); if (accepts) state.sworn = 'plain'; return true; },
        evaluate: async <T,>(js: string) => {
          if (js.includes('swearAllegiance')) { state.dialogs.push({ text: 'swear?', buttons: ['Yes', 'No'] }); return { ok: true, message: '' } as T; }
          return (js.includes('allegiance()') ? `patron: ${state.sworn}` : undefined) as T;
        },
      };
    };
    return { sent, open };
  }
  const needs: ReleaseCase['needs'] = { clients: ['staff', { role: 'plain', level: 50 }, { role: 'plain', as: 'vassal', allegianceWith: 'plain' }] };
  const run = (w: ReturnType<typeof world>) => {
    const clock = fakeClock();
    return runCase({ id: 'T-2', title: 't', needs, timeLimitS: 1, run: async (ctx: CaseContext) => { ctx.check('ran', true, `${ctx.plains.length} plain`); } }, {
      provider: { open: w.open, done: async () => {} }, deadline: at, clock,
      prepare: (ctx, specs) => prepareClients(ctx, specs, { xpForLevel: async () => 123n }),
    });
  };

  it('raises the level with @grantxp and swears the vassal before the case runs', async () => {
    const w = world(true);
    const result = await run(w);
    expect(w.sent.filter((t) => t.startsWith('@grantxp'))).toEqual(['@grantxp plain 123']);
    expect(result.status).toBe('pass');
  });

  it('a preparation that does not take blocks the case before it runs', async () => {
    const result = await run(world(false));
    expect(result.status).toBe('blocked');
    expect(result.reason).toContain('not sworn');
    expect(result.checks).toEqual([]);
  });
});

describe('release check never says pass wrongly', () => {
  it('gives a case the chat line without its channel', async () => {
    const state = { dialogs: [], lines: ['1/3 Take Trap Door'], pressed: [] };
    const c = new ReleaseClient(fakePort('plain', state), fakeClock());
    expect(await c.linesSince(0)).toEqual(['1/3 Take Trap Door']);
    expect((await c.waitLine(/^1\/3 /, 0, 500)).line).toBe('1/3 Take Trap Door');
    expect(await c.send('x', { until: /^echo x/ })).toEqual(['echo x']);
  });

  it('reports every selected case, the unrun ones as blocked', () => {
    const two = [kase(async () => {}), { ...kase(async () => {}), id: 'T-9' }];
    const first = { id: 'T-1', title: 't', status: 'pass', reason: null, checks: [], restoreErrors: [], forPerson: [], artifacts: [], durationMs: 1 } as CaseResult;
    expect(withNotRun(two, []).map((r) => [r.id, r.status, r.reason])).toEqual([['T-1', 'blocked', 'not run'], ['T-9', 'blocked', 'not run']]);
    expect(exitCode(withNotRun(two, []))).toBe(3);
    expect(exitCode(withNotRun(two, [first]))).toBe(3);
  });

  it('does not pass a run whose restore failed, and marks the row', async () => {
    const result = await runCase(kase(async (ctx) => {
      ctx.check('ok', true, 'x');
      ctx.person('look at it');
      ctx.restore('vendor', async () => { throw new Error('still there'); });
    }), { provider, deadline: at, clock: fakeClock() });
    expect(result.status).toBe('pass');
    expect(exitCode([result])).toBe(3);
    const table = summaryMarkdown(buildReport({ startedAt: 's', clientCommit: 'c', serverBuild: 'b' }, [result]));
    expect(table).toContain('| T-1 | PASS + RESTORE PROBLEM + FOR A PERSON |');
  });

  it('takes no check from a case whose time is up', async () => {
    let release = (): void => {};
    const gate = new Promise<void>((r) => { release = r; });
    let work: Promise<unknown> = Promise.resolve();
    let first = true;
    const late: Deadline = async (_ms, fn, onDeadline) => {
      if (!first) return fn();
      first = false;
      work = fn();
      return onDeadline();
    };
    const result = await runCase(kase(async (ctx) => { await gate; ctx.check('too late', true, 'x'); ctx.skip('too late', 'y'); }), { provider, deadline: late, clock: fakeClock() });
    release();
    await work;
    expect(result.checks).toEqual([]);
    expect(result.status).toBe('blocked');
  });

  it('refuses a port something else already serves', async () => {
    // Only 3300 is busy: a helper that moved on to the next port would pass this one silently.
    await expect(refuseBusyPort(3300, async (p) => p !== 3300)).rejects.toThrow('3300');
    await expect(refuseBusyPort(3300, async () => true)).resolves.toBeUndefined();
  });
});

describe('release check known faults', () => {
  it('a known fault is listed and marked but does not decide the status', async () => {
    const result = await runCase(kase(async (ctx) => { ctx.check('town', true, 'x'); ctx.known('marketplace: no route'); }), { provider, deadline: at, clock: fakeClock() });
    expect(result.status).toBe('pass');
    const text = summaryMarkdown(buildReport({ startedAt: 's', clientCommit: 'c', serverBuild: 'b' }, [result]));
    expect(text).toContain('| T-1 | PASS + KNOWN FAULT |');
    expect(text).toContain('- KNOWN FAULT: marketplace: no route');
  });
});

describe('release check Q-7 level control', () => {
  const xp = async (level: number): Promise<bigint> => BigInt(level);
  const control = async (levelAfter: number): Promise<CaseResult> => {
    const leveled = {
      ...provider,
      open: async (spec: ResolvedSpec) => ({ ...fakePort(spec.role), self: async () => ({ guid: 1, name: spec.role, level: levelAfter, cell: 0, dead: false, combatMode: 'peace' }) }),
    };
    return runCase({ ...kase((ctx) => judgeLevelLimit(ctx, 'limit', 50, ['No route found.'], async () => ['1/2 Take Portal'], xp)), needs: { clients: ['staff', 'plain'] } }, { provider: leveled, deadline: at, clock: fakeClock() });
  };

  it('judges nothing when the level stays 50', async () => {
    const result = await control(50);
    expect(result.status).toBe('blocked');
    expect(result.checks.map((c) => c.state)).toEqual(['blocked']);
    expect(result.checks[0]!.evidence).toContain('it is level 50');
  });

  it('passes with a control that reached the level, and names that level', async () => {
    const result = await control(160);
    expect(result.status).toBe('pass');
    expect(result.checks[0]!.evidence).toContain('control at level 160');
  });
});

describe('release check Q-6 known fault', () => {
  const cell = 0x01590100;
  const step = (distance: number): RouteStep => ({ cell: 0xa9b40019, x: 84, y: 7.1, z: 94, toCell: 0, toX: 0, toY: 0, toZ: 0, label: 'Walk', distance });
  const recorded = async (decides: boolean, got: { steps: RouteStep[] | null; why: string; refused: boolean }): Promise<string[]> => {
    const seen: string[] = [];
    await record({
      check: (_l, ok) => { seen.push(ok ? 'pass' : 'fail'); },
      known: () => { seen.push('known'); },
      skip: () => { seen.push('skip'); },
      person: () => { seen.push('person'); },
    }, 'q', decides, got, { endsIn: cell >>> 16 }, dungeons, 'realm', async () => '');
    return seen;
  };

  it('puts only a refusal or a far last walk down to the fault in the half that does not decide', async () => {
    const refused = { steps: null, why: 'no route', refused: true };
    const silent = { steps: null, why: 'no answer', refused: false };
    expect(await recorded(false, refused)).toEqual(['known']);
    expect(await recorded(false, { steps: [step(26_000)], why: '', refused: false })).toEqual(['known']);
    expect(await recorded(false, { steps: [step(20)], why: '', refused: false })).toEqual(['fail']);
    expect(await recorded(false, silent)).toEqual(['person']);
    expect(await recorded(true, refused)).toEqual(['fail']);
    expect(await recorded(true, silent)).toEqual(['skip']);
    expect(await recorded(true, { steps: [step(26_000)], why: '', refused: false })).toEqual(['fail']);
  });
});

describe('release check Q-6 server build', () => {
  const decides = (env: Record<string, string>, argv: string[]): boolean[] => places(hasRealmFix(serverCommit(env, argv))).map((p) => p.decides);

  it('lets the Marketplace half decide only on a server that has the fix', () => {
    expect(decides({ AC_REALM_BUILD: 'f7f7ecd5e9f6526acf6fb9e2206b1799769c89db' }, [])).toEqual([true, true]);
    expect(decides({}, ['--server-build', 'f7f7ecd5e'])).toEqual([true, true]);
    expect(decides({ AC_REALM_BUILD: 'aa9d936aed843c9d520e8c95ec09b43f880d0f4b' }, [])).toEqual([false, true]);
    expect(decides({}, ['--server-build', '70886d7c5'])).toEqual([false, true]);
  });

  it('keeps the known fault when no build is named, and believes the server over the command', () => {
    expect(decides({}, [])).toEqual([false, true]);
    expect(decides({}, ['--server-build', 'unknown'])).toEqual([false, true]);
    expect(decides({ AC_REALM_BUILD: 'aa9d936aed843c9d520e8c95ec09b43f880d0f4b' }, ['--server-build', 'f7f7ecd5e'])).toEqual([false, true]);
  });
});

describe('release check Q-6 wiring', () => {
  const NOT_NAMED = 'server build not named: the Marketplace half did not decide; pass --server-build <commit>';
  // Every quest is answered with one walk of 26 km: a fail where the place decides, the known fault where it does not.
  const run = async (build: string | undefined): Promise<CaseResult> => {
    let realm = -1;
    const step: RouteStep = { cell: 0xa9b40019, x: 84, y: 7.1, z: 94, toCell: 0, toX: 0, toY: 0, toZ: 0, label: 'Walk', distance: 26_000 };
    const game: Q6Game = {
      go: async (_ctx, place) => { realm = place.realm; },
      realm: async () => `[REALM] id=${realm} inst=0`,
      ask: async () => ({ steps: [step], why: '', refused: false }),
      said: async () => '',
    };
    const before = process.env.AC_REALM_BUILD;
    if (build === undefined) delete process.env.AC_REALM_BUILD; else process.env.AC_REALM_BUILD = build;
    try {
      return await runCase({ ...kase((ctx) => runQ6(ctx, game)), needs: { clients: ['staff', 'plain'] } }, { provider, deadline: at, clock: fakeClock() });
    } finally {
      if (before === undefined) delete process.env.AC_REALM_BUILD; else process.env.AC_REALM_BUILD = before;
    }
  };
  const marketplace = (r: CaseResult): number => r.checks.filter((c) => c.label.includes('Marketplace')).length;

  it('says in the report that no build was named, in the note and in each known-fault line', async () => {
    const result = await run(undefined);
    expect(marketplace(result)).toBe(0);
    expect(result.forPerson).toContain(NOT_NAMED);
    expect(result.knownFaults!.length).toBeGreaterThan(0);
    expect(result.knownFaults!.filter((k) => !k.includes('server build not named'))).toEqual([]);
    const text = summaryMarkdown(buildReport({ startedAt: 's', clientCommit: 'c', serverBuild: 'b' }, [result]));
    expect(text).toContain(NOT_NAMED);
  });

  it('names an old build in the known-fault lines', async () => {
    const result = await run('aa9d936ae');
    expect(marketplace(result)).toBe(0);
    expect(result.forPerson).not.toContain(NOT_NAMED);
    expect(result.knownFaults![0]).toContain('server build aa9d936ae');
  });

  it('lets the Marketplace half decide when the case runs on a server with the fix', async () => {
    const result = await run('f7f7ecd5e9f6526acf6fb9e2206b1799769c89db');
    expect(marketplace(result)).toBeGreaterThan(0);
    expect(result.knownFaults ?? []).toEqual([]);
  });
});

describe('release check restores that load a page or log out', () => {
  it('gives a restore its own time limit, else the usual one', async () => {
    const limits: number[] = [];
    const record: Deadline = (ms, fn) => { limits.push(ms); return fn(); };
    await runCase(kase(async (ctx) => {
      ctx.restore('long', async () => {}, 210_000);
      ctx.restore('usual', async () => {});
      ctx.check('start', true, 'x');
    }), { provider, deadline: record, clock: fakeClock() });
    const at210 = limits.indexOf(210_000);
    expect(at210).toBeGreaterThan(0);
    // Restores run last first: the usual one comes right before the long one.
    expect(limits[at210 - 1]).toBe(RESTORE_LIMIT_MS);
  });
  it('does not reset a character the case logged out, and reports no problem for it', async () => {
    const port = { ...fakePort('staff'), self: async () => { throw new Error('not in the world'); } };
    port.evaluate = (async (js: string) => (js.includes('currentScreen') ? 'character-select' : undefined)) as ClientPort['evaluate'];
    const client = new ReleaseClient(port, fakeClock());
    await expect(resetClient(client)).rejects.toThrow('not in the world');
    await client.logOut();
    expect(port.gone).toBe(true);
    expect(await resetClient(client)).toEqual([]);
  });
  it('says so when the logout never reaches character select', async () => {
    const port = fakePort('staff');
    port.evaluate = (async () => 'game') as ClientPort['evaluate'];
    await expect(new ReleaseClient(port, fakeClock()).logOut()).rejects.toThrow('did not reach character select');
  });
});

describe('release check second try to open a client', () => {
  const hung: PageState = { screen: 'undefined', visibility: 'hidden', connecting: false, characters: false, chargen: false, disconnected: '', dialogs: [] };
  // A stand-in page: one entry per try, 'up' or what the page showed when the wait ran out.
  const standIn = (...tries: Array<'up' | { state: PageState | null; console: string[] }>) => {
    const seen = { waits: [] as number[], closed: 0 };
    const attempt = async (_n: 1 | 2, worldMs: number): Promise<Tried<string>> => {
      seen.waits.push(worldMs);
      const t = tries[seen.waits.length - 1]!;
      return t === 'up' ? { ok: true, value: 'port' } : { ok: false, ...t, files: ['shot.png'], close: async () => { seen.closed++; } };
    };
    return { seen, attempt };
  };
  const hang = { state: hung, console: ['console.log: [dw] booting'] };

  it('opens once more after a hang, and says so with what the page showed', async () => {
    const p = standIn(hang, 'up');
    const got = await openWithRetry('the ready-made client plain10', p.attempt);
    expect(got.value).toBe('port');
    expect(p.seen).toEqual({ waits: [FIRST_TRY_MS, SECOND_TRY_MS], closed: 1 });
    expect(got.notes.map((n) => n.text)).toEqual([
      'the ready-made client plain10: try 1 did not reach the world in 120 s (screen undefined, tab hidden)',
      'the ready-made client plain10 opened on the second try',
    ]);
    expect(got.notes[0]).toMatchObject({ console: hang.console, files: ['shot.png'] });
  });

  it('gives up after two hangs', async () => {
    const p = standIn(hang, hang);
    const failed = await openWithRetry('c', p.attempt).catch((e: unknown) => e as OpenFailed);
    expect(failed).toBeInstanceOf(OpenFailed);
    expect((failed as OpenFailed).message).toContain('either try');
    expect((failed as OpenFailed).notes).toHaveLength(2);
    expect(p.seen.closed).toBe(2);
  });

  it('does not retry a refusal by the server, and shows its words', async () => {
    const line = 'console.warn: [AC] ACE: connection failure ID_ConnectionError_PlayerAlreadyLoggedOn: "That account is in use."';
    const p = standIn({ state: { ...hung, screen: 'disconnected' }, console: [line] }, 'up');
    await expect(openWithRetry('c', p.attempt)).rejects.toThrow('That account is in use.');
    expect(p.seen.waits).toEqual([FIRST_TRY_MS]);
  });

  it('tells a server answer from a hang', () => {
    expect(refusalOf(hung, [])).toBeNull();
    expect(refusalOf(null, [])).toBeNull();
    expect(refusalOf({ ...hung, screen: 'disconnected', disconnected: 'Your account name or password is wrong.' }, [])).toContain('password is wrong');
    expect(refusalOf({ ...hung, dialogs: [{ text: 'Character error', buttons: ['OK'] }] }, [])).toBe('Character error');
    expect(refusalOf({ ...hung, characters: true }, [])).toContain('character select');
    expect(refusalOf({ ...hung, chargen: true }, [])).toContain('creation');
    expect(refusalOf({ ...hung, screen: 'game' }, [])).toContain('in the game');
    // Nothing came back at all: the client's own notice is not the server refusing.
    const silent = 'console.warn: [AC] ACE: connection failure ID_NetError_CantSocket: "Cannot connect"';
    expect(refusalOf({ ...hung, screen: 'disconnected', disconnected: 'Cannot connect' }, [silent])).toBeNull();
  });

  it('retries a client stuck on a wait dialog, which has no button', async () => {
    const waiting = { ...hung, screen: 'character-select', connecting: true, dialogs: [{ text: 'Please Wait', buttons: [] }, { text: 'Entering World', buttons: [] }] };
    expect(refusalOf(waiting, [])).toBeNull();
    const p = standIn({ state: waiting, console: [] }, 'up');
    await expect(openWithRetry('c', p.attempt)).resolves.toMatchObject({ value: 'port' });
    expect(p.seen.waits).toEqual([FIRST_TRY_MS, SECOND_TRY_MS]);
  });

  it('retries a client stuck on "Entering World", which lies over character select', async () => {
    const entering = { ...hung, screen: 'character-select', characters: true, dialogs: [{ text: 'Entering World', buttons: [] }] };
    expect(refusalOf(entering, [])).toBeNull();
    // With a line under it the client is saying something else: that stays an answer, as does character select on its own.
    expect(refusalOf({ ...entering, dialogs: [{ text: 'Entering World Your character is still in the world', buttons: [] }] }, [])).toContain('character select');
    const p = standIn({ state: entering, console: [] }, 'up');
    await expect(openWithRetry('c', p.attempt)).resolves.toMatchObject({ value: 'port' });
    expect(p.seen.waits).toEqual([FIRST_TRY_MS, SECOND_TRY_MS]);
  });

  it('takes the client giving up on enter-world as a hang, not a server answer', () => {
    const gaveUp = 'console.warning: [AC] ACE: no answer to the enter-world request in 110 s, ServerDied';
    expect(refusalOf({ ...hung, screen: 'disconnected', disconnected: 'You have been disconnected.' }, [gaveUp])).toBeNull();
    expect(refusalOf({ ...hung, screen: 'disconnected', disconnected: 'You have been disconnected.' }, [])).toContain('disconnected');
  });

  it('keeps the first hang when the second try throws', async () => {
    const p = standIn(hang);
    const failed = await openWithRetry('c', async (n, ms) => {
      if (n === 2) throw new Error('page.goto: Timeout 30000ms exceeded');
      return p.attempt(n, ms);
    }).catch((e: unknown) => e as OpenFailed);
    expect(failed).toBeInstanceOf(OpenFailed);
    expect((failed as OpenFailed).message).toContain('try 2 failed: page.goto: Timeout');
    expect((failed as OpenFailed).notes.map((n) => n.text)).toEqual([
      'c: try 1 did not reach the world in 120 s (screen undefined, tab hidden)',
      'c: try 2 failed: page.goto: Timeout 30000ms exceeded',
    ]);
    expect((failed as OpenFailed).notes[0]!.console).toEqual(hang.console);
    // A first try that throws is not a hang: it is thrown as it is.
    await expect(openWithRetry('c', async () => { throw new Error('wrong build'); })).rejects.not.toBeInstanceOf(OpenFailed);
  });

  it('takes the client own refusal lines as the server answering', () => {
    for (const line of [
      'console.warning: [AC] ACE: CharacterError 0x15 has no retail notice',
      'console.warning: [AC] AccountBoot: You have been booted from the server.',
      'console.warning: [AC] AccountBanned: Your account is banned.',
    ]) expect(refusalOf(hung, [line])).toBe(line);
  });

  it('names a page crash in the report', async () => {
    const p = standIn({ state: null, console: ['console.log: entering', CRASHED] }, 'up');
    const got = await openWithRetry('c', p.attempt);
    expect(got.notes[0]!.text).toBe('c: try 1 did not reach the world in 120 s (the page crashed)');
  });

  it('puts the second try into the report and the summary', async () => {
    const note = { text: 'plain opened on the second try', console: ['console.log: x'], files: [] };
    const withNote = { ...provider, open: async (spec: ResolvedSpec) => ({ ...fakePort(spec.role), openNotes: [note] }) };
    const result = await runCase(kase(async (ctx) => { ctx.check('ok', true, 'x'); }), { provider: withNote, deadline: at, clock: fakeClock() });
    const report = buildReport({ startedAt: 's', clientCommit: 'c', serverBuild: 'b' }, [result]);
    expect(report.cases[0]!.notes).toEqual([note]);
    expect(summaryMarkdown(report)).toContain('| T-1 | PASS + SECOND TRY |');
    expect(summaryMarkdown(report)).toContain('- NOTE: plain opened on the second try');
  });

  it('keeps the notes of a client that never opened on the blocked case', async () => {
    const note = { text: 'c: try 2 did not reach the world', console: [], files: [] };
    const never = { ...provider, open: async (): Promise<ClientPort> => { throw new OpenFailed('c did not open', [note]); } };
    const result = await runCase(kase(async () => {}), { provider: never, deadline: at, clock: fakeClock() });
    expect(result.status).toBe('blocked');
    expect(result.notes).toEqual([note]);
  });
});
