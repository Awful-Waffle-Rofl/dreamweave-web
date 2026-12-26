/**
 * The session port's baked-walk calls (tools/playtest/session.ts `makeAgentPort`): what `walkToPoint` sends the daemon, and how it reads the daemon's answer.
 * The daemon is faked at `AgentClient`, so these pin the wiring, not the page.
 *  - every walking call (`walkTo` through ac_walk_to, `walkToPoint`, `use`) tells the daemon not to avoid monsters and not to stop for an attacker;
 *  - the daemon's "still in progress" reply (an acting call that outlived 240 s) is NOT an arrival: not ok, and `stopMoving` is sent.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

const calls: Array<{ method: string; args: unknown[] }> = [];
let answers: Record<string, unknown> = {};

vi.mock('../tools/ac-agent/client.ts', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  findDaemon: () => ({ port: 1, pid: 1, profile: 'p' }),
  startDaemon: () => { throw new Error('not used'); },
  AgentClient: class {
    notice: string | null = null;
    async call(method: string, args: unknown[] = []): Promise<unknown> {
      calls.push({ method, args });
      return method in answers ? answers[method] : { ok: true, message: 'arrived' };
    }
  },
}));

import { makeAgentPort } from '../tools/playtest/session.ts';
import { TOOL_CALLER } from '../tools/ac-agent/tools.ts';

const POINT = { cell: 0x72020274, x: 82, y: -30, z: 0 };

beforeEach(() => { calls.length = 0; answers = {}; });

describe('session walkToPoint', () => {
  it('the daemon is told not to avoid monsters and not to stop for an attacker', async () => {
    await makeAgentPort('p').walkToPoint!(POINT, 3, 60_000);
    const opts = calls.find((c) => c.method === 'walkTo')!.args[1] as Record<string, unknown>;
    expect(opts.avoidMonsters).toBe(false);
    expect(opts.stopOnAggro).toBe(false);
    expect(opts).toMatchObject({ within: 3, timeoutMs: 60_000 });
    expect(typeof opts.z).toBe('number');
    // The point's own cell and exact global place travel with the map text, so the page does not re-derive the room from the text.
    expect(opts.knownGoal).toEqual({ cell: POINT.cell, x: ((POINT.cell >>> 24) & 0xff) * 192 + POINT.x, y: ((POINT.cell >>> 16) & 0xff) * 192 + POINT.y, z: POINT.z });
  });

  it('the "still in progress" reply is not an arrival: ok false and the walk is stopped', async () => {
    answers = { walkTo: { ok: true, message: 'walkTo is still in progress after 240 s and keeps going: ac_wait types=task-done to hear when it finishes' } };
    const port = makeAgentPort('p');
    const r = await port.walkToPoint!(POINT, 3, 60_000);
    expect(r.ok).toBe(false);
    expect(r.text).toContain('stopped');
    expect(calls.map((c) => c.method)).toEqual(['walkTo', 'stopMoving']);
  });

  it('a real arrival is ok and sends no stop', async () => {
    const r = await makeAgentPort('p').walkToPoint!(POINT, 3);
    expect(r.ok).toBe(true);
    expect(calls.map((c) => c.method)).toEqual(['walkTo']);
  });
});

describe('session walkTo: through ac_walk_to', () => {
  /** The ac_walk_to tool runs against a caller the test hands it (the hosted connector's seam), which records the daemon call. */
  const caller = { notice: null, call: async (method: string, args: unknown[] = []): Promise<unknown> => { calls.push({ method, args }); return answers[method]; } };
  it('every walk tells the daemon not to avoid monsters and not to stop for an attacker, by name, by guid and by map coordinates', async () => {
    await TOOL_CALLER.run(caller as never, async () => {
      answers = { walkTo: { ok: true, message: 'arrived' } };
      const port = makeAgentPort('p');
      for (const target of ['Prowler', '#70145111', '10.0N, 20.0E']) await port.walkTo(target);
      await port.walkTo('Prowler', { within: 2, timeoutS: 30, line: true });
      const sent = calls.filter((c) => c.method === 'walkTo').map((c) => c.args[1] as Record<string, unknown>);
      expect(sent).toHaveLength(4);
      for (const o of sent) {
        expect(o.avoidMonsters).toBe(false);
        expect(o.stopOnAggro).toBe(false);
      }
    });
  });

  it('use tells the daemon to walk on through hits', async () => {
    await TOOL_CALLER.run(caller as never, async () => {
      answers = { use: { ok: true, message: 'used' } };
      await makeAgentPort('p').use('#70145111');
      expect(calls.find((c) => c.method === 'use')!.args).toEqual([0x70145111, { flee: true }]);
    });
  });

  it('line: true reaches the daemon\'s walkTo options only when asked, and the daemon\'s noLine arrival is carried on the answer', async () => {
    await TOOL_CALLER.run(caller as never, async () => {
      answers = { walkTo: { ok: true, message: 'arrived (2.0 m from Prowler), but it can\'t be hit from here', noLine: true } };
      const port = makeAgentPort('p');
      const r = await port.walkTo('#abc', { within: 2, timeoutS: 30, line: true });
      expect(r).toMatchObject({ ok: true, noLine: true });
      expect((calls.find((c) => c.method === 'walkTo')!.args[1] as Record<string, unknown>).line).toBe(true);
      calls.length = 0;
      answers = { walkTo: { ok: true, message: 'arrived (1.0 m from Prowler)' } };
      const plain = await port.walkTo('#abc', { within: 2, timeoutS: 30 });
      expect(plain).not.toHaveProperty('noLine');
      expect(calls.find((c) => c.method === 'walkTo')!.args[1]).not.toHaveProperty('line');
    });
  });
});

