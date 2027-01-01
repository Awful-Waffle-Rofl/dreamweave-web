/**
 * B-2: one Quest List (web #1049, ACE #2954 and #2960). A new plain character gets one quest in each state from the staff character's
 * `@qst stamp`: the guide stamps and the tracker's own step rows of Content/quest-guides at ACE aa9d936ae.
 */
import type { CaseContext, ReleaseCase, ReleaseClient } from '../lib.ts';
import { amountValue, click, inSectionOrder, openQuests, orderByProblem, ORDER_UNITS, relog, snap, stampOn, staffTargets, targetPlain, until } from '../web.ts';

/** Title, the section it must land in, the rows that put it there. */
const QUESTS: Array<[string, string, string[]]> = [
  ["Amelia's Lost Toys", 'progress', ['AmeliaToysInProgress']],
  ['Tesserae', 'readyAgain', ['QuestTracker:Tesserae:noble', 'QuestTracker:Tesserae:hareltah']],
  ['Acid Axe', 'onCooldown', ['AcidAxeTurnedIn']],
  ['Cow Tipping', 'onCooldown', ['CowTipWait']],
  ['Gear Knight Construction', 'complete', ['GearKnightConstructionCompletedTakahume']],
];
const LABELS: Record<string, string> = { progress: 'In progress', readyAgain: 'Ready again', onCooldown: 'On cooldown', complete: 'Complete', unavailable: 'Not available yet', notStarted: 'Not started' };

/** Content/quest-guides/AerbaxsProdigalLugian.json at ACE aa9d936ae: level 150 and requiresGuides BurRecall, so locked AND above a lower level. */
const LOCKED_QUEST = "Aerbax's Prodigal Lugian";
const LOCKED_LEVEL = 150;

interface Row { title: string; sub: string; amount: string | null; time: string | null; red: string | null }
interface Section { id: string; label: string; count: number; folded: boolean; rows: Row[] }

/** Draws every row (the End key), then reads the sections in page order. */
const READ = `(() => {
  const body = document.querySelector('#dw-quest-log .dwql-body');
  if (!body) return null;
  body.dispatchEvent(new KeyboardEvent('keydown', { key: 'End', bubbles: true }));
  const out = [];
  for (const e of body.querySelectorAll('.dwql-bar, .dwql-row')) {
    if (e.classList.contains('dwql-bar')) { out.push({ id: e.dataset.fold, label: e.querySelector('.dwql-fold-label').textContent, count: Number(e.querySelector('.dwql-count').textContent), folded: e.getAttribute('aria-expanded') === 'false', rows: [] }); continue; }
    const s = out[out.length - 1];
    if (!s) continue;
    const t = (sel) => { const x = e.querySelector(sel); return x ? x.textContent.trim() : null; };
    s.rows.push({ title: t('.dwql-name') || '', sub: t('.dwql-subtext') || '', amount: t('.dwql-amount'), time: t('.dwql-time'), red: t('.dwql-pill.dwql-red') });
  }
  body.scrollTop = 0;
  return out;
})()`;
const PILLS = "[...document.querySelectorAll('#dw-quest-log .dwql-active .dwql-fpill')].map((p) => p.textContent)";

const read = async (c: ReleaseClient): Promise<Section[]> => { await c.sleep(600); return (await c.evaluate<Section[] | null>(READ)) ?? []; };
const brief = (s: Section[]): string => s.map((x) => `${x.label} ${x.count}${x.folded ? ' (folded)' : ''}`).join(', ');
const find = (s: Section[], title: string): string => s.filter((x) => x.rows.some((r) => r.title === title)).map((x) => x.id).join() || 'nowhere';

async function openList(c: ReleaseClient): Promise<void> {
  if (await c.evaluate<boolean>("!!document.querySelector('#dw-quest-log')")) return;
  await openQuests(c);
  await click(c, '#dw-quests-pins .dwqp-tab[data-tab="quest"]').catch(() => undefined);
  await click(c, '#dw-quests-pins .dwqp-btn', 'List');
  await until(c, "!!document.querySelector('#dw-quest-log .dwql-bar')", 30_000);
}

