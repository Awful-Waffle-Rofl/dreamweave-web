/**
 * B-3: materials in item names (web #1045). A new plain character gets a Green Garnet salvage bag (`@cisalvage`, stored name without the
 * material) and a Salvaged Linen (wcid 20987, stored name WITH its material: the "never twice" case), and every place a name shows is read
 * from the page. The staff character reads a corpse of its own kill, and a vendor with material items is read by the plain character.
 */
import { MATERIAL_NAMES } from '../../../../packages/shared/src/loot/MaterialTypes.ts';
import type { CaseContext, ReleaseCase, ReleaseClient } from '../lib.ts';
import { handOver, recall, summon, teleloc } from './common.ts';
import { ASSESS_TEXTS, corpseNames, countOf, createMonster, FAR_SPOT, hookText, hoverItem, immortal, materialName, materialNameProblem, nearbyGuid, oneLine, press, realmLine, select, snap, staffTargets, toRealm0, until, visibleTexts } from '../web.ts';

const LINEN_WCID = 20987;
/** A low-level monster first; the Monouga's larger loot only if no material item turned up. */
const MONSTERS: Array<[number, string]> = [[192, 'Drudge Prowler'], [192, 'Drudge Prowler'], [192, 'Drudge Prowler'], [4212, 'Tremendous Monouga'], [4212, 'Tremendous Monouga']];
/** Colosseum Coin Collector (ace_world_prod landblock_instance: 0x00AF0139 at 53, -10): sells "Foolproof" gems that carry a material. */
const VENDOR = { name: 'Colosseum Coin Collector', cell: 0x00af0139, x: 53, y: -13, z: 0.01 };
const MATERIALS = Object.values(MATERIAL_NAMES).filter((m) => m !== 'Unknown');

interface Held { guid: number; name: string; wcid?: number; where: string }
const held = (c: ReleaseClient): Promise<Held[]> => c.evaluate<Held[]>('window.__acAgent.inventory().map((i) => ({ guid: i.guid, name: i.name, wcid: i.wcid, where: i.where }))');
/** The names drawn for one item right now, each judged. */
function judge(ctx: CaseContext, place: string, texts: string[], raw: string, material: string): void {
  const problems = texts.map((t) => ({ t, p: materialNameProblem(t, raw, material) })).filter((x) => x.p !== null);
  ctx.check(`${place}: "${materialName(raw, material)}"`, texts.length > 0 && problems.length === 0,
    oneLine(texts.length === 0 ? `no name drawn holding "${raw}" or "${materialName(raw, material)}"` : problems.length > 0 ? problems.map((x) => `"${x.t}" ${x.p}`).join('; ') : texts.map((t) => `"${t}"`).join(', ')));
}

/** What the page shows that names this item: visible drawn text holding its core word, the hover tooltip left out. */
async function drawn(c: ReleaseClient, core: string): Promise<string[]> {
  await c.evaluate("document.body.dispatchEvent(new MouseEvent('mousemove', { bubbles: true, clientX: 0, clientY: 0 }))");
  await c.sleep(1200);
  return [...new Set((await visibleTexts(c, core)).map((s) => s.text))];
}

interface Sample { raw: string; material: string; core: string; guid: number }

async function packAndAssess(ctx: CaseContext, c: ReleaseClient, s: Sample): Promise<void> {
  const want = materialName(s.raw, s.material);
  const h = await hoverItem(c, s.core);
  judge(ctx, `pack cell tooltip (${s.material})`, h.cell === null ? [] : [h.cell], s.raw, s.material);
  judge(ctx, `hover in the pack (${s.material})`, h.shown, s.raw, s.material);
  await select(c, s.guid);
  judge(ctx, `selected in the pack (${s.material})`, await drawn(c, s.core), s.raw, s.material);
  await press(c, 'Examine Selected Object');
  await until(c, `(${ASSESS_TEXTS} || []).some((t) => t.includes(${JSON.stringify(s.core)}))`, 8000);
  await c.sleep(1200);
  const all = await c.evaluate<string[] | null>(ASSESS_TEXTS);
  const texts = (all ?? []).filter((t) => t.includes(s.core));
  await snap(ctx, c, `b3-assess-${s.material.replace(/\W/g, '')}`);
  if (all === null) ctx.skip(`assess window (${s.material})`, 'the assess window did not open');
  else {
    ctx.check(`assess window names it (${s.material})`, texts.some((t) => t.includes(want)), `texts inside the assess window: ${all.slice(0, 8).join(' | ')}`);
    judge(ctx, `assess window (${s.material})`, texts, s.raw, s.material);
  }
  await press(c, 'Examine Selected Object');
}

