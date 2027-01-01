/**
 * W-5: three allegiance event rewards a day (ACE #2904), with the limit set to 1. No fighting: each event is ended with
 * `@worldevent stop fail`, which pays the consolation cache through the same claim path and counts as a reward. Private server only.
 */
import { buy, found, openShop, prepare, QUIET_EVENT, said } from '../avatar.ts';
import { bool, claimCache, claimText, Listener, long, paidACrate, startEvent, stopEvent, waitState } from '../event.ts';
import { Blocked, type CaseContext, type ReleaseCase, type ReleaseClient } from '../lib.ts';

const COUNT = 'Allegiance event rewards today: 1 of 1.';
/** Long enough in the arena for the presence payout to count the claimant. */
const PRESENCE_MS = 30_000;

async function endAndClaim(ctx: CaseContext, listener: Listener, claimant: ReleaseClient) {
  ctx.require(await waitState(ctx, 'Active', 240_000), `the event never went Active: ${listener.tail()}`);
  await ctx.sleep(PRESENCE_MS);
  await stopEvent(ctx.staff, 'fail');
  ctx.require(await waitState(ctx, 'Rewarding', 30_000), 'no reward stage after "stop fail"');
  const claim = await claimCache(ctx, listener, claimant);
  await stopEvent(ctx.staff);
  await ctx.sleep(3000);
  return claim;
}

export const w5: ReleaseCase = {
  id: 'W-5',
  title: 'Three allegiance event rewards a day',
  needs: { clients: ['staff', 'plain', 'plain'] },
  timeLimitS: 1200,
  async run(ctx: CaseContext) {
    const a = await prepare(ctx, [long('world_events_allegiance_reward_daily_limit', 1), long('allegiance_avatar_event_daily_limit', 0),
      // Otherwise a contest follows every event that had qualifiers, and the Avatar cannot call the next event while it runs.
      bool('test_your_might_enabled', false)]);
    await found(ctx, a);
    const { monarch } = a;
    const listener = await Listener.start([ctx.staff, monarch]);
    ctx.restore('no event left running', async (c) => c.staff.send('@worldevent stop', { timeoutMs: 4000, quietMs: 800 }));

    const buyPrivate = async (n: number): Promise<void> => {
      await openShop(ctx, monarch);
      const lines = await buy(ctx, listener, monarch, QUIET_EVENT);
      if (!lines.some((l) => /private World Event is (being arranged|called)/.test(l.text)) || lines.some((l) => /could not be started/.test(l.text))) throw new Blocked(`private event ${n} was not called: ${said(lines)}`);
    };

    await buyPrivate(1);
    const first = await endAndClaim(ctx, listener, monarch);
    // The reward count is kept by address: a second run on one server has already used it.
    if (first.lines.some((l) => /already taken/.test(l))) throw new Blocked(`this address had used today's reward before the case began (run it on a fresh server): ${claimText(first)}`);
    ctx.check('the first private event pays and counts 1 of 1', paidACrate(first.gained) && first.lines.some((l) => l.includes(COUNT)), claimText(first));

    const from = listener.lines.length;
    await buyPrivate(2);
    const warned = await listener.until(ctx, () => listener.lines.slice(from).find((l) => l.who === monarch.name && /so this event will not give you one/.test(l.text)) ?? null, 120_000);
    ctx.check('the second event warns at the announcement', !!warned, warned ? warned.text : `no warning: ${listener.tail()}`);
    const second = await endAndClaim(ctx, listener, monarch);
    const refusal = second.lines.find((l) => /already taken 1 allegiance event reward today/.test(l) && !/so this event/.test(l));
    ctx.check('the second claim is refused', second.gained.length === 0 && !!refusal, claimText(second));

    ctx.log(await startEvent(ctx, 'random'));
    const open = await endAndClaim(ctx, listener, monarch);
    ctx.check('a public event still pays', paidACrate(open.gained) && !open.lines.some((l) => /already taken/.test(l)), claimText(open));
    ctx.person('a claim after a won event: here each event is ended with "@worldevent stop fail", so the claim is the consolation cache');
  },
};
