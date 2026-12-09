// @vitest-environment happy-dom
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { RadarBlipShape, RADAR_BLIP_HOVER_DIST_SQ, PIN_PING, resetPinPingMotionQuery, type RadarDot } from '../packages/renderer/src/ui/RadarBlips.js';
import {
  SquareRadar, RADAR_STRIP_HEIGHT, RADAR_STRIP_TOP_FROM_BOTTOM, RADAR_ZOOM_STORAGE_KEY, RADAR_FRAME_WIDTH, type SquareRadarDeps, type SquareRadarFrame,
} from '../packages/renderer/src/ui/radar/SquareRadar.js';
import { projectBlip, compassEdgePoint } from '../packages/renderer/src/ui/radar/RadarView.js';
import type { FloatyWindowState } from '../packages/renderer/src/ui/FloatyWindowModel.js';

// happy-dom has no real canvas or Path2D: contexts are recorders.

type Op = [string, ...unknown[]];

class RecCtx {
  ops: Op[] = [];
  fillStyle: unknown = ''; strokeStyle: unknown = ''; lineWidth = 1; globalAlpha = 1;
  textAlign = ''; textBaseline = '';
  fontWrites: string[] = [];
  measureCalls = 0;
  fillTextAligns: string[] = [];
  private fontValue = '';
  get font(): string { return this.fontValue; }
  set font(v: string) { this.fontValue = v; this.fontWrites.push(v); }
  save() { this.ops.push(['save']); }
  restore() { this.ops.push(['restore']); }
  setTransform(...a: unknown[]) { this.ops.push(['setTransform', ...a]); }
  clearRect(...a: unknown[]) { this.ops.push(['clearRect', ...a]); }
  fillRect(...a: unknown[]) { this.ops.push(['fillRect', ...a]); }
  beginPath() { this.ops.push(['beginPath']); }
  moveTo(...a: unknown[]) { this.ops.push(['moveTo', ...a]); }
  lineTo(...a: unknown[]) { this.ops.push(['lineTo', ...a]); }
  arc(...a: unknown[]) { this.ops.push(['arc', ...a]); }
  stroke() { this.ops.push(['stroke', this.globalAlpha, this.strokeStyle, this.lineWidth]); }
  setLineDash(...a: unknown[]) { this.ops.push(['setLineDash', ...a]); }
  drawImage(...a: unknown[]) { this.ops.push(['drawImage', ...a]); }
  fillText(...a: unknown[]) { this.ops.push(['fillText', ...a]); this.fillTextAligns.push(this.textAlign); }
  strokeText(...a: unknown[]) { this.ops.push(['strokeText', ...a]); }
  measureText(t: string) { this.measureCalls++; return { width: t.length * 6 }; }
  of(name: string): Op[] { return this.ops.filter(o => o[0] === name); }
}

const ctxs = new WeakMap<object, RecCtx>();
const realGetContext = HTMLCanvasElement.prototype.getContext;
function ctxOf(c: object): RecCtx {
  let g = ctxs.get(c);
  if (!g) { g = new RecCtx(); ctxs.set(c, g); }
  return g;
}

interface StubCanvas { width: number; height: number; getContext(): RecCtx }
const SCREEN = { w: 1280, h: 800 };

function makeStorage(): Storage {
  const m = new Map<string, string>();
  return {
    getItem: (k: string) => (m.has(k) ? m.get(k)! : null),
    setItem: (k: string, v: string) => { m.set(k, String(v)); },
    removeItem: (k: string) => { m.delete(k); },
    clear: () => m.clear(),
    key: () => null,
    get length() { return m.size; },
  } as Storage;
}

function dot(over: Partial<RadarDot> & { guid: number; dx: number; dz: number }): RadarDot {
  return { dy: 0, color: '#ff0000', shape: RadarBlipShape.Default, name: `obj${over.guid}`, ...over };
}

function frame(over: Partial<SquareRadarFrame> = {}): SquareRadarFrame {
  return { dots: [], headingRad: 0, selectedGuid: 0, ringMeters: 75, dungeon: null, coordsText: null, ...over };
}

interface Harness {
  radar: SquareRadar; host: HTMLElement; storage: Storage; geo: FloatyWindowState;
  saved: FloatyWindowState[]; selected: number[]; hovered: (string | null)[];
  made: StubCanvas[]; toggles: number; locked: { v: boolean };
  ctx: RecCtx;
}

let created: SquareRadar[] = [];
function build(opts: { geo?: FloatyWindowState; storage?: Storage; locked?: boolean; renderCoords?: SquareRadarDeps['renderCoords'] } = {}): Harness {
  const host = document.createElement('div');
  document.body.appendChild(host);
  const storage = opts.storage ?? makeStorage();
  const geo: FloatyWindowState = opts.geo ?? { x: 1000, y: 0, w: 180 };
  const saved: FloatyWindowState[] = [];
  const selected: number[] = [];
  const hovered: (string | null)[] = [];
  const made: StubCanvas[] = [];
  const locked = { v: opts.locked ?? false };
  const h = { toggles: 0 };
  const radar = new SquareRadar(host, {
    storage,
    loadGeometry: () => ({ ...geo }),
    saveGeometry: (s) => { saved.push(s); Object.assign(geo, s); },
    isLocked: () => locked.v,
    toggleLock: () => { h.toggles++; },
    onSelect: (g) => selected.push(g),
    onHover: (n) => hovered.push(n),
    makeCanvas: ((w: number, hh: number) => {
      const c: StubCanvas = { width: w, height: hh, getContext: () => ctxOf(c) };
      made.push(c);
      return c as unknown as HTMLCanvasElement;
    }),
    screen: () => SCREEN,
    renderCoords: opts.renderCoords,
  });
  created.push(radar);
  return {
    radar, host, storage, geo, saved, selected, hovered, made,
    get toggles() { return h.toggles; }, locked, ctx: ctxOf(radar.canvas),
  } as Harness;
}

function mouse(type: string, x: number, y: number, extra: MouseEventInit = {}): MouseEvent {
  return new MouseEvent(type, { clientX: x, clientY: y, bubbles: true, cancelable: true, ...extra });
}

function drag(target: Element, from: [number, number], to: [number, number]): void {
  target.dispatchEvent(mouse('mousedown', from[0], from[1]));
  document.dispatchEvent(mouse('mousemove', to[0], to[1]));
  document.dispatchEvent(mouse('mouseup', to[0], to[1]));
}

function setDpr(v: number): void { (window as unknown as { devicePixelRatio: number }).devicePixelRatio = v; }

beforeEach(() => {
  setDpr(1);
  (HTMLCanvasElement.prototype as unknown as { getContext: unknown }).getContext = function (this: HTMLCanvasElement) { return ctxOf(this); };
});
afterEach(() => {
  for (const r of created) r.dispose();
  created = [];
  (HTMLCanvasElement.prototype as unknown as { getContext: unknown }).getContext = realGetContext;
  setDpr(1);
});

