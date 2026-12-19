/**
 * Looting a LOCKED chest that says nothing (AgentApi.loot with `unlock`): ACE's default (fix_chest_missing_inventory_window = false) answers a Use of a locked
 * chest with the OpenFailDueToLock sound and a bare UseDone (Chest.cs:150-156), no chat line, so the lock can only be read from the chest's appraisal
 * (Locked, bool 3). A door always says "The door is locked!"; a chest does not. These tests pin that the loot reads the appraisal, goes straight to the
 * key-then-lockpick ladder when it says locked, fails fast as `locked` when nothing opens it, and behaves exactly as before when the appraisal says unlocked,
 * never comes, or `unlock` is unset. The chat-line detection (servers with the fix on) stays: tests/verify-agent-chest-unlock.ts. Simulated clock only.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AgentApi } from '../packages/renderer/src/agent/AgentApi.ts';
import { FakeHost, run } from './_harness/agentFake.ts';

const CHEST = 0x80000910;
const KEY = 0x80000a01;
const PICK = 0x80000a02;
const ITEM = 0x80000b01;
const hex = (g: number): string => g.toString(16);

type Data = NonNullable<ReturnType<FakeHost['appraisalData']>>;
const lockData = (locked: boolean): Data => ({ int: locked ? { 38: 100 } : {}, float: {}, string: {}, bool: { 3: locked }, did: {}, spells: [] });

describe('loot of a locked chest that says nothing', () => {
  let host: FakeHost;
  let api: AgentApi;
  let locked: boolean;
  /** Whether the server answers a Use of the locked chest with the line (the fix_chest_missing_inventory_window = true servers) or says nothing (ACE's default). */
  let says: boolean;
  let unlocks: Set<number>;
  beforeEach(() => {
    vi.useFakeTimers();
    host = new FakeHost();
    api = new AgentApi(host);
    vi.spyOn(console, 'log').mockImplementation(() => undefined);
    locked = true;
    says = false;
    unlocks = new Set();
    host.add({ guid: CHEST, name: 'Chest', itemType: 0x200, x: 81, y: 21 });
    host.use = (g: number) => {
      host.sent.push(`use ${hex(g)}`);
      if (g !== CHEST) return true;
      if (locked) { if (says) api.pushChat('The Chest is locked', 0x1a); } else host.container = { guid: CHEST, items: [{ guid: ITEM, name: 'Cell Key' }] };
      return true;
    };
    host.useWithTarget = (src: number, target: number) => {
      host.sent.push(`usewith ${hex(src)} ${hex(target)}`);
      if (target !== CHEST) return true;
      if (unlocks.has(src)) {
        locked = false;
        api.pushChat(src === PICK ? 'You have successfully picked the lock!  It is now unlocked.' : 'The Chest has been unlocked.', 0x1a);
      } else if (src === PICK) api.pushChat('You have failed to pick the lock.  It is still locked.  Your lockpicks have 9 uses left.', 0x1a);
      else api.pushChat("The key doesn't fit this lock.", 0x1a);
      return true;
    };
    host.pickUp = (g: number) => { host.sent.push(`pickup ${hex(g)}`); host.inv.push({ guid: g, name: 'Cell Key', where: 'main pack' }); return true; };
    // The appraisal the server would answer a look with (shown once the loot asked: FakeHost.appraisalData).
    host.appraisalDatas.set(CHEST, lockData(true));
  });
  afterEach(() => { vi.restoreAllMocks(); vi.useRealTimers(); });

  const key = (): void => { host.inv.push({ guid: KEY, name: 'Bridge Access Key', where: 'pack', itemType: 0x4000 }); };
  const pick = (): void => { host.inv.push({ guid: PICK, name: 'Lockpick', where: 'pack', itemType: 0x4000, objectDescFlags: 0x20000 }); };
  const verbs = (): string[] => host.sent.filter((x) => x.startsWith('use') || x.startsWith('pickup'));
  /** Runs the loot on the fake clock until it answers; `ms` is the host-clock time it took. */
  const loot = async (opts: { unlock?: boolean } | null = { unlock: true }): Promise<{ r: Awaited<ReturnType<AgentApi['loot']>>; ms: number }> => {
    let r: Awaited<ReturnType<AgentApi['loot']>> | null = null;
    const t0 = host.t;
    void api.loot('Chest', '^Cell Key$', undefined, opts ?? undefined).then((x) => { r = x; });
    let ms = 0;
    for (let i = 0; i < 2000 && !r; i++) { run(api, host, 100); await Promise.resolve(); ms = host.t - t0; }
    if (!r) throw new Error('the loot never answered');
    return { r, ms };
  };

  it('a locked chest that sends NO chat line, key in the pack: the key opens it, with no Use of the chest before the key', async () => {
    key();
    unlocks.add(KEY);
    const { r } = await loot();
    expect(verbs()).toEqual([`usewith ${hex(KEY)} ${hex(CHEST)}`, `use ${hex(CHEST)}`, `pickup ${hex(ITEM)}`]);
    expect(r).toMatchObject({ ok: true, taken: [ITEM] });
    expect(host.appraiseCalls).toEqual([{ guid: CHEST, quiet: true }]);
  });

  it('the same with a lockpick only', async () => {
    pick();
    unlocks.add(PICK);
    const { r } = await loot();
    expect(verbs()).toEqual([`usewith ${hex(PICK)} ${hex(CHEST)}`, `use ${hex(CHEST)}`, `pickup ${hex(ITEM)}`]);
    expect(r).toMatchObject({ ok: true, taken: [ITEM] });
  });

  it('a wrong key is passed over and the right one opens it', async () => {
    host.inv.push({ guid: KEY + 8, name: 'Wrong Key', where: 'pack', itemType: 0x4000 });
    key();
    unlocks.add(KEY);
    const { r } = await loot();
    expect(host.sent.filter((x) => x.startsWith('usewith'))).toEqual([`usewith ${hex(KEY + 8)} ${hex(CHEST)}`, `usewith ${hex(KEY)} ${hex(CHEST)}`]);
    expect(r).toMatchObject({ ok: true, taken: [ITEM] });
  });

  it('no key and no lockpick: locked:true with the reason, in seconds and not after the 20 s open timeout, with the chest never Used', async () => {
    const { r, ms } = await loot();
    expect(r).toMatchObject({ ok: false, locked: true });
    expect(r.message).toMatch(/^Chest won't open: Chest #80000910 is locked and nothing you carry opens it: no key in your pack; no lockpick in your pack$/);
    expect(ms).toBeLessThan(AgentApi.LOOT_LOCK_LOOK_MS + 5000);
    expect(ms).toBeLessThan(20_000);
    expect(verbs()).toEqual([]);
  });

  it('an unlocked chest is unchanged: the appraisal says unlocked, no key is used, the first Use opens it', async () => {
    locked = false;
    host.appraisalDatas.set(CHEST, lockData(false));
    key();
    const { r } = await loot();
    expect(host.sent.some((x) => x.startsWith('usewith'))).toBe(false);
    expect(verbs()).toEqual([`use ${hex(CHEST)}`, `pickup ${hex(ITEM)}`]);
    expect(r).toMatchObject({ ok: true, taken: [ITEM] });
  });

  it('`unlock` unset leaves a silent locked chest as it was: no look, no key or pick used, the plain "never opened" after the open timeout', async () => {
    key();
    pick();
    unlocks.add(KEY);
    unlocks.add(PICK);
    for (const opts of [null, {}, { unlock: false }]) {
      const { r } = await loot(opts);
      expect(r.ok).toBe(false);
      expect(r.message).toMatch(/^Chest never opened \(too far, someone else's corpse, or locked\)/);
      expect(r).not.toHaveProperty('locked');
    }
    expect(host.sent.some((x) => x.startsWith('usewith'))).toBe(false);
    expect(host.appraiseCalls).toEqual([]);
    expect(locked).toBe(true);
  });

  it('an appraisal that never arrives: the Use goes out after the short wait as today, a silent locked chest stays "never opened", an unlocked one opens', async () => {
    host.appraisalData = () => null;
    key();
    unlocks.add(KEY);
    const first = await loot();
    expect(first.r.ok).toBe(false);
    expect(first.r.message).toMatch(/^Chest never opened/);
    expect(first.r).not.toHaveProperty('locked');
    expect(host.sent.some((x) => x.startsWith('usewith'))).toBe(false);
    expect(host.sent.filter((x) => x === `use ${hex(CHEST)}`).length).toBeGreaterThan(0);
    locked = false;
    host.sent.length = 0;
    const second = await loot();
    expect(second.r).toMatchObject({ ok: true, taken: [ITEM] });
    // the wait is the short one, not the open timeout
    expect(second.ms).toBeLessThan(AgentApi.LOOT_LOCK_LOOK_MS + 5000);
  });

  it('the first Use waits for a slow appraisal (inside the short wait) and then goes to the key without it', async () => {
    key();
    unlocks.add(KEY);
    host.appraisalData = () => (host.t >= 1000 ? { ...lockData(true), at: host.t } : null);
    const { r } = await loot();
    expect(verbs()[0]).toBe(`usewith ${hex(KEY)} ${hex(CHEST)}`);
    expect(r).toMatchObject({ ok: true, taken: [ITEM] });
  });

  it('an appraisal that arrives after the first Use (late) and says locked still starts the ladder, once', async () => {
    key();
    unlocks.add(KEY);
    host.appraisalData = () => (host.t >= 4000 ? { ...lockData(true), at: host.t } : null);
    const { r } = await loot();
    expect(host.sent.filter((x) => x.startsWith('usewith'))).toEqual([`usewith ${hex(KEY)} ${hex(CHEST)}`]);
    expect(r).toMatchObject({ ok: true, taken: [ITEM] });
  });

  /**
   * A record held from before this loot's ask (`at` earlier), then the fresh answer `afterMs` later: the cached record never changes when the chest is unlocked (ACE's public
   * Locked broadcast reaches only the object), so the loot must read the answer to its own ask, not what was held.
   */
  const staleThenFresh = (staleLocked: boolean, freshLocked: boolean, afterMs: number): void => {
    let askedAt: number | null = null;
    const ask = host.appraise;
    host.appraise = (g: number, quiet?: boolean) => { askedAt ??= host.t; ask(g, quiet); };
    host.appraisalData = () => (askedAt !== null && host.t >= askedAt + afterMs ? { ...lockData(freshLocked), at: host.t } : { ...lockData(staleLocked), at: -5000 });
  };

  it('a stale locked record and a fresh unlocked answer 500 ms after the ask, empty pack: the chest opens, no key or pick is used, and it is not `locked`', async () => {
    locked = false; // the last loot unlocked it with the last key
    staleThenFresh(true, false, 500);
    const { r } = await loot();
    expect(host.sent.some((x) => x.startsWith('usewith'))).toBe(false);
    expect(verbs()).toEqual([`use ${hex(CHEST)}`, `pickup ${hex(ITEM)}`]);
    expect(r).toMatchObject({ ok: true, taken: [ITEM] });
    expect(r).not.toHaveProperty('locked');
  });

  it('the mirror: a stale unlocked record and a fresh locked answer 500 ms after the ask: the ladder runs before the first Use', async () => {
    key();
    unlocks.add(KEY);
    staleThenFresh(false, true, 500);
    const { r } = await loot();
    expect(verbs()).toEqual([`usewith ${hex(KEY)} ${hex(CHEST)}`, `use ${hex(CHEST)}`, `pickup ${hex(ITEM)}`]);
    expect(r).toMatchObject({ ok: true, taken: [ITEM] });
  });

  it('the server\'s own "is locked" line still starts the ladder where the appraisal says unlocked or is missing (servers with the chest fix on)', async () => {
    says = true;
    key();
    unlocks.add(KEY);
    host.appraisalDatas.set(CHEST, lockData(false));
    const { r } = await loot();
    expect(verbs()).toEqual([`use ${hex(CHEST)}`, `usewith ${hex(KEY)} ${hex(CHEST)}`, `use ${hex(CHEST)}`, `pickup ${hex(ITEM)}`]);
    expect(r).toMatchObject({ ok: true, taken: [ITEM] });
  });

  it('a host that does not look in the background (the AC1999 server) asks nothing and does not wait: the Use goes out at once', async () => {
    (host as unknown as { backgroundAppraisalAllowed: (g: number) => boolean }).backgroundAppraisalAllowed = () => false;
    locked = false;
    const { r, ms } = await loot();
    expect(host.appraiseCalls).toEqual([]);
    expect(verbs()[0]).toBe(`use ${hex(CHEST)}`);
    expect(r).toMatchObject({ ok: true, taken: [ITEM] });
    expect(ms).toBeLessThan(AgentApi.LOOT_LOCK_LOOK_MS + 3000);
  });
});
