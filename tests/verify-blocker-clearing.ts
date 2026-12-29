/**
 * The blocker fight shared by the route follower and the playtest runner (dreamweave/autoplay/blockerFight.ts): every walk of the travel host (walk, portal
 * and NPC approach, the walk after a portal hop) and the runner port's `walkTo` / `walkToPoint` clear the monsters a walk's answer names and walk again.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

const calls: Array<{ method: string; args: unknown[] }> = [];
let answer: (method: string, args: unknown[]) => unknown = () => ({ ok: true, message: 'arrived' });

vi.mock('../tools/ac-agent/client.ts', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  findDaemon: () => ({ port: 1, pid: 1, profile: 'p' }),
  startDaemon: () => { throw new Error('not used'); },
  AgentClient: class {
    notice: string | null = null;
    async call(method: string, args: unknown[] = []): Promise<unknown> { calls.push({ method, args }); return answer(method, args); }
  },
}));

import type { AgentApi } from '../packages/renderer/src/agent/AgentApi.ts';
import { fightBlocker, HEMMED_FIGHT_MS, HEMMED_FIGHTS_MAX } from '../packages/renderer/src/dreamweave/autoplay/blockerFight.ts';
import { createAgentTravelHost } from '../packages/renderer/src/dreamweave/autoplay/travelHost.ts';
import type { PortalAction, TalkAction, WalkAction } from '../packages/renderer/src/dreamweave/autoplay/travelController.ts';
import { TOOL_CALLER } from '../tools/ac-agent/tools.ts';
import { makeAgentPort } from '../tools/playtest/session.ts';
import { makeReachNpc, within } from '../tools/playtest/runner-core.ts';

const POINT = { cell: 0x72020274, x: 82, y: -30, z: 0 };
const FOE = { guid: 0x80000001, name: 'Blocker', dist: 1.2 };
const HELD = { ok: false, message: 'stopped 3.0 m short: hemmed in, Blocker 1.2 m N in the way', attacked: true, hemmedBy: [FOE] };
const ARRIVED = { ok: true, message: 'arrived' };
const died = (foe = FOE) => ({ foe, end: 'died' });

/** A daemon that answers successive walks from `walks` (the last repeats) and every fight from `fight`. */
const daemon = (walks: unknown[], fight: () => unknown = () => died()): void => {
  let n = 0;
  answer = (method) => (method === 'walkTo' ? walks[Math.min(n++, walks.length - 1)] : method === 'dwClearBlocker' ? fight() : ARRIVED);
};
/** `ac_walk_to` goes through the tool's caller (the hosted connector's seam), `walkToPoint` through AgentClient: both reach the same fake daemon. */
const viaTool = <T>(act: () => Promise<T>): Promise<T> => TOOL_CALLER.run({ notice: null, call: async (method: string, args: unknown[] = []) => { calls.push({ method, args }); return answer(method, args); } } as never, act);
const methods = (): string[] => calls.map((c) => c.method);

beforeEach(() => { calls.length = 0; answer = () => ARRIVED; });

