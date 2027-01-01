/**
 * Q-8: creature directions go to a place the creature reliably stands (ACE #2910). The plan's step (Overlord's Sword, Tumerok Major)
 * asks the page for Directions; the server's route is read back and must go to landblock 0xDB76, not to the camp at 0xF45A.
 */
import type { CaseContext, ReleaseCase } from '../lib.ts';
import { routeSummary, type RouteStep } from './route.ts';
import { found, goTo, outdoorCell, questSteps, selectClient, tail } from '../quest-kit.ts';

const GUIDE = 'OverlordsSword';
const HOLTBURG = { cell: outdoorCell(0xa9b4, 82.8, 11.8), x: 82.8, y: 11.8, z: 94.01, realm: 0 };
// The creature list of ACE #2910's own check.
const TUMEROKS = '23565,226,2482,4104,229,4103,6014,228';
const NAV = '(() => { const d = window.acDebug; return d && d.navState ? d.navState() : "missing"; })()';
type Nav = { kind: string; reason?: number; steps?: RouteStep[] };

export const q8: ReleaseCase = {
  id: 'Q-8',
  title: 'Creature directions pick a steady spot',
  needs: { clients: ['staff', { role: 'plain', level: 80 }] },
  timeLimitS: 240,
  async run(ctx: CaseContext) {
    const { staff, plain } = ctx;
    // From the open world by Holtburg: the Marketplace is its own realm.
    await goTo(ctx, staff, HOLTBURG, plain);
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
    if (state?.kind === 'route' && steps.length > 0) {
      const text = `${routeSummary(steps)}; last step: ${JSON.stringify(steps.at(-1)).slice(0, 300)}`;
      const ok = ((steps.at(-1) as { cell?: number }).cell ?? 0) >>> 16 === 0xdb76 || /db76/i.test(text);
      ctx.check('the route goes to landblock 0xDB76, not to 0xF45A', ok && !/f45a/i.test(text), `Directions button: ${text}`);
    } else {
      // The plan's fallback when the step offers no route: the command from the change itself, which names the same creatures.
      ctx.log(`  the page's Directions gave no route (${state?.kind ?? 'no answer'} ${state?.reason ?? ''}); chat: ${tail(await plain.linesSince(since), 3)}`);
      const typed = await plain.send('/navto quest', { timeoutMs: 10_000, quietMs: 2500 });
      ctx.log(`  /navto quest: ${tail(typed, 6)}`);
      const said = await staff.send(`@test navto npc ${TUMEROKS}`, { timeoutMs: 20_000, quietMs: 3000 });
      const text = said.join(' | ');
      ctx.require(/db76|f45a|0x[0-9a-f]{8}/i.test(text), `neither Directions nor @test navto gave a route: ${tail(said, 6)}`);
      ctx.check('the route goes to landblock 0xDB76, not to 0xF45A', /db76/i.test(text) && !/f45a/i.test(text), `@test navto npc ${TUMEROKS}: ${text.slice(0, 600)}`);
    }
    await plain.evaluate('window.acDebug.navStop()');
  },
};
