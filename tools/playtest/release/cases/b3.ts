/**
 * B-3: materials in item names (web #1045). A new plain character gets a Green Garnet salvage bag (`@cisalvage`, stored name without the
 * material) and a Salvaged Linen (wcid 20987, stored name WITH its material: the "never twice" case), and every place a name shows is read
 * from the page. The staff character reads a corpse of its own kill, and a vendor with material items is read by the plain character.
 */
import { MATERIAL_NAMES } from '../../../../packages/shared/src/loot/MaterialTypes.ts';
import type { CaseContext, ReleaseCase, ReleaseClient } from '../lib.ts';
import { handOver, teleloc } from './common.ts';
import { countOf, hookText, hoverItem, materialName, materialNameProblem, press, select, snap, staffTargets, until, visibleTexts } from '../web.ts';

const LINEN_WCID = 20987;
const MONSTER_WCID = 4212;
const MONSTER = 'Tremendous Monouga';
/** Colosseum Coin Collector (ace_world_prod landblock_instance: 0x00AF0139 at 53, -10): sells "Foolproof <material>" gems. */
const VENDOR = { name: 'Colosseum Coin Collector', cell: 0x00af0139, x: 53, y: -13, z: 0.01 };
const MATERIALS = Object.values(MATERIAL_NAMES).filter((m) => m !== 'Unknown');

interface Held { guid: number; name: string; wcid?: number; where: string }
const held = (c: ReleaseClient): Promise<Held[]> => c.evaluate<Held[]>('window.__acAgent.inventory().map((i) => ({ guid: i.guid, name: i.name, wcid: i.wcid, where: i.where }))');
/** Every tooltip text on the page (what each cell shows on hover). */
const tooltips = (c: ReleaseClient, needle: string): Promise<string[]> =>
  c.evaluate<string[]>(`[...document.querySelectorAll('[data-ac-tooltip-text]')].filter((e) => e.getBoundingClientRect().width > 0 && e.dataset.acTooltipText.includes(${JSON.stringify(needle)})).map((e) => e.dataset.acTooltipText)`);

/** The names drawn for one item right now, each judged. */
function judge(ctx: CaseContext, place: string, texts: string[], raw: string, material: string): void {
  const problems = texts.map((t) => ({ t, p: materialNameProblem(t, raw, material) })).filter((x) => x.p !== null);
  ctx.check(`${place}: "${materialName(raw, material)}"`, texts.length > 0 && problems.length === 0,
    texts.length === 0 ? `no name drawn holding "${raw}" or "${materialName(raw, material)}"` : problems.length > 0 ? problems.map((x) => `"${x.t}" ${x.p}`).join('; ') : texts.map((t) => `"${t}"`).join(', '));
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
  judge(ctx, `hover in the pack (${s.material})`, h.shown === null ? [] : [h.shown], s.raw, s.material);
  await select(c, s.guid);
  judge(ctx, `selected in the pack (${s.material})`, await drawn(c, s.core), s.raw, s.material);
  const before = (await visibleTexts(c, s.core)).length;
  await press(c, 'ExamineSelected');
  await c.waitFor(async () => (await visibleTexts(c, s.core)).length > before, 8000);
  const texts = await drawn(c, s.core);
  await snap(ctx, c, `b3-assess-${s.material.replace(/\W/g, '')}`);
  ctx.check(`assess window names it (${s.material})`, (await visibleTexts(c, want)).length > before, `drawn texts: ${texts.join(' | ')}`);
  judge(ctx, `assess window (${s.material})`, texts, s.raw, s.material);
  await press(c, 'ExamineSelected');
}

