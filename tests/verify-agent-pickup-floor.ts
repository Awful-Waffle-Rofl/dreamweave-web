/**
 * NAV-W1: a pick-up or a loot respects floors. The near test measured across the ground only, so an item 9 m overhead
 * and 1 m away on the map read as within reach: the pick-up went from below and the server never answered (strict
 * playtest, 2026-12-22). A target FLOOR_APART_M or more above or below you is walked to first, and nothing is sent
 * from the wrong floor. Drives the real AgentApi against the FakeHost.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AgentApi, type WalkResult } from '../packages/renderer/src/agent/AgentApi.ts';
import type { AgentResult } from '../packages/renderer/src/agent/types.ts';
import { FakeHost, HOLTBURG, run } from './_harness/agentFake.ts';

const ITEM = 0x80000601;
const CORPSE = 0x80000602;
const GROUND = 94;
const UP = 103;

async function settle(api: AgentApi, host: FakeHost, p: Promise<AgentResult>, ms: number): Promise<AgentResult | null> {
  let out: AgentResult | null = null;
  let done = false;
  void p.then((x) => { out = x; done = true; });
  for (let t = 0; t < ms && !done; t += 100) { run(api, host, 100); await vi.advanceTimersByTimeAsync(100); }
  return out;
}

/** A platform 9 m up at y 19..21, and a ramp up to it from the north (y 50 down to y 21), both x 79..83. */
function ramp(host: FakeHost): void {
  host.floors = (x, y) => {
    const fs = [GROUND];
    if (x >= 79 && x <= 83) {
      if (y >= 19 && y <= 21) fs.push(UP);
      else if (y > 21 && y <= 50) fs.push(GROUND + ((50 - y) / 29) * (UP - GROUND));
    }
    return fs;
  };
  // The way up: round to the foot of the ramp, then up it.
  host.routeTo = [{ x: 90, y: 20, z: GROUND }, { x: 90, y: 53, z: GROUND }, { x: 81, y: 53, z: GROUND }, { x: 81, y: 50, z: GROUND }, { x: 81, y: 21, z: UP }];
}

