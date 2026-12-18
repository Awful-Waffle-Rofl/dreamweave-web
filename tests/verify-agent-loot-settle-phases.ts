/**
 * Strict fightLoot kill cycle (Phase 3 F12): AgentApi.loot's opening Use and its `phases`.
 *
 *  - a character already in peace mode (and not busy) sends the Use on the first tick: the 1.5 s minimum settle is for a mode change still landing, and there is none;
 *  - a character in combat mode still waits for the mode to take, and the 1.5 s minimum still holds (the 2026-10-12 mid-swing loots);
 *  - a busy client still holds the Use back even in peace mode;
 *  - the answer carries `phases` (peace wait, settle, open, take, close, total) and `startedPeaceful`, the message text is untouched, and the tool's `data` and the port's
 *    answer carry them to the strict runner.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AgentApi } from '../packages/renderer/src/agent/AgentApi.ts';
import { result } from '../tools/ac-agent/tools.ts';
import { lootAnswer } from '../tools/playtest/session.ts';
import { FakeHost, run } from './_harness/agentFake.ts';

const CORPSE = 0x80000070;
const ITEM = 0x80000072;

/** Run the page's ticks until the promise settles (or `ms` pass). */
async function settle<T>(api: AgentApi, host: FakeHost, p: Promise<T>, ms: number): Promise<T | null> {
  let out: T | null = null;
  let done = false;
  void p.then((x) => { out = x; done = true; });
  for (let t = 0; t < ms && !done; t += 100) { run(api, host, 100); await Promise.resolve(); await Promise.resolve(); }
  return out;
}

describe('AgentApi.loot: the opening Use and its phases', () => {
  let host: FakeHost;
  let api: AgentApi;
  let useAt: number | null;
  let t0: number;
  beforeEach(() => {
    vi.useFakeTimers();
    host = new FakeHost();
    api = new AgentApi(host);
    vi.spyOn(console, 'log').mockImplementation(() => {});
    host.add({ guid: CORPSE, name: 'Corpse of Young Mosswart', objectDescFlags: 0x2000, x: 82, y: 23 });
    useAt = null;
    host.use = (g: number) => {
      host.sent.push(`use ${g.toString(16)}`);
      if (useAt === null) useAt = host.t;
      host.container = { guid: g, items: [{ guid: ITEM, name: 'Drudge Charm' }] };
      return true;
    };
    host.pickUp = (g: number) => { host.sent.push(`pickup ${g.toString(16)}`); host.inv.push({ guid: g, name: 'Drudge Charm', where: 'main pack' }); return true; };
    t0 = host.t;
  });
  afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); });

  it('in peace mode and not busy the Use goes out on the first tick, with no mode change asked', async () => {
    host.me.combatMode = 'peace';
    const r = await settle(api, host, api.loot(null, null), 30_000);
    expect(r).toMatchObject({ ok: true });
    expect(useAt).not.toBeNull();
    expect(useAt! - t0).toBeLessThanOrEqual(200);
    expect(host.sent.filter((x) => x.startsWith('mode '))).toEqual([]);
    // The first tick is 100 ms in (the page's tick rate): the Use goes out on it, so the peace wait and the settle are both that one tick.
    expect(r!.phases).toMatchObject({ startedPeaceful: true, peaceMs: useAt! - t0, settleMs: useAt! - t0 });
  });

  it('in combat mode it asks for peace and the Use still waits for the 1.5 s minimum', async () => {
    host.me.combatMode = 'melee';
    const r = await settle(api, host, api.loot(null, null), 30_000);
    expect(r).toMatchObject({ ok: true });
    expect(host.sent).toContain('mode peace');
    expect(useAt! - t0).toBeGreaterThanOrEqual(1500);
    expect(r!.phases).toMatchObject({ startedPeaceful: false });
    expect((r!.phases as { settleMs: number }).settleMs).toBeGreaterThanOrEqual(1500);
    expect(r!.message).toMatch(/\(switched to peace mode to loot\)/);
  });

  it('a busy client holds the Use back even in peace mode, until it is free', async () => {
    host.me.combatMode = 'peace';
    let busyUntil = t0 + 700;
    host.busy = () => host.t < busyUntil;
    const r = await settle(api, host, api.loot(null, null), 30_000);
    expect(r).toMatchObject({ ok: true });
    expect(useAt! - t0).toBeGreaterThanOrEqual(700);
    expect(useAt! - t0).toBeLessThan(1500);
    busyUntil = 0;
  });

  it('a peace mode the server has not confirmed (client says peace, server says melee) is not "started peaceful": the 1.5 s minimum holds', async () => {
    host.me.combatMode = 'peace';
    (host.me as unknown as { serverMode?: string }).serverMode = 'melee';
    const r = await settle(api, host, api.loot(null, null), 30_000);
    expect(r).toMatchObject({ ok: true });
    expect(r!.phases).toMatchObject({ startedPeaceful: false });
    expect(useAt! - t0).toBeGreaterThanOrEqual(1500);
  });

  it('the answer carries the phases (open, take, total) and the console gets one line; the message text has no phases in it', async () => {
    host.me.combatMode = 'peace';
    const r = await settle(api, host, api.loot(null, null), 30_000);
    const p = r!.phases as { peaceMs: number; settleMs: number; openMs: number; takeMs: number; closeMs: number; totalMs: number; startedPeaceful: boolean };
    expect(Object.keys(p).sort()).toEqual(['closeMs', 'openMs', 'peaceMs', 'settleMs', 'startedPeaceful', 'takeMs', 'totalMs']);
    expect(p.totalMs).toBeGreaterThan(0);
    expect(p.settleMs + p.openMs + p.takeMs + p.closeMs).toBe(p.totalMs);
    expect(r!.message).not.toMatch(/phases|peace wait/);
    const lines = (console.log as unknown as { mock: { calls: unknown[][] } }).mock.calls.map((c) => String(c[0])).filter((l) => /loot Corpse of Young Mosswart/.test(l));
    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatch(/ok in \d+ ms \(peace wait \d+, before the Use \d+, open \d+, take \d+, close \d+; started in peace\)/);
    // The tool's data and the strict port's answer carry them to the runner.
    expect(result(r!).data?.phases).toEqual(p);
    expect(lootAnswer({ text: r!.message, data: result(r!).data }).phases).toEqual(p);
  });

  it('lootAnswer drops a malformed phases value (a page without the field, or a bad one) instead of passing it on', () => {
    expect(lootAnswer({ text: 'x', data: { taken: [1] } }).phases).toBeUndefined();
    expect(lootAnswer({ text: 'x', data: { phases: 'nope' } }).phases).toBeUndefined();
    expect(lootAnswer({ text: 'x', data: { phases: { peaceMs: 1 } } }).phases).toBeUndefined();
  });
});
