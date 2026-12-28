/** DreamWeave world pins: the add-pin popover model, view (happy-dom) and pin cursor. */
import { afterEach, describe, expect, it } from 'vitest';
import { loadDomWindow } from './_harness/dom.js';
import { PinFlag, PinOp, type PinEntry, type PinRequestArgs } from '../packages/renderer/src/dreamweave/pins/pinWire.js';
import { PIN_COLORS, pinWorld } from '../packages/renderer/src/dreamweave/pins/pinPlacement.js';
import { PinStore } from '../packages/renderer/src/dreamweave/pins/pinStore.js';
import type { PinFeed } from '../packages/renderer/src/dreamweave/pins/pinFeed.js';
import { pinPopoverPlacement, pinPopoverSlots } from '../packages/renderer/src/dreamweave/pins/pinPopoverModel.js';
import {
  PIN_POPOVER_ROOT_ID, closePinPopover, installPinPopover, openPinPopover,
} from '../packages/renderer/src/dreamweave/pins/PinPopover.js';
import { PIN_CURSOR, setPinCursor } from '../packages/renderer/src/dreamweave/pins/pinCursor.js';
import { ZLayer, zLayer } from '../packages/renderer/src/ui/ZIndexRegistry.js';

function pin(over: Partial<PinEntry> = {}): PinEntry {
  return { slot: 1, flags: 0, cellId: 0xa9b40001, x: 100, y: 100, z: 50, realmId: 0, label: 'Camp', place: '', ...over };
}
function viewerFor(e: PinEntry, east: number, north: number) {
  const w = pinWorld(e);
  return { x: w.x - east, y: w.y, z: w.z - north };
}
const ORIGIN = { x: 0, y: 0, z: 0 };

describe('pinPopoverSlots', () => {
  it('slots_states', () => {
    const used = pin({ slot: 2, label: 'Mosswart camp' });
    const quest = pin({ slot: 4, flags: PinFlag.Quest, label: 'Ruins of Tirethas' });
    const v = viewerFor(used, 640, 0);
    const s = pinPopoverSlots([used, quest], null, v, false);
    expect(s.map((x) => x.state)).toEqual(['empty', 'used', 'empty', 'quest', 'empty']);
    expect(s.map((x) => x.color)).toEqual([...PIN_COLORS]);
    expect(s[0].tip).toBe('1 - pin here');
    expect(s[1].tip).toBe('2 Mosswart camp - 640 m E');
    expect(s[3].tip).toBe('Ruins of Tirethas - quest pin');
    const armed = pinPopoverSlots([used, quest], 2, v, false);
    expect(armed[1]).toMatchObject({ state: 'armed', tip: 'Move Mosswart camp here?' });
    // arming a quest or an empty slot does nothing
    expect(pinPopoverSlots([used, quest], 4, v, false)[3].state).toBe('quest');
    expect(pinPopoverSlots([used, quest], 3, v, false)[2].state).toBe('empty');
  });
});

describe('pinPopoverPlacement', () => {
  const bar = { w: 200, h: 50 };
  const screen = { w: 1000, h: 800 };
  it('placement_above_whenRoom', () => {
    const a = { left: 400, top: 300, width: 60, height: 14 };
    const p = pinPopoverPlacement(a, bar, screen);
    expect(p.below).toBe(false);
    expect(p.y + bar.h).toBeLessThanOrEqual(a.top);
  });
  it('placement_below_nearTop', () => {
    const a = { left: 400, top: 20, width: 60, height: 14 };
    const p = pinPopoverPlacement(a, bar, screen);
    expect(p.below).toBe(true);
    expect(p.y).toBeGreaterThanOrEqual(a.top + a.height);
  });
  it('placement_clampedHorizontally', () => {
    const left = { left: 2, top: 300, width: 20, height: 14 };
    const pl = pinPopoverPlacement(left, bar, screen);
    expect(pl.x).toBeGreaterThanOrEqual(0);
    expect(pl.pointerX).toBeGreaterThanOrEqual(0);
    expect(pl.pointerX).toBe(14); // as near the anchor as the bar's rounded end allows
    const right = { left: 990, top: 300, width: 8, height: 14 };
    const pr = pinPopoverPlacement(right, bar, screen);
    expect(pr.x + bar.w).toBeLessThanOrEqual(screen.w);
    expect(pr.pointerX).toBe(bar.w - 14);
    // an unclamped anchor is aimed at exactly
    const mid = pinPopoverPlacement({ left: 400, top: 300, width: 60, height: 14 }, bar, screen);
    expect(mid.x + mid.pointerX).toBe(430);
  });
});

