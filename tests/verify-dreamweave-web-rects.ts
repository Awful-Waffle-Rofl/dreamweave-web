/**
 * DreamWeave web window layout: the rect store, record v2, the wire version and what the snap controller does with
 * them. No GameUI: the controller is driven through a fake of its deps.
 */
import { describe, it, expect } from 'vitest';
import { WebRects, seedRects, serializeWebRects, WEB_RECTS_MAX, type WebRect } from '../packages/renderer/src/dreamweave/ui/snap/webRects.js';
import { parseUiLayout, serializeUiLayout, defaultLayout, type Rect } from '../packages/renderer/src/dreamweave/ui/snap/snapModel.js';
import { UI_LAYOUT_UPDATE } from '../packages/renderer/src/dreamweave/ui/snap/uiLayoutWire.js';
import { wireUiLayout } from '../packages/renderer/src/dreamweave/ui/snap/uiLayoutSession.js';
import { SnapController, type SnapControllerDeps } from '../packages/renderer/src/dreamweave/ui/snap/snapController.js';

const V1 = '{"v":1,"windows":{"2":{"to":"8","edge":"top","align":"left"}}}';
const V2 = '{"v":2,"windows":{"2":{"to":"8","edge":"top","align":"left"}},"rects":{"9":{"x":1,"y":2,"w":310,"h":372},"21":{"x":0,"y":0,"open":true}}}';

const rectsOf = (m: Array<[number, WebRect]>): Map<number, WebRect> => new Map(m);

describe('record v1 and v2', () => {
  it('round trips both, byte for byte', () => {
    expect(serializeUiLayout(parseUiLayout(V1)!)).toBe(V1);
    expect(serializeUiLayout(parseUiLayout(V2)!)).toBe(V2);
    expect(parseUiLayout(V1)!.rects).toBeNull();
    expect([...parseUiLayout(V2)!.rects!.keys()]).toEqual([9, 21]);
  });

  it('a v2 with no rects object is unreadable; an empty one is a record with no rects left', () => {
    expect(parseUiLayout('{"v":2,"windows":{}}')).toBeNull();
    expect(parseUiLayout('{"v":2,"windows":{},"rects":[]}')).toBeNull();
    const empty = parseUiLayout('{"v":2,"windows":{},"rects":{}}')!;
    expect(empty.rects!.size).toBe(0);
    expect(serializeUiLayout(empty)).toBe('{"v":2,"windows":{},"rects":{}}');
  });

  it('a bad rect entry is dropped alone', () => {
    const json = JSON.stringify({
      v: 2, windows: {},
      rects: {
        2: { x: 'a' }, 3: { z: 1 }, 4: { w: 0 }, 5: { h: 10001 }, 6: {}, 7: { x: 1.5 }, 8: { open: 1 }, 9: [1], 10: { x: -1 },
        11: { x: 10000, y: 0, w: 1, h: 10000, open: false }, 0: { x: 1 }, 1000: { x: 1 },
      },
    });
    expect([...parseUiLayout(json)!.rects!]).toEqual([[11, { x: 10000, y: 0, w: 1, h: 10000, open: false }]]);
  });

  it('keeps at most 32 rects, both reading and writing', () => {
    const many: Record<string, WebRect> = {};
    for (let i = 1; i <= 40; i++) many[String(i)] = { x: i };
    expect(parseUiLayout(JSON.stringify({ v: 2, windows: {}, rects: many }))!.rects!.size).toBe(WEB_RECTS_MAX);
    expect(Object.keys(serializeWebRects(rectsOf(Object.entries(many).map(([k, v]) => [Number(k), v])))).length).toBe(32);
  });

  it('writes whole numbers inside the ranges', () => {
    expect(serializeWebRects(rectsOf([[9, { x: -3, y: 10.6, w: 20000, h: Number.NaN }], [10, {}]]))).toEqual({ 9: { x: 0, y: 11, w: 10000 } });
  });
});

