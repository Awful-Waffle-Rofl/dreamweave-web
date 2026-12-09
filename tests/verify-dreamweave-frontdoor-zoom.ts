/**
 * DreamWeave front door: the browser-zoom warning. The pure estimate and the "is this a zoom step" filter, and the
 * line on the Start and Character select screens (appears when zoomed, follows `resize`, gone on dispose).
 */
import { afterEach, describe, expect, it } from 'vitest';
import { loadDomWindow } from './_harness/dom.js';
import { estimateZoom, isZoomed } from '../packages/renderer/src/dreamweave/frontdoor/zoomCheck.js';
import { ZOOM_COPY } from '../packages/renderer/src/dreamweave/frontdoor/copy.js';
import { createFrontDoor, instantClock } from '../packages/renderer/src/dreamweave/frontdoor/frontDoor.js';
import { createSelectView } from '../packages/renderer/src/dreamweave/frontdoor/select/selectView.js';
import { initialState } from '../packages/renderer/src/dreamweave/frontdoor/state.js';
import type { FilesClientLike } from '../packages/renderer/src/dreamweave/frontdoor/filesFlow.js';
import { resetEdition } from '../packages/renderer/src/dreamweave/edition.js';
import { resetReturnWiring } from '../packages/renderer/src/dreamweave/return/wiring.js';

afterEach(() => { resetReturnWiring(); resetEdition(); });

const SEL = '[data-dw-test="zoom-warning"]';
const EXACT = 'Your browser zoom is not 100%, so game text will look blurry. Press Ctrl+0 (Cmd+0 on Mac) to reset it.';

describe('estimateZoom / isZoomed', () => {
  it('estimates outer / inner and gives null for anything unusable', () => {
    expect(estimateZoom({ outerWidth: 1920, innerWidth: 1920 })).toBe(1);
    expect(estimateZoom({ outerWidth: 1920, innerWidth: 1745 })).toBeCloseTo(1.1003, 3);
    for (const bad of [{ outerWidth: 0, innerWidth: 1000 }, { outerWidth: 1000, innerWidth: 0 }, {}, { outerWidth: NaN, innerWidth: 900 }, { outerWidth: 900, innerWidth: Infinity }]) {
      expect(estimateZoom(bad)).toBeNull();
    }
  });
  it('flags a standard zoom step and nothing else', () => {
    expect(isZoomed(1)).toBe(false);
    expect(isZoomed(1.04)).toBe(false); // under 5% off 100%
    for (const z of [1.1, 1.25, 0.9, 0.8, 1.5, 2, 0.5, 0.25, 5]) expect(isZoomed(z)).toBe(true);
    expect(isZoomed(1.105)).toBe(true); // rounding of integer pixel widths
    expect(isZoomed(1.12)).toBe(false);
    expect(isZoomed(1.37)).toBe(false); // docked devtools or a side panel: an arbitrary ratio
    // boundary pins at tolerance 0.015 (+1e-9) and the 5% gate
    for (const z of [0.93, 0.95, 1.05, 1.08, 1.13]) expect(isZoomed(z)).toBe(false);
    for (const z of [1.235, 1.265]) expect(isZoomed(z)).toBe(true);
    expect(isZoomed(null)).toBe(false);
    expect(isZoomed(NaN)).toBe(false);
    expect(isZoomed(0)).toBe(false);
  });
});

function zoom(win: any, outer: number, inner: number): void { // eslint-disable-line @typescript-eslint/no-explicit-any
  win.outerWidth = outer; win.innerWidth = inner;
  win.dispatchEvent(new win.Event('resize'));
}

async function startRig(outer: number, inner: number) {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const win: any = await loadDomWindow({ innerWidth: inner, innerHeight: 900 });
  win.outerWidth = outer;
  const doc = win.document as Document;
  const door = createFrontDoor({
    doc, clock: instantClock(),
    account: { server: 'dreamweave', bridgeUrl: 'wss://relay.test/relay', welcomeDelayMs: 0, list: async () => { throw new Error('unused'); }, save: async () => undefined, getStored: async () => null },
    files: { client: () => ({}) as unknown as FilesClientLike, pick: async () => [] },
    prefill: async () => null,
  });
  await new Promise<void>((r) => setTimeout(r, 0));
  return { win, doc, door, line: () => doc.querySelector<HTMLElement>(SEL) };
}

describe('the Start view', () => {
  it('shows the exact line when zoomed, and hides it when not', async () => {
    const z = await startRig(1408, 1280); // 110%
    expect(z.line()).not.toBeNull();
    expect(z.line()!.textContent).toBe(EXACT);
    expect(ZOOM_COPY.warning).toBe(EXACT);
    const n = await startRig(1280, 1280);
    expect(n.line()).toBeNull();
  });
  it('follows a resize: zoom back to 100% hides it, zooming again shows it', async () => {
    const r = await startRig(1408, 1280);
    expect(r.line()).not.toBeNull();
    zoom(r.win, 1280, 1280);
    expect(r.line()).toBeNull();
    zoom(r.win, 1600, 1280); // 125%
    expect(r.line()).not.toBeNull();
  });
  it('ignores an arbitrary ratio (docked devtools)', async () => {
    const r = await startRig(1280, 1280);
    zoom(r.win, 1280, 934); // 1.37
    expect(r.line()).toBeNull();
  });
});

