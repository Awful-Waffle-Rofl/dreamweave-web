/**
 * The session port's baked-walk calls (tools/playtest/session.ts `makeAgentPort`): what `walkToPoint` sends the daemon, and how it reads the daemon's answer.
 * The daemon is faked at `AgentClient`, so these pin the wiring, not the page.
 *  - `avoidMonsters:false` reaches the daemon's `walkTo` options only when asked, `stopOnAggro` is never touched;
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
  it('avoidMonsters:false is forwarded to the daemon walkTo options; asked for nothing, the key is absent', async () => {
    const port = makeAgentPort('p');
    await port.walkToPoint!(POINT, 3, 60_000, { avoidMonsters: false });
    const opts = calls.find((c) => c.method === 'walkTo')!.args[1] as Record<string, unknown>;
    expect(opts.avoidMonsters).toBe(false);
    expect(opts).not.toHaveProperty('stopOnAggro');
    expect(opts).toMatchObject({ within: 3, timeoutMs: 60_000 });
    expect(typeof opts.z).toBe('number');
    // The point's own cell and exact global place travel with the map text, so the page does not re-derive the room from the text.
    expect(opts.knownGoal).toEqual({ cell: POINT.cell, x: ((POINT.cell >>> 24) & 0xff) * 192 + POINT.x, y: ((POINT.cell >>> 16) & 0xff) * 192 + POINT.y, z: POINT.z });
    calls.length = 0;
    await port.walkToPoint!(POINT, 3, 60_000);
    expect(calls.find((c) => c.method === 'walkTo')!.args[1]).not.toHaveProperty('avoidMonsters');
  });

  it('the "still in progress" reply is not an arrival: ok false and the walk is stopped', async () => {
    answers = { walkTo: { ok: true, message: 'walkTo is still in progress after 240 s and keeps going: ac_wait types=task-done to hear when it finishes' } };
    const port = makeAgentPort('p');
    const r = await port.walkToPoint!(POINT, 3, 60_000, { avoidMonsters: false });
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

describe('session walkTo: the line of fire', () => {
  /** The ac_walk_to tool runs against a caller the test hands it (the hosted connector's seam), which records the daemon call. */
  const caller = { notice: null, call: async (method: string, args: unknown[] = []): Promise<unknown> => { calls.push({ method, args }); return answers[method]; } };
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