async function ground(ctx: CaseContext, c: ReleaseClient, s: Sample): Promise<void> {
  await press(c, 'ShowHideInventoryPanel'); // the pack shut, so only the ground item can be named
  ctx.restore('pick the dropped item up', (raw) => raw.plain.evaluate(`window.__acAgent.pickUp(${s.guid})`));
  await c.evaluate(`window.__acAgent.drop(${s.guid})`);
  if (!(await c.waitFor(async () => !(await held(c)).some((i) => i.guid === s.guid), 8000))) return ctx.skip(`on the ground (${s.material})`, 'the item could not be dropped');
  await c.sleep(1500);
  await select(c, s.guid);
  judge(ctx, `on the ground, selected (${s.material})`, await drawn(c, s.core), s.raw, s.material);
  await snap(ctx, c, 'b3-ground');
}

/** No material named twice, and the client's material, where one is, at the front. */
function doubled(texts: string[]): string[] {
  return texts.filter((t) => MATERIALS.some((m) => countOf(t, `${m} `) > 1 || new RegExp(`^(\\d+ )?${m} .*\\b${m}\\b`).test(t)));
}

/** The item cells on screen, by object id. */
const CELLS = "[...document.querySelectorAll('[data-ac-tooltip-text][data-ac-item-guid]')].filter((e) => e.getBoundingClientRect().width > 0).map((e) => ({ guid: Number(e.dataset.acItemGuid), text: e.dataset.acTooltipText.split(String.fromCharCode(10))[0] }))";
interface Cell { guid: number; text: string }
/** The open corpse's items as the client holds them, with their material. */
const CONTENTS = '(window.__ac.gameUI.containerItems || []).map((i) => ({ guid: i.guid, name: i.name, materialType: i.materialType }))';

async function corpse(ctx: CaseContext, staff: ReleaseClient): Promise<void> {
  // A far spot of the staff's own, so nobody else stands by the monster.
  await recall(ctx, staff, '/mp', 0x01f5);
  await teleloc(ctx, staff, FAR_SPOT);
  await hookText(staff);
  await immortal(ctx, staff);
  const checked: string[] = [], problems: string[] = [], shown: string[] = [];
  const tried: string[] = [];
  const old = new Set<number>();
  for (const [wcid, name] of MONSTERS) {
    const mob = await createMonster(ctx, staff, wcid);
    if (!mob) { tried.push(`@create ${wcid} made nothing`); continue; }
    await select(staff, mob);
    await staff.send('@smite', { timeoutMs: 4000, quietMs: 1000 });
    const find = `(window.__acAgent.observe({ radius: 60, max: 3000 }).nearby.filter((o) => o.name === ${JSON.stringify(`Corpse of ${name}`)}).map((o) => o.guid))`;
    const body = await staff.waitFor(async () => (await staff.evaluate<number[]>(find)).find((g) => !old.has(g)), 20_000);
    if (!body) { tried.push(`no corpse of ${name}`); continue; }
    old.add(body);
    const before = new Set((await staff.evaluate<Cell[]>(CELLS)).map((x) => x.guid));
    const used = await staff.evaluate<{ ok: boolean; message: string }>(`window.__acAgent.use(${body})`);
    await staff.sleep(5000);
    const inside = (await staff.evaluate<Cell[]>(CELLS)).filter((x) => !before.has(x.guid));
    const judged = corpseNames(inside, await staff.evaluate<Array<{ guid: number; name: string; materialType?: number }>>(CONTENTS), MATERIAL_NAMES);
    tried.push(`${name}: ${inside.length} items, ${judged.checked.length} with a material${inside.length ? '' : ` (${oneLine(used.message)})`}`);
    shown.push(...inside.map((x) => x.text));
    checked.push(...judged.checked);
    problems.push(...judged.problems);
    await snap(ctx, staff, 'b3-corpse');
    if (judged.checked.length > 0) break;
  }
  if (checked.length === 0) return ctx.skip('on a corpse', `no item with a material was read: ${tried.join('; ')}; items: ${shown.join('; ') || 'none'}`);
  ctx.check('on a corpse: every item with a material reads with it in front, once', problems.length === 0 && doubled(shown).length === 0,
    oneLine(`${tried.join('; ')} || with a material: ${checked.join('; ')} || all: ${shown.join('; ')}${problems.length ? ` || wrong: ${problems.join('; ')}` : ''}${doubled(shown).length ? ` || doubled: ${doubled(shown).join('; ')}` : ''}`));
}

