/**
 * CombatOverlay: the pooled screen-space DOM layer for floating combat numbers and debuff icon rows.
 * happy-dom does no hit-testing, so the pointer-events pin checks the style values, not a click.
 */
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { testCamera } from './_harness/worldCameraMatrices.js';
import { loadDomWindow } from './_harness/dom.js';
import { mathObjectsMadeBy } from './_harness/allocCounter.js';
import {
  CombatOverlay, Z_RENORMALISE_AT, blinkOn, numberMotion, type CombatOverlayHost,
} from '../packages/renderer/src/dreamweave/combat/CombatOverlay.js';
import { DebuffStore } from '../packages/renderer/src/dreamweave/combat/debuffStore.js';
import type { DebuffUpdate } from '../packages/renderer/src/dreamweave/combat/debuffWire.js';
import { bindCombatPointer } from '../packages/renderer/src/dreamweave/combat/combatPointer.js';
import type { CombatTextEvent, Vec3Like } from '../packages/renderer/src/dreamweave/combat/types.js';

// eslint-disable-next-line @typescript-eslint/no-explicit-any
let win: any;
beforeAll(async () => { win = await loadDomWindow({ innerWidth: 1000, innerHeight: 800 }); });

const SELF = 100;

interface FakeHost extends CombatOverlayHost {
  pos: Map<number, Vec3Like>;
  /** Origins for the 35 m gate; an object with none here has its origin at its anchor. */
  origin: Map<number, Vec3Like>;
  selfAt: Vec3Like | null;
  selected: number;
  firstPerson: boolean;
  urls: Map<number, string | null>;
  calls: { anchorOf: number; selfPos: number; camera: number; iconUrl: number };
}

function makeHost(): FakeHost {
  const cam = testCamera({ fovDeg: 60, aspect: 1.25 });
  const h: FakeHost = {
    document: win.document as Document,
    pos: new Map(),
    origin: new Map(),
    selfAt: { x: 0, y: 0, z: 0 },
    selected: 0,
    firstPerson: false,
    urls: new Map(),
    calls: { anchorOf: 0, selfPos: 0, camera: 0, iconUrl: 0 },
    camera() { h.calls.camera++; return cam; },
    viewport() { return VIEWPORT; },
    selfGuid() { return SELF; },
    selectedGuid() { return h.selected; },
    isFirstPerson() { return h.firstPerson; },
    selfPos(out) {
      h.calls.selfPos++;
      if (!h.selfAt) return false;
      out.x = h.selfAt.x; out.y = h.selfAt.y; out.z = h.selfAt.z;
      return true;
    },
    anchorOf(guid, out) {
      h.calls.anchorOf++;
      const p = h.pos.get(guid);
      if (!p) return false;
      out.x = p.x; out.y = p.y; out.z = p.z;
      return true;
    },
    originOf(guid, out) {
      const p = h.origin.get(guid) ?? h.pos.get(guid);
      if (!p) return false;
      out.x = p.x; out.y = p.y; out.z = p.z;
      return true;
    },
    iconUrl(spellId) {
      h.calls.iconUrl++;
      return h.urls.has(spellId) ? h.urls.get(spellId)! : `icon-${spellId}.png`;
    },
  };
  return h;
}

let VIEWPORT = { left: 0, top: 0, width: 1000, height: 800 };
const VIEWPORT_DEFAULT = VIEWPORT;
/** Straight ahead of the camera: projects to the viewport centre, (500, 400). */
const AHEAD = (dist = 10): Vec3Like => ({ x: 0, y: 0, z: -dist });
const BEHIND: Vec3Like = { x: 0, y: 0, z: 10 };

const ev = (amount: number, over: Partial<CombatTextEvent> = {}): CombatTextEvent =>
  ({ over: 'named', name: 'Drudge', amount, kind: 'damage', crit: false, small: false, ...over });

function snapshot(guid: number, spells: Array<[number, number]>): DebuffUpdate {
  return { version: 1, kind: 'snapshot', entries: [{ guid, spells: spells.map(([spellId, remainingSeconds]) => ({ spellId, remainingSeconds })) }] };
}
const NO_EXPIRY = -1;

let host: FakeHost;
let overlay: CombatOverlay;
const ON = { debuffIcons: true, combatText: true, healthBars: false };

beforeEach(() => {
  VIEWPORT = VIEWPORT_DEFAULT;
  win.document.body.innerHTML = '';
  host = makeHost();
  host.pos.set(1, AHEAD());
  host.pos.set(SELF, AHEAD(5));
  overlay = new CombatOverlay(host);
  overlay.setToggles(ON);
});
afterEach(() => { overlay.dispose(); vi.restoreAllMocks(); });

const root = (): HTMLElement | null => win.document.getElementById('dw-combat-overlay');
const numbers = (): HTMLElement[] => Array.from(win.document.querySelectorAll('[data-dw-ct]')) as HTMLElement[];
const rowEls = (): HTMLElement[] => Array.from(win.document.querySelectorAll('[data-dw-row]')) as HTMLElement[];
const imgs = (row: HTMLElement): HTMLElement[] => Array.from(row.querySelectorAll('img')) as HTMLElement[];
const shownImgs = (row: HTMLElement): HTMLElement[] => imgs(row).filter((i) => i.style.display !== 'none');

/** transform: translate(Xpx, Ypx) scale(S) */
function xf(el: HTMLElement): { x: number; y: number; s: number } {
  const m = /translate\((-?[\d.]+)px,\s*(-?[\d.]+)px\)\s*scale\((-?[\d.]+)\)/.exec(el.style.transform);
  if (!m) throw new Error(`unexpected transform: "${el.style.transform}"`);
  return { x: Number(m[1]), y: Number(m[2]), s: Number(m[3]) };
}

