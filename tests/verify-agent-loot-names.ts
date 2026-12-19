/**
 * AgentApi.loot's 'open' phase against a container whose item names arrive after its guids (ViewContents 0x196 lists
 * guids only; each name follows in its own CreateObject, "???" until then). Before 2026-12-19 the loot filtered on the
 * first tick, found nothing, and answered ok "nothing matching /^Key$/ (5 items)" with a sure-drop Key in the list.
 *
 * All time here is the fake host's clock (FakeHost.t, advanced by run()) with vitest fake timers: no real waits.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AgentApi, type LootDecision } from '../packages/renderer/src/agent/AgentApi.ts';
import { LOOT_NAME_WAIT_MS } from '../packages/renderer/src/agent/corpseListing.ts';
import { FakeHost, run } from './_harness/agentFake.ts';

const CORPSE = 0x80005111;
const KEY = 0x80005201;
const PEA = 0x80005202;

type Row = { guid: number; name: string };

describe('loot: item names that arrive after the listing', () => {
  let host: FakeHost;
  let api: AgentApi;
  /** The container's items as the tracker lists them; a test renames a row to play a CreateObject landing. */
  let rows: Row[];
  /** Simulated times (host.t) of the Uses and pickups the loot sent. */
  let useAt: number[];
  let pickAt: Array<{ g: number; t: number }>;
  /** A Use of a container you view closes it (ACE Container.ActOnUse); else it opens, listing `rows`. */
  const installServer = () => {
    host.use = (g: number) => {
      host.sent.push(`use ${g.toString(16)}`);
      useAt.push(host.t);
      host.container = host.container?.guid === g ? null : { guid: g, items: rows };
      return true;
    };
    host.pickUp = (g: number) => {
      host.sent.push(`pickup ${g.toString(16)}`);
      pickAt.push({ g, t: host.t });
      const r = rows.find((x) => x.guid === g);
      if (r) { host.inv.push({ guid: g, name: r.name, where: 'main pack' }); rows.splice(rows.indexOf(r), 1); }
      return true;
    };
  };

  beforeEach(() => {
    vi.useFakeTimers();
    vi.spyOn(console, 'log').mockImplementation(() => {});
    host = new FakeHost();
    host.add({ guid: CORPSE, name: 'Corpse of Giant Rat', objectDescFlags: 0x2000, x: 80, y: 22 });
    rows = [];
    useAt = [];
    pickAt = [];
    installServer();
    api = new AgentApi(host);
  });
  afterEach(() => { vi.restoreAllMocks(); vi.useRealTimers(); });

  /** Step the simulated clock 100 ms at a time until the loot answers; `each` runs after every step (a late CreateObject). */
  const settle = async <T>(p: Promise<T>, maxMs: number, each: () => void = () => {}): Promise<T> => {
    let out: T | undefined;
    let done = false;
    void p.then((x) => { out = x; done = true; });
    for (let t = 0; t < maxMs && !done; t += 100) { run(api, host, 100); each(); await vi.advanceTimersByTimeAsync(100); }
    expect(done).toBe(true);
    return out as T;
  };

  it('a name that lands 400 ms after the Use is taken within a tick or two of landing, and not before', async () => {
    rows = [{ guid: KEY, name: '???' }, { guid: PEA, name: '???' }];
    let renamedAt = -1;
    const r = await settle(api.loot(CORPSE, '^Key$', undefined, {}), 30_000, () => {
      if (renamedAt < 0 && useAt.length && host.t - useAt[0]! >= 400) {
        renamedAt = host.t;
        rows[0]!.name = 'Key';
        rows[1]!.name = 'Pea';
      }
    });
    expect(r.ok).toBe(true);
    expect(r.message).toMatch(/took 1: Key/);
    expect(renamedAt).toBeGreaterThan(0);
    expect(pickAt.map((p) => p.g)).toEqual([KEY]);
    // No pick before the name was there, and none more than two 100 ms ticks after it (not a fixed delay).
    const lag = pickAt[0]!.t - renamedAt;
    expect(lag).toBeGreaterThanOrEqual(0);
    expect(lag).toBeLessThanOrEqual(200);
    expect(r).toMatchObject({ listed: 2, unnamed: 0, notTried: [] });
  });

  it('the decide path sees the real name, never "???", for a name that lands late', async () => {
    rows = [{ guid: KEY, name: '???' }];
    const seen: string[] = [];
    const decide = (it: { name: string }): LootDecision => { seen.push(it.name); return 'take'; };
    const r = await settle(api.loot(CORPSE, null, decide, {}), 30_000, () => {
      if (rows[0]?.name === '???' && useAt.length && host.t - useAt[0]! >= 400) rows[0].name = 'Key';
    });
    expect(r.ok).toBe(true);
    expect(seen.length).toBeGreaterThan(0);
    expect(seen).not.toContain('???');
    expect(new Set(seen)).toEqual(new Set(['Key']));
    expect(r.message).toMatch(/took 1: Key/);
  });

  it('names that never arrive answer ok:false "N item(s) with no name yet" at the cap, with the structured fields', async () => {
    rows = [{ guid: KEY, name: '???' }, { guid: PEA, name: '???' }];
    const r = await settle(api.loot(CORPSE, '^Key$', undefined, {}), 30_000);
    expect(r.ok).toBe(false);
    expect(r.message).toMatch(/2 item\(s\) with no name yet/);
    expect(r).toMatchObject({ listed: 2, unnamed: 2, notTried: [] });
    expect(host.sent.filter((x) => x.startsWith('pickup'))).toEqual([]);
    // The answer came when the cap passed (simulated time since the open), within the 100 ms step.
    const opened = useAt[0]!;
    expect(host.t - opened).toBeGreaterThanOrEqual(LOOT_NAME_WAIT_MS);
    expect(host.t - opened).toBeLessThanOrEqual(LOOT_NAME_WAIT_MS + 300);
  });

  it('a listing whose names are already resolved is not delayed: a no-match answers on the first open tick', async () => {
    rows = [{ guid: PEA, name: 'Pea' }];
    const r = await settle(api.loot(CORPSE, '^Key$', undefined, {}), 30_000);
    expect(r.ok).toBe(true);
    expect(r.message).toMatch(/nothing matching \/\^Key\$\/ \(1 items\)/);
    expect(host.t - useAt[0]!).toBeLessThanOrEqual(200);
    expect(r).toMatchObject({ listed: 1, unnamed: 0, notTried: [] });
  });

  describe('expectItem', () => {
    it('reopens an empty listing once, about 1 s after the Use that closes it, and never twice', async () => {
      const r = await settle(api.loot(CORPSE, '^Key$', undefined, { expectItem: true }), 30_000);
      expect(r.ok).toBe(true);
      expect(r.message).toMatch(/is empty/);
      // open, close, open: three Uses, and the last one is not followed by a fourth.
      expect(useAt).toHaveLength(3);
      expect(useAt[2]! - useAt[1]!).toBeGreaterThanOrEqual(AgentApi.LOOT_EXPECT_REOPEN_MS);
      expect(useAt[2]! - useAt[1]!).toBeLessThanOrEqual(AgentApi.LOOT_EXPECT_REOPEN_MS + 300);
      await settle(Promise.resolve(), 5000);
      expect(useAt).toHaveLength(3);
    });

    it('takes what the reopened listing shows (the server filled the corpse after the first open)', async () => {
      let opens = 0;
      const use = host.use;
      host.use = (g: number) => {
        const was = host.container;
        const ok = use(g);
        if (!was && host.container && ++opens === 2) rows.push({ guid: KEY, name: 'Key' });
        return ok;
      };
      const r = await settle(api.loot(CORPSE, '^Key$', undefined, { expectItem: true }), 30_000);
      expect(r.ok).toBe(true);
      expect(r.message).toMatch(/took 1: Key/);
      expect(useAt).toHaveLength(3);
    });

    it('also reopens a resolved listing with no match, once', async () => {
      rows = [{ guid: PEA, name: 'Pea' }];
      const r = await settle(api.loot(CORPSE, '^Key$', undefined, { expectItem: true }), 30_000);
      expect(r.ok).toBe(true);
      expect(useAt).toHaveLength(3);
    });

    it('without it an empty listing is not reopened', async () => {
      const r = await settle(api.loot(CORPSE, '^Key$', undefined, {}), 30_000);
      expect(r.ok).toBe(true);
      expect(r.message).toMatch(/is empty/);
      expect(useAt).toHaveLength(1);
    });

    it('does not reopen when something was found', async () => {
      rows = [{ guid: KEY, name: 'Key' }];
      const r = await settle(api.loot(CORPSE, '^Key$', undefined, { expectItem: true }), 30_000);
      expect(r.message).toMatch(/took 1: Key/);
      expect(useAt).toHaveLength(1);
    });
  });
});
