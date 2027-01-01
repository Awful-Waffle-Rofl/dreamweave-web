/**
 * W-8: the 20 hour waits (ACE #2955): private event, Blessing, then two Gauntlet runs for the one crate. Each run is ended with
 * `@gauntlet abort`, which pays like a timer end. Staging is shortened to 30 s. Private server only.
 */
import { BLESSING, buy, found, GAUNTLET, openShop, prepare, QUIET_EVENT, said, type Allegiance } from '../avatar.ts';
import { arm, attack, Listener, long, nearby, peace, stopEvent, waitState } from '../event.ts';
import { Blocked, type CaseContext, type ReleaseCase, type ReleaseClient } from '../lib.ts';

// A wait of 20 hours, read within two minutes of its start.
const EVENT_LEFT = /can call another in (19h 5[89]m|20h 0m)/;
const BLESSING_LEFT = /already received the Avatar's Blessing\. It can be called again in (19h 5[89]m|20h 0m)/;
// A cache that is used hands the crate over like any giver: "Gauntlet Cache gives you Gauntlet Crate (...)".
const CRATE_GIVEN = /Gauntlet Cache gives you Gauntlet Crate|yields a Gauntlet crate/;
const CRATE_TAKEN = /already taken a crate from a Gauntlet run that began within 20 hours of this one\./;

/** Abort every Gauntlet run the server lists: twice, since the first abort leaves a run in its reward stage. */
async function closeRuns(staff: ReleaseClient): Promise<void> {
  for (let pass = 0; pass < 2; pass++) {
    const lines = await staff.send('@gauntlet list', { until: /Avatar \d+|No Allegiance Gauntlet/, timeoutMs: 6000 });
    for (const l of lines) {
      const m = /\(id \d+\): Avatar (\d+),/.exec(l);
      if (m) await staff.send(`@gauntlet abort ${m[1]}`, { timeoutMs: 4000, quietMs: 800 });
    }
  }
}

/** Buy a run, go in, land a hit in wave 1, end it, use the cache. Gives the claim's lines and what came into the pack. */
async function gauntletRun(ctx: CaseContext, listener: Listener, { monarch }: Allegiance): Promise<{ lines: string; gained: string[] }> {
  // Before the purchase: a run that is bought and then not found must still be closed.
  ctx.restore('no Gauntlet run left open', async (c) => closeRuns(c.staff));
  await openShop(ctx, monarch);
  const bought = await buy(ctx, listener, monarch, GAUNTLET);
  if (!bought.some((l) => /being prepared/.test(l.text))) throw new Blocked(`no Gauntlet run was started: ${said(bought)}`);
  const run = await ctx.staff.waitFor(async () => {
    const lines = await ctx.staff.send('@gauntlet list', { until: /Avatar \d+|No Allegiance Gauntlet/, timeoutMs: 6000 });
    const hit = lines.map((l) => /\(id \d+\): Avatar (\d+), [^,]*, (\w+)/.exec(l)).find(Boolean);
    if (hit && /Staging|Active|Intermission/.test(hit[2]!)) return hit[1]!;
    await ctx.sleep(3000);
    return null;
  }, 90_000);
  ctx.require(run, 'the run never reached its staging stage (@gauntlet list)');
  const abort = (): Promise<string[]> => ctx.staff.send(`@gauntlet abort ${run}`, { until: /Run |not/, timeoutMs: 8000 });

  const entered = await monarch.send('/avatar gauntlet enter', { timeoutMs: 15_000, quietMs: 4000 });
  await ctx.sleep(8000);
  await listener.poll();
  const from = listener.lines.length;
  // Contact: damage dealt in wave 1 (min_contact_waves is 1).
  const hit = await listener.until(ctx, () => listener.lines.slice(from).find((l) => l.who === monarch.name && /^\(combat\)/.test(l.text) && /\d+ points?/.test(l.text) && /^\(combat\) You /.test(l.text)) ?? null, 150_000, async () => {
    const foe = (await nearby(monarch, 80)).filter((s) => s.kind === 'monster' && !s.dying).sort((x, y) => x.dist - y.dist)[0];
    if (foe) await attack(monarch, foe.guid, 0.3);
    await ctx.sleep(2500);
  });
  ctx.require(hit, `no hit landed in the Gauntlet: enter said ${entered.join(' | ')}; ${listener.tail()}`);
  await peace(monarch);
  const ended = await abort();
  ctx.log(`run ended: ${ended.slice(-2).join(' | ')}`);
  const cache = await monarch.waitFor(async () => {
    const seen = (await nearby(monarch, 120)).filter((s) => /Gauntlet Cache/i.test(s.name)).sort((x, y) => x.dist - y.dist)[0];
    if (!seen) await ctx.sleep(1500);
    return seen ?? null;
  }, 40_000);
  ctx.require(cache, `no Gauntlet Cache after the run ended: ${listener.tail()}`);
  const before = new Set((await monarch.inventory()).map((i) => i.guid));
  await listener.poll();
  const claimFrom = listener.lines.length;
  await monarch.agent.walkTo(`#${cache!.guid.toString(16)}`, { within: 2, timeoutS: 30, clear: false });
  await monarch.evaluate(`(async () => { await window.__acAgent.use(${cache!.guid}); return true; })()`);
  await listener.until(ctx, () => listener.find(/gives you Gauntlet Crate|yields a Gauntlet crate|already taken a crate|not yours|nothing you can take|could not be opened/, claimFrom, monarch.name), 15_000);
  await ctx.sleep(2000);
  await listener.poll();
  const lines = said(listener.lines.slice(claimFrom).filter((l) => l.who === monarch.name));
  const gained = (await monarch.inventory()).filter((i) => !before.has(i.guid)).map((i) => i.name);
  // A second abort closes the reward stage, so the next run can start.
  await abort();
  await ctx.sleep(8000);
  return { lines, gained };
}

