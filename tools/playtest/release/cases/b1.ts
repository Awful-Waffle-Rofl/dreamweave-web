/**
 * B-1: Quests window tabs and stamp rewards (web #1046). A new plain character starts with no stamps (the count is per account); the staff
 * character stamps made-up quest names on it up to 99, then one more. `@qst stamp`, not `bestow`: bestow refuses a name with no world row.
 */
import type { CaseContext, ReleaseCase, ReleaseClient } from '../lib.ts';
import { click, killTabProblem, openQuests, relog, snap, stampOn, staffTargets, targetPlain, until } from '../web.ts';

const STEP = 100;
const GOLD = 'rgb(255, 210, 74)';
const TOAST = '#dw-quest-started-toast';
const TABS = "[...document.querySelectorAll('#dw-quests-pins .dwqp-tab')].map((b) => b.dataset.tab)";
/** The Quests icon and its number, counted only when they are really visible. */
const BADGE = "(() => { const on = (e) => !!e && e.getBoundingClientRect().width > 0 && (!e.checkVisibility || e.checkVisibility({ visibilityProperty: true, opacityProperty: true })); const i = document.querySelector('.dwap-quests'); const b = i && i.querySelector('.dwap-badge'); return { shown: on(i), badge: on(b) ? b.textContent : '', title: i ? i.title : '', colour: b ? getComputedStyle(b).backgroundColor : '' }; })()";
/** The stamp pop-up's text, only while it is visible. */
const POPUP = "(() => { const t = document.querySelector('#dw-quest-started-toast'); return t && /stamps reached/.test(t.textContent) && (!t.checkVisibility || t.checkVisibility({ visibilityProperty: true, opacityProperty: true })) ? t.textContent : null; })()";
type Badge = { shown: boolean; badge: string; title: string; colour: string };

/** Records every stamp pop-up put on the page from now on, across the relog. */
const WATCH = `(() => { window.__rcToasts = []; if (window.__rcWatch) return; window.__rcWatch = new MutationObserver((ms) => { for (const m of ms) for (const n of m.addedNodes) { const t = n.id === 'dw-quest-started-toast' ? n : n.querySelector && n.querySelector('#dw-quest-started-toast'); if (t) window.__rcToasts.push(t.textContent || ''); } }); window.__rcWatch.observe(document.body, { childList: true, subtree: true }); })()`;

async function stampsTab(c: ReleaseClient): Promise<{ total: number; label: string; ready: string | null }> {
  await openQuests(c);
  await click(c, '#dw-quests-pins .dwqp-tab[data-tab="stamps"]');
  await until(c, "!!document.querySelector('#dw-quests-pins .dwst-total')");
  return c.evaluate(`(() => { const r = document.querySelector('#dw-quests-pins'); const t = r.querySelector('.dwst-total'); const b = r.querySelector('.dwst-ready'); return { total: t ? Number(t.textContent.replace(/,/g, '')) : -1, label: (r.querySelector('.dwst-label') || {}).textContent || '', ready: b ? b.textContent : null }; })()`);
}

