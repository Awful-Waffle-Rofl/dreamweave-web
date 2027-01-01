/**
 * K-4: a listing taken down stays down (ACE #2961). The buyer presses Buy on the site (the server handles it on a web thread) while the
 * seller types /market delist in game, many times over, with the delist sent at sweeping offsets; then a restart. Private server only.
 */
import type { CaseContext, ReleaseCase } from '../lib.ts';
import type { RealmControl } from '../market-realm.ts';
import { buyAnswer, closedBySale, delistAnswer, MMD, nextRaceDelayMs, raceGaps, raceOutcome, splitLines, type RaceOutcome, type RaceTry } from '../market.ts';
import { bank, checkNoLoss, create, deposit, fund, held, list, market, mmd, needRealm, openSite, rejoin, sitePlayer, TAPER, toMarketplace } from '../market-steps.ts';

const NAME = 'Prismatic Taper';
const TRIES = 14; // the site allows 15 writes a minute for one session

/** No loss line, and how many of the raced listings the server closed under a sale. */
function judgeLog(ctx: CaseContext, realm: RealmControl, ids: readonly number[]): void {
  const closed = closedBySale(realm.log(), ids);
  checkNoLoss(ctx, realm, `; ${closed.length} raced listing(s) logged "was already closed when a sale"${closed.length > 0 ? `: ${closed.map((i) => `#${i}`).join(', ')}` : ''}`);
  if (closed.length === 0) ctx.person('the server logged no sale finishing after a take-down: whether a try landed inside the window cannot be told');
}