describe('SquareRadar zoom', () => {
  it('a wheel notch multiplies by 1.15, is consumed, persists, and a new instance reads it back', () => {
    const h = build();
    expect(h.radar.viewRadius).toBe(75);
    const ev = new WheelEvent('wheel', { deltaY: 100, cancelable: true, bubbles: true });
    h.radar.canvas.dispatchEvent(ev);
    expect(ev.defaultPrevented).toBe(true);
    expect(h.radar.viewRadius).toBeCloseTo(86.25, 9);
    expect(parseFloat(h.storage.getItem(RADAR_ZOOM_STORAGE_KEY)!)).toBeCloseTo(86.25, 9);
    const again = build({ storage: h.storage });
    expect(again.radar.viewRadius).toBeCloseTo(86.25, 9);
  });

  it('the wheel never reaches ancestors (the camera zoom lives above the HUD)', () => {
    const h = build();
    let seen = 0;
    h.host.addEventListener('wheel', () => { seen++; });
    h.radar.canvas.dispatchEvent(new WheelEvent('wheel', { deltaY: -100, cancelable: true, bubbles: true }));
    expect(seen).toBe(0);
    expect(h.radar.viewRadius).toBeCloseTo(75 / 1.15, 9);
  });

  it('a touchpad stream (ten events of deltaY 10) zooms about one notch, not 1.15^10; a mouse notch is exactly x1.15', () => {
    const pad = build();
    for (let i = 0; i < 10; i++) pad.radar.canvas.dispatchEvent(new WheelEvent('wheel', { deltaY: 10, cancelable: true, bubbles: true }));
    expect(pad.radar.viewRadius).toBeCloseTo(75 * 1.15, 6);
    expect(pad.radar.viewRadius).toBeLessThan(75 * 1.2);
    const mouse1 = build();
    mouse1.radar.canvas.dispatchEvent(new WheelEvent('wheel', { deltaY: 100, cancelable: true, bubbles: true }));
    expect(mouse1.radar.viewRadius).toBeCloseTo(75 * 1.15, 12);
    const zero = build();
    const ev = new WheelEvent('wheel', { deltaY: 0, cancelable: true, bubbles: true });
    zero.radar.canvas.dispatchEvent(ev);
    expect(ev.defaultPrevented).toBe(true); // still consumed
    expect(zero.radar.viewRadius).toBe(75);
    expect(zero.storage.getItem(RADAR_ZOOM_STORAGE_KEY)).toBeNull();
  });

  it('clamps at 10 and 200 m', () => {
    const h = build();
    for (let i = 0; i < 40; i++) h.radar.canvas.dispatchEvent(new WheelEvent('wheel', { deltaY: 100, cancelable: true, bubbles: true }));
    expect(h.radar.viewRadius).toBe(200);
    for (let i = 0; i < 80; i++) h.radar.canvas.dispatchEvent(new WheelEvent('wheel', { deltaY: -100, cancelable: true, bubbles: true }));
    expect(h.radar.viewRadius).toBe(10);
  });

  it('a stored value outside the range or garbage falls back to a clamped or default radius', () => {
    const s = makeStorage();
    s.setItem(RADAR_ZOOM_STORAGE_KEY, '9999');
    expect(build({ storage: s }).radar.viewRadius).toBe(200);
    s.setItem(RADAR_ZOOM_STORAGE_KEY, 'nope');
    expect(build({ storage: s }).radar.viewRadius).toBe(75);
  });
});

describe('SquareRadar window: position, grip, lock', () => {
  it('default position is the screen upper right', () => {
    const h = build({ geo: {} });
    expect(h.radar.root.style.top).toBe('0px');
    expect(h.radar.root.style.right).toBe('0px');
    expect(h.radar.root.style.width).toBe('180px');
  });

  it('grip drag by (-60, +10) from 180 at left 1000 gives 240, left 940, top fixed, and saves x/y/w/h', () => {
    const h = build({ geo: { x: 1000, y: 0, w: 180 } });
    drag(h.radar.grip, [500, 300], [440, 310]);
    expect(h.radar.side).toBe(240);
    expect(h.radar.root.style.left).toBe('940px');
    expect(h.radar.root.style.top).toBe('0px');
    expect(h.radar.root.style.width).toBe('240px');
    expect(h.saved).toEqual([{ x: 940, y: 0, w: 240, h: 240 }]); // the strip overlays the square: the window is just the square
  });

  it('the top-right corner stays fixed through the whole drag', () => {
    const h = build({ geo: { x: 1000, y: 40, w: 180 } });
    h.radar.grip.dispatchEvent(mouse('mousedown', 500, 300));
    for (const dx of [-10, -40, -90, 20, -300]) {
      document.dispatchEvent(mouse('mousemove', 500 + dx, 300));
      const right = parseInt(h.radar.root.style.left, 10) + parseInt(h.radar.root.style.width, 10);
      expect(right).toBe(1180);
    }
    document.dispatchEvent(mouse('mouseup', 200, 300));
  });

  it('clamps to 120 and 480 and stays on the screen', () => {
    const big = build({ geo: { x: 1000, y: 0, w: 180 } });
    drag(big.radar.grip, [500, 300], [500 - 5000, 300]);
    expect(big.radar.side).toBe(480);
    expect(big.radar.root.style.left).toBe('700px');
    const small = build({ geo: { x: 1000, y: 0, w: 180 } });
    drag(small.radar.grip, [500, 300], [500 + 5000, 300]);
    expect(small.radar.side).toBe(120);
    expect(small.radar.root.style.left).toBe('1060px');
    // against the left screen edge the width cannot grow past the right edge
    const edge = build({ geo: { x: 0, y: 0, w: 180 } });
    drag(edge.radar.grip, [500, 300], [500 - 5000, 300]);
    expect(edge.radar.side).toBe(180);
    expect(edge.radar.root.style.left).toBe('0px');
  });

  it('a tall resize near the screen bottom keeps the window (the square; the strip overlays it) on screen', () => {
    const h = build({ geo: { x: 1000, y: 600, w: 180 } });
    drag(h.radar.grip, [500, 300], [500, 300 + 5000]);
    const top = parseInt(h.radar.root.style.top, 10);
    expect(top + h.radar.side).toBeLessThanOrEqual(SCREEN.h);
    expect(top + h.radar.side).toBe(SCREEN.h); // the resize runs right down to the screen bottom, no strip reserve
  });

  it('a window dragged to the bottom rests on the screen bottom, and the strip showing needs no extra room', () => {
    const h = build({ geo: { x: 1000, y: 0, w: 180 } });
    h.radar.draw(frame({ coordsText: null })); // strip hidden
    drag(h.radar.moveButton, [500, 300], [500, 300 + 9000]);
    h.radar.draw(frame({ coordsText: '33.6N,56.8E' })); // strip shows
    const top = parseInt(h.radar.root.style.top, 10);
    expect(top + h.radar.side).toBe(SCREEN.h);
    expect(parseInt(h.radar.root.style.height, 10)).toBe(h.radar.side);
    // A restored geometry near the bottom is clamped the same way (applyGeometry).
    const r = build({ geo: { x: 1000, y: 790, w: 180 } }); // strip hidden
    r.geo.y = 790;
    r.radar.applyGeometry();
    expect(parseInt(r.radar.root.style.top, 10) + 180).toBe(SCREEN.h);
  });

  it('a click on the grip that never moves saves nothing', () => {
    const h = build();
    h.radar.grip.dispatchEvent(mouse('mousedown', 5, 5));
    document.dispatchEvent(mouse('mouseup', 5, 5));
    expect(h.saved).toEqual([]);
  });

  it('the move icon drags the window, clamped to the screen, and saves the geometry', () => {
    const h = build({ geo: { x: 1000, y: 0, w: 180 } });
    drag(h.radar.moveButton, [500, 300], [450, 330]);
    expect(h.saved).toEqual([{ x: 950, y: 30, w: 180, h: 180 }]);
    drag(h.radar.moveButton, [500, 300], [500 + 9000, 300 + 9000]);
    // The strip overlays the square, so the window's persisted height is the square and it rests on the bottom edge.
    expect(h.saved[1]).toEqual({ x: 1100, y: 800 - 180, w: 180, h: 180 });
  });

  it('while locked the grip and move icon are hidden, drags do nothing, and the wheel still zooms', () => {
    const h = build({ geo: { x: 1000, y: 0, w: 180 } });
    h.radar.setLocked(true);
    expect(h.radar.grip.style.display).toBe('none');
    expect(h.radar.moveButton.style.display).toBe('none');
    h.locked.v = true;
    drag(h.radar.grip, [500, 300], [400, 300]);
    drag(h.radar.moveButton, [500, 300], [400, 300]);
    expect(h.saved).toEqual([]);
    expect(h.radar.side).toBe(180);
    h.radar.canvas.dispatchEvent(new WheelEvent('wheel', { deltaY: 100, cancelable: true, bubbles: true }));
    expect(h.radar.viewRadius).toBeCloseTo(86.25, 9);
    h.radar.setLocked(false);
    expect(h.radar.grip.style.display).toBe('');
    expect(h.radar.moveButton.style.display).toBe('');
  });

  it('the padlock calls toggleLock', () => {
    const h = build();
    h.radar.lockButton.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    expect(h.toggles).toBe(1);
  });

  it('a saved size loads clamped, and applyGeometry re-reads a restored one', () => {
    const h = build({ geo: { x: 100, y: 50, w: 9999 } });
    expect(h.radar.side).toBe(480);
    h.geo.w = 200; h.geo.x = 300; h.geo.y = 60;
    h.radar.applyGeometry();
    expect(h.radar.side).toBe(200);
    expect(h.radar.root.style.left).toBe('300px');
    expect(h.radar.root.style.top).toBe('60px');
  });
});

