/**
 * PERF.hover-pick-prefilter follow-up (2026-12-03) - GameUI.tagHudTooltip writes the element's tooltip dataset
 * only when a value changed. The per-frame hover find (main.ts hoverWorldAt) tags the 3D canvas with the hovered
 * object's name every frame; the same name used to be written back to `data-ac-tooltip-text` and
 * `data-ac-tooltip-root` on every frame. Same DOM state and the same tooltipChanged notices as before.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { loadDomWindow, installDomGlobals, restoreDomGlobals } from './_harness/dom.js';

// eslint-disable-next-line @typescript-eslint/no-explicit-any
const domWindow: any = await loadDomWindow({ innerWidth: 1568, innerHeight: 775 });
const DOM_GLOBALS = ['window', 'document', 'localStorage', 'HTMLElement', 'HTMLCanvasElement', 'Node', 'Event', 'MouseEvent', 'MutationObserver', 'requestAnimationFrame', 'cancelAnimationFrame'] as const;

describe('GameUI.tagHudTooltip - writes only changed values', () => {
  const saved: Record<string, unknown> = {};
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  let tag: (this: any, el: HTMLElement, text: string | null | undefined, rootId?: number) => void;
  beforeAll(async () => {
    installDomGlobals(domWindow, DOM_GLOBALS, saved);
    const g = globalThis as Record<string, unknown>;
    if (typeof g.requestAnimationFrame !== 'function') { g.requestAnimationFrame = () => 0; g.cancelAnimationFrame = () => {}; }
    const mod = await import('../packages/renderer/src/ui/GameUI.js');
    tag = mod.GameUI.prototype.tagHudTooltip;
  });
  afterAll(() => { restoreDomGlobals(DOM_GLOBALS, saved); });

  it('repeating the same text and root writes nothing; a new text or root writes once and notifies on text', () => {
    const el = domWindow.document.createElement('canvas') as HTMLElement;
    const writes: string[] = [];
    const obs = new domWindow.MutationObserver((recs: MutationRecord[]) => { for (const r of recs) writes.push(r.attributeName!); });
    obs.observe(el, { attributes: true });
    const changed: HTMLElement[] = [];
    const ui = { ensureHudTooltipMachine: () => ({ tooltipChanged: (e: HTMLElement) => changed.push(e) }), clearHudTooltip: () => {} };
    const flush = (): string[] => { for (const r of obs.takeRecords()) writes.push(r.attributeName!); const w = writes.splice(0); return w; };

    tag.call(ui, el, 'Drudge Skulker', 0x10000395);
    expect(flush().sort()).toEqual(['data-ac-tooltip-root', 'data-ac-tooltip-text']);
    expect(changed.length).toBe(1);
    for (let f = 0; f < 30; f++) tag.call(ui, el, 'Drudge Skulker', 0x10000395); // the hover find, every frame
    expect(flush()).toEqual([]);
    expect(changed.length).toBe(1);
    expect(el.dataset.acTooltipText).toBe('Drudge Skulker');
    expect(el.dataset.acTooltipRoot).toBe((0x10000395).toString(16));

    tag.call(ui, el, 'Town Crier', 0x10000395);
    expect(flush()).toEqual(['data-ac-tooltip-text']);
    expect(changed.length).toBe(2);
    tag.call(ui, el, 'Town Crier', 0x10000001);
    expect(flush()).toEqual(['data-ac-tooltip-root']);
    expect(changed.length).toBe(2); // a root-only change never notified, before or after
    expect(el.dataset.acTooltipRoot).toBe('10000001');
    obs.disconnect();
  });
});
