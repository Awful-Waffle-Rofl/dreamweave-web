/**
 * Item popover controller on a simulated DOM with an injected clock and a fake appraisal sender: dwell, request, render;
 * a cache hit; a stale refresh; in-flight dedupe and the 4/s cap; the settings switch and the name tooltip; Shift;
 * the Examine-open rule; drag, blur and mouse-leave; the edition and era gate.
 *
 * Content is real: every reply goes through the shared fixtures (`aceAppraisal` -> the examine text builder -> the
 * popover model -> the view), only the host's closures (sender, clock, HUD scale) are fakes.
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { loadDomWindow } from './_harness/dom.js';
import { fixtureByName, itemAppraisalContext } from './_harness/itemPopoverFixtures.js';
import type { IdentifyResponseData } from '../packages/renderer/src/network/ServerMessageHandler.js';
import { resetEdition, setEdition } from '../packages/renderer/src/dreamweave/edition.js';
import { markItemPopoverCell, itemPopoverReplacesTooltip, type ItemPopoverSurface } from '../packages/renderer/src/dreamweave/ui/itemPopover/markCell.js';
import { ITEM_POPOVER_FAIL_AFTER_MS, ITEM_POPOVER_SHIFT_HINT, type ItemPopoverController } from '../packages/renderer/src/dreamweave/ui/itemPopover/ItemPopoverController.js';
import { maybeWireItemPopover, wireItemPopover } from '../packages/renderer/src/dreamweave/ui/itemPopover/wireItemPopover.js';
import { setItemPopoverDwellMs, setItemPopoverEnabled } from '../packages/renderer/src/dreamweave/ui/itemPopover/settings.js';

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Win = any;

function makeClock() {
  let t = 0; let seq = 0;
  const timers = new Map<number, { at: number; fn: () => void }>();
  return {
    now: () => t,
    schedule: (fn: () => void, ms: number): (() => void) => { const id = ++seq; timers.set(id, { at: t + ms, fn }); return () => { timers.delete(id); }; },
    advance(ms: number): void {
      const end = t + ms;
      for (;;) {
        let pick: number | null = null;
        for (const [id, tm] of timers) if (tm.at <= end && (pick === null || tm.at < timers.get(pick)!.at)) pick = id;
        if (pick === null) break;
        const tm = timers.get(pick)!;
        timers.delete(pick);
        t = tm.at;
        tm.fn();
      }
      t = end;
    },
    pending: () => timers.size,
  };
}

const SWORD = fixtureByName('melee sword');
const replyFor = (guid: number, f = SWORD): IdentifyResponseData => ({ ...f.data, guid });

interface Rig {
  win: Win; doc: Document; root: HTMLElement;
  clock: ReturnType<typeof makeClock>;
  sent: number[];
  ctl: ItemPopoverController;
  setCanRequest(v: boolean): void;
  cell(guid: number, surface?: ItemPopoverSurface): HTMLElement;
  move(el: Element, init?: { shiftKey?: boolean }): void;
  popover(): HTMLElement | null;
  /** Hover `el` for the whole dwell. */
  hover(el: Element): void;
}

async function makeRig(): Promise<Rig> {
  const win: Win = await loadDomWindow({ innerWidth: 1000, innerHeight: 800 });
  const doc = win.document as Document;
  const root = doc.createElement('div');
  doc.body.appendChild(root);
  const clock = makeClock();
  const sent: number[] = [];
  let canRequest = true;
  const ctl = wireItemPopover({
    host: { root, hudScale: () => 1, iconUrl: () => null },
    context: () => itemAppraisalContext(SWORD),
    item: (guid) => ({ title: `Item ${guid.toString(16)}` }),
    viewer: () => null,
    spellName: () => undefined,
    send: (g) => { sent.push(g); },
    canRequest: () => canRequest,
    win, doc, now: clock.now, schedule: clock.schedule,
  });
  const rig: Rig = {
    win, doc, root, clock, sent, ctl,
    setCanRequest: (v) => { canRequest = v; },
    cell(guid, surface = 'pack') {
      const c = doc.createElement('div') as HTMLElement;
      markItemPopoverCell(c, guid, surface);
      root.appendChild(c);
      return c;
    },
    move(el, init = {}) { el.dispatchEvent(new win.MouseEvent('pointermove', { bubbles: true, ...init })); },
    popover: () => doc.querySelector('.dw-item-popover') as HTMLElement | null,
    hover(el) { rig.move(el); clock.advance(250); },
  };
  return rig;
}

