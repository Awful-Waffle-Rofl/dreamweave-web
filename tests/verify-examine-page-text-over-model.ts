/**
 * The creature / character assess page's text draws over its 3D model (owner
 * ruling): a monster with 758,285 maximum health read "5/758285 (68 %)", the
 * leading digits under the model. The viewport 0x10000148 is lifted to
 * z-index 100+ (VISUAL.ui-owned-object-layers), and the stat rows, rendered
 * one template at a time, were isolated below it.
 */
// @vitest-environment happy-dom
import { describe, it, expect, beforeAll } from 'vitest';
import { existsSync } from 'node:fs';
import { DAT_PATHS, openDat } from './_harness/dat.js';
import { parseMasterProperty, setMasterPropertyTypes } from '../packages/dat-parser/src/file-types/LayoutDesc.js';
import { LayoutRenderer } from '../packages/renderer/src/ui/LayoutRenderer.js';
import { liftPageText, OWNED_OBJECT_Z_BASE } from '../packages/renderer/src/ui/LayoutPaintOrder.js';
import { GameUI } from '../packages/renderer/src/ui/GameUI.js';
import { CREATURE_EXAMINE_ELEMENTS } from '../packages/renderer/src/ui/examine/CreatureAppraisalText.js';

/**
 * The z-index `el` paints at among `top`'s descendants: that of the outermost
 * stacking context between the two (a z-index or an isolation), 0 with none.
 */
function paintsAt(el: HTMLElement, top: HTMLElement): number {
  let z = 0;
  for (let a: HTMLElement | null = el; a && a !== top; a = a.parentElement) {
    if (a.style.zIndex !== '') z = Number(a.style.zIndex);
    else if (a.style.isolation === 'isolate') z = 0;
  }
  return z;
}

const div = (parent: HTMLElement, style: Partial<CSSStyleDeclaration> = {}, cls = ''): HTMLElement => {
  const d = document.createElement('div');
  Object.assign(d.style, style);
  if (cls) d.className = cls;
  parent.appendChild(d);
  return d;
};

describe('liftPageText', () => {
  it('lifts a label out of an isolated row, over the model, and leaves other art where it was', () => {
    const page = document.createElement('div');
    const model = div(page, { zIndex: String(OWNED_OBJECT_Z_BASE) });
    const scrim = div(page);
    const row = div(div(page), { isolation: 'isolate' });
    const value = div(row);
    div(value, { zIndex: '5' }, 'layout-text');

    expect(paintsAt(value, page)).toBeLessThan(paintsAt(model, page));
    liftPageText(page);
    expect(paintsAt(value, page)).toBeGreaterThan(paintsAt(model, page));
    expect(scrim.style.zIndex).toBe('');
    expect(model.style.zIndex).toBe(String(OWNED_OBJECT_Z_BASE));
  });
});

const HAVE_DATS = existsSync(DAT_PATHS.portal) && existsSync(DAT_PATHS.local);

describe.skipIf(!HAVE_DATS)('the assess creature and character pages (layout 0x2100006b, DAT)', () => {
  const C = CREATURE_EXAMINE_ELEMENTS;
  let renderer: LayoutRenderer;
  beforeAll(() => {
    const portal = openDat(DAT_PATHS.portal);
    const lang = openDat(DAT_PATHS.local);
    setMasterPropertyTypes(parseMasterProperty(portal.getReader(0x39000001)));
    renderer = new LayoutRenderer(lang, { getTextureDataURL: () => null, getTextureDataURLWithAlpha: () => null } as never, null);
  });

  const stats = [{ label: 'Health', value: '519125/758285 (68 %)', color: 0 }, { label: 'Mana', value: '1234567/1234567 (100 %)', color: 0 }];
  const misc = [{ label: 'Armor', value: '100', color: 0 }];

  for (const [name, page] of [
    ['creature', { page: 'creature', headerPanel: C.creatureHeader, level: '220', stats, miscInfo: misc, creatureDisplayName: 'Tusker', allegianceName: 'Allegiance' }],
    ['character', { page: 'character', headerPanel: C.characterHeader, level: '220', stats, miscInfo: misc, heritage: 'Aluvian', title: 'Adventurer', playerKiller: 'Non-Player Killer', allegianceName: 'Allegiance' }],
  ] as const) {
    it(`every text on the ${name} page draws over the model`, () => {
      const host = document.body.appendChild(document.createElement('div'));
      const handle = renderer.render(0x2100006b, host, { subtreeElementId: 0x100005f2 })!;
      const ui = Object.create(GameUI.prototype);
      ui.layoutRenderer = renderer;
      ui.renderExaminePreview = () => {};
      ui.fillExamineCreaturePage(handle, page, true);

      const pageEl = handle.elements.get(C.page)!;
      const model = handle.elements.get(C.paperDoll)!;
      const modelZ = paintsAt(model, handle.root);
      expect(modelZ).toBeGreaterThanOrEqual(OWNED_OBJECT_Z_BASE);
      const labels = Array.from(pageEl.querySelectorAll<HTMLElement>('.layout-text'));
      expect(labels.map((l) => l.textContent)).toContain('519125/758285 (68 %)');
      for (const l of labels) expect(paintsAt(l, handle.root), l.textContent ?? '').toBeGreaterThan(modelZ);
      host.remove();
    });
  }
});
