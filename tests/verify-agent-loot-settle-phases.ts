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
    const p = r!.phases as { peaceMs: number; settleMs: number; openMs: number; takeMs: number; closeMs: number; totalMs: number; startedPeaceful: boolean; serverConfirmed: boolean; closeSentMs: number | null };
    expect(Object.keys(p).sort()).toEqual(['closeMs', 'closeSentMs', 'openMs', 'peaceMs', 'serverConfirmed', 'settleMs', 'startedPeaceful', 'takeMs', 'totalMs']);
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

  it('in combat mode, the server\'s own report of peace ends the wait: the Use goes out then, not at the 1.5 s minimum', async () => {
    host.me.combatMode = 'melee';
    (host.me as unknown as { serverMode?: string }).serverMode = 'melee';
    // The mode lands in the client at once (the fake) and the server reports it 300 ms later.
    host.setCombatMode = (m: string) => { host.sent.push(`mode ${m}`); host.me.combatMode = m as never; setTimeout(() => { (host.me as unknown as { serverMode?: string }).serverMode = m; }, 300); };
    const r = await settle(api, host, api.loot(null, null), 30_000);
    expect(r).toMatchObject({ ok: true });
    expect(useAt! - t0).toBeGreaterThanOrEqual(300);
    expect(useAt! - t0).toBeLessThan(1500);
    expect(r!.phases).toMatchObject({ startedPeaceful: false, serverConfirmed: true });
    expect(r!.message).toMatch(/\(switched to peace mode to loot\)/);
  });

  it('a server that already said peace while the client was in melee (a request still on its way) proves nothing: the 1.5 s minimum holds', async () => {
    host.me.combatMode = 'melee';
    (host.me as unknown as { serverMode?: string }).serverMode = 'peace';
    const r = await settle(api, host, api.loot(null, null), 30_000);
    expect(r).toMatchObject({ ok: true });
    expect(useAt! - t0).toBeGreaterThanOrEqual(1500);
    expect(r!.phases).toMatchObject({ serverConfirmed: false });
  });

  it('in combat mode with the server still reporting melee, nothing is sent until it reports peace (the 8 s peace wait is unchanged)', async () => {
    host.me.combatMode = 'melee';
    (host.me as unknown as { serverMode?: string }).serverMode = 'melee';
    // The mode change is stuck behind a swing: the client says peace, the server has not.
    host.setCombatMode = (m: string) => { host.sent.push(`mode ${m}`); host.me.combatMode = m as never; setTimeout(() => { (host.me as unknown as { serverMode?: string }).serverMode = m; }, 5000); };
    const r = await settle(api, host, api.loot(null, null), 30_000);
    expect(r).toMatchObject({ ok: true });
    expect(useAt! - t0).toBeGreaterThanOrEqual(5000);
    expect(r!.phases).toMatchObject({ serverConfirmed: true });
  });

  describe('the close of the corpse', () => {
    const SECOND = 0x80000073;
    /** A corpse that opens on the first Use and shuts on the second; every Use is stamped. */
    const uses: number[] = [];
    beforeEach(() => {
      uses.length = 0;
      host.use = (g: number) => {
        host.sent.push(`use ${g.toString(16)}`);
        uses.push(host.t);
        host.container = host.container?.guid === g ? null : { guid: g, items: [] };
        return true;
      };
    });

    it('an empty corpse is closed once the client is free, not on the tick the listing is seen with the opening Use still unanswered', async () => {
      host.me.combatMode = 'peace';
      // The opening Use's own answer (UseDone) arrives 700 ms after it: the client is busy until then.
      host.busy = () => uses.length > 0 && host.t < uses[0] + 700;
      const r = await settle(api, host, api.loot(null, null, undefined, { close: true }), 30_000);
      expect(r).toMatchObject({ ok: true });
      expect(r!.message).toMatch(/is empty/);
      expect(uses).toHaveLength(2);
      expect(uses[1] - uses[0]).toBeGreaterThanOrEqual(700);
      expect(host.container).toBeNull();
      const p = r!.phases as { closeMs: number; closeSentMs: number | null };
      expect(p.closeSentMs).toBeGreaterThanOrEqual(500);
      expect(p.closeMs).toBeLessThan(1500);
    });

    it('a client that stays busy does not hold the close back for ever: it is sent after LOOT_CLOSE_BUSY_MS and the answer still comes inside LOOT_CLOSE_BUSY_MS + LOOT_CLOSE_WAIT_MS', async () => {
      host.me.combatMode = 'peace';
      host.busy = () => uses.length > 0 && host.t < uses[0] + 60_000;
      const r = await settle(api, host, api.loot(null, null, undefined, { close: true }), 30_000);
      expect(r).toMatchObject({ ok: true });
      expect(uses).toHaveLength(2);
      expect(uses[1] - uses[0]).toBeGreaterThanOrEqual(AgentApi.LOOT_CLOSE_BUSY_MS);
      expect(uses[1] - uses[0]).toBeLessThan(AgentApi.LOOT_CLOSE_BUSY_MS + 400);
      expect((r!.phases as { closeMs: number }).closeMs).toBeLessThanOrEqual(AgentApi.LOOT_CLOSE_BUSY_MS + AgentApi.LOOT_CLOSE_WAIT_MS + 200);
    });

    it('a corpse that shuts by itself while the close waits for a busy client is not used again (that would open it): exactly one Use, and it ends shut', async () => {
      host.me.combatMode = 'peace';
      // The client stays busy for 60 s; the corpse shuts 300 ms after it opened (the server closed it, or it was out of range).
      host.busy = () => uses.length > 0 && host.t < uses[0] + 60_000;
      const base = host.use;
      host.use = (g: number) => { const ok = base(g); if (uses.length === 1) setTimeout(() => { host.container = null; }, 300); return ok; };
      const r = await settle(api, host, api.loot(null, null, undefined, { close: true }), 30_000);
      expect(r).toMatchObject({ ok: true });
      expect(uses).toHaveLength(1);
      expect(host.container).toBeNull();
      const p = r!.phases as { closeMs: number; closeSentMs: number | null };
      expect(p.closeSentMs).toBeNull();
      expect(p.closeMs).toBeLessThanOrEqual(AgentApi.LOOT_CLOSE_BUSY_MS + 200);
    });

    it('a close that waited for the client still gets the whole shut-wait counted from its Use', async () => {
      host.me.combatMode = 'peace';
      host.busy = () => uses.length > 0 && host.t < uses[0] + 1_000;
      // The closing Use is sent once the client is free (about 1 s) but the corpse never shuts.
      host.use = (g: number) => { host.sent.push(`use ${g.toString(16)}`); uses.push(host.t); if (uses.length === 1) host.container = { guid: g, items: [] }; return true; };
      const r = await settle(api, host, api.loot(null, null, undefined, { close: true }), 30_000);
      expect(r).toMatchObject({ ok: true });
      expect(uses).toHaveLength(2);
      const p = r!.phases as { closeMs: number; closeSentMs: number | null };
      expect(p.closeMs - (p.closeSentMs ?? 0)).toBeGreaterThanOrEqual(AgentApi.LOOT_CLOSE_WAIT_MS);
      expect(p.closeMs - (p.closeSentMs ?? 0)).toBeLessThan(AgentApi.LOOT_CLOSE_WAIT_MS + 300);
    });

    it('a free client closes at once, as before (no wait added to a loot that took items)', async () => {
      host.me.combatMode = 'peace';
      const r = await settle(api, host, api.loot(null, null, undefined, { close: true }), 30_000);
      expect(r).toMatchObject({ ok: true });
      expect(uses).toHaveLength(2);
      expect((r!.phases as { closeSentMs: number | null }).closeSentMs).toBe(0);
      expect((r!.phases as { closeMs: number }).closeMs).toBeLessThanOrEqual(300);
    });
  });

  describe('max: take at most so many', () => {
    const items = [0x80000072, 0x80000073, 0x80000074].map((guid) => ({ guid, name: 'Protection Orb' }));
    beforeEach(() => {
      host.use = (g: number) => { host.sent.push(`use ${g.toString(16)}`); host.container = host.container?.guid === g ? null : { guid: g, items }; return true; };
    });

    it('max 1 takes one of three matches and lists the rest as not tried; no pick is sent for them', async () => {
      host.me.combatMode = 'peace';
      const r = await settle(api, host, api.loot(null, '^Protection Orb$', undefined, { close: true, max: 1 }), 30_000);
      expect(r).toMatchObject({ ok: true });
      expect(host.sent.filter((x) => x.startsWith('pickup '))).toHaveLength(1);
      expect(r!.message).toMatch(/^took 1: [^;]+; not tried: Protection Orb, Protection Orb$/m);
    });

    it('with no max every match is taken', async () => {
      host.me.combatMode = 'peace';
      const r = await settle(api, host, api.loot(null, '^Protection Orb$', undefined, { close: true }), 30_000);
      expect(r!.message).toMatch(/^took 3: /);
      expect(host.sent.filter((x) => x.startsWith('pickup '))).toHaveLength(3);
    });

    it('the surface and the tool pass it: ac_loot max reaches loot as an option, and a bad value is ignored', async () => {
      const { TOOL_BY_NAME } = await import('../tools/ac-agent/tools.ts');
      const seen: unknown[][] = [];
      const caller = { call: async (_m: string, args: unknown[] = []) => { seen.push(args); return { ok: true, message: 'x' }; }, notice: null } as never;
      const { TOOL_CALLER } = await import('../tools/ac-agent/tools.ts');
      await TOOL_CALLER.run(caller, () => TOOL_BY_NAME.get('ac_loot')!.run({ target: '#80000070', match: 'x', max: 1 }));
      await TOOL_CALLER.run(caller, () => TOOL_BY_NAME.get('ac_loot')!.run({ target: '#80000070', match: 'x' }));
      expect(seen[0]).toEqual([0x80000070, 'x', { max: 1 }]);
      expect(seen[1]).toEqual([0x80000070, 'x']);
    });
  });

  it('lootAnswer drops a malformed phases value (a page without the field, or a bad one) instead of passing it on', () => {
    expect(lootAnswer({ text: 'x', data: { taken: [1] } }).phases).toBeUndefined();
    expect(lootAnswer({ text: 'x', data: { phases: 'nope' } }).phases).toBeUndefined();
    expect(lootAnswer({ text: 'x', data: { phases: { peaceMs: 1 } } }).phases).toBeUndefined();
  });
});
