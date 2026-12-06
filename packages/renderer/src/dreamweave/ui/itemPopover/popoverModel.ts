/**
 * The item hover popover's view model.
 *
 * Input is the SAME `ItemAppraisalText` the Examine window gets (`buildItemAppraisalText`), so the popover never
 * has a second implementation of any retail rule: it re-groups the lines the builder printed. Each printed line is
 * named by `lineRules.ts` and placed here; a line no rule names goes to `notes` word for word. Every row says
 * where it came from: a line of the examine text, or one of the few owner-approved additions (title, icon, tag
 * number, requirement mark, section label).
 *
 * Pure and DOM-free. The view (a later PR) draws this model; nothing here reads the DOM, a clock or a viewer.
 */
import type { ItemAppraisalText } from '../../../ui/examine/ItemAppraisalText.js';
import { ATTRIBUTE_NAMES, VITAL_NAMES } from '../../../ui/examine/appraisalFormat.js';
import {
  LINE_RULES, WIELD_BLOCK_IDS, describeLines, elementFromTypeWords, matchingRules, printedWieldBlocks, tagKeyOf,
  type LineInfo, type LineRule, type ReqKey, type TagKey,
} from './lineRules.js';
import { splitProtection, type ElementKind } from './protections.js';
import { splitUseText, type UseBlockTitle } from './useBlocks.js';

export type { ElementKind } from './protections.js';
export type { ReqKey, TagKey } from './lineRules.js';

// --- types ---------------------------------------------------------------------------------------------------------

export type AdditionKind = 'title' | 'icon' | 'tagNumber' | 'reqStatus' | 'label';

/** Where a row's content came from: a line of the examine text, or an owner-approved addition. */
export type RowSource = { line: number } | { addition: AdditionKind };

/** Retail's enchantment colouring: 1 (green) raised the stat, 2 (red) lowered it. */
export type BuffMark = 'up' | 'down' | null;

export interface TextRow<K extends string = string> {
  kind: K;
  /** The printed line, trimmed (or the part of it this row shows). */
  text: string;
  /** The key figure inside `text`, when the rule names one. */
  value: string | null;
  mark: BuffMark;
  src: RowSource;
}

export interface NumberCell { text: string; src: { addition: 'tagNumber' } }
export interface StatusCell { value: 'met' | 'unmet'; src: { addition: 'reqStatus' } }
export interface LabelCell { text: string; src: { addition: 'label' } }

export type HeadlineKind = 'caster' | 'launcher' | 'melee' | 'shield' | 'armor' | 'itemLevel';
export type HeadlineRole =
  | 'casterElement' | 'vsMonsters' | 'vsPlayers'
  | 'damageBonus' | 'damageModifier' | 'elementalBonus'
  | 'damage' | 'speed'
  | 'baseShield' | 'effectiveShield'
  | 'armorLevel' | 'itemLevel';

export interface HeadlineRow {
  role: HeadlineRole;
  value: string;
  /** A second printed figure: the damage-type words, the speed number, the effective shield note, the item level cap. */
  extra: string | null;
  /** The shield headline relabels "(with Shield skill)" as "with your skill". */
  label: LabelCell | null;
  mark: BuffMark;
  src: RowSource;
}

export interface Headline {
  kind: HeadlineKind;
  /** Element colour from the printed type words; null reads neutral (several types, Prismatic, none printed). */
  element: ElementKind | null;
  rows: HeadlineRow[];
}

export type KeyStatKind =
  | 'attackSkill' | 'meleeDefense' | 'missileDefense' | 'magicDefense' | 'range' | 'speed' | 'damage' | 'damageModifier' | 'elementalBonus'
  | 'baseShield' | 'effectiveShield' | 'shieldUnknown' | 'armorLevel' | 'itemLevel' | 'itemXp'
  | 'casterBonus' | 'vsMonsters' | 'vsPlayers' | 'manaConversion' | 'boost' | 'heal' | 'capacity' | 'lock'
  | 'manaStone' | 'usesRemaining' | 'ammo' | 'destination';

