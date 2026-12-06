/**
 * Item popover DOM view (`renderItemPopover`): each section drawn from a model, buff marks, requirement marks, cantrip
 * order, expanded vs collapsed spell descriptions, the single "Spells: unknown", the loading and failed states, the
 * height cap, and the rule that every visible text node comes from the model or an approved label.
 *
 * Models come from the shared fixtures (`tests/_harness/itemPopoverFixtures.ts`), i.e. the real examine-text pipeline.
 */
import { beforeAll, describe, expect, it } from 'vitest';
import { loadDomWindow } from './_harness/dom.js';
import { FIXTURES, fixtureByName, fixtureModel } from './_harness/itemPopoverFixtures.js';
import { WORST_CASE_LAUNCHER } from './_harness/itemPopoverViewFixtures.js';
import { LABELS, refreshItemPopoverFade, renderItemPopover, updateItemPopover } from '../packages/renderer/src/dreamweave/ui/itemPopover/popoverView.js';
import type { PopoverAdditions, PopoverModel } from '../packages/renderer/src/dreamweave/ui/itemPopover/popoverModel.js';

let doc: Document;
beforeAll(async () => { doc = (await loadDomWindow({ innerWidth: 1000, innerHeight: 900 })).document as Document; });

const model = (name: string, extra: Partial<PopoverAdditions> = {}): PopoverModel => fixtureModel(fixtureByName(name), extra).model;
const draw = (m: PopoverModel | 'loading' | 'failed', expanded = false, more: Record<string, unknown> = {}): HTMLElement =>
  renderItemPopover(m, { expanded, ...more }, doc);

/** happy-dom keeps inline colours as written, so a colour is compared as its lowercase hex. */
const rgb = (hex: string): string => hex.toLowerCase();
const colorOf = (e: Element): string => (e as HTMLElement).style.color.toLowerCase();
const textNodes = (root: Element): string[] => {
  const out: string[] = [];
  const walk = (n: Node): void => {
    for (const c of Array.from(n.childNodes)) {
      if (c.nodeType === 3) { const t = (c.nodeValue ?? '').trim(); if (t) out.push(t); } else if (c.nodeType === 1 && (c as Element).tagName.toLowerCase() !== 'style') walk(c);
    }
  };
  walk(root);
  return out;
};
const findText = (root: Element, text: string): HTMLElement => {
  const hit = Array.from(root.querySelectorAll('*')).find((e) => Array.from(e.childNodes).some((c) => c.nodeType === 3 && (c.nodeValue ?? '').trim() === text));
  if (!hit) throw new Error(`no element with own text "${text}"`);
  return hit as HTMLElement;
};
const labels = (root: Element, sel: string): string[] => Array.from(root.querySelectorAll(sel)).map((e) => e.getAttribute('aria-label') ?? '');

