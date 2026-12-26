/**
 * What the playtest port's walks do when something hits the character, end to end on the REAL AgentApi: the port (tools/playtest/session.ts) -> its tool (ac_walk_to, ac_use)
 * -> the page surface the daemon calls -> the walker, on a fake host. A hit walks on; the stop at critical health stays.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AgentApi, type AgentHostObject } from '../packages/renderer/src/agent/AgentApi.ts';
import { TOOL_CALLER } from '../tools/ac-agent/tools.ts';
import { makeAgentPort } from '../tools/playtest/session.ts';
import { FakeHost, run } from './_harness/agentFake.ts';

describe('a playtest walk under attack', () => {
  let host: FakeHost;
  let api: AgentApi;
  let target: AgentHostObject;

  beforeEach(() => {
    vi.useFakeTimers();
    vi.spyOn(console, 'log').mockImplementation(() => undefined);
    host = new FakeHost();
    api = new AgentApi(host);
    // Already hurt, so no hit below is the "one very big hit" that stops a walk by itself.
    host.me.health = { current: 60, max: 100 };
    target = host.add({ guid: 0x70145111, name: 'Lever', itemType: 0x80, objectDescFlags: 0, x: host.me.x + 30, y: host.me.y });
    // A short wall across the straight line, so `use` walks up itself (in a straight line it leaves the walking to the server).
    const wallX = host.me.x + 15, wallY = host.me.y;
    host.wall = (x, y) => Math.abs(x - wallX) < 0.4 && Math.abs(y - wallY) < 2;
  });
  afterEach(() => { vi.restoreAllMocks(); vi.useRealTimers(); });

  const gap = (): number => Math.hypot(host.me.x - target.x, host.me.y - target.y);

  /** Runs `act` with the daemon's calls going to the page surface; on the way a monster hits, taking health from 60 down to `health` of 100. */
  const hitOnTheWay = async <T>(health: number, act: () => Promise<T>): Promise<T> => {
    let asked = false;
    let done = false;
    const surface = api.surface() as unknown as Record<string, (...a: unknown[]) => unknown>;
    const caller = { notice: null, call: async (method: string, args: unknown[] = []): Promise<unknown> => { asked = true; return surface[method]!(...args); } };
    const p = TOOL_CALLER.run(caller as never, act).finally(() => { done = true; });
    for (let i = 0; i < 20 && !asked; i++) await Promise.resolve();
    expect(asked).toBe(true);
    // The hit lands on the move: 2 m into the walk (or after 20 s for a body that never sets off).
    const from = host.me.x;
    for (let i = 0; i < 200 && host.me.x - from < 2 && !done; i++) { run(api, host, 100); await vi.advanceTimersByTimeAsync(0); }
    host.me.health = { current: health, max: 100 };
    api.pushChat(`Drudge Skulker hits you for ${60 - health} points of bludgeoning damage!`, 0x15);
    for (let i = 0; i < 120 && !done; i++) { run(api, host, 500); await vi.advanceTimersByTimeAsync(0); }
    return p;
  };

  it('control: the page\'s own walk stops for that hit', async () => {
    const p = api.surface().walkTo as (t: number, o: Record<string, unknown>) => Promise<{ ok: boolean; message: string }>;
    const walk = p(target.guid, { within: 3, avoidMonsters: false });
    run(api, host, 500);
    host.me.health = { current: 45, max: 100 };
    api.pushChat('Drudge Skulker hits you for 15 points of bludgeoning damage!', 0x15);
    run(api, host, 60_000);
    const r = await walk;
    expect(r.ok).toBe(false);
    expect(r.message).toMatch(/under attack/);
    expect(gap()).toBeGreaterThan(10);
  });

  it('walkTo walks on through a hit, and through being under half health', async () => {
    const r = await hitOnTheWay(45, () => makeAgentPort('p').walkTo('#70145111'));
    expect(r.ok, r.text).toBe(true);
    expect(r.text).toMatch(/hit on the way/);
    expect(gap()).toBeLessThan(4);
  });

  it('walkTo still stops at critical health', async () => {
    const r = await hitOnTheWay(35, () => makeAgentPort('p').walkTo('#70145111'));
    expect(r.ok).toBe(false);
    expect(r.text).toMatch(/health 35\/100 .*below the critical 40%/);
    expect(gap()).toBeGreaterThan(10);
  });

  it('use walks on through a hit to what it uses', async () => {
    await hitOnTheWay(45, () => makeAgentPort('p').use('#70145111'));
    expect(gap()).toBeLessThan(4);
    expect(host.sent).toContain(`use ${target.guid.toString(16)}`);
  });

  it('use still stops at critical health', async () => {
    const r = await hitOnTheWay(35, () => makeAgentPort('p').use('#70145111'));
    expect(r.ok).toBe(false);
    expect(r.text).toMatch(/below the critical 40%/);
    expect(host.sent).not.toContain(`use ${target.guid.toString(16)}`);
  });

  /** A quest item, a chest and an NPC 30 m off, and the act on each: what the fake host records when the action itself is sent. */
  const actions: Array<[string, () => Promise<{ ok: boolean; text?: string; message?: string }>, RegExp]> = [
    ['pickUp', () => makeAgentPort('p').pickUp!('Lever'), /^pickup 70145111/],
    ['loot', () => makeAgentPort('p').loot!(0x70145111, 'Key'), /^use 70145111/],
    ['give', () => makeAgentPort('p').give!('Letter', 'Lever'), /^give /],
  ];
  const asTarget = (name: string): void => {
    host.inv = [{ guid: 0x80000001, name: 'Letter', stack: 1, itemType: 0x80, where: 'main' } as never];
    if (name === 'give') { target.itemType = 0x10; target.objectDescFlags = 0; }
    if (name === 'loot') target.itemType = 0x200;
  };
  const sent = (what: RegExp): boolean => host.sent.some((l) => what.test(l));

  it.each(actions)('%s walks on through a hit to its target and then acts', async (name, act, what) => {
    asTarget(name);
    const r = await hitOnTheWay(45, act);
    expect(gap(), r.text ?? r.message).toBeLessThan(4);
    expect(sent(what), host.sent.join(',')).toBe(true);
    expect(r.text ?? r.message).not.toMatch(/under attack/);
  });

  it.each(actions)('%s is not sent when the walk up stops at critical health', async (name, act, what) => {
    asTarget(name);
    const r = await hitOnTheWay(35, act);
    expect(r.text ?? r.message).toMatch(/below the critical 40%/);
    expect(gap()).toBeGreaterThan(10);
    expect(sent(what)).toBe(false);
  });

  it.each(actions)('%s from beside the target moves nowhere first', async (name, act, what) => {
    asTarget(name);
    host.wall = () => false;
    target.x = host.me.x + (name === 'give' ? 0.8 : 1.5);
    const from = host.me.x;
    await hitOnTheWay(45, act);
    expect(host.me.x).toBe(from);
    expect(sent(what), host.sent.join(',')).toBe(true);
  });
});
