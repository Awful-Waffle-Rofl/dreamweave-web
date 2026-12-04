/**
 * DreamWeave fork, auto-play bar height (owner ruling 2026-12-04: the player's bar is never overridden), the cases of
 * tests/verify-agent-attack-height-whiffs.ts under height 'bar':
 *
 * - The AC1999 server's whiffs (swings that finish with nothing, over a short creature) do NOT make the attack cycle the
 *   heights: no `height` is ever sent to the combat bar, the bar stays where the player put it, every swing is at it, and
 *   the attack ends through the empty-attack rule as target-lost (the sticky target's blacklist takes it from there), never
 *   with the "all three heights" answer.
 * - The height that reached a creature is not remembered for its kind in bar mode, so a later plain attack on the same
 *   small creature still swings Low.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AgentApi } from '../packages/renderer/src/agent/AgentApi.ts';
import { FakeHost, run } from './_harness/agentFake.ts';

const RABBIT = 0x80003001;
const RABBIT2 = 0x80003002;
const SWUNG = 0;

describe('bar-mode attacks never move the bar or learn heights', () => {
  let host: FakeHost;
  let api: AgentApi;
  let swings: string[];
  beforeEach(() => {
    vi.useFakeTimers();
    AgentApi.reachHeights.clear();
    host = new FakeHost();
    api = new AgentApi(host);
    host.me.combatMode = 'melee';
    host.add({ guid: RABBIT, name: 'Desert Rabbit', itemType: 0x10, objectDescFlags: 0x10, x: 80, y: 21.1 });
    swings = [];
    host.attackPending = () => false;
  });
  afterEach(() => { vi.useRealTimers(); AgentApi.reachHeights.clear(); });

  /** The AC1999 server: each attack request is one swing ending in AttackDone 0; only `reaches` heights land. */
  const server1999 = (reaches: (h: string) => boolean, onHit?: () => void): void => {
    host.attack = (g: number, p: number, h: string) => {
      host.sent.push(`attack ${g.toString(16)} ${p} ${h}`);
      api.noteMeleeSent(h);
      setTimeout(() => {
        swings.push(h);
        if (reaches(h)) { api.pushChat('You hit Desert Rabbit for 5 points of bludgeoning damage!', 0x16); onHit?.(); }
        api.pushAttackDone(SWUNG);
      }, 600);
    };
  };

  it('swings that hit nothing at the bar\'s High: no height is sent, the bar stays High, every swing is High, and it ends target-lost', () => {
    server1999(() => false);
    host.barHeight = 'high';
    const since = api.observe().seq;
    expect(api.attack('Desert Rabbit', { height: 'bar' }).ok).toBe(true);
    run(api, host, 15_000, { physics: false });
    const evs = api.eventsSince(since);
    expect(host.sent.filter((x) => x.startsWith('height ')), host.sent.join(',')).toEqual([]);
    expect(host.barHeight).toBe('high');
    expect(swings.length).toBeGreaterThan(0);
    expect(swings.every((h) => h === 'high'), swings.join(',')).toBe(true);
    expect(evs.some((e) => e.type === 'target-lost'), evs.map((e) => e.text).join('\n')).toBe(true);
    expect(evs.some((e) => /at any height|all three heights/.test(e.text))).toBe(false);
  });

  it('one swing that reports nothing, then silence: no height cycling after the quiet stretch either; it ends on the 20 s rule', () => {
    host.barHeight = 'high';
    let sentOnce = false;
    host.attack = (g: number, p: number, h: string) => {
      host.sent.push(`attack ${g.toString(16)} ${p} ${h}`);
      api.noteMeleeSent(h);
      sentOnce = true;
      if (swings.length === 0) setTimeout(() => { swings.push(h); api.pushAttackDone(SWUNG); }, 600);
    };
    host.attackPending = () => sentOnce; // the swing is under way: nothing is resent
    const since = api.observe().seq;
    api.attack('Desert Rabbit', { height: 'bar' });
    run(api, host, 30_000, { physics: false });
    const evs = api.eventsSince(since);
    expect(swings).toEqual(['high']);
    expect(host.sent.filter((x) => x.startsWith('height ')), host.sent.join(',')).toEqual([]);
    expect(host.barHeight).toBe('high');
    expect(evs.some((e) => e.type === 'target-lost'), evs.map((e) => e.text).join('\n')).toBe(true);
    expect(evs.some((e) => /at all three heights|attacking \w+ instead/.test(e.text))).toBe(false);
  });

  it('control: the same whiffs without bar mode do cycle the heights (the bar is moved)', () => {
    server1999(() => false);
    host.barHeight = 'high';
    api.attack('Desert Rabbit', { height: 'high' });
    run(api, host, 15_000, { physics: false });
    expect(host.sent.some((x) => x.startsWith('height '))).toBe(true);
  });

  it('after a bar-mode kill the height is not remembered: a plain attack on the same small creature still swings Low', () => {
    (host as unknown as { bodyHeights: () => { target: number; self: number } }).bodyHeights = () => ({ target: 0.45, self: 1.8 });
    host.barHeight = 'medium';
    server1999(() => true, () => host.dying.add(RABBIT));
    const since = api.observe().seq;
    api.attack('Desert Rabbit', { height: 'bar' });
    run(api, host, 6_000, { physics: false });
    expect(api.eventsSince(since).some((e) => e.type === 'target-died')).toBe(true);
    expect(swings.every((h) => h === 'medium')).toBe(true);
    expect(AgentApi.reachHeights.has('desert rabbit')).toBe(false);
    // Another rabbit, a plain (not bar) attack: the size-based Low.
    host.objs.delete(RABBIT);
    host.add({ guid: RABBIT2, name: 'Desert Rabbit', itemType: 0x10, objectDescFlags: 0x10, x: 80, y: 21.1 });
    swings.length = 0;
    server1999(() => true, () => host.dying.add(RABBIT2));
    api.attack('Desert Rabbit');
    run(api, host, 4_000, { physics: false });
    expect(swings[0]).toBe('low');
  });
});
