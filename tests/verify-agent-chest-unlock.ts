/**
 * Looting a LOCKED chest (AgentApi.loot): the owner's order for a lock, as for a door - the keys in the pack first, then a lockpick, else stuck with what was missing.
 * ACE answers a Use of a locked chest "The Chest is locked" only where fix_chest_missing_inventory_window is true (Chest.cs:150-156; its default is a bare UseDone, which
 * tests/verify-agent-chest-silent-lock.ts covers through the appraisal); a key or pick used on it answers "The Chest has been unlocked." /
 * "You have successfully picked the lock!  It is now unlocked." (UnlockerHelper.ConsumeUnlocker); a wrong key UseDone KeyDoesntFitThisLock. The ladder is the doors' own
 * (doorUnlock.ts); this file pins that the LOOT runs it on a chest and then opens it once more, and that a chest nothing opens fails as `locked`.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AgentApi } from '../packages/renderer/src/agent/AgentApi.ts';
import { FakeHost, run } from './_harness/agentFake.ts';
import { LOOT_PLAIN_TIMEOUT_MS, LOOT_UNLOCK_TIMEOUT_MS, TOOL_CALLER, type ToolCaller } from '../tools/ac-agent/tools.ts';
import { makeAgentPort } from '../tools/playtest/session.ts';

const CHEST = 0x80000910;
const KEY = 0x80000a01;
const PICK = 0x80000a02;
const ITEM = 0x80000b01;

describe('loot of a locked chest', () => {
  let host: FakeHost;
  let api: AgentApi;
  let locked: boolean;
  /** What the server does with a key (`unlocks`) or pick (`pickSucceeds`) used on the chest. */
  let unlocks: Set<number>;
  let wrongKeyAnswers: boolean;
  /** The lock has no key at all (ACE: "You can't lock or unlock that!" for a key; a pick still works). */
  let lockTakesNoKey: boolean;
  beforeEach(() => {
    vi.useFakeTimers();
    host = new FakeHost();
    api = new AgentApi(host);
    vi.spyOn(console, 'log').mockImplementation(() => undefined);
    locked = true;
    unlocks = new Set();
    wrongKeyAnswers = true;
    lockTakesNoKey = false;
    host.add({ guid: CHEST, name: 'Chest', itemType: 0x200, x: 81, y: 21 });
    host.use = (g: number) => {
      host.sent.push(`use ${g.toString(16)}`);
      if (g !== CHEST) return true;
      if (locked) api.pushChat('The Chest is locked', 0x1a);
      else host.container = { guid: CHEST, items: [{ guid: ITEM, name: 'Cell Key' }, { guid: ITEM + 1, name: 'Old Boot' }] };
      return true;
    };
    host.useWithTarget = (src: number, target: number) => {
      host.sent.push(`usewith ${src.toString(16)} ${target.toString(16)}`);
      if (target !== CHEST) return true;
      if (unlocks.has(src)) {
        locked = false;
        api.pushChat(src === PICK ? 'You have successfully picked the lock!  It is now unlocked.' : 'The Chest has been unlocked.', 0x1a);
      } else if (src !== PICK && lockTakesNoKey) api.pushChat("You can't lock or unlock that!", 0x1a);
      else if (src === PICK) api.pushChat('You have failed to pick the lock.  It is still locked.  Your lockpicks have 9 uses left.', 0x1a);
      else if (wrongKeyAnswers) api.pushChat("The key doesn't fit this lock.", 0x1a);
      return true;
    };
    host.pickUp = (g: number) => { host.sent.push(`pickup ${g.toString(16)}`); host.inv.push({ guid: g, name: g === ITEM ? 'Cell Key' : 'Old Boot', where: 'main pack' }); return true; };
  });
  afterEach(() => { vi.restoreAllMocks(); vi.useRealTimers(); });

  const key = (): void => { host.inv.push({ guid: KEY, name: 'Bridge Access Key', where: 'pack', itemType: 0x4000 }); };
  const pick = (): void => { host.inv.push({ guid: PICK, name: 'Lockpick', where: 'pack', itemType: 0x4000, objectDescFlags: 0x20000 }); };
  /** The loot as the strict take asks for it: `unlock: true`. `opts` replaces it (the default of a plain loot is no unlock). */
  const loot = async (match: string | null = '^Cell Key$', opts: { unlock?: boolean } = { unlock: true }) => { const p = api.loot('Chest', match, undefined, opts); run(api, host, 200_000); return p; };
  const surfaceLoot = async (o?: { unlock?: boolean } | null) => { const p = (api.surface() as { loot: (c: string, m: string | null, o?: { unlock?: boolean } | null) => Promise<{ ok: boolean; locked?: boolean; message: string }> }).loot('Chest', '^Cell Key$', o); run(api, host, 200_000); return p; };

  it('a key in the pack that fits unlocks the chest, the chest is used again to open it, and the item is taken', async () => {
    key();
    unlocks.add(KEY);
    const r = await loot();
    expect(host.sent.filter((x) => x.startsWith('use') || x.startsWith('pickup'))).toEqual([`use ${CHEST.toString(16)}`, `usewith ${KEY.toString(16)} ${CHEST.toString(16)}`, `use ${CHEST.toString(16)}`, `pickup ${ITEM.toString(16)}`]);
    expect(r).toMatchObject({ ok: true, taken: [ITEM] });
    expect(r.message).toMatch(/took 1: Cell Key/);
  });

  it('a wrong key is passed over and the right one opens it', async () => {
    host.inv.push({ guid: KEY + 8, name: 'Wrong Key', where: 'pack', itemType: 0x4000 });
    key();
    unlocks.add(KEY);
    const r = await loot();
    expect(host.sent.filter((x) => x.startsWith('usewith'))).toEqual([`usewith ${(KEY + 8).toString(16)} ${CHEST.toString(16)}`, `usewith ${KEY.toString(16)} ${CHEST.toString(16)}`]);
    expect(r).toMatchObject({ ok: true, taken: [ITEM] });
  });

  it('with no key but a lockpick, the pick opens it', async () => {
    pick();
    unlocks.add(PICK);
    const r = await loot();
    expect(host.sent.filter((x) => x.startsWith('usewith'))).toEqual([`usewith ${PICK.toString(16)} ${CHEST.toString(16)}`]);
    expect(r).toMatchObject({ ok: true, taken: [ITEM] });
  });

  it('a key that does not fit falls through to the lockpick', async () => {
    key();
    pick();
    unlocks.add(PICK);
    const r = await loot();
    expect(host.sent.filter((x) => x.startsWith('usewith'))).toEqual([`usewith ${KEY.toString(16)} ${CHEST.toString(16)}`, `usewith ${PICK.toString(16)} ${CHEST.toString(16)}`]);
    expect(r).toMatchObject({ ok: true, taken: [ITEM] });
  });

  it('no key and no lockpick: it fails as locked and says what was missing, after one Use of the chest', async () => {
    const r = await loot();
    expect(r).toMatchObject({ ok: false, locked: true });
    expect(r.message).toMatch(/^Chest won't open: Chest #80000910 is locked and nothing you carry opens it: no key in your pack; no lockpick in your pack$/);
    expect(host.sent.filter((x) => x.startsWith('use '))).toEqual([`use ${CHEST.toString(16)}`]);
    expect(host.sent.some((x) => x.startsWith('pickup'))).toBe(false);
  });

  it('a key that does not fit and a pick that keeps failing: it fails as locked naming both', async () => {
    key();
    pick();
    const r = await loot();
    expect(r).toMatchObject({ ok: false, locked: true });
    expect(r.message).toMatch(/no key that fits \(tried Bridge Access Key; the key doesn't fit this lock\); 5 picks failed and it is still locked/);
  });

  it('with `unlock` unset (a routine\'s loot), a locked chest answers locked and no key or pick is used, though both are carried and would open it', async () => {
    key();
    pick();
    unlocks.add(KEY);
    unlocks.add(PICK);
    for (const opts of [{}, { unlock: false }]) {
      const r = await loot('^Cell Key$', opts);
      // The answer a plain loot always had: no `locked` flag either (that rides only with a ladder that was asked for).
      expect(r).toMatchObject({ ok: false, message: "Chest won't open: The Chest is locked" });
      expect(r).not.toHaveProperty('locked');
    }
    expect(host.sent.some((x) => x.startsWith('usewith'))).toBe(false);
    expect(locked).toBe(true);
  });

  it('the surface the tools and routines call: unlock is off unless the caller passes true', async () => {
    key();
    unlocks.add(KEY);
    for (const o of [undefined, null, {}, { unlock: false }]) {
      const r = await surfaceLoot(o);
      expect(r).toMatchObject({ ok: false, message: "Chest won't open: The Chest is locked" });
      expect(r).not.toHaveProperty('locked');
    }
    expect(host.sent.some((x) => x.startsWith('usewith'))).toBe(false);
    expect(await surfaceLoot({ unlock: true })).toMatchObject({ ok: true });
    expect(host.sent.filter((x) => x.startsWith('usewith'))).toEqual([`usewith ${KEY.toString(16)} ${CHEST.toString(16)}`]);
  });

  it('a key the server refused is not tried again on the next loot of the same chest (the door walker\'s bookkeeping)', async () => {
    key(); // fits nothing: the server answers "the key doesn't fit this lock"
    await loot();
    await loot();
    expect(host.sent.filter((x) => x.startsWith('usewith'))).toEqual([`usewith ${KEY.toString(16)} ${CHEST.toString(16)}`]);
  });

  it('a lock that takes no key still gets the lockpick on the next loot, after it locked itself again (the refusal is remembered for keys only)', async () => {
    key();
    pick();
    unlocks.add(PICK);
    lockTakesNoKey = true;
    const first = await loot();
    expect(first).toMatchObject({ ok: true, taken: [ITEM] });
    expect(host.sent.filter((x) => x.startsWith('usewith'))).toEqual([`usewith ${KEY.toString(16)} ${CHEST.toString(16)}`, `usewith ${PICK.toString(16)} ${CHEST.toString(16)}`]);
    // the chest locks itself again and is shut; the item is gone from it
    locked = true;
    host.container = null;
    host.sent.length = 0;
    const second = await loot();
    expect(second).toMatchObject({ ok: true });
    expect(host.sent.filter((x) => x.startsWith('usewith'))).toEqual([`usewith ${PICK.toString(16)} ${CHEST.toString(16)}`]); // the key is not tried again, the pick is
    expect(locked).toBe(false);
  });

  it('an unlocked chest takes no key at all', async () => {
    locked = false;
    key();
    const r = await loot();
    expect(host.sent.some((x) => x.startsWith('usewith'))).toBe(false);
    expect(r).toMatchObject({ ok: true, taken: [ITEM] });
  });

  // ---------------------------------------------------------------------------------------------------- the playtest port, the tool and the page, end to end

  /** The tool table's caller as the page answers it: a method of the real AgentApi surface, the timers run on the fake clock. */
  const pageCaller = (calls: Array<{ method: string; args: unknown[]; timeoutMs: number | undefined }>): ToolCaller => ({
    notice: null,
    call: async <T,>(method: string, args?: unknown[], timeoutMs?: number): Promise<T> => {
      calls.push({ method, args: args ?? [], timeoutMs });
      const p = (api.surface() as unknown as Record<string, (...a: unknown[]) => unknown>)[method](...(args ?? []));
      run(api, host, 400_000);
      return (await p) as T;
    },
  });

  it('makeAgentPort.loot with unlock: the flag reaches the page as ONE options object, the tool waits for both ladders, and the chest opens with the key', async () => {
    key();
    unlocks.add(KEY);
    const calls: Array<{ method: string; args: unknown[]; timeoutMs: number | undefined }> = [];
    const r = await TOOL_CALLER.run(pageCaller(calls), () => makeAgentPort('p').loot(CHEST, '^Cell Key$', { unlock: true }));
    expect(calls).toHaveLength(1);
    expect(calls[0].method).toBe('loot');
    expect(calls[0].args.slice(1)).toEqual(['^Cell Key$', { unlock: true }]);
    expect(calls[0].timeoutMs).toBe(LOOT_UNLOCK_TIMEOUT_MS);
    expect(LOOT_UNLOCK_TIMEOUT_MS).toBe(330_000);
    expect(r).toMatchObject({ ok: true, taken: [ITEM] });
    expect(host.sent.filter((x) => x.startsWith('usewith'))).toEqual([`usewith ${KEY.toString(16)} ${CHEST.toString(16)}`]);
  });

  it('unlock rides in the same options object as max and expectItem (main\'s loot call), and the tool still waits the long time', async () => {
    key();
    unlocks.add(KEY);
    const calls: Array<{ method: string; args: unknown[]; timeoutMs: number | undefined }> = [];
    const r = await TOOL_CALLER.run(pageCaller(calls), () => makeAgentPort('p').loot(CHEST, '^Cell Key$', { max: 1, expectItem: true, unlock: true }));
    expect(calls[0].args.slice(1)).toEqual(['^Cell Key$', { max: 1, expectItem: true, unlock: true }]);
    expect(calls[0].timeoutMs).toBe(LOOT_UNLOCK_TIMEOUT_MS);
    expect(r).toMatchObject({ ok: true, taken: [ITEM] });
    // a bare number is still the older `max`, and asks for no unlock
    const plain: Array<{ method: string; args: unknown[]; timeoutMs: number | undefined }> = [];
    await TOOL_CALLER.run(pageCaller(plain), () => makeAgentPort('p').loot(CHEST, '^Cell Key$', 2));
    expect(plain[0].args.slice(1)).toEqual(['^Cell Key$', { max: 2 }]);
    expect(plain[0].timeoutMs).toBe(LOOT_PLAIN_TIMEOUT_MS);
  });

  it('makeAgentPort.loot without unlock: the page gets no options, the tool keeps its 90 s, a locked chest answers the plain refusal and nothing is spent', async () => {
    key();
    pick();
    unlocks.add(KEY);
    unlocks.add(PICK);
    const calls: Array<{ method: string; args: unknown[]; timeoutMs: number | undefined }> = [];
    const r = await TOOL_CALLER.run(pageCaller(calls), () => makeAgentPort('p').loot(CHEST, '^Cell Key$'));
    expect(calls[0].args.slice(1)).toEqual(['^Cell Key$']);
    expect(calls[0].timeoutMs).toBe(LOOT_PLAIN_TIMEOUT_MS);
    expect(r).toMatchObject({ ok: false });
    expect(r).not.toHaveProperty('locked');
    expect(host.sent.some((x) => x.startsWith('usewith'))).toBe(false);
    expect(locked).toBe(true);
  });

  it('makeAgentPort.containersNear asks the page for `container` objects and answers each with its distance', async () => {
    const calls: Array<{ method: string; args: unknown[]; timeoutMs: number | undefined }> = [];
    const list = await TOOL_CALLER.run(pageCaller(calls), () => makeAgentPort('p').containersNear!());
    expect(calls[0].method).toBe('observe');
    expect(calls[0].args[0]).toMatchObject({ filter: 'container' });
    expect(list).toHaveLength(1);
    expect(list[0]).toMatchObject({ guid: CHEST, name: 'Chest' });
    expect(Number.isFinite(list[0].dist)).toBe(true);
  });

  describe('a use the server never answers (the client stays busy)', () => {
    let busy: boolean;
    /** Which use of the key the server answers (0: never). */
    let answersOn: number;
    let tries: number;
    beforeEach(() => {
      busy = false; answersOn = 0; tries = 0;
      host.busy = () => busy;
      host.useWithTarget = (src: number, target: number) => {
        host.sent.push(`usewith ${src.toString(16)} ${target.toString(16)}`);
        if (++tries === answersOn) { busy = false; locked = false; api.pushChat('The Chest has been unlocked.', 0x1a); } else busy = true;
        return true;
      };
      key();
    });
    const keyUses = (): number => host.sent.filter((x) => x.startsWith('usewith')).length;

    it('takes one short step and tries once more, then says so: never unlocked, and no Use of the chest', async () => {
      const keys = vi.spyOn(host, 'key');
      const p = api.loot('Chest', '^Cell Key$', undefined, { unlock: true });
      run(api, host, 60_000);
      const r = await p;
      expect(r).toMatchObject({ ok: false, unanswered: true });
      expect(r.message).toMatch(/a use was never answered/);
      expect(r.message).not.toMatch(/unlocked/);
      expect(keyUses()).toBe(2);
      expect(keys.mock.calls).toContainEqual(['KeyS', true]);
      expect(keys.mock.calls).toContainEqual(['KeyS', false]);
      expect(host.sent.filter((x) => x.startsWith('use ')), 'only the first Use, which found it locked').toEqual([`use ${CHEST.toString(16)}`]);
      // The next loot starts busy: it ends at once with the same reason and sends nothing.
      host.sent.length = 0;
      const again = api.loot('Chest', '^Cell Key$', undefined, { unlock: true });
      run(api, host, 3_000);
      expect(await again).toMatchObject({ ok: false, unanswered: true, message: expect.stringMatching(/a use was never answered/) });
      expect(host.sent).toEqual([]);
    });

    it('the second try is answered: the chest is opened and the item taken', async () => {
      answersOn = 2;
      const r = await loot();
      expect(r).toMatchObject({ ok: true, taken: [ITEM] });
      expect(keyUses()).toBe(2);
    });

    it('a client that is free again is looted as ever', async () => {
      await loot();
      busy = false; locked = false;
      expect(await loot()).toMatchObject({ ok: true, taken: [ITEM] });
    });

    it('an answer that comes late leaves nothing behind: a later loot begun in an ordinary busy spell waits, and loots', async () => {
      await loot();
      busy = false; locked = false; run(api, host, 1_000);
      busy = true; setTimeout(() => { busy = false; }, 3_000);
      const keys = vi.spyOn(host, 'key');
      expect(await loot()).toMatchObject({ ok: true, taken: [ITEM] });
      expect(keys.mock.calls).toEqual([]);
    });

    it('the step back is a tap: the key is up again with no time passed, so the body does not move', async () => {
      const at: Array<[boolean, number]> = [];
      vi.spyOn(host, 'key').mockImplementation((code: string, down: boolean) => { if (code === 'KeyS') at.push([down, Date.now()]); });
      await loot();
      expect(at.slice(0, 2).map((x) => x[0])).toEqual([true, false]);
      expect(at[1][1]).toBe(at[0][1]);
    });

    it('a player holding the step-back key keeps it: nothing is pressed or released', async () => {
      Object.assign(host, { keyHeld: (code: string) => code === 'KeyS' });
      const keys = vi.spyOn(host, 'key');
      expect(await loot()).toMatchObject({ ok: false, unanswered: true });
      expect(keys.mock.calls.filter((c) => c[0] === 'KeyS')).toEqual([]);
      expect(keyUses()).toBe(2);
    });

    it('a lockpick whose answer is lost gets the step back and is not used a second time', async () => {
      host.inv.splice(host.inv.findIndex((i) => i.guid === KEY), 1);
      pick();
      const keys = vi.spyOn(host, 'key');
      expect(await loot()).toMatchObject({ ok: false, unanswered: true });
      expect(keys.mock.calls).toContainEqual(['KeyS', true]);
      expect(keyUses()).toBe(1);
    });
  });
});