export const k4: ReleaseCase = {
  id: 'K-4',
  title: 'A listing taken down stays down',
  needs: { clients: ['staff', 'plain'], market: true },
  timeLimitS: 720,
  async run(ctx: CaseContext) {
    const { staff, plain } = ctx;
    const realm = needRealm(ctx);
    await fund(ctx, staff, plain, TRIES + 2);
    await toMarketplace(ctx, staff);
    await deposit(ctx, staff, [await create(ctx, staff, `@ci ${TAPER} 100`), await create(ctx, staff, '@ci 45')]);
    // The control: a listing nobody takes down must still be there after the restart.
    const control = await list(ctx, staff, 'Leather Cap', 1000);

    const site = await openSite(ctx, realm);
    const buyer = await sitePlayer(site, plain);
    const ids: number[] = [];
    const tries: Array<RaceTry & { id: number }> = [];
    const counts: Record<RaceOutcome, number> = { both: 0, 'buy-refused': 0, 'delist-refused': 0, 'both-refused': 0, unclear: 0 };
    const samples: string[] = [];
    const b0 = await bank(ctx, plain);
    const s0 = await bank(ctx, staff);
    const mine0 = await held(ctx, plain, NAME); // also loads the buyer's vault, so that a purchase can deliver into it
    const theirs0 = await held(ctx, staff, NAME);

    // The search must be able to find a taper listing, or finding none after the restart would prove nothing.
    const first = await list(ctx, staff, NAME, 1, 2);
    const seen = splitLines(await market(staff, `/market search ${NAME}`, /\[MARKET\]/)).join(' | ');
    ctx.require(new RegExp(`#${first}\\b`).test(seen), `/market search ${NAME} does not find a listing that is up: ${seen}`);

    let delay = 0;
    for (let i = 0; i < TRIES; i++) {
      const id = i === 0 ? first : await list(ctx, staff, NAME, 1, 2);
      ids.push(id);
      const press = await buyer.armBuy(id, 1);
      await staff.sleep(1100); // the market command cooldown
      const since = await staff.mark();
      const wait = delay;
      const pressed = () => press().catch((e: Error) => ({ success: null, error: `no answer: ${e.message.split('\n')[0]}` }));
      const [flash] = await Promise.all([pressed(), (async () => { await new Promise((r) => setTimeout(r, wait)); await staff.raw.sendRaw(`/market delist ${id}`); })()]);
      const answer = await staff.waitLine(/\[MARKET\]/, since, 8000);
      const bought = buyAnswer(flash);
      const delisted = delistAnswer(answer.line === null ? [] : [answer.line], id);
      tries.push({ id, bought, delisted });
      const outcome = raceOutcome(bought, delisted);
      counts[outcome]++;
      samples.push(`#${id} +${delay}ms ${outcome}${flash.error ? ` (${flash.error.slice(0, 40)})` : ''}`);
      delay = nextRaceDelayMs(delay, outcome);
      await ctx.sleep(1500);
    }
    ctx.log(`race: ${samples.join('; ')}`);

    // A take-down that was not answered is sent again, so that the checks below do not blame the game for it; those tries do not count (raceGaps).
    const refused = tries.filter((t) => t.delisted === false).map((t) => `#${t.id}`);
    const stuck: number[] = [];
    for (const t of tries.filter((x) => x.delisted === null)) {
      const again = delistAnswer(await market(staff, `/market delist ${t.id}`, /\[MARKET\]/), t.id);
      const active = realm.sql(`SELECT id FROM market_listing WHERE id = ${t.id} AND status = 0`).length > 0;
      if (active && again === false) refused.push(`#${t.id}`);
      else if (again === null && active) stuck.push(t.id);
    }
    ctx.check('no take-down was refused', refused.length === 0, refused.length === 0 ? `${ids.length} tries` : `refused: ${refused.join(', ')}; ${samples.join('; ')}`);

    const sales = realm.sql(`SELECT COUNT(*), COALESCE(SUM(count), 0), COALESCE(SUM(price_Mmd_Total), 0) FROM market_transaction WHERE status = 1 AND listing_Id IN (${ids.join(',')})`)[0]!.map(Number);
    const [n, units, paid] = sales as [number, number, number];
    const b1 = await bank(ctx, plain);
    const s1 = await bank(ctx, staff);
    const mine1 = await held(ctx, plain, NAME);
    const theirs1 = await held(ctx, staff, NAME);
    ctx.check('money adds up over the race: the buyer paid and the seller got exactly the recorded sales', b0 - b1 === paid * MMD && s1 - s0 === paid * MMD, `${n} recorded sales for ${paid} MMD; buyer ${mmd(b0)} -> ${mmd(b1)}, seller ${mmd(s0)} -> ${mmd(s1)}`);
    ctx.check('tapers add up: each recorded unit moved once, none lost, none doubled', mine1 - mine0 === units && theirs0 - theirs1 === units, `${units} units recorded; vault: buyer ${mine0} -> ${mine1}, seller ${theirs0} -> ${theirs1}`);
    const gaps = raceGaps(tries);
    for (const g of gaps) ctx.skip(g.label, `${g.reason}: ${samples.join('; ')}`);
    const purchases = tries.filter((t) => t.bought === true).length;
    if (tries.every((t) => t.bought !== null)) ctx.check('the site told the buyer of exactly the recorded sales', purchases === n, `${purchases} "Bought" answers, ${n} recorded sales; ${JSON.stringify(counts)}`);
    // A listing nobody could take down is still up: what follows would blame the game for it. The log is read first, as it stands.
    if (stuck.length > 0) judgeLog(ctx, realm, ids);
    ctx.require(stuck.length === 0, `the take-down of listing(s) ${stuck.join(', ')} was sent twice and never answered`);
    const rows = realm.sql(`SELECT id, status FROM market_listing WHERE id IN (${ids.join(',')}) AND status = 0`);
    ctx.check('no raced listing is left Active in the database', rows.length === 0, rows.length === 0 ? `${ids.length} listings, none Active; answers: ${JSON.stringify(counts)}` : `still Active: ${rows.map((r) => r[0]).join(', ')}`);

    await realm.restart();
    await rejoin(ctx, staff);
    judgeLog(ctx, realm, ids); // after the restart: boot recovery can log a loss line on the way back up
    const hits = splitLines(await market(staff, `/market search ${NAME}`, /\[MARKET\]/));
    ctx.check('after the restart the taper listings are not listed', /Nothing listed matches/.test(hits.join(' ')), `/market search ${NAME}: ${hits.join(' | ')}`);
    const other = splitLines(await market(staff, '/market search Leather Cap', /\[MARKET\]/));
    ctx.check('control: the listing nobody took down is still found', new RegExp(`#${control}\\b`).test(other.join(' ')), `/market search Leather Cap: ${other.join(' | ')}`);
  },
};