export const w8: ReleaseCase = {
  id: 'W-8',
  title: '20 hour waits',
  needs: { clients: ['staff', 'plain', 'plain'] },
  timeLimitS: 1800,
  async run(ctx: CaseContext) {
    const a = await prepare(ctx, [
      long('allegiance_avatar_event_daily_limit', 1),
      long('allegiance_gauntlet_price', 0), long('allegiance_gauntlet_price_per_account', 0), long('allegiance_gauntlet_min_avatar_level', 0),
      long('allegiance_gauntlet_cooldown_hours', 0), long('allegiance_gauntlet_min_contact_waves', 1), long('allegiance_gauntlet_staging_seconds', 30),
      // A new Avatar holds no Favor, and the Blessing costs 250 plus 100 for each member online.
      long('allegiance_avatar_blessing_price_base', 0), long('allegiance_avatar_blessing_price_per_member', 0),
    ]);
    const { monarch } = a;
    await arm(ctx, monarch, 2000);
    await found(ctx, a);
    const listener = await Listener.start([ctx.staff, monarch]);
    ctx.restore('no event left running', async (c) => c.staff.send('@worldevent stop', { timeoutMs: 4000, quietMs: 800 }));

    await openShop(ctx, monarch);
    const first = await buy(ctx, listener, monarch, QUIET_EVENT);
    ctx.require(first.some((l) => /private World Event is (being arranged|called)/.test(l.text)), `the private event was not called: ${said(first)}`);
    ctx.require(await waitState(ctx, 'Active', 240_000), 'the private event never went Active');
    await stopEvent(ctx.staff);
    await ctx.sleep(4000);
    await openShop(ctx, monarch);
    const again = said(await buy(ctx, listener, monarch, QUIET_EVENT));
    ctx.check('a second private event waits about 20 hours', EVENT_LEFT.test(again), again);

    await openShop(ctx, monarch);
    const blessed = said(await buy(ctx, listener, monarch, BLESSING));
    ctx.require(/Blessing adds|called down/.test(blessed), `the first Blessing was not given: ${blessed}`);
    await ctx.sleep(3000);
    await openShop(ctx, monarch);
    const twice = said(await buy(ctx, listener, monarch, BLESSING));
    ctx.check('the Blessing says when it can be called again', BLESSING_LEFT.test(twice), twice);

    const status = (await monarch.send('/avatar', { timeoutMs: 8000, quietMs: 1500 })).join(' | ');
    ctx.check('/avatar shows when the next event can be called', /Private World Events: 1 of 1 used\. The next can be called in /.test(status), status);

    const run1 = await gauntletRun(ctx, listener, a);
    ctx.require(CRATE_GIVEN.test(run1.lines) && run1.gained.some((i) => /Gauntlet Crate/.test(i)), `the first Gauntlet crate was not given: ${run1.lines}; new in pack: ${run1.gained.join(', ') || 'nothing'}`);
    const run2 = await gauntletRun(ctx, listener, a);
    const secondCrate = CRATE_GIVEN.test(run2.lines) || run2.gained.some((i) => /Gauntlet Crate/.test(i));
    // No crate and no line about it is not a verdict.
    ctx.require(secondCrate || CRATE_TAKEN.test(run2.lines), `the second run's cache said nothing about the crate: ${run2.lines}`);
    ctx.check('the second run\'s crate is refused for 20 hours', CRATE_TAKEN.test(run2.lines) && !secondCrate,
      `first run: ${run1.gained.join(', ')} (${run1.lines}); second run: ${run2.lines}; new in pack: ${run2.gained.join(', ') || 'nothing'}`);
  },
};
