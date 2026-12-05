/**
 * DreamWeave world pins: the augmentation rows. Clicking a row in Character Information's augmentation list opens the
 * add-pin popover for the row's NPC (the nearest one with coordinates when the row lists several); a row whose NPCs have no
 * coordinates, or any row while pins are off or outside DreamWeave, shows no pin cursor and does nothing. The popover host
 * is a spy, so each test reads the anchor and place the row asked for.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { findAugEntry } from '../packages/renderer/src/dreamweave/ui/charInfoAugs/augView.js';
import { mountAugList } from '../packages/renderer/src/dreamweave/ui/charInfoAugs/augPanel.js';
import type { AugNpc } from '../packages/renderer/src/dreamweave/ui/charInfoAugs/augTable.js';
import { nearestAugNpc, openAugNpcPopover } from '../packages/renderer/src/dreamweave/pins/pinAugNpc.ts';
import * as pinPopover from '../packages/renderer/src/dreamweave/pins/PinPopover.ts';
import { PIN_CURSOR } from '../packages/renderer/src/dreamweave/pins/pinCursor.ts';
import { loadDomWindow } from './_harness/dom.js';

vi.mock('../packages/renderer/src/dreamweave/pins/PinPopover.ts', async (orig) => ({ ...(await orig<typeof import('../packages/renderer/src/dreamweave/pins/PinPopover.ts')>()), openPinPopover: vi.fn() }));
const open = vi.mocked(pinPopover.openPinPopover);

const npc = (name: string, coords: string | null, approx?: boolean): AugNpc => ({ name, town: 't', coords, note: '', ...(approx ? { approx } : {}) });

describe('nearestAugNpc', () => {
  it('nearestAugNpc_picksNearest', () => {
    const a = npc('A', '21.0N, 69.2E');
    const b = npc('B', '82.4S, 93.5E');
    const c = npc('C', '27.2S, 100.8W');
    expect(nearestAugNpc([a, b, c], { ns: -80, ew: 90 })).toBe(b);
    expect(nearestAugNpc([a, b, c], { ns: 20, ew: 70 })).toBe(a);
    expect(nearestAugNpc([a, b, c], { ns: -27, ew: -100 })).toBe(c);
  });
  it('nearestAugNpc_skipsNullCoords', () => {
    const a = npc('A', null);
    const b = npc('B', '10.0N, 10.0E');
    expect(nearestAugNpc([a, b], { ns: 10, ew: 10 })).toBe(b);
    expect(nearestAugNpc([a, b], null)).toBe(b);
  });
  it('nearestAugNpc_allNull_null', () => {
    expect(nearestAugNpc([npc('A', null), npc('B', null)], { ns: 0, ew: 0 })).toBeNull();
    expect(nearestAugNpc([], null)).toBeNull();
  });
  it('nearestAugNpc_unknownViewer_firstWithCoords', () => {
    const b = npc('B', '10.0N, 10.0E');
    const c = npc('C', '20.0N, 20.0E');
    expect(nearestAugNpc([npc('A', null), b, c], null)).toBe(b);
  });
});

async function setup(deps: { pinnable?: () => boolean; withPin?: boolean; viewer?: { ns: number; ew: number } | null }) {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const win: any = await loadDomWindow({ innerWidth: 1000, innerHeight: 700 });
  const doc = win.document as Document;
  const handle = mountAugList({
    doc, prop: () => 0, retailLines: () => [], zIndex: '99999', width: 262,
    ...(deps.withPin === false ? {} : {
      pinNpc: openAugNpcPopover,
      isPinnable: deps.pinnable ?? (() => true),
      viewer: () => deps.viewer ?? null,
    }),
  });
  doc.body.appendChild(handle.el);
  const row = (id: number) => handle.el.querySelector(`[data-aug-id="${id}"]`) as HTMLElement;
  return { win, row, handle };
}

describe('augmentation rows', () => {
  beforeEach(() => { open.mockClear(); });

  it('augRow_click_opensPopover_withNpcNameLabel_andCoords', async () => {
    const { win, row } = await setup({ viewer: { ns: -27, ew: -100 } });
    // Aura of Valor lists four NPCs; the viewer stands beside Liam of Gelid
    const r = row(333);
    r.dispatchEvent(new win.MouseEvent('click', { bubbles: true }));
    expect(open).toHaveBeenCalledTimes(1);
    const [anchor, place] = open.mock.calls[0]!;
    expect(place).toEqual({ northSouth: -27.2, eastWest: -100.8, label: 'Liam of Gelid' });
    expect(Object.keys(anchor).sort()).toEqual(['height', 'left', 'top', 'width']);
  });

  it('augRow_click_anchorIsTheRowRect', async () => {
    const { win, row } = await setup({});
    const r = row(333);
    r.getBoundingClientRect = () => ({ left: 12, top: 34, width: 200, height: 16, right: 212, bottom: 50, x: 12, y: 34, toJSON: () => ({}) });
    r.dispatchEvent(new win.MouseEvent('click', { bubbles: true }));
    expect(open.mock.calls[0]![0]).toEqual({ left: 12, top: 34, width: 200, height: 16 });
  });

  it('augRow_pointerdown_doesNotOpen', async () => {
    const { win, row } = await setup({});
    row(333).dispatchEvent(new win.MouseEvent('pointerdown', { bubbles: true }));
    row(333).dispatchEvent(new win.MouseEvent('mousedown', { bubbles: true }));
    expect(open).not.toHaveBeenCalled();
  });

  it('augRow_approx_labelStaysNpcName_noTipPlace', async () => {
    const { win, row } = await setup({});
    const entry = findAugEntry(333)!;
    expect(entry.npcs.some((n) => n.approx)).toBe(true);
    // a viewer next to an approximate NPC: the label is the bare name
    const { win: w2, row: row2 } = await setup({ viewer: { ns: -27, ew: 48 } });
    row2(333).dispatchEvent(new w2.MouseEvent('click', { bubbles: true }));
    const place = open.mock.calls[0]![1];
    expect(place.label).toBe("Ka'hiri");
    expect(place.tipPlace).toBeUndefined();
    void win; void row;
  });

  it('augRow_nullCoords_noCursor_noPopover', async () => {
    const { win, row } = await setup({});
    const r = row(9064); // Fi's Lingering Casting: its only NPC has no coordinates
    r.dispatchEvent(new win.MouseEvent('mouseenter'));
    expect(r.style.cursor).not.toBe(PIN_CURSOR);
    r.dispatchEvent(new win.MouseEvent('click', { bubbles: true }));
    expect(open).not.toHaveBeenCalled();
  });

  it('augRow_withCoords_pinCursorOnHover', async () => {
    const { win, row } = await setup({});
    const r = row(333);
    r.dispatchEvent(new win.MouseEvent('mouseenter'));
    expect(r.style.cursor).toBe(PIN_CURSOR);
    r.dispatchEvent(new win.MouseEvent('mouseleave'));
    expect(r.style.cursor).not.toBe(PIN_CURSOR);
  });

  it('augRow_nonDreamWeave_noPinAction', async () => {
    const { win, row } = await setup({ withPin: false });
    const r = row(333);
    r.dispatchEvent(new win.MouseEvent('mouseenter'));
    r.dispatchEvent(new win.MouseEvent('click', { bubbles: true }));
    expect(r.style.cursor).not.toBe(PIN_CURSOR);
    expect(open).not.toHaveBeenCalled();
  });

  it('augRow_pinsOff_noCursor', async () => {
    const { win, row } = await setup({ pinnable: () => false });
    const r = row(333);
    r.dispatchEvent(new win.MouseEvent('mouseenter'));
    r.dispatchEvent(new win.MouseEvent('click', { bubbles: true }));
    expect(r.style.cursor).not.toBe(PIN_CURSOR);
    expect(open).not.toHaveBeenCalled();
  });
});