let rig: Rig;
beforeEach(async () => { setItemPopoverEnabled(true); setItemPopoverDwellMs(250); rig = await makeRig(); });
afterEach(() => { rig.ctl.dispose(); setItemPopoverEnabled(true); setItemPopoverDwellMs(250); resetEdition(); });

describe('item popover controller: dwell, request, render', () => {
  it('dwell_thenQuietRequest_thenSkeleton_thenRenderOnReply', () => {
    const c = rig.cell(0x80000010);
    rig.move(c);
    rig.clock.advance(249);
    expect(rig.popover()).toBeNull();
    expect(rig.sent).toEqual([]);
    rig.clock.advance(1);
    expect(rig.sent).toEqual([0x80000010]);
    expect(rig.popover()!.getAttribute('data-state')).toBe('loading');
    rig.ctl.onAppraisal(replyFor(0x80000010));
    const el = rig.popover()!;
    expect(el.getAttribute('data-state')).toBe('ready');
    expect(el.querySelector('.dwip-title')!.textContent).toBe('Item 80000010');
    expect(rig.doc.querySelectorAll('.dw-item-popover')).toHaveLength(1); // redrawn in place, not duplicated
  });

  it('dwell_runsFromEntry_notFromTheLastMove', () => {
    const c = rig.cell(0x80000010);
    rig.move(c);
    rig.clock.advance(200);
    rig.move(c); rig.move(c); // moving inside the cell
    rig.clock.advance(50);
    expect(rig.popover()).not.toBeNull();
  });

  it('cacheHit_rendersAtOnceWithoutARequest', () => {
    rig.ctl.onAppraisal(replyFor(0x80000010));
    rig.hover(rig.cell(0x80000010));
    expect(rig.popover()!.getAttribute('data-state')).toBe('ready');
    expect(rig.sent).toEqual([]);
  });

  it('staleEntry_rendersAtOnceAndRefreshes', () => {
    rig.ctl.onAppraisal(replyFor(0x80000010));
    rig.clock.advance(10_001);
    rig.hover(rig.cell(0x80000010));
    expect(rig.popover()!.getAttribute('data-state')).toBe('ready'); // shown at once from the stale reply
    expect(rig.sent).toEqual([0x80000010]);                          // and asked again
    rig.ctl.onAppraisal(replyFor(0x80000010));
    expect(rig.popover()!.getAttribute('data-state')).toBe('ready');
    rig.clock.advance(5000);
    expect(rig.sent).toEqual([0x80000010]);
  });

  it('inflightDedupe_twoCellsOfOneGuidSendOnce', () => {
    rig.hover(rig.cell(0x80000010, 'pack'));
    rig.move(rig.cell(0x80000011, 'pack')); // swap away and back inside the instant-swap window
    rig.move(rig.cell(0x80000010, 'trade'));
    expect(rig.sent).toEqual([0x80000010, 0x80000011]); // the second look at 0x80000010 found its request still in flight
  });

  it('rateCap_fourPerSecond_theFifthWaitsForASlot', () => {
    const cells = [1, 2, 3, 4, 5].map((i) => rig.cell(0x80000100 + i));
    rig.hover(cells[0]);
    for (const c of cells.slice(1)) { rig.clock.advance(10); rig.move(c); } // each swap is instant: within 300 ms of the last
    expect(rig.sent).toEqual([0x80000101, 0x80000102, 0x80000103, 0x80000104]);
    expect(rig.popover()!.getAttribute('data-state')).toBe('loading');
    rig.clock.advance(900); // the first request was at t=250, so its slot frees at t=1250; now t=1090
    expect(rig.sent).toHaveLength(4);
    rig.clock.advance(200);
    expect(rig.sent).toEqual([0x80000101, 0x80000102, 0x80000103, 0x80000104, 0x80000105]);
  });

  it('replyForAGuidNoLongerHovered_justFillsTheCache', () => {
    const a = rig.cell(0x80000010); const b = rig.cell(0x80000011);
    rig.hover(a);
    rig.move(b); // swap to b
    rig.ctl.onAppraisal(replyFor(0x80000010));
    expect(rig.popover()!.querySelector('.dwip-title')!.textContent).toBe('Item 80000011'); // still b's card, not a's reply
    expect(rig.popover()!.getAttribute('data-state')).toBe('loading');
    expect(rig.ctl.cache.get(0x80000010)).toBeDefined();
  });

  it('noReplyInTime_showsTheFailedState', () => {
    rig.hover(rig.cell(0x80000010));
    rig.clock.advance(ITEM_POPOVER_FAIL_AFTER_MS);
    expect(rig.popover()!.getAttribute('data-state')).toBe('failed');
  });

  it('cannotRequestAndNothingCached_showsTheTitleOnlyCard_andSendsNothing', () => {
    rig.setCanRequest(false);
    rig.hover(rig.cell(0x80000010));
    const el = rig.popover()!;
    expect(el.getAttribute('data-state')).toBe('failed'); // header only: the name tooltip is replaced, so the hover still answers
    expect(el.querySelector('.dwip-title')!.textContent).toBe('Item 80000010');
    expect(el.querySelector('.dwip-skel')).toBeNull();
    expect(rig.sent).toEqual([]);
    rig.clock.advance(ITEM_POPOVER_FAIL_AFTER_MS * 2);
    expect(rig.sent).toEqual([]); // and no later retry either
  });

  it('aCreatureReply_neverDrawsAnItemCard', () => {
    rig.hover(rig.cell(0x80000010));
    rig.ctl.onAppraisal({ ...replyFor(0x80000010), creatureProfile: {} as never });
    expect(rig.popover()).toBeNull();
  });

  it('reset_dropsTheCacheAndThePopover', () => {
    rig.ctl.onAppraisal(replyFor(0x80000010));
    rig.hover(rig.cell(0x80000010));
    rig.ctl.reset();
    expect(rig.popover()).toBeNull();
    expect(rig.ctl.cache.size()).toBe(0);
  });

  it('theCardIsPlacedBesideTheCellAndIsNotInteractive', () => {
    rig.ctl.onAppraisal(replyFor(0x80000010));
    rig.hover(rig.cell(0x80000010));
    const el = rig.popover()!;
    expect(el.style.left).not.toBe('');
    expect(el.style.top).not.toBe('');
    expect(el.parentElement).toBe(rig.doc.body);
    expect(rig.doc.getElementById('dw-item-popover-style')!.textContent).toContain('pointer-events:none');
  });
});