describe('WebRects', () => {
  it('patch writes the named values and reports only a change', () => {
    const s = new WebRects();
    let changes = 0;
    s.onChange = () => { changes++; };
    s.patch(9, { x: 1, w: 310 });
    s.patch(9, { x: 1, h: undefined });
    expect([changes, s.get(9)]).toEqual([1, { x: 1, w: 310 }]);
    s.patch(9, { h: 400 });
    s.forget(9, ['x', 'w']);
    s.forget(9, ['x']);
    expect([changes, s.get(9)]).toEqual([3, { h: 400 }]);
    s.forget(9, ['h']);
    expect(s.get(9)).toBeUndefined();
    expect(s.loaded).toBe(false);
    s.replaceAll(rectsOf([[2, { open: true }]]));
    expect([s.loaded, changes]).toEqual([true, 4]);
    s.clear();
    expect([s.loaded, s.entries().size]).toEqual([false, 0]);
  });

  it('seedRects fits a 1920x1080 layout into 1280x720', () => {
    const seeded = seedRects(rectsOf([
      [9, { x: 1610, y: 40, w: 310, h: 1000 }],
      [8, { x: 0, y: 900.4, w: 1900, h: 180 }],
      [2, { x: 100, y: 100, w: 300, h: 200, open: true }],
      [12, { x: 1770, y: 0 }],
      [13, {}],
    ]), { w: 1280, h: 720 });
    expect([...seeded]).toEqual([
      [9, { x: 970, y: 36, w: 310, h: 684 }],
      [8, { x: 0, y: 540, w: 1280, h: 180 }],
      [2, { x: 100, y: 100, w: 300, h: 200, open: true }],
      [12, { x: 1280, y: 0 }],
    ]);
  });
});

describe('wire version', () => {
  const update = (version: number, json: string): { type: string; data: unknown } => {
    const body = new TextEncoder().encode(json);
    const payload = new Uint8Array(12 + body.length);
    const v = new DataView(payload.buffer);
    v.setUint32(0, version, true);
    v.setUint32(8, body.length, true);
    payload.set(body, 12);
    return { type: 'message', data: { type: 'direct', opcode: UI_LAYOUT_UPDATE, payload } };
  };
  for (const version of [1, 2]) {
    it(`asks for version 2 and saves with the server's version ${version}`, () => {
      const sent: Uint8Array[] = [];
      const loaded: Array<[string | null, number]> = [];
      const s = wireUiLayout({
        send: (b) => { sent.push(b); }, log: () => {}, onLoaded: (j, v) => { loaded.push([j, v]); },
        now: () => 0, setTimer: () => 1, clearTimer: () => {},
      });
      s.request();
      s.onConnectionEvent(update(version, V1));
      s.save('{}');
      const word = (b: Uint8Array, at: number): number => new DataView(b.buffer).getUint32(at, true);
      expect(word(sent[0], 4)).toBe(2);
      expect(loaded).toEqual([[V1, version]]);
      expect(word(sent[1], 4)).toBe(version);
    });
  }
});

const S = { w: 1280, h: 720 };

function make(desktop: Array<[number, WebRect]> = [], rects: Record<number, Rect> = {}) {
  const store = new WebRects();
  const saves: string[] = [];
  let drawn = 0;
  const deps: SnapControllerDeps = {
    screen: () => S,
    rects: () => new Map(Object.entries(rects).map(([k, v]) => [Number(k), v] as [number, Rect])),
    fallback: (id) => { const r = store.get(id); return r?.x !== undefined && r.y !== undefined ? { x: r.x, y: r.y } : null; },
    applyPositions: () => {},
    clearGeometry: () => {},
    showGuides: () => {},
    save: (j) => { saves.push(j); },
    rectStore: store,
    desktopRects: () => new Map(desktop),
    applyWebLayout: () => { drawn++; },
  };
  const last = (): { v: number; windows: Record<string, unknown>; rects?: Record<string, WebRect> } => JSON.parse(saves.at(-1)!);
  return { c: new SnapController(deps), store, saves, last, drawn: () => drawn };
}

