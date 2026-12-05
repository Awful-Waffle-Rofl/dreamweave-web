/**
 * DreamWeave Character Information augmentation list: the table, the view model, the retail-text option
 * (golden values taken from origin/main's buildCharacterInfoReport before the option existed), the
 * tooltip content and the fold toggle (happy-dom).
 */
import { beforeEach, describe, expect, it } from 'vitest';
import { acStringHash, registerStringTable } from '@ac/dat-parser/file-types/LayoutDesc.js';
import { buildCharacterInfoReport, type CharacterInfoSource } from '@ac/renderer/ui/CharacterInfoReport.js';
import { AUG_GROUPS } from '../packages/renderer/src/dreamweave/ui/charInfoAugs/augTable.js';
import {
  AUG_COLORS, augCountText, augStatus, buildAugSections, buildAugTooltip, findAugEntry, resetAugFolds, toggleAugGroup,
} from '../packages/renderer/src/dreamweave/ui/charInfoAugs/augView.js';
import { clampTooltipPosition, fitText, mountAugList } from '../packages/renderer/src/dreamweave/ui/charInfoAugs/augPanel.js';
import { AUG_IDS, characterInfoAugLines, charInfoAugsApply, isAugPropertyId } from '../packages/renderer/src/dreamweave/ui/charInfoAugs/index.js';
import { loadDomWindow } from './_harness/dom.js';

function tok(name: string, strings: string[]) {
  return { id: acStringHash(name), varNames: [], vars: [], strings, comments: [], unknown: 0 };
}
registerStringTable({
  id: 0x23000001, language: 1, unknown: 0,
  entries: [
    tok('ID_CharacterInfo_Played', ['You have played for ', '.\\n']),
    tok('ID_CharacterInfo_Deaths_One', ['You have died only once!\\n']),
    tok('ID_CharacterInfo_Innates', ['Innate Strength: ', '\\nInnate Endurance: ', '\\nInnate Coordination: ', '\\nInnate Quickness: ', '\\nInnate Focus: ', '\\nInnate Self: ', '\\n']),
    tok('ID_CharacterInfo_Resists', ['Natural Resistances: ', '\\nDrain Resistances: ', '\\nRegeneration Bonus: ', '\\n']),
    tok('ID_CharacterInfo_Chess', ['Chess Rank: ', '\\n']),
    tok('ID_CharacterInfo_Mastery_Melee', ['Your melee mastery is ', '.\\n']),
    tok('ID_CharacterInfo_Luminance_Header', ['Luminance Augmentations:\\n\\n']),
    tok('ID_CharacterInfo_Luminance_Base_Damage', ['Aura of Valor. Your Damage Rating is increased by ', '.\\n\\n']),
    tok('ID_CharacterInfo_Luminance_Spec_Damage', ['Aura of Destruction. Your Seer grants you an increase to Damage Rating of ', '.\\n\\n']),
    tok('ID_CharacterInfo_Luminance_Base_Skilled_Craft', ['Aura of the Craftsman. Your trade skills are increased by ', '.\\n\\n']),
    tok('ID_CharacterInfo_Augmentation_Attribute_Strength', ['You have augmented your Innate Strength ', ' {time[1]|times}.\\n\\n']),
    tok('ID_CharacterInfo_Augmentation_ExtraPackSlot', ['You have augmented your pack-carrying capacity.\\n\\n']),
    tok('ID_CharacterInfo_Load_None', ['You are not overburdened at this time.\\n']),
  ],
});

function source(values: Record<number, number>): CharacterInfoSource {
  return { prop: (i) => values[i], attribute: () => 60, innateAttribute: () => 50, strength: 60 };
}