export interface ProtectionRow {
  element: ElementKind;
  adjective: string | null;
  sentence: string | null;
  value: string;
  mark: BuffMark;
  src: RowSource;
}

export interface TagRow {
  kind: 'tag' | 'sentence';
  text: string;
  tagKey: TagKey | null;
  number: NumberCell | null;
  mark: BuffMark;
  src: RowSource;
}

export interface ServerDetailBlock {
  title: UseBlockTitle;
  header: TextRow<'blockHeader'>;
  bullets: TextRow<'bullet'>[];
}

export interface ServerDetail {
  /** The item's own use text, one row per non-blank line. */
  own: TextRow<'useText'>[];
  blocks: ServerDetailBlock[];
}

export interface SpellNameRow {
  kind: 'spell' | 'unknown';
  name: string;
  /** Names starting Minor / Major / Epic / Legendary. */
  cantrip: boolean;
  mark: BuffMark;
  src: RowSource;
}

export interface SpellDescriptionRow {
  name: string;
  description: string;
  mark: BuffMark;
  src: RowSource;
}

export interface SpellGroup {
  group: 'intrinsic' | 'enchantment';
  header: TextRow<'spellGroupHeader'> | null;
  entries: SpellDescriptionRow[];
}

export interface SpellsSection {
  names: SpellNameRow[];
  info: TextRow<'spellcraft' | 'mana' | 'manaCost' | 'manaCostNote' | 'unknown'>[];
  /** Shown only while Shift is held. */
  groups: SpellGroup[];
}

export interface RequirementRow {
  verb: 'Wield' | 'Use' | 'Activation' | 'Restricted' | null;
  text: string;
  reqKey: ReqKey | null;
  status: StatusCell | null;
  mark: BuffMark;
  src: RowSource;
}

export interface TitleRow { text: string; src: { addition: 'title' } }
export interface IconRow { icon: PopoverIcon; src: { addition: 'icon' } }

export interface PopoverIcon { iconId: number; overlayId?: number; underlayId?: number }

export interface PopoverHeader {
  title: TitleRow;
  icon: IconRow | null;
  /** `Skill: ...` or `Covers ...`. */
  subline: TextRow<'skill' | 'covers'> | null;
}

/** One claim per non-blank examine line: which rule named it. */
export interface LineClaim { line: number; rule: string }

export interface PopoverModel {
  header: PopoverHeader;
  headline: Headline | null;
  keyStats: TextRow<KeyStatKind>[];
  protections: ProtectionRow[];
  tags: TagRow[];
  serverDetail: ServerDetail;
  spells: SpellsSection;
  setRatings: TextRow<'set' | 'rating' | 'vitality'>[];
  requirements: RequirementRow[];
  notes: TextRow<'note'>[];
  description: TextRow<'description' | 'expiry' | 'portal' | 'augmentCost'>[];
  footer: TextRow<'value' | 'burden' | 'tinkered' | 'tinkerer' | 'imbuer' | 'workmanship' | 'salvaged' | 'craftsman' | 'notSellable' | 'rare'>[];
  claims: LineClaim[];
}

/** What the caller adds to the printed lines: the owner-approved additions only. */
export interface PopoverAdditions {
  /** `examineTitle(...)` of the item. */
  title: string;
  icon?: PopoverIcon | null;
  /** The appraisal's raw Int table: tells which wield blocks printed and whether Arcane Lore is an activation difficulty. */
  ints: ReadonlyMap<number, number> | undefined;
  /** Joined onto tag rows by `tagKey`. */
  tagNumbers?: Partial<Record<TagKey, string>>;
  /** Joined onto requirement rows by `reqKey`. */
  reqStatus?: Partial<Record<ReqKey, 'met' | 'unmet'>>;
}

// --- helpers ---------------------------------------------------------------------------------------------------------

