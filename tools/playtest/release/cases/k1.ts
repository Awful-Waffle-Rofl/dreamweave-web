/** K-1: listings close by age, the item stays in the vault and can be listed again (ACE #2953, market #204). Private server only. */
import type { ReleaseCase } from '../lib.ts';
import { list, needRealm, openSite, rejoin, settled, sitePlayer, stock, toMarketplace, vault } from '../market-steps.ts';

const OLD = { wcid: 296, name: 'Crown' };
const NEW = { wcid: 350, name: 'Broad Sword' };

export const k1: ReleaseCase = {
  id: 'K-1',
  title: 'Listings close, items stay',
  needs: { clients: ['staff'], market: true },
  timeLimitS: 600,
  async run(ctx) {
    const { staff } = ctx;
    const realm = needRealm(ctx);
    await stock(ctx, staff, [`@ci ${OLD.wcid}`, `@ci ${NEW.wcid}`]);
    const oldId = await list(ctx, staff, OLD.name, 1);
    const newId = await list(ctx, staff, NEW.name, 1);
    const days = (await staff.send('@fetchlong market_listing_max_days', { until: /market_listing_max_days/ })).join(' ');
    ctx.log(`setting: ${days}`);

    const site = await openSite(ctx, realm);
    let seller = await sitePlayer(site, staff);
    await ctx.sleep(7000);
    const before = await seller.myListings();
    const ours = before.filter((l) => l.id === oldId || l.id === newId);
    ctx.check('each row says when it closes', ours.length === 2 && before.every((l) => /^closes in (59|60) days$/.test(l.closes ?? '')), `My Listings: ${before.map((l) => `#${l.id} ${l.name}: ${l.closes ?? 'no closing text'}`).join('; ') || 'empty'}`);

    // Age ONE listing past the limit in the realm's own database; the server reads created_At at boot, as it would for a listing that aged by itself.
    realm.sql(`UPDATE market_listing SET created_At = UTC_TIMESTAMP() - INTERVAL 61 DAY WHERE id = ${oldId}`);
    realm.sql(`UPDATE market_listing SET created_At = UTC_TIMESTAMP() - INTERVAL 1380 HOUR WHERE id = ${newId}`);
    const mark = realm.log().length;
    await realm.restart();
    await rejoin(ctx, staff); // first, so that a later failure does not leave the next case without a staff client
    const closedRe = new RegExp(`\\[MARKET\\] listing ${oldId} expired[^\\n]*`);
    const closed = await staff.waitFor(async () => closedRe.exec(realm.log().slice(mark))?.[0], 90_000);
    ctx.check('the pass 30 s after a start closes the old listing', !!closed, closed ?? `no "listing ${oldId} expired" line in the server log 90 s after the restart`);
    const summary = /\[MARKET\] listing expiry pass:[^\n]*/.exec(realm.log().slice(mark))?.[0] ?? 'no pass summary';

    await ctx.sleep(8000);
    seller = await sitePlayer(site, staff);
    const after = await settled(staff, () => seller.myListings(), (rows) => !rows.some((l) => l.id === oldId) && rows.some((l) => l.id === newId));
    const kept = after.find((l) => l.id === newId);
    ctx.check('the listing is gone from My Listings, the younger one stays', !after.some((l) => l.id === oldId) && !!kept, `My Listings: ${after.map((l) => `#${l.id} ${l.name} ${l.closes ?? ''}`).join('; ') || 'empty'}; ${summary}`);
    ctx.check('a listing with two and a half days left says it closes in 2 days', kept?.closes === 'closes in 2 days', `#${newId}: ${kept?.closes ?? 'no row'}`);

    await toMarketplace(ctx, staff);
    await staff.send('/mule', { timeoutMs: 5000, quietMs: 1500 });
    await ctx.sleep(4000);
    const entry = (await vault(ctx, staff)).find((e) => e.name === OLD.name);
    ctx.check('the item is still in the vault, unlisted', !!entry && entry.listing === null && entry.count === 1, entry ? `/market vault: ${entry.entry}. ${entry.count} x ${entry.name}${entry.listing ? ` [listed #${entry.listing}]` : ''}` : `no ${OLD.name} in /market vault`);
    const again = await list(ctx, staff, OLD.name, 1);
    ctx.check('it can be listed again', again !== oldId, `listed again as #${again} (was #${oldId})`);
    ctx.person('the listing is aged in the database, not waited for: nobody has seen one reach 60 days by the calendar');
  },
};