describe('SquareRadar draw: hit-testing against what was drawn', () => {
  // size 180, zoom 75 -> half 90, 1.2 px per metre; heading 0 (north up): dz south, so north 70 m is dz -70.
  it('a dot at the square corner distance is drawn, hovered and clicked', () => {
    const h = build();
    // 60 m east and 60 m north is (162, 18): near the top-right corner (radius 60 * sqrt 2), inside the frame.
    h.radar.draw(frame({ dots: [dot({ guid: 7, dx: 60, dz: -60 })] }));
    h.radar.canvas.dispatchEvent(mouse('mouseup', 162, 18));
    expect(h.selected).toEqual([7]);
    h.radar.canvas.dispatchEvent(mouse('mousemove', 160, 20));
    expect(h.hovered).toEqual(['obj7']);
  });

  it('click uses the hover reach max(sqrt 37, dot half-size + 2) = 9 CSS px at dpr 1, strictly inside', () => {
    const h = build();
    h.radar.draw(frame({ dots: [dot({ guid: 3, dx: 0, dz: 0 })] })); // at the centre (90, 90); the sprite is 14 px wide
    const reach = Math.max(Math.sqrt(RADAR_BLIP_HOVER_DIST_SQ), 7 + 2);
    expect(reach).toBe(9);
    h.radar.canvas.dispatchEvent(mouse('mouseup', 90 + reach - 0.01, 90));
    h.radar.canvas.dispatchEvent(mouse('mouseup', 90 + reach + 0.01, 90));
    expect(h.selected).toEqual([3]);
  });

  it('a dot hovered 7 px away is selected by a click at the same spot', () => {
    const h = build();
    h.radar.draw(frame({ dots: [dot({ guid: 5, dx: 30, dz: 0 })] })); // (126, 90)
    h.radar.canvas.dispatchEvent(mouse('mousemove', 133, 90));
    expect(h.radar.hoveredGuid).toBe(5);
    h.radar.canvas.dispatchEvent(mouse('mouseup', 133, 90));
    expect(h.selected).toEqual([5]);
  });

  it('a named dot and a nearer unnamed dot both in reach: the click selects the named (labelled) one', () => {
    const h = build();
    h.radar.draw(frame({ dots: [dot({ guid: 1, dx: 30, dz: 0 }), dot({ guid: 2, dx: 35, dz: 0, name: '' })] })); // x 126 and 132
    h.radar.canvas.dispatchEvent(mouse('mouseup', 131, 90)); // named is 5 away, unnamed 1 away
    expect(h.selected).toEqual([1]);
    // with no named dot in reach the unnamed one is still clickable
    const u = build();
    u.radar.draw(frame({ dots: [dot({ guid: 2, dx: 35, dz: 0, name: '' })] }));
    u.radar.canvas.dispatchEvent(mouse('mouseup', 131, 90));
    expect(u.selected).toEqual([2]);
  });

  it('the frame cull is asymmetric: x < 11 or x > 167 (size - inner - sprite scale) hides a dot, on every edge; just inside shows it', () => {
    const ppm = 90 / 75;
    // size 180, dpr 1, scale 2: inner = 5 + 3 * 2 = 11, far bound = 180 - 11 - 2 = 167
    const drawn = (dx: number, dz: number): { drawn: boolean; selected: number[]; hovered: number } => {
      const h = build();
      h.radar.draw(frame({ dots: [dot({ guid: 2, dx, dz })] }));
      const n = (h.radar as unknown as { hits: unknown[] }).hits.length;
      const px = 90 + dx * ppm, py = 90 + dz * ppm;
      h.radar.canvas.dispatchEvent(mouse('mouseup', px, py));
      h.radar.canvas.dispatchEvent(mouse('mousemove', px, py));
      expect(h.ctx.of('drawImage').length).toBe(4 + n); // the letters plus the dot, if drawn
      return { drawn: n === 1, selected: h.selected, hovered: h.radar.hoveredGuid };
    };
    const at = (px: number) => (px - 90) / ppm;
    // right and bottom: 167 is the last drawn
    expect(drawn(at(166.99), 0)).toEqual({ drawn: true, selected: [2], hovered: 2 });
    expect(drawn(at(167.01), 0)).toEqual({ drawn: false, selected: [], hovered: 0 });
    expect(drawn(0, at(166.99))).toEqual({ drawn: true, selected: [2], hovered: 2 });
    expect(drawn(0, at(167.01))).toEqual({ drawn: false, selected: [], hovered: 0 });
    // left and top: 11 is the first drawn
    expect(drawn(at(11.01), 0)).toEqual({ drawn: true, selected: [2], hovered: 2 });
    expect(drawn(at(10.99), 0)).toEqual({ drawn: false, selected: [], hovered: 0 });
    expect(drawn(0, at(11.01))).toEqual({ drawn: true, selected: [2], hovered: 2 });
    expect(drawn(0, at(10.99))).toEqual({ drawn: false, selected: [], hovered: 0 });
  });

  it('a dot outside the square is neither drawn nor clickable', () => {
    const h = build();
    const before = h.ctx.of('drawImage').length;
    h.radar.draw(frame({ dots: [dot({ guid: 9, dx: 80, dz: 0 })] }));
    h.radar.canvas.dispatchEvent(mouse('mouseup', 180, 90));
    expect(h.selected).toEqual([]);
    // only the four compass letters were drawn
    expect(h.ctx.of('drawImage').length - before).toBe(4);
  });

  it('hover reports once per blip and clears on leaving', () => {
    const h = build();
    h.radar.draw(frame({ dots: [dot({ guid: 4, dx: 0, dz: 0 })] }));
    h.radar.canvas.dispatchEvent(mouse('mousemove', 90, 90));
    h.radar.canvas.dispatchEvent(mouse('mousemove', 91, 90));
    h.radar.canvas.dispatchEvent(mouse('mousemove', 150, 150));
    expect(h.hovered).toEqual(['obj4', null]);
  });

  it('projection matches RadarView.projectBlip for many offsets and headings (null outside)', () => {
    const h = build({ geo: { x: 100, y: 0, w: 300 } }); // half 150
    const half = 150;
    let seed = 12345;
    const rnd = () => { seed = (seed * 1103515245 + 12345) & 0x7fffffff; return seed / 0x7fffffff; };
    for (const heading of [0, 0.7, 2.1, 3.14159, 5.5]) {
      const dots: RadarDot[] = [];
      for (let i = 0; i < 40; i++) dots.push(dot({ guid: i + 1, dx: (rnd() - 0.5) * 200, dz: (rnd() - 0.5) * 200 }));
      h.radar.draw(frame({ dots, headingRad: heading }));
      const hits = (h.radar as unknown as { hits: { x: number; y: number; guid: number }[] }).hits;
      let inside = 0;
      for (const d of dots) {
        const p = projectBlip(d.dx, d.dz, heading, h.radar.viewRadius, half); // 75 * 300 / 180 m at the default scale
        const hit = hits.find(x => x.guid === d.guid);
        const inner = RADAR_FRAME_WIDTH + 3 * 2; // frame + 3 retail px (dpr 1: scale 2)
        const far = 300 - inner - 2; // the sprite's own width runs on past its centre
        if (p && p.x >= inner && p.x <= far && p.y >= inner && p.y <= far) {
          inside++;
          expect(hit).toBeDefined();
          expect(hit!.x).toBeCloseTo(p.x, 9);
          expect(hit!.y).toBeCloseTo(p.y, 9);
        } else {
          expect(hit).toBeUndefined();
        }
      }
      expect(hits.length).toBe(inside);
    }
  });

  it('dpr 1 -> 2 doubles the backing store and the same CSS position still selects the same guid', () => {
    const h = build();
    let widthWrites = 0;
    let w = 0;
    Object.defineProperty(h.radar.canvas, 'width', { get: () => w, set: (v: number) => { w = v; widthWrites++; }, configurable: true });
    Object.defineProperty(h.radar.canvas, 'height', { get: () => w, set: () => { /* square */ }, configurable: true });
    const f = frame({ dots: [dot({ guid: 11, dx: 30, dz: -20 })] });
    h.radar.draw(f);
    expect(w).toBe(180);
    h.radar.canvas.dispatchEvent(mouse('mouseup', 90 + 36, 90 - 24));
    expect(h.selected).toEqual([11]);
    h.radar.draw(f);
    expect(widthWrites).toBe(1); // same size and dpr: no reallocation
    setDpr(2);
    h.radar.draw(f);
    expect(w).toBe(360);
    expect(widthWrites).toBe(2);
    h.radar.canvas.dispatchEvent(mouse('mouseup', 90 + 36, 90 - 24));
    expect(h.selected).toEqual([11, 11]);
  });

  it('a dot at the centre is drawn at the sprite offset (centre - 3 retail px, each RADAR_BLIP_SCALE x dpr device px)', () => {
    const h = build();
    h.radar.draw(frame({ dots: [dot({ guid: 1, dx: 0, dz: 0 })] }));
    const d = h.ctx.of('drawImage')[0]!;
    expect([d[2], d[3]]).toEqual([90 - 3 * 2, 90 - 3 * 2]); // dpr 1: scale round(1.5) = 2
    setDpr(2);
    h.ctx.ops.length = 0;
    h.radar.draw(frame({ dots: [dot({ guid: 1, dx: 0, dz: 0 })] }));
    const d2 = h.ctx.of('drawImage')[0]!;
    expect([d2[2], d2[3]]).toEqual([180 - 9, 180 - 9]); // dpr 2: scale 3, offset 3 * 3
  });

  it('dots more than 5 m above or below use a different (dimmed) sprite', () => {
    const h = build();
    h.radar.draw(frame({ dots: [dot({ guid: 1, dx: 10, dz: 0, dy: 0 }), dot({ guid: 2, dx: -10, dz: 0, dy: 9 })] }));
    const [a, b] = h.ctx.of('drawImage');
    expect(a![1]).not.toBe(b![1]);
  });

  it('a getBoundingClientRect at half scale (HUD downscaled) still hits the right guid', () => {
    const h = build();
    h.radar.canvas.getBoundingClientRect = () => ({ left: 100, top: 50, width: 90, height: 90, right: 190, bottom: 140, x: 100, y: 50, toJSON: () => ({}) }) as DOMRect;
    h.radar.draw(frame({ dots: [dot({ guid: 21, dx: 30, dz: -20 }), dot({ guid: 22, dx: -30, dz: 20 })] }));
    // css (126, 66) -> client (100 + 63, 50 + 33)
    h.radar.canvas.dispatchEvent(mouse('mouseup', 163, 83));
    expect(h.selected).toEqual([21]);
  });

  it('the window size is untouched by the dpr: CSS size stays 180', () => {
    const h = build();
    setDpr(2);
    h.radar.draw(frame());
    expect(h.radar.canvas.style.width).toBe('180px');
    expect(h.radar.root.style.width).toBe('180px');
  });
});