describe('CombatOverlay', () => {
  it('constructor builds no DOM', () => {
    expect(root()).toBeNull();
    expect(overlay.stats).toEqual({ liveNumbers: 0, rows: 0, elementsCreated: 0, styleWrites: 0 });
  });

  it('number: text, colour, origin', () => {
    overlay.spawn(1, ev(42), 0);
    overlay.frame(0, null, false);
    const n = numbers();
    expect(n.length).toBe(1);
    expect(n[0].textContent).toBe('42');
    const col = n[0].style.color.toLowerCase();
    expect(col === '#ff6b57' || col === 'rgb(255, 107, 87)').toBe(true);
    expect(xf(n[0])).toMatchObject({ x: 500, y: 400, s: 1.8 }); // age 0 is the first frame of the stamp
    expect(root()!.style.position).toBe('fixed');
  });

  it('text and colour by kind', () => {
    VIEWPORT = { ...VIEWPORT_DEFAULT, height: 1080 }; // 1080p: the spec sizes exactly
    const colourOf = (el: HTMLElement): string => {
      const c = el.style.color.toLowerCase();
      return c.startsWith('rgb') ? '#' + (c.match(/\d+/g) ?? []).map((v) => Number(v).toString(16).padStart(2, '0')).join('') : c;
    };
    overlay.spawn(1, ev(7, { kind: 'heal' }), 0);
    overlay.spawn(1, ev(9, { crit: true }), 0);
    overlay.spawn(1, ev(0, { kind: 'evade', small: true }), 0);
    overlay.spawn(1, ev(0, { kind: 'resist', small: true }), 0);
    overlay.frame(0, null, false);
    const by = new Map(numbers().map((e) => [e.textContent, e]));
    expect(colourOf(by.get('+7')!)).toBe('#63e08c');
    expect(colourOf(by.get('9')!)).toBe('#ffd23f');
    expect(by.get('9')!.style.fontWeight).toBe('700');
    expect(by.get('9')!.style.fontSize).toBe('59px');
    expect(by.get('+7')!.style.fontSize).toBe('44px');
    expect(by.get('+7')!.style.fontFamily).toContain('Space Grotesk');
    expect(colourOf(by.get('Evade')!)).toBe('#eef0f2');
    // misses are small here: 22 px x 21/27, Inter 800, uppercase, 0.22em tracking, ruled by data-dw-miss
    expect(by.get('Evade')!.style.fontSize).toBe('17.11px');
    expect(by.get('Resist')!.style.fontSize).toBe('17.11px');
    for (const k of ['Evade', 'Resist']) {
      const st = by.get(k)!.style;
      expect([st.fontWeight, st.textTransform, st.letterSpacing]).toEqual(['800', 'uppercase', '0.22em']);
      expect(st.fontFamily).toContain('Inter');
      expect(by.get(k)!.hasAttribute('data-dw-miss')).toBe(true);
    }
    expect(by.get('+7')!.hasAttribute('data-dw-miss')).toBe(false);
    expect(by.get('Evade')!.style.textShadow).toBe('0 2px 0 rgba(0,0,0,.85), 0 0 3px rgba(0,0,0,.8), -1px 0 rgba(0,0,0,.6), 1px 0 rgba(0,0,0,.6)');
  });

  it('newest on top', () => {
    overlay.spawn(1, ev(1), 0);
    overlay.frame(0, null, false);
    const firstAtZero = numbers()[0].style.transform;
    overlay.spawn(1, ev(2), 100);
    overlay.spawn(1, ev(3), 200);
    overlay.frame(200, null, false);
    const byText = new Map(numbers().map((e) => [e.textContent, e]));
    const z = ['1', '2', '3'].map((t) => Number(byText.get(t)!.style.zIndex));
    expect(z[0]).toBeLessThan(z[1]);
    expect(z[1]).toBeLessThan(z[2]);
    // The newest number starts exactly where the first one started: nothing is pushed sideways.
    expect(byText.get('3')!.style.transform).toBe(firstAtZero);
    expect(xf(byText.get('1')!).y).toBeLessThan(xf(byText.get('3')!).y);
  });

  it('cap 8 per target', () => {
    for (let i = 1; i <= 10; i++) overlay.spawn(1, ev(i), 0);
    overlay.frame(0, null, false);
    expect(overlay.stats.liveNumbers).toBe(8);
    const texts = numbers().map((e) => Number(e.textContent)).sort((a, b) => a - b);
    expect(texts).toEqual([3, 4, 5, 6, 7, 8, 9, 10]);
  });

  it('global pool of 96 recycles the oldest number anywhere', () => {
    for (let g = 1000; g < 1013; g++) host.pos.set(g, AHEAD());
    // 12 targets x 8 numbers = 96, then one more spawn on a 13th target.
    for (let g = 1000; g < 1012; g++) for (let i = 0; i < 8; i++) overlay.spawn(g, ev(g * 10 + i), g * 10 + i);
    expect(overlay.stats.liveNumbers).toBe(96);
    const created = overlay.stats.elementsCreated;
    overlay.spawn(1012, ev(5), 99999);
    expect(overlay.stats.liveNumbers).toBe(96);
    expect(overlay.stats.elementsCreated).toBe(created);
    overlay.frame(99999, null, false);
    const texts = new Set(numbers().map((e) => e.textContent));
    expect(texts.has('10000')).toBe(false); // the oldest of all (target 1000, first spawn)
    expect(texts.has('5')).toBe(true);
  });

  it('numberMotion golden samples (normal)', () => {
    const o = { risePx: 0, opacity: 0, scale: 0, dxPx: 0, alive: false };
    const at = (age: number): typeof o => { numberMotion(age, false, o); return { ...o }; };
    expect(at(0)).toEqual({ risePx: 0, opacity: 0, scale: 1.8, dxPx: 0, alive: true });
    expect(at(30)).toMatchObject({ risePx: 0, scale: 1.4, alive: true });
    expect(at(30).opacity).toBeCloseTo(0.5, 12);
    expect(at(60)).toEqual({ risePx: 0, opacity: 1, scale: 1, dxPx: 0, alive: true });
    expect(at(96).risePx).toBeCloseTo(130 * 36 / 1140, 12);
    expect(at(600)).toMatchObject({ opacity: 1, scale: 1, alive: true });
    expect(at(600).risePx).toBeCloseTo(130 * 540 / 1140, 12);
    expect(at(864)).toMatchObject({ opacity: 1 });
    expect(at(864).risePx).toBeCloseTo(130 * 804 / 1140, 12);
    expect(at(1032).opacity).toBeCloseTo(0.5, 12);
    expect(at(1199).alive).toBe(true);
    expect(at(1199).risePx).toBeLessThan(130);
    expect(at(1200)).toMatchObject({ risePx: 130, opacity: 0, scale: 1, alive: false });
  });

  it('numberMotion golden samples (crit)', () => {
    const o = { risePx: 0, opacity: 0, scale: 0, dxPx: 0, alive: false };
    const at = (age: number): typeof o => { numberMotion(age, true, o); return { ...o }; };
    expect(at(0)).toEqual({ risePx: 0, opacity: 0, scale: 2.6, dxPx: 0, alive: true });
    expect(at(30).scale).toBeCloseTo((2.6 + 0.95) / 2, 12);
    expect(at(60)).toEqual({ risePx: 0, opacity: 1, scale: 0.95, dxPx: 0, alive: true });
    expect(at(96)).toMatchObject({ scale: 1.05, dxPx: -3 });
    expect(at(132)).toMatchObject({ scale: 1, dxPx: 3 });
    expect(at(150).dxPx).toBeCloseTo(3 / 2, 12);
    expect(at(168).dxPx).toBe(0);
    expect(at(600)).toMatchObject({ opacity: 1, scale: 1, dxPx: 0 });
    expect(at(600).risePx).toBeCloseTo(130 * 540 / 1140, 12);
    expect(at(864).opacity).toBe(1);
    expect(at(1200)).toMatchObject({ risePx: 130, opacity: 0, alive: false });
  });

  it('the rise is linear: equal deltas over equal intervals after 60 ms, none before', () => {
    const o = { risePx: 0, opacity: 0, scale: 0, dxPx: 0, alive: false };
    const rise = (age: number): number => { numberMotion(age, false, o); return o.risePx; };
    expect(rise(0)).toBe(0);
    expect(rise(60)).toBe(0);
    const step = 57; // 60 + 20 * 57 = 1200
    const first = rise(60 + step) - rise(60);
    for (let k = 1; k < 20; k++) expect(rise(60 + (k + 1) * step) - rise(60 + k * step)).toBeCloseTo(first, 9);
    expect(rise(1200)).toBeCloseTo(130, 9);
  });

  it('expiry returns elements to the pool', () => {
    overlay.spawn(1, ev(1), 0);
    overlay.spawn(1, ev(2), 0);
    overlay.frame(0, null, false);
    const created = overlay.stats.elementsCreated;
    overlay.frame(1201, null, false);
    expect(overlay.stats.liveNumbers).toBe(0);
    expect(numbers().every((e) => e.style.display === 'none')).toBe(true);
    overlay.spawn(1, ev(3), 1300);
    overlay.spawn(1, ev(4), 1300);
    overlay.frame(1300, null, false);
    expect(overlay.stats.elementsCreated).toBe(created);
    expect(numbers().length).toBe(2);
    expect(overlay.stats.liveNumbers).toBe(2);
  });

  it('hidden or behind-camera anchors hide, still age', () => {
    overlay.spawn(1, ev(5), 0);
    overlay.frame(0, null, false);
    overlay.frame(300, null, true);
    expect(root()!.style.display).toBe('none');
    expect(overlay.stats.liveNumbers).toBe(1);
    overlay.frame(500, null, false);
    expect(root()!.style.display).not.toBe('none');
    const n = numbers()[0];
    expect(n.style.display).not.toBe('none');
    expect(Number(n.style.opacity)).toBe(1); // aged 500 ms while hidden part of the time: still inside the 864 ms hold
    overlay.frame(1032, null, false);
    expect(Number(n.style.opacity)).toBeCloseTo(0.5, 2);
    host.pos.set(1, BEHIND);
    overlay.frame(1100, null, false);
    expect(n.style.display).toBe('none');
    expect(overlay.stats.liveNumbers).toBe(1);
    overlay.frame(1201, null, false);
    expect(overlay.stats.liveNumbers).toBe(0);
  });

  it('first person: self numbers at (500,320)', () => {
    host.firstPerson = true;
    overlay.spawn(SELF, ev(12, { over: 'self', name: null }), 0);
    overlay.frame(0, null, false);
    expect(xf(numbers()[0])).toMatchObject({ x: 500, y: 320 });
    host.firstPerson = false; // third person: the head anchor, not the fixed point
    overlay.spawn(SELF, ev(13, { over: 'self', name: null }), 0);
    overlay.frame(0, null, false);
    const n13 = numbers().find((e) => e.textContent === '13')!;
    expect(xf(n13)).toMatchObject({ x: 500, y: 400 });
  });

  it('debuff row: 6 newest + chip, 22 px pitch, newest rightmost', () => {
    const store = new DebuffStore();
    const spells: Array<[number, number]> = [];
    for (let s = 1; s <= 8; s++) spells.push([s, NO_EXPIRY]);
    store.apply(snapshot(1, spells), 0);
    overlay.frame(0, store, false);
    const rows = rowEls();
    expect(rows.length).toBe(1);
    expect(overlay.stats.rows).toBe(1);
    const row = rows[0];
    const shown = shownImgs(row);
    expect(shown.length).toBe(6);
    expect(shown.map((i) => i.getAttribute('data-spell'))).toEqual(['3', '4', '5', '6', '7', '8']);
    shown.forEach((img, i) => expect(img.style.left).toBe(`${i * 22}px`));
    expect(img0Src(shown[5])).toBe('icon-8.png');
    const chip = row.querySelector('[data-dw-chip]') as HTMLElement;
    expect(chip.textContent).toBe('+2');
    expect(chip.style.display).not.toBe('none');
    // Row sits on the anchor, centred on it: width = 7 slots * 22 - 2 = 152.
    const t = xf(row);
    expect(t.x).toBe(500 - 76);
    expect(t.y).toBe(400 - 20);
    // Numbers over a row spawn 24 px above the anchor.
    overlay.spawn(1, ev(5), 0);
    overlay.frame(0, store, false);
    expect(xf(numbers()[0]).y).toBe(400 - 24);
  });

  it('damage numbers and debuff rows carry the hit-test inert marker, and nothing inside either can be hit', () => {
    overlay.spawn(1, ev(42), 0);
    const store = new DebuffStore();
    store.apply(snapshot(1, [[1, NO_EXPIRY], [2, NO_EXPIRY], [3, NO_EXPIRY], [4, NO_EXPIRY], [5, NO_EXPIRY], [6, NO_EXPIRY]]), 0);
    overlay.frame(0, store, false);
    expect(numbers().length).toBe(1);
    expect(rowEls().length).toBe(1);
    for (const el of [...numbers(), ...rowEls()]) {
      expect(el.hasAttribute('data-ac-hit-inert')).toBe(true);
      expect(el.style.pointerEvents).toBe('none');
      // the marker is only valid while no descendant sets pointer-events back
      for (const d of Array.from(el.querySelectorAll('*')) as HTMLElement[]) expect(d.style.pointerEvents === '' || d.style.pointerEvents === 'none').toBe(true);
    }
    expect((rowEls()[0].querySelector('[data-dw-chip]') as HTMLElement).style.pointerEvents).toBe('');
  });

  it('a short row has no chip', () => {
    const store = new DebuffStore();
    store.apply(snapshot(1, [[1, NO_EXPIRY], [2, NO_EXPIRY]]), 0);
    overlay.frame(0, store, false);
    const row = rowEls()[0];
    expect(shownImgs(row).length).toBe(2);
    expect((row.querySelector('[data-dw-chip]') as HTMLElement).style.display).toBe('none');
    expect(xf(row).x).toBe(500 - 21); // 2 * 22 - 2 = 42 wide
  });

  it('blink in the last 5 s, removed at 0 without a delta', () => {
    expect(blinkOn(10000)).toBe(true);
    expect(blinkOn(5000)).toBe(true);
    expect(blinkOn(4900)).toBe(true);
    expect(blinkOn(4750)).toBe(false);
    expect(blinkOn(4500)).toBe(true);
    expect(blinkOn(Infinity)).toBe(true);
    expect(blinkOn(Number.NaN)).toBe(true);
    const store = new DebuffStore();
    store.apply(snapshot(1, [[5, 10], [6, NO_EXPIRY]]), 0); // spell 5 expires at 10 000 ms
    const op = (): string[] => shownImgs(rowEls()[0]).map((i) => i.style.opacity);
    overlay.frame(4000, store, false); // remaining 6000: steady
    expect(op()).toEqual(['1', '1']);
    overlay.frame(5100, store, false); // remaining 4900: first on phase
    expect(op()).toEqual(['1', '1']);
    overlay.frame(5250, store, false); // remaining 4750: off phase
    expect(op()).toEqual(['0', '1']);
    overlay.frame(5500, store, false); // remaining 4500: on again
    expect(op()).toEqual(['1', '1']);
    const version = store.version;
    overlay.frame(10000, store, false); // reaches 0: gone, though no delta arrived
    expect(shownImgs(rowEls()[0]).map((i) => i.getAttribute('data-spell'))).toEqual(['6']);
    expect(store.version).toBe(version);
    // Everything expired: the row disappears.
    const only = new DebuffStore();
    only.apply(snapshot(1, [[5, 1]]), 20000);
    overlay.frame(20500, only, false);
    expect(overlay.stats.rows).toBe(1);
    overlay.frame(21000, only, false);
    expect(overlay.stats.rows).toBe(0);
    expect(rowEls()[0].style.display).toBe('none');
  });

  it('no icon url draws a grey chip and is retried at most every 2 s', () => {
    host.urls.set(9, null);
    const store = new DebuffStore();
    store.apply(snapshot(1, [[9, NO_EXPIRY]]), 0);
    overlay.frame(0, store, false);
    const img = shownImgs(rowEls()[0])[0];
    expect(img.getAttribute('src')).toBeNull();
    expect(img.style.width).toBe('20px');
    expect(img.style.height).toBe('20px');
    expect(img.style.background.length).toBeGreaterThan(0);
    for (let t = 16; t < 2000; t += 16) overlay.frame(t, store, false);
    expect(host.calls.iconUrl).toBe(1);
    host.urls.set(9, 'now-there.png');
    overlay.frame(2001, store, false);
    expect(host.calls.iconUrl).toBe(2);
    expect(img.getAttribute('src')).toBe('now-there.png');
    for (let t = 2017; t < 4100; t += 16) overlay.frame(t, store, false);
    expect(host.calls.iconUrl).toBe(3); // a hit is re-asked too, at most every 2 s (see the bare-fallback test)
  });

  it('a bare fallback icon is replaced by the full composite once the host has it', () => {
    host.urls.set(9, 'bare.png');
    const store = new DebuffStore();
    store.apply(snapshot(1, [[9, NO_EXPIRY]]), 0);
    overlay.frame(0, store, false);
    const img = shownImgs(rowEls()[0])[0];
    expect(img.getAttribute('src')).toBe('bare.png');
    host.urls.set(9, 'composite.png'); // the streamed dat file arrived
    overlay.frame(1000, store, false);
    expect(img.getAttribute('src')).toBe('bare.png'); // not asked again inside 2 s
    overlay.frame(2001, store, false);
    expect(img.getAttribute('src')).toBe('composite.png');
  });

  it('no row over self; 36 m away only when selected', () => {
    const store = new DebuffStore();
    store.apply({ version: 1, kind: 'snapshot', entries: [
      { guid: SELF, spells: [{ spellId: 1, remainingSeconds: -1 }] },
      { guid: 1, spells: [{ spellId: 2, remainingSeconds: -1 }] },
      { guid: 2, spells: [{ spellId: 3, remainingSeconds: -1 }] },
    ] }, 0);
    host.pos.set(2, AHEAD(36));
    overlay.frame(0, store, false);
    expect(overlay.stats.rows).toBe(1);
    const spells = rowEls().flatMap((r) => shownImgs(r).map((i) => i.getAttribute('data-spell')));
    expect(spells).toEqual(['2']);
    host.selected = SELF; // selecting yourself never draws a row over you
    overlay.frame(5, store, false);
    expect(overlay.stats.rows).toBe(1);
    host.selected = 2;
    overlay.frame(10, store, false);
    expect(overlay.stats.rows).toBe(2);
    host.selected = 0;
    overlay.frame(20, store, false);
    expect(overlay.stats.rows).toBe(1);
    host.pos.set(2, AHEAD(34));
    overlay.frame(30, store, false);
    expect(overlay.stats.rows).toBe(1); // rows are chosen 4 times a second: 34 m is picked up at the next choose
    overlay.frame(300, store, false);
    expect(overlay.stats.rows).toBe(2);
  });

  it('the 35 m gate measures origin to origin, not to the head anchor', () => {
    const store = new DebuffStore();
    store.apply(snapshot(2, [[3, NO_EXPIRY]]), 0);
    host.pos.set(2, { x: 0, y: 4, z: -34.9 }); // anchor 4 m above the origin: 35.13 m from the feet
    host.origin.set(2, AHEAD(34.9));
    overlay.frame(0, store, false);
    expect(overlay.stats.rows).toBe(1);
    host.origin.set(2, AHEAD(35.1));
    host.pos.set(2, { x: 0, y: 4, z: -35.1 });
    overlay.frame(300, store, false);
    expect(overlay.stats.rows).toBe(0);
  });

  it('a signed guid is the same target as its unsigned form', () => {
    const SIGNED = 0x80000001 | 0;
    expect(SIGNED).toBeLessThan(0);
    overlay.spawn(SIGNED, ev(5), 0);
    overlay.spawn(0x80000001, ev(6), 0);
    expect(overlay.stats.liveNumbers).toBe(2);
    overlay.forget(0x80000001);
    expect(overlay.stats.liveNumbers).toBe(0);
    overlay.spawn(0x80000001, ev(7), 0);
    overlay.forget(SIGNED);
    expect(overlay.stats.liveNumbers).toBe(0);
  });

  it('at most 24 rows, nearest first', () => {
    const store = new DebuffStore();
    const entries = [];
    for (let g = 2000; g < 2030; g++) {
      host.pos.set(g, AHEAD(2 + (g - 2000)));
      entries.push({ guid: g, spells: [{ spellId: 1, remainingSeconds: -1 }] });
    }
    store.apply({ version: 1, kind: 'snapshot', entries }, 0);
    overlay.frame(0, store, false);
    expect(overlay.stats.rows).toBe(24);
  });

  it('pointer events: root none, no descendant auto', () => {
    const store = new DebuffStore();
    store.apply(snapshot(1, [[1, NO_EXPIRY], [2, 8]]), 0);
    overlay.spawn(1, ev(3), 0);
    overlay.frame(0, store, false);
    const r = root()!;
    expect(r.style.pointerEvents).toBe('none');
    const all = Array.from(r.querySelectorAll('*')) as HTMLElement[];
    expect(all.length).toBeGreaterThanOrEqual(5); // number, row, chip, two icons
    for (const el of all) expect(el.style.pointerEvents).not.toBe('auto');
  });

  describe('own icon and name for Hunter\'s Mark and Pocket Sand', () => {
    const imgsOf = (): HTMLElement[] => shownImgs(rowEls()[0]);
    /** Top-left of the row, read from what the overlay wrote; icon i sits at x0 + 22 * i. */
    const rowOrigin = (): { x: number; y: number } => {
      const m = /translate\((-?\d+)px, (-?\d+)px\)/.exec(rowEls()[0].style.transform)!;
      return { x: Number(m[1]), y: Number(m[2]) };
    };
    const tipEl = (): HTMLElement | null => win.document.querySelector('[data-dw-tip]') as HTMLElement | null;

    it('6324 and 5947 get the override badge, never the borrowed spell icon', () => {
      const store = new DebuffStore();
      store.apply(snapshot(1, [[6324, NO_EXPIRY], [5947, NO_EXPIRY]]), 0);
      overlay.frame(0, store, false);
      const [mark, sand] = imgsOf();
      expect(mark.getAttribute('src')!.startsWith('data:image/svg+xml')).toBe(true);
      expect(sand.getAttribute('src')!.startsWith('data:image/svg+xml')).toBe(true);
      expect(mark.getAttribute('src')).not.toBe(sand.getAttribute('src'));
      expect(host.calls.iconUrl).toBe(0);
    });

    it('hit-test: override names inside an icon rect, host spell name for other ids, null outside', () => {
      host.spellName = (id) => (id === 21 ? 'Fire Vulnerability Other I' : null);
      const store = new DebuffStore();
      store.apply(snapshot(1, [[21, NO_EXPIRY], [6324, NO_EXPIRY], [5947, NO_EXPIRY], [1325, NO_EXPIRY]]), 0);
      overlay.frame(0, store, false);
      const { x, y } = rowOrigin();
      expect(overlay.hoverName(x + 10, y + 10)).toBe('Fire Vulnerability Other I');
      expect(overlay.hoverName(x + 22 + 10, y + 10)).toBe("Hunter's Mark");
      expect(overlay.hoverName(x + 44 + 19, y + 19)).toBe('Pocket Sand / Dirty Fighting');
      expect(overlay.hoverName(x + 66 + 10, y + 10)).toBeNull(); // 1325: the host has no name for it
      expect(overlay.hoverName(x + 20 + 1, y + 10)).toBeNull(); // the gap between icons
      expect(overlay.hoverName(x + 10, y + 20)).toBeNull(); // just below
      expect(overlay.hoverName(x - 1, y + 10)).toBeNull();
    });

    it('a tooltip rebuilt after the toggles drop the root is positioned again with the pointer unmoved', () => {
      host.spellName = () => null;
      const store = new DebuffStore();
      store.apply(snapshot(1, [[6324, NO_EXPIRY]]), 0);
      overlay.frame(0, store, false);
      const { x, y } = rowOrigin();
      overlay.setPointer(x + 5, y + 5);
      overlay.frame(16, store, false);
      expect(tipEl()!.style.transform).toBe(`translate(${x + 17}px, ${y + 23}px)`);
      overlay.setToggles({ debuffIcons: false, combatText: false, healthBars: false });
      overlay.setToggles(ON);
      overlay.frame(32, store, false);
      expect(tipEl()!.style.transform).toBe(`translate(${x + 17}px, ${y + 23}px)`);
      expect(tipEl()!.style.display).toBe('');
    });

    it('the tooltip is clamped inside the viewport', () => {
      host.spellName = () => null;
      const store = new DebuffStore();
      store.apply(snapshot(1, [[5947, NO_EXPIRY]]), 0);
      overlay.frame(0, store, false);
      // Move the creature toward the bottom right corner, then hover its icon.
      host.pos.set(1, { x: 4.4, y: -3.2, z: -10 });
      overlay.frame(32, store, false);
      const o = rowOrigin();
      overlay.setPointer(o.x + 5, o.y + 5);
      overlay.frame(48, store, false);
      const m = /translate\((-?\d+)px, (-?\d+)px\)/.exec(tipEl()!.style.transform)!;
      const name = 'Pocket Sand / Dirty Fighting';
      expect(Number(m[1]) + name.length * 7 + 14).toBeLessThanOrEqual(1000);
      expect(Number(m[2]) + 20).toBeLessThanOrEqual(800);
      expect(Number(m[1])).toBeGreaterThanOrEqual(0);
    });

    it('mousemove and mouseleave on a canvas reach the overlay, with a canvas offset inside the page', () => {
      host.spellName = () => null;
      const vp = { left: 40, top: 25, width: 960, height: 760 };
      host.viewport = () => vp;
      const store = new DebuffStore();
      store.apply(snapshot(1, [[6324, NO_EXPIRY]]), 0);
      overlay.frame(0, store, false);
      const { x, y } = rowOrigin();
      expect(x).toBeGreaterThan(400); // the row is drawn offset by the viewport
      const canvas = win.document.createElement('canvas');
      win.document.body.appendChild(canvas);
      bindCombatPointer(canvas, () => overlay);
      const move = (cx: number, cy: number): void => { canvas.dispatchEvent(new win.MouseEvent('mousemove', { clientX: cx, clientY: cy })); };
      move(x + 3, y + 3);
      overlay.frame(16, store, false);
      expect(tipEl()!.textContent).toBe("Hunter's Mark");
      move(x + 3 - 40, y + 3 - 25); // the same point minus the offset is NOT over the icon
      overlay.frame(32, store, false);
      expect(tipEl()!.style.display).toBe('none');
      move(x + 3, y + 3);
      overlay.frame(48, store, false);
      expect(tipEl()!.style.display).toBe('');
      canvas.dispatchEvent(new win.MouseEvent('mouseleave'));
      overlay.frame(64, store, false);
      expect(tipEl()!.style.display).toBe('none');
      let live: object | null = null; // the getter is read per event, so a wiring that appears later is used
      const seen: number[] = [];
      bindCombatPointer(canvas, () => (live as { setPointer(x: number, y: number): void; clearPointer(): void } | null));
      move(1, 1); // no wiring yet: nothing throws
      live = { setPointer: (px: number) => { seen.push(px); }, clearPointer: () => { seen.push(-1); } };
      move(7, 1);
      canvas.dispatchEvent(new win.MouseEvent('mouseleave'));
      expect(seen).toEqual([7, -1]);
    });

    it('the tooltip follows the pointer, clicks pass through, and it hides when the icon goes', () => {
      host.spellName = () => null;
      const store = new DebuffStore();
      store.apply(snapshot(1, [[6324, NO_EXPIRY]]), 0);
      overlay.frame(0, store, false);
      const { x, y } = rowOrigin();
      overlay.setPointer(x + 5, y + 5);
      expect(tipEl()).toBeNull(); // only stored; nothing runs until the next frame
      overlay.frame(16, store, false);
      const tip = tipEl()!;
      expect(tip.textContent).toBe("Hunter's Mark");
      expect(tip.style.display).toBe('');
      expect(tip.style.pointerEvents).toBe('none');
      expect(tip.style.transform).toBe(`translate(${x + 17}px, ${y + 23}px)`);
      overlay.setPointer(x + 400, y + 5);
      overlay.frame(32, store, false);
      expect(tip.style.display).toBe('none');
      overlay.setPointer(x + 5, y + 5);
      overlay.frame(48, store, false);
      expect(tip.style.display).toBe('');
      store.apply(snapshot(1, [[21, NO_EXPIRY]]), 50); // the Hunter's Mark is gone, the pointer has not moved
      host.spellName = () => null;
      overlay.frame(64, store, false);
      expect(tip.style.display).toBe('none');
      overlay.setPointer(x + 5, y + 5);
      overlay.frame(80, store, false);
      overlay.clearPointer();
      overlay.frame(96, store, false);
      expect(tip.style.display).toBe('none');
      const r = root()!;
      expect(r.style.pointerEvents).toBe('none');
      for (const el of Array.from(r.querySelectorAll('*')) as HTMLElement[]) expect(el.style.pointerEvents).not.toBe('auto');
    });
  });

  it('frame never reads layout', () => {
    const store = new DebuffStore();
    store.apply(snapshot(1, [[1, NO_EXPIRY], [2, 8]]), 0);
    const rect = vi.spyOn(win.HTMLElement.prototype, 'getBoundingClientRect');
    const props = ['offsetWidth', 'offsetHeight', 'offsetLeft', 'offsetTop', 'clientWidth', 'clientHeight'] as const;
    const spies = props.flatMap((p) => {
      const d = Object.getOwnPropertyDescriptor(win.HTMLElement.prototype, p);
      return d?.get ? [vi.spyOn(win.HTMLElement.prototype, p, 'get')] : [];
    });
    for (let i = 0; i < 100; i++) {
      if (i % 10 === 0) overlay.spawn(1, ev(i), i * 16);
      overlay.frame(i * 16, store, false);
    }
    expect(rect).toHaveBeenCalledTimes(0);
    for (const s of spies) expect(s).toHaveBeenCalledTimes(0);
  });

  it('steady state makes nothing', () => {
    const store = new DebuffStore();
    store.apply(snapshot(1, [[1, NO_EXPIRY], [2, NO_EXPIRY], [3, NO_EXPIRY], [4, NO_EXPIRY], [5, NO_EXPIRY], [6, NO_EXPIRY], [7, NO_EXPIRY], [8, NO_EXPIRY]]), 0); // 8 spells: the +2 chip is in the steady row
    let t = 0;
    for (; t < 800; t += 16) overlay.frame(t, store, false); // warm-up, past several chooses
    expect(overlay.stats.rows).toBe(1);
    const create = vi.spyOn(win.document, 'createElement');
    const writes0 = overlay.stats.styleWrites;
    const created0 = overlay.stats.elementsCreated;
    const made = mathObjectsMadeBy(() => { for (let i = 0; i < 100; i++, t += 16) overlay.frame(t, store, false); });
    expect(made).toEqual({ vector3: 0, color: 0, matrix4: 0 });
    expect(create).toHaveBeenCalledTimes(0);
    expect(overlay.stats.styleWrites - writes0).toBe(0);
    expect(overlay.stats.elementsCreated).toBe(created0);
  });

  it('a moving anchor does write, so the skip is not vacuous', () => {
    const store = new DebuffStore();
    store.apply(snapshot(1, [[1, NO_EXPIRY]]), 0);
    overlay.frame(0, store, false);
    const writes0 = overlay.stats.styleWrites;
    host.pos.set(1, { x: 1, y: 0, z: -10 });
    overlay.frame(16, store, false);
    expect(overlay.stats.styleWrites).toBeGreaterThan(writes0);
  });

  it('both toggles off: frame touches nothing', () => {
    overlay.setToggles({ debuffIcons: false, combatText: false, healthBars: false });
    const store = new DebuffStore();
    store.apply(snapshot(1, [[1, NO_EXPIRY]]), 0);
    overlay.spawn(1, ev(5), 0);
    for (let i = 0; i < 100; i++) overlay.frame(i * 16, store, false);
    expect(host.calls).toEqual({ anchorOf: 0, selfPos: 0, camera: 0, iconUrl: 0 });
    expect(root()).toBeNull();
    expect(overlay.stats.elementsCreated).toBe(0);
  });

  it('turning one toggle off clears its elements and leaves the other', () => {
    const store = new DebuffStore();
    store.apply(snapshot(1, [[1, NO_EXPIRY]]), 0);
    overlay.spawn(1, ev(5), 0);
    overlay.frame(0, store, false);
    expect(numbers().length).toBe(1);
    expect(rowEls().length).toBe(1);
    overlay.setToggles({ debuffIcons: true, combatText: false, healthBars: false });
    expect(numbers().length).toBe(0);
    expect(overlay.stats.liveNumbers).toBe(0);
    expect(rowEls().length).toBe(1);
    overlay.spawn(1, ev(6), 10); // text is off: ignored
    expect(overlay.stats.liveNumbers).toBe(0);
    overlay.setToggles({ debuffIcons: false, combatText: false, healthBars: false });
    expect(rowEls().length).toBe(0);
    expect(overlay.stats.rows).toBe(0);
  });

  it('forget and clear drop a target, dispose removes the root', () => {
    const store = new DebuffStore();
    store.apply(snapshot(1, [[1, NO_EXPIRY]]), 0);
    overlay.spawn(1, ev(5), 0);
    overlay.frame(0, store, false);
    overlay.forget(1);
    expect(overlay.stats.liveNumbers).toBe(0);
    overlay.spawn(1, ev(6), 0);
    overlay.clear();
    expect(overlay.stats.liveNumbers).toBe(0);
    expect(overlay.stats.rows).toBe(0);
    overlay.dispose();
    expect(root()).toBeNull();
    overlay.spawn(1, ev(7), 0); // inert after dispose
    overlay.frame(0, store, false);
    expect(root()).toBeNull();
  });

  it('z-index renormalises past its threshold and keeps the order', () => {
    const small = new CombatOverlay(host, { zRenormaliseAt: 10 });
    small.setToggles(ON);
    for (let g = 500; g < 506; g++) small.spawn(g, ev(g), 0); // z 1..6
    small.frame(1300, null, false); // all expire: the counter stays at 6
    for (let g = 600; g < 606; g++) small.spawn(g, ev(g), 2000); // the 5th crosses 10 and renumbers the 5 live to 1..5
    small.frame(2000, null, false);
    const z = numbers().filter((e) => Number(e.textContent) >= 600).sort((a, b) => Number(a.textContent) - Number(b.textContent))
      .map((e) => Number(e.style.zIndex));
    expect(z).toEqual([1, 2, 3, 4, 5, 6]);
    small.spawn(700, ev(700), 2000);
    const last = numbers().find((e) => e.textContent === '700')!;
    expect(Number(last.style.zIndex)).toBe(7);
    small.dispose();
  });

  it('the default z threshold is 1e6', () => {
    expect(Z_RENORMALISE_AT).toBe(1e6);
  });

  it('a row appearing does not move a number already in flight', () => {
    overlay.spawn(1, ev(42), 0);
    overlay.frame(0, null, false);
    const n42 = numbers()[0];
    expect(xf(n42).y).toBe(400);
    const store = new DebuffStore();
    store.apply(snapshot(1, [[1, NO_EXPIRY]]), 0);
    overlay.frame(0, store, false); // the row appears now
    expect(rowEls().length).toBe(1);
    expect(xf(n42).y).toBe(400); // rise 0 at age 0: no 24 px snap
    overlay.frame(450, store, false);
    expect(xf(n42).y).toBe(400 - Math.round(0.75 * 130 * 390 / 1140));
    overlay.spawn(1, ev(43), 450); // spawned over the row: starts 24 px higher
    overlay.frame(450, store, false);
    const n43 = numbers().find((e) => e.textContent === '43')!;
    expect(xf(n43).y).toBe(400 - 24);
    // The row going away moves nobody either.
    overlay.frame(500, null, false);
    expect(xf(n42).y).toBe(400 - Math.round(0.75 * 130 * 440 / 1140));
    expect(xf(n43).y).toBe(400 - 24); // age 50 ms: still inside the stamp, no rise yet
    overlay.frame(600, null, false);
    expect(xf(n43).y).toBe(400 - 24 - Math.round(0.75 * 130 * 90 / 1140));
  });

  it('every pixel value scales with the cached viewport height: 1080 exact, 2160 double, 600 clamps to 0.75', () => {
    const sizes = (h: number): { hit: string; crit: string; miss: string; riseY: number; shake: number; s: string } => {
      overlay.dispose();
      VIEWPORT = { ...VIEWPORT_DEFAULT, height: h };
      overlay = new CombatOverlay(host);
      overlay.setToggles(ON);
      overlay.spawn(1, ev(1), 0);
      overlay.spawn(1, ev(2, { crit: true }), 0);
      overlay.spawn(1, ev(0, { kind: 'evade' }), 0);
      overlay.frame(0, null, false);
      const y0 = xf(numbers().find((e) => e.textContent === '1')!).y;
      overlay.frame(1200 - 1, null, false); // near the end of the life: rise ~130 x s
      const n = numbers().find((e) => e.textContent === '1')!;
      const riseY = y0 - xf(n).y;
      overlay.frame(132, null, false); // crit shake +3 px at 132 ms
      const cx = xf(numbers().find((e) => e.textContent === '2')!).x;
      overlay.frame(0, null, false);
      const cx0 = xf(numbers().find((e) => e.textContent === '2')!).x;
      const by = new Map(numbers().map((e) => [e.textContent, e]));
      return { hit: by.get('1')!.style.fontSize, crit: by.get('2')!.style.fontSize, miss: by.get('Evade')!.style.fontSize, riseY, shake: cx - cx0,
        s: root()!.style.getPropertyValue('--dw-ct-s') };
    };
    const a = sizes(1080);
    expect([a.hit, a.crit, a.miss, a.s]).toEqual(['44px', '59px', '22px', '1']);
    expect(a.riseY).toBeGreaterThan(129); expect(a.riseY).toBeLessThanOrEqual(130);
    expect(a.shake).toBe(3);
    const b = sizes(2160);
    expect([b.hit, b.crit, b.miss, b.s]).toEqual(['88px', '118px', '44px', '2']);
    expect(b.riseY).toBeGreaterThan(258); expect(b.riseY).toBeLessThanOrEqual(260);
    expect(b.shake).toBe(6);
    const c = sizes(600);
    expect([c.hit, c.crit, c.miss, c.s]).toEqual(['33px', '44.25px', '16.5px', '0.75']);
    expect(c.riseY).toBeGreaterThanOrEqual(96); expect(c.riseY).toBeLessThanOrEqual(98);
    expect(c.shake).toBe(2); // 3 x 0.75 = 2.25, written rounded to whole px
    const d = sizes(4000); // above the ceiling
    expect(d.s).toBe('2');
  });

  it('a viewport height change rewrites the font size once, and a still one writes nothing', () => {
    overlay.spawn(1, ev(5), 0);
    overlay.frame(30, null, false); // inside the stamp: no rise, so only the scale-dependent writes can happen
    const n = numbers()[0];
    expect(n.style.fontSize).toBe('33px'); // 800 px high: s clamps to 0.75
    const w0 = overlay.stats.styleWrites;
    overlay.frame(30, null, false);
    expect(overlay.stats.styleWrites).toBe(w0);
    VIEWPORT = { ...VIEWPORT_DEFAULT, height: 1080 };
    overlay.frame(30, null, false);
    expect(n.style.fontSize).toBe('44px');
    expect(overlay.stats.styleWrites - w0).toBe(3); // the font size, --dw-ct-s on the root, and the transform (the taller viewport moves the anchor)
    overlay.frame(30, null, false);
    expect(overlay.stats.styleWrites - w0).toBe(3);
  });

  it('a pooled element reused number -> miss -> number carries no stale face', () => {
    const face = (el: HTMLElement): string[] =>
      [el.style.fontFamily, el.style.fontWeight, el.style.textTransform, el.style.letterSpacing, String(el.hasAttribute('data-dw-miss')), el.style.getPropertyValue('--dw-ct-k')];
    overlay.spawn(1, ev(5), 0);
    overlay.frame(0, null, false);
    const el = numbers()[0];
    const num = face(el);
    expect(num[0]).toContain('Space Grotesk');
    overlay.frame(1300, null, false); // expires, back to the pool
    overlay.spawn(1, ev(0, { kind: 'evade', small: true }), 1300);
    overlay.frame(1300, null, false);
    expect(numbers().length).toBe(1); // the same element
    expect(face(numbers()[0])).toEqual([expect.stringContaining('Inter'), '800', 'uppercase', '0.22em', 'true', '0.7778']);
    overlay.frame(2600, null, false);
    overlay.spawn(1, ev(6), 2600);
    overlay.frame(2600, null, false);
    expect(numbers().length).toBe(1);
    expect(face(numbers()[0])).toEqual(num);
  });

  it('the font stylesheet is injected once into the head, and --dw-ct-s is rewritten on a rebuilt root', () => {
    const styles = (): number => win.document.querySelectorAll('style#dw-combat-overlay-style').length;
    win.document.getElementById('dw-combat-overlay-style')?.remove();
    overlay.spawn(1, ev(1), 0);
    overlay.frame(0, null, false);
    expect(styles()).toBe(1);
    expect(win.document.getElementById('dw-combat-overlay-style')!.parentElement).toBe(win.document.head);
    expect(root()!.querySelector('style')).toBeNull();
    const sheet = win.document.getElementById('dw-combat-overlay-style')!.textContent as string;
    expect(sheet).toContain("font-family:'Space Grotesk'");
    expect(sheet).toContain("font-family:'Inter'");
    for (let i = 0; i < 3; i++) {
      overlay.setToggles({ debuffIcons: false, combatText: false, healthBars: false });
      expect(root()).toBeNull();
      overlay.setToggles(ON);
      overlay.spawn(1, ev(2), 0);
      overlay.frame(0, null, false);
      expect(root()!.style.getPropertyValue('--dw-ct-s')).toBe('0.75'); // 800 px high, rewritten on the new root
    }
    expect(styles()).toBe(1);
  });

  it('a crit scales from its bottom edge', () => {
    overlay.spawn(1, ev(9, { crit: true }), 0);
    expect(numbers()[0].style.transformOrigin).toBe('50% 100%');
  });

  it('expired but unpruned debuffs do not crowd out live rows or the selection', () => {
    const store = new DebuffStore();
    const entries = [];
    for (let g = 3000; g < 3030; g++) {
      host.pos.set(g, AHEAD(2 + (g - 3000) * 0.5));
      entries.push({ guid: g, spells: [{ spellId: 1, remainingSeconds: 1 }] }); // expire at 1000 ms
    }
    host.pos.set(4000, AHEAD(30));
    entries.push({ guid: 4000, spells: [{ spellId: 7, remainingSeconds: -1 }] });
    store.apply({ version: 1, kind: 'snapshot', entries }, 0);
    overlay.frame(5000, store, false);
    expect(overlay.stats.rows).toBe(1);
    expect(rowEls().flatMap((r) => shownImgs(r).map((i) => i.getAttribute('data-spell')))).toEqual(['7']);
    const sel = new DebuffStore();
    sel.apply(snapshot(3001, [[1, 1]]), 0);
    host.selected = 3001; // selected, but everything on it has expired
    overlay.frame(6000, sel, false);
    expect(overlay.stats.rows).toBe(0);
  });

  it('emptied root is removed when both toggles go off after a build', () => {
    overlay.spawn(1, ev(5), 0);
    overlay.frame(0, null, false);
    expect(root()).not.toBeNull();
    overlay.setToggles({ debuffIcons: true, combatText: false, healthBars: false });
    expect(root()).not.toBeNull(); // the row feature is still on
    overlay.setToggles({ debuffIcons: false, combatText: false, healthBars: false });
    expect(root()).toBeNull();
    overlay.setToggles(ON);
    overlay.spawn(1, ev(6), 10);
    expect(root()).not.toBeNull(); // rebuilt on demand
    overlay.frame(10, null, false);
    expect(numbers().length).toBe(1);
  });
});

function img0Src(el: HTMLElement): string | null { return el.getAttribute('src'); }