describe('NAV-W1: pick-up and loot respect floors', () => {
  let host: FakeHost;
  let api: AgentApi;
  /** The height you stood at when each pick-up and Use was sent. */
  let heights: number[];
  let keysPressed: number;
  beforeEach(() => {
    vi.useFakeTimers();
    host = new FakeHost();
    api = new AgentApi(host);
    vi.spyOn(console, 'log').mockImplementation(() => {});
    heights = [];
    keysPressed = 0;
    const key = host.key;
    host.key = (code, down) => { if (down) keysPressed++; key(code, down); };
    host.pickUp = (g) => {
      heights.push(host.me.z);
      host.sent.push(`pickup ${g.toString(16)}`);
      const o = host.objs.get(g);
      if (o) { host.objs.delete(g); host.inv.push({ guid: g, name: o.name, where: 'main pack' }); }
      return true;
    };
    host.use = (g) => {
      heights.push(host.me.z);
      host.sent.push(`use ${g.toString(16)}`);
      host.container = { guid: g, items: [] };
      return true;
    };
  });
  afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); });

  const item = (z: number): void => { host.add({ guid: ITEM, name: 'Silver Gem', itemType: 0x800, x: 81, y: 20, z }); };
  const corpse = (z: number): void => { host.add({ guid: CORPSE, name: 'Corpse of Young Mosswart', objectDescFlags: 0x2000, x: 81, y: 20, z }); };
  const pickups = (): string[] => host.sent.filter((s) => s.startsWith('pickup '));
  const uses = (): string[] => host.sent.filter((s) => s.startsWith('use '));

  it('an item 9 m overhead, 1 m away on the map: walks up first, and sends the pick-up from its floor', async () => {
    ramp(host);
    item(UP);
    const r = await settle(api, host, api.pickUp(ITEM), 120_000);
    expect(r).toMatchObject({ ok: true });
    expect(pickups()).toEqual([`pickup ${ITEM.toString(16)}`]);
    expect(Math.abs(heights[0]! - UP)).toBeLessThan(AgentApi.FLOOR_APART_M);
    expect(keysPressed).toBeGreaterThan(0);
  });

  it('no way up: says it could not be reached and sends no pick-up', async () => {
    item(UP);
    const r = await settle(api, host, api.pickUp(ITEM), 200_000);
    expect(r).toMatchObject({ ok: false });
    expect(r!.message).toMatch(/^couldn't reach Silver Gem: /);
    expect(pickups()).toEqual([]);
  });

  it('an item 9 m below: not in reach either', async () => {
    item(GROUND - 9);
    const r = await settle(api, host, api.pickUp(ITEM), 200_000);
    expect(r!.message).toMatch(/^couldn't reach Silver Gem: /);
    expect(pickups()).toEqual([]);
  });

  it('a walk that ends ok but still a floor away sends no pick-up', async () => {
    item(UP);
    const walk = vi.spyOn(api, 'walkTo').mockResolvedValue({ ok: true, message: 'arrived' } as WalkResult);
    const r = await settle(api, host, api.pickUp(ITEM), 30_000);
    expect(walk).toHaveBeenCalledTimes(1);
    expect(r).toEqual({ ok: false, message: "couldn't reach Silver Gem: it is 9 m above you, on another floor", unreached: true });
    expect(pickups()).toEqual([]);
  });

  it('an item on a 1.5 m shelf is picked up at once, with no walk', async () => {
    item(GROUND + 1.5);
    const walk = vi.spyOn(api, 'walkTo');
    const r = await settle(api, host, api.pickUp(ITEM), 30_000);
    expect(r).toMatchObject({ ok: true });
    expect(walk).not.toHaveBeenCalled();
    expect(host.sent).toEqual([`pickup ${ITEM.toString(16)}`]);
    expect(keysPressed).toBe(0);
  });

  it('a corpse on another floor: the loot walks up first, and uses it from its floor', async () => {
    ramp(host);
    corpse(UP);
    const r = await settle(api, host, api.loot(CORPSE, null), 150_000);
    expect(r).toMatchObject({ ok: true });
    expect(uses()).toEqual([`use ${CORPSE.toString(16)}`]);
    expect(Math.abs(heights[0]! - UP)).toBeLessThan(AgentApi.FLOOR_APART_M);
  });

  it('a corpse with no way up: not reached, and not used', async () => {
    corpse(UP);
    const r = await settle(api, host, api.loot(CORPSE, null), 200_000);
    expect(r).toMatchObject({ ok: false });
    expect(r!.message).toMatch(/^couldn't reach Corpse of Young Mosswart: /);
    expect(uses()).toEqual([]);
  });

  it('a corpse walk that ends ok but still a floor away does not use it', async () => {
    corpse(UP);
    vi.spyOn(api, 'walkTo').mockResolvedValue({ ok: true, message: 'arrived' } as WalkResult);
    const r = await settle(api, host, api.loot(CORPSE, null), 30_000);
    expect(r).toEqual({ ok: false, message: "couldn't reach Corpse of Young Mosswart: it is 9 m above you, on another floor", unreached: true });
    expect(uses()).toEqual([]);
  });

  it('a corpse 1.5 m up is used at once, with no walk', async () => {
    corpse(GROUND + 1.5);
    const walk = vi.spyOn(api, 'walkTo');
    const r = await settle(api, host, api.loot(CORPSE, null), 60_000);
    expect(r).toMatchObject({ ok: true });
    expect(walk).not.toHaveBeenCalled();
    expect(uses()).toEqual([`use ${CORPSE.toString(16)}`]);
    expect(keysPressed).toBe(0);
  });

  const walkAnswers = (w: Partial<WalkResult> & { ok: boolean }, move: () => void = () => {}): ReturnType<typeof vi.spyOn> =>
    vi.spyOn(api, 'walkTo').mockImplementation(async () => { move(); return { message: 'arrived', ...w } as WalkResult; });

  it('an item 3 m up is a floor away: walked to first', async () => {
    item(GROUND + 3);
    const walk = walkAnswers({ ok: false, message: 'no way' });
    const r = await settle(api, host, api.pickUp(ITEM), 30_000);
    expect(walk).toHaveBeenCalledTimes(1);
    expect(walk.mock.calls[0]![1]).toEqual({ within: 1.5, quietDone: true });
    expect(r).toEqual({ ok: false, message: "couldn't reach Silver Gem: no way", unreached: true });
    expect(pickups()).toEqual([]);
  });

  it('the item is read again after the walk: moved to your floor meanwhile, it is picked up', async () => {
    item(UP);
    walkAnswers({ ok: true }, () => host.objs.set(ITEM, { ...host.objs.get(ITEM)!, z: GROUND }));
    const r = await settle(api, host, api.pickUp(ITEM), 30_000);
    expect(r).toMatchObject({ ok: true });
    expect(pickups()).toHaveLength(1);
  });

  it('the live body height counts, not the last position sent: already up there, picked up at once', async () => {
    item(UP);
    host.bodyPosition = () => ({ cell: HOLTBURG, x: 80, y: 20, z: UP });
    const walk = walkAnswers({ ok: false });
    const r = await settle(api, host, api.pickUp(ITEM), 30_000);
    expect(r).toMatchObject({ ok: true });
    expect(walk).not.toHaveBeenCalled();
  });

  it('the live body height counts after the walk, while the position sent still lags below', async () => {
    item(UP);
    walkAnswers({ ok: true }, () => { host.bodyPosition = () => ({ cell: HOLTBURG, x: 80, y: 20, z: UP }); });
    const r = await settle(api, host, api.pickUp(ITEM), 30_000);
    expect(r).toMatchObject({ ok: true });
    expect(pickups()).toHaveLength(1);
  });

  // The target's own use range, as the server measures it: an item 4 m up and 1 m aside is 3.97 m off edge to edge
  // (radius 0.3, height 0.2, your own body), so within a range of 5 and outside one of 0.6.
  const reachItem = (useRadius: number, x = 81, y = 20, z = GROUND + 4): void => {
    host.add({ guid: ITEM, name: 'Silver Gem', itemType: 0x800, x, y, z, useRadius, radius: 0.3, height: 0.2 });
  };

  it('an item a floor up but within its own use range is picked up with no walk', async () => {
    reachItem(5);
    const walk = vi.spyOn(api, 'walkTo');
    const r = await settle(api, host, api.pickUp(ITEM), 30_000);
    expect(r).toMatchObject({ ok: true });
    expect(walk).not.toHaveBeenCalled();
    expect(host.sent).toEqual([`pickup ${ITEM.toString(16)}`]);
  });

  it('the same item out of its use range walks first', async () => {
    reachItem(0.6);
    const walk = walkAnswers({ ok: false, message: 'no way' });
    const r = await settle(api, host, api.pickUp(ITEM), 30_000);
    expect(walk).toHaveBeenCalledTimes(1);
    expect(r).toMatchObject({ ok: false, unreached: true });
    expect(pickups()).toEqual([]);
  });

  it('a corpse a floor up but within its own use range is used with no walk', async () => {
    host.add({ guid: CORPSE, name: 'Corpse of Young Mosswart', objectDescFlags: 0x2000, x: 81, y: 20, z: GROUND + 4, useRadius: 5, radius: 0.3, height: 0.2 });
    const walk = vi.spyOn(api, 'walkTo');
    const r = await settle(api, host, api.loot(CORPSE, null), 60_000);
    expect(r).toMatchObject({ ok: true });
    expect(walk).not.toHaveBeenCalled();
    expect(uses()).toEqual([`use ${CORPSE.toString(16)}`]);
  });

  for (const useRadius of [5, 0.6]) {
    it(`an item behind a wall, use range ${useRadius}: the range alone decides, with no wall test`, async () => {
      host.floors = () => [GROUND];
      host.wall = (_x, y) => y > 21.9 && y < 22.1;
      reachItem(useRadius, 80, 24, GROUND);
      const walk = walkAnswers({ ok: false, message: 'no way' });
      await settle(api, host, api.pickUp(ITEM), 30_000);
      expect(walk).toHaveBeenCalledTimes(useRadius === 5 ? 0 : 1);
      expect(pickups()).toHaveLength(useRadius === 5 ? 1 : 0);
    });
  }

  it('in magic mode the server takes 0.2 m off the range, and so does the pick-up', async () => {
    reachItem(4.1);
    host.me.combatMode = 'magic';
    const walk = walkAnswers({ ok: false, message: 'no way' });
    await settle(api, host, api.pickUp(ITEM), 30_000);
    expect(walk).toHaveBeenCalledTimes(1);
    expect(pickups()).toEqual([]);
  });

  // After the walk the same rule decides: the walk ends 1 m aside of an item 4 m up, out of its floor, in its range.
  const comeNear = (): void => { host.me.x = 89; host.me.y = 20; };
  for (const ok of [true, false]) {
    it(`a walk that ends ${ok ? 'ok' : 'short'} below an item now within its use range picks it up`, async () => {
      reachItem(5, 90);
      walkAnswers({ ok, message: 'stuck' }, comeNear);
      const r = await settle(api, host, api.pickUp(ITEM), 30_000);
      expect(r).toMatchObject({ ok: true });
      expect(pickups()).toHaveLength(1);
    });
  }

  it('the same for a corpse: a walk that ends short below it, within its use range, uses it', async () => {
    host.add({ guid: CORPSE, name: 'Corpse of Young Mosswart', objectDescFlags: 0x2000, x: 90, y: 20, z: GROUND + 4, useRadius: 5, radius: 0.3, height: 0.2 });
    walkAnswers({ ok: false, message: 'stuck' }, comeNear);
    const r = await settle(api, host, api.loot(CORPSE, null), 60_000);
    expect(r).toMatchObject({ ok: true });
    expect(uses()).toEqual([`use ${CORPSE.toString(16)}`]);
  });

  it('a walk cut off by a fight sends no pick-up, even within range, and says so', async () => {
    reachItem(5, 90);
    walkAnswers({ ok: false, message: "you're under attack", attacked: true }, comeNear);
    const r = await settle(api, host, api.pickUp(ITEM), 30_000);
    expect(r).toMatchObject({ ok: false, unreached: true, attacked: true });
    expect(pickups()).toEqual([]);
  });

  it('a corpse out of view that the walk does not reach is answered as not reached', async () => {
    host.add({ guid: CORPSE, name: 'Corpse of Young Mosswart', objectDescFlags: 0x2000, x: 81, y: 20, z: UP, lost: true });
    walkAnswers({ ok: false, message: 'walking: interrupted (another order)' });
    const r = await settle(api, host, api.loot(CORPSE, null), 30_000);
    expect(r).toMatchObject({ ok: false, unreached: true, interrupted: true });
  });

  // A kill made from a height: you stand on a ledge, its corpse on the ground below, 3 m out. An explicit order drops
  // as walk_to does: a drop your health takes is taken, a deadlier one is not. (Auto Play's own looting takes none:
  // verify-vtank-looting.ts.)
  const ledge = (drop: number): void => {
    host.floors = (x, y) => (x >= 75 && x <= 85 && y >= 15 && y <= 21 ? [GROUND, GROUND + drop] : [GROUND]);
    host.me.z = GROUND + drop;
    host.add({ guid: CORPSE, name: 'Corpse of Young Mosswart', objectDescFlags: 0x2000, x: 80, y: 23, z: GROUND, useRadius: 2, radius: 0.5, height: 0.5 });
  };

  it('a corpse below a ledge, a drop your health takes: down it, and used from its floor', async () => {
    ledge(6);
    const r = await settle(api, host, api.loot(CORPSE, null), 200_000);
    expect(r).toMatchObject({ ok: true });
    expect(heights).toEqual([GROUND]);
  });

  it('a corpse below a drop too high to survive: stays up, uses nothing', async () => {
    ledge(40);
    const r = await settle(api, host, api.loot(CORPSE, null), 200_000);
    expect(r).toMatchObject({ ok: false, unreached: true });
    expect(host.me.z).toBe(GROUND + 40);
    expect(uses()).toEqual([]);
  });

  it('an item below a ledge, asked for by name: down the drop, and picked up from its floor', async () => {
    ledge(6);
    host.objs.delete(CORPSE);
    item(GROUND);
    host.objs.get(ITEM)!.y = 23;
    const r = await settle(api, host, api.pickUp(ITEM), 200_000);
    expect(r).toMatchObject({ ok: true });
    expect(heights).toEqual([GROUND]);
  });

  it('a corpse down a ramp from your platform is walked to', async () => {
    ramp(host);
    host.routeTo = [...host.routeTo!].reverse().concat({ x: 86, y: 53, z: GROUND }, { x: 86, y: 20, z: GROUND }).filter((p) => !(p.x === 90));
    host.me.z = UP;
    corpse(GROUND);
    const r = await settle(api, host, api.loot(CORPSE, null), 200_000);
    expect(r).toMatchObject({ ok: true });
    expect(heights).toEqual([GROUND]);
  });

  it('a loot told to take no drops tells its walk to a corpse out of view so', async () => {
    host.add({ guid: CORPSE, name: 'Corpse of Young Mosswart', objectDescFlags: 0x2000, x: 81, y: 20, z: UP, lost: true });
    const walk = walkAnswers({ ok: false, message: 'no way' });
    await settle(api, host, api.loot(CORPSE, null, undefined, { noDrops: true }), 30_000);
    expect(walk.mock.calls[0]![1]).toEqual({ within: 2, noDrops: true });
  });

  it('a walk replaced by another order sends no pick-up, even within range', async () => {
    reachItem(5, 90);
    walkAnswers({ ok: false, message: 'walking to Silver Gem: interrupted (stopped)' }, comeNear);
    const r = await settle(api, host, api.pickUp(ITEM), 30_000);
    expect(r).toMatchObject({ ok: false, unreached: true, interrupted: true });
    expect(pickups()).toEqual([]);
  });
});