const markOf = (color: 0 | 1 | 2): BuffMark => (color === 1 ? 'up' : color === 2 ? 'down' : null);

interface Fact {
  info: LineInfo;
  text: string;
  rule: string;
  m: RegExpExecArray;
  mark: BuffMark;
}

const firstCapture = (m: RegExpExecArray): string | null => {
  for (let i = 1; i < m.length; i++) if (m[i] !== undefined) return m[i];
  return null;
};

const CANTRIP = /^(?:Minor|Major|Epic|Legendary) /;
const ATTRIBUTES = new Set(Object.values(ATTRIBUTE_NAMES));
const VITALS = new Set(Object.values(VITAL_NAMES));

/** Rule ids that become key stats when the headline does not take them (same id = same kind unless remapped). */
const STAT_KIND: Readonly<Record<string, KeyStatKind>> = {
  attackSkill: 'attackSkill', meleeDefense: 'meleeDefense', missileDefense: 'missileDefense', magicDefense: 'magicDefense', range: 'range', speed: 'speed', damage: 'damage',
  damageModifier: 'damageModifier', elementalBonus: 'elementalBonus', baseShield: 'baseShield',
  effectiveShield: 'effectiveShield', shieldUnknown: 'shieldUnknown', armorLevel: 'armorLevel', itemLevel: 'itemLevel',
  itemXp: 'itemXp', casterBonus: 'casterBonus', vsMonsters: 'vsMonsters', vsPlayers: 'vsPlayers',
  manaConversion: 'manaConversion', boost: 'boost', heal: 'heal', capacity: 'capacity', lock: 'lock',
  manaStone: 'manaStone', usesRemaining: 'usesRemaining', ammo: 'ammo', destination: 'destination',
};

const FOOTER_KIND: Readonly<Record<string, PopoverModel['footer'][number]['kind']>> = {
  value: 'value', burden: 'burden', tinkered: 'tinkered', tinkerer: 'tinkerer', imbuer: 'imbuer',
  workmanship: 'workmanship', salvaged: 'salvaged', craftsman: 'craftsman', notSellable: 'notSellable', rare: 'rare',
};

const DESCRIPTION_KIND: Readonly<Record<string, PopoverModel['description'][number]['kind']>> = {
  description: 'description', expiry: 'expiry', portalNote: 'portal', augmentCost: 'augmentCost',
};

// --- the model ---------------------------------------------------------------------------------------------------------