describe.each([
  ['walkTo', (port: ReturnType<typeof makeAgentPort>) => port.walkTo('Chest')],
  ['walkToPoint', (port: ReturnType<typeof makeAgentPort>) => port.walkToPoint!(POINT, 3, 60_000)],
] as const)('the runner\'s %s', (_name, walk) => {
  const go = (port = makeAgentPort('p')) => viaTool(() => walk(port));

  it('held: fights on the page, then walks the same walk again, and notes what was cleared', async () => {
    daemon([HELD, ARRIVED]);
    const port = makeAgentPort('p');
    const notes: string[] = [];
    port.walkHooks!({ leftMs: () => 600_000, note: (l) => notes.push(l) });
    expect(await go(port)).toMatchObject({ ok: true });
    expect(methods()).toEqual(['walkTo', 'dwClearBlocker', 'walkTo']);
    expect(calls[1]!.args).toEqual([[FOE], { maxMs: HEMMED_FIGHT_MS }]);
    expect(calls[2]!.args).toEqual(calls[0]!.args);
    expect(notes).toEqual([expect.stringMatching(/^clearing blocker Blocker 1\.2 m, on the way to .+: it died$/)]);
  });

  it('held after every fight: HEMMED_FIGHTS_MAX fights, then the walk\'s own answer', async () => {
    daemon([HELD]);
    const r = await go();
    expect(r).toMatchObject({ ok: false, text: HELD.message, hemmedBy: [FOE] });
    expect(methods().filter((m) => m === 'dwClearBlocker')).toHaveLength(HEMMED_FIGHTS_MAX);
    expect(methods().filter((m) => m === 'walkTo')).toHaveLength(HEMMED_FIGHTS_MAX + 1);
  });

  it('a page without the call answers the walk as it was; so does nothing to fight, and a foe still there', async () => {
    for (const fight of [() => { throw new Error('unknown agent method: dwClearBlocker'); }, () => null, () => ({ foe: FOE, end: 'still-there' })]) {
      calls.length = 0;
      daemon([HELD, ARRIVED], fight);
      expect(await go()).toMatchObject({ ok: false, text: HELD.message });
      expect(methods()).toEqual(['walkTo', 'dwClearBlocker']);
    }
  });

  it('any other failure of the fight call is raised, not swallowed', async () => {
    daemon([HELD], () => { throw new Error('Target page has been closed'); });
    await expect(go()).rejects.toThrow('Target page has been closed');
  });

  it('a walk that failed with nobody holding it starts no fight', async () => {
    daemon([{ ok: false, message: 'stuck 3 m short', attacked: true }]);
    expect(await go()).toMatchObject({ ok: false });
    expect(methods()).toEqual(['walkTo']);
  });

  it('the run\'s time bounds it: the fight is given what is left, and none starts once it is spent', async () => {
    daemon([HELD, ARRIVED]);
    const port = makeAgentPort('p');
    port.walkHooks!({ leftMs: () => 5_000, note: () => undefined });
    await go(port);
    expect(calls[1]!.args[1]).toEqual({ maxMs: 5_000 });
    calls.length = 0;
    daemon([HELD, ARRIVED]);
    port.walkHooks!({ leftMs: () => 0, note: () => undefined });
    expect(await go(port)).toMatchObject({ ok: false });
    expect(methods()).toEqual(['walkTo']);
  });
});

describe('the runner\'s travel', () => {
  it('notes what the trip\'s walks fought, for the run record', async () => {
    const line = 'clearing blocker Blocker 1.2 m, on the way to 1.0N, 2.0E: it died';
    answer = () => ({ result: 'arrived', reason: null, stepsDone: 2, elapsedMs: 3000, detail: 'arrived', cleared: [line] });
    const port = makeAgentPort('p');
    const notes: string[] = [];
    port.walkHooks!({ leftMs: () => 600_000, note: (l) => notes.push(l) });
    expect(await viaTool(() => port.travel(60_000))).toMatchObject({ ok: true });
    expect(notes).toEqual([line]);
  });
});

describe('the runner\'s walk kills', () => {
  const hooked = () => {
    const port = makeAgentPort('p');
    const killed: unknown[] = [];
    const notes: string[] = [];
    port.walkHooks!({ leftMs: () => 600_000, note: (l) => notes.push(l), killed: (k) => killed.push(k) });
    return { port, killed, notes };
  };

  it('a fight that ended with the monster dead is told, with its corpse; one where it only left is not', async () => {
    daemon([HELD, ARRIVED], () => ({ ...died(), corpse: 0x91 }));
    const a = hooked();
    await viaTool(() => a.port.walkTo('Chest'));
    expect(a.killed).toEqual([{ guid: FOE.guid, name: FOE.name, corpse: 0x91 }]);
    daemon([HELD, ARRIVED], () => ({ foe: FOE, end: 'gone' }));
    const b = hooked();
    await viaTool(() => b.port.walkTo('Chest'));
    expect(b.killed).toEqual([]);
  });

  it('a trip\'s kills are told the same way', async () => {
    const kill = { guid: FOE.guid, name: FOE.name, corpse: 0x91 };
    answer = () => ({ result: 'arrived', reason: null, stepsDone: 2, elapsedMs: 3000, detail: 'arrived', cleared: ['a line'], killed: [kill] });
    const a = hooked();
    await viaTool(() => a.port.travel(60_000));
    expect(a.killed).toEqual([kill]);
  });

  it('a daemon that answers before the fight ended: no walk over it, and the record says so', async () => {
    daemon([HELD, ARRIVED], () => ({ ok: true, message: 'dwClearBlocker is still in progress after 30 s and keeps going: ac_wait types=task-done to hear when it finishes' }));
    const a = hooked();
    expect(await viaTool(() => a.port.walkTo('Chest'))).toMatchObject({ ok: false });
    expect(methods()).toEqual(['walkTo', 'dwClearBlocker']);
    expect(a.notes).toEqual([expect.stringContaining('the daemon answered before the fight ended')]);
  });
});