export const b1: ReleaseCase = {
  id: 'B-1',
  title: 'Quests window tabs and stamp rewards',
  needs: { clients: ['staff', 'plain'] },
  timeLimitS: 600,
  async run(ctx: CaseContext) {
    const staff = ctx.staff, c = ctx.plain;
    await staffTargets(ctx, staff, c);
    await openQuests(c);
    ctx.require(await until(c, "!!document.querySelector('#dw-quests-pins .dwqp-tab[data-tab=\"stamps\"]')", 20_000), `no Stamps tab: tabs ${JSON.stringify(await c.evaluate(TABS))}`);
    const tabs = await c.evaluate<string[]>(TABS);
    ctx.check('tabs Quest, Kill tasks, Stamps', tabs.join() === 'quest,killTasks,stamps', `tab row: ${tabs.join(', ')}`);

    await click(c, '#dw-quests-pins .dwqp-tab[data-tab="killTasks"]');
    await until(c, "!!document.querySelector('#dw-quests-pins .dwqp-tabbody > *')", 15_000);
    const windows = await c.evaluate<{ icons: string[]; ids: string[]; pressed: string | null; body: string; rows: number }>(`(() => { const body = document.querySelector('#dw-quests-pins .dwqp-tabbody'); const tab = document.querySelector('#dw-quests-pins .dwqp-tab[aria-pressed="true"]'); return {
      icons: [...document.querySelectorAll('.dwap-icon')].map((e) => e.className),
      ids: [...document.querySelectorAll('[id*="kill" i]')].map((e) => e.id).filter((i) => i !== 'dw-kill-task-direction' && !i.includes('style')),
      pressed: tab ? tab.dataset.tab : null, body: body ? body.textContent : '', rows: body ? body.querySelectorAll('.dwkt-row').length : 0 }; })()`);
    const tabProblem = killTabProblem(windows);
    ctx.check('kill tasks live in the Quests window, no separate window or icon',
      windows.ids.length === 0 && !windows.icons.some((i) => /kill|skull/i.test(i)) && tabProblem === null,
      `elements with "kill" in their id: ${windows.ids.join(' ') || 'none'}; icons: ${windows.icons.join(' | ')}; Kill tasks tab: ${tabProblem ?? `${windows.rows} row(s), "${windows.body.slice(0, 80)}"`}`);

    const before = await stampsTab(c);
    ctx.require(before.total >= 0 && before.total < STEP - 1, `the new account already has ${before.total} stamps`);
    // Close the window: the Quests icon shows only then.
    await click(c, '#dw-quests-pins .dwqp-x');
    ctx.restore('erase the plain character quest flags', async (raw) => {
      await targetPlain(ctx, raw.staff, raw.plain);
      await raw.staff.send('@qst erase *', { until: /erased/i, timeoutMs: 5000 });
    });

    const mark = await c.mark();
    const filler = STEP - 1 - before.total;
    for (let i = 1; i <= filler; i++) {
      await staff.raw.sendRaw(`@qst stamp RcStepB1n${i}`);
      await staff.sleep(120);
    }
    const reached = await c.waitLine(new RegExp(`Account total: ${STEP - 1}\\b`), mark, 30_000);
    ctx.require(reached.line, `the plain character never reached ${STEP - 1} stamps; last lines: ${reached.lines.slice(-3).join(' | ')}`);
    await c.sleep(4000);
    const at99 = await c.evaluate<Badge>(BADGE);
    const toast99 = (await c.evaluate<string | null>(POPUP)) ?? '';
    ctx.check(`control: at ${STEP - 1} stamps no pop-up and no number on the icon`, at99.shown && at99.badge === '' && !/stamps reached/.test(toast99), `icon shown=${at99.shown} badge="${at99.badge}" pop-up="${toast99}"`);

    await c.evaluate(WATCH);
    await stampOn(staff, 'stamp', 'RcStepB1last');
    const toast = await until<string>(c, POPUP, 20_000);
    await snap(ctx, c, 'b1-popup');
    ctx.check('passing 100 shows the pop-up', toast !== null && toast.includes('100 quest stamps reached'), toast ?? 'no pop-up in 20 s');
    const at100 = await c.evaluate<Badge>(BADGE);
    ctx.check('a gold number on the Quests icon', at100.shown && /^[1-9]/.test(at100.badge) && at100.colour === GOLD && /waiting at Watari Jun/.test(at100.title), `badge "${at100.badge}" (background ${at100.colour}), tooltip "${at100.title.replace(/\n/g, ' / ')}"`);

    if (toast !== null) {
      // The login check below counts what this watcher records, so it must be shown to record one.
      ctx.require(await c.evaluate<boolean>('window.__rcToasts.length > 0'), 'the pop-up watcher saw nothing although the pop-up is on screen');
      await click(c, `${TOAST} button`, 'Show');
      const shown = await c.waitFor(async () => c.evaluate<{ tab: string; ready: string } | null>(`(() => { const t = document.querySelector('#dw-quests-pins .dwqp-tab[aria-pressed="true"]'); const b = document.querySelector('#dw-quests-pins .dwst-ready'); return t && b ? { tab: t.dataset.tab, ready: b.textContent } : null; })()`), 8000);
      await snap(ctx, c, 'b1-show');
      ctx.check('Show opens the Stamps tab with "Ready at Watari Jun"', shown !== null && shown.tab === 'stamps' && shown.ready.includes('Ready at Watari Jun'), shown ? `tab ${shown.tab}: ${shown.ready}` : 'the Stamps tab with the ready box did not open');
    }

    // Close again so the icon (not only the window) shows at the next login.
    if (await c.evaluate<boolean>("!!document.querySelector('#dw-quests-pins')")) await click(c, '#dw-quests-pins .dwqp-x');
    await c.sleep(1000);
    await c.evaluate(WATCH);
    await relog(ctx, c);
    await c.sleep(12_000);
    const after = await c.evaluate<Badge>(BADGE);
    const toasts = await c.evaluate<string[]>('window.__rcToasts.filter((t) => /stamps reached/.test(t))');
    const onScreen = await c.evaluate<string | null>(POPUP);
    if (onScreen) toasts.push(onScreen);
    const state = await stampsTab(c);
    ctx.check('no pop-up at login (the reward still waits, so the stamp state did arrive)',
      toasts.length === 0 && state.total === STEP && state.ready !== null,
      `pop-ups since logout: ${toasts.length}; badge after login "${after.badge}"; stamps tab: ${state.total} ${state.label}; ${state.ready ?? 'no ready box'}`);
  },
};