describe('PinPopover DOM', () => {
  const docs: Document[] = [];
  afterEach(() => {
    closePinPopover();
    for (const d of docs) (d.activeElement as HTMLElement | null)?.blur?.();
    docs.length = 0;
  });

  async function make(entries: PinEntry[] = []) {
    const win = await loadDomWindow();
    const doc: Document = win.document;
    docs.push(doc);
    const store = new PinStore();
    store.apply({ kind: 'snapshot', serverNowUnix: 0, entries });
    const requests: PinRequestArgs[] = [];
    const feed = { request: (r: PinRequestArgs) => { requests.push(r); } } as unknown as PinFeed;
    installPinPopover({ store, feed, viewer: () => ({ pos: ORIGIN, inDungeon: false }), root: doc.body });
    const anchor = { left: 400, top: 300, width: 60, height: 14 };
    const place = { northSouth: 12.3, eastWest: -45.6, label: 'Fiun' };
    const root = () => doc.getElementById(PIN_POPOVER_ROOT_ID);
    const circle = (n: number) => doc.querySelector(`#${PIN_POPOVER_ROOT_ID} [data-slot="${n}"]`) as HTMLElement;
    const click = (el: Element) => el.dispatchEvent(new win.MouseEvent('click', { bubbles: true }));
    return { win, doc, store, requests, anchor, place, root, circle, click };
  }

  it('empty_click_sendsSetMapWithSlot_andCloses', async () => {
    const t = await make();
    openPinPopover(t.anchor, t.place);
    expect(t.root()!.querySelectorAll('[data-slot]')).toHaveLength(5);
    t.click(t.circle(3));
    expect(t.requests).toEqual([{ op: PinOp.SetMap, slot: 3, northSouth: 12.3, eastWest: -45.6, label: 'Fiun' }]);
    expect(t.root()).toBeNull();
  });

  it('used_firstClickArms_secondSends', async () => {
    const t = await make([pin({ slot: 2, label: 'Mosswart camp' })]);
    openPinPopover(t.anchor, t.place);
    t.click(t.circle(2));
    expect(t.requests).toHaveLength(0);
    expect(t.circle(2).dataset.state).toBe('armed');
    expect(t.circle(2).textContent).toBe('↺');
    expect(t.root()!.querySelector('.dwpp-tip')!.textContent).toBe('Move Mosswart camp here?');
    t.click(t.circle(2));
    expect(t.requests).toEqual([{ op: PinOp.SetMap, slot: 2, northSouth: 12.3, eastWest: -45.6, label: 'Fiun' }]);
    expect(t.root()).toBeNull();
  });

  it('used_armThenOtherClick_disarms', async () => {
    const t = await make([pin({ slot: 2 }), pin({ slot: 4, flags: PinFlag.Quest })]);
    openPinPopover(t.anchor, t.place);
    t.click(t.circle(2));
    t.click(t.circle(4)); // a quest circle: no request, but it disarms
    expect(t.circle(2).dataset.state).toBe('used');
    t.click(t.circle(2));
    t.click(t.root()!); // the bar itself
    expect(t.circle(2).dataset.state).toBe('used');
    expect(t.requests).toHaveLength(0);
  });

  it('quest_disabled_noRequest', async () => {
    const t = await make([pin({ slot: 4, flags: PinFlag.Quest })]);
    openPinPopover(t.anchor, t.place);
    t.click(t.circle(4));
    t.click(t.circle(4));
    expect(t.requests).toHaveLength(0);
    expect(t.root()).not.toBeNull();
  });

  it('escape_and_outsideClick_close', async () => {
    const t = await make();
    openPinPopover(t.anchor, t.place);
    t.doc.dispatchEvent(new t.win.KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    expect(t.root()).toBeNull();
    openPinPopover(t.anchor, t.place);
    t.doc.body.dispatchEvent(new t.win.MouseEvent('mousedown', { bubbles: true }));
    expect(t.root()).toBeNull();
    openPinPopover(t.anchor, t.place);
    t.circle(1).dispatchEvent(new t.win.MouseEvent('mousedown', { bubbles: true }));
    expect(t.root()).not.toBeNull();
    expect(t.requests).toHaveLength(0);
  });

  it('doubleClickEmpty_oneRequest', async () => {
    const t = await make();
    openPinPopover(t.anchor, t.place);
    const c = t.circle(5);
    t.click(c);
    t.click(c); // the same, now detached, element
    expect(t.requests).toHaveLength(1);
  });

  it('storeChangeWhileOpen_rerenders_and_disarmsQuest', async () => {
    const t = await make([pin({ slot: 3, label: 'Mine' })]);
    openPinPopover(t.anchor, t.place);
    t.click(t.circle(3));
    expect(t.circle(3).dataset.state).toBe('armed');
    t.store.apply({ kind: 'snapshot', serverNowUnix: 0, entries: [pin({ slot: 3, flags: PinFlag.Quest, label: 'Q' }), pin({ slot: 1 })] });
    expect(t.circle(3).dataset.state).toBe('quest');
    expect(t.circle(1).dataset.state).toBe('used');
    // (no click on the quest circle here: that would disarm by itself and hide a missing disarm in the view)
    // the quest pin goes and a player pin lands on slot 3: the old arming must NOT come back
    t.store.apply({ kind: 'snapshot', serverNowUnix: 0, entries: [pin({ slot: 3, label: 'New' })] });
    expect(t.circle(3).dataset.state).toBe('used');
    t.click(t.circle(3));
    expect(t.requests).toHaveLength(0); // one click arms, it does not send
    expect(t.circle(3).dataset.state).toBe('armed');
    t.store.apply({ kind: 'disabled', serverNowUnix: 0, entries: [] });
    expect(t.root()).toBeNull();
  });

  it('storeChange_clearedThenRefilled_doesNotKeepArming', async () => {
    const t = await make([pin({ slot: 3, label: 'Mine' })]);
    openPinPopover(t.anchor, t.place);
    t.click(t.circle(3));
    expect(t.circle(3).dataset.state).toBe('armed');
    t.store.apply({ kind: 'snapshot', serverNowUnix: 0, entries: [] });
    expect(t.circle(3).dataset.state).toBe('empty');
    t.store.apply({ kind: 'snapshot', serverNowUnix: 0, entries: [pin({ slot: 3, label: 'Other' })] });
    expect(t.circle(3).dataset.state).toBe('used');
    t.click(t.circle(3));
    expect(t.requests).toHaveLength(0);
    expect(t.circle(3).dataset.state).toBe('armed');
  });

  it('armThenOtherUsed_armsTheNew_armThenEmpty_sendsToEmpty', async () => {
    const t = await make([pin({ slot: 2, label: 'A' }), pin({ slot: 4, label: 'B' })]);
    openPinPopover(t.anchor, t.place);
    t.click(t.circle(2));
    t.click(t.circle(4));
    expect(t.circle(2).dataset.state).toBe('used');
    expect(t.circle(4).dataset.state).toBe('armed');
    expect(t.requests).toHaveLength(0);
    t.click(t.circle(5));
    expect(t.requests).toEqual([{ op: PinOp.SetMap, slot: 5, northSouth: 12.3, eastWest: -45.6, label: 'Fiun' }]);
    expect(t.root()).toBeNull();
  });

  it('cleanup_listenersPairUp_andStoreSubscriptionReleased', async () => {
    const t = await make();
    const added: string[] = [];
    const removed: string[] = [];
    const add = t.doc.addEventListener.bind(t.doc);
    const rem = t.doc.removeEventListener.bind(t.doc);
    t.doc.addEventListener = ((type: string, ...r: unknown[]) => { added.push(type); return (add as (...a: unknown[]) => void)(type, ...r); }) as typeof t.doc.addEventListener;
    t.doc.removeEventListener = ((type: string, ...r: unknown[]) => { removed.push(type); return (rem as (...a: unknown[]) => void)(type, ...r); }) as typeof t.doc.removeEventListener;
    let live = 0;
    const sub = t.store.subscribe.bind(t.store);
    t.store.subscribe = (fn: () => void) => { live++; const un = sub(fn); return () => { live--; un(); }; };
    for (let i = 0; i < 3; i++) {
      openPinPopover(t.anchor, t.place);
      expect(live).toBe(1);
      closePinPopover();
      expect(live).toBe(0);
    }
    expect(added.length).toBeGreaterThan(0);
    expect([...added].sort()).toEqual([...removed].sort());
    openPinPopover(t.anchor, t.place); // re-open closes the previous bar first
    openPinPopover(t.anchor, t.place);
    expect(live).toBe(1);
  });

  it('tip_flipsWhenItWouldClipAtTheTop_andStaysOnScreenHorizontally', async () => {
    const t = await make([pin({ slot: 1, label: 'x'.repeat(32) })]);
    // 70 px from the top: the bar opens above (y = 70 - 61 = 9) but a tip above it would start above y = 0
    openPinPopover({ left: 2, top: 70, width: 20, height: 14 }, t.place);
    t.click(t.circle(1)); // arms: the armed tip shows
    const tip = t.root()!.querySelector('.dwpp-tip') as HTMLElement;
    expect(tip.style.display).not.toBe('none');
    expect(tip.style.top).not.toBe('');
    expect(tip.style.bottom).toBe('');
    const bar = t.root()!;
    const barLeft = parseFloat(bar.style.left);
    const absLeft = barLeft + 1 + parseFloat(tip.style.left);
    expect(absLeft).toBeGreaterThanOrEqual(4);
    // with room above, the tip stays above
    closePinPopover();
    openPinPopover({ left: 400, top: 300, width: 20, height: 14 }, t.place);
    t.click(t.circle(1));
    const tip2 = t.root()!.querySelector('.dwpp-tip') as HTMLElement;
    expect(tip2.style.bottom).not.toBe('');
  });

  it('escape_isConsumed', async () => {
    const t = await make();
    openPinPopover(t.anchor, t.place);
    let reached = 0;
    t.doc.body.addEventListener('keydown', () => { reached++; });
    const ev = new t.win.KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true });
    t.doc.body.dispatchEvent(ev);
    expect(t.root()).toBeNull();
    expect(ev.defaultPrevented).toBe(true);
    expect(reached).toBe(0);
    // with no popover open, Escape is left alone
    const ev2 = new t.win.KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true });
    t.doc.body.dispatchEvent(ev2);
    expect(ev2.defaultPrevented).toBe(false);
    expect(reached).toBe(1);
  });

  it('tip_usesTextContent', async () => {
    const t = await make([pin({ slot: 2, label: '<img src=x onerror=alert(1)>' })]);
    openPinPopover(t.anchor, t.place);
    t.circle(2).dispatchEvent(new t.win.MouseEvent('mouseenter'));
    const tip = t.root()!.querySelector('.dwpp-tip')!;
    expect(tip.textContent).toContain('<img src=x onerror=alert(1)>');
    expect(t.root()!.querySelector('img')).toBeNull();
  });

  it('zLayer_contextMenu', async () => {
    const t = await make();
    openPinPopover(t.anchor, t.place);
    expect(t.root()!.style.zIndex).toBe(zLayer(ZLayer.CONTEXT_MENU));
  });

  it('pinsOff_opensNothing', async () => {
    const t = await make();
    t.store.apply({ kind: 'disabled', serverNowUnix: 0, entries: [] });
    openPinPopover(t.anchor, t.place);
    expect(t.root()).toBeNull();
  });
});

describe('pin cursor', () => {
  it('pinCursor_isUrlWithHotspot', () => {
    expect(PIN_CURSOR).toMatch(/^url\("data:image\/svg\+xml,.+"\) 11 29, pointer$/);
  });
  it('setPinCursor_off_restores', async () => {
    const win = await loadDomWindow();
    const el = win.document.createElement('div') as HTMLElement;
    el.style.cursor = 'crosshair';
    setPinCursor(el, true);
    expect(el.style.cursor).not.toBe('crosshair');
    setPinCursor(el, true);
    setPinCursor(el, false);
    expect(el.style.cursor).toBe('crosshair');
  });
});