describe('SquareRadar draw: no per-frame allocation, ordering, content', () => {
  it('two consecutive draws of the same frame build no new sprites or canvases', () => {
    const h = build();
    const dots = [
      dot({ guid: 1, dx: 5, dz: 5, color: '#ff0000' }),
      dot({ guid: 2, dx: -5, dz: 9, color: '#00ff00', shape: RadarBlipShape.ThreatAllegiance, dy: 9 }),
      dot({ guid: 3, dx: 20, dz: -9, color: '#0000ff' }),
    ];
    const f = frame({ dots, selectedGuid: 2, coordsText: '33.6N,56.8E' });
    h.radar.draw(f);
    const afterFirst = h.made.length;
    expect(afterFirst).toBeGreaterThan(0);
    h.radar.draw(f);
    h.radar.draw(f);
    expect(h.made.length).toBe(afterFirst);
  });

  it('the hit list is reused: draws do not grow or replace the records', () => {
    const h = build();
    const f = frame({ dots: [dot({ guid: 1, dx: 5, dz: 5 }), dot({ guid: 2, dx: 6, dz: 6 })] });
    h.radar.draw(f);
    const hits = (h.radar as unknown as { hits: unknown[] }).hits;
    const first = hits[0];
    h.radar.draw(f);
    expect((h.radar as unknown as { hits: unknown[] }).hits).toBe(hits);
    expect(hits[0]).toBe(first);
    h.radar.draw(frame());
    expect(hits.length).toBe(0);
  });

  it('dots are fixed screen size at every zoom: the same sprite, drawn without a size argument', () => {
    const h = build();
    const f = frame({ dots: [dot({ guid: 1, dx: 10, dz: 0 })] });
    h.radar.draw(f);
    const dotCalls = (ctx: RecCtx) => ctx.of('drawImage').filter(o => (o[1] as StubCanvas).width === 14); // 7 retail px x scale 2 (dpr 1 x 1.5, rounded); dots draw before the letters
    const first = dotCalls(h.ctx)[0]!;
    expect(first.length).toBe(4); // op name, image, x, y: no size argument
    h.ctx.ops.length = 0;
    for (let i = 0; i < 6; i++) h.radar.canvas.dispatchEvent(new WheelEvent('wheel', { deltaY: -100, cancelable: true, bubbles: true }));
    h.radar.draw(f);
    const second = dotCalls(h.ctx)[0]!;
    expect(second[1]).toBe(first[1]);
    expect(second.length).toBe(4);
  });

  it('draw order: clear, dungeon, FOV lines, ring, dots, selected box, player marker, compass letters', () => {
    const h = build();
    const layer = { draw: (_ctx: unknown, v: unknown) => { h.ctx.ops.push(['DUNGEON', v]); return 0; } };
    const f = frame({
      dots: [dot({ guid: 5, dx: 4, dz: 4 })], selectedGuid: 5, ringMeters: 40,
      dungeon: { layer: layer as never, px: 12, py: 34, pz: 56 },
    });
    h.radar.draw(f);
    const names = h.ctx.ops.map(o => o[0] as string);
    const idx = (n: string, from = 0) => names.indexOf(n, from);
    const iClear = idx('clearRect');
    const iDungeon = idx('DUNGEON');
    const iFov = idx('lineTo');
    const iRing = idx('arc');
    const iDots = idx('drawImage');
    const iMarker = idx('fillRect');
    expect(iClear).toBeGreaterThanOrEqual(0);
    expect(iClear).toBeLessThan(iDungeon);
    expect(iDungeon).toBeLessThan(iFov);
    expect(iFov).toBeLessThan(iRing);
    expect(iRing).toBeLessThan(iDots);
    // blip then selected box (two sprite draws at the same spot), then the marker, then four letters
    const draws = h.ctx.of('drawImage');
    expect(draws.length).toBe(2 + 4);
    expect((draws[0]![1] as StubCanvas).width).toBe(14);
    expect((draws[1]![1] as StubCanvas).width).toBe(14);
    expect(draws[0]![2]).toBe(draws[1]![2]);
    expect(draws[0]![3]).toBe(draws[1]![3]);
    expect(iDots).toBeLessThan(iMarker);
    expect(iMarker).toBeLessThan(names.lastIndexOf('drawImage'));
    for (const d of draws.slice(2)) expect((d[1] as StubCanvas).width).toBe(14);
  });

  it('the dungeon layer gets the player position, heading, px per metre, half and dpr', () => {
    setDpr(2);
    const h = build();
    const calls: unknown[] = [];
    const layer = { draw: (_c: unknown, v: unknown) => { calls.push(v); return 0; } };
    h.radar.draw(frame({ headingRad: 1.25, dungeon: { layer: layer as never, px: 12, py: 34, pz: 56 } }));
    expect(calls).toEqual([{ px: 12, py: 34, pz: 56, headingRad: 1.25, ppm: 90 / 75, half: 90, dpr: 2 }]);
  });

  it('ring: 52 m at zoom 75, size 180 strokes an arc of 52 * 90 / 75 CSS px (dashed), none when off the corners', () => {
    const h = build();
    h.radar.draw(frame({ ringMeters: 52 }));
    const arcs = h.ctx.of('arc');
    expect(arcs.length).toBe(1);
    expect(arcs[0]![3]).toBeCloseTo(52 * 90 / 75, 9);
    expect(arcs[0]![1]).toBe(90);
    expect(arcs[0]![2]).toBe(90);
    expect(h.ctx.of('setLineDash')[0]![1]).not.toEqual([]);
    h.ctx.ops.length = 0;
    // zoomed in far enough that the ring lies beyond the corners
    for (let i = 0; i < 20; i++) h.radar.canvas.dispatchEvent(new WheelEvent('wheel', { deltaY: -100, cancelable: true, bubbles: true }));
    h.radar.draw(frame({ ringMeters: 75 }));
    expect(h.ctx.of('arc').length).toBe(0);
  });

  it('ring radius follows the dpr in device pixels', () => {
    setDpr(2);
    const h = build();
    h.radar.draw(frame({ ringMeters: 52 }));
    expect(h.ctx.of('arc')[0]![3]).toBeCloseTo(52 * 90 / 75 * 2, 9);
  });

  it('compass letters sit where compassEdgePoint puts them for any heading', () => {
    const h = build();
    for (const heading of [0, 1, 2.5, 4, 6]) {
      h.ctx.ops.length = 0;
      h.radar.draw(frame({ headingRad: heading }));
      const letters = h.ctx.of('drawImage');
      expect(letters.length).toBe(4);
      const dirs: [number, number][] = [[0, -1], [1, 0], [0, 1], [-1, 0]]; // N E S W as (east, south)
      dirs.forEach(([e, s], i) => {
        const p = compassEdgePoint(e, s, heading, 90, RADAR_FRAME_WIDTH + 7); // inset: inside the frame, half a letter
        expect(letters[i]![2]).toBe(Math.round(p.x - 7));
        expect(letters[i]![3]).toBe(Math.round(p.y - 7));
      });
    }
  });

  it('north is at the top edge at heading 0 and the player marker is the nine-pixel plus at the centre', () => {
    const h = build();
    h.radar.draw(frame());
    const north = h.ctx.of('drawImage')[0]!;
    expect(north[2]).toBe(83);
    expect(north[3]).toBe(RADAR_FRAME_WIDTH); // just inside the frame
    const bars = h.ctx.of('fillRect');
    expect(bars).toEqual([['fillRect', 86, 90, 10, 2], ['fillRect', 90, 86, 2, 10]]); // the plus at scale 2
  });
});

