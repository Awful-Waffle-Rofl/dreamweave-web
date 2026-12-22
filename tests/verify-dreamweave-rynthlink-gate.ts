/**
 * RynthLink client P5: may Rynth act now (dreamweave/rynthlink/gate.ts). The zone is the real ThreadZoneFeed, fed the
 * server's own update messages; the clock is injected.
 */
import { describe, expect, it } from 'vitest';
import { AUTO_PLAY_ZONE_UPDATE, ThreadZoneFeed } from '../packages/renderer/src/dreamweave/autoplay/threadZone.js';
import { createGate } from '../packages/renderer/src/dreamweave/rynthlink/gate.js';
import type { GateState } from '../packages/renderer/src/dreamweave/rynthlink/contracts.js';

function rig() {
  const feed = new ThreadZoneFeed({ send: () => {}, log: () => {} });
  feed.subscribeOnce();
  const w = { inWorld: true, teleporting: false, now: 0, slow: 0, seen: [] as GateState[] };
  const gate = createGate({ inWorld: () => w.inWorld, teleporting: () => w.teleporting, zone: () => feed.state, now: () => w.now, onSlow: () => { w.slow++; } });
  gate.onChange = (s) => { w.seen.push(s); };
  const zone = (inThread: boolean): void => {
    const payload = new Uint8Array(8);
    const v = new DataView(payload.buffer);
    v.setUint32(0, 1, true);
    v.setUint32(4, inThread ? 1 : 0, true);
    feed.onConnectionEvent({ type: 'message', data: { type: 'direct', opcode: AUTO_PLAY_ZONE_UPDATE, payload } });
    gate.tick();
  };
  /** A portal as main.ts does it: the zone goes unknown until the arrival's update. */
  const portal = (): void => { w.teleporting = true; feed.invalidate(); gate.tick(); };
  const arrive = (inThread: boolean): void => { w.teleporting = false; zone(inThread); };
  return { w, gate, feed, zone, portal, arrive };
}

describe('the state', () => {
  it('is offline out of the world, wait while the zone is unknown or a teleport runs, open outside', () => {
    const r = rig();
    r.w.inWorld = false;
    expect(r.gate.state()).toBe('offline');
    r.w.inWorld = true;
    expect(r.gate.state()).toBe('wait');
    r.zone(false);
    expect(r.gate.state()).toBe('open');
    r.w.teleporting = true;
    expect(r.gate.state()).toBe('wait');
  });

  it('reports each change once', () => {
    const r = rig();
    r.gate.tick();
    r.gate.tick();
    r.zone(false);
    r.gate.tick();
    r.portal();
    r.arrive(true);
    r.w.inWorld = false;
    r.gate.tick();
    expect(r.w.seen).toEqual(['wait', 'open', 'wait', 'thread', 'offline']);
  });
});

describe('the Thread latch', () => {
  /** inside, then a portal (unknown), then outside. */
  function leftAThread() {
    const r = rig();
    r.zone(false);
    r.portal();
    r.arrive(true);
    r.portal();
    expect(r.gate.state()).toBe('wait');
    r.arrive(false);
    return r;
  }

  it('stays off after leaving, through inside, unknown, outside', () => {
    const r = leftAThread();
    expect(r.gate.state()).toBe('thread');
    r.gate.tick();
    expect(r.gate.state()).toBe('thread');
    expect(r.w.seen.at(-1)).toBe('thread');
  });

  it('clears when the player types a Rynth command outside', () => {
    const r = leftAThread();
    r.gate.playerCommand();
    expect(r.gate.state()).toBe('open');
    expect(r.w.seen.at(-1)).toBe('open');
  });

  it('clears when the character leaves the world', () => {
    const r = leftAThread();
    r.w.inWorld = false;
    r.gate.tick();
    r.w.inWorld = true;
    r.gate.tick();
    expect(r.gate.state()).toBe('open');
  });

  it('is not cleared by a command typed inside, or while the zone is unknown', () => {
    const r = rig();
    r.zone(true);
    r.gate.playerCommand();
    r.portal();
    r.gate.playerCommand();
    r.arrive(false);
    expect(r.gate.state()).toBe('thread');
  });

  it('latches an inside seen while the teleport flag is still up', () => {
    const r = rig();
    r.w.teleporting = true;
    r.zone(true);
    r.portal();
    r.arrive(false);
    expect(r.gate.state()).toBe('thread');
  });
});

describe('a zone that stays unknown', () => {
  it('says so once after 10 s in the world, and again only for a new stretch', () => {
    const r = rig();
    const at = (ms: number): number => { r.w.now = ms; r.gate.tick(); return r.w.slow; };
    expect(at(0)).toBe(0);
    expect(at(9_999)).toBe(0);
    expect(at(10_000)).toBe(1);
    expect(at(60_000)).toBe(1);
    r.zone(false);
    // The portal's own tick, at 60 s, starts the new stretch.
    r.portal();
    expect(at(69_999)).toBe(1);
    expect(at(70_000)).toBe(2);
  });

  it('does not count time out of the world', () => {
    const r = rig();
    r.w.inWorld = false;
    r.gate.tick();
    r.w.now = 30_000;
    r.gate.tick();
    r.w.inWorld = true;
    r.gate.tick();
    r.w.now = 39_999;
    r.gate.tick();
    expect(r.w.slow).toBe(0);
  });
});