describe('the runner\'s walkTo with clear: false (the fight step\'s walk-in)', () => {
  it('answers as the walk did and starts no fight', async () => {
    daemon([HELD, ARRIVED]);
    const r = await viaTool(() => makeAgentPort('p').walkTo('#80000001', { clear: false }));
    expect(r.ok).toBe(false);
    expect(methods()).toEqual(['walkTo']);
  });
});

describe('a runner step with its own time limit', () => {
  it('reachNpc: a fight on the walk moves the step\'s limit, so the step is not cut as a timeout', async () => {
    vi.useFakeTimers();
    try {
      const wait = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
      // A walk of 50 s, a fight of 55 s, the walk again of 50 s: 155 s against the step's 60.
      const walkTo = async (_t: string, opts?: { onFight?: (ms: number) => void }) => { await wait(50_000); opts?.onFight?.(HEMMED_FIGHT_MS); await wait(55_000); await wait(50_000); return { ok: true, text: 'arrived' }; };
      const reach = makeReachNpc({ agent: { walkTo } as never }, 'Trader');
      const run = within('talk', 60_000, (ctx) => reach(ctx, 'use', async () => ({ ok: true, text: 'used' })));
      const got = expect(run).resolves.toBe('used');
      await vi.advanceTimersByTimeAsync(160_000);
      await got;
    } finally { vi.useRealTimers(); }
  });
});

/** The agent API as far as the travel host and the fight read it: one monster beside the body until it is attacked. */
function hemmedApi(walks: Array<Record<string, unknown>>, o: { running?: boolean; arrivesAt?: { x: number; y: number; z: number } } = {}) {
  let n = 0, seq = 0, alive = true;
  const log: string[] = [];
  const events: Array<{ seq: number; type: string; text: string; guid?: number }> = [];
  let pos = { x: 1000, y: 2000, z: 5 };
  const portal = (): void => { events.push({ seq: ++seq, type: 'portal', text: 'entered portal space' }, { seq: ++seq, type: 'portal', text: 'arrived' }); };
  const kill = (): void => { alive = false; events.push({ seq: ++seq, type: 'target-died', text: 'died', guid: FOE.guid }); };
  let extra: Array<Record<string, unknown>> = [];
  const api = {
    self: () => ({ pos, cell: '0x00000000', combatMode: 'peace' }),
    nearby: () => [...(alive ? [{ guid: FOE.guid, name: FOE.name, kind: 'monster', dist: FOE.dist, bearing: 0, dz: 0 }] : []), ...extra],
    inventory: () => [],
    status: () => ({ screen: 'world' }),
    currentSeq: () => seq,
    eventsSince: (mark: number) => events.filter((e) => e.seq > mark),
    stopMoving: () => ({ ok: true, message: '' }),
    stopAttacking: () => { log.push('stop-attack'); },
    attack: (g: number) => { log.push(`attack ${g}`); kill(); return { ok: true, message: '' }; },
    routine: { targetFilter: o.running ? (): boolean => { setTimeout(kill, 0); return true; } : null, status: () => ({ running: !!o.running }) },
    use: async (t: number) => { log.push(`use ${t}`); portal(); pos = { ...pos, x: pos.x + 30 }; return { ok: true, message: 'used' }; },
    walkTo: async () => { log.push('walk'); const w = walks[Math.min(n++, walks.length - 1)]!; if (w.ok && o.arrivesAt) pos = o.arrivesAt; return w; },
    vendorOpen: () => false,
    groundZAt: () => null,
  };
  return { api: api as unknown as AgentApi, log, put: (objs: Array<Record<string, unknown>>) => { extra = objs; } };
}
const ctl = () => {
  const said: string[] = [];
  const told: string[] = [];
  return { said, told, ctl: { alive: () => true, note: (t: string) => said.push(t), extend: (ms: number) => told.push(`extend ${ms}`), expectIdle: (ms: number) => told.push(`idle ${ms}`) } };
};
const hostOf = (f: ReturnType<typeof hemmedApi>, onCleared?: (line: string) => void) => createAgentTravelHost(f.api, { sleep: () => new Promise((r) => setTimeout(r, 0)), now: (() => { let t = 0; return () => (t += 50); })(), ...(onCleared ? { onCleared } : {}) });
const FAR = { x: 1000, y: 2040, z: 5 };
const WALK_HELD = { ok: false, message: 'hemmed in', attacked: true, hemmedBy: [FOE] };