/** Each ware's hover text (first line) in the category on show. */
const WARES = "[...document.querySelectorAll('[data-item-cell]')].filter((e) => e.getBoundingClientRect().width > 0).map((e) => (e.dataset.acTooltipText || '').split(String.fromCharCode(10))[0])";
/** Opens the vendor's category menu (element 0x100000bf) and gives its rows. */
async function menuRows(c: ReleaseClient): Promise<string[]> {
  if (!(await c.evaluate<boolean>("!!document.querySelector('[data-vendor-filter-list]')"))) {
    await c.evaluate(`(() => { const e = [...document.querySelectorAll('[data-element-id="0x100000bf"]')].find((x) => x.getBoundingClientRect().width > 0); if (e) e.click(); })()`);
    await c.sleep(800);
  }
  return c.evaluate<string[]>("[...((document.querySelector('[data-vendor-filter-list]') || {}).children || [])].map((r) => { const t = r.querySelector('[data-rc-text]'); return (t && t.dataset.rcText) || r.textContent || ''; })");
}

async function vendor(ctx: CaseContext, staff: ReleaseClient, c: ReleaseClient): Promise<void> {
  await recall(ctx, staff, '/mp', 0x01f5);
  await toRealm0(ctx, staff, VENDOR);
  await staff.send(`@teletome ${c.name}`, { timeoutMs: 3000, quietMs: 500 });
  if (!(await c.waitFor(async () => ((await c.self()).cell >>> 16) === (VENDOR.cell >>> 16), 25_000))) return ctx.skip('at a vendor', 'the plain character did not arrive at the vendor');
  await c.sleep(5000);
  const realm = await realmLine(c);
  if (!/\[REALM\] id=0\b/.test(realm)) return ctx.skip('at a vendor', `the plain character is not in realm 0: ${realm}`);
  if (!(await until(c, nearbyGuid(VENDOR.name), 15_000))) return ctx.skip('at a vendor', `the ${VENDOR.name} is not there for the plain character`);
  const r = await c.evaluate<{ ok: boolean; message: string }>(`window.__acAgent.vendorAt(${JSON.stringify(VENDOR.name)})`);
  await until(c, `${WARES}.length > 0`, 10_000);
  await c.sleep(1500);
  const seen = new Set<string>();
  const categories = await menuRows(c);
  let shownIn = '';
  let cells = 0;
  for (let row = 0; row < categories.length && !shownIn; row++) {
    await menuRows(c);
    await c.evaluate(`document.querySelector('[data-vendor-filter-list]').children[${row}].click()`);
    await c.sleep(1200);
    const tips = await c.evaluate<string[]>(WARES);
    // Each ware is selected in turn: the name over the list is then that ware's.
    for (let i = 0; i < tips.length; i++) {
      await c.evaluate(`(() => { const e = [...document.querySelectorAll('[data-item-cell]')].filter((x) => x.getBoundingClientRect().width > 0)[${i}]; if (e) e.click(); })()`);
      await c.sleep(400);
      for (const t of await visibleTexts(c, 'Foolproof')) seen.add(oneLine(t.text));
    }
    for (const t of tips) if (t.includes('Foolproof')) seen.add(t);
    if (seen.size > 0) { shownIn = categories[row]!; cells = tips.length; } // "Foolproof" gems sit behind the other gems in one category
  }
  await snap(ctx, c, 'b3-vendor');
  if (seen.size === 0) return ctx.skip('at a vendor', oneLine(`no "Foolproof" name in any category (${categories.join(', ') || 'the category menu did not open'}); the server's list names "Foolproof" ${countOf(r.message, 'Foolproof')} times: ${r.message.slice(0, 160)}`));
  const texts = [...seen];
  const right = (t: string): boolean => MATERIALS.some((m) => new RegExp(`^(\\d+ )?${m} Foolproof\\b`).test(t) && countOf(t, m) === 1);
  const bad = texts.filter((t) => !right(t));
  ctx.check('at a vendor: the material in front, never twice', bad.length === 0,
    `category "${shownIn}", ${cells} wares, ${texts.length} Foolproof names: ${texts.join('; ')}${bad.length ? ` || wrong: ${bad.join('; ')}` : ''}`);
}

