/**
 * DreamWeave quest markers: the receive path (QuestStatusFeed), the pure marker selection (chooseQuestMarkers)
 * and the overlay's 3D marker bookkeeping. Golden bytes: tests/fixtures/dreamweave-quest-status-v1-golden.hex.
 */
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { QUEST_STATUS_SUBSCRIBE, QUEST_STATUS_UPDATE, QuestStatus, type QuestStatusUpdate } from '../packages/renderer/src/dreamweave/quests/questStatus.js';
import { QuestStatusStore } from '../packages/renderer/src/dreamweave/quests/questStatusStore.js';
import { QuestStatusFeed, buildSubscribeMessage } from '../packages/renderer/src/dreamweave/quests/questStatusFeed.js';
import {
  QUEST_MARKER_COLORS, QUEST_MARKER_GAP, QUEST_MARKER_HINT_SCALE, QUEST_MARKER_MAX, QUEST_MARKER_RANGE, QUEST_MARKER_SIZE, chooseQuestMarkers, type QuestMarkerObject,
} from '../packages/renderer/src/dreamweave/quests/questMarkers.js';
import { QuestMarkerOverlay, questMarkerLook } from '../packages/renderer/src/dreamweave/quests/QuestMarkerOverlay.js';
import {
  ASK_HALF, ASK_PATH, CHAMFER_WIDTH, COARSE_DETAIL, FULL_DETAIL, GLYPH_HEIGHT, OUTLINE_PAD, QUEST_MARKER_STYLE, askGeometry, askHookEnd, bangGeometry, grow, linearOfHex, matcap, mirrorX,
  strokeOutline, type GlyphMesh, type P,
} from '../packages/renderer/src/dreamweave/quests/questGlyphMesh.js';
import { BLEND_OPAQUE, CULL_BACK, CULL_FRONT, MarkerRecord, SHADE_COLOR, SHADE_MATCAP, type MarkerTextureSourceRec } from '@ac/world-geom/records/markers.js';
import { GatedEventQueue } from '../packages/renderer/src/dat/streaming/PortalSpaceGate.js';
import { nametagHeight } from '../packages/renderer/src/scene/Nametags.js';

const fromHex = (h: string): Uint8Array => Uint8Array.from(h.match(/../g) ?? [], (b) => parseInt(b, 16));
const GOLDEN: Record<string, Uint8Array> = {};
for (const line of readFileSync(resolve(__dirname, 'fixtures/dreamweave-quest-status-v1-golden.hex'), 'utf8').split('\n')) {
  const m = /^(\w+): ([0-9a-f]+)$/.exec(line.trim());
  if (m) GOLDEN[m[1]] = fromHex(m[2]);
}
const NOW = 1795000000;
const msgEvent = (opcode: number, payload: Uint8Array) => ({ type: 'message', data: { type: 'direct', opcode, payload } });

function feed(nowMs = NOW * 1000, subscribe = true) {
  const store = new QuestStatusStore(() => nowMs);
  const sent: Uint8Array[] = [];
  const logs: string[] = [];
  const f = new QuestStatusFeed({ store, send: (b) => { sent.push(b); }, log: (t) => logs.push(t) });
  if (subscribe) f.subscribeOnce();
  sent.length = 0;
  return { store, f, sent, logs };
}

describe('quest status feed: subscribe', () => {
  it('sends opcode + version 1 + flags 0, once per session, again after a reset', () => {
    const { f, sent } = feed(NOW * 1000, false);
    expect(Array.from(buildSubscribeMessage())).toEqual([0x03, 0x00, 0x57, 0x44, 1, 0, 0, 0, 0, 0, 0, 0]);
    expect(f.subscribeOnce()).toBe(true);
    expect(new DataView(sent[0].buffer).getUint32(0, true)).toBe(QUEST_STATUS_SUBSCRIBE);
    expect(Array.from(sent[0])).toEqual(Array.from(buildSubscribeMessage()));
    expect(f.subscribeOnce()).toBe(false);
    expect(sent.length).toBe(1);
    f.reset();
    expect(f.subscribeOnce()).toBe(true);
    expect(sent.length).toBe(2);
  });
  it('a disconnect re-arms the subscribe and clears the store', () => {
    const { f, sent, store } = feed();
    f.onConnectionEvent(msgEvent(QUEST_STATUS_UPDATE, GOLDEN.snapshot));
    f.onConnectionEvent({ type: 'disconnected' });
    expect(f.isSubscribed).toBe(false);
    expect(store.size).toBe(0);
    f.subscribeOnce();
    expect(sent.length).toBe(1);
  });
  it('serverTimeout and error are transient: the store and the subscription survive them', () => {
    const { f, store } = feed();
    f.onConnectionEvent(msgEvent(QUEST_STATUS_UPDATE, GOLDEN.snapshot));
    for (const type of ['serverTimeout', 'error']) {
      f.onConnectionEvent({ type });
      expect(store.size).toBe(3);
      expect(f.isSubscribed).toBe(true);
    }
  });
  it('a send that throws leaves it unsubscribed and logs', () => {
    const store = new QuestStatusStore(() => 0);
    const logs: string[] = [];
    const f = new QuestStatusFeed({ store, send: () => { throw new Error('closed'); }, log: (t) => logs.push(t) });
    expect(f.subscribeOnce()).toBe(false);
    expect(f.isSubscribed).toBe(false);
    expect(logs.length).toBe(1);
  });
});