describe('item popover controller: the setting and the name tooltip', () => {
  it('disabled_noPopoverNoRequest_andTheNameTooltipIsNotReplaced', () => {
    const c = rig.cell(0x80000010);
    const plain = rig.doc.createElement('div') as HTMLElement;
    expect(itemPopoverReplacesTooltip(c)).toBe(true);
    expect(itemPopoverReplacesTooltip(plain)).toBe(false); // unmarked elements are never touched
    setItemPopoverEnabled(false);
    expect(itemPopoverReplacesTooltip(c)).toBe(false);
    rig.hover(c);
    expect(rig.popover()).toBeNull();
    expect(rig.sent).toEqual([]);
    setItemPopoverEnabled(true);
    expect(itemPopoverReplacesTooltip(c)).toBe(true);
    rig.hover(c);
    expect(rig.popover()).not.toBeNull();
  });

  it('disablingWhileShown_closesIt', () => {
    rig.hover(rig.cell(0x80000010));
    expect(rig.popover()).not.toBeNull();
    setItemPopoverEnabled(false);
    expect(rig.popover()).toBeNull();
  });

  it('dwellSlider_isLive', () => {
    const c = rig.cell(0x80000010);
    setItemPopoverDwellMs(600);
    rig.move(c);
    rig.clock.advance(599);
    expect(rig.popover()).toBeNull();
    rig.clock.advance(1);
    expect(rig.popover()).not.toBeNull();
  });
});