describe('SquareRadar coordinate strip', () => {
  it('shows only with text, repaints only when the text or width changes, and hides on null', () => {
    const painted: string[] = [];
    const h = build({ renderCoords: (_c, t) => { painted.push(t); } });
    h.radar.draw(frame({ coordsText: null }));
    expect(h.radar.stripCanvas.style.display).toBe('none');
    expect(h.radar.root.style.height).toBe('180px');
    h.radar.draw(frame({ coordsText: '33.6N,56.8E' }));
    h.radar.draw(frame({ coordsText: '33.6N,56.8E' }));
    expect(painted).toEqual(['33.6N,56.8E']);
    expect(h.radar.stripCanvas.style.display).toBe('');
    expect(h.radar.root.style.height).toBe('180px'); // the strip overlays the square: no extra window height
    expect(h.radar.stripCanvas.style.top).toBe(`${180 - RADAR_STRIP_TOP_FROM_BOTTOM}px`);
    h.radar.draw(frame({ coordsText: '33.7N,56.8E' }));
    expect(painted.length).toBe(2);
    drag(h.radar.grip, [500, 300], [440, 300]);
    h.radar.draw(frame({ coordsText: '33.7N,56.8E' }));
    expect(painted.length).toBe(3); // the strip is full width: a resize repaints it
    expect(h.radar.stripCanvas.width).toBe(240);
    h.radar.draw(frame({ coordsText: null }));
    expect(h.radar.stripCanvas.style.display).toBe('none');
  });
});