describe('quest status feed: receive', () => {
  it('applies a snapshot to the store, then a delta, then Disabled clears', () => {
    const { f, store } = feed();
    expect(f.onConnectionEvent(msgEvent(QUEST_STATUS_UPDATE, GOLDEN.snapshot))).toBe(true);
    expect(store.guids().sort()).toEqual([0x50000001, 0x50000002, 0x50000003]);
    expect(store.markerFor(0x50000001, NOW * 1000)).toBe(QuestStatus.Available);
    f.onConnectionEvent(msgEvent(QUEST_STATUS_UPDATE, GOLDEN.delta));
    expect(store.guids().sort()).toEqual([0x50000001, 0x50000003]);
    f.onConnectionEvent(msgEvent(QUEST_STATUS_UPDATE, GOLDEN.disabled));
    expect(store.size).toBe(0);
  });
  it('a parse error keeps the state and is logged once', () => {
    const { f, store, logs } = feed();
    f.onConnectionEvent(msgEvent(QUEST_STATUS_UPDATE, GOLDEN.snapshot));
    const garbage = new Uint8Array([9, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0]);
    expect(f.onConnectionEvent(msgEvent(QUEST_STATUS_UPDATE, garbage))).toBe(true);
    f.onConnectionEvent(msgEvent(QUEST_STATUS_UPDATE, GOLDEN.snapshot.subarray(0, 14)));
    expect(store.size).toBe(3);
    expect(logs.length).toBe(1);
    expect(logs[0]).toContain('version');
  });
  it('ignores an update while not subscribed (and logs nothing)', () => {
    const { f, store, logs } = feed(NOW * 1000, false);
    expect(f.onConnectionEvent(msgEvent(QUEST_STATUS_UPDATE, GOLDEN.snapshot))).toBe(true);
    expect(f.onConnectionEvent(msgEvent(QUEST_STATUS_UPDATE, new Uint8Array(3)))).toBe(true);
    expect(store.size).toBe(0);
    expect(logs.length).toBe(0);
  });
  it('through a held session-event queue, [Delete(g), Update(g)] dispatches in order and the entry survives', async () => {
    const { f, store } = feed();
    type Ev = { type: string; guid?: number; data?: unknown };
    const order: string[] = [];
    let release!: () => void;
    const hold = new Promise<void>((r) => { release = r; });
    const q = new GatedEventQueue<Ev>({
      gateFor: (e) => (e.type === 'arrival' ? hold : null),
      dispatch: (e) => {
        order.push(e.type);
        if (e.type === 'delete') f.forgetObject(e.guid!);
        else f.onConnectionEvent(e);
      },
    });
    q.push({ type: 'arrival' });
    q.push({ type: 'delete', guid: 0x50000001 });
    q.push(msgEvent(QUEST_STATUS_UPDATE, GOLDEN.snapshot));
    expect(q.queuedCount).toBe(3);
    expect(store.size).toBe(0);
    release();
    await Promise.resolve(); await Promise.resolve(); await Promise.resolve();
    expect(order).toEqual(['arrival', 'delete', 'message']);
    expect(store.markerFor(0x50000001, NOW * 1000)).toBe(QuestStatus.Available);
  });
  it('ignores other opcodes, non-direct messages and other events', () => {
    const { f, store } = feed();
    expect(f.onConnectionEvent(msgEvent(0x44570002, GOLDEN.snapshot))).toBe(false);
    expect(f.onConnectionEvent({ type: 'message', data: { type: 'event', opcode: QUEST_STATUS_UPDATE, payload: GOLDEN.snapshot } })).toBe(false);
    expect(f.onConnectionEvent({ type: 'connected' })).toBe(false);
    expect(store.size).toBe(0);
  });
  it('forgetObject drops one guid (unsigned), reset clears everything', () => {
    const { f, store } = feed();
    f.onConnectionEvent(msgEvent(QUEST_STATUS_UPDATE, GOLDEN.snapshot));
    f.forgetObject(0x50000002);
    expect(store.guids().sort()).toEqual([0x50000001, 0x50000003]);
    f.reset();
    expect(store.size).toBe(0);
  });
});

