/**
 * DreamWeave Character Information augmentation list inside the real GameUI panel (happy-dom): the list sits
 * in the panel's own scrolling viewport under the retail text, the retail text loses its luminance and gem
 * lines, a property update redraws the list, and the upstream edition is untouched.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { acStringHash, registerStringTable } from '@ac/dat-parser/file-types/LayoutDesc.js';
import { resetEdition, setEdition } from '../packages/renderer/src/dreamweave/edition.js';
import { loadDomWindow } from './_harness/dom.js';

function tok(name: string, strings: string[]) {
  return { id: acStringHash(name), varNames: [], vars: [], strings, comments: [], unknown: 0 };
}
registerStringTable({
  id: 0x23000001, language: 1, unknown: 0,
  entries: [
    tok('ID_CharacterInfo_Mastery_Melee', ['Your melee mastery is ', '.\\n']),
    tok('ID_CharacterInfo_Luminance_Header', ['Luminance Augmentations:\\n\\n']),
    tok('ID_CharacterInfo_Luminance_Base_Damage', ['Aura of Valor. Your Damage Rating is increased by ', '.\\n\\n']),
    tok('ID_CharacterInfo_Augmentation_ExtraPackSlot', ['You have augmented your pack-carrying capacity.\\n\\n']),
    tok('ID_CharacterInfo_Load_None', ['You are not overburdened at this time.\\n']),
  ],
});

const DOM_GLOBALS = ['window', 'document', 'localStorage', 'HTMLElement', 'Node', 'Event', 'MouseEvent'] as const;
class NoopObserver { observe(): void {} unobserve(): void {} disconnect(): void {} takeRecords(): unknown[] { return []; } }

describe('Character Information panel, DreamWeave augmentation list (real GameUI)', () => {
  const saved: Record<string, unknown> = {};
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  let win: any;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  let ui: any;
  const values: Record<number, number> = { 354: 6, 333: 4, 229: 1 };
  let els = new Map<number, HTMLElement>();

  function open(): HTMLElement {
    els = new Map();
    ui.toggleCharacterInfoTextPanel();
    if (!els.has(0x1000011d)) ui.toggleCharacterInfoTextPanel(); // it was open from the last case: that toggle shut it
    return els.get(0x1000011d)!.querySelector('[data-char-info-body]') as HTMLElement;
  }

  /** The retail text's runs: the AC-font runs outside the augmentation list. */
  const retailRuns = (viewport: HTMLElement): Array<string | undefined> =>
    Array.from(viewport.querySelectorAll('[data-ac-run-text]'))
      .filter((e) => !e.closest('[data-char-info-augs]'))
      .map((e) => (e as HTMLElement).dataset.acRunText);

  beforeAll(async () => {
    win = await loadDomWindow({ innerWidth: 1600, innerHeight: 900 });
    const g = globalThis as Record<string, unknown>;
    for (const key of DOM_GLOBALS) { saved[key] = g[key]; g[key] = key === 'window' ? win : win[key]; }
    saved.MutationObserver = g.MutationObserver; saved.ResizeObserver = g.ResizeObserver;
    g.MutationObserver = NoopObserver; g.ResizeObserver = NoopObserver;
    const mod = await import('../packages/renderer/src/ui/GameUI.js');
    const container = win.document.createElement('div');
    win.document.body.appendChild(container);
    ui = new mod.GameUI(container);
    ui.layoutRenderer = {
      renderPanel: (_l: number, parent: HTMLElement, opts?: { closeButtonId?: number; onClose?: () => void }) => {
        const wrapper = win.document.createElement('div');
        const root = win.document.createElement('div');
        wrapper.appendChild(root); parent.appendChild(wrapper);
        for (const id of [0x1000011c, 0x1000011d, 0x1000011e, opts?.closeButtonId ?? 0x100000fc]) { const d = win.document.createElement('div'); root.appendChild(d); els.set(id, d); }
        els.get(opts?.closeButtonId ?? 0x100000fc)!.addEventListener('click', () => opts?.onClose?.());
        return { root, elements: els, descs: new Map(), setText() {}, setVisible() {}, close: () => wrapper.remove() };
      },
    };
    ui.characterInfoSource = () => ({ prop: (id: number) => values[id], attribute: () => 100, innateAttribute: () => 100, strength: 100 });
  });
  afterAll(() => {
    resetEdition();
    const g = globalThis as Record<string, unknown>;
    for (const key of [...DOM_GLOBALS, 'MutationObserver', 'ResizeObserver']) { if (saved[key] === undefined) delete g[key]; else g[key] = saved[key]; }
  });

  it('DreamWeave: list in the same viewport, retail text without luminance and gem lines, masteries kept', () => {
    setEdition({ edition: 'dreamweave', features: { automation: false, telemetry: false } } as never);
    const viewport = open();
    const texts = retailRuns(viewport);
    expect(texts).toContain('Your melee mastery is Daggers.');
    expect(texts.some((t) => t?.includes('Luminance Augmentations:'))).toBe(false);
    expect(texts.some((t) => t?.includes('Aura of Valor'))).toBe(false);
    expect(texts.some((t) => t?.includes('pack-carrying'))).toBe(false);
    const list = viewport.querySelector('[data-char-info-augs]') as HTMLElement;
    expect(list).toBeTruthy();
    expect(viewport.children[0]!.contains(list)).toBe(true);
    expect((list.querySelector('[data-aug-id="333"]') as HTMLElement).dataset.owned).toBe('1');
    expect((list.querySelector('[data-aug-id="334"]') as HTMLElement).dataset.owned).toBe('0');
  });

  it('a property update redraws the list and ignores ids it does not show', () => {
    setEdition({ edition: 'dreamweave', features: { automation: false, telemetry: false } } as never);
    const viewport = open();
    const row = () => viewport.querySelector('[data-aug-id="334"]') as HTMLElement;
    expect(row().dataset.owned).toBe('0');
    values[334] = 2;
    ui.charInfoAugPropertyChanged(5);
    expect(row().dataset.owned).toBe('0');
    ui.charInfoAugPropertyChanged(334);
    expect(row().dataset.owned).toBe('1');
    delete values[334];
  });

  it('the panel close button disposes the list: a later property update rebuilds nothing', () => {
    setEdition({ edition: 'dreamweave', features: { automation: false, telemetry: false } } as never);
    const viewport = open();
    expect(ui.charInfoAugList).not.toBeNull();
    const rows = viewport.querySelector('[data-char-info-augs]')!;
    const calls: number[] = [];
    const real = ui.renderACText.bind(ui);
    ui.renderACText = (...a: unknown[]) => { calls.push(1); return real(...a); };
    els.get(0x100000fc)!.click();
    expect(ui.charInfoAugList).toBeNull();
    ui.charInfoAugPropertyChanged(334);
    expect(calls.length).toBe(0);
    expect(rows.children.length).toBeGreaterThan(0); // the detached list was left alone
    ui.renderACText = real;
  });

  it('upstream edition: no list and the retail luminance and gem lines stay', () => {
    setEdition({ edition: 'webac', features: { automation: true, telemetry: true } } as never);
    const viewport = open();
    expect(viewport.querySelector('[data-char-info-augs]')).toBeNull();
    const texts = retailRuns(viewport);
    expect(texts.some((t) => t?.includes('Luminance Augmentations:'))).toBe(true);
    expect(texts.some((t) => t?.includes('pack-carrying'))).toBe(true);
    ui.charInfoAugPropertyChanged(333); // no list: nothing to redraw, and no throw
  });

  describe('Quest Stamps section', () => {
    const fakeSource = () => {
      const listeners = new Set<() => void>();
      const stamps = { ownCount: 1, accountTotal: 2, highWater: 2, enabled: true, rows: [] };
      return { listeners, src: { stamps: () => stamps, subscribe: (fn: () => void) => { listeners.add(fn); return () => { listeners.delete(fn); }; } } };
    };
    for (const mode of ['eor', 'ac1999'] as const) {
      it(`mounts in ${mode} mode and releases its listener on close`, () => {
        setEdition({ edition: 'dreamweave', features: { automation: false, telemetry: false } } as never);
        const { listeners, src } = fakeSource();
        ui.charInfoStampsSource = src;
        ui.characterInfoMode = mode;
        try {
          const viewport = open();
          expect(viewport.querySelector('[data-char-info-stamps]')).not.toBeNull();
          expect(listeners.size).toBe(1);
          els.get(0x100000fc)!.click();
          expect(listeners.size).toBe(0);
        } finally {
          ui.charInfoStampsSource = null;
          ui.characterInfoMode = 'eor';
        }
      });
    }
    it('upstream edition or no source: no section', () => {
      setEdition({ edition: 'webac', features: { automation: true, telemetry: true } } as never);
      const { listeners, src } = fakeSource();
      ui.charInfoStampsSource = src;
      try {
        expect(open().querySelector('[data-char-info-stamps]')).toBeNull();
        expect(listeners.size).toBe(0);
      } finally { ui.charInfoStampsSource = null; }
    });
  });
});