export const b3: ReleaseCase = {
  id: 'B-3',
  title: 'Materials in item names',
  needs: { clients: ['staff', 'plain'] },
  timeLimitS: 900,
  async run(ctx: CaseContext) {
    const staff = ctx.staff, c = ctx.plain;
    ctx.restore('staff back to the Marketplace', (raw) => raw.staff.send('/mp', { timeoutMs: 3000, quietMs: 800 }));
    await recall(ctx, staff, '/mp', 0x01f5);
    await summon(ctx, staff, c);
    await staffTargets(ctx, staff, c);
    await hookText(c);

    const had = new Set((await held(staff)).map((i) => i.guid));
    await staff.send('@cisalvage GreenGarnet', { timeoutMs: 3000, quietMs: 600 });
    const bag = await staff.waitFor(async () => (await held(staff)).find((i) => !had.has(i.guid) && i.name.includes('Salvage')), 6000);
    ctx.require(bag, '@cisalvage GreenGarnet made no bag');
    await staff.evaluate(`window.__acAgent.give(${bag.guid}, ${JSON.stringify(c.name)}, 1)`);
    const garnet = await c.waitFor(async () => (await held(c)).find((i) => i.name.includes('Salvage (')), 8000);
    ctx.require(garnet, 'the salvage bag did not reach the plain character');
    await handOver(ctx, staff, c, LINEN_WCID);
    const linen = (await held(c)).find((i) => i.wcid === LINEN_WCID);
    ctx.require(linen, `no item ${LINEN_WCID} on the plain character`);
    const samples: Sample[] = [
      { raw: garnet.name, material: 'Green Garnet', core: 'Salvage (', guid: garnet.guid },
      { raw: linen.name, material: 'Linen', core: 'Salvaged', guid: linen.guid },
    ];
    ctx.check('automation and loot rules still see the stored names, without the added material', garnet.name.startsWith('Salvage (') && linen.name === 'Salvaged Linen',
      `agent inventory names: "${garnet.name}", "${linen.name}"`);

    await press(c, 'ShowHideInventoryPanel');
    await c.sleep(1000);
    for (const s of samples) await packAndAssess(ctx, c, s);
    await ground(ctx, c, samples[0]!);
    // A second picture of the hall, 15 s later (the far lamps were drawn plain white in one picture).
    await c.sleep(15_000);
    await snap(ctx, c, 'b3-hall-later');
    ctx.log(`  GPU of this PC's browser: ${await c.evaluate<string>("(() => { const g = document.createElement('canvas').getContext('webgl2'); const e = g && g.getExtension('WEBGL_debug_renderer_info'); return e ? g.getParameter(e.UNMASKED_RENDERER_WEBGL) : 'not readable'; })()")}`);
    await corpse(ctx, staff);
    await vendor(ctx, staff, c);
      ctx.person('a loot filter with a name rule picks the same items as before: the panel picks the .utl file through an input that is never put in the page, and the case runner hands a case no Playwright page; only the stored names the rules match on were read');
    await until(c, 'true', 100);
  },
};