// -- selection --------------------------------------------------------------

function snapshot(entries: { guid: number; status: QuestStatus; flip?: { atUnix: number; status: QuestStatus } }[]): QuestStatusUpdate {
  return { version: 1, kind: 'snapshot', serverNowUnix: NOW, entries: entries.map((e) => ({ guid: e.guid, status: e.status, flip: e.flip ?? null, title: null, hint: null })) };
}
const obj = (x: number, extra: Partial<QuestMarkerObject> = {}): QuestMarkerObject => ({ x, y: 0, z: 0, height: 2, ...extra });
const ME = { x: 0, y: 0, z: 0 };

describe('chooseQuestMarkers', () => {
  const nowMs = NOW * 1000;
  const mk = (entries: Parameters<typeof snapshot>[0]) => { const s = new QuestStatusStore(() => nowMs); s.apply(snapshot(entries)); return s; };

  it('cuts at the range (inclusive at the edge)', () => {
    const s = mk([{ guid: 1, status: 1 }, { guid: 2, status: 1 }, { guid: 3, status: 1 }]);
    const out = chooseQuestMarkers(s, new Map([[1, obj(QUEST_MARKER_RANGE)], [2, obj(QUEST_MARKER_RANGE + 0.01)], [3, obj(5)]]), ME, nowMs);
    expect(out.map((c) => c.guid)).toEqual([3, 1]);
  });
  it('keeps the 64 nearest, nearest first', () => {
    const entries = Array.from({ length: 100 }, (_, i) => ({ guid: i + 1, status: QuestStatus.Available }));
    const s = mk(entries);
    const objects = new Map(entries.map((e) => [e.guid, obj(34 - e.guid * 0.3)] as const)); // guid 100 is nearest
    const out = chooseQuestMarkers(s, objects, ME, nowMs);
    expect(out.length).toBe(QUEST_MARKER_MAX);
    expect(out[0].guid).toBe(100);
    expect(out[63].guid).toBe(37);
    expect(out.map((c) => c.dist)).toEqual([...out.map((c) => c.dist)].sort((a, b) => a - b));
    expect(chooseQuestMarkers(s, objects, ME, nowMs, 3).map((c) => c.guid)).toEqual([100, 99, 98]);
  });
  it('skips a guid with no rendered object, and a None status', () => {
    const s = mk([{ guid: 1, status: 1 }, { guid: 2, status: 2 }, { guid: 3, status: 3 }]);
    expect(chooseQuestMarkers(s, new Map([[2, obj(1)]]), ME, nowMs).map((c) => c.guid)).toEqual([2]);
    // A flip to None is the only way a held entry reads None.
    const f = mk([{ guid: 7, status: 1, flip: { atUnix: NOW + 10, status: QuestStatus.None } }]);
    const o = new Map([[7, obj(1)]]);
    expect(chooseQuestMarkers(f, o, ME, nowMs).length).toBe(1);
    expect(chooseQuestMarkers(f, o, ME, nowMs + 10_000).length).toBe(0);
  });
  it('applies the flip at the right time', () => {
    const s = mk([{ guid: 5, status: QuestStatus.InProgress, flip: { atUnix: NOW + 600, status: QuestStatus.TurnIn } }]);
    const o = new Map([[5, obj(1)]]);
    expect(chooseQuestMarkers(s, o, ME, nowMs + 599_000)[0].status).toBe(QuestStatus.InProgress);
    expect(chooseQuestMarkers(s, o, ME, nowMs + 600_000)[0].status).toBe(QuestStatus.TurnIn);
  });
  it('stacks above a shown nametag', () => {
    const s = mk([{ guid: 1, status: 1 }, { guid: 2, status: 1 }]);
    const out = chooseQuestMarkers(s, new Map([[1, obj(1)], [2, obj(2, { nametagStack: 0.45 })]]), ME, nowMs);
    const lift = (g: number) => out.find((c) => c.guid === g)!.lift;
    expect(lift(1)).toBeCloseTo(nametagHeight(2) + QUEST_MARKER_GAP);
    expect(lift(2)).toBeCloseTo(nametagHeight(2) + 0.45 + QUEST_MARKER_GAP);
  });
});

