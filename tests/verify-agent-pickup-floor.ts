/**
 * NAV-W1: a pick-up or a loot respects floors. The near test measured across the ground only, so an item 9 m overhead
 * and 1 m away on the map read as within reach: the pick-up went from below and the server never answered (strict
 * playtest, 2026-12-22). A target FLOOR_APART_M or more above or below you is walked to first, and nothing is sent
 * from the wrong floor. Drives the real AgentApi against the FakeHost.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AgentApi, type WalkResult } from '../packages/renderer/src/agent/AgentApi.ts';
import type { AgentResult } from '../packages/renderer/src/agent/types.ts';
import { FakeHost, run } from './_harness/agentFake.ts';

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
    expect(r).toEqual({ ok: false, message: "couldn't reach Silver Gem: it is 9 m above you, on another floor" });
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
    expect(r).toEqual({ ok: false, message: "couldn't reach Corpse of Young Mosswart: it is 9 m above you, on another floor" });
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
});