// What origin/main's buildCharacterInfoReport returned for this source before the option existed.
const GOLDEN_VALUES = { 43: 1, 125: 3725, 181: 3, 354: 6, 333: 7, 343: 2, 218: 3, 229: 1, 5: 0 };
const GOLDEN_UPSTREAM = [
  'You have played for 1 hour, 2 minutes.',
  'You have died only once!',
  'Natural Resistances: None\nDrain Resistances: None\nRegeneration Bonus: None',
  'Innate Strength: 50\nInnate Endurance: 50\nInnate Coordination: 50\nInnate Quickness: 50\nInnate Focus: 50\nInnate Self: 50',
  'Chess Rank: 3',
  'Your melee mastery is Daggers.',
  'Luminance Augmentations:',
  'Aura of Valor. Your Damage Rating is increased by 5.',
  'Aura of Destruction. Your Seer grants you an increase to Damage Rating of 2.',
  'Aura of the Craftsman. Your trade skills are increased by 2.',
  'You have augmented your Innate Strength 3 times.',
  'You have augmented your pack-carrying capacity.',
  'You are not overburdened at this time.',
];

describe('augmentation table', () => {
  const all = AUG_GROUPS.flatMap((g) => g.items);

  it('has no Gearcraft (293) or Nether resistance (327) and no duplicate ids', () => {
    const ids = all.map((e) => e.id);
    expect(ids).not.toContain(293);
    expect(ids).not.toContain(327);
    expect(new Set(ids).size).toBe(ids.length);
    expect(ids.length).toBe(55);
  });

  it('gives every row an NPC with a town, and a description', () => {
    for (const e of all) {
      expect(e.npcs.length, `${e.id}`).toBeGreaterThanOrEqual(1);
      for (const n of e.npcs) expect(n.town.length, `${e.id} ${n.name}`).toBeGreaterThan(0);
      expect(e.desc.length, `${e.id}`).toBeGreaterThan(0);
    }
  });

  it('keeps the mockup group order and each group id order', () => {
    expect(AUG_GROUPS.map((g) => `${g.kind}:${g.name}`)).toEqual([
      'xp:Attributes', 'xp:Resistances', 'xp:Combat', 'xp:Magic', 'xp:Crafting', 'xp:Utility', 'xp:DreamWeave', 'lum:Auras',
    ]);
    const idsOf = (n: string) => AUG_GROUPS.find((g) => g.name === n)!.items.map((e) => e.id);
    expect(idsOf('Attributes')).toEqual([218, 219, 220, 221, 222, 223]);
    expect(idsOf('Resistances')).toEqual([240, 241, 242, 243, 244, 245, 246]);
    expect(idsOf('Combat')).toEqual([300, 301, 302, 309, 310, 298, 299, 233, 326]);
    expect(idsOf('Magic')).toEqual([294, 295, 296, 297, 328, 238, 232]);
    expect(idsOf('Crafting')).toEqual([224, 225, 226, 227, 228, 235, 236]);
    expect(idsOf('Utility')).toEqual([229, 230, 231, 234, 237]);
    expect(idsOf('DreamWeave')).toEqual([9062, 9063, 9064]);
    expect(idsOf('Auras')).toEqual([333, 334, 335, 336, 338, 339, 340, 342, 343, 344, 365]);
  });

  it('shortens the turner names and keeps only the first aura name', () => {
    expect([240, 241, 242].map((id) => findAugEntry(id)!.name)).toEqual(['Blade Turner', 'Arrow Turner', 'Mace Turner']);
    expect(findAugEntry(333)!.name).toBe('Aura of Valor');
    expect(all.some((e) => e.name.includes(' / '))).toBe(false);
  });

  it('words the costs and NPC notes as specified', () => {
    expect(findAugEntry(218)!.cost).toBe('500 million XP');
    expect(findAugEntry(300)!.cost).toBe('2 billion XP');
    expect(findAugEntry(333)!.cost).toBe('100,000 to 550,000 luminance per level');
    expect(findAugEntry(365)!.cost).toBe('100,000 to 1,000,000 luminance per level');
    const valor = findAugEntry(333)!.npcs;
    expect(valor.map((n) => [n.name, n.note])).toEqual([
      ['Nalicana', 'Levels 1-5'], ['Token-Steward Ilsaneth', 'Aura tokens'], ['Liam of Gelid', 'Levels 6-10 (Seer)'], ["Ka'hiri", 'Levels 6-10 (Seer)'],
    ]);
    expect(findAugEntry(328)!.npcs[0]!.town).toBe('Wilderness');
    for (const id of [9062, 9063, 9064]) {
      const e = findAugEntry(id)!;
      expect(e.max).toBe(0);
      expect(e.npcs[0]!.town).toBe('Drift Network, south wing');
      expect(e.npcs[0]!.coords).toBeNull();
    }
  });

  it('marks exactly the four landblock-centre guesses as approximate and words the corrected luminance text', () => {
    const approx = new Set<string>();
    for (const e of all) for (const n of e.npcs) if (n.approx) approx.add(n.name);
    expect([...approx].sort()).toEqual(["Ka'hiri", 'Liam of Gelid', 'Morathe', 'Shade of Lady Adja']);
    expect(findAugEntry(338)!.desc).toBe('+0.1% Aetheria surge chance per level.');
    expect(findAugEntry(339)!.desc).toBe('Your items burn about 5% less mana per level.');
    expect(findAugEntry(340)!.desc).toBe('Mana stones give your items 5% more mana per level.');
    expect(findAugEntry(343)!.desc).toBe('+1 to your crafting skill checks per level.');
  });

  it('uses only the first sentence of an XP description', () => {
    expect(findAugEntry(218)!.desc).toBe('Using this gem will grant you 5 extra points to your innate Strength attribute.');
    expect(findAugEntry(9062)!.desc.endsWith('shared across every character you own.')).toBe(true);
  });
});