/** Open every folded section. */
async function unfoldAll(c: ReleaseClient): Promise<void> {
  for (let i = 0; i < 8; i++) {
    const open = await c.evaluate<boolean>("(() => { const b = document.querySelector('#dw-quest-log .dwql-bar[aria-expanded=\"false\"]'); if (!b) return false; b.click(); return true; })()");
    if (!open) return;
    await c.sleep(500);
    await c.evaluate(READ);
  }
}

export const b2: ReleaseCase = {
  id: 'B-2',
  title: 'One Quest List',
  needs: { clients: ['staff', 'plain'] },
  timeLimitS: 600,
  async run(ctx: CaseContext) {
    const staff = ctx.staff, c = ctx.plain;
    await staffTargets(ctx, staff, c);
    const level = (await c.self()).level;
    ctx.require(level < LOCKED_LEVEL, `the plain character is level ${level}: nothing here is both locked and above it`);
    ctx.restore('erase the plain character quest flags', async (raw) => {
      await targetPlain(ctx, raw.staff, raw.plain);
      await raw.staff.send('@qst erase *', { until: /erased/i, timeoutMs: 5000 });
    });
    for (const [, , rows] of QUESTS) for (const r of rows) await stampOn(staff, 'stamp', r);
    await c.send('/quest untrack', { timeoutMs: 3000, quietMs: 800 });

    await openList(c);
    await unfoldAll(c);
    const all = await read(c);
    ctx.require(all.length > 0, 'the Quest List showed no sections');
    await snap(ctx, c, 'b2-sections');
    const ids = all.map((s) => s.id);
    ctx.check('sections In progress, Ready again, On cooldown, Complete, Not available yet, Not started, in that order',
      ids.length === 6 && inSectionOrder(ids) && all.every((s) => s.label === LABELS[s.id]), brief(all));
    ctx.check('each stamped quest is in its section', QUESTS.every(([t, sec]) => find(all, t) === sec),
      QUESTS.map(([t, sec]) => `${t}: ${find(all, t)} (want ${sec})`).join('; '));
    const cooling = all.find((s) => s.id === 'onCooldown')?.rows ?? [];
    ctx.check('cooldown rows show the time left', cooling.length >= 2 && cooling.every((r) => /^<?\d+[dhm]( \d+[hm])?$/.test(r.time ?? '')),
      cooling.map((r) => `${r.title}: ${r.time}`).join('; ') || 'no cooldown rows');

    // Filters.
    await click(c, '#dw-quest-log .dwql-funnel');
    await click(c, '#dw-quest-log .dwql-rchip[data-repeat="once"]');
    let pills = await c.evaluate<string[]>(PILLS);
    let view = await read(c);
    const onceRows = view.filter((s) => s.id === 'notStarted' || s.id === 'progress').flatMap((s) => s.rows);
    ctx.check('filter One-time: a pill, and only one-time quests',
      pills.join() === 'One-time x' && find(view, 'Tesserae') === 'nowhere' && find(view, 'Acid Axe') === 'nowhere' && onceRows.length > 0 && onceRows.every((r) => r.sub.includes('one-time')),
      `pills ${pills.join(', ')}; ${brief(view)}; ${onceRows.length} in progress / not started rows, ${onceRows.filter((r) => !r.sub.includes('one-time')).length} without "one-time"`);
    await click(c, '#dw-quest-log .dwql-fpill', 'One-time');
    ctx.check('the One-time pill removes itself', (await c.evaluate<string[]>(PILLS)).length === 0 && find(await read(c), 'Acid Axe') === 'onCooldown', `pills after: ${(await c.evaluate<string[]>(PILLS)).join(', ') || 'none'}`);
    if (await c.evaluate<boolean>("!!document.querySelector('#dw-quest-log .dwql-pop[hidden]')")) await click(c, '#dw-quest-log .dwql-funnel');
    await click(c, '#dw-quest-log .dwql-rchip[data-reason="level"]');
    pills = await c.evaluate<string[]>(PILLS);
    view = await read(c);
    const gated = view.flatMap((s) => s.rows);
    ctx.check('filter Level too high: a pill, and only quests above the level', pills.join() === 'Level too high x' && view.length === 1 && view[0]!.id === 'unavailable' && gated.length > 0 && gated.every((r) => /^Lv \d+/.test(r.red ?? '')),
      `pills ${pills.join(', ')}; ${brief(view)}; rows without a red level mark: ${gated.filter((r) => !r.red).slice(0, 3).map((r) => `${r.title} (${r.sub})`).join('; ') || 'none'}; first: ${gated[0]?.title} ${gated[0]?.red}`);
    const locked = gated.filter((r) => r.sub.startsWith('Requires:'));
    const known = gated.find((r) => r.title === LOCKED_QUEST);
    ctx.check('locked and above the level: "Requires: X" with the red "Lv N+" mark',
      locked.length > 0 && locked.every((r) => /^Lv \d+\+/.test(r.red ?? '')) && !!known && known.sub.startsWith('Requires: ') && known.red === `Lv ${LOCKED_LEVEL}+`,
      `${locked.length} rows read "Requires: ..."; ${LOCKED_QUEST}: ${known ? `"${known.sub}" ${known.red}` : 'not in the filtered list'}`);
    await click(c, '#dw-quest-log .dwql-active .dwql-clear');
    view = await read(c);
    ctx.check('Clear removes the pills', (await c.evaluate<string[]>(PILLS)).length === 0 && view.length === all.length, brief(view));

    // Order by.
    for (const order of ['xp', 'luminance', 'stamps', 'mmds']) {
      const set = await c.evaluate<string>(`(() => { const s = document.querySelector('#dw-quest-log .dwql-order select'); if (![...s.options].some((o) => o.value === '${order}')) return [...s.options].map((o) => o.value).join(); s.value = '${order}'; s.dispatchEvent(new Event('change')); return 'ok'; })()`);
      if (set !== 'ok') { ctx.check(`Order by ${order}`, false, `the list does not offer it: ${set}`); continue; }
      // Wait for this order's own unit: an amount of the previous order is already on screen.
      const unit = ORDER_UNITS[order]!;
      await until(c, `[...document.querySelectorAll('#dw-quest-log .dwql-row')].some((r) => !!r.querySelector('.dwql-amount') && !r.querySelector('.dwql-time') && ${unit}.test(r.querySelector('.dwql-amount').textContent))`, 20_000);
      await c.sleep(1500);
      await unfoldAll(c);
      const sorted = (await read(c)).filter((s) => s.id !== 'onCooldown');
      const problem = orderByProblem(order, sorted.map((s) => ({ label: s.label, amounts: s.rows.map((r) => r.amount) })));
      const numbered = sorted.flatMap((s) => s.rows).filter((r) => amountValue(r.amount) !== null);
      const top = sorted.map((s) => `${s.label}: ${s.rows.slice(0, 2).map((r) => r.amount ?? '-').join(', ')}`).join('; ');
      ctx.check(`Order by ${order}: its own numbers, highest first in each section`, problem === null, `${numbered.length} numbered rows; ${problem ?? 'none out of order, none in another unit'}; top: ${top}`);
      if (order === 'xp') await snap(ctx, c, 'b2-order-xp');
    }

    ctx.person('Order by Suggested and by Rec level: what order they show is not judged by script');

    // Fold, log out and in.
    await click(c, '#dw-quest-log .dwql-bar[data-fold="notStarted"]');
    const folds = (await read(c)).map((s) => `${s.id}:${s.folded}`).join();
    ctx.require(folds.includes('notStarted:true'), `Not started did not fold: ${folds}`);
    await relog(ctx, c);
    await openList(c);
    const again = await read(c);
    const folds2 = again.map((s) => `${s.id}:${s.folded}`).join();
    ctx.check('the folded sections stay as they were after a logout and login', folds2 === folds, `before ${folds}; after ${folds2}`);
  },
};