export function buildItemPopoverModel(text: ItemAppraisalText, add: PopoverAdditions, rules: readonly LineRule[] = LINE_RULES): PopoverModel {
  const { lines, runFirstLine } = describeLines(text);

  const model: PopoverModel = {
    header: { title: { text: add.title, src: { addition: 'title' } }, icon: add.icon ? { icon: add.icon, src: { addition: 'icon' } } : null, subline: null },
    headline: null,
    keyStats: [], protections: [], tags: [],
    serverDetail: { own: [], blocks: [] },
    spells: { names: [], info: [], groups: [] },
    setRatings: [], requirements: [], notes: [], description: [], footer: [], claims: [],
  };

  // 1. Name every non-blank line.
  const facts: Fact[] = [];
  for (const info of lines) {
    const t = info.text.trim();
    if (t === '') continue;
    const hit = matchingRules(info.section, t, rules)[0];
    const fact: Fact = { info, text: t, rule: hit?.rule.id ?? 'notes', m: hit?.m ?? ([t] as unknown as RegExpExecArray), mark: markOf(info.color) };
    facts.push(fact);
  }
  const claim = (f: Fact, rule = f.rule) => model.claims.push({ line: f.info.index, rule });
  const note = (f: Fact) => { model.notes.push({ kind: 'note', text: f.text, value: null, mark: f.mark, src: { line: f.info.index } }); };
  const textRow = <K extends string>(kind: K, f: Fact, value: string | null = firstCapture(f.m)): TextRow<K> =>
    ({ kind, text: f.text, value, mark: f.mark, src: { line: f.info.index } });

  // 2. Headline ladder: first rung that matches wins; the facts it takes leave the key stats.
  const firstOf = (rule: string, pred?: (f: Fact) => boolean) => facts.find((f) => f.rule === rule && (!pred || pred(f)));
  const taken = new Set<Fact>();
  const headRow = (role: HeadlineRole, f: Fact, value: string, extra: string | null = null, label: LabelCell | null = null): HeadlineRow => {
    taken.add(f);
    return { role, value, extra, label, mark: f.mark, src: { line: f.info.index } };
  };

  const caster = firstOf('casterBonus');
  const launcherDamage = firstOf('damage', (f) => f.m[1] !== undefined);
  const meleeDamage = firstOf('damage', (f) => f.m[1] === undefined);
  const baseShield = firstOf('baseShield');
  const armorLevel = firstOf('armorLevel');
  const itemLevel = firstOf('itemLevel');
  if (caster) {
    const rows = [headRow('casterElement', caster, caster.m[1])];
    const mon = firstOf('vsMonsters'); const pl = firstOf('vsPlayers');
    if (mon) rows.push(headRow('vsMonsters', mon, mon.m[1]));
    if (pl) rows.push(headRow('vsPlayers', pl, pl.m[1]));
    model.headline = { kind: 'caster', element: elementFromTypeWords(caster.m[1]), rows };
  } else if (launcherDamage) {
    const rows = [headRow('damageBonus', launcherDamage, launcherDamage.m[2])];
    const mod = firstOf('damageModifier'); const eb = firstOf('elementalBonus');
    if (mod) rows.push(headRow('damageModifier', mod, mod.m[1]));
    if (eb) rows.push(headRow('elementalBonus', eb, eb.m[1], eb.m[2]));
    model.headline = { kind: 'launcher', element: elementFromTypeWords(eb?.m[2]), rows };
  } else if (meleeDamage) {
    const rows = [headRow('damage', meleeDamage, meleeDamage.m[2], meleeDamage.m[3] ?? null)];
    const sp = firstOf('speed');
    if (sp) rows.push(headRow('speed', sp, sp.m[1], sp.m[2] ?? null));
    model.headline = { kind: 'melee', element: elementFromTypeWords(meleeDamage.m[3]), rows };
  } else if (baseShield) {
    const rows = [headRow('baseShield', baseShield, baseShield.m[1])];
    const eff = firstOf('effectiveShield');
    if (eff) rows.push(headRow('effectiveShield', eff, eff.m[1], '(with Shield skill)', { text: 'with your skill', src: { addition: 'label' } }));
    model.headline = { kind: 'shield', element: null, rows };
  } else if (armorLevel) {
    model.headline = { kind: 'armor', element: null, rows: [headRow('armorLevel', armorLevel, armorLevel.m[1])] };
  } else if (itemLevel) {
    model.headline = { kind: 'itemLevel', element: null, rows: [headRow('itemLevel', itemLevel, itemLevel.m[1], itemLevel.m[2])] };
  }

  // 3. Requirement bookkeeping: which wield lines are the numbered blocks, and what Arcane Lore means.
  const wieldBlocks = printedWieldBlocks(add.ints);
  const wieldLineCount = facts.filter((f) => f.rule === 'wieldRequires').length;
  const firstBlockOrdinal = wieldLineCount - wieldBlocks.length; // the last N wield lines are the blocks
  const mappable = !!add.ints && firstBlockOrdinal >= 0 && wieldBlocksMatchLines();
  let wieldOrdinal = 0;
  let arcaneNext = add.ints ? (add.ints.get(109) ?? 0) > 0 : true;
  const status = (key: ReqKey | null): StatusCell | null => {
    const v = key ? add.reqStatus?.[key] : undefined;
    return v ? { value: v, src: { addition: 'reqStatus' } } : null;
  };
  const reqRow = (verb: RequirementRow['verb'], f: Fact, text: string, reqKey: ReqKey | null): RequirementRow =>
    ({ verb, text, reqKey, status: status(reqKey), mark: f.mark, src: { line: f.info.index } });

  // 4. Place every fact.
  const stats: Fact[] = [];
  const usedRuns = new Set<number>();
  let openGroup: SpellGroup | null = null;
  for (const f of facts) {
    const ix = f.info.index;
    switch (f.rule) {
      case 'covers': case 'skill':
        model.header.subline = textRow(f.rule, f, f.m[1]); claim(f); break;
      case 'protection': {
        const p = splitProtection(f.text);
        if (p) { model.protections.push({ ...p, mark: f.mark, src: { line: ix } }); claim(f); } else { note(f); claim(f, 'notes'); }
        break;
      }
      case 'spellNames': {
        const raw = f.m[1].trim();
        if (/^unknown\.?$/i.test(raw)) {
          if (f.info.section === 'ShowMagicInfo') model.spells.info.push(textRow('unknown', f, null));
          else model.spells.names.push({ kind: 'unknown', name: raw, cantrip: false, mark: f.mark, src: { line: ix } });
        } else {
          for (const name of raw.split(', ').filter((n) => n !== '')) {
            model.spells.names.push({ kind: 'spell', name, cantrip: CANTRIP.test(name), mark: f.mark, src: { line: ix } });
          }
        }
        claim(f); break;
      }
      case 'properties': {
        for (const item of f.m[1].split(', ').filter((n) => n !== '')) {
          const tagKey = tagKeyOf(item);
          const n = tagKey ? add.tagNumbers?.[tagKey] : undefined;
          model.tags.push({ kind: 'tag', text: item, tagKey, number: n ? { text: n, src: { addition: 'tagNumber' } } : null, mark: f.mark, src: { line: ix } });
        }
        claim(f); break;
      }
      case 'cleave': case 'uniqueLimit': case 'cooldown': case 'imbueLocked': case 'tethered': case 'cloakProc':
        model.tags.push({ kind: 'sentence', text: f.text, tagKey: null, number: null, mark: f.mark, src: { line: ix } }); claim(f); break;
      case 'use': {
        if (!usedRuns.has(f.info.runIndex)) { usedRuns.add(f.info.runIndex); placeUse(f.info.runIndex); }
        claim(f); break;
      }
      case 'levelRestriction':
        model.requirements.push(reqRow('Restricted', f, f.text, 'level:restriction')); claim(f); break;
      case 'wieldRequires': {
        const ord = wieldOrdinal++;
        const key = mappable && ord >= firstBlockOrdinal ? (`wield:${wieldBlocks[ord - firstBlockOrdinal]}` as ReqKey) : null;
        model.requirements.push(reqRow('Wield', f, f.m[1], key)); claim(f); break;
      }
      case 'throneRequires':
        model.requirements.push(reqRow('Use', f, f.m[1], null)); claim(f); break;
      case 'useLevel':
        model.requirements.push(reqRow('Use', f, f.text.replace(/^Use requires /, '').replace(/\.$/, ''), 'use:level')); claim(f); break;
      case 'useSkill':
        model.requirements.push(reqRow('Use', f, f.text.replace(/^Use requires /, '').replace(/\.$/, ''), 'use:skill')); claim(f); break;
      case 'useSpec':
        model.requirements.push(reqRow('Use', f, f.text.replace(/^Use requires /, '').replace(/\.$/, ''), 'use:spec')); claim(f); break;
      case 'activation': {
        for (const part of f.m[1].split(', ').filter((p) => p !== '')) {
          let key: ReqKey;
          const kv = /^(.+): \d+$/.exec(part);
          if (/^Allegiance Rank: \d+$/.test(part)) key = 'activate:rank';
          else if (kv && ATTRIBUTES.has(kv[1])) key = 'activate:attribute';
          else if (kv && VITALS.has(kv[1])) key = 'activate:vital';
          else if (kv && kv[1] === 'Arcane Lore' && arcaneNext) { key = 'activate:arcaneLore'; arcaneNext = false; }
          else if (kv) key = 'activate:skill';
          else key = 'activate:heritage';
          model.requirements.push(reqRow('Activation', f, part, key));
        }
        claim(f); break;
      }
      case 'onlyActivatedBy':
        model.requirements.push(reqRow(null, f, f.text, null)); claim(f); break;
      case 'set':
        model.setRatings.push(textRow('set', f)); claim(f); break;
      case 'ratings': {
        for (const entry of f.m[1].split(', ').filter((e) => e !== '')) {
          model.setRatings.push({ kind: 'rating', text: entry, value: /(\d+)$/.exec(entry)?.[1] ?? null, mark: f.mark, src: { line: ix } });
        }
        claim(f); break;
      }
      case 'vitality':
        model.setRatings.push(textRow('vitality', f)); claim(f); break;
      case 'spellcraft': case 'mana': case 'manaCost': case 'manaCostNote':
        model.spells.info.push(textRow(f.rule, f)); claim(f); break;
      case 'spellDescriptionsHeader': case 'enchantmentsHeader': {
        openGroup = { group: f.rule === 'spellDescriptionsHeader' ? 'intrinsic' : 'enchantment', header: textRow('spellGroupHeader', f, null), entries: [] };
        model.spells.groups.push(openGroup); claim(f); break;
      }
      case 'spellDescription': {
        if (!openGroup) { openGroup = { group: 'intrinsic', header: null, entries: [] }; model.spells.groups.push(openGroup); }
        const body = f.m[1];
        const at = body.indexOf(': ');
        openGroup.entries.push({ name: at < 0 ? body : body.slice(0, at), description: at < 0 ? '' : body.slice(at + 2), mark: f.mark, src: { line: ix } });
        claim(f); break;
      }
      case 'notes':
        note(f); claim(f); break;
      default: {
        if (FOOTER_KIND[f.rule]) { model.footer.push(textRow(FOOTER_KIND[f.rule], f)); claim(f); }
        else if (DESCRIPTION_KIND[f.rule]) { model.description.push(textRow(DESCRIPTION_KIND[f.rule], f, null)); claim(f); }
        else if (STAT_KIND[f.rule]) { stats.push(f); claim(f); }
        else { note(f); claim(f, 'notes'); }
      }
    }
  }

  // Key stats: every named stat line the headline did not take, in print order.
  for (const f of stats) if (!taken.has(f)) model.keyStats.push(textRow(STAT_KIND[f.rule], f));

  // Cantrips first, everything else in the builder's order.
  model.spells.names = [...model.spells.names.filter((n) => n.cantrip), ...model.spells.names.filter((n) => !n.cantrip)];

  // Claims in line order.
  model.claims.sort((a, b) => a.line - b.line);
  return model;

  /**
   * The count-based guess (the last N wield lines are the N printed blocks) holds only if each of those lines reads
   * like its block: types 1-7, 9, 10 end with the difficulty, 8 starts with trained/specialized, 11 and 12 end with
   * their fixed word. One mismatch (an extra or missing builder line) and no wield line gets a key.
   */
  function wieldBlocksMatchLines(): boolean {
    const ints = add.ints;
    if (!ints) return false;
    const wield = facts.filter((f) => f.rule === 'wieldRequires');
    const first = wield.length - wieldBlocks.length;
    if (first < 0) return false;
    return wieldBlocks.every((block, i) => {
      const [rId, , dId] = WIELD_BLOCK_IDS[block - 1];
      const req = ints.get(rId); const diff = ints.get(dId);
      const printed = wield[first + i].m[1];
      if (req === undefined || diff === undefined) return false;
      if (req === 8) return /^(?:trained|specialized) /i.test(printed);
      if (req === 11) return printed.endsWith(' type');
      if (req === 12) return printed.endsWith(' race');
      return printed.endsWith(` ${diff}`);
    });
  }

  /** The server's Use string: own text and its "Property Details:" / "Weapon Mods:" blocks, mapped back onto lines. */
  function placeUse(runIndex: number): void {
    const run = text.runs[runIndex];
    const first = runFirstLine[runIndex];
    const segs = run.text.split('\n');
    const line = (j: number): LineInfo | undefined => lines[first + j];
    const aligned = first >= 0 && segs.every((s, j) => line(j)?.text === s);
    const ownOnly = () => {
      segs.forEach((s, j) => { if (s.trim() !== '') model.serverDetail.own.push({ kind: 'useText', text: s.trim(), value: null, mark: markOf(line(j)?.color ?? 0), src: { line: first + j } }); });
    };
    if (!aligned) { ownOnly(); return; }

    const split = splitUseText(run.text);
    if (split.blocks.length === 0) { ownOnly(); return; }

    const own: TextRow<'useText'>[] = [];
    const blocks: ServerDetailBlock[] = [];
    let j = 0;
    const ownLines = split.own === null ? 0 : split.own.split('\n').length;
    for (; j < ownLines; j++) if (segs[j].trim() !== '') own.push({ kind: 'useText', text: segs[j].trim(), value: null, mark: markOf(line(j)!.color), src: { line: first + j } });
    let ok = true;
    for (const block of split.blocks) {
      while (j < segs.length && segs[j].trim() === '') j++;
      if (segs[j] !== `${block.title}:`) { ok = false; break; }
      const out: ServerDetailBlock = { title: block.title, header: { kind: 'blockHeader', text: segs[j], value: null, mark: null, src: { line: first + j } }, bullets: [] };
      j++;
      for (const bullet of block.bullets) {
        while (j < segs.length && segs[j].trim() === '') j++;
        const s = segs[j];
        if (s === undefined || !(s === bullet || s === `- ${bullet}`)) { ok = false; break; }
        out.bullets.push({ kind: 'bullet', text: bullet, value: null, mark: markOf(line(j)!.color), src: { line: first + j } });
        j++;
      }
      if (!ok) break;
      blocks.push(out);
    }
    if (ok && segs.slice(j).every((s) => s.trim() === '')) { model.serverDetail.own.push(...own); model.serverDetail.blocks.push(...blocks); }
    else ownOnly();
  }
}

