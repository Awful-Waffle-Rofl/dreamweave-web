/** K-5: Browse order, search and pages (market #202). Private server only. The page size is lowered so that a few listings make two pages. */
import type { ReleaseCase } from '../lib.ts';
import { repeated } from '../market.ts';
import { BAG_NAME, list, needRealm, openSite, sitePlayer, stock } from '../market-steps.ts';

const PAGE = 5;
const ITEMS: ReadonlyArray<{ command: string; name: string }> = [
  { command: '@cisalvage GreenGarnet', name: BAG_NAME },
  { command: '@ci 1549', name: 'Scroll of Armor Other' },
  { command: '@ci 44', name: 'Buckler' },
  { command: '@ci 93', name: 'Round Shield' },
  { command: '@ci 314', name: 'Dagger' },
  { command: '@ci 303', name: 'Hand Axe' },
  { command: '@ci 118', name: 'Cap' },
];

export const k5: ReleaseCase = {
  id: 'K-5',
  title: 'Browse order, search and pages',
  needs: { clients: ['staff'], market: true },
  timeLimitS: 420,
  async run(ctx) {
    const { staff } = ctx;
    const realm = needRealm(ctx);
    await stock(ctx, staff, ITEMS.map((i) => i.command));
    const ids = new Map<string, number>();
    // Spaced out so that each listing has its own creation second.
    for (const item of ITEMS) { ids.set(item.name, await list(ctx, staff, item.name, 1)); await ctx.sleep(1100); }
    const last = ids.get(ITEMS.at(-1)!.name)!;

    const site = await openSite(ctx, realm, { window: PAGE });
    const viewer = await sitePlayer(site, staff);
    await ctx.sleep(7000);

    const all = await viewer.browse();
    const show = (rows: ReadonlyArray<{ id: number; name: string }>): string => rows.map((r) => `#${r.id} ${r.name}`).join(', ') || 'nothing';
    ctx.check('the item listed last is first', all.rows[0]?.id === last, `${all.count}; page 1: ${show(all.rows)}; listed last: #${last}`);

    const garnet = await viewer.search('green garnet');
    ctx.check('"green garnet" finds the bag', garnet.rows.some((r) => r.id === ids.get(BAG_NAME)), `${garnet.count}: ${show(garnet.rows)}`);
    const scroll = await viewer.search('scroll');
    ctx.check('"scroll" finds the scroll', scroll.rows.some((r) => r.id === ids.get('Scroll of Armor Other')), `${scroll.count}: ${show(scroll.rows)}`);

    const one = await viewer.clear();
    const two = await viewer.next();
    const again = repeated(one.rows.map((r) => String(r.id)), two.rows.map((r) => String(r.id)));
    const seen = new Set([...one.rows, ...two.rows].map((r) => r.id));
    const missing = [...ids.values()].filter((id) => !seen.has(id));
    ctx.check('page 2 continues without repeats', two.rows.length > 0 && again.length === 0 && missing.length === 0, `page size ${PAGE} (released 200); ${two.count}; page 1: ${show(one.rows)}; page 2: ${show(two.rows)}; repeated: ${again.length}; missing: ${missing.length}`);
    ctx.person('paging at the released page size of 200 rows needs over 200 listings, on three accounts at the least');
  },
};