// -- overlay ----------------------------------------------------------------

describe('QuestMarkerOverlay', () => {
  const choice = (guid: number, status: QuestStatus, lift = 3) => ({ guid, status, lift, dist: 1 });
  const canvas = (): MarkerTextureSourceRec => ({ width: 8, height: 8 });
  /** The item list the overlay wrote this frame. */
  const emitted = (o: QuestMarkerOverlay, rec: MarkerRecord) => { rec.begin(); o.emit(); return rec.items.slice(0, rec.itemCount); };

  it('look: yellow ?, grey ?, green !, none for None', () => {
    expect(questMarkerLook(QuestStatus.Available)).toEqual({ kind: 'ask', css: '#F2C94C' });
    expect(questMarkerLook(QuestStatus.InProgress)).toEqual({ kind: 'ask', css: '#A0A0A0' });
    expect(questMarkerLook(QuestStatus.TurnIn)).toEqual({ kind: 'bang', css: '#2E9B4E' });
    expect(questMarkerLook(QuestStatus.None)).toBeNull();
  });

  it('shares one mesh pair per glyph kind and one matcap per status: two items per marker, body then outline shell', () => {
    const rec = new MarkerRecord();
    const o = new QuestMarkerOverlay(rec, canvas);
    o.setMarkers([choice(1, 1), choice(2, 1), choice(3, 2), choice(4, 3)]);
    o.follow(() => ({ x: 0, y: 0, z: 0 }), 0, 5);
    const items = emitted(o, rec);
    expect(items.length).toBe(8);
    const [b1, o1, b2, o2, b3, , b4, o4] = items;
    expect(b1.mesh).toBe(b2.mesh); expect(o1.mesh).toBe(o2.mesh);
    expect(b3.mesh).toBe(b1.mesh); // both are "?"
    expect(b4.mesh).not.toBe(b1.mesh); expect(o4.mesh).not.toBe(o1.mesh); // "!" differs
    expect(b1.tex).toBe(b2.tex); // one matcap per status
    expect(b3.tex).not.toBe(b1.tex);
    expect(new Set([b1.tex, b3.tex, b4.tex]).size).toBe(3);
    expect(o.matcapDraws).toBe(3);
    expect(rec.meshDefs.length).toBe(4); expect(rec.textureDefs.length).toBe(3);
    // the body: opaque matcap, white tint, back faces culled; the outline: opaque flat 0x141414 (linear), front faces culled
    expect(b1).toMatchObject({ blend: BLEND_OPAQUE, shade: SHADE_MATCAP, cull: CULL_BACK, r: 1, g: 1, b: 1, a: 1 });
    expect(o1).toMatchObject({ blend: BLEND_OPAQUE, shade: SHADE_COLOR, cull: CULL_FRONT, tex: -1, a: 1 });
    expect(o1.r).toBeCloseTo(linearOfHex('#141414')[0], 9);
    expect(rec.meshDefs.find((d) => d.id === o1.mesh)!.indices.length).toBeLessThan(rec.meshDefs.find((d) => d.id === b1.mesh)!.indices.length / 1.5); // coarser outline shell
  });

  it('pools: a removed marker is reused, and clear leaves no items', () => {
    const rec = new MarkerRecord();
    const o = new QuestMarkerOverlay(rec, canvas);
    o.setMarkers([choice(1, 1), choice(2, 1), choice(3, 3)]);
    o.follow(() => ({ x: 1, y: 2, z: 3 }), 0, 0);
    expect(o.count).toBe(3);
    o.setMarkers([choice(1, 2), choice(3, 3)]); // 1 turns grey, 2 gone
    expect(o.count).toBe(2);
    expect(o.matcapDraws).toBe(3);
    o.setMarkers([choice(1, 2), choice(3, 3), choice(4, 3)]);
    expect(o.count).toBe(3);
    o.clear();
    expect(o.count).toBe(0);
    expect(emitted(o, rec).length).toBe(0);
  });

  it('a marker reused for the other glyph kind takes that kind\'s meshes', () => {
    const rec = new MarkerRecord();
    const o = new QuestMarkerOverlay(rec, canvas);
    o.setMarkers([choice(1, 1)]);
    o.follow(() => ({ x: 0, y: 0, z: 0 }), 0, 5);
    const ask = emitted(o, rec)[0].mesh;
    o.setMarkers([choice(2, 3)]);
    o.follow(() => ({ x: 0, y: 0, z: 0 }), 0, 5);
    expect(emitted(o, rec)[0].mesh).not.toBe(ask);
  });

  it('follow: the item sits at the object plus lift with a positive scale, a null position hides it', () => {
    const rec = new MarkerRecord();
    const o = new QuestMarkerOverlay(rec, canvas);
    o.setMarkers([choice(1, 1), choice(2, 1), choice(3, 3)]);
    o.follow((g) => (g === 3 ? null : { x: 10, y: 1, z: 20 }), 0, 5);
    const items = emitted(o, rec);
    expect(items.length).toBe(4);
    expect([items[0].x, items[0].y, items[0].z]).toEqual([10, 4, 20]);
    const k = QUEST_MARKER_SIZE / GLYPH_HEIGHT;
    expect([items[0].sx, items[0].sy, items[0].sz]).toEqual([k, k, k]);
    expect(o.placeOf(3)).toBeNull();
    expect(o.placeOf(1)).toMatchObject({ x: 10, y: 4, z: 20 });
  });

  it('the hint scale applies to the hinted marker only and resets when the hint goes', () => {
    const rec = new MarkerRecord();
    const o = new QuestMarkerOverlay(rec, canvas);
    const choices = [1, 2].map((g) => choice(g, 1, 2));
    o.setMarkers(choices, new Set([1]));
    o.follow(() => ({ x: 0, y: 0, z: 0 }), 0, 5);
    let items = emitted(o, rec);
    expect(items[0].sx / items[2].sx).toBeCloseTo(QUEST_MARKER_HINT_SCALE, 9);
    o.setMarkers(choices);
    items = emitted(o, rec);
    expect(items[0].sx).toBeCloseTo(items[2].sx, 9);
  });

  it('follow: yaws toward the camera and holds still (no sway, no bob)', () => {
    const rec = new MarkerRecord();
    const o = new QuestMarkerOverlay(rec, canvas);
    o.setMarkers([choice(7, 1)]);
    o.follow(() => ({ x: 0, y: 0, z: 0 }), 5, 0); // camera due +X: face = atan2(5, 0) = pi/2
    expect(emitted(o, rec)[0].yaw).toBeCloseTo(Math.PI / 2, 9);
    const y0 = emitted(o, rec)[0].y;
    o.follow(() => ({ x: 0, y: 0, z: 0 }), 5, 0); // a later frame: nothing moves
    expect(emitted(o, rec)[0].yaw).toBeCloseTo(Math.PI / 2, 9);
    expect(emitted(o, rec)[0].y).toBe(y0);
  });

  it('dispose frees every mesh and texture it defined, and setMarkers afterwards rebuilds fresh ones', () => {
    const rec = new MarkerRecord();
    const o = new QuestMarkerOverlay(rec, canvas);
    o.setMarkers([choice(1, 1), choice(2, 3)]);
    expect(rec.meshDefs.length).toBe(4); expect(rec.textureDefs.length).toBe(2);
    o.dispose();
    expect(rec.meshDefs.length).toBe(0); expect(rec.textureDefs.length).toBe(0);
    expect(o.count).toBe(0);
    o.setMarkers([choice(1, 1)]);
    expect(rec.meshDefs.length).toBe(2); expect(rec.textureDefs.length).toBe(1);
  });

  it('a matcap that cannot be drawn still shows: a flat item in the status colour (linear), once per status', () => {
    let calls = 0;
    const rec = new MarkerRecord();
    const o = new QuestMarkerOverlay(rec, () => { calls++; return null; });
    for (let i = 0; i < 5; i++) o.setMarkers([choice(1, 1), choice(2, 3)]);
    o.follow(() => ({ x: 0, y: 0, z: 0 }), 0, 5);
    expect(o.count).toBe(2);
    expect(calls).toBe(2); // once per status, not every tick
    expect(rec.textureDefs.length).toBe(0);
    const [b1, , b2] = emitted(o, rec);
    expect(b1).toMatchObject({ shade: SHADE_COLOR, tex: -1 });
    const want = linearOfHex(QUEST_MARKER_COLORS.available);
    expect([b1.r, b1.g, b1.b]).toEqual(want);
    expect([b2.r, b2.g, b2.b]).toEqual(linearOfHex(QUEST_MARKER_COLORS.turnIn));
  });

  it('matcap(): flips the canvas on X before any paint call (view-space normals are not mirrored by the camera)', () => {
    const calls: string[] = [];
    const ctx: unknown = new Proxy({}, {
      get: (_t, name: string) => (...args: unknown[]) => { calls.push(`${name}(${args.join(',')})`); return ctx; },
      set: (_t, name: string) => { calls.push(`set ${name}`); return true; },
    });
    const g = globalThis as { document?: unknown };
    const prev = g.document;
    g.document = { createElement: () => ({ width: 0, height: 0, getContext: () => ctx }) };
    try {
      const cv = matcap('#F2C94C', 'gloss');
      expect(cv).not.toBeNull();
      expect(calls.slice(0, 2)).toEqual(['translate(256,0)', 'scale(-1,1)']);
      expect(calls.length).toBeGreaterThan(5); // the painter did run after the flip
      g.document = { createElement: () => ({ getContext: () => null }) };
      expect(matcap('#F2C94C', 'gloss')).toBeNull();
    } finally {
      g.document = prev;
    }
  });

  it('linearOfHex is the sRGB decode three used (golden: THREE.Color of the same hex at fdf0e334)', () => {
    const golden: Record<string, number[]> = {
      '#F2C94C': [0.8879231178794775, 0.5840784178830671, 0.07227185067438519],
      '#A0A0A0': [0.3515325994898463, 0.3515325994898463, 0.3515325994898463],
      '#2E9B4E': [0.02732089163382382, 0.3277780980458375, 0.07618538147321911],
      '#141414': [0.0069954101845983935, 0.0069954101845983935, 0.0069954101845983935],
    };
    for (const [hex, want] of Object.entries(golden)) linearOfHex(hex).forEach((v, i) => expect(v).toBeCloseTo(want[i], 6));
  });

  it('the shipped style is gloss and the outline shell is a thin pad', () => {
    expect(QUEST_MARKER_STYLE).toBe('gloss');
    expect(OUTLINE_PAD).toEqual({ gloss: 0.012, toon: 0.02 });
  });
});