/** Every row of a model that carries a source, flattened (for the coverage and provenance checks). */
export function allSourcedRows(m: PopoverModel): Array<{ section: string; row: { src: RowSource } }> {
  const out: Array<{ section: string; row: { src: RowSource } }> = [];
  const put = (section: string, rows: Array<{ src: RowSource }>) => rows.forEach((row) => out.push({ section, row }));
  out.push({ section: 'header.title', row: m.header.title });
  if (m.header.icon) out.push({ section: 'header.icon', row: m.header.icon });
  if (m.header.subline) out.push({ section: 'header.subline', row: m.header.subline });
  if (m.headline) m.headline.rows.forEach((r) => { out.push({ section: 'headline', row: r }); if (r.label) out.push({ section: 'headline.label', row: r.label }); });
  put('keyStats', m.keyStats); put('protections', m.protections); put('tags', m.tags);
  m.tags.forEach((t) => { if (t.number) out.push({ section: 'tags.number', row: t.number }); });
  put('serverDetail.own', m.serverDetail.own);
  m.serverDetail.blocks.forEach((b) => { out.push({ section: 'serverDetail.header', row: b.header }); put('serverDetail.bullets', b.bullets); });
  put('spells.names', m.spells.names); put('spells.info', m.spells.info);
  m.spells.groups.forEach((g) => { if (g.header) out.push({ section: 'spells.header', row: g.header }); put('spells.entries', g.entries); });
  put('setRatings', m.setRatings); put('requirements', m.requirements);
  m.requirements.forEach((r) => { if (r.status) out.push({ section: 'requirements.status', row: r.status }); });
  put('notes', m.notes); put('description', m.description); put('footer', m.footer);
  return out;
}
