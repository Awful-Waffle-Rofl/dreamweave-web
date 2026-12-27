/**
 * The container side of the loot assist (docs/superpowers/specs/2026-12-26-autoplay-loot-buff-design.md, "Looting",
 * Failures): AgentApi.loot with the burden refusal, the retry count, a corpse the player has open, another container
 * opened mid-loot, and a loot called off. Calls without the new options keep their answers, the burden refusal aside.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ALL_MODULES_OFF, emptyVtankData, type RoutineProfile } from '../packages/shared/src/routines/index.ts';
import { AgentApi, type LootOptions } from '../packages/renderer/src/agent/AgentApi.ts';
import { lootAssistSettings } from '../packages/renderer/src/agent/macro/assist.ts';
import type { AgentItem, AgentResult } from '../packages/renderer/src/agent/types.ts';
import { FakeHost, run } from './_harness/agentFake.ts';

const C = 0x80007000;
const CHEST = 0x80007900;
const BURDEN = 'You are too encumbered to carry that!';

describe('AgentApi.loot for the loot assist', () => {
  let host: FakeHost;
  let api: AgentApi;
  let contents: Map<number, Array<{ guid: number; name: string }>>;
  let picks: Array<{ guid: number; at: number }>;
  let onPick: ((g: number) => boolean) | null;

  const tick = async (ms: number) => { for (let t = 0; t < ms; t += 100) { run(api, host, 100); await vi.advanceTimersByTimeAsync(100); } };
  const drive = async (p: Promise<AgentResult>, ms = 60_000): Promise<AgentResult> => {
    let done = false;
    void p.then(() => { done = true; });
    for (let t = 0; t < ms && !done; t += 100) await tick(100);
    expect(done).toBe(true);
    return p;
  };
  const uses = (g: number) => host.sent.filter((x) => x === `use ${g.toString(16)}`).length;
  const picked = (g: number) => picks.filter((p) => p.guid === g).length;
  const arrive = (g: number) => {
    for (const [c, items] of contents) {
      const it = items.find((i) => i.guid === g);
      if (!it) continue;
      contents.set(c, items.filter((i) => i !== it));
      host.inv.push({ guid: g, name: it.name, where: 'main pack' } as AgentItem);
      if (host.container?.guid === c) host.container.items = [...contents.get(c)!];
    }
  };
  const corpse = (items = [{ guid: C + 1, name: 'Pyreals' }, { guid: C + 2, name: 'Iron Sword' }, { guid: C + 3, name: 'Gold Ring' }]) => {
    host.add({ guid: C, name: 'Corpse of Drudge Skulker', objectDescFlags: 0x2000, x: 80, y: 22 });
    host.appraisals.set(C, 'Corpse of Drudge Skulker\nKilled by Claude Test.');
    contents.set(C, items);
  };
  const openByHand = (g: number) => { host.container = { guid: g, items: [...(contents.get(g) ?? [])] }; };

  beforeEach(() => {
    vi.useFakeTimers();
    host = new FakeHost();
    api = new AgentApi(host);
    contents = new Map();
    picks = [];
    onPick = null;
    host.use = (g: number) => {
      host.sent.push(`use ${g.toString(16)}`);
      host.container = host.container?.guid === g ? null : { guid: g, items: [...(contents.get(g) ?? [])] };
      return true;
    };
    host.pickUp = (g: number) => {
      host.sent.push(`pickup ${g.toString(16)}`);
      picks.push({ guid: g, at: host.t });
      if (!onPick?.(g)) arrive(g);
      return true;
    };
  });
  afterEach(() => { api.routine.stop(); vi.useRealTimers(); });

  const look = () => api.pushChat('x', 0); // makes the agent run, so chat lines count as replies

  it(`"${BURDEN}" ends the takes at once and is reported as full, tried once`, async () => {
    look();
    corpse();
    onPick = (g) => {
      if (g !== C + 2) return false;
      api.pushChat(BURDEN, 0x1a);
      return true;
    };
    const r = await drive(api.loot(C, null, undefined, { close: true, itemTries: 20, leaveIfOpen: false }));
    expect(picked(C + 1)).toBe(1);
    expect(picked(C + 2)).toBe(1);
    expect(picked(C + 3)).toBe(0);
    expect(r.full).toBe('burden');
    expect(r.message).toContain(BURDEN);
    expect(r.message).toContain('not tried: Gold Ring');
    expect(r.message).toContain('too encumbered to carry more');
    expect(r.message).not.toContain('completely full');
    expect(host.container).toBeNull();
    // At once: not after the 2.5 s an unanswered pick is given.
    expect(host.t - picks.at(-1)!.at).toBeLessThan(2000);
  });

  it('a burden refusal the client raises itself is tried once too', async () => {
    look();
    corpse([{ guid: C + 1, name: 'Pyreals' }, { guid: C + 2, name: 'Iron Sword' }]);
    host.pickUp = (g: number) => { picks.push({ guid: g, at: host.t }); api.pushChat(BURDEN, 0x1a); return false; };
    const r = await drive(api.loot(C, null, undefined, { close: true, itemTries: 20, leaveIfOpen: false }));
    expect(picks.length).toBe(1);
    expect(r.full).toBe('burden');
  });

  it('a caller without the new options tries an item refused for burden as often as any other', async () => {
    look();
    corpse();
    const send = host.pickUp;
    // The first refused by the client itself, the second by the server.
    host.pickUp = (g: number) => {
      if (g !== C + 1) return send(g);
      picks.push({ guid: g, at: host.t });
      api.pushChat(BURDEN, 0x1a);
      return false;
    };
    onPick = (g) => {
      if (g !== C + 2) return false;
      api.pushChat(BURDEN, 0x1a);
      return true;
    };
    // The strict playtest's and the loot tool's kind of call.
    const r = await drive(api.loot(C, null, undefined, { close: true, itemTries: 3 }));
    expect([picked(C + 1), picked(C + 2), picked(C + 3)]).toEqual([3, 3, 1]);
    expect(host.inv.map((x) => x.guid)).toEqual([C + 3]);
    expect(r.ok).toBe(true);
    expect(r.full).toBeUndefined();
  });

  // ── no pack slot left ──

  /** Ten wanted items; the fifth is coin, which goes onto the carried stack. */
  const ten = () => Array.from({ length: 10 }, (_, i) => (i === 4 ? { guid: C + 5, name: 'Pyreal' } : { guid: C + i + 1, name: `Gold Ring ${i + 1}` }));
  /** One free slot, a part stack of coin carried, and a server that refuses what has nowhere to go. */
  const oneSlot = (by: 'server' | 'client', stack: number) => {
    host.freeSlots = 1;
    Object.assign(host, { itemSlots: () => [{ guid: 0x90000009, name: 'Pyreal', packSlot: 0, stack, maxStack: 1, wcid: 0, carriedMaxStack: 25_000, carriedWcid: 273, isPack: false, equipped: false }] });
    const send = host.pickUp;
    host.pickUp = (g: number) => {
      const merges = g === C + 5 && stack < 25_000;
      if (host.freeSlots > 0 || merges) {
        if (!merges) host.freeSlots--;
        return send(g);
      }
      picks.push({ guid: g, at: host.t });
      // ACE (Player_Inventory DoHandleActionPutItemInContainer) says only this; the client's own check says the other and sends nothing.
      api.pushChat(by === 'server' ? 'Unable to put Gold Ring into container' : 'Claude Test is completely full!', 0x1a);
      return by === 'server';
    };
  };
  /** The loot assist's kind of call. */
  const assistedLoot = () => drive(api.loot(C, null, undefined, { close: true, itemTries: 3, leaveIfOpen: false }), 120_000);

  it.each(['server', 'client'] as const)('no slot left (refused by the %s): only what goes onto a carried stack is still tried, once', async (by) => {
    look();
    corpse(ten());
    oneSlot(by, 100);
    const r = await assistedLoot();
    expect(picks.map((x) => x.guid)).toEqual([C + 1, C + 2, C + 5]);
    expect(r.full).toBe('pack');
    expect(r.notTried).toHaveLength(7);
    expect(host.container).toBeNull();
  });

  it('no slot left and the carried stack full: nothing more is tried', async () => {
    look();
    corpse(ten());
    oneSlot('server', 25_000);
    const r = await assistedLoot();
    expect(picks.map((x) => x.guid)).toEqual([C + 1, C + 2]);
    expect(r.full).toBe('pack');
    expect(r.notTried).toHaveLength(8);
  });

  it('a refusal with a slot still free goes on as before', async () => {
    look();
    corpse(ten());
    onPick = (g) => {
      if (g !== C + 2) return false;
      api.pushChat('Unable to put Gold Ring 2 into container', 0x1a);
      return true;
    };
    const r = await assistedLoot();
    expect(picked(C + 2)).toBe(3);
    expect(picked(C + 10)).toBe(1);
    expect(r.full).toBeUndefined();
  });

  it('a caller without the new options tries every item, as before', async () => {
    look();
    corpse(ten());
    oneSlot('server', 100);
    const r = await drive(api.loot(C, null, undefined, { close: true, itemTries: 3 }), 200_000);
    expect(picked(C + 10)).toBe(3);
    expect(r.full).toBeUndefined();
  });

  it('a carried item with no world object reports its own class id and stack limit', async () => {
    const { itemSlotRow } = await import('../packages/renderer/src/agent/packCounts.ts');
    const ctx = { playerGuid: 0x50000001, sidePackGuids: [0x50000001, 0x90000100], worn: new Set<number>(), isPack: false };
    const entry = { id: 0x90000009, name: 'Pyreal', containerId: 0x90000100, stackSize: 100, maxStackSize: 25_000, weenieClassId: 273, burden: 0 };
    expect(itemSlotRow(entry, undefined, ctx)).toEqual({ guid: 0x90000009, name: 'Pyreal', packSlot: 1, stack: 100, maxStack: 1, wcid: 0, carriedMaxStack: 25_000, carriedWcid: 273, isPack: false, equipped: false, burden: 0 });
    // With a world object, the numbers the tidy-up reads are still that object's.
    expect(itemSlotRow(entry, { maxStackSize: 50, weenieClassId: 7 }, ctx)).toMatchObject({ maxStack: 50, wcid: 7, carriedMaxStack: 25_000, carriedWcid: 273 });
  });

  it('the main pack full and a side pack with room: a refusal ends nothing, the rest is taken', async () => {
    look();
    corpse(ten());
    host.freeSlots = 0;
    Object.assign(host, { packs: () => [{ slot: 0, guid: 0x50000001, capacity: 102, count: 102 }, { slot: 1, guid: 0x90000100, capacity: 24, count: 4 }] });
    onPick = (g) => {
      if (g !== C + 2) return false;
      api.pushChat('Unable to put Gold Ring 2 into container', 0x1a);
      return true;
    };
    const r = await assistedLoot();
    expect(picked(C + 10)).toBe(1);
    expect(r.full).toBeUndefined();
  });

  it('a take that goes onto a carried stack is counted as taken, not as failed', async () => {
    look();
    corpse([{ guid: C + 1, name: 'Pyreal' }]);
    host.inv = [{ guid: 0x90000009, name: 'Pyreal', where: 'main pack', stack: 100 } as AgentItem];
    host.pickUp = (g: number) => {
      picks.push({ guid: g, at: host.t });
      // The client sends a merge: the corpse's item is gone and the carried stack has grown.
      contents.set(C, []);
      host.container!.items = [];
      host.inv = [{ ...host.inv[0], stack: 150 }];
      return true;
    };
    const r = await assistedLoot();
    expect(r.ok).toBe(true);
    expect(r.taken).toEqual([C + 1]);
    expect(r.message).not.toContain('could not take');
    expect(picks.length).toBe(1);
  });

  it('an item refused for another reason is tried 3 times, then left', async () => {
    look();
    corpse();
    onPick = (g) => {
      if (g !== C + 2) return false;
      api.pushChat('The Iron Sword is stuck!', 0x1a);
      return true;
    };
    const r = await drive(api.loot(C, null, undefined, { close: true, itemTries: 3 }));
    expect(picked(C + 2)).toBe(3);
    expect(picked(C + 3)).toBe(1);
    expect(r.full).toBeUndefined();
  });

  it('a full pack is marked only for a caller that asked for the new options', async () => {
    look();
    corpse([{ guid: C + 1, name: 'Pyreals' }]);
    host.pickUp = (g: number) => { picks.push({ guid: g, at: host.t }); api.pushChat('Claude Test is completely full!', 0x1a); return false; };
    const plain = await drive(api.loot(C, null, undefined, { close: true }));
    expect('full' in plain).toBe(false);
    const assisted = await drive(api.loot(C, null, undefined, { close: true, leaveIfOpen: true }));
    expect(assisted.full).toBe('pack');
  });

  it('leaveIfOpen: a corpse open before the call is looted and still open after', async () => {
    corpse();
    openByHand(C);
    const r = await drive(api.loot(C, null, undefined, { close: true, leaveIfOpen: true }));
    expect(r.ok).toBe(true);
    expect(picks.length).toBe(3);
    expect(host.container?.guid).toBe(C);
    expect(uses(C)).toBe(0);
  });

  it('leaveIfOpen: one the call opened is closed', async () => {
    corpse();
    const r = await drive(api.loot(C, null, undefined, { close: true, leaveIfOpen: true }));
    expect(r.ok).toBe(true);
    expect(host.container).toBeNull();
    expect(uses(C)).toBe(2);
  });

  it('the player opens a chest mid-loot: the answer has foreignContainer, nothing is used again', async () => {
    corpse();
    host.add({ guid: CHEST, name: 'Chest', objectDescFlags: 0, x: 80, y: 22 });
    onPick = (g) => { arrive(g); openByHand(CHEST); return true; };
    const r = await drive(api.loot(C, null, undefined, { close: true, leaveIfOpen: true }));
    expect(r.foreignContainer).toBe(true);
    expect(picks.length).toBe(1);
    await tick(10_000);
    expect(uses(C)).toBe(1);
    expect(uses(CHEST)).toBe(0);
    expect(host.container?.guid).toBe(CHEST);
  });

  it('interrupted: said as such with the new options; the answer without them is as before', async () => {
    look();
    corpse();
    onPick = () => true; // never arrives
    const plain = api.loot(C, null, undefined, { close: true });
    await tick(1000);
    api.stopMoving();
    expect(await drive(plain)).toMatchObject({ ok: false, message: expect.stringMatching(/interrupted/) });
    expect('interrupted' in (await plain)).toBe(false);
    host.container = null;
    const assisted = api.loot(C, null, undefined, { close: true, leaveIfOpen: true });
    await tick(1000);
    api.stopMoving();
    expect(await drive(assisted)).toMatchObject({ ok: false, interrupted: true });
  });

  it('stop: called off before the Use, nothing is sent', async () => {
    host.me.combatMode = 'melee';
    corpse();
    let off = false;
    const opts: LootOptions = { close: true, stop: () => off };
    const p = api.loot(C, null, undefined, opts);
    await tick(500);
    off = true;
    await drive(p);
    expect(uses(C)).toBe(0);
    expect(picks).toEqual([]);
  });

  it('stop: a corpse that closed under the loot is not opened again', async () => {
    corpse();
    let off = false;
    onPick = (g) => { arrive(g); off = true; host.container = null; return true; };
    await drive(api.loot(C, null, undefined, { close: true, stop: () => off }));
    await tick(5000);
    expect(uses(C)).toBe(1);
    expect(picks.length).toBe(1);
  });

  it('the engine starts no corpse while a chest is open, and comes back to this one after', async () => {
    corpse();
    host.add({ guid: CHEST, name: 'Chest', objectDescFlags: 0, x: 80, y: 22 });
    let first = true;
    onPick = (g) => {
      arrive(g);
      if (first) { first = false; openByHand(CHEST); }
      return true;
    };
    const p: RoutineProfile = {
      name: 'Auto', modules: { ...ALL_MODULES_OFF, combat: true, looting: true, inventory: true },
      initialState: 'Default', states: [{ name: 'Default', rules: [] }], loot: [{ action: 'keep', match: {} }], buffSets: [], routes: [], macro: true, ruleFiring: 'once',
      settings: { AttackDistance: 20, EnableBuffing: false, ...lootAssistSettings(true) }, vtank: emptyVtankData(),
    };
    api.routine.lootReach = { kind: 'range', meters: 9.144 };
    api.routine.start(p);
    const kills = (api.routine as unknown as { kills: Array<{ name: string; at: number }> }).kills;
    kills.push({ name: 'Drudge Skulker', at: host.t });
    await tick(20_000);
    expect(picks.length).toBe(1);
    expect(uses(C)).toBe(1);
    expect(host.container?.guid).toBe(CHEST);
    host.container = null; // the player is done
    await tick(10_000);
    expect(picks.length).toBe(3);
    expect(host.container).toBeNull();
  });

  /** As the client hears ACE's refusal of an opening while the pick-up animation still runs: a UseDone, and its line. */
  const busyOpens = (n: number) => {
    const at: number[] = [];
    let said = 0;
    const open = host.use;
    host.use = (g: number) => {
      if (contents.has(g)) at.push(host.t);
      if (host.container?.guid !== g && contents.has(g) && said < n) {
        said++;
        host.sent.push(`use ${g.toString(16)}`);
        api.pushUseDone(29, 'YoureTooBusy', "You're too busy!");
        api.pushChat("You're too busy!", 0);
        return true;
      }
      return open(g);
    };
    return at;
  };
  const loot = (g: number, extra: Partial<LootOptions> = {}) => api.loot(g, 'Pyreals', undefined, { openTimeoutMs: 4000, ...extra });

  it('too busy: with the new options the opening is asked again a second later, and the corpse opens', async () => {
    look();
    corpse();
    const at = busyOpens(2);
    const r = await drive(loot(C, { leaveIfOpen: false }));
    expect(r.ok, r.message).toBe(true);
    expect(picked(C + 1)).toBe(1);
    // Two refused and the one that opens it.
    expect(at).toHaveLength(3);
    for (const k of [1, 2]) expect(at[k]! - at[k - 1]!).toBeGreaterThanOrEqual(1000);
    expect(at[2]! - at[0]!).toBeLessThan(4000);
  });

  it('too busy: asked again only so often; a server that always says so ends in the ordinary "never opened"', async () => {
    look();
    corpse();
    const at = busyOpens(100);
    const r = await drive(loot(C, { leaveIfOpen: false }));
    expect(r.ok).toBe(false);
    expect(r.message).toMatch(/never opened/);
    expect(at).toHaveLength(4);
  });

  it('too busy: a client that stays busy after the refusal still ends in "never opened", at its open timeout', async () => {
    look();
    corpse();
    const at = busyOpens(100);
    const was = host.busy;
    host.busy = () => at.length > 0 || was.call(host);
    const began = host.t;
    const r = await drive(loot(C, { leaveIfOpen: false }), 200_000);
    expect(r.ok).toBe(false);
    expect(r.message).toMatch(/never opened/);
    expect(host.t - began).toBeLessThan(6000);
    expect(at).toHaveLength(1);
  });

  it('too busy: a client busy for most of the timeout after every refusal is still asked only so often', async () => {
    look();
    corpse();
    const at = busyOpens(100);
    const was = host.busy;
    host.busy = () => (at.length > 0 && host.t - at.at(-1)! < 3000) || was.call(host);
    const began = host.t;
    const r = await drive(loot(C, { leaveIfOpen: false }), 200_000);
    expect(r.message).toMatch(/never opened/);
    expect(at).toHaveLength(4);
    // Four openings, each within its own 4 s.
    expect(host.t - began).toBeLessThan(16_000);
  });

  it('too busy: a caller without the new options sends what it always sent', async () => {
    look();
    corpse();
    const at = busyOpens(100);
    const r = await drive(loot(C));
    expect(r.ok).toBe(false);
    expect(at).toHaveLength(1);
  });

  for (const [who, extra, waits] of [['with the new options', { leaveIfOpen: false }, true], ['without them', {}, false]] as const) {
    it(`after taking an item, the next corpse's opening Use ${waits ? 'waits for the pick-up animation' : 'does not wait'} (${who})`, async () => {
      look();
      corpse();
      const C2 = C + 0x100;
      host.add({ guid: C2, name: 'Corpse of Drudge Skulker', objectDescFlags: 0x2000, x: 80, y: 22 });
      contents.set(C2, [{ guid: C2 + 1, name: 'Pyreals' }]);
      const at = busyOpens(0);
      await drive(loot(C, { ...extra }));
      const took = picks.at(-1)!.at;
      const n = at.length;
      const r = await drive(loot(C2, { ...extra }));
      expect(r.ok, r.message).toBe(true);
      if (waits) expect(at[n]! - took).toBeGreaterThanOrEqual(1000);
      else expect(at[n]! - took).toBeLessThan(1000);
    });
  }
});
