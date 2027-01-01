/**
 * Q-8: creature directions go to a place the creature reliably stands (ACE #2910). The plan's step (Overlord's Sword, Tumerok Major)
 * asks the page for Directions; the server's route is read back and must go to landblock 0xDB76, not to the camp at 0xF45A.
 */
import type { CaseContext, ReleaseCase } from '../lib.ts';
import { BY_OZAWA } from '../prepare.ts';
import { routeSummary, type RouteStep } from './route.ts';
import { found, goTo, questSteps, selectClient, tail } from '../quest-kit.ts';

const GUIDE = 'OverlordsSword';
const NAV = '(() => { const d = window.acDebug; return d && d.navState ? d.navState() : "missing"; })()';
type Nav = { kind: string; reason?: number; steps?: RouteStep[] };

export const q8: ReleaseCase = {
  id: 'Q-8',
  title: 'Creature directions pick a steady spot',
  needs: { clients: ['staff', { role: 'plain', level: 20 }] },
  timeLimitS: 240,
  async run(ctx: CaseContext) {
    const { staff, plain } = ctx;
    // The route starts from the Marketplace.
    await goTo(ctx, staff, { ...BY_OZAWA, realm: 1 }, plain);
    ctx.restore('untrack', (raw) => raw.plain.send('/quest untrack', { timeoutMs: 3000, quietMs: 500 }));
    await selectClient(ctx, staff, plain);
    for (const step of ['priest', 'gladiator']) {
      const said = await staff.send(`@qst stamp QuestTracker:${GUIDE}:${step}`, { until: /stamped|Couldn't|not found/i, timeoutMs: 5000 });
      ctx.require(found(said, /stamped/i), `@qst stamp of step ${step} did not take: ${tail(said)}`);
    }
    const tracked = await plain.send(`/quest track ${GUIDE}`, { until: /Tracking:|No quest|locked|requires|not /i, timeoutMs: 6000 });
    ctx.require(found(tracked, /Tracking:/), `could not track: ${tail(tracked)}`);
    const next = await plain.send('/quest next', { timeoutMs: 6000, quietMs: 900 });
    ctx.require(questSteps(next).current.some((l) => l.includes('Tumerok Major')), `not on the Tumerok Major step: ${tail(next)}`);
    await plain.sleep(1500);
    const since = await plain.mark();
    await plain.evaluate('window.acDebug.navStop()');
    await plain.evaluate('window.acDebug.navDirections()');
    const state = await plain.waitFor(async () => { const s = await plain.evaluate<Nav>(NAV); return s.kind === 'route' || (s.kind === 'cleared' && s.reason !== undefined) ? s : null; }, 20_000);
    const steps = state?.steps ?? [];
    ctx.require(state?.kind === 'route' && steps.length > 0, `the step gave no route (${state?.kind ?? 'no answer'} ${state?.reason ?? ''}); chat: ${tail(await plain.linesSince(since), 3)}`);
    const where = JSON.stringify(steps.at(-1));
    const text = routeSummary(steps);
    ctx.check('the route goes to landblock 0xDB76, not to 0xF45A', /db76/i.test(`${text} ${where}`) || ((steps.at(-1) as { cell?: number }).cell ?? 0) >>> 16 === 0xdb76, `route: ${text}; last step: ${where.slice(0, 300)}`);
    await plain.evaluate('window.acDebug.navStop()');
  },
};