describe('item popover view', () => {
  it('root_isFixedWidthNonInteractiveAndTaggedForTheHud', () => {
    const el = draw(model('melee sword'));
    expect(el.className).toBe('ac-dat-tooltip dw-item-popover');
    expect(el.getAttribute('data-state')).toBe('ready');
    expect(el.style.zIndex).not.toBe('');
    const css = doc.getElementById('dw-item-popover-style')!.textContent!;
    expect(css).toContain('.dw-item-popover{position:fixed');
    expect(css).toContain('width:300px');
    expect(css).toContain('pointer-events:none');
  });

  it('header_titleAndSublineComeFromTheModel', () => {
    const el = draw(model('melee sword'));
    expect(el.querySelector('.dwip-title')!.textContent).toBe('Steel Sword of Vigor');
    expect(el.querySelector('.dwip-sub')!.textContent).toBe('Skill: Sword (Sword)');
  });

  it('headline_meleeShowsElementIconValueMarkAndStopwatchSpeed', () => {
    const el = draw(model('melee sword'));
    const hero = el.querySelector('.dwip-hero')!;
    expect(labels(hero, 'svg')).toEqual(['Slashing', 'Raised', 'Speed']);
    expect(hero.textContent).not.toContain('Speed:');
    expect(colorOf(findText(hero, '22.8 - 38'))).toBe(rgb('#7fe08c'));
  });

  it('headline_launcherIsOneLineWithElementExtraThenGenericExtra', () => {
    const el = draw(model('bow with elemental bonus'));
    const line = el.querySelector('.dwip-hero .dwip-line')!;
    expect(textNodes(line)).toEqual(['+80%', '(7)', '(20)']);
    expect(labels(line, 'svg')).toEqual(['Fire', 'Raised']);
    expect(colorOf(findText(line, '(7)'))).toBe(rgb('#ff5b45'));
    expect(colorOf(findText(line, '(20)'))).not.toBe(rgb('#ff5b45'));
    expect(el.querySelector('.dwip-side svg')!.getAttribute('aria-label')).toBe('Speed');
  });

  it('headline_physicalDamageUsesTheNeutralColourAndTwoTypesShowNoIcon', () => {
    const ammo = draw(model('ammo'));
    expect(colorOf(findText(ammo, '9.8 - 14'))).toBe(rgb('#e6dfd0'));
    const two = draw(model('two-type weapon'));
    expect(labels(two.querySelector('.dwip-hero .dwip-line')!, 'svg')).toEqual([]);
    expect(two.querySelector('.dwip-hero')!.textContent).toContain('Slashing/Piercing');
  });

  it('headline_armorShieldAndItemLevelAreOneLine', () => {
    expect(labels(draw(model('armor with protections and buffs')).querySelector('.dwip-hero .dwip-line')!, 'svg')).toEqual(['Shield', 'Raised']);
    const shield = draw(model('shield'));
    expect(labels(shield.querySelector('.dwip-hero .dwip-line')!, 'svg')).toEqual(['Shield']);
    expect(shield.querySelector('.dwip-side')!.textContent).toContain('with your skill');
    const cloak = draw(model('cloak')).querySelector('.dwip-hero .dwip-line')!;
    expect(textNodes(cloak)).toEqual([LABELS.itemLevel, '2 / 5']);
  });

  it('headline_casterShowsElementWithMonstersAndPlayers', () => {
    const el = draw(model('caster'));
    expect(textNodes(el.querySelector('.dwip-hero')!)).toEqual(['+8.0%', 'vs. Monsters', '+2.0%', 'vs. Players']);
    expect(labels(el.querySelector('.dwip-hero .dwip-line')!, 'svg')).toEqual(['Fire', 'Raised']);
  });

  it('marks_raisedIsGreenWithTriangleLoweredIsRedWithTriangle', () => {
    const el = draw(model('caster'));
    const row = findText(el, 'Bonus to Mana Conversion').parentElement!;
    const v = findText(row, '+10%');
    expect(colorOf(v.parentElement!)).toBe(rgb('#ff8a7a'));
    expect(labels(v.parentElement!, 'svg')).toEqual(['Lowered']);
    const plain = findText(el, 'Bonus to Magic Defense').parentElement!;
    expect(labels(plain, 'svg')).toEqual([]);
    expect(colorOf(findText(plain, '+5.0%').parentElement!)).not.toBe(rgb('#ff8a7a'));
  });

  it('protections_areAGridOfIconAdjectiveNumber', () => {
    const el = draw(model('armor with protections and buffs'));
    const rows = Array.from(el.querySelectorAll('.dwip-prow'));
    expect(rows).toHaveLength(8);
    const first = rows[0]!;
    expect(first.firstElementChild!.querySelector('svg')!.getAttribute('aria-label')).toBe('Slashing');
    expect(textNodes(first)).toEqual(['Above Average', '348']);
    // the negative-modifier sentence stands in for the adjective, with its number
    expect(textNodes(rows[6]!)).toEqual(['Your armor is extremely conductive.', '-145']);
    // ...and that row spans both columns and wraps: no truncation, no tooltip (pointer-events is none)
    expect((rows[6] as HTMLElement).style.gridColumn).toBe('1 / -1');
    expect(rows[6]!.querySelector('[title]')).toBeNull();
    expect(doc.getElementById('dw-item-popover-style')!.textContent).not.toMatch(/text-overflow|ellipsis/);
  });

  it('tags_areChipsWithTheNumberAppendedWhenPresent', () => {
    const el = draw(model('melee sword', { tagNumbers: { 'Biting Strike': '15%' } }));
    const chips = Array.from(el.querySelectorAll('.dwip-chip')).map((c) => c.textContent);
    expect(chips).toEqual(['Critical Strike', 'Attuned', 'Bonded', 'Crushing Blow', 'Biting Strike 15%']);
    expect(findText(el, 'Cleave: 3 enemies in front arc.')).toBeTruthy();
  });

  it('serverDetail_showsEachBlockTitleWithItsBullets', () => {
    const el = draw(model('weapon with Weapon Mods'));
    const titles = Array.from(el.querySelectorAll('.dwip-h')).map((h) => h.textContent);
    expect(titles).toContain('Property Details');
    expect(titles).toContain('Weapon Mods');
    expect(el.querySelectorAll('.dwip-bullet')).toHaveLength(3);
    expect(findText(el, 'Paragon: +4 Damage Rating')).toBeTruthy();
  });

  it('requirements_metIsGreenCheckUnmetIsRedCrossNullHasNoMark', () => {
    const none = draw(model('melee sword'));
    expect(labels(none.querySelector('.dwip-sec:has(.dwip-req)')!, 'svg')).toEqual([]);
    const el = draw(model('melee sword', { reqStatus: { 'wield:1': 'met', 'activate:arcaneLore': 'unmet' } }));
    const rows = Array.from(el.querySelectorAll('.dwip-req'));
    const byText = (t: string) => rows.find((r) => r.textContent!.includes(t))!;
    expect(labels(byText('Sword 250'), 'svg')).toEqual(['Met']);
    expect(colorOf(byText('Sword 250').firstElementChild!)).toBe(rgb('#7fe08c'));
    expect(labels(byText('Arcane Lore: 250'), 'svg')).toEqual(['Not met']);
    expect(colorOf(byText('Arcane Lore: 250').firstElementChild!)).toBe(rgb('#ff8a7a'));
    expect(labels(byText('Restricted to'), 'svg')).toEqual([]);
    expect(byText('Sword 250').textContent).toContain('Wield');
    // display capitalises the first letter of a requirement ("level 100" -> "Level 100")
    const two = draw(model('two-type weapon'));
    expect(Array.from(two.querySelectorAll('.dwip-req')).map((r) => r.firstElementChild!.textContent)).toEqual(['Ontij', 'Dagger 200', 'Level 100']);
  });

  it('spells_cantripsAreGoldWithDiamondAndKeepTheModelsOrder', () => {
    const m = model('caster');
    const el = draw(m);
    const rows = Array.from(el.querySelectorAll('.dwip-spell'));
    expect(rows.map((r) => r.textContent)).toEqual(m.spells.names.map((n) => n.name));
    expect(m.spells.names.map((n) => n.cantrip)).toEqual([true, true, false, false]);
    rows.forEach((r, i) => {
      const cantrip = m.spells.names[i]!.cantrip;
      expect(r.querySelectorAll('svg')).toHaveLength(cantrip ? 1 : 0);
      expect(colorOf(r)).toBe(rgb(cantrip ? '#f0c869' : '#a9c6f5'));
    });
  });

  it('spells_descriptionsOnlyWhenExpanded', () => {
    const m = model('melee sword');
    const collapsed = draw(m, false);
    const expanded = draw(m, true);
    expect(collapsed.textContent).not.toContain("Increases the weapon's damage.");
    expect(collapsed.querySelectorAll('.dwip-spell-d')).toHaveLength(0);
    expect(expanded.textContent).toContain("Increases the weapon's damage.");
    expect(expanded.textContent).toContain("Increases the wielder's sword skill.");
    expect(expanded.textContent).toContain('Strength Self VI: Increases your strength.');
    expect(collapsed.textContent).not.toContain('Strength Self VI');
  });

  it('description_isClampedUntilExpanded', () => {
    const m = model('melee sword');
    expect(draw(m, false).querySelector('.dwip-desc')!.className).toContain('clamp');
    expect(draw(m, true).querySelector('.dwip-desc')!.className).not.toContain('clamp');
  });

  it('spells_unknownIsShownOnce', () => {
    const m = model('failed appraisal');
    expect(m.spells.names.some((n) => n.kind === 'unknown')).toBe(true);
    expect(m.spells.info.some((n) => n.kind === 'unknown')).toBe(true);
    const el = draw(m);
    expect(el.textContent!.match(/Spells: unknown/g)).toHaveLength(1);
    expect(el.textContent).not.toContain('Spells: unknown.');
    // a model with only the name row still reads it once
    const nameOnly: PopoverModel = { ...m, spells: { ...m.spells, info: m.spells.info.filter((r) => r.kind !== 'unknown') } };
    expect(draw(nameOnly).textContent!.match(/Spells: unknown/g)).toHaveLength(1);
  });

  it('mana_drawsABarFromTheCurrentAndMaximum', () => {
    const el = draw(model('melee sword'));
    expect((el.querySelector('.dwip-bar i') as HTMLElement).style.width).toBe('100%');
  });

  it('footer_hasValueBurdenCraftLinesAndTheHintOnlyWhenGiven', () => {
    const m = model('armor with protections and buffs');
    const el = draw(m, false, { hint: 'a hint' });
    const foot = el.querySelector('.dwip-foot')!;
    expect(foot.querySelector('.dwip-vb')!.textContent).toBe('Value 6,000Burden 600');
    expect(Array.from(foot.querySelectorAll('.dwip-craft')).map((c) => c.textContent)).toEqual([
      'This item has been tinkered 3 times', 'Last tinkered by Mymer', 'Workmanship: Nearly flawless (6)',
    ]);
    expect(foot.querySelector('.dwip-hint')!.textContent).toBe('a hint');
    expect(draw(m).querySelector('.dwip-hint')).toBeNull();
  });

  it('loadingAndFailedStates', () => {
    const l = draw('loading', false, { title: 'Steel Sword' });
    expect(l.getAttribute('data-state')).toBe('loading');
    expect(l.textContent).toContain('Appraising...');
    expect(l.querySelector('.dwip-title')!.textContent).toBe('Steel Sword');
    expect(l.querySelector('.dwip-foot')).toBeNull();
    // failed: the header only, no invented wording
    const f = draw('failed', false, { title: 'Steel Sword', iconUrl: 'blob:x' });
    expect(f.getAttribute('data-state')).toBe('failed');
    expect(textNodes(f)).toEqual(['Steel Sword']);
    expect(f.querySelector('.dwip-icon img')!.getAttribute('src')).toBe('blob:x');
    expect(f.querySelector('.dwip-foot')).toBeNull();
    expect(textNodes(draw('failed', false, { title: 'Steel Sword', hint: 'a hint' }))).toEqual(['Steel Sword', 'a hint']);
  });

  it('maxHeight_capsTheCardAndKeepsTheFadeAndFooter', () => {
    const m = model('armor with protections and buffs');
    const el = draw(m, false, { maxHeight: 380 });
    expect(el.style.maxHeight).toBe('380px');
    expect(el.querySelector('.dwip-body .dwip-fade')).not.toBeNull();
    expect(el.lastElementChild!.className).toBe('dwip-foot');
    expect(draw(m).style.maxHeight).toBe('');
  });

  it('update_redrawsTheSameRootInPlace', () => {
    const m = model('melee sword');
    const el = draw(m, false);
    el.style.left = '40px';
    updateItemPopover(el, m, { expanded: true });
    expect(el.style.left).toBe('40px');
    expect(el.textContent).toContain("Increases the weapon's damage.");
    updateItemPopover(el, 'loading', { expanded: false });
    expect(el.getAttribute('data-state')).toBe('loading');
    expect(el.querySelector('.dwip-body')).toBeNull();
  });

  it('headline_worstCaseLauncherIsOneLineAndTheSideBlockCanShrink', () => {
    const m = fixtureModel(WORST_CASE_LAUNCHER).model;
    const el = draw(m);
    const line = el.querySelector('.dwip-hero .dwip-line')!;
    expect(textNodes(line)).toEqual(['+120%', '(28)', '(120)']);
    expect(labels(line, 'svg')).toEqual(['Fire', 'Raised']);
    const side = el.querySelector('.dwip-side')!;
    expect(textNodes(side)).toEqual(['Fast (25)']);
    expect(labels(side, 'svg')).toEqual(['Speed', 'Raised']);
  });

  it('mana_costIsItsOwnLineSoItNeverWraps', () => {
    const el = draw(model('melee sword'));
    const lines = Array.from(el.querySelectorAll('.dwip-mana > div')).map((d) => d.textContent);
    expect(lines).toEqual(['Mana: 200 / 200', 'Mana Cost: 1 point per 30 seconds', '']);
  });

  it('hostileText_isNeverParsedAsMarkup', () => {
    const evil = '<img id="pwn" src=x onerror=alert(1)>"\'<script id="pwn2">1</script>';
    const TEXT_KEYS = new Set(['text', 'value', 'name', 'description', 'extra', 'adjective', 'sentence']);
    const hostile = (v: unknown, key = ''): unknown => {
      if (typeof v === 'string') return TEXT_KEYS.has(key) ? evil : v;
      if (Array.isArray(v)) return v.map((x) => hostile(x, key));
      if (v && typeof v === 'object') return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, (v as { addition?: string }).addition === 'reqStatus' ? x : hostile(x, k)]));
      return v;
    };
    let payloadSeen = 0;
    for (const f of [...FIXTURES, WORST_CASE_LAUNCHER]) {
      const m = hostile(fixtureModel(f).model) as PopoverModel;
      for (const expanded of [false, true]) {
        const el = draw(m, expanded, { title: evil, iconUrl: 'x" onerror="alert(1)', hint: evil });
        expect(el.querySelectorAll('script, #pwn, #pwn2')).toHaveLength(0);
        for (const e of [el, ...Array.from(el.querySelectorAll('*'))]) {
          expect(Array.from(e.attributes).filter((a) => a.name.startsWith('on'))).toEqual([]);
        }
        const img = el.querySelector('.dwip-icon img');
        expect(img?.getAttribute('src')).toBe('x" onerror="alert(1)');
        if (el.textContent!.includes('<img id="pwn"')) payloadSeen++;
      }
    }
    // positive control: the payload really reached the DOM, as text
    expect(payloadSeen).toBeGreaterThan(0);
    // ...and into an element icon's accessible name, the one model string inside constant SVG markup
    const bow = hostile(fixtureModel(fixtureByName('bow with elemental bonus')).model) as PopoverModel;
    const icon = draw(bow).querySelector('.dwip-hero svg')!;
    expect(icon.getAttribute('aria-label')).toBe(evil);
    expect(icon.querySelectorAll('*').length).toBeGreaterThan(0);
    expect(draw(bow).querySelectorAll('svg img, svg script')).toHaveLength(0);
  });

  it('fade_showsOnlyWhenTheBodyIsClipped', () => {
    const el = draw(model('armor with protections and buffs'), false, { maxHeight: 380 });
    const body = el.querySelector('.dwip-body') as HTMLElement;
    const fade = el.querySelector('.dwip-fade') as HTMLElement;
    const size = (scroll: number, client: number) => {
      Object.defineProperty(body, 'scrollHeight', { value: scroll, configurable: true });
      Object.defineProperty(body, 'clientHeight', { value: client, configurable: true });
    };
    size(500, 300); refreshItemPopoverFade(el);
    expect(fade.style.display).toBe('block');
    size(300, 300); refreshItemPopoverFade(el);
    expect(fade.style.display).toBe('none');
    size(301, 300); refreshItemPopoverFade(el);
    expect(fade.style.display).toBe('none'); // 1 px of rounding slack
    size(302, 300); refreshItemPopoverFade(el);
    expect(fade.style.display).toBe('block');
  });

  it('everyVisibleTextNodeIsFromTheModelOrAnApprovedLabel', () => {
    const approved = new Set<string>([...Object.values(LABELS), 'a hint', String.fromCharCode(0x2022)]);
    const strings = (m: unknown): string[] => {
      const out: string[] = [];
      const walk = (v: unknown): void => {
        if (typeof v === 'string') out.push(v);
        else if (Array.isArray(v)) v.forEach(walk);
        else if (v && typeof v === 'object') Object.values(v).forEach(walk);
      };
      walk(m);
      return out;
    };
    const bad: string[] = [];
    for (const f of FIXTURES) {
      const m = fixtureModel(f, { tagNumbers: { 'Biting Strike': '15%' } }).model;
      const pool = strings(m);
      const known = (t: string): boolean => approved.has(t) || pool.some((s) => s.includes(t)) || (/^[A-Z]/.test(t) && pool.some((s) => s.includes(t.charAt(0).toLowerCase() + t.slice(1))));
      for (const expanded of [false, true]) {
        for (const t of textNodes(draw(m, expanded, { hint: 'a hint' }))) {
          const core = t.replace(/^\((.*)\)$/, '$1').replace(/^\/ /, '');
          const tagWithNumber = /^(.+) 15%$/.exec(core);
          const ok = known(core) || (tagWithNumber ? known(tagWithNumber[1]!) : false) || core.split(': ').every((p) => known(p)) || core.split(' / ').every((p) => known(p)) || (core.endsWith(' ') && known(core.trim()));
          if (!ok) bad.push(`${f.name}: "${t}"`);
        }
      }
    }
    expect(bad).toEqual([]);
  });
});
