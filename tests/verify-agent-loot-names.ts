/**
 * AgentApi.loot's 'open' phase against a container whose item names arrive after its guids (ViewContents 0x196 lists
 * guids only; each name follows in its own CreateObject, "???" until then). Before 2026-12-19 the loot filtered on the
 * first tick, found nothing, and answered ok "nothing matching /^Key$/ (5 items)" with a sure-drop Key in the list.
 *
 * All time here is the fake host's clock (FakeHost.t, advanced by run()) with vitest fake timers: no real waits.
 * The latency pins are exact tick counts MEASURED on origin/main's loot (cc0b1d501), not tolerances: a listing whose names
 * are already there is answered, and picked from, on the very ticks the code before this change used, so one extra tick fails.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AgentApi, lootCallOptions, type LootDecision } from '../packages/renderer/src/agent/AgentApi.ts';
import { LOOT_NAME_WAIT_MS } from '../packages/renderer/src/agent/corpseListing.ts';
import { CORPSE_UNNAMED_ATTEMPTS, CorpseBook, corpseBookSettings } from '../packages/renderer/src/agent/macro/corpseBook.ts';
import { ALL_MODULES_OFF, type RoutineProfile } from '../packages/shared/src/routines/index.ts';
import { lootOptionsArg } from '../tools/ac-agent/tools.ts';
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
  /** Simulated times (host.t) of the Uses and pickups the loot sent, and of the answer. */
  let useAt: number[];
  let pickAt: Array<{ g: number; t: number }>;
  let answeredAt: number;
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
    answeredAt = -1;
    installServer();
    api = new AgentApi(host);
  });
  afterEach(() => { vi.restoreAllMocks(); vi.useRealTimers(); });

  /** Step the simulated clock 100 ms at a time until the loot answers; `each` runs after every step (a late CreateObject). */
  const settle = async <T>(p: Promise<T>, maxMs: number, each: () => void = () => {}): Promise<T> => {
    let out: T | undefined;
    let done = false;
    void p.then((x) => { out = x; done = true; answeredAt = host.t; });
    for (let t = 0; t < maxMs && !done; t += 100) { run(api, host, 100); each(); await vi.advanceTimersByTimeAsync(100); }
    expect(done).toBe(true);
    return out as T;
  };

  describe('latency: a listing whose names are already there is not delayed (ticks measured on origin/main)', () => {
    it('a resolved match is picked 200 ms after the Use (listing seen on the next tick, the pick on the one after)', async () => {
      rows = [{ guid: KEY, name: 'Key' }];
      const r = await settle(api.loot(CORPSE, '^Key$', undefined, {}), 30_000);
      expect(r.message).toMatch(/took 1: Key/);
      expect(pickAt).toEqual([{ g: KEY, t: useAt[0]! + 200 }]);
    });

    it('a resolved no-match answers 100 ms after the Use, and an empty listing the same', async () => {
      rows = [{ guid: PEA, name: 'Pea' }];
      const r = await settle(api.loot(CORPSE, '^Key$', undefined, {}), 30_000);
      expect(r.ok).toBe(true);
      expect(r.message).toMatch(/nothing matching \/\^Key\$\/ \(1 items\)/);
      expect(answeredAt - useAt[0]!).toBe(100);
      useAt = [];
      host.container = null;
      rows = [];
      const e = await settle(api.loot(CORPSE, '^Key$', undefined, {}), 30_000);
      expect(e.message).toMatch(/is empty/);
      expect(answeredAt - useAt[0]!).toBe(100);
    });

    it('the answer carries the structured listing facts beside the unchanged message', async () => {
      rows = [{ guid: PEA, name: 'Pea' }];
      const r = await settle(api.loot(CORPSE, '^Key$', undefined, {}), 30_000);
      expect(r).toMatchObject({ listed: 1, unnamed: 0, notTried: [] });
    });

    it('a rule loot of a resolved listing is not delayed either', async () => {
      rows = [{ guid: KEY, name: 'Key' }];
      const r = await settle(api.loot(CORPSE, null, () => 'take', {}), 30_000);
      expect(r.message).toMatch(/took 1: Key/);
      expect(pickAt[0]!.t - useAt[0]!).toBe(200);
    });
  });

  it('a name that lands 400 ms after the Use is picked as fast as a resolved listing, one tick after the plan: 200 ms after the rename', async () => {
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
    expect(renamedAt).toBe(useAt[0]! + 400);
    // The same 200 ms the resolved case above needs after the listing is first seen: no delay after the name lands, none before.
    expect(pickAt).toEqual([{ g: KEY, t: renamedAt + 200 }]);
    expect(r).toMatchObject({ listed: 2, unnamed: 0, notTried: [] });
  });

  it('a Gold Key named a moment after the Key is not lost: with a filter every name is waited for (Key|Gold Key)', async () => {
    rows = [{ guid: KEY, name: 'Key' }, { guid: PEA, name: '???' }];
    const r = await settle(api.loot(CORPSE, 'Key', undefined, {}), 30_000, () => {
      if (rows[1]?.name === '???' && useAt.length && host.t - useAt[0]! >= 2500) rows[1].name = 'Gold Key';
    });
    expect(r.ok).toBe(true);
    expect(r.message).toMatch(/took 2: /);
    expect(pickAt.map((p) => p.g).sort()).toEqual([KEY, PEA].sort());
    expect(r).toMatchObject({ unnamed: 0 });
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

  it('the decide path at the cap takes the named items and says how many it left for want of a name, in the message and in `left`', async () => {
    rows = [{ guid: KEY, name: 'Key' }, { guid: PEA, name: '???' }];
    const seen: string[] = [];
    const r = await settle(api.loot(CORPSE, null, (it) => { seen.push(it.name); return 'take'; }, {}), 30_000);
    expect(seen).not.toContain('???');
    expect(r.message).toMatch(/took 1: Key; left 1: 1 item\(s\) with no name yet/);
    expect(r).toMatchObject({ ok: true, listed: 2, unnamed: 1 });
    expect(host.t - useAt[0]!).toBeGreaterThanOrEqual(LOOT_NAME_WAIT_MS);
  });

  it('names that never arrive answer ok:false "N item(s) with no name yet" at the cap, with the structured fields', async () => {
    rows = [{ guid: KEY, name: '???' }, { guid: PEA, name: '???' }];
    const r = await settle(api.loot(CORPSE, '^Key$', undefined, {}), 30_000);
    expect(r.ok).toBe(false);
    expect(r.message).toMatch(/2 item\(s\) with no name yet/);
    expect(r).toMatchObject({ listed: 2, unnamed: 2, notTried: [] });
    expect(host.sent.filter((x) => x.startsWith('pickup'))).toEqual([]);
    // The cap is counted from the tick the listing was first seen (the tick after the Use): the answer comes on the tick it passes.
    expect(answeredAt - useAt[0]!).toBe(100 + LOOT_NAME_WAIT_MS);
  });

  describe('expectItem', () => {
    it('reopens an empty listing once, about 1 s after the Use that closes it, and never twice', async () => {
      const r = await settle(api.loot(CORPSE, '^Key$', undefined, { expectItem: true }), 30_000);
      expect(r.ok).toBe(true);
      expect(r.message).toMatch(/is empty/);
      // open, close, open: three Uses, and the last one is not followed by a fourth.
      expect(useAt).toHaveLength(3);
      expect(useAt[2]! - useAt[1]!).toBe(AgentApi.LOOT_EXPECT_REOPEN_MS);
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

    it('reopens a listing whose names never came, once: the second open can have them (the corpse fills in)', async () => {
      rows = [{ guid: KEY, name: '???' }];
      let opens = 0;
      const use = host.use;
      host.use = (g: number) => {
        const was = host.container;
        const ok = use(g);
        if (!was && host.container && ++opens === 2) rows[0]!.name = 'Key';
        return ok;
      };
      const r = await settle(api.loot(CORPSE, '^Key$', undefined, { expectItem: true }), 60_000);
      expect(r.ok).toBe(true);
      expect(r.message).toMatch(/took 1: Key/);
      expect(useAt).toHaveLength(3);
      // And with names that never come: still one reopen, then the unnamed answer.
      host.container = null;
      useAt = [];
      pickAt = [];
      rows = [{ guid: PEA, name: '???' }];
      opens = -10;
      const u = await settle(api.loot(CORPSE, '^Key$', undefined, { expectItem: true }), 60_000);
      expect(u.ok).toBe(false);
      expect(u.message).toMatch(/no name yet/);
      expect(useAt).toHaveLength(3);
    });

    it('the close goes out only when the client is free, and the reopen follows 1 s after it (a busy window)', async () => {
      let busyUntil = 0;
      const use = host.use;
      host.use = (g: number) => { const ok = use(g); if (useAt.length === 1) busyUntil = host.t + 800; return ok; };
      host.busy = () => host.t < busyUntil;
      const r = await settle(api.loot(CORPSE, '^Key$', undefined, { expectItem: true }), 60_000);
      expect(r.ok).toBe(true);
      expect(useAt).toHaveLength(3);
      expect(useAt[1]!).toBeGreaterThanOrEqual(busyUntil);
      expect(useAt[2]! - useAt[1]!).toBeGreaterThanOrEqual(AgentApi.LOOT_EXPECT_REOPEN_MS);
    });

    it('a busy tick after the name cap does not start the name wait again: the close goes out the first free tick', async () => {
      rows = [{ guid: KEY, name: '???' }];
      let busyFrom = -1;
      let busyUntil = -1;
      const use = host.use;
      host.use = (g: number) => { const ok = use(g); if (useAt.length === 1) { busyFrom = host.t + 3000; busyUntil = host.t + 3500; } return ok; };
      host.busy = () => host.t >= busyFrom && host.t < busyUntil && busyFrom >= 0;
      await settle(api.loot(CORPSE, '^Key$', undefined, { expectItem: true }), 60_000);
      // The cap passes at +3100 (the listing was first seen at +100); busy until +3500: the close goes out on the first free tick, +3500,
      // not a fresh 3 s name wait later.
      expect(useAt[1]).toBe(busyUntil);
    });

    it('with close:true (the page\'s call): open, close, open, then the finishing close, and the container ends shut', async () => {
      const r = await settle(api.loot(CORPSE, '^Key$', undefined, { expectItem: true, close: true }), 60_000);
      expect(r.ok).toBe(true);
      expect(r.message).toMatch(/is empty/);
      expect(useAt).toHaveLength(4);
      expect(host.container).toBeNull();
    });

    it('with close:true and an item on the reopen: it is taken, then the corpse is shut', async () => {
      let opens = 0;
      const use = host.use;
      host.use = (g: number) => {
        const was = host.container;
        const ok = use(g);
        if (!was && host.container && ++opens === 2) rows.push({ guid: KEY, name: 'Key' });
        return ok;
      };
      const r = await settle(api.loot(CORPSE, '^Key$', undefined, { expectItem: true, close: true }), 60_000);
      expect(r.message).toMatch(/took 1: Key/);
      expect(useAt).toHaveLength(4);
      expect(host.container).toBeNull();
    });

    it('a close that never takes ends with the listing as it is (no second reopen)', async () => {
      const use = host.use;
      let uses = 0;
      host.use = (g: number) => { ++uses; if (uses === 2) { host.sent.push(`use ${g.toString(16)}`); useAt.push(host.t); return true; } return use(g); };
      const r = await settle(api.loot(CORPSE, '^Key$', undefined, { expectItem: true }), 60_000);
      expect(r.ok).toBe(true);
      expect(r.message).toMatch(/is empty/);
      expect(useAt).toHaveLength(2);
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

describe('the loot options object: one shape from the tool to the page', () => {
  it('lootOptionsArg builds {max, expectItem} from ac_loot\'s arguments, or null when none is set', () => {
    expect(lootOptionsArg({})).toBeNull();
    expect(lootOptionsArg({ max: 1 })).toEqual({ max: 1 });
    expect(lootOptionsArg({ max: '2' })).toEqual({ max: 2 });
    expect(lootOptionsArg({ max: 'x' })).toBeNull();
    expect(lootOptionsArg({ expect_item: true })).toEqual({ expectItem: true });
    expect(lootOptionsArg({ expect_item: 'true', max: 3 })).toEqual({ max: 3, expectItem: true });
    expect(lootOptionsArg({ expect_item: false })).toBeNull();
  });

  it('the page reads the object, and a bare number is still {max} (an older caller is not silently dropped)', () => {
    expect(lootCallOptions({ max: 2, expectItem: true })).toEqual({ max: 2, expectItem: true });
    expect(lootCallOptions(3)).toEqual({ max: 3 });
    expect(lootCallOptions(2.9)).toEqual({ max: 2 });
    expect(lootCallOptions(0)).toEqual({});
    expect(lootCallOptions(null)).toEqual({});
    expect(lootCallOptions(undefined)).toEqual({});
    expect(lootCallOptions({ expectItem: false })).toEqual({});
  });
});

describe('CorpseBook.unnamedFailed: its own small attempt count, whatever BlacklistCorpseOpenAttemptCount is', () => {
  it('sets the corpse aside on the third unnamed loot, counts again after the blacklist time, and a finished corpse starts over', () => {
    for (const attempts of [1, 2, 30, 1000]) {
      const s = corpseBookSettings({ BlacklistCorpseOpenAttemptCount: attempts, BlacklistCorpseOpenTimeoutSeconds: 100 });
      const b = new CorpseBook();
      b.observe([1], 0, s);
      expect([b.unnamedFailed(1, 0), b.unnamedFailed(1, 1000)]).toEqual([false, false]);
      expect(b.skipped(1, 1000, s)).toBe(false);
      expect(b.unnamedFailed(1, 2000)).toBe(true);
      expect(b.skipped(1, 3000, s)).toBe(true);
      expect(b.skipped(1, 2000 + 100_000, s)).toBe(false);
      expect(b.unnamedFailed(1, 200_000)).toBe(false); // a new count after the blacklist
    }
    const s = corpseBookSettings({});
    const b = new CorpseBook();
    b.observe([2], 0, s);
    b.unnamedFailed(2, 0);
    b.unnamedFailed(2, 1);
    b.complete(2, 2);
    expect(b.unnamedFailed(2, 3)).toBe(false); // complete() starts the count over (else this would be the third)
  });
});

describe('RoutineEngine.lootOne: a corpse whose names never came is not finished', () => {
  let host: FakeHost;
  let api: AgentApi;
  const profile = (): RoutineProfile => ({
    name: 'Loot', modules: { ...ALL_MODULES_OFF, looting: true, combat: true, inventory: true },
    initialState: 'Hunt', loot: [], buffSets: [], routes: [], macro: true,
    states: [{ name: 'Hunt', rules: [] }],
    settings: { AttackDistance: 20, EnableLooting: true, EnableBuffing: false, BlacklistCorpseOpenTimeoutSeconds: 3600 },
  });
  const tick = async (ms: number) => { for (let t = 0; t < ms; t += 100) { run(api, host, 100); await vi.advanceTimersByTimeAsync(100); } };
  const uses = () => host.sent.filter((x) => x === `use ${CORPSE.toString(16)}`).length;
  let act: (a: unknown, p: RoutineProfile) => Promise<{ ok: boolean; message: string } | null>;
  /** One loot-corpse step, run on the simulated clock until it answers. */
  const step = async (p: RoutineProfile) => {
    let out: { ok: boolean; message: string } | null | undefined;
    let done = false;
    void act({ kind: 'loot-corpse', name: 'Corpse of Giant Rat' }, p).then((x) => { out = x; done = true; });
    for (let t = 0; t < 60_000 && !done; t += 100) await tick(100);
    expect(done).toBe(true);
    return out!;
  };

  beforeEach(() => {
    vi.useFakeTimers();
    vi.spyOn(console, 'log').mockImplementation(() => {});
    host = new FakeHost();
    api = new AgentApi(host);
    host.add({ guid: CORPSE, name: 'Corpse of Giant Rat', objectDescFlags: 0x2000, x: 80, y: 22 });
    host.appraisals.set(CORPSE, 'Corpse of Giant Rat\nKilled by Claude Test.');
    host.use = (g: number) => { host.sent.push(`use ${g.toString(16)}`); host.container = host.container?.guid === g ? null : { guid: g, items: [{ guid: KEY, name: '???' }] }; return true; };
    const p = profile();
    api.routine.start(p);
    act = (api.routine as unknown as { act(a: unknown, p: RoutineProfile): Promise<{ ok: boolean; message: string } | null> }).act.bind(api.routine);
  });
  afterEach(() => { api.routine.stop(); vi.restoreAllMocks(); vi.useRealTimers(); });

  it('an unnamed answer is an attempt, not a finish: looted again, and set aside after CORPSE_UNNAMED_ATTEMPTS (3), at the default BlacklistCorpseOpenAttemptCount (30)', async () => {
    expect(corpseBookSettings(profile().settings ?? {}).openAttempts).toBe(30);
    expect(CORPSE_UNNAMED_ATTEMPTS).toBe(3);
    const first = await step(profile());
    expect(first.message).toMatch(/no name yet/);
    expect(first.message).not.toMatch(/skipping it/);
    const usesAfterFirst = uses();
    const second = await step(profile());
    expect(uses()).toBeGreaterThan(usesAfterFirst); // asked again, not "set aside" as a finished corpse
    expect(second.message).not.toMatch(/skipping it/);
    const third = await step(profile());
    expect(third.message).toMatch(/no name yet.*skipping it for 3600 s/);
    const fourth = await step(profile());
    expect(fourth.message).toMatch(/set aside/);
  });

  it('control: a corpse that opened with its names in is finished at once (the next ask finds it set aside)', async () => {
    host.use = (g: number) => { host.sent.push(`use ${g.toString(16)}`); host.container = host.container?.guid === g ? null : { guid: g, items: [{ guid: KEY, name: 'Key' }] }; return true; };
    const first = await step(profile());
    expect(first.message).not.toMatch(/no name yet/);
    const again = await step(profile());
    expect(again.message).toMatch(/set aside/);
  });
});