describe('session inView', () => {
  it('asks observe for everything near, unfiltered, and answers listed, not listed, or unknown', async () => {
    const port = makeAgentPort('p');
    answers = { observe: { nearby: [{ guid: 0x70000010 }] } };
    expect(await port.inView!(0x70000010)).toBe(true);
    expect(calls).toEqual([{ method: 'observe', args: [{ radius: 200, max: 300 }] }]);
    expect(await port.inView!(0x70000011)).toBe(false);
    answers = { observe: {} };
    expect(await port.inView!(0x70000010)).toBeNull();
  });
});

describe('session pickUp, loot and give: the port walks up first', () => {
  /** Each daemon call as the tools make it: walkTo answers `walk`, the rest succeed. */
  const through = async (walk: () => unknown, act: (port: ReturnType<typeof makeAgentPort>) => Promise<{ ok: boolean }>): Promise<{ ok: boolean }> => {
    const caller = { notice: null, call: async (method: string, args: unknown[] = []): Promise<unknown> => { calls.push({ method, args }); return method === 'walkTo' ? walk() : { ok: true, message: 'done' }; } };
    return TOOL_CALLER.run(caller as never, () => act(makeAgentPort('p')));
  };
  const arrived = () => ({ ok: true, message: 'arrived' });
  const acts: Array<[string, string, number | string, number, (p: ReturnType<typeof makeAgentPort>) => Promise<{ ok: boolean }>]> = [
    ['pickUp', 'pickUp', 'Iron Key', 2, (p) => p.pickUp!('Iron Key')],
    ['loot', 'loot', 0x70145111, 2, (p) => p.loot!(0x70145111, 'Iron Key')],
    ['give', 'give', 'Edda', 1, (p) => p.give!('Letter', 'Edda')],
  ];

  it.each(acts)('%s walks to its target, walking on through hits, and then acts', async (_name, method, target, within, act) => {
    expect((await through(arrived, act)).ok).toBe(true);
    expect(calls.map((c) => c.method)).toEqual(['walkTo', method]);
    expect(calls[0]!.args).toEqual([target, expect.objectContaining({ within, avoidMonsters: false, stopOnAggro: false })]);
  });

  it.each(acts)('%s still acts when the walk fails or its call throws', async (_name, method, _target, _within, act) => {
    expect((await through(() => ({ ok: false, message: 'stopped 9.0 m short: no way there' }), act)).ok).toBe(true);
    expect((await through(() => { throw new Error('call failed'); }, act)).ok).toBe(true);
    expect(calls.map((c) => c.method)).toEqual(['walkTo', method, 'walkTo', method]);
  });

  it.each(acts)('%s does not act after a walk stopped at critical health: that stop is its answer', async (_name, _method, _target, _within, act) => {
    const r = await through(() => ({ ok: false, message: 'stopped 9.0 m short: health 35/100 (35%), below the critical 40%. Heal or keep running? Heal now' }), act) as { ok: boolean; text?: string; message?: string };
    expect(r.ok).toBe(false);
    expect(r.text ?? r.message).toMatch(/below the critical 40%/);
    expect(calls.map((c) => c.method)).toEqual(['walkTo']);
  });
});