describe('view model', () => {
  beforeEach(() => resetAugFolds());

  it('formats counts: have/max above 1, blank at max 1, x<have> uncapped', () => {
    expect(augCountText(3, 10)).toBe('3/10');
    expect(augCountText(0, 10)).toBe('0/10');
    expect(augCountText(1, 1)).toBe('');
    expect(augCountText(0, 1)).toBe('');
    expect(augCountText(2, 0)).toBe('x2');
    expect(augCountText(0, 0)).toBe('');
  });

  it('colours owned rows green and the rest grey, and tallies per group and section', () => {
    const sections = buildAugSections((id) => ({ 218: 2, 326: 1, 9063: 4, 333: 3 } as Record<number, number>)[id]);
    expect(sections.map((s) => s.title)).toEqual(['Experience Augmentations', 'Luminance Augmentations']);
    expect(sections[0]!.tally).toBe('3 of 44');
    expect(sections[1]!.tally).toBe('1 of 11');
    const attrs = sections[0]!.groups[0]!;
    expect(attrs.tally).toBe('1/6');
    const lugians = attrs.rows[0]!;
    expect(lugians).toMatchObject({ owned: true, countText: '2/10', dotColor: '#5fcf6a', textColor: '#9fe8a6' });
    expect(attrs.rows[1]).toMatchObject({ owned: false, countText: '0/10', dotColor: '#6a665c', textColor: '#8a8578' });
    const dw = sections[0]!.groups.find((g) => g.name === 'DreamWeave')!;
    expect(dw.rows.map((r) => r.countText)).toEqual(['', 'x4', '']);
    expect(dw.tally).toBe('1/3');
    expect(AUG_COLORS.dotOwned).toBe('#5fcf6a');
  });

  it('words the status line', () => {
    expect(augStatus(0, 1)).toBe('Not earned');
    expect(augStatus(1, 1)).toBe('Earned');
    expect(augStatus(3, 10)).toBe('Earned 3 of 10');
    expect(augStatus(2, 0)).toBe('Earned 2 times (no cap)');
  });

  it('folds a group for the session and unfolds it again', () => {
    const find = () => buildAugSections(() => undefined)[0]!.groups[0]!;
    expect(find().open).toBe(true);
    expect(toggleAugGroup(find().key)).toBe(true);
    expect(find().open).toBe(false);
    expect(toggleAugGroup(find().key)).toBe(false);
    expect(find().open).toBe(true);
  });
});