describe('the travel host clears on every walk', () => {
  it('a step\'s walk, hit on the way and held: fought, walked again; the step is told before the fight', async () => {
    const f = hemmedApi([WALK_HELD, ARRIVED]);
    const c = ctl();
    const a: WalkAction = { kind: 'walk', step: 0, label: 'w', point: FAR, within: 3, indoor: false, distanceM: 40 };
    const lines: string[] = [];
    expect(await hostOf(f, (l) => lines.push(l)).walk(a, c.ctl)).toMatchObject({ result: 'ok' });
    expect(lines).toEqual([expect.stringMatching(/^clearing blocker Blocker 1\.2 m, on the way to .+: it died$/)]);
    expect(f.log).toEqual(['walk', `attack ${FOE.guid}`, 'stop-attack', 'walk']);
    expect(c.told).toEqual([`extend ${HEMMED_FIGHT_MS}`, `idle ${HEMMED_FIGHT_MS}`, 'idle 0']);
    expect(c.said[0]).toMatch(/^clearing blocker Blocker 1\.2 m, on the way to /);
    expect(c.said[1]).toMatch(/: it died$/);
  });

  it('the approach to a portal: cleared, walked again, the portal used', async () => {
    const f = hemmedApi([WALK_HELD, ARRIVED], { arrivesAt: { x: 1000, y: 2038, z: 5 } });
    f.put([{ guid: 0x90, name: 'Portal', kind: 'portal', dist: 2, bearing: 0, dz: 0 }]);
    const a: PortalAction = { kind: 'usePortal', step: 0, label: 'p', name: 'Portal', point: FAR, indoor: false, to: { cell: 0, x: 0, y: 0, z: 0 }, locked: false, distanceM: 40 };
    const r = await hostOf(f).usePortal(a, ctl().ctl);
    expect(r, `${r.message} | ${f.log.join(', ')}`).toMatchObject({ result: 'ok' });
    expect(f.log.slice(0, 4)).toEqual(['walk', `attack ${FOE.guid}`, 'stop-attack', 'walk']);
    expect(f.log).toContain('use 144');
  });

  it('a walk again that ends in a teleport is still a teleport (the portal was taken on the way)', async () => {
    const f = hemmedApi([WALK_HELD, { ok: true, teleported: true, viaPortalSpace: false, message: 'went through a portal' }]);
    const a: PortalAction = { kind: 'usePortal', step: 0, label: 'p', name: 'Portal', point: FAR, indoor: false, to: { cell: 0, x: 0, y: 0, z: 0 }, locked: false, distanceM: 40 };
    const r = await hostOf(f).usePortal(a, ctl().ctl);
    expect(r).toMatchObject({ result: 'ok' });
    expect(r.message).toMatch(/portal was taken/);
  });

  it('the approach to an NPC: cleared and walked again, then the NPC is looked for', async () => {
    const f = hemmedApi([WALK_HELD, ARRIVED]);
    const a: TalkAction = { kind: 'talk', step: 0, label: 't', name: 'Guide', point: FAR, indoor: false, distanceM: 40 } as TalkAction;
    expect(await hostOf(f).talk(a, ctl().ctl)).toMatchObject({ result: 'missing' });
    expect(f.log).toEqual(['walk', `attack ${FOE.guid}`, 'stop-attack', 'walk']);
  });

  it('the walk after a portal hop: cleared and walked again', async () => {
    const stuck = { ok: false, message: 'no doorway, stair or ramp' };
    const f = hemmedApi([stuck, WALK_HELD, ARRIVED]);
    const at = { x: 1000, y: 2000, z: 5 };
    f.put([{ guid: 0x90, name: 'Courtyard', kind: 'portal', dist: 2, bearing: 0, dz: 0 }]);
    const a: WalkAction = { kind: 'walk', step: 0, label: 'w', point: { ...at, y: 2040 }, within: 3, indoor: true, distanceM: 40 };
    expect(await hostOf(f).walk(a, ctl().ctl)).toMatchObject({ result: 'ok', message: expect.stringContaining('through Courtyard') });
    expect(f.log.slice(f.log.indexOf('use 144') + 1)).toEqual(['walk', `attack ${FOE.guid}`, 'stop-attack', 'walk']);
  });
});

