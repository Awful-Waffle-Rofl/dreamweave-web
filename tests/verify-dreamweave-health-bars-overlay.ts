/**
 * CombatOverlay health bars: who gets one, how it looks, and what it moves. Real HealthStore and HealthBarModel; only
 * the host and the value sources are faked.
 */
import { afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { testCamera } from './_harness/worldCameraMatrices.js';
import { loadDomWindow } from './_harness/dom.js';
import { CombatOverlay, type CombatOverlayHost } from '../packages/renderer/src/dreamweave/combat/CombatOverlay.js';
import { DebuffStore } from '../packages/renderer/src/dreamweave/combat/debuffStore.js';
import { HealthBarModel, type FellowVitals, type HealthBarDeps } from '../packages/renderer/src/dreamweave/combat/healthBars.js';
import { HealthStore } from '../packages/renderer/src/dreamweave/combat/healthStore.js';
import type { CombatTextEvent, Vec3Like } from '../packages/renderer/src/dreamweave/combat/types.js';

// eslint-disable-next-line @typescript-eslint/no-explicit-any
let win: any;
beforeAll(async () => { win = await loadDomWindow({ innerWidth: 1920, innerHeight: 1080 }); });

const SELF = 100;
/** 1080 high unless a test changes it, so every size is the 1080p value. Straight ahead projects to (960, 540). */
let VIEWPORT = { left: 0, top: 0, width: 1920, height: 1080 };
const AHEAD = (dist = 10): Vec3Like => ({ x: 0, y: 0, z: -dist });

const state = { selected: 0, reply: new Map<number, number>(), fellows: null as FellowVitals[] | null };
const pos = new Map<number, Vec3Like>();
let store: HealthStore;
let model: HealthBarModel;
let overlay: CombatOverlay;

function host(): CombatOverlayHost {
  const cam = testCamera({ fovDeg: 60, aspect: 1920 / 1080 });
  const at = (guid: number, out: Vec3Like): boolean => {
    const p = pos.get(guid);
    if (!p) return false;
    out.x = p.x; out.y = p.y; out.z = p.z;
    return true;
  };
  return {
    document: win.document as Document,
    camera: () => cam,
    viewport: () => VIEWPORT,
    selfGuid: () => SELF,
    selectedGuid: () => state.selected,
    isFirstPerson: () => false,
    selfPos: (out) => { out.x = 0; out.y = 0; out.z = 0; return true; },
    anchorOf: at,
    originOf: at,
    iconUrl: (id) => `icon-${id}.png`,
    spellName: (id) => `spell ${id}`,
  };
}

const feed = (...e: Array<[number, number]>): void => store.apply({ version: 1, kind: 'snapshot', entries: e.map(([guid, percent]) => ({ guid, percent })) });
const delta = (guid: number, percent: number): void => store.apply({ version: 1, kind: 'delta', entries: [{ guid, percent }] });
const run = (now: number, debuffs: DebuffStore | null = null): void => overlay.frame(now, debuffs, false, model);

const root = (): HTMLElement | null => win.document.getElementById('dw-combat-overlay');
const all = (sel: string): HTMLElement[] => Array.from(win.document.querySelectorAll(sel)) as HTMLElement[];
const bars = (): HTMLElement[] => all('[data-dw-hp]').filter((b) => b.style.display !== 'none');
const fillOf = (b: HTMLElement): HTMLElement => b.querySelector('[data-dw-hp-fill]') as HTMLElement;
const marks = (b: HTMLElement): HTMLElement[] => Array.from(b.querySelectorAll('[data-dw-hp-mark]')) as HTMLElement[];
function xy(el: HTMLElement): { x: number; y: number } {
  const m = /translate\((-?[\d.]+)px,\s*(-?[\d.]+)px\)/.exec(el.style.transform)!;
  return { x: Number(m[1]), y: Number(m[2]) };
}
const rgb = (c: string): string => (c.startsWith('rgb') ? '#' + c.match(/\d+/g)!.slice(0, 3).map((v) => Number(v).toString(16).padStart(2, '0')).join('') : c).toLowerCase();
const ev: CombatTextEvent = { over: 'named', name: 'Drudge', amount: 5, kind: 'damage', crit: false, small: false };

beforeEach(() => {
  win.document.body.innerHTML = '';
  VIEWPORT = { left: 0, top: 0, width: 1920, height: 1080 };
  state.selected = 0; state.reply.clear(); state.fellows = null;
  pos.clear();
  pos.set(1, AHEAD()); pos.set(2, AHEAD(12)); pos.set(SELF, AHEAD(5));
  store = new HealthStore();
  const deps: HealthBarDeps = {
    selectionHealth: (g) => state.reply.get(g),
    fellows: () => state.fellows,
    feedCovers: () => true,
    wantFellowVitals: () => {},
  };
  model = new HealthBarModel(store, deps, () => SELF, () => state.selected);
  overlay = new CombatOverlay(host());
  overlay.setToggles({ debuffIcons: true, combatText: true, healthBars: true });
});
afterEach(() => overlay.dispose());

describe('CombatOverlay health bars', () => {
  it('a hurt creature gets a 72 x 8 bar standing on its head anchor, filled by scaleX', () => {
    feed([1, 40]);
    run(0);
    expect(bars()).toHaveLength(1);
    const b = bars()[0];
    expect([b.style.width, b.style.height, b.style.borderRadius, b.style.borderWidth]).toEqual(['72px', '8px', '2px', '1px']);
    expect(xy(b)).toEqual({ x: 960 - 36, y: 540 - 8 });
    expect(fillOf(b).style.transform).toBe('scaleX(0.4)');
    expect(fillOf(b).style.width).toBe('100%');
    expect(b.style.background.replace(/\s/g, '')).toBe('rgba(0,0,0,0.62)');
    expect(b.style.borderColor.replace(/\s/g, '')).toBe('rgba(255,255,255,0.38)');
    expect(b.style.pointerEvents).toBe('none');
  });
  it('three 1 px dividers at 25, 50 and 75 percent, after the fill so they draw over it and the empty part', () => {
    feed([1, 40]);
    run(0);
    const b = bars()[0];
    expect(marks(b).map((d) => d.style.left)).toEqual(['17px', '35px', '52px']); // centred on 17.5, 35 and 52.5 of the 70 px inner width
    for (const d of marks(b)) {
      expect([d.style.width, d.style.height, d.style.display]).toEqual(['1px', '100%', '']);
      expect(d.style.background.replace(/\s/g, '')).toBe('rgba(255,255,255,0.85)');
    }
    expect(Array.from(b.children)).toEqual([fillOf(b), ...marks(b)]);
  });
  it.each([
    [0.75, ['54px', '6px', '1px'], ['13px', '26px', '39px']],
    [1, ['72px', '8px', '1px'], ['17px', '35px', '52px']],
    [1.33, ['96px', '11px', '1px'], ['23px', '47px', '70px']],
  ])('at scale %f the bar and its dividers sit on whole pixels', (k, size, lefts) => {
    VIEWPORT = { ...VIEWPORT, height: 1080 * k };
    feed([1, 40]);
    run(0);
    const b = bars()[0];
    expect([b.style.width, b.style.height, b.style.borderWidth]).toEqual(size);
    expect(marks(b).map((d) => d.style.left)).toEqual(lefts);
    for (const d of marks(b)) expect([d.style.width, d.style.transform, d.style.marginLeft]).toEqual(['1px', '', '']);
  });
  it('every size and position is a whole pixel at every scale from 0.75 to 2, as the scale changes', () => {
    feed([1, 40]);
    const whole = /^\d+px$/;
    for (let i = 75; i <= 200; i++) {
      VIEWPORT = { ...VIEWPORT, height: 10.8 * i };
      run(i);
      const b = bars()[0];
      const inner = parseInt(b.style.width, 10) - 2 * parseInt(b.style.borderWidth, 10);
      for (const v of [b.style.width, b.style.height, b.style.borderWidth, b.style.borderRadius]) expect(v, String(i)).toMatch(whole);
      expect(b.style.transform, String(i)).toMatch(/^translate\(-?\d+px, -?\d+px\) scale\(1\)$/);
      marks(b).forEach((d, n) => {
        expect(d.style.left, String(i)).toMatch(whole);
        // The 1 px line's centre is within half a pixel of its mark.
        expect(Math.abs(parseInt(d.style.left, 10) + 0.5 - inner * [0.25, 0.5, 0.75][n]), String(i)).toBeLessThanOrEqual(0.5);
      });
      for (const d of marks(b)) expect(d.style.width, String(i)).toBe('1px');
    }
  });
  it.each([
    [100, '#4cb06a'], [75, '#4cb06a'], [74, '#c9c23a'], [50, '#c9c23a'], [49, '#e8902e'], [25, '#e8902e'], [24, '#d8402f'], [1, '#d8402f'],
  ])('at %i percent the fill is %s: green, yellow, orange, red by quarter', (percent, color) => {
    state.selected = 1; // full health shows on the selection only
    feed([1, percent]);
    run(0);
    expect(bars().map((b) => rgb(fillOf(b).style.background))).toEqual([color]);
  });
  it('a bar changes colour as its value passes a divider, both ways', () => {
    feed([1, 80]);
    run(0);
    const seen: string[] = [];
    for (const p of [76, 74, 51, 49, 30, 20, 60]) { delta(1, p); run(seen.length + 1); seen.push(rgb(fillOf(bars()[0]).style.background)); }
    expect(seen).toEqual(['#4cb06a', '#c9c23a', '#c9c23a', '#e8902e', '#e8902e', '#d8402f', '#c9c23a']);
  });
  it('a fellow is coloured by quarter like any other creature', () => {
    state.fellows = [{ guid: 3, healthCurrent: 30, healthMax: 60 }];
    pos.set(3, AHEAD(8));
    feed([2, 40]);
    run(0);
    expect(bars().map((b) => rgb(fillOf(b).style.background)).sort()).toEqual(['#c9c23a', '#e8902e']);
    expect(bars().map((b) => fillOf(b).style.transform).sort()).toEqual(['scaleX(0.4)', 'scaleX(0.5)']);
  });
  it('full health, death, unknown and the player get no bar; the full selection does', () => {
    feed([2, 0], [SELF, 50]);
    run(0);
    expect(bars()).toHaveLength(0);
    state.selected = SELF;
    state.reply.set(SELF, 0.5);
    run(1);
    expect(bars()).toHaveLength(0);
    state.selected = 1; // full
    run(2);
    expect(bars()).toHaveLength(1);
    expect(fillOf(bars()[0]).style.transform).toBe('scaleX(1)');
  });
  it('35 m for the rest, any range for the selection', () => {
    pos.set(1, AHEAD(36));
    pos.set(2, AHEAD(34));
    feed([1, 50], [2, 60]);
    run(0);
    expect(bars().map((b) => fillOf(b).style.transform)).toEqual(['scaleX(0.6)']);
    state.selected = 1;
    run(1);
    expect(bars()).toHaveLength(2);
  });
  it('at most 24, the nearest first, the selection among them', () => {
    const entries: Array<[number, number]> = [];
    for (let g = 10; g < 50; g++) { pos.set(g, AHEAD(3 + g / 2)); entries.push([g, g]); }
    feed(...entries);
    run(0);
    const fills = (): number[] => bars().map((b) => Number(/scaleX\(([\d.]+)\)/.exec(fillOf(b).style.transform)![1]) * 100).map(Math.round).sort((a, b) => a - b);
    expect(fills()).toEqual(Array.from({ length: 24 }, (_, i) => 10 + i));
    state.selected = 49;
    run(1);
    expect(fills()).toEqual([...Array.from({ length: 23 }, (_, i) => 10 + i), 49]);
  });
  it('a new value reaches a shown bar on the next frame; a first hurt shows without waiting for the 4 Hz tick', () => {
    feed([1, 80]);
    run(0);
    delta(1, 30);
    run(16);
    expect(bars().map((b) => fillOf(b).style.transform)).toEqual(['scaleX(0.3)']);
    delta(2, 70);
    run(32);
    expect(bars()).toHaveLength(2);
    delta(2, 100);
    run(48);
    expect(bars()).toHaveLength(1);
  });
  it('a fellow hurt for the first time, and a selection reply arriving, show on the next frame', () => {
    state.fellows = [{ guid: 2, healthCurrent: 60, healthMax: 60 }];
    state.selected = 1;
    run(0);
    expect(bars()).toHaveLength(0);
    state.fellows[0].healthCurrent = 30;
    state.reply.set(1, 0.9);
    run(16);
    expect(bars()).toHaveLength(2);
  });
  it('a still scene writes no style and creates nothing', () => {
    feed([1, 40], [2, 90]);
    run(0);
    const before = { ...overlay.stats };
    run(300);
    run(600);
    expect(overlay.stats).toEqual(before);
    delta(1, 39);
    run(900);
    expect(overlay.stats.styleWrites).toBe(before.styleWrites + 1);
  });
  it('the debuff row moves up by bar plus gap, with its hover rects, only while that creature has a bar', () => {
    const debuffs = new DebuffStore();
    debuffs.apply({ version: 1, kind: 'snapshot', entries: [{ guid: 1, spells: [{ spellId: 5, remainingSeconds: -1 }] }] }, 0);
    run(0, debuffs);
    const row = all('[data-dw-row]')[0];
    expect(xy(row)).toEqual({ x: 950, y: 520 });
    expect(overlay.hoverName(955, 525)).toBe('spell 5');
    feed([1, 40]);
    run(16, debuffs);
    expect(xy(row)).toEqual({ x: 950, y: 520 - 11 }); // 8 px bar + 3 px gap
    expect(overlay.hoverName(955, 510)).toBe('spell 5');
    expect(overlay.hoverName(955, 535)).toBeNull();
    delta(1, 100);
    run(32, debuffs);
    expect(xy(row)).toEqual({ x: 950, y: 520 });
  });
  it('numbers start above whatever is shown: nothing, the bar, or the bar and the row', () => {
    const topAtSpawn = (now: number, debuffs: DebuffStore | null): number => {
      overlay.spawn(1, ev, now);
      run(now, debuffs);
      const el = all('[data-dw-ct]').filter((n) => n.style.display !== 'none').pop()!;
      const y = xy(el).y;
      overlay.clear();
      return y;
    };
    expect(topAtSpawn(0, null)).toBe(540);
    feed([1, 40]);
    run(1000);
    overlay.spawn(1, ev, 1000);
    run(1000);
    expect(xy(all('[data-dw-ct]').filter((n) => n.style.display !== 'none')[0]).y).toBe(540 - 11);
    overlay.clear();
    const debuffs = new DebuffStore();
    debuffs.apply({ version: 1, kind: 'snapshot', entries: [{ guid: 1, spells: [{ spellId: 5, remainingSeconds: -1 }] }] }, 0);
    run(2000, debuffs);
    overlay.spawn(1, ev, 2000);
    run(2000, debuffs);
    expect(xy(all('[data-dw-ct]').filter((n) => n.style.display !== 'none')[0]).y).toBe(540 - 11 - 24);
  });
  it('nothing is built while the switch is off', () => {
    overlay.setToggles({ debuffIcons: true, combatText: true, healthBars: false });
    feed([1, 40]);
    run(0);
    expect(root()).toBeNull();
    expect(overlay.stats.elementsCreated).toBe(0);
  });
  it('turning it off removes every bar element, also pooled ones; turning it on draws again', () => {
    feed([1, 40], [2, 50]);
    run(0);
    delta(2, 100);
    run(16); // one bar now sits in the pool
    overlay.setToggles({ debuffIcons: true, combatText: true, healthBars: false });
    expect(all('[data-dw-hp]')).toHaveLength(0);
    run(32);
    expect(all('[data-dw-hp]')).toHaveLength(0);
    overlay.setToggles({ debuffIcons: true, combatText: true, healthBars: true });
    run(48);
    expect(bars()).toHaveLength(1);
  });
  it('bars are reused from the pool', () => {
    feed([1, 40], [2, 50]);
    run(0);
    const made = overlay.stats.elementsCreated;
    for (let i = 0; i < 5; i++) {
      feed();
      run(1000 + i * 100);
      expect(bars()).toHaveLength(0);
      feed([1, 40], [2, 50]);
      run(1050 + i * 100);
      expect(bars()).toHaveLength(2);
    }
    expect(overlay.stats.elementsCreated).toBe(made);
  });
  it('a deleted object loses its bar, and a culled one draws none', () => {
    feed([1, 40], [2, 50]);
    run(0);
    pos.delete(2);
    run(16);
    expect(bars()).toHaveLength(1);
    store.forget(1);
    overlay.forget(1);
    run(32);
    expect(bars()).toHaveLength(0);
  });
});
