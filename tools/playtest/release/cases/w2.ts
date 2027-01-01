/**
 * W-2: Slay the Champion is unchanged: no opening, one champion, one cache (ACE #2937). Private server only.
 * Shortened: `--min-duration 30` brings the champion 30 s after Active in place of the usual 300 s. The champion rush's two-minute
 * opening is a timer of its own, so a Slay the Champion that had picked it up would still show it.
 */
import { arm, claimCache, claimText, findChampion, gather, killChampion, Listener, startEvent, waitState } from '../event.ts';
import type { CaseContext, ReleaseCase } from '../lib.ts';

const BOSS = 'Vhaleth, Matron of the Black Clutch';

export const w2: ReleaseCase = {
  id: 'W-2',
  title: 'Slay the Champion is unchanged',
  needs: { clients: ['staff', 'plain'] },
  timeLimitS: 420,
  async run(ctx: CaseContext) {
    const { staff, plain } = ctx;
    await gather(ctx, [plain]);
    await arm(ctx, plain, 1_000_000);
    const listener = await Listener.start([staff, plain]);
    ctx.log(await startEvent(ctx, { source: 'sky_rift', family: 'drudge', goal: 'kill_boss', boss: 'vhaleth', minDuration: 30 }));
    ctx.require(await waitState(ctx, 'Active', 180_000), 'the event never went Active');
    const activeAt = Date.now();
    const arrival = await listener.until(ctx, () => listener.event('arrived') ?? null, 200_000);
    ctx.require(arrival, `the champion was never announced: ${listener.tail()}`);
    const wait = Math.round((arrival!.line.at - activeAt) / 1000);
    ctx.check('no two-minute opening', wait < 60 && !listener.event('champion') && !listener.event('final'),
      `the champion came ${wait} s after the run was seen Active: "${arrival!.line.text}"; no "Champion N of M" line`);
    const champion = await findChampion(ctx, plain, BOSS);
    ctx.require(champion, `${BOSS} was announced but ${plain.name} does not see it`);
    await killChampion(ctx, listener, plain, champion!);
    const slain = await listener.until(ctx, () => listener.event('slain') ?? null, 30_000);
    ctx.check('the champion has been slain', !!slain && slain.name === BOSS, slain ? slain.line.text : `no "has been slain" line: ${listener.tail()}`);
    ctx.require(await waitState(ctx, 'Rewarding', 60_000), 'no reward stage after the champion died');
    const claim = await claimCache(ctx, listener, plain);
    ctx.check('one Weave Cache, and it pays', claim.caches === 1 && claim.gained.some((item) => /Event Crate/.test(item)), claimText(claim));
    ctx.person('the champion after the usual 300 s: here --min-duration 30 brings it early');
    ctx.check('one champion only', !listener.event('champion') && !listener.event('final') && !listener.event('fallen'), 'no champion-rush line in the whole run');
  },
};
