/** DreamWeave debuff store and session feed. Messages come from the golden fixture or buildDebuff*, never by hand. */
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { DEBUFF_UPDATE, buildDebuffSubscribeMessage, type DebuffUpdate } from '../packages/renderer/src/dreamweave/combat/debuffWire.js';
import { DebuffStore } from '../packages/renderer/src/dreamweave/combat/debuffStore.js';
import { DebuffFeed } from '../packages/renderer/src/dreamweave/combat/debuffFeed.js';

const hex = (h: string): Uint8Array => Uint8Array.from(h.match(/../g) ?? [], (b) => parseInt(b, 16));
const G: Record<string, Uint8Array> = {};
for (const line of readFileSync(resolve(__dirname, 'fixtures/dreamweave-debuff-feed-v1-golden.hex'), 'utf8').split('\n')) {
  const m = /^(\w+): ([0-9a-f]+)$/.exec(line.trim());
  if (m) G[m[1]] = hex(m[2]);
}
const A = 0x50000001, B = 0x50000002;
const snap = (entries: DebuffUpdate['entries']): DebuffUpdate => ({ version: 1, kind: 'snapshot', entries });
const delta = (entries: DebuffUpdate['entries']): DebuffUpdate => ({ version: 1, kind: 'delta', entries });
const one = (guid: number, r: number): DebuffUpdate['entries'][number] => ({ guid, spells: [{ spellId: 7, remainingSeconds: r }] });
const goldenSnapshot = (): DebuffUpdate => ({ version: 1, kind: 'snapshot', entries: [
  { guid: A, spells: [{ spellId: 1234, remainingSeconds: 30 }, { spellId: 5000, remainingSeconds: 12.5 }] },
  { guid: B, spells: [{ spellId: 2, remainingSeconds: -1 }] }] });

describe('DebuffStore', () => {
  it('snapshot expiry', () => {
    const s = new DebuffStore();
    s.apply(goldenSnapshot(), 1000);
    expect(s.entriesOf(A).map((x) => [x.spellId, x.expiresAtMs])).toEqual([[1234, 31000], [5000, 13500]]);
    expect(s.entriesOf(B)[0].expiresAtMs).toBe(Infinity);
  });
  it('delta replaces one guid only; n=0 deletes it', () => {
    const s = new DebuffStore();
    s.apply(goldenSnapshot(), 0);
    s.apply(delta([one(A, 10)]), 0);
    expect(s.entriesOf(A).map((x) => x.spellId)).toEqual([7]);
    expect(s.entriesOf(B).length).toBe(1);
    s.apply(delta([{ guid: A, spells: [] }]), 0);
    expect(s.size).toBe(1);
  });
  it('snapshot then deltas in one flush', () => {
    const s = new DebuffStore();
    const entries = Array.from({ length: 256 }, (_, i) => one(0x50000100 + i, 5));
    s.apply(snap(entries), 0);
    s.apply(delta([one(9, 5)]), 0);
    expect(s.size).toBe(257);
  });
  it('a later snapshot replaces everything, an empty snapshot clears', () => {
    const s = new DebuffStore();
    s.apply(goldenSnapshot(), 0);
    s.apply(snap([one(0x60000000, 5)]), 0);
    expect([...s.guids()]).toEqual([0x60000000]);
    s.apply(snap([]), 0);
    expect(s.size).toBe(0);
  });
  it('disabled then snapshot re-enables', () => {
    const s = new DebuffStore();
    s.apply(goldenSnapshot(), 0);
    s.apply({ version: 1, kind: 'disabled', entries: [] }, 0);
    expect(s.disabled).toBe(true);
    expect(s.size).toBe(0);
    s.apply(goldenSnapshot(), 0);
    expect(s.disabled).toBe(false);
    expect(s.size).toBe(2);
  });
  it('remaining 0 is not stored; NaN and negatives are Infinity', () => {
    const s = new DebuffStore();
    s.apply(snap([one(A, 0), one(B, NaN), one(3, -5), one(4, -1)]), 100);
    expect(s.entriesOf(A).length).toBe(0);
    expect(s.guids().next().value).toBe(B);
    expect([B, 3, 4].map((g) => s.entriesOf(g)[0].expiresAtMs)).toEqual([Infinity, Infinity, Infinity]);
    expect(s.size).toBe(3);
  });
  it('prune keeps Infinity, drops expired, version unchanged when nothing changed', () => {
    const s = new DebuffStore();
    s.apply(snap([one(A, 5), one(B, -1), { guid: 3, spells: [{ spellId: 1, remainingSeconds: 1 }, { spellId: 2, remainingSeconds: 10 }] }]), 0);
    const v = s.version;
    s.prune(500);
    expect(s.version).toBe(v);
    s.prune(5000);
    expect(s.version).toBe(v + 1);
    expect(s.entriesOf(A).length).toBe(0);
    expect(s.entriesOf(3).map((x) => x.spellId)).toEqual([2]);
    expect(s.entriesOf(B).length).toBe(1);
    const v2 = s.version;
    s.prune(5000);
    expect(s.version).toBe(v2);
  });
  it('forget normalises signed guids', () => {
    const s = new DebuffStore();
    s.apply(snap([one(0x80000001, 5), one(B, 5)]), 0);
    expect(0x80000001 | 0).toBeLessThan(0);
    s.forget(0x80000001 | 0);
    expect(s.size).toBe(1);
    expect(s.entriesOf(0x80000001).length).toBe(0);
  });
  it('a delta replacing a guid bumps version', () => {
    const s = new DebuffStore();
    s.apply(goldenSnapshot(), 0);
    const v = s.version;
    s.apply(delta([one(A, 10)]), 0);
    expect(s.version).toBeGreaterThan(v);
  });
  it('disabled ignores any entries it carries', () => {
    const s = new DebuffStore();
    s.apply({ version: 1, kind: 'disabled', entries: [one(A, 5)] }, 0);
    expect(s.disabled).toBe(true);
    expect(s.size).toBe(0);
  });
});