describe('SquareRadar resize keeps the map scale', () => {
  const hitsOf = (r: SquareRadar) => (r as unknown as { hits: { x: number; y: number; guid: number }[] }).hits;

  it('at one zoom a blip at a fixed world offset lands the same pixel distance from the centre at size 180 and 360, and the view radius doubles', () => {
    const small = build({ geo: { x: 100, y: 0, w: 180 } });
    const big = build({ geo: { x: 100, y: 0, w: 360 } });
    const f = frame({ dots: [dot({ guid: 1, dx: 30, dz: -20 })] });
    small.radar.draw(f);
    big.radar.draw(f);
    expect(small.radar.viewRadius).toBe(75);
    expect(big.radar.viewRadius).toBe(150);
    const a = hitsOf(small.radar)[0]!;
    const b = hitsOf(big.radar)[0]!;
    expect(a.x - 90).toBeCloseTo(36, 9); // 30 m x (90 px / 75 m)
    expect(b.x - 180).toBeCloseTo(a.x - 90, 9);
    expect(b.y - 180).toBeCloseTo(a.y - 90, 9);
  });

  it('a grip drag that grows the window changes the range shown, not the scale, and the wheel still sets the zoom at the default size', () => {
    const h = build({ geo: { x: 1000, y: 0, w: 180 } });
    h.radar.draw(frame({ dots: [dot({ guid: 1, dx: 30, dz: 0 })] }));
    const before = hitsOf(h.radar)[0]!.x - 90;
    drag(h.radar.grip, [500, 300], [440, 300]); // 180 -> 240
    expect(h.radar.side).toBe(240);
    expect(h.radar.viewRadius).toBeCloseTo(100, 9);
    h.radar.draw(frame({ dots: [dot({ guid: 1, dx: 30, dz: 0 })] }));
    expect(hitsOf(h.radar)[0]!.x - 120).toBeCloseTo(before, 9);
    expect(parseFloat(h.storage.getItem(RADAR_ZOOM_STORAGE_KEY) ?? '75')).toBe(75); // the persisted zoom is untouched
  });
});