// -- glyph geometry ----------------------------------------------------------

describe('quest glyph geometry', () => {
  /** Indices of non-adjacent edge pairs of a closed polygon that cross. */
  function crossings(poly: readonly P[]): string[] {
    const n = poly.length, out: string[] = [];
    const side = (a: P, b: P, c: P) => (b[0] - a[0]) * (c[1] - a[1]) - (b[1] - a[1]) * (c[0] - a[0]);
    for (let i = 0; i < n; i++) for (let j = i + 2; j < n; j++) {
      if (i === 0 && j === n - 1) continue; // adjacent through the closing edge
      const [a, b, c, d] = [poly[i], poly[(i + 1) % n], poly[j], poly[(j + 1) % n]];
      if (side(a, b, c) * side(a, b, d) < 0 && side(c, d, a) * side(c, d, b) < 0) out.push(`${i}-${j}`);
    }
    return out;
  }
  const bounds = (m: GlyphMesh) => {
    const lo = [Infinity, Infinity, Infinity], hi = [-Infinity, -Infinity, -Infinity];
    for (let i = 0; i < m.positions.length; i += 3) for (let a = 0; a < 3; a++) { lo[a] = Math.min(lo[a], m.positions[i + a]); hi[a] = Math.max(hi[a], m.positions[i + a]); }
    return { lo, hi };
  };

  it('the "?" stroke and its outline shell never cross themselves, for either style\'s pad', () => {
    const stroke = strokeOutline(ASK_PATH, ASK_HALF);
    expect(crossings(stroke)).toEqual([]);
    for (const pad of Object.values(OUTLINE_PAD)) expect(crossings(grow(stroke, CHAMFER_WIDTH + pad))).toEqual([]);
  });

  for (const [name, build] of [['"?"', askGeometry], ['"!"', bangGeometry]] as const) {
    it(`the ${name} body sits on y = 0 and stays under 0.5 m`, () => {
      const b = bounds(build(0));
      expect(b.lo[1]).toBeGreaterThanOrEqual(-1e-3);
      expect(b.lo[1]).toBeLessThan(0.01);
      expect(b.hi[1]).toBeLessThanOrEqual(0.5);
    });

    for (const [label, pad, detail] of [['body', 0, FULL_DETAIL], ['outline shell', OUTLINE_PAD.gloss, COARSE_DETAIL]] as const) {
      it(`the ${name} ${label} is a closed, outward-wound solid: every edge is shared by two triangles and every face normal points away from the centre`, () => {
        const m = build(pad, detail);
        const key = (i: number) => `${Math.round(m.positions[i * 3] * 1e4)},${Math.round(m.positions[i * 3 + 1] * 1e4)},${Math.round(m.positions[i * 3 + 2] * 1e4)}`;
        const edges = new Map<string, number>();
        for (let t = 0; t < m.indices.length; t += 3) {
          for (let e = 0; e < 3; e++) {
            const a = key(m.indices[t + e]), b = key(m.indices[t + (e + 1) % 3]);
            edges.set(`${a}>${b}`, (edges.get(`${a}>${b}`) ?? 0) + 1);
          }
        }
        // closed and consistently wound: each directed edge appears once and its reverse appears once
        for (const [k, c] of edges) {
          const [a, b] = k.split('>');
          expect(c).toBe(1);
          expect(edges.get(`${b}>${a}`)).toBe(1);
        }
        // stored normals agree with the winding, and the volume is positive (outward)
        let vol = 0;
        for (let t = 0; t < m.indices.length; t += 3) {
          const [a, b, c] = [0, 1, 2].map((e) => m.indices[t + e] * 3);
          const p = (o: number) => [m.positions[o], m.positions[o + 1], m.positions[o + 2]];
          const [pa, pb, pc] = [p(a), p(b), p(c)];
          const nx = (pb[1] - pa[1]) * (pc[2] - pa[2]) - (pb[2] - pa[2]) * (pc[1] - pa[1]);
          const ny = (pb[2] - pa[2]) * (pc[0] - pa[0]) - (pb[0] - pa[0]) * (pc[2] - pa[2]);
          const nz = (pb[0] - pa[0]) * (pc[1] - pa[1]) - (pb[1] - pa[1]) * (pc[0] - pa[0]);
          expect(nx * m.normals[a] + ny * m.normals[a + 1] + nz * m.normals[a + 2]).toBeGreaterThan(0);
          vol += (pa[0] * (pb[1] * pc[2] - pb[2] * pc[1]) - pa[1] * (pb[0] * pc[2] - pb[2] * pc[0]) + pa[2] * (pb[0] * pc[1] - pb[1] * pc[0])) / 6;
        }
        expect(vol).toBeGreaterThan(1e-6);
      });
    }
  }

  it('the "?" body volume is its stroke plus dot area times the slab (a chamfered extrusion of the same outline)', () => {
    const m = askGeometry(0);
    let vol = 0;
    for (let t = 0; t < m.indices.length; t += 3) {
      const [a, b, c] = [0, 1, 2].map((e) => m.indices[t + e] * 3);
      const pa = [m.positions[a], m.positions[a + 1], m.positions[a + 2]], pb = [m.positions[b], m.positions[b + 1], m.positions[b + 2]], pc = [m.positions[c], m.positions[c + 1], m.positions[c + 2]];
      vol += (pa[0] * (pb[1] * pc[2] - pb[2] * pc[1]) - pa[1] * (pb[0] * pc[2] - pb[2] * pc[0]) + pa[2] * (pb[0] * pc[1] - pb[1] * pc[0])) / 6;
    }
    const area = (poly: readonly P[]) => Math.abs(poly.reduce((s, p, i) => { const q = poly[(i + 1) % poly.length]; return s + p[0] * q[1] - q[0] * p[1]; }, 0)) / 2;
    const dot = 0.9 * 0.05 * 0.05 * 2; // the diamond: half-diagonals 0.045 and 0.05
    const stroke = area(strokeOutline(ASK_PATH, ASK_HALF)) + dot;
    // between the flat slab of the un-grown outline and the grown outline's full-depth slab (the chamfer lies between them)
    expect(vol).toBeGreaterThan(stroke * 0.05);
    expect(vol).toBeLessThan((stroke * 2) * (0.05 + 2 * 0.018));
  });

  it('GOLDEN: vertex and triangle counts and bounds of the four meshes (values from the three build at fdf0e334: ExtrudeGeometry + mergeVertices)', () => {
    const golden = [
      { m: askGeometry(0), v: 268, t: 136, lo: [-0.1536, 0.0002, -0.043], hi: [0.153, 0.493, 0.043] },
      { m: askGeometry(OUTLINE_PAD.gloss, COARSE_DETAIL), v: 108, t: 64, lo: [-0.16998, -0.01887, -0.055], hi: [0.165, 0.505, 0.055] },
      { m: bangGeometry(0), v: 158, t: 64, lo: [-0.0749, 0.0002, -0.043], hi: [0.0749, 0.46804, 0.043] },
      { m: bangGeometry(OUTLINE_PAD.gloss, COARSE_DETAIL), v: 54, t: 28, lo: [-0.0897, -0.01887, -0.055], hi: [0.0897, 0.481, 0.055] },
    ];
    for (const g of golden) {
      expect(g.m.positions.length / 3).toBe(g.v);
      expect(g.m.indices.length / 3).toBe(g.t);
      const b = bounds(g.m);
      for (let a = 0; a < 3; a++) { expect(b.lo[a]).toBeCloseTo(g.lo[a], 4); expect(b.hi[a]).toBeCloseTo(g.hi[a], 4); }
    }
  });
});