async function selectRig(outer: number, inner: number) {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const win: any = await loadDomWindow({ innerWidth: inner, innerHeight: 900 });
  win.outerWidth = outer;
  const doc = win.document as Document;
  const view = createSelectView({ doc, win, play: () => undefined, cancelPlay: () => undefined, memory: { get: () => null, set: () => undefined } as never });
  doc.body.append(view.el);
  view.update(initialState());
  return { win, view, line: () => view.el.querySelector<HTMLElement>(SEL) };
}

describe('the Character select view', () => {
  it('shows the line when zoomed and not otherwise', async () => {
    const z = await selectRig(1408, 1280);
    expect(z.line()).not.toBeNull();
    expect(z.line()!.textContent).toBe(EXACT);
    const n = await selectRig(1280, 1280);
    expect(n.line()).toBeNull();
  });
  it('disappears after a resize back to 100%', async () => {
    const r = await selectRig(1408, 1280);
    expect(r.line()).not.toBeNull();
    zoom(r.win, 1280, 1280);
    expect(r.line()).toBeNull();
  });
  it('stops listening once disposed', async () => {
    const r = await selectRig(1280, 1280);
    r.view.dispose?.();
    zoom(r.win, 1408, 1280);
    expect(r.line()).toBeNull();
  });
});

// -------------------------------------------------------------------------
// Listener balance, repeat updates, the creator, and the live-region holder.

function counted(win: any) { // eslint-disable-line @typescript-eslint/no-explicit-any
  const c = { added: 0, removed: 0 };
  const add = win.addEventListener.bind(win), rem = win.removeEventListener.bind(win);
  win.addEventListener = (t: string, ...a: unknown[]) => { if (t === 'resize') c.added++; return add(t, ...a); };
  win.removeEventListener = (t: string, ...a: unknown[]) => { if (t === 'resize') c.removed++; return rem(t, ...a); };
  return c;
}
async function doorRig() {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const win: any = await loadDomWindow({ innerWidth: 1280, innerHeight: 900 });
  win.outerWidth = 1408;
  const c = counted(win);
  const doc = win.document as Document;
  const door = createFrontDoor({
    doc, clock: instantClock(),
    account: { server: 'dreamweave', bridgeUrl: 'wss://relay.test/relay', welcomeDelayMs: 0, list: async () => { throw new Error('unused'); }, save: async () => undefined, getStored: async () => null },
    files: { client: () => ({}) as unknown as FilesClientLike, pick: async () => [] },
    creator: { loadCatalog: async () => ({ ok: false as const, error: 'x', unreachable: true }), create: async () => { throw new Error('unused'); }, createPreview: () => null, random: { rand: () => 0.5, roll: () => 0 }, warn: () => undefined },
    prefill: async () => null,
  });
  await new Promise<void>((r) => setTimeout(r, 0));
  return { win, doc, door, c, lines: () => doc.querySelectorAll(SEL).length };
}

describe('lifecycle', () => {
  it('the Start view removes its resize listener when the door moves on (and again on dispose)', async () => {
    const r = await doorRig();
    const startAdds = r.c.added;
    expect(startAdds).toBeGreaterThan(0);
    r.door.show('creator');
    r.door.dispose();
    expect(r.c.removed).toBe(r.c.added);
  });
  it('start -> select -> creator -> select leaves the listeners balanced and one line at most', async () => {
    const r = await doorRig();
    expect(r.lines()).toBe(1);
    r.door.show('character'); await new Promise<void>((x) => setTimeout(x, 0));
    expect(r.lines()).toBe(1);
    r.door.show('creator'); await new Promise<void>((x) => setTimeout(x, 0));
    expect(r.lines()).toBe(0); // the creator never shows it
    r.door.show('character'); await new Promise<void>((x) => setTimeout(x, 0));
    expect(r.lines()).toBe(1);
    r.door.dispose();
    expect(r.c.removed).toBe(r.c.added);
  });
  it('repeated update() does not duplicate the line', async () => {
    const r = await selectRig(1408, 1280);
    for (let i = 0; i < 3; i++) r.view.update(initialState());
    expect(r.view.el.querySelectorAll(SEL).length).toBe(1);
  });
  it('the holder is a permanent role=status region; the line inside it is plain text', async () => {
    const r = await selectRig(1280, 1280);
    const slot = r.view.el.querySelector<HTMLElement>('.dwfd-zoom-slot')!;
    expect(slot.getAttribute('role')).toBe('status');
    expect(slot.childElementCount).toBe(0);
    zoom(r.win, 1408, 1280);
    expect(r.view.el.querySelector('.dwfd-zoom-slot')).toBe(slot); // same node, now filled
    expect(slot.textContent).toBe(EXACT);
    expect(r.line()!.hasAttribute('role')).toBe(false);
  });
});