describe('SquareRadar hover', () => {
  const arcsAt = (h: Harness, x: number) => h.ctx.of('arc').filter(o => o[1] === x);
  const texts = (h: Harness) => h.ctx.of('fillText').map(o => o[1]);

  it('a pointer over a named dot sets hoveredGuid, fires onHover once with the name, and the draw strokes a ring and writes the name', () => {
    const h = build();
    const f = frame({ dots: [dot({ guid: 4, dx: 30, dz: 0 })] }); // at (126, 90)
    h.radar.draw(f);
    expect(h.radar.hoveredGuid).toBe(0);
    h.radar.canvas.dispatchEvent(mouse('mousemove', 126, 90));
    h.radar.canvas.dispatchEvent(mouse('mousemove', 127, 90));
    expect(h.radar.hoveredGuid).toBe(4);
    expect(h.hovered).toEqual(['obj4']);
    h.ctx.ops.length = 0;
    h.radar.draw(f);
    expect(h.hovered).toEqual(['obj4']); // the draw's re-pick reports no change
    expect(arcsAt(h, 127).length).toBe(2); // the dark outline and the white ring
    expect(texts(h)).toContain('obj4');
  });

  it('a dot moving away under a still pointer clears the hover on the next draw (onHover null) and the ring goes', () => {
    const h = build();
    h.radar.draw(frame({ dots: [dot({ guid: 4, dx: 30, dz: 0 })] }));
    h.radar.canvas.dispatchEvent(mouse('mousemove', 126, 90));
    expect(h.radar.hoveredGuid).toBe(4);
    h.ctx.ops.length = 0;
    h.radar.draw(frame({ dots: [dot({ guid: 4, dx: -60, dz: 0 })] })); // now at (18, 90)
    expect(h.radar.hoveredGuid).toBe(0);
    expect(h.hovered).toEqual(['obj4', null]);
    expect(arcsAt(h, 127).length).toBe(0);
    expect(arcsAt(h, 19).length).toBe(0);
    expect(texts(h)).not.toContain('obj4');
  });

  it('a dot arriving under a still pointer is picked up by the draw alone', () => {
    const h = build();
    h.radar.draw(frame());
    h.radar.canvas.dispatchEvent(mouse('mousemove', 126, 90));
    expect(h.radar.hoveredGuid).toBe(0);
    h.radar.draw(frame({ dots: [dot({ guid: 8, dx: 30, dz: 0 })] }));
    expect(h.radar.hoveredGuid).toBe(8);
    expect(h.hovered).toEqual(['obj8']);
  });

  it('an unnamed dot is never hovered', () => {
    const h = build();
    const f = frame({ dots: [dot({ guid: 6, dx: 30, dz: 0, name: '' })] });
    h.radar.draw(f);
    h.radar.canvas.dispatchEvent(mouse('mousemove', 126, 90));
    h.radar.draw(f);
    expect(h.radar.hoveredGuid).toBe(0);
    expect(h.hovered).toEqual([]);
    expect(h.ctx.of('fillText').length).toBe(0);
    expect(arcsAt(h, 127).length).toBe(0);
  });

  it('hover draw: the ring centre is the sprite centre (its drawImage x/y + 7 * scale / 2), at dpr 1 and 2', () => {
    for (const [dpr, scale] of [[1, 2], [2, 3]] as const) {
      setDpr(dpr);
      const h = build();
      const f = frame({ dots: [dot({ guid: 4, dx: 30, dz: -20 })] });
      h.radar.draw(f);
      h.radar.canvas.dispatchEvent(mouse('mousemove', 126, 66));
      h.ctx.ops.length = 0;
      h.radar.draw(f);
      const sprite = h.ctx.of('drawImage')[0]!;
      const arcs = h.ctx.of('arc').slice(-2); // the range ring is drawn first; the hover's outline and ring come last
      expect(h.ctx.of('arc').length).toBe(3);
      for (const a of arcs) {
        expect(a[1]).toBe((sprite[2] as number) + 7 * scale / 2);
        expect(a[2]).toBe((sprite[3] as number) + 7 * scale / 2);
      }
    }
  });

  it('hover draw is wrapped in one save/restore pair that surrounds the ring and the label', () => {
    const h = build();
    const f = frame({ dots: [dot({ guid: 4, dx: 30, dz: 0 })] });
    h.radar.draw(f);
    h.ctx.ops.length = 0;
    h.radar.draw(f);
    expect(h.ctx.of('save').length).toBe(0); // no hover yet: nothing saved
    h.radar.canvas.dispatchEvent(mouse('mousemove', 126, 90));
    h.ctx.ops.length = 0;
    h.radar.draw(f);
    const names = h.ctx.ops.map(o => o[0] as string);
    expect(names.filter(n => n === 'save').length).toBe(1);
    expect(names.filter(n => n === 'restore').length).toBe(1);
    const iSave = names.indexOf('save');
    const iRestore = names.indexOf('restore');
    expect(names.indexOf('arc', iSave)).toBeGreaterThan(iSave); // the hover's arcs come after the save
    expect(names.indexOf('arc')).toBeLessThan(iSave); // the range ring is outside it
    expect(iSave).toBeLessThan(names.indexOf('strokeText'));
    expect(iRestore).toBeGreaterThan(names.lastIndexOf('arc'));
    expect(iRestore).toBeGreaterThan(names.indexOf('fillText'));
    expect(iRestore).toBe(names.length - 1); // hover is the last thing drawn
  });

  it('three hovered frames on one dot measure the label once and build one font', () => {
    const h = build();
    const f = frame({ dots: [dot({ guid: 4, dx: 30, dz: 0 })] });
    h.radar.draw(f);
    h.radar.canvas.dispatchEvent(mouse('mousemove', 126, 90));
    h.radar.draw(f);
    h.radar.draw(f);
    h.radar.draw(f);
    expect(h.ctx.of('fillText').length).toBe(3);
    expect(h.ctx.measureCalls).toBe(1);
    expect(new Set(h.ctx.fontWrites).size).toBe(1);
  });

  it('a hovered dot near the right edge puts its label to the dot\'s left, right-aligned, inside the square', () => {
    const h = build();
    const f = frame({ dots: [dot({ guid: 4, dx: 58, dz: 0 })] }); // x about 159.6 of 180
    h.radar.draw(f);
    h.radar.canvas.dispatchEvent(mouse('mousemove', 160, 90));
    h.ctx.ops.length = 0;
    h.radar.draw(f);
    const t = h.ctx.of('fillText')[0]!;
    expect(t[1]).toBe('obj4');
    expect(h.ctx.fillTextAligns[h.ctx.fillTextAligns.length - 1]).toBe('right');
    const arc = h.ctx.of('arc').slice(-1)[0]!; // the hover ring (the range ring is first)
    expect(t[2] as number).toBeLessThan(arc[1] as number); // to the dot's left
    const w = 'obj4'.length * 6; // the stub measures 6 px a character
    expect((t[2] as number) - w).toBeGreaterThanOrEqual(RADAR_FRAME_WIDTH);
    expect(t[2] as number).toBeLessThanOrEqual(180 - RADAR_FRAME_WIDTH);
    // a dot near the left edge keeps the label on the right, left-aligned
    const l = build();
    const g = frame({ dots: [dot({ guid: 5, dx: -50, dz: 0 })] });
    l.radar.draw(g);
    l.radar.canvas.dispatchEvent(mouse('mousemove', 30, 90));
    l.ctx.ops.length = 0;
    l.radar.draw(g);
    expect(l.ctx.fillTextAligns[l.ctx.fillTextAligns.length - 1]).toBe('left');
  });

  it('leaving the canvas clears the hover', () => {
    const h = build();
    h.radar.draw(frame({ dots: [dot({ guid: 4, dx: 30, dz: 0 })] }));
    h.radar.canvas.dispatchEvent(mouse('mousemove', 126, 90));
    h.radar.canvas.dispatchEvent(mouse('mouseleave', 400, 400));
    expect(h.radar.hoveredGuid).toBe(0);
    expect(h.hovered).toEqual(['obj4', null]);
  });
});

describe('SquareRadar frame border', () => {
  const knobs = (h: Harness) => Array.from(h.radar.root.querySelectorAll<HTMLElement>('.radar-frame-knob'));
  const rows = (h: Harness) => (h.radar.border.style.boxShadow.match(/inset 0px 0px 0px \dpx|inset 0 0 0 \dpx/g) ?? []).length;

  it('unlocked: four visible corner knobs and the four-row inset shadow, inset 1 px', () => {
    const h = build();
    h.radar.setLocked(false);
    expect(knobs(h).length).toBe(4);
    for (const k of knobs(h)) expect(k.style.display).toBe('');
    expect(rows(h)).toBe(4);
    expect(h.radar.border.style.boxShadow).toContain('#907854');
    expect(h.radar.border.style.left).toBe('1px');
    expect(h.radar.border.style.bottom).toBe('1px');
  });

  it('locked: knobs hidden, the three-row shadow, inset 2 px; toggling back restores the unlocked frame', () => {
    const h = build();
    h.radar.setLocked(false);
    const unlockedShadow = h.radar.border.style.boxShadow;
    h.radar.setLocked(true);
    for (const k of knobs(h)) expect(k.style.display).toBe('none');
    expect(rows(h)).toBe(3);
    expect(h.radar.border.style.boxShadow).not.toBe(unlockedShadow);
    expect(h.radar.border.style.left).toBe('2px');
    expect(h.radar.border.style.top).toBe('2px');
    h.radar.setLocked(false);
    for (const k of knobs(h)) expect(k.style.display).toBe('');
    expect(rows(h)).toBe(4);
    expect(h.radar.border.style.boxShadow).toBe(unlockedShadow);
    expect(h.radar.border.style.left).toBe('1px');
  });

  it('a radar built locked starts with the locked frame', () => {
    const h = build({ locked: true }); // no setLocked call: the constructor reads isLocked
    expect(rows(h)).toBe(3);
    for (const k of knobs(h)) expect(k.style.display).toBe('none');
    expect(h.radar.border.style.left).toBe('2px');
  });
});