// -- the mirror: baked into the mesh ----------------------------------------

describe('quest glyphs through the mirrored world camera (the mirror is baked into the record\'s mesh)', () => {
  it('the "?" hook end is on the RIGHT of the baked mesh (acgl2\'s mirrored view puts it on the LEFT of the screen, reading the right way round)', () => {
    const hook = askHookEnd();
    expect(hook.x).toBeLessThan(0);
    const baked = mirrorX(askGeometry(0));
    // the highest vertex at the hook's end: the baked mesh has it at +x
    let best = -1;
    for (let i = 0; i < baked.positions.length; i += 3) if (Math.abs(baked.positions[i + 1] - hook.y) < 0.02 && Math.abs(Math.abs(baked.positions[i]) - Math.abs(hook.x)) < 0.05) best = i;
    expect(best).toBeGreaterThanOrEqual(0);
    expect(baked.positions[best]).toBeGreaterThan(0);
  });

  for (const [name, build] of [['"?"', askGeometry], ['"!"', bangGeometry]] as const) {
    it(`mirrorX of the ${name}: positions and normals negate in x, y and z stay, and the winding reverses (so the stored normals still agree with the faces)`, () => {
      const m = build(0), b = mirrorX(m);
      for (let i = 0; i < m.positions.length; i += 3) {
        expect(b.positions[i]).toBe(-m.positions[i]); expect(b.positions[i + 1]).toBe(m.positions[i + 1]); expect(b.positions[i + 2]).toBe(m.positions[i + 2]);
        expect(b.normals[i]).toBe(-m.normals[i]);
      }
      for (let t = 0; t < m.indices.length; t += 3) expect([b.indices[t], b.indices[t + 1], b.indices[t + 2]]).toEqual([m.indices[t], m.indices[t + 2], m.indices[t + 1]]);
      for (let t = 0; t < b.indices.length; t += 3) {
        const [a, c, d] = [0, 1, 2].map((e) => b.indices[t + e] * 3);
        const q = (o: number) => [b.positions[o], b.positions[o + 1], b.positions[o + 2]];
        const [pa, pc, pd] = [q(a), q(c), q(d)];
        const nx = (pc[1] - pa[1]) * (pd[2] - pa[2]) - (pc[2] - pa[2]) * (pd[1] - pa[1]);
        const ny = (pc[2] - pa[2]) * (pd[0] - pa[0]) - (pc[0] - pa[0]) * (pd[2] - pa[2]);
        const nz = (pc[0] - pa[0]) * (pd[1] - pa[1]) - (pc[1] - pa[1]) * (pd[0] - pa[0]);
        expect(nx * b.normals[a] + ny * b.normals[a + 1] + nz * b.normals[a + 2]).toBeGreaterThan(0);
      }
    });
  }
});