describe('DebuffFeed', () => {
  const mk = () => {
    const sent: Uint8Array[] = [];
    const logs: string[] = [];
    const store = new DebuffStore();
    let throwOnSend = false;
    const feed = new DebuffFeed({
      store, log: (t) => logs.push(t), now: () => 1000,
      send: (b) => { if (throwOnSend) throw new Error('boom'); sent.push(b); },
    });
    return { feed, store, sent, logs, setThrow: (v: boolean) => { throwOnSend = v; } };
  };
  const update = (payload: Uint8Array) => ({ type: 'message', data: { type: 'direct', opcode: DEBUFF_UPDATE, payload } });

  it('subscribe once, the exact bytes', () => {
    const { feed, sent } = mk();
    expect(feed.subscribeOnce()).toBe(true);
    expect(feed.subscribeOnce()).toBe(false);
    expect(feed.isSubscribed).toBe(true);
    expect(sent.length).toBe(1);
    expect([...sent[0]]).toEqual([...buildDebuffSubscribeMessage()]);
    expect([...sent[0]]).toEqual([0x12, 0, 0x57, 0x44, 1, 0, 0, 0, 0, 0, 0, 0]);
  });
  it('an update before subscribe is ignored', () => {
    const { feed, store } = mk();
    expect(feed.onConnectionEvent(update(G.snapshot))).toBe(true);
    expect(store.size).toBe(0);
  });
  it('applies an update with the injected clock; delta and disabled route through', () => {
    const { feed, store } = mk();
    feed.subscribeOnce();
    expect(feed.onConnectionEvent(update(G.snapshot))).toBe(true);
    expect(store.size).toBe(2);
    expect(store.entriesOf(A)[0].expiresAtMs).toBe(31000);
    feed.onConnectionEvent(update(G.delta_clear));
    expect(store.size).toBe(1);
    feed.onConnectionEvent(update(G.disabled));
    expect(store.disabled).toBe(true);
    expect(store.size).toBe(0);
  });
  it('disconnected resets and re-arms', () => {
    const { feed, store, sent } = mk();
    feed.subscribeOnce();
    feed.onConnectionEvent(update(G.snapshot));
    expect(feed.onConnectionEvent({ type: 'disconnected' })).toBe(false);
    expect(feed.isSubscribed).toBe(false);
    expect(store.size).toBe(0);
    expect(feed.subscribeOnce()).toBe(true);
    expect(sent.length).toBe(2);
  });
  it('a parse error logs once per session and keeps state', () => {
    const { feed, store, logs } = mk();
    feed.subscribeOnce();
    feed.onConnectionEvent(update(G.snapshot));
    const bad = G.snapshot.slice(0, 20);
    feed.onConnectionEvent(update(bad));
    feed.onConnectionEvent(update(bad));
    expect(logs.length).toBe(1);
    expect(store.size).toBe(2);
    feed.onConnectionEvent({ type: 'disconnected' });
    feed.subscribeOnce();
    feed.onConnectionEvent(update(bad));
    expect(logs.length).toBe(2);
  });
  it('send throwing leaves it unsubscribed', () => {
    const { feed, logs, setThrow } = mk();
    setThrow(true);
    expect(feed.subscribeOnce()).toBe(false);
    expect(feed.isSubscribed).toBe(false);
    expect(logs.length).toBe(1);
    setThrow(false);
    expect(feed.subscribeOnce()).toBe(true);
  });
  it('forgetObject drops the guid', () => {
    const { feed, store } = mk();
    feed.subscribeOnce();
    feed.onConnectionEvent(update(G.snapshot));
    feed.forgetObject(A);
    expect(store.size).toBe(1);
  });
  it('server never answers: 100 unrelated messages leave size 0 and log uncalled', () => {
    const { feed, store, logs } = mk();
    feed.subscribeOnce();
    for (let i = 0; i < 100; i++) {
      expect(feed.onConnectionEvent({ type: 'message', data: { type: 'direct', opcode: 0x1000 + i, payload: new Uint8Array(4) } })).toBe(false);
    }
    expect(store.size).toBe(0);
    expect(logs.length).toBe(0);
  });
});