describe('retail text option', () => {
  it('leaves upstream output byte-identical (default and no omit set)', () => {
    const s = source(GOLDEN_VALUES);
    expect(buildCharacterInfoReport(s, 'eor')).toEqual(GOLDEN_UPSTREAM);
    expect(buildCharacterInfoReport(s, 'eor', undefined)).toEqual(GOLDEN_UPSTREAM);
  });

  it('drops exactly the luminance header, luminance lines and gem lines when asked', () => {
    const lines = buildCharacterInfoReport(source(GOLDEN_VALUES), 'eor', AUG_IDS);
    expect(lines).toEqual([
      ...GOLDEN_UPSTREAM.slice(0, 6),
      GOLDEN_UPSTREAM[12],
    ]);
    expect(lines.join('\n')).toContain('Your melee mastery is Daggers.');
  });

  it('returns the retail lines for one augmentation id', () => {
    const s = source(GOLDEN_VALUES);
    expect(characterInfoAugLines(s, 333)).toEqual([GOLDEN_UPSTREAM[7], GOLDEN_UPSTREAM[8]]);
    expect(characterInfoAugLines(s, 218)).toEqual(['You have augmented your Innate Strength 3 times.']);
    expect(characterInfoAugLines(s, 334)).toEqual([]);
    expect(characterInfoAugLines(s, 9062)).toEqual([]);
  });

  it('applies the list to the end-of-retail text only', () => {
    expect(charInfoAugsApply('eor')).toBe(true);
    expect(charInfoAugsApply('ac1999')).toBe(false);
    expect(isAugPropertyId(333)).toBe(true);
    expect(isAugPropertyId(9064)).toBe(true);
    expect(isAugPropertyId(293)).toBe(false);
    expect(isAugPropertyId(5)).toBe(false);
  });
});

describe('tooltip content', () => {
  it('XP row: name, status, description, cost, NPC with town and coordinates, and the retail line when owned', () => {
    const e = findAugEntry(218)!;
    const t = buildAugTooltip(e, 3, ['You have augmented your Innate Strength 3 times.']);
    expect(t).toMatchObject({
      name: 'Reinforcement of the Lugians', status: 'Earned 3 of 10', cost: '500 million XP',
      retailLines: ['You have augmented your Innate Strength 3 times.'],
    });
    expect(t.npcs).toEqual([{ name: 'Fiun Luunere', note: '', where: 'Fiun \u00b7 95.6N, 57.1W' }]);
    expect(buildAugTooltip(e, 0, ['x']).retailLines).toEqual([]);
    expect(buildAugTooltip(e, 0, []).status).toBe('Not earned (0 of 10)');
  });

  it('luminance row: per-level cost and one block per NPC with its note', () => {
    const t = buildAugTooltip(findAugEntry(333)!, 7, ['a', 'b']);
    expect(t.cost).toBe('100,000 to 550,000 luminance per level');
    expect(t.retailLines).toEqual(['a', 'b']);
    expect(t.npcs.map((n) => [n.name, n.note])).toEqual([
      ['Nalicana', 'Levels 1-5'], ['Token-Steward Ilsaneth', 'Aura tokens'], ['Liam of Gelid', 'Levels 6-10 (Seer)'], ["Ka'hiri", 'Levels 6-10 (Seer)'],
    ]);
    expect(t.npcs[2]!.where).toBe('Wilderness \u00b7 about 27.2S, 100.8W');
    expect(t.npcs[0]!.where).toBe("Asheron's Castle \u00b7 21.0N, 69.2E");
  });

  it('DreamWeave row: uncapped status, Blank Augmentation Gem price, location without coordinates', () => {
    const t = buildAugTooltip(findAugEntry(9062)!, 2, []);
    expect(t.status).toBe('Earned 2 times (no cap)');
    expect(t.cost).toContain('Blank Augmentation Gems');
    expect(t.npcs).toEqual([{ name: 'Nacci Vellatore', note: '', where: 'Drift Network, south wing' }]);
  });
});