describe('item popover controller: Shift', () => {
  const DESC = "Increases the weapon's damage.";
  const open = () => {
    rig.ctl.onAppraisal(replyFor(0x80000010));
    rig.hover(rig.cell(0x80000010));
    return rig.popover()!;
  };

  it('shiftDownAndUp_toggleTheExpandedCard_andTheKeyIsNotConsumed', () => {
    const el = open();
    expect(el.textContent).not.toContain(DESC);
    expect(el.textContent).toContain(ITEM_POPOVER_SHIFT_HINT);
    const down = new rig.win.KeyboardEvent('keydown', { key: 'Shift', shiftKey: true, cancelable: true, bubbles: true });
    rig.win.dispatchEvent(down);
    expect(down.defaultPrevented).toBe(false);
    expect(rig.popover()!.textContent).toContain(DESC);
    expect(rig.popover()!.textContent).not.toContain(ITEM_POPOVER_SHIFT_HINT);
    rig.win.dispatchEvent(new rig.win.KeyboardEvent('keyup', { key: 'Shift', shiftKey: false }));
    expect(rig.popover()!.textContent).not.toContain(DESC);
  });

  it('windowBlur_clearsShiftAndHidesThePopover', () => {
    open();
    rig.win.dispatchEvent(new rig.win.KeyboardEvent('keydown', { key: 'Shift', shiftKey: true }));
    rig.win.dispatchEvent(new rig.win.Event('blur'));
    expect(rig.popover()).toBeNull();
    rig.move(rig.root.firstElementChild!); // re-arms after the normal dwell
    rig.clock.advance(250);
    expect(rig.popover()!.textContent).not.toContain(DESC); // Shift did not stay latched
  });

  it('theHoldingPointerMoveAlsoCarriesShift', () => {
    rig.ctl.onAppraisal(replyFor(0x80000010));
    const c = rig.cell(0x80000010);
    rig.move(c, { shiftKey: true });
    rig.clock.advance(250);
    expect(rig.popover()!.textContent).toContain(DESC);
  });
});