describe('fightBlocker: what a kill leaves', () => {
  it('the kill carries the class id of the monster as the body\'s list has it, to the runner\'s walk', async () => {
    const f = hemmedApi([ARRIVED]);
    const api = f.api as unknown as { nearby: () => Array<Record<string, unknown>> };
    const before = api.nearby.bind(api);
    api.nearby = () => before().map((o) => ({ ...o, wcid: 4711 }));
    let t = 0;
    const fought = await fightBlocker(f.api, [FOE], { now: () => (t += 500), sleep: () => Promise.resolve(), alive: () => true });
    expect(fought).toMatchObject({ foe: { guid: FOE.guid, wcid: 4711 }, end: 'died' });
    daemon([HELD, ARRIVED], () => fought);
    const port = makeAgentPort('p');
    const killed: unknown[] = [];
    port.walkHooks!({ leftMs: () => 600_000, note: () => undefined, killed: (k) => killed.push(k) });
    await viaTool(() => port.walkTo('Chest'));
    expect(killed).toEqual([{ guid: FOE.guid, name: FOE.name, wcid: 4711 }]);
  });

  const deps = () => { let t = 0; return { now: () => (t += 50), sleep: () => new Promise<void>((r) => setTimeout(r, 0)), alive: () => true }; };
  it('a body already falling is dead, and the corpse that appears after is named; one lying there before is not', async () => {
    const f = hemmedApi([ARRIVED]);
    const api = f.api as unknown as { attack: (g: number) => { ok: boolean; message: string }; nearby: () => Array<Record<string, unknown>> };
    let swung = false, reads = 0;
    api.attack = () => { swung = true; return { ok: true, message: '' }; };
    const old = { guid: 0x10, name: `Corpse of ${FOE.name}`, kind: 'corpse', dist: 2 };
    api.nearby = () => {
      if (!swung) return [{ guid: FOE.guid, name: FOE.name, kind: 'monster', dist: 1.2 }, old];
      return ++reads < 4 ? [{ guid: FOE.guid, name: FOE.name, kind: 'monster', dist: 1.2, dying: true }, old] : [old, { guid: 0x91, name: `Corpse of ${FOE.name}`, kind: 'corpse', dist: 1.2 }];
    };
    expect(await fightBlocker(f.api, [FOE], deps())).toEqual({ foe: FOE, end: 'died', corpse: 0x91 });
  });

  it('a foe that leaves a treasure pile: the pile is its remains', async () => {
    const f = hemmedApi([ARRIVED]);
    const api = f.api as unknown as { attack: (g: number) => { ok: boolean; message: string }; nearby: () => Array<Record<string, unknown>> };
    let swung = false, reads = 0;
    api.attack = () => { swung = true; return { ok: true, message: '' }; };
    const old = { guid: 0x10, name: `Treasure of ${FOE.name}`, kind: 'corpse', dist: 2 };
    api.nearby = () => {
      if (!swung) return [{ guid: FOE.guid, name: FOE.name, kind: 'monster', dist: 1.2 }, old];
      return ++reads < 4 ? [{ guid: FOE.guid, name: FOE.name, kind: 'monster', dist: 1.2, dying: true }, old] : [old, { guid: 0x91, name: `Treasure of ${FOE.name}`, kind: 'corpse', dist: 1.2 }];
    };
    expect(await fightBlocker(f.api, [FOE], deps())).toEqual({ foe: FOE, end: 'died', corpse: 0x91 });
  });
});

describe('fightBlocker', () => {
  const deps = () => { let t = 0; return { now: () => (t += 50), sleep: () => new Promise<void>((r) => setTimeout(r, 0)), alive: () => true }; };
  it('with Auto Fight running no attack order is sent; the monster\'s going is waited for', async () => {
    const f = hemmedApi([ARRIVED], { running: true });
    expect(await fightBlocker(f.api, [FOE], deps())).toMatchObject({ end: 'died' });
    expect(f.log).toEqual([]);
  });
  it('a creature no longer beside the body is not fought', async () => {
    const f = hemmedApi([ARRIVED]);
    expect(await fightBlocker(f.api, [{ ...FOE, guid: 5 }], deps())).toBeNull();
    expect(f.log).toEqual([]);
  });
});