describe('tooltip placement and name fitting', () => {
  it('puts the box beside the pointer, flips at the right edge and clamps at the bottom', () => {
    expect(clampTooltipPosition(100, 100, 240, 120, 1000, 800)).toEqual({ left: 114, top: 114 });
    expect(clampTooltipPosition(900, 100, 240, 120, 1000, 800)).toEqual({ left: 900 - 14 - 240, top: 114 });
    expect(clampTooltipPosition(100, 780, 240, 120, 1000, 800).top).toBe(800 - 4 - 120);
    expect(clampTooltipPosition(5, 5, 2000, 2000, 1000, 800)).toEqual({ left: 4, top: 4 });
  });

  it('cuts a long name with an ASCII ellipsis only when it does not fit', () => {
    const measure = (t: string) => t.length * 6;
    expect(fitText('Short', 100, measure)).toBe('Short');
    const cut = fitText('A very long augmentation name', 60, measure);
    expect(cut.endsWith('...')).toBe(true);
    expect(measure(cut)).toBeLessThanOrEqual(60);
    expect(fitText('Anything', 100, () => null)).toBe('Anything');
  });
});

describe('augmentation list DOM', () => {
  beforeEach(() => resetAugFolds());

  async function setup(values: Record<number, number>) {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const win: any = await loadDomWindow({ innerWidth: 1000, innerHeight: 700 });
    const doc = win.document as Document;
    const state = { ...values };
    const colors: Array<[string, string]> = [];
    const handle = mountAugList({
      doc, prop: (id) => state[id], retailLines: (id) => (state[id] ? [`retail ${id}`] : []),
      renderText: (text, color) => { colors.push([text, color]); const s = doc.createElement('span'); s.textContent = text; return s; },
      zIndex: '99999', width: 262,
    });
    doc.body.appendChild(handle.el);
    const row = (id: number) => handle.el.querySelector(`[data-aug-id="${id}"]`) as HTMLElement;
    const tip = () => doc.body.querySelector('[data-char-info-aug-tip]') as HTMLElement | null;
    return { win, doc, state, colors, handle, row, tip };
  }

  it('draws section headers, group headers and one real button per row, all expanded', async () => {
    const { handle, row } = await setup({ 218: 2 });
    const sections = Array.from(handle.el.querySelectorAll('[data-aug-section]')).map((e) => (e as HTMLElement).dataset.augSection);
    expect(sections).toEqual(['Experience Augmentations', 'Luminance Augmentations']);
    expect(handle.el.querySelectorAll('[data-aug-group]').length).toBe(8);
    expect(handle.el.querySelectorAll('[data-aug-id]').length).toBe(55);
    expect(row(218).tagName).toBe('BUTTON');
    expect((row(218).querySelector('[data-aug-dot]') as HTMLElement).style.background).toBe('#5fcf6a');
    expect((row(219).querySelector('[data-aug-dot]') as HTMLElement).style.background).toBe('#6a665c');
    expect(row(218).dataset.owned).toBe('1');
    expect(row(219).dataset.owned).toBe('0');
  });

  it('hands the AC text renderer the owned and unowned colours', async () => {
    const { colors } = await setup({ 218: 2 });
    expect(colors).toContainEqual(['Reinforcement of the Lugians', '#9fe8a6']);
    expect(colors).toContainEqual(["Bleeargh's Fortitude", '#8a8578']);
    expect(colors).toContainEqual(['2/10', '#a8a08c']);
  });

  it('shows the tooltip on hover and again on keyboard focus, and removes it on leave and blur', async () => {
    const { win, row, tip } = await setup({ 218: 3, 333: 7 });
    row(218).dispatchEvent(new win.MouseEvent('mouseenter', { clientX: 50, clientY: 60 }));
    expect(tip()).not.toBeNull();
    expect(tip()!.querySelector('[data-tip-name]')!.textContent).toBe('Reinforcement of the Lugians');
    expect(tip()!.querySelector('[data-tip-status]')!.textContent).toBe('Earned 3 of 10');
    expect(tip()!.querySelector('[data-tip-desc]')!.textContent).toContain('innate Strength');
    expect(tip()!.querySelector('[data-tip-retail]')!.textContent).toBe('retail 218');
    expect(tip()!.querySelector('[data-tip-cost]')!.textContent).toBe('Cost: 500 million XP');
    expect(tip()!.querySelector('[data-tip-npc]')!.textContent).toBe('Fiun Luunere');
    expect(tip()!.querySelector('[data-tip-where]')!.textContent).toBe('Fiun \u00b7 95.6N, 57.1W');
    expect(tip()!.style.zIndex).toBe('99999');
    row(218).dispatchEvent(new win.MouseEvent('mouseleave'));
    expect(tip()).toBeNull();
    row(333).focus();
    expect(tip()!.querySelector('[data-tip-name]')!.textContent).toBe('Aura of Valor');
    expect(tip()!.querySelectorAll('[data-tip-npc]').length).toBe(4);
    row(333).blur();
    expect(tip()).toBeNull();
  });

  it('omits the Cost line for an entry without a price and shows the DreamWeave gem block', async () => {
    const { win, row, tip } = await setup({ 9062: 2 });
    row(9062).dispatchEvent(new win.MouseEvent('mouseenter', { clientX: 5, clientY: 5 }));
    expect(tip()!.querySelector('[data-tip-status]')!.textContent).toBe('Earned 2 times (no cap)');
    expect(tip()!.querySelector('[data-tip-where]')!.textContent).toBe('Drift Network, south wing');
  });

  it('folds and unfolds a group by clicking its header, and keeps the header focused', async () => {
    const { handle, row, doc } = await setup({});
    const header = () => handle.el.querySelector('[data-aug-group="Experience AugmentationsAttributes"]') as HTMLElement;
    expect(header().getAttribute('aria-expanded')).toBe('true');
    header().click();
    expect(header().getAttribute('aria-expanded')).toBe('false');
    expect(row(218)).toBeNull();
    expect(row(240)).not.toBeNull();
    expect(doc.activeElement).toBe(header());
    header().click();
    expect(row(218)).not.toBeNull();
  });

  it('keeps keyboard focus on the same row across a refresh', async () => {
    const { handle, row, state, doc } = await setup({});
    row(218).focus();
    expect(doc.activeElement).toBe(row(218));
    const old = row(218);
    state[218] = 4;
    handle.refresh();
    expect(row(218)).not.toBe(old);
    expect(doc.activeElement).toBe(row(218));
  });

  it('refresh() does nothing once the list is disposed', async () => {
    const { handle, row, state, colors } = await setup({});
    handle.dispose();
    const before = colors.length;
    state[218] = 1;
    handle.refresh();
    expect(colors.length).toBe(before);
    expect(row(218).dataset.owned).toBe('0');
  });

  it('redraws the counts when refresh() runs after a property changed', async () => {
    const { handle, row, state } = await setup({});
    expect(row(218).dataset.owned).toBe('0');
    state[218] = 1;
    handle.refresh();
    expect(row(218).dataset.owned).toBe('1');
    expect(row(218).getAttribute('aria-label')).toBe('Reinforcement of the Lugians, 1/10');
  });
});