const DESKTOP: Array<[number, WebRect]> = [[9, { x: 1610, y: 40, w: 310, h: 1000 }], [2, { x: 5, y: 6, w: 300, h: 100, open: true }]];
const STORED = '{"v":2,"windows":{"21":{"h":"left","v":"top","dx":8,"dy":84},"23":{"to":"14","edge":"bottom","align":"right"}},"rects":{"9":{"x":10,"y":10,"w":310,"h":500}}}';

describe('SnapController with web rects', () => {
  it('no record: copies the desktop layout, fitted, and saves it once', () => {
    const t = make(DESKTOP);
    t.c.onLayoutLoaded(null, 2);
    expect(t.saves.length).toBe(1);
    expect(t.last().v).toBe(2);
    expect(t.last().rects).toEqual({ 2: { x: 5, y: 6, w: 300, h: 100, open: true }, 9: { x: 970, y: 36, w: 310, h: 684 } });
    expect(t.drawn()).toBe(1);
  });

  it('a v1 record is copied the same way and saved as v2', () => {
    const t = make(DESKTOP);
    t.c.onLayoutLoaded(V1, 2);
    expect(t.saves.length).toBe(1);
    expect(t.last().rects![9]).toEqual({ x: 970, y: 36, w: 310, h: 684 });
    expect(t.last().windows['2']).toEqual({ to: '8', edge: 'top', align: 'left' });
  });

  it('a record with rects ignores the desktop layout and saves nothing', () => {
    const t = make(DESKTOP);
    t.c.onLayoutLoaded(STORED, 2);
    expect(t.saves).toEqual([]);
    expect([...t.store.entries()]).toEqual([[9, { x: 10, y: 10, w: 310, h: 500 }]]);
  });

  it('a player change after the load is saved; nothing else is', () => {
    const t = make(DESKTOP);
    t.c.onLayoutLoaded(STORED, 2);
    t.c.screenResized();
    expect(t.saves).toEqual([]);
    t.store.patch(9, { x: 40 });
    expect(t.last().rects![9]).toEqual({ x: 40, y: 10, w: 310, h: 500 });
  });

  it('what the player moves before the reply wins, and the rest is still copied from the desktop', () => {
    const t = make(DESKTOP);
    t.store.patch(9, { x: 100, y: 101 });
    expect(t.saves).toEqual([]);
    t.c.onLayoutLoaded(null, 2);
    expect(t.last().rects).toEqual({ 2: { x: 5, y: 6, w: 300, h: 100, open: true }, 9: { x: 100, y: 101, w: 310, h: 684 } });
    const u = make(DESKTOP);
    u.store.patch(9, { x: 100, y: 101 });
    u.c.onLayoutLoaded(STORED, 2);
    expect(u.saves.length).toBe(1);
    expect(u.last().rects![9]).toEqual({ x: 100, y: 101, w: 310, h: 500 });
  });

  it('an older server: rects live for the session and docks save as v1', () => {
    const t = make(DESKTOP);
    t.c.onLayoutLoaded(null, 1);
    expect(t.saves.length).toBe(1);
    expect(t.last().v).toBe(1);
    expect(t.last().rects).toBeUndefined();
    t.store.patch(9, { x: 40 });
    expect(t.saves.length).toBe(1);
    expect(t.store.get(9)).toMatchObject({ x: 40, h: 684 });
  });

  it('a dock whose leader is closed or not drawn yet is kept, and nothing is saved', () => {
    const t = make(DESKTOP, { 2: { x: 5, y: 6, w: 300, h: 100 } });
    t.c.onLayoutLoaded('{"v":2,"windows":{"2":{"to":"15","edge":"top","align":"left"},"21":{"h":"left","v":"top","dx":8,"dy":84},"23":{"to":"14","edge":"bottom","align":"right"}},"rects":{}}', 2);
    expect(t.saves).toEqual([]);
    t.store.patch(9, { x: 1 });
    expect(t.last().windows['2']).toEqual({ to: '15', edge: 'top', align: 'left' });
  });

  it('a broken rect entry is dropped and the other windows still load', () => {
    const t = make(DESKTOP);
    t.c.onLayoutLoaded('{"v":2,"windows":{},"rects":{"2":{"w":999999},"9":{"h":500}}}', 2);
    expect([...t.store.entries()]).toEqual([[9, { h: 500 }]]);
  });

  it('after the session ends no rect of it reaches the next one', () => {
    const t = make([]);
    t.c.onLayoutLoaded(STORED, 2);
    t.c.teardown();
    expect([t.store.loaded, t.store.entries().size]).toEqual([false, 0]);
    t.store.patch(9, { x: 77 }); // the old HUD going away
    t.c.begin();
    t.c.onLayoutLoaded(null, 2);
    expect(t.last().rects).toEqual({});
  });

  it('reset saves empty rects and the default docks, and the desktop is not read again', () => {
    const t = make(DESKTOP);
    t.c.onLayoutLoaded(STORED, 2);
    t.c.resetLayout();
    expect(t.saves.length).toBe(1);
    expect(t.last().rects).toEqual({});
    expect(t.last().windows).toEqual(JSON.parse(serializeUiLayout(defaultLayout())).windows);
  });

  it('a reset before the reply wins over the stored rects', () => {
    const t = make(DESKTOP);
    t.c.resetLayout();
    t.c.onLayoutLoaded(STORED, 2);
    expect(t.last().rects).toEqual({});
  });
});