describe('SquareRadar strip overlay and grip corner', () => {
  it('the strip sits inside the square (top = size - RADAR_STRIP_TOP_FROM_BOTTOM) and the root height stays the size while it shows', () => {
    const h = build();
    h.radar.draw(frame({ coordsText: '33.6N,56.8E' }));
    expect(h.radar.stripCanvas.style.display).toBe('');
    expect(h.radar.root.style.height).toBe('180px');
    const top = parseInt(h.radar.stripCanvas.style.top, 10);
    expect(top).toBe(180 - RADAR_STRIP_TOP_FROM_BOTTOM);
    expect(top + RADAR_STRIP_HEIGHT).toBeLessThanOrEqual(180 - RADAR_FRAME_WIDTH); // above the frame's bottom edge
    expect(h.radar.stripCanvas.style.pointerEvents).toBe('none');
    drag(h.radar.grip, [500, 300], [440, 300]); // 240
    h.radar.draw(frame({ coordsText: '33.6N,56.8E' }));
    expect(h.radar.root.style.height).toBe('240px');
    expect(h.radar.stripCanvas.style.top).toBe(`${240 - RADAR_STRIP_TOP_FROM_BOTTOM}px`);
  });

  it('the resize grip sits in the real bottom-left corner', () => {
    const h = build();
    expect(h.radar.grip.style.bottom).toBe('0px');
    expect(h.radar.grip.style.left).toBe('0px');
    expect(h.radar.grip.style.top).toBe('');
    drag(h.radar.grip, [500, 300], [440, 300]);
    expect(h.radar.grip.style.bottom).toBe('0px');
    expect(h.radar.grip.style.top).toBe('');
  });
});

describe('SquareRadar pin sonar ping', () => {
  afterEach(() => { vi.restoreAllMocks(); vi.unstubAllGlobals(); resetPinPingMotionQuery(); });
  const pin = () => dot({ guid: 0, dx: 20, dz: 0, color: '#33ccff', shape: RadarBlipShape.Pin });
  const pings = (h: Harness) => h.ctx.of('arc').filter((o) => (o[3] as number) > 0 && h.ctx.of('arc').length > 0);

  it('a pin dot gets a ring in its colour (1.5 px) starting at the marker half-width and growing to 2.4x, fading from 0.9', () => {
    resetPinPingMotionQuery();
    const h = build();
    // Phase 0 and phase ~1 of the 2 s cycle; radii are retail px times the sprite scale (pin sprite = 11 retail px wide).
    const now = vi.spyOn(performance, 'now');
    now.mockReturnValue(0);
    h.radar.draw(frame({ ringMeters: 0, dots: [pin()] }));
    const sc = (h.ctx.of('drawImage')[0]![1] as { width: number }).width / 11;
    const a0 = h.ctx.of('arc')[0]!;
    const s0 = h.ctx.of('stroke').filter((o) => o[2] === '#33ccff')[0]!;
    expect(a0[3]).toBeCloseTo(PIN_PING.startRadiusRetailPx * sc, 6);
    expect(s0[1]).toBeCloseTo(0.9, 6);
    expect(s0[2]).toBe('#33ccff');
    expect(s0[3]).toBeCloseTo(1.5, 6); // 1.5 CSS px (the harness dpr is 1; the sprite scale is 2 per dpr)
    h.ctx.ops.length = 0;
    now.mockReturnValue(1999.9);
    h.radar.draw(frame({ ringMeters: 0, dots: [pin()] }));
    expect(h.ctx.of('arc')[0]![3]).toBeCloseTo(PIN_PING.startRadiusRetailPx * sc * 2.4, 1);
    expect(h.ctx.of('stroke').filter((o) => o[2] === '#33ccff')[0]![1] as number).toBeLessThan(0.01);
    expect(pings(h).length).toBe(1);
  });

  it('a non-pin dot gets no ping ring', () => {
    const h = build();
    h.radar.draw(frame({ ringMeters: 0, dots: [dot({ guid: 3, dx: 20, dz: 0 })] }));
    expect(h.ctx.of('arc').length).toBe(0);
  });

  it('prefers-reduced-motion: no ring, the pin sprite is still drawn', () => {
    vi.stubGlobal('matchMedia', (q: string) => ({ matches: q.includes('reduce'), media: q }));
    resetPinPingMotionQuery();
    const h = build();
    h.radar.draw(frame({ ringMeters: 0, dots: [pin()] }));
    expect(h.ctx.of('arc').length).toBe(0);
    expect(h.ctx.of('drawImage').length).toBeGreaterThan(0);
  });

  it('the pin sprite is the 11-retail-px one, larger than the 7 px sprite of an NPC dot', () => {
    const h = build();
    h.radar.draw(frame({ ringMeters: 0, dots: [pin(), dot({ guid: 3, dx: -20, dz: 0 })] }));
    const imgs = h.ctx.of('drawImage').map((o) => o[1] as { width: number });
    const [a, b] = [imgs[0]!.width, imgs[1]!.width];
    expect(Math.max(a, b) * 7).toBe(Math.min(a, b) * 11);
  });

  // size 180, dpr 1, scale 2 (see the frame cull test): an NPC's clearance is 5 + 3*2 = 11 px, a pin's is 5 + 5*2 = 15 px.
  const ppm = 90 / 75;
  const atPx = (px: number) => (px - 90) / ppm;
  const drawnCount = (d: RadarDot): number => {
    const h = build();
    h.radar.draw(frame({ ringMeters: 0, dots: [d] }));
    return (h.radar as unknown as { hits: unknown[] }).hits.length;
  };

  it('a pin uses its own, larger frame clearance: culled at x = 13 where an NPC dot is still drawn; drawn from x = 15', () => {
    expect(drawnCount(dot({ guid: 2, dx: atPx(13), dz: 0 }))).toBe(1);
    expect(drawnCount({ ...pin(), guid: 2, dx: atPx(13) })).toBe(0);
    expect(drawnCount({ ...pin(), guid: 2, dx: atPx(15.5) })).toBe(1);
  });

  it('the pin sprite is drawn centred on the hit point (round(x*dpr) - 5 retail px) and the ping ring is centred on the sprite centre pixel', () => {
    const h = build();
    h.radar.draw(frame({ ringMeters: 0, dots: [{ ...pin(), guid: 2, dx: 20 }] })); // x = 90 + 24 = 114, y = 90
    const img = h.ctx.of('drawImage').find((o) => (o[1] as { width: number }).width === 22)!;
    expect(img[2]).toBe(114 - 10);
    expect(img[3]).toBe(90 - 10);
    const arc = h.ctx.of('arc')[0]!;
    expect(arc[1]).toBe(114 + 1);
    expect(arc[2]).toBe(90 + 1);
  });

  it('hovering a pin draws the ring around the whole pin (radius above its half-width) and the pick reach covers it', () => {
    const h = build();
    const f = frame({ ringMeters: 0, dots: [{ ...pin(), guid: 2, dx: 20 }] });
    h.radar.draw(f);
    h.radar.canvas.dispatchEvent(mouse('mousemove', 114 + 12, 90)); // 12 px away: past the old 9 px reach, inside the pin's 13
    expect(h.radar.hoveredGuid).toBe(2);
    h.ctx.ops.length = 0;
    h.radar.draw(f);
    const radii = h.ctx.of('arc').map((o) => o[3] as number);
    expect(radii).toContain(5.5 * 2 + 2); // the hover ring: sprite half-width 11 device px plus 2
    expect(Math.min(...radii.filter((r) => r > 12))).toBeGreaterThan(5.5 * 2);
    h.radar.canvas.dispatchEvent(mouse('mousemove', 114 + 14, 90));
    h.radar.draw(f);
    expect(h.radar.hoveredGuid).toBe(0);
  });
});