async function ground(ctx: CaseContext, c: ReleaseClient, s: Sample): Promise<void> {
  await press(c, 'ShowHideInventoryPanel'); // the pack shut, so only the ground item can be named
  await c.evaluate(`window.__acAgent.drop(${JSON.stringify(`#${s.guid.toString(16)}`)})`);
  if (!(await c.waitFor(async () => !(await held(c)).some((i) => i.guid === s.guid), 8000))) return ctx.skip(`on the ground (${s.material})`, 'the item could not be dropped');
  await c.sleep(1500);
  ctx.restore('pick the dropped item up', (raw) => raw.plain.evaluate(`window.__acAgent.pickUp(${JSON.stringify(`#${s.guid.toString(16)}`)})`));
  await select(c, s.guid);
  judge(ctx, `on the ground, selected (${s.material})`, await drawn(c, s.core), s.raw, s.material);
  await snap(ctx, c, 'b3-ground');
}

/** No material named twice, and the client's material, where one is, at the front. */
function doubled(texts: string[]): string[] {
  return texts.filter((t) => MATERIALS.some((m) => countOf(t, `${m} `) > 1 || new RegExp(`^(\\d+ )?${m} .*\\b${m}\\b`).test(t)));
}

async function corpse(ctx: CaseContext, staff: ReleaseClient): Promise<void> {
  // A far spot of the staff's own, so nobody else stands by the monster.
  await staff.send('@tele 82.0N, 62.0E', { timeoutMs: 3000, quietMs: 800 });
  await staff.sleep(8000);
  await hookText(staff);
  await staff.send(`@create ${MONSTER_WCID}`, { timeoutMs: 3000, quietMs: 600 });
  const mob = await until<number>(staff, `(() => { const o = window.__acAgent.observe({ radius: 30 }).objects.find((x) => x.name === '${MONSTER}'); return o ? o.guid : null; })()`, 10_000);
  if (!mob) return ctx.skip('on a corpse', `@create ${MONSTER_WCID} made no ${MONSTER}`);
  await select(staff, mob);
  await staff.send('@smite', { timeoutMs: 4000, quietMs: 1000 });
  const body = await until<number>(staff, `(() => { const o = window.__acAgent.observe({ radius: 30 }).objects.find((x) => x.name === 'Corpse of ${MONSTER}'); return o ? o.guid : null; })()`, 20_000);
  if (!body) return ctx.skip('on a corpse', 'no corpse after @smite');
  const used = await staff.evaluate<{ ok: boolean; message: string }>(`window.__acAgent.use(${JSON.stringify(`#${body.toString(16)}`)})`);
  await staff.sleep(5000);
  const items = await staff.evaluate<string[]>('(() => { const o = window.__acAgent.observe({ radius: 30 }); return ((o.container && o.container.items) || []).map((i) => i.name); })()');
  if (items.length === 0) return ctx.skip('on a corpse', `the corpse listed nothing (${used.message})`);
  const shown = await staff.evaluate<string[]>("[...document.querySelectorAll('[data-ac-tooltip-text]')].filter((e) => e.getBoundingClientRect().width > 0).map((e) => e.dataset.acTooltipText)");
  const prefixed = shown.filter((t) => MATERIALS.some((m) => t.replace(/^\d+ /, '').startsWith(`${m} `)) && !items.some((n) => t.includes(n) && t.replace(/^\d+ /, '').startsWith(n)));
  await snap(ctx, staff, 'b3-corpse');
  ctx.check('on a corpse: the material in front, never twice', prefixed.length > 0 && doubled(shown).length === 0,
    `stored names: ${items.join('; ')} || shown with a material in front: ${prefixed.join('; ') || 'none'} || doubled: ${doubled(shown).join('; ') || 'none'}`);
}

async function vendor(ctx: CaseContext, staff: ReleaseClient, c: ReleaseClient): Promise<void> {
  await teleloc(ctx, staff, VENDOR);
  await staff.send(`@teletome ${c.name}`, { timeoutMs: 3000, quietMs: 500 });
  if (!(await c.waitFor(async () => ((await c.self()).cell >>> 16) === (VENDOR.cell >>> 16), 25_000))) return ctx.skip('at a vendor', 'the plain character did not arrive at the vendor');
  await c.sleep(5000);
  const r = await c.evaluate<{ ok: boolean; message: string }>(`window.__acAgent.vendorAt(${JSON.stringify(VENDOR.name)})`);
  await c.sleep(4000);
  const texts = [...new Set([...(await tooltips(c, 'Foolproof')), ...(await visibleTexts(c, 'Foolproof')).map((s) => s.text)])];
  await snap(ctx, c, 'b3-vendor');
  if (texts.length === 0) return ctx.skip('at a vendor', `no "Foolproof" name on screen (${r.message.slice(0, 200)})`);
  const bad = texts.filter((t) => {
    const m = MATERIALS.filter((x) => t.includes(x));
    return !(m.length >= 1 && t.indexOf(m[0]!) < t.indexOf('Foolproof') && m.every((x) => countOf(t, x) === 1));
  });
  ctx.check('at a vendor: the material in front, never twice', bad.length === 0, `${texts.length} names: ${texts.slice(0, 6).join('; ')}${bad.length ? ` || wrong: ${bad.slice(0, 4).join('; ')}` : ''}`);
}

export const b3: ReleaseCase = {
  id: 'B-3',
  title: 'Materials in item names',
  needs: { clients: ['staff', 'plain'] },
  timeLimitS: 600,
  async run(ctx: CaseContext) {
    const staff = ctx.staff, c = ctx.plain;
    await staffTargets(ctx, staff, c);
    await hookText(c);

    const had = new Set((await held(staff)).map((i) => i.guid));
    await staff.send('@cisalvage GreenGarnet', { timeoutMs: 3000, quietMs: 600 });
    const bag = await staff.waitFor(async () => (await held(staff)).find((i) => !had.has(i.guid) && i.name.includes('Salvage')), 6000);
    ctx.require(bag, '@cisalvage GreenGarnet made no bag');
    await staff.evaluate(`window.__acAgent.give(${JSON.stringify(`#${bag.guid.toString(16)}`)}, ${JSON.stringify(c.name)}, 1)`);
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
    await corpse(ctx, staff);
    await vendor(ctx, staff, c);
    ctx.restore('staff back to the Marketplace', (raw) => raw.staff.send('/mp', { timeoutMs: 3000, quietMs: 800 }));
    ctx.skip('a loot filter with a name rule picks the same items as before', 'not driven: the auto-play .utl filter needs a file chosen in the panel; only the stored names it matches on were read');
    await until(c, 'true', 100);
  },
};