describe('a held save', () => {
  const session = () => {
    const sent: Uint8Array[] = [];
    let now = 1000;
    const s = wireUiLayout({
      send: (b) => { sent.push(b); }, log: () => {}, onLoaded: () => {}, now: () => now, setTimer: () => 1, clearTimer: () => {},
    });
    const answer = (): void => {
      s.request();
      const payload = new Uint8Array(12);
      new DataView(payload.buffer).setUint32(0, 2, true);
      new DataView(payload.buffer).setUint32(4, 1, true);
      s.onConnectionEvent({ type: 'message', data: { type: 'direct', opcode: UI_LAYOUT_UPDATE, payload } });
    };
    const saved = (): string[] => sent.slice(1).map((b) => new TextDecoder().decode(b.slice(12)));
    return { s, answer, saved };
  };

  it('goes out on flush, once; with nothing held a flush sends nothing', () => {
    const t = session();
    t.s.flush();
    t.answer();
    t.s.flush();
    t.s.save('{"a":1}');
    t.s.save('{"a":2}');
    expect(t.saved()).toEqual(['{"a":1}']);
    t.s.flush();
    t.s.flush();
    expect(t.saved()).toEqual(['{"a":1}', '{"a":2}']);
  });

  it('is dropped by teardown: nothing of it reaches the next character', () => {
    const t = session();
    t.answer();
    t.s.save('{"a":1}');
    t.s.save('{"a":2}');
    t.s.teardown();
    t.s.flush();
    expect(t.saved()).toEqual(['{"a":1}']);
  });
});

describe('the radar size migration', () => {
  it('runs for a first copy and never for a record that has rects', () => {
    for (const [json, calls] of [[null, 1], [V1, 1], [STORED, 0]] as const) {
      const t = make(DESKTOP);
      let adopted = 0;
      (t.c as unknown as { deps: SnapControllerDeps }).deps.adoptRadarDefaultSize = () => { adopted++; };
      t.c.onLayoutLoaded(json, 2);
      expect(adopted).toBe(calls);
    }
  });
});