describe('item popover controller: hiding rules', () => {
  it('dragStart_hidesAndTheNextMoveRearms', () => {
    const c = rig.cell(0x80000010);
    rig.hover(c);
    expect(rig.popover()).not.toBeNull();
    rig.doc.dispatchEvent(new rig.win.Event('dragstart', { bubbles: true }));
    expect(rig.popover()).toBeNull();
    rig.move(c);
    rig.clock.advance(250);
    expect(rig.popover()).not.toBeNull();
  });

  it('aPressOnTheHud_hidesTheCard_andTheNextMoveRearms', () => {
    const c = rig.cell(0x80000010);
    rig.ctl.onAppraisal(replyFor(0x80000010));
    rig.hover(c);
    expect(rig.popover()).not.toBeNull();
    // A press whose target is any HUD element (the cell itself, or one a child handler would stop): capture sees it first.
    c.dispatchEvent(new rig.win.MouseEvent('pointerdown', { bubbles: true }));
    expect(rig.popover()).toBeNull();
    c.remove(); // the item was consumed: nothing is left to redraw the card
    rig.clock.advance(1000);
    expect(rig.popover()).toBeNull();
    const c2 = rig.cell(0x80000010);
    rig.move(c2);
    rig.clock.advance(250);
    expect(rig.popover()).not.toBeNull();
  });

  it('aPressWhoseHandlerStopsPropagation_stillHidesTheCard', () => {
    const c = rig.cell(0x80000010);
    c.addEventListener('pointerdown', (e) => e.stopPropagation());
    rig.ctl.onAppraisal(replyFor(0x80000010));
    rig.hover(c);
    c.dispatchEvent(new rig.win.MouseEvent('pointerdown', { bubbles: true }));
    expect(rig.popover()).toBeNull();
  });

  it('mouseLeavingTheWindow_hides', () => {
    rig.hover(rig.cell(0x80000010));
    rig.doc.documentElement.dispatchEvent(new rig.win.Event('mouseleave'));
    expect(rig.popover()).toBeNull();
  });

  it('pointerLeavingTheHud_orMovingOverANonItem_hides', () => {
    const c = rig.cell(0x80000010);
    rig.hover(c);
    rig.root.dispatchEvent(new rig.win.Event('pointerleave'));
    expect(rig.popover()).toBeNull();
    rig.hover(c);
    expect(rig.popover()).not.toBeNull();
    const other = rig.doc.createElement('div');
    rig.root.appendChild(other);
    rig.move(other);
    expect(rig.popover()).toBeNull();
  });

  it('examineOpened_hidesAndLatchesTheCell_butAnotherItemStillShows', () => {
    const a = rig.cell(0x80000010); const b = rig.cell(0x80000011);
    rig.hover(a);
    rig.ctl.examineOpened();
    expect(rig.popover()).toBeNull();
    rig.move(a); rig.clock.advance(2000);
    expect(rig.popover()).toBeNull(); // the same cell stays down until left and re-entered
    rig.move(b); rig.clock.advance(250);
    expect(rig.popover()).not.toBeNull(); // other items still show
  });

  it('theCardNeverOutlivesItsCell_aRebuiltCellOfTheSameItemKeepsItAnchored', () => {
    rig.ctl.onAppraisal(replyFor(0x80000010));
    const c = rig.cell(0x80000010);
    rig.hover(c);
    c.remove(); // the inventory redraw replaces the cell
    const twin = rig.cell(0x80000010);
    rig.ctl.onAppraisal(replyFor(0x80000010));
    expect(rig.popover()).not.toBeNull();
    twin.remove();
    rig.ctl.onAppraisal(replyFor(0x80000010));
    expect(rig.popover()).toBeNull(); // no cell left to anchor to
  });
});

describe('item popover wiring gate', () => {
  const deps = () => ({
    host: { root: rig.root, hudScale: () => 1, iconUrl: () => null },
    context: () => itemAppraisalContext(SWORD), item: () => ({ title: 't' }), viewer: () => null, spellName: () => undefined,
    send: () => {}, canRequest: () => true, win: rig.win, doc: rig.doc,
  });
  const DW = { edition: 'dreamweave', features: { automation: false, telemetry: false } } as never;
  const WEBAC = { edition: 'webac', features: { automation: true, telemetry: true } } as never;

  it('webac_orA1999Era_wiresNothing', () => {
    setEdition(WEBAC);
    expect(maybeWireItemPopover('eor', deps())).toBeNull();
    setEdition(DW);
    expect(maybeWireItemPopover('ac1999', deps())).toBeNull();
    // Nothing listened: a hover on a marked cell does nothing and the name tooltip is not replaced.
    const c = rig.cell(0x80000010);
    rig.ctl.dispose(); // the rig's own controller is gone; only the nulls above could have attached anything
    rig.hover(c);
    expect(rig.popover()).toBeNull();
    expect(itemPopoverReplacesTooltip(c)).toBe(false);
  });

  it('dreamweaveOnTheEorText_wiresAController', () => {
    setEdition(DW);
    const ctl = maybeWireItemPopover('eor', deps());
    expect(ctl).not.toBeNull();
    ctl!.dispose();
  });
});
